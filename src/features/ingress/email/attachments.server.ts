import { buildEmailContext } from "#/features/parsing/email/common";
import { shopIdentity } from "#/features/parsing/email/generic";
import type { EmailMessage } from "#/features/parsing/email/types";
import { extractOrderIdFromText } from "#/features/parsing/heuristics";
import { cleanOrder, mergeOrder } from "#/features/parsing/result";
import type { ParsedOrder } from "#/features/parsing/types";
import { analyzeDocumentCapture } from "../documents/analyze.server";
import {
	extractionToParsedOrder,
	isConfidentExtraction,
} from "../documents/fields";
import type { CaptureRow, KindParseOutcome } from "../types";
import type { EmailCaptureBody } from "./types";

const parser = { parserId: "email-attachments", version: 1 };
const review = (reason: string): KindParseOutcome => ({
	...parser,
	// Uncertain evidence cannot disprove a previous successful parse.
	result: { outcome: "unsupported", reason },
});

const moneyFields = [
	"currency",
	"totalMinor",
	"subtotalMinor",
	"shippingMinor",
	"taxMinor",
	"discountMinor",
] as const;

export function amountsDisagree(
	left: Partial<Record<(typeof moneyFields)[number], string | number | null>>,
	right: ParsedOrder,
) {
	return moneyFields.some(
		(key) =>
			left[key] != null && right[key] != null && left[key] !== right[key],
	);
}

function validAmounts(order: ParsedOrder) {
	if (
		!order.currency ||
		order.totalMinor == null ||
		order.totalMinor < 0 ||
		!Number.isSafeInteger(order.totalMinor)
	)
		return false;
	if (order.subtotalMinor == null) return true;
	const computed =
		order.subtotalMinor +
		(order.shippingMinor ?? 0) +
		(order.taxMinor ?? 0) -
		(order.discountMinor ?? 0);
	return Math.abs(computed - order.totalMinor) <= 1;
}

/** Run the normal document engine without replacing the original email payload.
 * A filename, subject or lone body order alone never establishes a match.
 */
export async function parseAttachments(
	capture: CaptureRow,
	email: EmailMessage,
	body: Partial<EmailCaptureBody>,
	message: KindParseOutcome,
): Promise<KindParseOutcome> {
	if (body.skippedAttachments)
		return review("Email contains unsupported or incomplete attachments.");
	if (message.result.outcome === "unsupported")
		return review("Could not reconcile the message body with its attachments.");
	const bodyOrders =
		message.result.outcome === "orders" ? message.result.orders : [];
	const orders = new Map(bodyOrders.map((o) => [o.externalOrderId, o]));
	const links: NonNullable<KindParseOutcome["emailEvidence"]> = [];
	const parts = new Map(body.attachments?.map((a) => [a.documentId, a]));
	const ctx = buildEmailContext(email);
	const shop = shopIdentity(ctx);
	const bodyHint =
		!bodyOrders.length && extractOrderIdFromText(`${ctx.subject} ${ctx.flat}`);
	const deadline = Date.now() + 120_000;
	for (const attachment of parts.values()) {
		const part = `Attachment ${links.length + 1}`;
		const budgetMs = deadline - Date.now();
		if (budgetMs <= 0)
			return review("Attachment analysis timed out. Reprocess this message.");
		const analysis = await analyzeDocumentCapture(
			{
				...capture,
				kind: "document",
				pageTitle: attachment.fileName,
				documentId: attachment.documentId,
				bodyText: null,
				bodyJson: null,
			},
			{ persist: false, budgetMs },
		).catch(() => null);
		if (!analysis)
			return review(`${part} could not be read. Check the file and reprocess.`);
		const { extraction, text } = analysis;
		const knownMerchant = capture.source !== "generic";
		if (
			extraction.warnings.length ||
			!isConfidentExtraction(extraction, { knownMerchant }) ||
			extraction.fields.externalOrderId?.via === "ai" ||
			extraction.fields.total?.via === "ai"
		)
			return review(
				`${part} needs confirmation of the merchant, order number or amount.`,
			);
		const raw = extractionToParsedOrder(extraction, {});
		const invoice = raw && cleanOrder(raw);
		if (!invoice || !validAmounts(invoice))
			return review(`${part} has incomplete or inconsistent amounts.`);
		// Use a second explicit order reference only when the message itself
		// identifies that order. Never substitute an invoice number or PO.
		const alternate = extraction.alternateOrderId;
		if (alternate && (bodyHint === alternate || orders.has(alternate))) {
			if (orders.has(invoice.externalOrderId))
				return review(`${part} identifies two orders in this message.`);
			invoice.externalOrderId = alternate;
		}
		const id = invoice.externalOrderId;
		if (bodyHint && bodyHint !== id)
			return review(`${part} differs from the order reference in the message.`);
		const prior = orders.get(id);
		if (!prior && bodyOrders.length)
			return review(`${part} order number does not match the email.`);
		if (prior && amountsDisagree(prior, invoice))
			return review(
				`${part} amounts or currency disagree with the email or another attachment.`,
			);
		// Use the same shop namespace as the email parser, even when the
		// message itself contains no order. Never store upload:// for known stores.
		invoice.orderUrl =
			prior?.orderUrl ??
			(knownMerchant
				? undefined
				: shop.host === "unknown-shop.invalid"
					? invoice.orderUrl
					: (shop.orderUrl ?? `https://${shop.host}/`));
		invoice.status = prior?.status;
		const merged = prior ? mergeOrder(invoice, prior) : invoice;
		if (!validAmounts(merged))
			return review(`${part} charges do not reconcile with the email.`);
		orders.set(id, merged);
		links.push({
			documentId: attachment.documentId,
			externalOrderId: id,
			kind: /\b(invoice|rechnung|factura|fattura)\b/i.test(text)
				? "invoice"
				: /\breceipt\b/i.test(text)
					? "receipt"
					: undefined,
		});
	}
	return {
		...parser,
		result: { outcome: "orders", orders: [...orders.values()], warnings: [] },
		emailEvidence: links,
	};
}
