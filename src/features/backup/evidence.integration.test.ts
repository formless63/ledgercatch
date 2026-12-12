import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import JSZip from "jszip";
import { afterAll, describe, expect, it, vi } from "vitest";

const objects = new Map<string, Uint8Array>();
let offline = false;
vi.mock("#/lib/storage.server", () => ({
	getApplicationStorage: () => ({
		createKey: () => crypto.randomUUID(),
		putObject: async (key: string, bytes: Uint8Array) =>
			objects.set(key, bytes),
		getObject: async (key: string) => ({
			body: {
				transformToByteArray: async () => {
					const bytes = objects.get(key);
					if (!bytes) throw new Error("Unavailable");
					return bytes;
				},
			},
		}),
		deleteObject: async (key: string) => {
			if (offline) throw new Error("Offline");
			objects.delete(key);
		},
	}),
}));
vi.mock("../ledger/outbound.server", () => ({ afterDocument: () => {} }));
vi.mock("./multipart.server", () => ({
	openMultipartSink: async (key: string) => {
		const chunks: Uint8Array[] = [];
		return {
			uploadId: crypto.randomUUID(),
			write: async (bytes: Uint8Array) => chunks.push(bytes.slice()),
			complete: async () => {
				const file = Buffer.concat(chunks);
				objects.set(key, file);
				return { bytes: file.length };
			},
			abort: async () => {},
		};
	},
}));

describe.skipIf(!process.env.DATABASE_URL)(
	"Owner evidence and recovery",
	async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const {
			orders,
			documents,
			entities,
			orderItems,
			allocations,
			orderAliases,
			captures,
		} = await import("../ledger/schema");
		const { orderPayments } = await import("../ledger/payments-schema");
		const { exportArchives } = await import("./schema");
		const { storeDocument, readDocumentBytes } = await import(
			"../ledger/documents.server"
		);
		const { markEvidenceForOwner, unlinkForOwner, deleteEvidenceForOwner } =
			await import("../ledger/evidence.server");
		const { missingEvidenceForOrder } = await import(
			"../ledger/attachment-scope"
		);
		const {
			previewShareForOwner,
			findSharedDocumentForGrantee,
			createShareForOwner,
			getSharedOrderForGrantee,
		} = await import("../sharing/sharing.server");
		const {
			buildExportArchive,
			deleteExportArchiveForOwner,
			findReadyArchiveForOwner,
		} = await import("./export.server");
		const { receiptForOwner, deliveryStatusForOwner, browserAccount } =
			await import("../ingress/enrichment/delivery.server");
		const ownerId = crypto.randomUUID(),
			other = crypto.randomUUID();
		afterAll(async () => {
			await db.delete(user).where(inArray(user.id, [ownerId, other]));
		});
		it("preserves secondary links without widening structured lines, restores missing objects and retains failed deletion keys", async () => {
			await db.insert(user).values(
				[ownerId, other].map((id) => ({
					id,
					email: `${id}@example.test`,
					name: "Fixture",
				})),
			);
			const [business, personal] = await db
				.insert(entities)
				.values([
					{ ownerId, name: "Studio", kind: "business" },
					{ ownerId, name: "Private", kind: "personal" },
				])
				.returning();
			if (!business || !personal) throw Error();
			const [first, mixed, foreign] = await db
				.insert(orders)
				.values([
					{ ownerId, source: "ebay", externalOrderId: "first" },
					{
						ownerId,
						source: "ebay",
						externalOrderId: "second",
						entityId: personal.id,
					},
					{ ownerId: other, source: "ebay", externalOrderId: "first" },
				])
				.returning();
			if (!first || !mixed || !foreign) throw Error();
			const orderId = mixed.id;
			await db.insert(orderAliases).values({
				ownerId,
				orderId,
				source: "ebay",
				externalOrderId: "alias",
				formerId: crypto.randomUUID(),
			});
			await db.insert(orderItems).values([
				{ orderId, entityId: business.id, title: "Paper" },
				{ orderId, title: "Private purchase" },
			]);
			await db.insert(allocations).values([
				{ orderId, entityId: business.id, currency: "USD", amountMinor: 250 },
				{ orderId, entityId: personal.id, currency: "USD", amountMinor: 500 },
			]);
			await db.insert(orderPayments).values({
				ownerId,
				orderId,
				id: crypto.randomUUID(),
				amountMinor: 750,
				currency: "USD",
				kind: "balance",
				paidOn: "2026-04-21",
			});
			const bytes = Buffer.from("Paper and private purchase");
			const file = {
				ownerId,
				bytes,
				fileName: "receipt.txt",
				kind: "receipt" as const,
				contentType: "text/plain",
			};
			const doc = await storeDocument({ ...file, orderId: first.id });
			await expect(
				storeDocument({ ...file, orderId: foreign.id }),
			).rejects.toThrow();
			const missing = () =>
				db
					.select({ id: orders.id })
					.from(orders)
					.where(
						and(eq(orders.ownerId, ownerId), missingEvidenceForOrder(ownerId)),
					);
			expect(await missing()).toEqual([{ id: orderId }]);
			await markEvidenceForOwner(ownerId, orderId, "No invoice");
			expect(await missing()).toEqual([]);
			await markEvidenceForOwner(ownerId, orderId, null);
			expect(
				await storeDocument({
					...file,
					source: "ebay",
					externalOrderId: "alias",
				}),
			).toEqual({ id: doc.id, orderId, duplicate: true });
			expect(await missing()).toEqual([]);
			await expect(deleteEvidenceForOwner(ownerId, doc.id)).rejects.toThrow();
			const installation = crypto.randomUUID(),
				requestId = crypto.randomUUID();
			await receiptForOwner(
				ownerId,
				{
					installation,
					build: "1.0.0",
					account: browserAccount(ownerId),
					recorder: false,
				},
				requestId,
				{
					documentId: doc.id,
					documentSource: "ebay",
					documentExternalOrderId: "alias",
					duplicate: true,
				},
			);
			expect(
				(await deliveryStatusForOwner(ownerId, installation, [requestId]))
					.receipts[0]?.orderIds,
			).toEqual([orderId]);
			const target = { entityId: business.id, email: "viewer@example.test" };
			const preview = await previewShareForOwner(ownerId, target);
			expect(preview.orders).toHaveLength(1);
			expect(preview.orders[0]?.items.map((x) => x.title)).toEqual(["Paper"]);
			expect(preview.orders[0]?.documents.map((x) => x.id)).toEqual([doc.id]);
			await expect(previewShareForOwner(other, target)).rejects.toThrow();
			const grant = {
				shareId: crypto.randomUUID(),
				viewerId: other,
				ownerId,
				entityId: business.id,
				entity: {
					name: "Studio",
					shortName: null,
					color: "sky",
					kind: "business",
				},
			};
			expect((await findSharedDocumentForGrantee(grant, doc.id))?.orderId).toBe(
				orderId,
			);
			expect(
				await findSharedDocumentForGrantee(
					{ ...grant, ownerId: other },
					doc.id,
				),
			).toBeNull();
			expect(
				(await getSharedOrderForGrantee(grant, orderId)).items.map(
					(x) => x.title,
				),
			).toEqual(["Paper"]);
			const extra = await storeDocument({
				...file,
				kind: "invoice",
				orderId,
				bytes: Buffer.from("More"),
			});
			await expect(
				createShareForOwner(ownerId, {
					...target,
					previewHash: preview.previewHash,
				}),
			).rejects.toThrow("Preview again");
			const [stored] = await db
				.select()
				.from(documents)
				.where(eq(documents.id, doc.id));
			if (!stored) throw Error();
			const { encodeCompactedBody } = await import("../ops/retention");
			const { loadCaptureBody } = await import("../ops/compaction.server");
			const original = { bodyText: "Synthetic source body", bodyJson: null };
			const compact = encodeCompactedBody(original);
			const pointer = {
				storageKey: crypto.randomUUID(),
				bytes: compact.bytes,
				sha256: createHash("sha256").update(compact.gzip).digest("hex"),
			};
			const [capture] = await db
				.insert(captures)
				.values({
					ownerId,
					id: crypto.randomUUID(),
					source: "ebay",
					kind: "page_text",
					trigger: "manual",
					pageUrl: "https://example.test/",
					capturedAt: new Date(),
					contentHash: "synthetic",
					bodyJson: { compacted: pointer },
				})
				.returning();
			if (!capture) throw Error();
			objects.delete(stored.storageKey);
			await expect(loadCaptureBody(capture)).rejects.toThrow();
			async function build() {
				const [archive] = await db
					.insert(exportArchives)
					.values({ ownerId })
					.returning();
				if (!archive) throw Error();
				await buildExportArchive(archive.id);
				const ready = await findReadyArchiveForOwner(ownerId, archive.id);
				if (!ready?.storageKey) throw Error();
				const zip = await JSZip.loadAsync(
					await readDocumentBytes(ready.storageKey),
				);
				const manifest = JSON.parse(
					(await zip.file("manifest.json")?.async("string")) ?? "{}",
				);
				expect(manifest.counts).toMatchObject({
					orders: 2,
					order_payments: 1,
					document_links: 1,
					refunds: 0,
					assets: 0,
					statement_transactions: 0,
					transaction_matches: 0,
					budgets: 0,
					order_aliases: 1,
					export_attempts: 0,
				});
				expect(
					await zip.file("data/captures.json")?.async("string"),
				).not.toContain(pointer.storageKey);
				expect(
					await zip.file("data/documents.json")?.async("string"),
				).not.toContain(stored.storageKey);
				return { archive, manifest, zip };
			}
			const partial = await build();
			expect(partial.manifest.skipped).toMatchObject([
				{ id: doc.id, reason: "read_failed" },
			]);
			expect(partial.manifest.index[0].id).toBe(extra.id);
			objects.set(stored.storageKey, bytes);
			objects.set(pointer.storageKey, compact.gzip);
			expect(await loadCaptureBody(capture)).toMatchObject(original);
			const restored = await build();
			expect(restored.manifest.skipped).toEqual([]);
			const entry = restored.manifest.index.find(
				(item: { id: string }) => item.id === doc.id,
			);
			expect(entry).toMatchObject({
				sha256: stored.sha256,
				linkedOrderIds: [orderId],
				orderId: first.id,
			});
			expect(await restored.zip.file(entry.path)?.async("nodebuffer")).toEqual(
				bytes,
			);
			offline = true;
			await expect(
				deleteExportArchiveForOwner(ownerId, restored.archive.id),
			).rejects.toThrow("Retry deletion");
			expect(
				(await findReadyArchiveForOwner(ownerId, restored.archive.id))
					?.storageKey,
			).toBeTruthy();
			offline = false;
			await deleteExportArchiveForOwner(ownerId, restored.archive.id);
			await unlinkForOwner(ownerId, doc.id, first.id);
			expect((await findSharedDocumentForGrantee(grant, doc.id))?.orderId).toBe(
				orderId,
			);
			await unlinkForOwner(ownerId, doc.id, orderId);
			expect(await findSharedDocumentForGrantee(grant, doc.id)).toBeNull();
			expect(await readDocumentBytes(stored.storageKey)).toEqual(bytes);
		}, 20000);
	},
);
