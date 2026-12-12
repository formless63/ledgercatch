import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { classifyResponse } from "#/features/capture/upload";
import { buildOrderPatch } from "#/features/ledger/merge";

const fixture = vi.hoisted(() => ({
	ownerId: crypto.randomUUID(),
	write: vi.fn(),
	enqueue: vi.fn(async () => crypto.randomUUID()),
	generate: vi.fn(),
}));
vi.mock("#/lib/auth", () => ({
	auth: {
		api: { getSession: async () => ({ user: { id: fixture.ownerId } }) },
	},
}));
vi.mock("#/features/ledger/documents.server", () => ({
	storeDocument: fixture.write,
}));
vi.mock("#/integrations/jobs/client.server", () => ({
	sendJobInTransaction: fixture.enqueue,
}));
vi.mock("#/integrations/ai/ai.server", () => ({
	generateStructured: fixture.generate,
}));

describe.skipIf(!process.env.DATABASE_URL)("intake evidence", async () => {
	const { db } = await import("#/db");
	const { user } = await import("#/db/schema");
	const { captures } = await import("#/features/ledger/schema");
	const { uploadImportDocuments } = await import(
		"./documents/upload-http.server"
	);
	const { getDocumentReviewForOwner } = await import(
		"./documents/review-ui.server"
	);
	const { ingestRawEmail } = await import("./email/ingest.server");
	const { extractWithAi } = await import(
		"#/features/parsing/ai-extract.server"
	);
	const { ownerId } = fixture;
	beforeAll(async () => {
		await db.insert(user).values({
			id: ownerId,
			email: `${ownerId}@example.test`,
			name: "Intake",
		});
	});
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, ownerId));
		vi.unstubAllEnvs();
	});
	it("refuses unbound clients and changed sessions before reading files, then retries an outage with all hints", async () => {
		const note = "A".repeat(2000);
		const upload = (expected?: string) => {
			const body = new FormData();
			body.append("file", new Blob(["%PDF-1.4\n%EOF"]), "receipt.pdf");
			body.append("note", note);
			body.append("merchantHint", "Widgets");
			body.append("entityId", "entity");
			return uploadImportDocuments(
				new Request("https://app.invalid/api/import/document", {
					method: "POST",
					headers: expected ? { "X-Capture-Owner": expected } : {},
					body,
				}),
			);
		};
		expect((await upload()).status).toBe(409);
		expect((await upload("Other")).status).toBe(409);
		expect(fixture.write).not.toHaveBeenCalled();
		fixture.write
			.mockRejectedValueOnce(new Error("Synthetic storage outage"))
			.mockResolvedValueOnce({ id: crypto.randomUUID() });
		const failure = await upload(ownerId);
		expect(failure.status).toBe(503);
		expect(classifyResponse(failure.status, await failure.json()).type).toBe(
			"retry",
		);
		const retry = await upload(ownerId);
		const outcome = classifyResponse(retry.status, await retry.json());
		if (outcome.type !== "ok") throw new Error("Missing receipt");
		const review = await getDocumentReviewForOwner(ownerId, outcome.captureId);
		expect(review.capture).toMatchObject({
			note,
			hints: { merchant: "Widgets", entityId: "entity" },
		});
	});
	it("acknowledges only complete email and repairs legacy incomplete captures on redelivery", async () => {
		const raw = new TextEncoder().encode(
			[
				"Message-ID: <receipt@example.test>",
				"Subject: Receipt",
				"MIME-Version: 1.0",
				"Content-Type: multipart/mixed; boundary=parts",
				"",
				"--parts",
				"Content-Type: text/plain",
				"",
				"A receipt",
				"--parts",
				"Content-Type: application/pdf",
				"Content-Disposition: attachment; filename=receipt.pdf",
				"",
				"%PDF-1.4",
				"--parts--",
				"",
			].join("\r\n"),
		);
		const submit = () => ingestRawEmail(ownerId, raw, { via: "imap" });
		const eml = { id: crypto.randomUUID() },
			pdf = { id: crypto.randomUUID() };
		fixture.write
			.mockResolvedValueOnce(eml)
			.mockRejectedValueOnce(new Error("part failed"));
		await expect(submit()).rejects.toThrow("part failed");
		const scope = and(
			eq(captures.ownerId, ownerId),
			eq(captures.channel, "email"),
		);
		expect(await db.select().from(captures).where(scope)).toHaveLength(0);
		fixture.write.mockResolvedValueOnce(eml).mockResolvedValueOnce(pdf);
		const first = await submit();
		expect(first.created).toBe(true);
		await db
			.update(captures)
			.set({ documentId: null, bodyJson: { attachments: [] } })
			.where(scope);
		fixture.enqueue.mockClear();
		for (let i = 0; i < 2; i++) {
			fixture.write.mockResolvedValueOnce(eml).mockResolvedValueOnce(pdf);
			expect(await submit()).toMatchObject({
				created: false,
				captureId: first.captureId,
			});
		}
		expect(fixture.enqueue).toHaveBeenCalledTimes(1);
		expect(await db.select().from(captures).where(scope)).toMatchObject([
			{
				documentId: eml.id,
				bodyJson: { attachments: [{ documentId: pdf.id }] },
			},
		]);
	});
	it("keeps private metadata local and never infers purchase date from capture time", async () => {
		vi.stubEnv("AI_MODEL", "test");
		fixture.generate.mockResolvedValueOnce({
			object: {
				isOrder: true,
				orders: [{ orderNumber: "receipt", orderDate: null, items: [] }],
			},
		});
		const result = await extractWithAi({
			source: "generic",
			kind: "page_text",
			pageType: "invoice",
			pageUrl: "https://example.test/private?token=private",
			pageTitle: "private title",
			capturedAt: "2026-12-12T00:00:00Z",
			orderIdHints: [],
			payload: {
				type: "text",
				text: "Receipt buyer@example.test",
				note: "private reason",
			},
		});
		expect(fixture.generate.mock.calls[0]?.[0].messages[1].content).toBe(
			"Receipt [email]",
		);
		if (result.outcome !== "orders" || !result.orders[0])
			throw new Error("No order");
		const original = {
			currency: "USD",
			status: "placed" as const,
			orderDate: "2026-01-01",
		};
		expect(
			{ ...original, ...buildOrderPatch(original, result.orders[0]) }.orderDate,
		).toBe(original.orderDate);
	});
});
