import type { StoreId } from "@app/shared/capture";
import { classifyFetch, visibleText } from "./enrichment";
import { extractOrderIdHints, storeForUrl } from "./stores";

export function checkInvoiceOrigin(source: StoreId, page: string, url: string) {
	const parsed = new URL(url);
	if (
		parsed.protocol !== "https:" ||
		parsed.username ||
		parsed.password ||
		(source === "generic" ? new URL(page).origin !== parsed.origin : storeForUrl(url)?.id !== source)
	)
		throw new Error("Unexpected store. Open the original receipt and upload manually.");
	if (/\/(sign-?in|login|captcha|challenge|error)(?:[/?._-]|$)/i.test(parsed.pathname))
		throw new Error("Sign in to the store and retry");
}
function containsId(text: string, id: string) {
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp("(^|[^a-zA-Z0-9])" + escaped + "($|[^a-zA-Z0-9])").test(text);
}
export function verifyHtmlInvoice(url: string, html: string, id?: string) {
	if (!id) throw new Error("Order number unknown. Open one order and retry.");
	const verdict = classifyFetch({ status: 200, contentType: "text/html", html, finalUrl: url, redirected: true }, id);
	const text = visibleText(html);
	if (
		verdict.kind !== "ok" ||
		!containsId(text, id) ||
		/<input[^>]+type\s*=\s*["']?password|<title[^>]*>\s*(error|access denied|sign in)|verify you are human/i.test(
			html,
		) ||
		!/\b(invoice|receipt|order summary|order details|order total|grand total|rechnung|facture|factura|fattura)\b/i.test(
			text,
		)
	)
		throw new Error("Unverified receipt. Sign in and check order number, total and document type.");
	const ids = extractOrderIdHints(storeForUrl(url), { urls: [url], text });
	if (ids.some((other) => other !== id)) throw new Error("Order mismatch. Check receipt manually.");
}
export function verifyPdfInvoice(bytes: Uint8Array, contentType: string, url: string, id?: string) {
	if (
		!/^application\/pdf(?:;|$)/i.test(contentType) ||
		new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-" ||
		!new TextDecoder().decode(bytes.slice(-1024)).includes("%%EOF")
	)
		throw new Error("Invalid or incomplete PDF");
	const ids = extractOrderIdHints(storeForUrl(url), { urls: [url] });
	if (!id || ids.some((other) => other !== id) || !containsId(new TextDecoder().decode(bytes), id))
		throw new Error("PDF order unverified. Open the original and attach it manually.");
}
