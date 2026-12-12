import { parseDate } from "#/features/parsing/dates";
import type { DocumentExtraction, FieldGuess, ItemGuess } from "./fields";
import { type LayoutLine, refsInRange, type WordRef } from "./layout";

const summaryHeader =
	/\bNet Amount Additional Charges Tariff Amount Taxable Amount Sales Tax Total Amount\b/i;
const orderLabel =
	/\bArrow Order No\.?\s+(\d{6,12})\s*\/\s*(WEB-SO\d+)\s+from\s+(\d{1,2}-)([a-z]{3}-\d{4})?/i;

function field(value: string, refs: WordRef[]): FieldGuess {
	return { value, refs, confidence: 0.98, via: "label" };
}

// Accept only USD cents in the printed format. Avoid floating-point comparisons.
function cents(value: string) {
	if (!/^(?:\d{1,9}|\d{1,3}(?:,\d{3}){1,2})\.\d{2}$/.test(value))
		return undefined;
	return Number(value.replace(/[,.]/g, ""));
}

function decimal(value: number) {
	return (value / 100).toFixed(2);
}

/**
 * This invoice repeats its column headings after a page break, sometimes
 * leaving just the last amount on the next page. The final Total row
 * independently repeats tax and total. Never infer totals from Amount Due.
 */
function summary(lines: LayoutLine[]) {
	const cells: Array<{ value: number; refs: WordRef[] }> = [];
	let totalRow: LayoutLine | undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;
		if (summaryHeader.test(line.text)) {
			const currency = lines[i + 1];
			const values = lines[i + 2];
			if (!currency || !/^(?:USD\s*)+$/i.test(currency.text) || !values) return;
			for (const [index, word] of values.words.entries()) {
				const value = cents(word.text);
				if (value === undefined) return;
				cells.push({ value, refs: values.refs.slice(index, index + 1) });
			}
		} else if (/^Total\s/i.test(line.text)) {
			totalRow = line;
			break;
		}
	}
	const [net, freight, tariff, taxable, tax, total] = cells;
	if (
		cells.length !== 6 ||
		!net ||
		!freight ||
		!tariff ||
		!taxable ||
		!tax ||
		!total ||
		!totalRow ||
		net.value + freight.value + tariff.value !== taxable.value ||
		taxable.value + tax.value !== total.value ||
		cents(totalRow.words[1]?.text ?? "") !== tax.value ||
		cents(totalRow.words[2]?.text ?? "") !== total.value
	)
		return;
	return { net, freight, tariff, tax, total };
}

/** A recognized but inconsistent invoice stays in review. Generic guesses
 * could otherwise substitute the invoice number, customer PO or tax for an order. */
export function extractArrowInvoice(
	lines: LayoutLine[],
): DocumentExtraction | null {
	const brand = lines.find((l) => /\bARROW ELECTRONICS INC\b/i.test(l.text));
	const orderIndex = lines.findIndex((l) => /\bArrow Order No\b/i.test(l.text));
	if (
		!brand ||
		(orderIndex < 0 && !lines.some((l) => summaryHeader.test(l.text)))
	)
		return null;
	const result: DocumentExtraction = {
		version: 1,
		layoutId: "arrow-usd",
		aiUsed: false,
		items: [],
		fields: { merchantName: field("Arrow Electronics", brand.refs) },
		warnings: [
			"Check the invoice order number, merchandise, freight, tariff and totals.",
		],
	};
	const order = lines[orderIndex];
	const match = order && orderLabel.exec(order.text);
	if (!order || !match?.[1] || !match[2] || !match[3]) return result;
	const invoices = new Set(
		lines
			.map((l) => /\bInvoice No\.?\s+(\d+)/i.exec(l.text)?.[1])
			.filter(Boolean),
	);
	if (
		invoices.size !== 1 ||
		lines.filter((l) => /\bArrow Order No\b/i.test(l.text)).length !== 1
	)
		return result;
	const orderStart = order.text.indexOf(match[1], match.index);
	result.fields.externalOrderId = field(
		match[1],
		refsInRange(order, orderStart, orderStart + match[1].length),
	);
	result.alternateOrderId = match[2];
	const next = lines[orderIndex + 1];
	const date = parseDate(
		match[3] + (match[4] ?? next?.words.at(-1)?.text ?? ""),
	);
	if (!date) return result;
	result.fields.orderDate = field(date, [
		...order.refs.slice(-1),
		...(!match[4] && next ? next.refs.slice(-1) : []),
	]);

	const header = lines.findIndex((l) =>
		/\bQuantity Price USD\/UOM Amount USD\b/i.test(l.text),
	);
	const end = lines.findIndex((l) => summaryHeader.test(l.text));
	if (header < orderIndex || end <= header) return result;
	const totals = summary(lines.slice(end));
	if (!totals) return result;

	let net = 0;
	let tariff = 0;
	let freight = 0;
	const items: ItemGuess[] = [];
	for (let index = header + 1; index < end; index++) {
		const row = lines[index];
		if (!row) continue;
		const words = row.words.map((w) => w.text);
		const total = cents(words.at(-1) ?? "");
		const unitPrice = cents(words.at(-2) ?? "");
		if (total === undefined || unitPrice === undefined) continue;
		const quantity = words.at(-3);
		if (
			!quantity ||
			!/^[1-9]\d{0,5}$/.test(quantity) ||
			Number(quantity) * unitPrice !== total
		)
			return result;
		const label = words.slice(0, -3).join(" ");
		let title: string;
		let sku: string | undefined;
		if (/^\d+ FREIGHT\^ARW$/i.test(label)) {
			freight += total;
			continue;
		}
		if (/^CUSTOMS TARIFF CHARGE$/i.test(label)) {
			tariff += total;
			title = "Customs tariff charge";
		} else {
			if (!/^\d+ \S+ .+/.test(label)) return result;
			sku = words[1];
			let description = lines[index + 1]?.text.match(/^(.+) EACH$/i)?.[1];
			const continuation = lines[index + 2];
			if (
				description &&
				continuation &&
				continuation.page === row.page &&
				continuation.bbox[1] - row.bbox[3] < row.height * 3 &&
				!/(?:WEB-SO|\bPO No|CUSTOMS TARIFF|FREIGHT\^|\d+\.\d{2}$|:)/i.test(
					continuation.text,
				)
			) {
				description += ` ${continuation.text}`;
			}
			title = [words.slice(1, -3).join(" "), description]
				.filter(Boolean)
				.join(" · ")
				.slice(0, 500);
			net += total;
		}
		items.push({
			title,
			sku,
			quantity,
			unitPrice: decimal(unitPrice),
			total: decimal(total),
			refs: row.refs,
		});
	}
	if (
		!net ||
		net !== totals.net.value ||
		tariff !== totals.tariff.value ||
		freight !== totals.freight.value
	)
		return result;
	result.items = items;
	result.fields.currency = field("USD", lines[header]?.refs.slice(-1) ?? []);
	result.fields.subtotal = field(decimal(net + tariff), [
		...totals.net.refs,
		...totals.tariff.refs,
	]);
	result.fields.shipping = field(decimal(freight), totals.freight.refs);
	result.fields.tax = field(decimal(totals.tax.value), totals.tax.refs);
	result.fields.total = field(decimal(totals.total.value), totals.total.refs);
	result.warnings = [];
	return result;
}
