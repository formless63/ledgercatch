import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ImportMapping } from "./types";

const fixture = vi.hoisted(() => ({ file: "", owner: "" }));
vi.mock("#/features/ledger/documents.server", () => ({
	readDocumentBytes: async () => new TextEncoder().encode(fixture.file),
	linkPendingDocuments: async () => {},
}));
vi.mock("#/integrations/jobs/client.server", () => ({
	sendJobInTransaction: async () => crypto.randomUUID(),
}));
vi.mock("#/features/ledger/outbound.server", () => ({
	emitOrderEvent: async () => {},
	emitCaptureFailed: async () => {},
}));
vi.mock("#/features/ledger/ledger.server", async (importOriginal) => ({
	...(await importOriginal<typeof import("#/features/ledger/ledger.server")>()),
	requireUser: async () => ({ id: fixture.owner }),
}));
describe.skipIf(!process.env.DATABASE_URL)("spreadsheet receipts", async () => {
	const { db } = await import("#/db");
	const { user } = await import("#/db/schema");
	const { orders, documents, captures } = await import(
		"#/features/ledger/schema"
	);
	const { imports } = await import("../schema");
	const { processCapture } = await import("#/features/ledger/process.server");
	const { startImport, getImport, reviewImport } = await import(
		"./imports-ui.server"
	);
	const { processImport } = await import("./process.server");
	const ownerId = crypto.randomUUID();
	const documentId = crypto.randomUUID();
	fixture.owner = ownerId;
	beforeAll(async () => {
		await db.insert(user).values({
			id: ownerId,
			email: `${ownerId}@example.test`,
			name: "Spreadsheet",
		});
		await db.insert(documents).values({
			id: documentId,
			ownerId,
			fileName: "sample.csv",
			kind: "other",
			sizeBytes: 100,
			sha256: "example",
			contentType: "text/csv",
			storageKey: "sample",
		});
	});
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, ownerId));
	});
	async function run(mapping: ImportMapping) {
		const id = crypto.randomUUID();
		await db.insert(imports).values({
			id,
			ownerId,
			documentId,
			fileName: "sample.csv",
			preview: { headerRow: 0 },
		});
		await startImport({ id, mapping });
		await processImport(id);
		return getImport(id);
	}
	async function parse() {
		const rows = await db
			.select()
			.from(captures)
			.where(eq(captures.ownerId, ownerId));
		for (const row of rows) await processCapture(row.id);
	}
	it("preserves repeated rows and stages cross-file overlap until reviewed", async () => {
		const mapping = {
			source: "generic",
			fields: {
				orderDate: { column: "Date" },
				merchantName: { column: "Merchant" },
				total: { column: "Total" },
				paymentHint: { column: "Card" },
			},
			options: { currency: "USD" },
		};
		fixture.file =
			"Date,Merchant,Total,Card\n2026-01-02,Widgets,10,1111\n2026-01-02,Widgets,10,2222\n2026-01-02,Widgets,10,2222\n";
		const first = await run(mapping);
		expect(first).toMatchObject({
			staged: 3,
			ordersCreated: 0,
			ordersUpdated: 0,
		});
		await parse();
		await parse();
		expect(await getImport(first.id)).toMatchObject({
			staged: 0,
			ordersCreated: 3,
			ordersUpdated: 0,
		});
		expect(await run(mapping)).toMatchObject({
			staged: 0,
			stats: { unchanged: 3 },
		});
		fixture.file += "2026-01-03,Widgets,10,1111\n";
		const overlap = await run(mapping);
		expect(overlap).toMatchObject({ staged: 1, possibleDuplicates: 3 });
		await reviewImport({
			id: overlap.id,
			runId: overlap.runId ?? "",
			decisions: [
				{ row: 2, decision: "keep" },
				{ row: 3, decision: "skip" },
				{ row: 4, decision: "skip" },
			],
		});
		await processImport(overlap.id);
		await parse();
		expect(await getImport(overlap.id)).toMatchObject({
			ordersCreated: 2,
			staged: 0,
			possibleDuplicates: 0,
			stats: { unchanged: 2 },
		});
		expect(
			await db.select().from(orders).where(eq(orders.ownerId, ownerId)),
		).toHaveLength(5);
	});
});
