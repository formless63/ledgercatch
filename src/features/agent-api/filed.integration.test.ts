import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

it.skipIf(!process.env.DATABASE_URL)(
	"keeps mixed-order evidence and unrelated lines out of a filed allocation",
	async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const { orders, entities, allocations, orderItems, documents } =
			await import("#/features/ledger/schema");
		const { refunds } = await import("#/features/lifecycle/schema");
		const { filedForOwner } = await import("./filed.server");
		const ownerId = crypto.randomUUID(),
			entityId = crypto.randomUUID(),
			other = crypto.randomUUID(),
			orderId = crypto.randomUUID();
		await db.insert(user).values({
			id: ownerId,
			name: "Synthetic",
			email: ownerId + "@example.test",
		});
		try {
			await db.insert(entities).values(
				[entityId, other].map((id) => ({
					id,
					ownerId,
					name: id,
					kind: "business" as const,
				})),
			);
			await db.insert(orders).values({
				id: orderId,
				ownerId,
				entityId,
				notes: "private",
				externalOrderId: "sample",
				source: "generic",
				reviewState: "filed",
				currency: "USD",
			});
			await db.insert(allocations).values(
				[entityId, other].map((entityId) => ({
					entityId,
					orderId,
					currency: "USD",
					amountMinor: 51,
				})),
			);
			await db.insert(orderItems).values([
				{ orderId, entityId, title: "eligible" },
				{ orderId, entityId: other, title: "private" },
			]);
			await db.insert(documents).values({
				orderId,
				ownerId,
				kind: "receipt",
				fileName: "private",
				storageKey: "private",
				sha256: "private",
				contentType: "application/pdf",
				sizeBytes: 1,
			});
			await db.insert(refunds).values({
				ownerId,
				orderId,
				status: "refunded",
				refundedAt: "2027-01-02",
				amountMinor: 11,
				currency: "USD",
			});
			const page = await filedForOwner(ownerId, { entityId });
			expect(page.rows).toMatchObject([
				{
					gross: 51,
					mixed: true,
					receipts: [],
					notes: null,
					lines: [{ title: "eligible" }],
					refunds: [{ amount: 6, date: "2027-01-02" }],
				},
			]);
			expect(JSON.stringify(page)).not.toContain("private");
			expect((await filedForOwner("foreign", { entityId })).rows).toEqual([]);
		} finally {
			await db.delete(user).where(eq(user.id, ownerId));
		}
	},
);
