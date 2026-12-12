import { parseMoney } from "../money";
import type { ParsedItem } from "../types";
import type { EmailContext } from "./common";

/** Zoro repeats the unit price and quantity for desktop and mobile. Parse
 * each SKU once and require both copies, the promo and subtotal to balance. */
export function zoroItems(ctx: EmailContext): ParsedItem[] | undefined {
	if (!/(?:^|\.)zoro\.com$/.test(ctx.senderDomain) || !ctx.$) return;
	const header = /\bItem\s+Unit Price\s+Qty\s+Total Price\b/i.exec(ctx.flat);
	if (!header) return;
	const table = ctx.flat.slice(header.index + header[0].length).trim();
	const subtotal = /\bSubtotal\s*:?\s*(\$[\d,]+\.\d\d)/i.exec(table);
	if (!subtotal) return;
	let rest = table.slice(0, subtotal.index).trim();
	const items: ParsedItem[] = [];
	while (rest) {
		const sku = /\bZoro\s*#\s*:?\s*([A-Z]\d+)\b/i.exec(rest);
		if (!sku) return;
		const title = rest.slice(0, sku.index).trim();
		const detail = rest.slice(sku.index + sku[0].length).trim();
		const row =
			/^Qty\s*:\s*(\d{1,5})\s+(?:Promo applied:\s*-\s*(\$[\d,]+\.\d\d)\s+)?Unit Price:\s*(\$[\d,]+\.\d\d)\s+(\$[\d,]+\.\d\d)\s+(\d{1,5})\s+(\$[\d,]+\.\d\d)/i.exec(
				detail,
			);
		if (!title || !row || row[1] !== row[5] || row[3] !== row[4]) return;
		const quantity = Number(row[1]);
		const unitPriceMinor = parseMoney(row[3])?.amountMinor;
		const gross = parseMoney(row[6])?.amountMinor;
		if (
			!quantity ||
			unitPriceMinor == null ||
			gross == null ||
			gross !== unitPriceMinor * quantity
		)
			return;
		rest = detail.slice(row[0].length).trim();
		let totalMinor = gross;
		if (row[2]) {
			const net = /^(\$[\d,]+\.\d\d)/.exec(rest);
			const promo = parseMoney(row[2])?.amountMinor;
			if (
				!net ||
				promo == null ||
				parseMoney(net[1])?.amountMinor !== gross - promo
			)
				return;
			totalMinor = gross - promo;
			rest = rest.slice(net[0].length).trim();
		}
		items.push({ title, sku: sku[1], quantity, unitPriceMinor, totalMinor });
	}
	if (
		items.length &&
		items.reduce((sum, item) => sum + (item.totalMinor ?? 0), 0) ===
			parseMoney(subtotal[1])?.amountMinor
	)
		return items;
}
