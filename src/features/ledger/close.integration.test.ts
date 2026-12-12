import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe.skipIf(!process.env.DATABASE_URL)("close report", async () => {
	const { db } = await import("#/db");
	const { user } = await import("#/db/schema");
	const s = await import("./schema");
	const { refunds } = await import("../lifecycle/schema");
	const { orderPayments } = await import("./payments-schema");
	const { getInsightsForOwner } = await import("./insights.server");
	const { readReportForOwner } = await import("./close.server");
	const { getReimbursementsForOwner } = await import("./ledger.server");
	const { listClaims } = await import("../agent-api/service.server");
	const ownerId = crypto.randomUUID(),
		orderId = crypto.randomUUID(),
		a = crypto.randomUUID(),
		b = crypto.randomUUID(),
		categoryId = crypto.randomUUID(),
		method = crypto.randomUUID();
	const range = { from: "2025-01-01", to: "2025-02-01" };
	const base = {
		ownerId,
		orderDate: range.from,
		source: "manual",
		currency: "JPY",
	};
	beforeAll(async () => {
		await db.insert(user).values({
			id: ownerId,
			name: "Report",
			email: `${ownerId}@example.test`,
		});
		await db.insert(s.entities).values([
			{ id: a, name: "A", kind: "personal", ownerId },
			{ id: b, name: "B", kind: "business", ownerId },
		]);
		await db
			.insert(s.categories)
			.values({ ownerId, id: categoryId, name: "Travel" });
		await db
			.insert(s.paymentMethods)
			.values({ ownerId, id: method, label: "Test", payingEntityId: a });
		await db.insert(s.orders).values([
			{
				...base,
				id: orderId,
				entityId: a,
				totalMinor: 100,
				externalOrderId: "split",
				paymentMethodId: method,
			},
			{ ...base, externalOrderId: "unknown" },
			{ ...base, externalOrderId: "zero", totalMinor: 0 },
			{ ...base, externalOrderId: "other", currency: "USD", totalMinor: 200 },
		]);
		await db.insert(s.allocations).values([
			{ orderId, entityId: a, currency: "JPY", amountMinor: 60 },
			{
				orderId,
				entityId: b,
				currency: "JPY",
				amountMinor: 40,
				reimbursable: true,
				reimbursementStatus: "pending",
				categoryBreakdown: [
					{ categoryId, amountMinor: 15 },
					{ categoryId: null, amountMinor: 25 },
				],
			},
		]);
		await db.insert(refunds).values({
			ownerId,
			orderId,
			currency: "JPY",
			amountMinor: 10,
			status: "refunded",
		});
		await db.insert(orderPayments).values({
			ownerId,
			orderId,
			id: crypto.randomUUID(),
			amountMinor: 80,
			paidOn: range.from,
			currency: "JPY",
			kind: "deposit",
		});
	});
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, ownerId));
	});
	it("scopes a secondary entity to its own cost, evidence, net pending and categories", async () => {
		const filtered = await getInsightsForOwner(ownerId, {
			...range,
			entityId: b,
		});
		expect(filtered.bySource).toMatchObject([
			{ source: "manual", amountMinor: 40, orders: 1 },
		]);
		expect(filtered.missingInvoices).toMatchObject([
			{ id: orderId, totalMinor: 40, entityId: b },
		]);
		expect(filtered.byCategory).toMatchObject([
			{ name: "Travel", amountMinor: 15 },
			{ name: null, amountMinor: 25 },
		]);
		expect(filtered.totals).toMatchObject([
			{
				orders: 1,
				verifiedMinor: 40,
				allocatedMinor: 40,
				refundedMinor: 4,
				netMinor: 36,
				pendingMinor: 36,
				confirmedMinor: null,
				recordedMinor: null,
				business: 1,
				withEvidence: 0,
			},
		]);
		const all = await getInsightsForOwner(ownerId, range);
		expect(all.totals.find((t) => t.currency === "JPY")).toMatchObject({
			orders: 3,
			unknown: 1,
			amountMinor: 100,
			recordedMinor: 80,
			netMinor: 90,
		});
		expect((await readReportForOwner(crypto.randomUUID(), range)).rows).toEqual(
			[],
		);
	});
	it("conserves the granted slice in preview, summary, order and CSV after a category-specific refund", async () => {
		const sharing = await import("../sharing/sharing.server");
		const grant = {
			ownerId,
			entityId: b,
			viewerId: crypto.randomUUID(),
			shareId: crypto.randomUUID(),
			entity: {
				name: "Studio",
				shortName: null,
				kind: "business",
				color: "sky",
			},
		};
		const [item] = await db
			.insert(s.orderItems)
			.values({ orderId, title: "Ticket", entityId: b, categoryId })
			.returning();
		if (!item) throw Error();
		const [credit] = await db
			.insert(refunds)
			.values({
				ownerId,
				orderId,
				currency: "JPY",
				amountMinor: 5,
				orderItemId: item.id,
				status: "refunded",
			})
			.returning();
		if (!credit) throw Error();
		try {
			const detail = await sharing.getSharedOrderForGrantee(grant, orderId);
			const rows = await sharing.listSharedOrdersForGrantee(grant, range);
			const preview = await sharing.previewShareForOwner(ownerId, {
				entityId: b,
				email: "viewer@example.test",
			});
			const summary = await sharing.getSharedSummaryForGrantee(grant, range);
			for (const row of [detail.allocation, rows.rows[0], preview.orders[0]])
				expect(row).toMatchObject({
					amountMinor: 40,
					refundedMinor: 9,
					netMinor: 31,
					categoryBreakdown: [
						{ name: "Travel", amountMinor: 15, refundedMinor: 6, netMinor: 9 },
						{ name: null, amountMinor: 25, refundedMinor: 3, netMinor: 22 },
					],
				});
			expect(summary.totals).toMatchObject([
				{ totalMinor: 40, refundedMinor: 9, netMinor: 31 },
			]);
			expect(summary.byCategory.map((p) => p.netMinor)).toEqual([9, 22]);
			const { csv } = await sharing.exportSharedCsvForGrantee(grant, range);
			expect(csv).toContain("category,gross,refunded,net,currency");
			expect(csv).toContain("Travel,15,6,9,JPY");
			expect(csv).toContain("Uncategorized,25,3,22,JPY");
			expect(csv.trim().split("\n")).toHaveLength(3);
		} finally {
			await db.delete(refunds).where(eq(refunds.id, credit.id));
			await db.delete(s.orderItems).where(eq(s.orderItems.id, item.id));
		}
	});
	it("keeps submitted history after page 100, including totals for empty pages", async () => {
		await db.insert(s.claims).values(
			Array.from({ length: 103 }, () => ({
				ownerId,
				payerEntityId: a,
				owingEntityId: b,
				currency: "JPY",
				status: "submitted" as const,
				totalMinor: 1,
			})),
		);
		expect((await getReimbursementsForOwner(ownerId)).claims).toHaveLength(103);
		const page = await listClaims(ownerId, {
			limit: 100,
			offset: 100,
			status: "submitted",
		});
		expect(page.total).toBe(103);
		expect(page.claims).toHaveLength(3);
		expect((await listClaims(ownerId, { limit: 100, offset: 200 })).total).toBe(
			103,
		);
	});
});
