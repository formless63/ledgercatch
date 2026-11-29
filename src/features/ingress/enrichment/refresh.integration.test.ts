import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe.skipIf(!process.env.DATABASE_URL)(
	"individual order refresh",
	async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const { orders } = await import("#/features/ledger/schema");
		const { auditEvents } = await import("#/integrations/audit-log/schema");
		const { enrichmentTasks } = await import("../schema");
		const { refreshOrderDetailsForOwner: refresh } = await import(
			"./refresh.server"
		);
		const ownerId = `refresh-${crypto.randomUUID()}`;
		const otherId = `refresh-other-${crypto.randomUUID()}`;
		const invalidActor = `refresh-${"x".repeat(130)}`;
		let sequence = 0;

		async function makeOrder(owner = ownerId, source = "aliexpress") {
			const [row] = await db
				.insert(orders)
				.values({
					ownerId: owner,
					source,
					externalOrderId: `8000000000${String(sequence++).padStart(6, "0")}`,
					currency: "USD",
					totalMinor: 2500,
					taxMinor: 0,
				})
				.returning({ id: orders.id });
			return row.id;
		}
		async function taskFor(id: string) {
			const [task] = await db
				.select()
				.from(enrichmentTasks)
				.where(
					and(
						eq(enrichmentTasks.ownerId, ownerId),
						eq(enrichmentTasks.orderId, id),
					),
				);
			return task;
		}
		beforeAll(async () => {
			await db.insert(user).values(
				[ownerId, otherId, invalidActor].map((id) => ({
					id,
					name: "Synthetic refresh test",
					email: `${id}@example.test`,
				})),
			);
		});
		afterAll(async () => {
			for (const id of [ownerId, otherId, invalidActor])
				await db.delete(user).where(eq(user.id, id));
		});

		it("creates one audited extension task and is idempotent under concurrent requests", async () => {
			const id = await makeOrder();
			const results = await Promise.all([
				refresh(ownerId, id),
				refresh(ownerId, id),
			]);
			expect(results.map((r) => r.status).sort()).toEqual([
				"already_queued",
				"queued",
			]);
			const task = await taskFor(id);
			expect(task).toMatchObject({
				ownerId,
				orderId: id,
				kind: "extension_fetch",
				status: "pending",
				attempts: 0,
			});
			expect(task.url).toMatch(
				/^https:\/\/www\.aliexpress\.com\/p\/order\/detail\.html\?orderId=\d+$/,
			);
			const events = await db
				.select()
				.from(auditEvents)
				.where(eq(auditEvents.subjectId, id));
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({
				action: "enrichment.requested",
				actorType: "user",
				actorId: ownerId,
				metadata: { taskId: task.id },
			});
		});

		it.each([
			"failed",
			"done",
			"skipped",
		] as const)("reopens %s work with a fresh bounded attempt budget", async (status) => {
			const id = await makeOrder();
			await refresh(ownerId, id);
			const task = await taskFor(id);
			await db
				.update(enrichmentTasks)
				.set({
					status,
					attempts: 3,
					lastError: "Synthetic challenge",
					claimedAt: new Date(),
					finishedAt: new Date(),
				})
				.where(eq(enrichmentTasks.id, task.id));
			expect(await refresh(ownerId, id)).toEqual({ status: "queued" });
			expect(await taskFor(id)).toMatchObject({
				id: task.id,
				status: "pending",
				attempts: 0,
				lastError: null,
				claimedAt: null,
				finishedAt: null,
			});
		});

		it.each([
			"pending",
			"claimed",
		] as const)("does not reset %s work", async (status) => {
			const id = await makeOrder();
			await refresh(ownerId, id);
			const task = await taskFor(id);
			await db
				.update(enrichmentTasks)
				.set({ status, attempts: 2, claimedAt: new Date() })
				.where(eq(enrichmentTasks.id, task.id));
			const before = await taskFor(id);
			expect(await refresh(ownerId, id)).toEqual({ status: "already_queued" });
			expect(await taskFor(id)).toEqual(before);
		});

		it("rejects foreign and nonexistent orders without creating tasks", async () => {
			const foreign = await makeOrder(otherId);
			await expect(refresh(ownerId, foreign)).rejects.toThrow("NOT_FOUND");
			await expect(refresh(ownerId, crypto.randomUUID())).rejects.toThrow(
				"NOT_FOUND",
			);
			expect(
				await db
					.select()
					.from(enrichmentTasks)
					.where(eq(enrichmentTasks.orderId, foreign)),
			).toEqual([]);
		});

		it("leaves unsupported stores and malformed store IDs untouched", async () => {
			const unsupported = await makeOrder(ownerId, "generic");
			expect(await refresh(ownerId, unsupported)).toEqual({
				status: "unsupported",
			});
			expect(await taskFor(unsupported)).toBeUndefined();
			const malformed = await makeOrder();
			await db
				.update(orders)
				.set({
					externalOrderId: "not-a-store-id",
					orderUrl: "https://untrusted.example.test/order",
				})
				.where(eq(orders.id, malformed));
			expect(await refresh(ownerId, malformed)).toEqual({
				status: "unsupported",
			});
			expect(await taskFor(malformed)).toBeUndefined();
		});

		it("rolls back the task if required auditing rejects the actor", async () => {
			const id = await makeOrder(invalidActor);
			await expect(refresh(invalidActor, id)).rejects.toThrow();
			expect(
				await db
					.select()
					.from(enrichmentTasks)
					.where(eq(enrichmentTasks.orderId, id)),
			).toEqual([]);
		});
	},
);
