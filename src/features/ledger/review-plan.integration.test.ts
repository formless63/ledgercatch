import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { orderListInput, ruleInput } from "./inputs";
import { reviewInput } from "./review-input";

vi.mock("./outbound.server", () => ({ emitOrderEvent: vi.fn() }));
describe.skipIf(!process.env.DATABASE_URL)(
	"Guarded inbox changes",
	async () => {
		const { db } = await import("#/db");
		const { user, orders, rules, categories, entities, orderItems } =
			await import("#/db/schema");
		const {
			previewReviewForOwner: preview,
			commitReviewForOwner: commit,
			undoReviewForOwner: undo,
		} = await import("./review-plan.server");
		const { reviewScopeForOwner } = await import("./review-views.server");
		const { updateOrderForOwner, previewInboxDraftForOwner } = await import(
			"./ledger.server"
		);
		const ownerId = crypto.randomUUID(),
			other = crypto.randomUUID(),
			categoryId = crypto.randomUUID(),
			second = crypto.randomUUID(),
			id = crypto.randomUUID(),
			foreign = crypto.randomUUID();
		const draft = ruleInput.parse({
			name: "Assign",
			conditions: [{ field: "source", op: "equals", value: "amazon" }],
			actions: { categoryId },
		});
		const request = { mode: "rules" } as const;
		beforeAll(async () => {
			await db.insert(user).values(
				[ownerId, other].map((id) => ({
					id,
					name: "Test",
					email: `${id}@example.test`,
				})),
			);
			await db
				.insert(categories)
				.values([categoryId, second].map((id) => ({ id, ownerId, name: id })));
			await db.insert(orders).values(
				Array.from({ length: 304 }, (_, i) => ({
					ownerId: i === 303 ? other : ownerId,
					id: i === 0 ? id : i === 303 ? foreign : crypto.randomUUID(),
					merchantName: "Sample",
					source: "amazon",
					externalOrderId: `fixture${i}`,
					currency: i === 0 ? "CAD" : "USD",
					totalMinor: i === 1 ? null : 125,
				})),
			);
		});
		afterAll(async () => {
			await db.delete(user).where(inArray(user.id, [ownerId, other]));
		});
		it("includes every matching order and preserves explicit clears on conflicting replay", async () => {
			const scope = await reviewScopeForOwner(
				ownerId,
				orderListInput.parse({ view: "inbox", limit: 300 }),
			);
			expect(scope.rows).toHaveLength(303);
			expect(scope.groups[0]?.ids).toHaveLength(303);
			expect(scope.counts?.total).toBe(1);
			expect(
				(await previewInboxDraftForOwner(ownerId, draft)).matches,
			).toHaveLength(303);
			await db.insert(rules).values([
				{ ownerId, ...draft },
				{
					ownerId,
					...draft,
					name: "Conflict",
					priority: draft.priority + 1,
					actions: { categoryId: second },
				},
			]);
			const initial = await preview(ownerId, request);
			expect(initial.changed).toBe(303);
			expect(initial.totals).toContainEqual({
				currency: "USD",
				count: 302,
				amountMinor: 301 * 125,
				unknown: 1,
			});
			await updateOrderForOwner(ownerId, { id, categoryId: null });
			await expect(commit(ownerId, request, initial.token)).rejects.toThrow(
				/changed/,
			);
			const plan = await preview(ownerId, request);
			expect(plan.rows.find((r) => r.id === id)).toMatchObject({
				preserved: ["categoryId"],
				conflicts: ["categoryId"],
			});
			const saved = await commit(ownerId, request, plan.token);
			expect(saved.changed).toBe(302);
			expect((await preview(ownerId, request)).changed).toBe(0);
			await expect(undo(other, String(saved.batchId))).rejects.toThrow();
			expect((await undo(ownerId, String(saved.batchId))).changed).toBe(302);
		}, 20000);
		it("rechecks item changes, suggests only consistent approvals and undoes assignments", async () => {
			const entityId = crypto.randomUUID();
			await db
				.insert(entities)
				.values({ ownerId, id: entityId, name: "Office", kind: "business" });
			const filters = orderListInput.parse({ view: "inbox", q: "Sample" });
			const scope = await reviewScopeForOwner(ownerId, filters);
			const ids = scope.rows.slice(0, 3).map((r) => r.id);
			const input = reviewInput.parse({
				mode: "manual",
				ids,
				filters,
				changes: { entityId },
			});
			const first = await preview(ownerId, input);
			await db.insert(orderItems).values(
				ids.map((orderId) => ({
					orderId,
					position: 0,
					title: "Blue widget",
					sku: "ITEM-001",
					totalMinor: 125,
				})),
			);
			await expect(commit(ownerId, input, first.token)).rejects.toThrow(
				/changed/,
			);
			const updated = await preview(ownerId, input);
			const batch = await commit(ownerId, input, updated.token);
			const next = await reviewScopeForOwner(ownerId, filters);
			expect(next.suggestions).toMatchObject([{ count: 3, entityId }]);
			expect(next.groups.find((g) => g.field === "sku")?.ids).toHaveLength(3);
			expect((await undo(ownerId, String(batch.batchId))).changed).toBe(3);
			expect((await reviewScopeForOwner(ownerId, filters)).suggestions).toEqual(
				[],
			);
		});
		it("rejects hidden IDs, warns on unallocated filing and blocks stale undo", async () => {
			const input = reviewInput.parse({
				mode: "manual",
				ids: [id],
				changes: { reviewState: "filed" },
				filters: { view: "inbox" },
			});
			await expect(
				preview(ownerId, {
					mode: "manual",
					changes: { categoryId },
					ids: [foreign],
				}),
			).rejects.toThrow();
			const plan = await preview(ownerId, input);
			expect(plan.unallocated).toBe(1);
			const saved = await commit(ownerId, input, plan.token);
			await db
				.update(orders)
				.set({ notes: "Changed" })
				.where(eq(orders.id, id));
			await expect(undo(ownerId, String(saved.batchId))).rejects.toThrow(
				/changed/,
			);
		});
	},
);
