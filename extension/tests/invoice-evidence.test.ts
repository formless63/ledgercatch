import { describe, it, expect } from "vitest";
import { checkInvoiceOrigin, verifyHtmlInvoice, verifyPdfInvoice } from "@/lib/invoice-evidence";
import { classifyUrl } from "@/lib/stores";
import { evidenceUrl, minimizeHtml } from "@/lib/html";
describe("invoice evidence", () => {
	const page = "https://www.amazon.com/gp/css/summary/print.html";
	const id = "123-1111111-2222222";
	const html = "<h1>Invoice</h1> Order " + id + " Total $1.00";
	it("requires the final store, expected order and receipt markup", () => {
		expect(() => checkInvoiceOrigin("amazon", page, "https://example.test/")).toThrow();
		expect(() => verifyHtmlInvoice(page, html, id)).not.toThrow();
		expect(() => verifyHtmlInvoice(page, html, "124-1111111-2222222")).toThrow();
		expect(() => verifyHtmlInvoice(page, html + "<input type=password>", id)).toThrow();
		expect(() => verifyHtmlInvoice(page, "<title>Robot Check</title>" + html, id)).toThrow();
	});
	it("keeps unreadable PDFs unlinked", () => {
		const pdf = new TextEncoder().encode("%PDF-1.4\n" + id + "\n%%EOF");
		expect(() => verifyPdfInvoice(pdf, "application/pdf", page, id)).not.toThrow();
		expect(() => verifyPdfInvoice(pdf, "application/pdf", page, "wrong")).toThrow();
		expect(() => verifyPdfInvoice(pdf, "text/html", page, id)).toThrow();
	});
	it("ignores product searches and removes irrelevant fields", () => {
		expect(classifyUrl("https://www.mouser.com/search?q=invoice").pageType).toBe("unknown");
		expect(classifyUrl("https://www.digikey.com/products?q=invoice").pageType).toBe("unknown");
		expect(evidenceUrl(page + "?token=private&orderID=" + id)).toBe(page + "?orderID=" + id);
		expect(
			minimizeHtml('<input value="sensitive"><textarea>note</textarea><a href="?token=sensitive">Order</a>'),
		).not.toContain("sensitive");
	});
});
