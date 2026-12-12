import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectorError } from "../connectors/types";

vi.mock("../automation/notify.server", () => ({ notifyOwner: vi.fn() }));
describe.skipIf(!process.env.DATABASE_URL)(
	"export and event integrity",
	async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const { webhookEndpoints } = await import("../automation/schema");
		const { refunds } = await import("../lifecycle/schema");
		const { getProvider } = await import("../connectors/registry");
		const { encryptSecret } = await import("../connectors/crypto.server");
		const s = await import("./schema");
		const { pushExport } = await import("./export-push.server");
		const { queueExportsForOwner } = await import("./exports.server");
		const { sweepStuckExports } = await import("./maintenance.server");
		const {
			createManualOrderForOwner,
			updateOrderForOwner,
			updateOrderItemForOwner,
			getOrderForOwner,
		} = await import("./ledger.server");
		const { recordOrderCreated } = await import("./transitions.server");
		const ownerId = crypto.randomUUID(),
			entityId = crypto.randomUUID(),
			connectionId = crypto.randomUUID();
		const fake = vi
			.spyOn(getProvider("invoice_ninja"), "pushExpense")
			.mockResolvedValue({
				status: "created",
				warnings: [],
				remoteId: "synthetic",
			});
		beforeAll(async () => {
			await db.insert(user).values({
				id: ownerId,
				name: "Test",
				email: `${ownerId}@example.test`,
			});
			await db
				.insert(s.entities)
				.values({ id: entityId, name: "A", ownerId, kind: "business" });
			await db.insert(s.connections).values({
				id: connectionId,
				ownerId,
				entityId,
				name: "Books",
				provider: "invoice_ninja",
				config: { baseUrl: "https://example.test" },
				secretCiphertext: encryptSecret({ apiToken: crypto.randomUUID() }),
			});
			await db.insert(webhookEndpoints).values({
				ownerId,
				name: "events",
				url: "https://example.test/events",
				secretCiphertext: "test",
				events: ["order.created"],
			});
		});
		afterAll(async () => {
			fake.mockRestore();
			await db.delete(user).where(eq(user.id, ownerId));
		});
		async function create() {
			return (
				await createManualOrderForOwner(ownerId, {
					entityId,
					merchantName: "shop",
					total: "10",
					currency: "USD",
					orderDate: "2026-10-01",
					items: [
						{ title: "food", total: "6", quantity: 1 },
						{ title: "office", total: "4", quantity: 1 },
					],
				})
			).id;
		}
		async function queue(id: string) {
			expect(
				await queueExportsForOwner(ownerId, { orderIds: [id] }),
			).toMatchObject({ queued: 1 });
			const [row] = await db
				.select()
				.from(s.exports)
				.where(eq(s.exports.orderId, id));
			if (!row.attemptId) throw new Error("No attempt");
			return { ...row, attemptId: row.attemptId };
		}
		it("queues one event, conserves net split requests, checkpoints confirmed categories and prevents a second delivery", async () => {
			fake.mockClear();
			const id = await create();
			await db.transaction((tx) => recordOrderCreated(tx, ownerId, id));
			const events = await db
				.select()
				.from(s.ledgerTransitions)
				.where(
					and(
						eq(s.ledgerTransitions.ownerId, ownerId),
						eq(s.ledgerTransitions.identity, id),
					),
				);
			expect(events).toHaveLength(1);
			const { items } = await getOrderForOwner(ownerId, id);
			const [food, office] = await db
				.insert(s.categories)
				.values(["food", "office"].map((name) => ({ ownerId, name })))
				.returning();
			await updateOrderItemForOwner(ownerId, {
				itemId: items[0].id,
				categoryId: food.id,
			});
			await updateOrderItemForOwner(ownerId, {
				itemId: items[1].id,
				categoryId: office.id,
			});
			await db.insert(refunds).values({
				ownerId,
				orderId: id,
				orderItemId: items[0].id,
				status: "refunded",
				amountMinor: 200,
				currency: "USD",
			});
			const row = await queue(id);
			expect(row).toMatchObject({
				amountMinor: 800,
				entityId,
				currency: "USD",
			});
			const send = () => pushExport(row.id, false, row.attemptId);
			fake
				.mockResolvedValueOnce({
					status: "created",
					remoteId: "first",
					warnings: [],
				})
				.mockRejectedValueOnce(new ConnectorError("network", "offline"));
			await expect(send()).rejects.toThrow("offline");
			await Promise.all([send(), send()]);
			expect(fake.mock.calls.map((c) => c[1].amount)).toEqual([
				"4.00",
				"4.00",
				"4.00",
			]);
			expect(fake.mock.calls[1][1].reference).toEqual(
				fake.mock.calls[2][1].reference,
			);
			expect((await getOrderForOwner(ownerId, id)).exports).toMatchObject([
				{ status: "sent" },
			]);
			await updateOrderForOwner(ownerId, { id, entityId: null });
			expect((await getOrderForOwner(ownerId, id)).exports).toMatchObject([
				{ status: "stale", allocationId: null, amountMinor: 800 },
			]);
		});
		it("terminates retries, detects changed amounts and refuses obsolete jobs", async () => {
			const id = await create();
			const row = await queue(id);
			fake.mockRejectedValueOnce(new ConnectorError("network", "offline"));
			expect(
				await pushExport(row.id, false, row.attemptId, true),
			).toMatchObject({ status: "failed" });
			const retry = await queue(id);
			expect(retry.attemptId).toBe(row.attemptId);
			await db.insert(refunds).values({
				ownerId,
				orderId: id,
				status: "refunded",
				amountMinor: 100,
				currency: "USD",
			});
			expect(await pushExport(row.id, false, row.attemptId)).toMatchObject({
				status: "stale",
			});
			expect(
				await queueExportsForOwner(ownerId, { orderIds: [id], force: true }),
			).toMatchObject({ queued: 0 });
		});
		it("marks abandoned captures failed without treating no-order evidence as a failure", async () => {
			const id = crypto.randomUUID();
			await db.insert(s.captures).values({
				id,
				ownerId,
				source: "generic",
				kind: "html_snapshot",
				trigger: "auto",
				pageUrl: "https://example.test",
				capturedAt: new Date(),
				receivedAt: new Date(0),
				contentHash: id,
			});
			expect(await sweepStuckExports()).toMatchObject({ recovered: 1 });
			await sweepStuckExports();
			expect(
				await db
					.select()
					.from(s.ledgerTransitions)
					.where(
						and(
							eq(s.ledgerTransitions.ownerId, ownerId),
							eq(s.ledgerTransitions.identity, id),
						),
					),
			).toMatchObject([{ type: "capture.failed" }]);
		});
	},
);
