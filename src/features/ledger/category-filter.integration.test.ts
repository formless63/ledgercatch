import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe.skipIf(!process.env.DATABASE_URL)(
	"order category filters",
	async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const { orders, categories, orderItems } = await import("./schema");
		const { listOrdersForOwner, bulkUpdateOrdersForOwner } = await import(
			"./ledger.server"
		);
		const { orderListInput } = await import("./inputs");
		const ownerId = `category-filter-${crypto.randomUUID()}`;
		const foreignId = `category-filter-other-${crypto.randomUUID()}`;
		const categoryIds = Array.from({ length: 3 }, () => crypto.randomUUID());
		const orderIds = Array.from({ length: 5 }, () => crypto.randomUUID());
		const list = (input: Parameters<typeof orderListInput.parse>[0]) =>
			listOrdersForOwner(ownerId, orderListInput.parse(input));

		beforeAll(async () => {
			await db.insert(user).values(
				[ownerId, foreignId].map((id) => ({
					id,
					name: "Synthetic category test",
					email: `${id}@example.test`,
				})),
			);
			await db.insert(categories).values(
				categoryIds.map((id, index) => ({
					id,
					ownerId: index === 2 ? foreignId : ownerId,
					name: `Category ${index}`,
					archivedAt: index === 1 ? new Date() : null,
				})),
			);
			await db.insert(orders).values(
				orderIds.map((id, index) => ({
					id,
					ownerId: index === 4 ? foreignId : ownerId,
					source: index === 1 ? "amazon" : "generic",
					externalOrderId: `CATEGORY-TEST-${index}`,
					categoryId:
						index === 2 ? categoryIds[0] : index === 3 ? categoryIds[1] : null,
					itemsText: index === 0 ? "ESP32 module" : "Other purchase",
					currency: "USD",
					totalMinor: 1000 + index,
					orderDate: `2026-10-0${index + 1}`,
				})),
			);
			// An item override does not silently categorize its parent order.
			await db.insert(orderItems).values({
				orderId: orderIds[0],
				position: 0,
				title: "ESP32 module",
				categoryId: categoryIds[0],
			});
		});
		afterAll(async () => {
			await db.delete(user).where(inArray(user.id, [ownerId, foreignId]));
		});

		it("lists uncategorized orders before pagination and combines with text/store filters", async () => {
			const first = await list({
				categoryId: "uncategorized",
				limit: 1,
				sort: "date_asc",
			});
			expect(first.total).toBe(2);
			expect(first.orders.map((o) => o.id)).toEqual([orderIds[0]]);
			const second = await list({
				categoryId: "uncategorized",
				limit: 1,
				offset: 1,
				sort: "date_asc",
			});
			expect(second.orders.map((o) => o.id)).toEqual([orderIds[1]]);
			expect(
				(await list({ categoryId: "uncategorized", q: "ESP32" })).orders.map(
					(o) => o.id,
				),
			).toEqual([orderIds[0]]);
			expect(
				(
					await list({ categoryId: "uncategorized", source: "amazon" })
				).orders.map((o) => o.id),
			).toEqual([orderIds[1]]);
		});

		it("filters specific and archived categories without exposing other owners", async () => {
			expect(
				(await list({ categoryId: categoryIds[0] })).orders.map((o) => o.id),
			).toEqual([orderIds[2]]);
			expect(
				(await list({ categoryId: categoryIds[1] })).orders.map((o) => o.id),
			).toEqual([orderIds[3]]);
			expect((await list({ categoryId: categoryIds[2] })).orders).toEqual([]);
			expect((await list({})).total).toBe(4);
		});

		it("removes resolved orders from uncategorized results and supports clearing them again", async () => {
			await bulkUpdateOrdersForOwner(ownerId, {
				ids: [orderIds[0]],
				categoryId: categoryIds[0],
			});
			expect(
				(await list({ categoryId: "uncategorized" })).orders.map((o) => o.id),
			).toEqual([orderIds[1]]);
			expect((await list({ categoryId: categoryIds[0] })).total).toBe(2);
			await bulkUpdateOrdersForOwner(ownerId, {
				ids: [orderIds[0]],
				categoryId: null,
			});
			expect((await list({ categoryId: "uncategorized" })).total).toBe(2);
			const [foreign] = await db
				.select()
				.from(orders)
				.where(eq(orders.id, orderIds[4]));
			expect(foreign.categoryId).toBeNull();
		});
	},
);
