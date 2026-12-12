import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviewInput } from "./review-input";

describe.skipIf(!process.env.DATABASE_URL)(
	"Order transition identities",
	async () => {
		const { db } = await import("#/db");
		const { user, orders, entities, rules, categories, ledgerTransitions } =
			await import("#/db/schema");
		const { updateOrderForOwner: update, bulkUpdateOrdersForOwner: bulk } =
			await import("./ledger.server");
		const { applyRulesToNewOrder } = await import("./process.server");
		const { previewReviewForOwner: preview, commitReviewForOwner: commit } =
			await import("./review-plan.server");
		const ownerId = crypto.randomUUID(),
			entityId = crypto.randomUUID(),
			categoryId = crypto.randomUUID();
		const first = crypto.randomUUID(),
			second = crypto.randomUUID(),
			third = crypto.randomUUID(),
			fourth = crypto.randomUUID();
		const events = () =>
			db
				.select()
				.from(ledgerTransitions)
				.where(eq(ledgerTransitions.ownerId, ownerId))
				.orderBy(ledgerTransitions.eventId);
		beforeAll(async () => {
			await db.insert(user).values({
				id: ownerId,
				name: "Test",
				email: `${ownerId}@example.test`,
			});
			await db
				.insert(entities)
				.values({ id: entityId, ownerId, name: "Studio", kind: "business" });
			await db
				.insert(categories)
				.values({ id: categoryId, ownerId, name: "Tools" });
			await db.insert(orders).values(
				[first, second, third, fourth].map((id) => ({
					id,
					externalOrderId: id,
					ownerId,
					source: "amazon",
					totalMinor: 100,
					currency: "USD",
					categoryId,
				})),
			);
			await db.insert(rules).values({
				ownerId,
				name: "Assign",
				conditions: [{ field: "source", op: "equals", value: "amazon" }],
				actions: { entityId, file: true, categoryId },
			});
		});
		afterAll(async () => {
			await db.delete(user).where(eq(user.id, ownerId));
		});
		it("records one pair for concurrent assignment and filing, and skips bulk repeats", async () => {
			const set = { entityId, reviewState: "filed" as const };
			await Promise.all([
				update(ownerId, { id: first, ...set }),
				update(ownerId, { id: first, ...set }),
			]);
			const initial = await events();
			expect(initial.map((r) => r.type).sort()).toEqual([
				"order.assigned",
				"order.filed",
			]);
			await bulk(ownerId, { ids: [first, second], ...set });
			const next = await events();
			expect(next).toHaveLength(4);
			await bulk(ownerId, { ids: [first, second], ...set });
			expect(await events()).toEqual(next);
			await update(ownerId, { id: first, reviewState: "inbox" });
			await update(ownerId, { id: first, ...set });
			expect(await events()).toHaveLength(5);
		});
		it("rolls back with rule application and preserves manual clears on replay", async () => {
			const before = await events();
			await update(ownerId, { id: third, categoryId: null });
			await expect(
				db.transaction(async (tx) => {
					await applyRulesToNewOrder(tx, ownerId, third);
					throw new Error("abort");
				}),
			).rejects.toThrow("abort");
			expect(await events()).toEqual(before);
			await db.transaction((tx) => applyRulesToNewOrder(tx, ownerId, third));
			const after = await events();
			expect(after.length).toBe(before.length + 2);
			await db.transaction((tx) => applyRulesToNewOrder(tx, ownerId, third));
			expect(await events()).toEqual(after);
			const [row] = await db.select().from(orders).where(eq(orders.id, third));
			expect(row?.categoryId).toBeNull();
		});
		it("records only actual reviewed transitions", async () => {
			const before = await events();
			const input = reviewInput.parse({
				mode: "manual",
				ids: [fourth],
				changes: { entityId, reviewState: "filed" },
			});
			const plan = await preview(ownerId, input);
			await commit(ownerId, input, plan.token);
			const after = await events();
			expect(after.length).toBe(before.length + 2);
			await commit(ownerId, input, (await preview(ownerId, input)).token);
			expect(await events()).toEqual(after);
		});
	},
);
