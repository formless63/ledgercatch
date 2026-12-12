import { eq } from "drizzle-orm";
import JSZip from "jszip";
import { expect, it, vi } from "vitest";

const objects = new Map<string, Uint8Array>();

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
	}),
}));
vi.mock("../backup/multipart.server", () => ({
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

const ownerId = vi.hoisted(() => crypto.randomUUID());
vi.mock("./ledger.server", async (original) => ({
	...(await original<typeof import("./ledger.server")>()),
	requireUser: async () => ({ id: ownerId }),
}));
vi.mock("../automation/notify.server", () => ({ notifyOwner: vi.fn() }));
const draft = vi.hoisted(() =>
	vi.fn().mockResolvedValue({ operationId: crypto.randomUUID() }),
);
vi.mock("#/lib/invoice-ninja.server", async (orig) => ({
	...(await orig<typeof import("#/lib/invoice-ninja.server")>()),
	applicationInvoiceNinja: { requestDraftInvoiceInTransaction: draft },
}));
it.skipIf(!process.env.DATABASE_URL)(
	"one mixed purchase through partial refund, submission, draft, replay, accounting and archive",
	async () => {
		const { db } = await import("#/db"),
			{ user } = await import("#/db/schema"),
			s = await import("./schema");
		const { processCapture } = await import("./process.server"),
			l = await import("./ledger.server"),
			{ refunds } = await import("../lifecycle/schema");
		const { bindings } = await import("#/integrations/invoice-ninja/schema"),
			{ invoiceNinjaClaimSettings } = await import("../automation/schema"),
			{ requestClaimDraftForOwner } = await import(
				"../automation/invoice-ninja.server"
			);
		const { encryptSecret } = await import("../connectors/crypto.server"),
			{ getProvider } = await import("../connectors/registry");
		const {
			getSharedOrderForGrantee,
			previewShareForOwner,
			listSharedOrdersForGrantee,
			exportSharedCsvForGrantee,
		} = await import("../sharing/sharing.server");
		const { storeDocument, readDocumentBytes } = await import(
			"./documents.server"
		);
		const { getInsights } = await import("../agent-api/service.server"),
			{ getInsightsForOwner } = await import("./insights.server");
		const { previewExports, queueExportsForOwner } = await import(
				"./exports.server"
			),
			{ pushExport } = await import("./export-push.server");
		const { exportArchives } = await import("../backup/schema"),
			{ buildExportArchive, findReadyArchiveForOwner } = await import(
				"../backup/export.server"
			);
		const fake = vi
			.spyOn(getProvider("invoice_ninja"), "pushExpense")
			.mockResolvedValue({ status: "created", warnings: [], remoteId: "fake" });
		const viewerId = crypto.randomUUID();
		try {
			await db.insert(user).values(
				[ownerId, viewerId].map((id) => ({
					id,
					name: "Test",
					email: `${id}@example.test`,
				})),
			);
			const [payer, biz] = await db
				.insert(s.entities)
				.values([
					{ ownerId, name: "payer", kind: "personal" },
					{ ownerId, name: "biz", kind: "business" },
				])
				.returning();
			const [method] = await db
				.insert(s.paymentMethods)
				.values({ ownerId, label: "Card", payingEntityId: payer.id })
				.returning();
			const [food, office] = await db
				.insert(s.categories)
				.values(["Food", "Office"].map((name) => ({ ownerId, name })))
				.returning();
			const entityId = biz.id,
				connectionId = crypto.randomUUID();
			await db.insert(s.connections).values({
				id: connectionId,
				ownerId,
				entityId,
				name: "Books",
				provider: "invoice_ninja",
				config: { baseUrl: "https://example.test" },
				secretCiphertext: encryptSecret({ apiToken: crypto.randomUUID() }),
			});
			await db.insert(invoiceNinjaClaimSettings).values({
				connectionId,
				ownerId,
				policy: {
					currency: "USD",
					currencyId: "1",
					configurationIdentity: "fixture",
					verifiedAt: new Date().toISOString(),
				},
			});
			await db.insert(bindings).values({
				id: crypto.randomUUID(),
				scopeKind: "user",
				scopeId: ownerId,
				localResourceId: `c-${connectionId}:${entityId}:test`,
				connectionId: `c-${connectionId}`,
				resourceKind: "client",
				remoteId: "test",
				createdAt: new Date(),
			});
			async function capture(externalOrderId: string) {
				const id = crypto.randomUUID();
				await db.insert(s.captures).values({
					id,
					ownerId,
					source: "ebay",
					channel: "import",
					kind: "import_row",
					trigger: "manual",
					pageUrl: "https://example.test/",
					capturedAt: new Date(),
					contentHash: id,
					bodyJson: {
						order: {
							externalOrderId,
							currency: "USD",
							orderDate: "2026-02-01",
							totalMinor: 10000,
							items: [
								{ title: "Private", quantity: 1, totalMinor: 5000 },
								{ title: "Lunch", quantity: 1, totalMinor: 3000 },
								{ title: "Paper", quantity: 1, totalMinor: 2000 },
							],
						},
					},
				});
				await processCapture(id);
				return id;
			}
			const original = await capture("first");
			const purchases = () =>
				db.select().from(s.orders).where(eq(s.orders.ownerId, ownerId));
			const [{ id }] = await purchases();
			await db.insert(s.orderAliases).values({
				orderId: id,
				ownerId,
				formerId: crypto.randomUUID(),
				source: "ebay",
				externalOrderId: "alias",
			});
			await l.updateOrderForOwner(ownerId, {
				id,
				entityId: payer.id,
				paymentMethodId: method.id,
			});
			const detail = () => l.getOrderForOwner(ownerId, id);
			const { items } = await detail();
			for (const item of items)
				if (item.title !== "Private")
					await l.updateOrderItemForOwner(ownerId, {
						itemId: item.id,
						entityId,
						categoryId: item.title === "Lunch" ? food.id : office.id,
					});
			const orderItemId = items.find((x) => x.title === "Lunch")?.id;
			if (!orderItemId) throw Error("Missing refund target");
			await (await import("../lifecycle/refunds.server")).createRefundForOwner(
				ownerId,
				{
					orderId: id,
					orderItemId,
					status: "refunded",
					amountMinor: 1000,
					currency: "USD",
				},
			);
			const bytes = Buffer.from("Private + Lunch + Paper");
			const doc = await storeDocument({
				ownerId,
				bytes,
				fileName: "test.txt",
				kind: "receipt",
				contentType: "text/plain",
				orderId: id,
			});
			await processCapture(original);
			const alias = await capture("alias");
			const a = (await detail()).allocations.find(
				(x) => x.entityId === entityId,
			);
			if (!a) throw Error("Missing business allocation");
			expect(a.amountMinor).toBe(5000);
			const {
				claimIds: [claimId],
			} = await l.createClaimForOwner(ownerId, { allocationIds: [a.id] });
			const request = () =>
				requestClaimDraftForOwner(ownerId, claimId, connectionId);
			const op = await request();
			await processCapture(original);
			await processCapture(alias);
			expect((await request()).operationId).toEqual(op.operationId);
			expect(draft).toHaveBeenCalledTimes(1);
			expect(draft.mock.calls[0][2].lines).toMatchObject([
				{ unitCost: "40.00" },
			]);
			expect(await purchases()).toHaveLength(1);
			const order = await detail();
			expect(order.items.find((x) => x.title === "Lunch")?.id).toBe(
				orderItemId,
			);
			const { orderListInput } = await import("./inputs");
			const inbox = await l.listOrdersForOwner(
				ownerId,
				orderListInput.parse({ view: "inbox", entityId }),
			);
			expect(inbox.orders).toMatchObject([
				{ id, documentCount: 1, totalMinor: 10000 },
			]);
			expect(order.documents).toMatchObject([{ id: doc.id }]);
			expect(
				await db.select().from(refunds).where(eq(refunds.ownerId, ownerId)),
			).toMatchObject([{ orderItemId }]);
			expect((await l.getClaimForOwner(ownerId, claimId)).lines).toMatchObject([
				{ amountMinor: 4000 },
			]);
			const selection = { orderIds: [id] };
			await expect(queueExportsForOwner(ownerId, selection)).rejects.toThrow(
				/mixed/,
			);
			const preview = await previewExports(selection);
			expect(preview.mixed).toBe(true);
			expect(
				await queueExportsForOwner(ownerId, {
					...selection,
					previewHash: preview.hash,
				}),
			).toMatchObject({ queued: 1 });
			const [row] = await db
				.select()
				.from(s.exports)
				.where(eq(s.exports.orderId, id));
			const { attemptId } = row;
			if (!attemptId) throw Error("Missing export attempt");
			const send = () => pushExport(row.id, false, attemptId);
			const { ConnectorError } = await import("../connectors/types");
			fake
				.mockResolvedValueOnce({
					status: "created",
					remoteId: "initial",
					warnings: [],
				})
				.mockRejectedValueOnce(new ConnectorError("network", "offline"));
			await expect(send()).rejects.toThrow("offline");
			const during = await getInsightsForOwner(ownerId, {
				entityId,
				from: "2026-01-01",
				to: "2026-03-01",
			});
			expect.soft(during.totals[0]?.exportedMinor).toBe(2000);
			await send();
			await send();
			expect(fake.mock.calls.map((c) => c[1].amount)).toEqual([
				"20.00",
				"20.00",
				"20.00",
			]);
			expect(
				JSON.stringify(fake.mock.calls.map((c) => c[1].lineSummary)),
			).not.toContain("Private");
			const events = await db
				.select()
				.from(s.ledgerTransitions)
				.where(eq(s.ledgerTransitions.ownerId, ownerId));
			expect(fake.mock.calls[1][1].reference).toEqual(
				fake.mock.calls[2][1].reference,
			);
			expect(fake.mock.calls[0][1].reference).not.toEqual(
				fake.mock.calls[1][1].reference,
			);
			for (const type of ["order.created", "claim.created", "export.sent"])
				expect.soft(events.filter((r) => r.type === type)).toHaveLength(1);
			const range = { entityId, from: "2026-01-01", to: "2026-03-01" };
			for (const read of [getInsights, getInsightsForOwner]) {
				const view = await read(ownerId, range);
				expect
					.soft(view.byCategory)
					.toEqual(
						expect.arrayContaining([
							expect.objectContaining({ name: "Food", amountMinor: 3000 }),
							expect.objectContaining({ name: "Office", amountMinor: 2000 }),
						]),
					);
				expect.soft(view.totals).toMatchObject([
					{
						amountMinor: 5000,
						refundedMinor: 1000,
						netMinor: 4000,
						exportedMinor: 4000,
						withEvidence: 1,
					},
				]);
			}
			const grant = {
				ownerId,
				entityId,
				shareId: crypto.randomUUID(),
				viewerId,
				entity: biz,
			};
			const shared = await getSharedOrderForGrantee(grant, id);
			expect(shared.items.map((x) => x.title)).toEqual(["Lunch", "Paper"]);
			expect(shared.documents).toMatchObject([{ id: doc.id }]);
			const visible = await previewShareForOwner(ownerId, {
				entityId,
				email: `${viewerId}@example.test`,
			});
			const list = await listSharedOrdersForGrantee(grant, {});
			for (const projection of [
				shared.allocation,
				visible.orders[0],
				list.rows[0],
			]) {
				expect(projection.categoryBreakdown).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							name: "Food",
							amountMinor: 3000,
							refundedMinor: 1000,
							netMinor: 2000,
						}),
						expect.objectContaining({
							name: "Office",
							amountMinor: 2000,
							refundedMinor: 0,
							netMinor: 2000,
						}),
					]),
				);
			}
			const { csv } = await exportSharedCsvForGrantee(grant, {});
			expect(csv).toContain("Food");
			expect(csv).toContain("Office");
			expect(csv).not.toContain("Private");
			const [archive] = await db
				.insert(exportArchives)
				.values({ ownerId })
				.returning();
			await buildExportArchive(archive.id);
			const ready = await findReadyArchiveForOwner(ownerId, archive.id);
			if (!ready?.storageKey) throw Error("Missing archive");
			const zip = await JSZip.loadAsync(
				await readDocumentBytes(ready.storageKey),
			);
			const manifest = JSON.parse(
				(await zip.file("manifest.json")?.async("string")) ?? "{}",
			);
			expect(manifest.counts).toMatchObject({
				orders: 1,
				order_items: 3,
				order_aliases: 1,
				refunds: 1,
				claim_lines: 1,
				export_attempts: 1,
				invoice_ninja_claim_drafts: 1,
				export_receipts: 2,
			});
			expect(manifest.skipped).toEqual([]);
			expect(
				await zip.file(manifest.index[0].path)?.async("nodebuffer"),
			).toEqual(bytes);
		} finally {
			fake.mockRestore();
			await db.delete(bindings).where(eq(bindings.scopeId, ownerId));
			await db.delete(user).where(eq(user.id, ownerId));
			await db.delete(user).where(eq(user.id, viewerId));
		}
	},
	20000,
);
