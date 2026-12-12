import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { computeAllocations } from "./allocation";
import { exactMinor } from "./amount";
import { manualOrderInput } from "./inputs";

vi.mock("./outbound.server", () => ({
	afterClaims: vi.fn(),
	emitOrderEvent: vi.fn(),
	emitClaimPaid: vi.fn(),
}));

it("preserves every minor unit across participating entities and categories", () => {
	const order = {
		currency: "JPY",
		entityId: "A",
		categoryId: null,
		totalMinor: 3,
		subtotalMinor: null,
		discountMinor: null,
		taxMinor: null,
		shippingMinor: null,
		reimbursableOverride: null,
	};
	const items = ["food", "travel"].map((categoryId) => ({
		categoryId,
		totalMinor: 10,
		entityId: "B",
	}));
	const result = computeAllocations({
		order,
		items,
		payingEntityId: "A",
		existing: [],
	});
	expect(result).toMatchObject([
		{
			entityId: "B",
			amountMinor: 3,
			reimbursable: true,
			categoryId: null,
			categoryBreakdown: [
				{ categoryId: "food", amountMinor: 2 },
				{ categoryId: "travel", amountMinor: 1 },
			],
		},
	]);
	for (let totalMinor = 1; totalMinor <= 100; totalMinor++) {
		const split = computeAllocations({
			order: { ...order, totalMinor },
			items: Array.from({ length: 9 }, (_, i) => ({
				entityId: String(i),
				categoryId: null,
				totalMinor: 1,
			})),
			payingEntityId: "A",
			existing: [],
		});
		expect(split.every((row) => row.amountMinor >= 0)).toBe(true);
		expect(split.reduce((s, r) => s + r.amountMinor, 0)).toBe(totalMinor);
	}
	expect(exactMinor("1.001", "KWD")).toBe(1001);
	expect(exactMinor("1.001", "USD")).toBeNull();
	expect(exactMinor("1000.00", "JPY")).toBeNull();
});

describe.skipIf(!process.env.DATABASE_URL)("ledger history", async () => {
	const { db } = await import("#/db");
	const { user } = await import("#/db/schema");
	const s = await import("./schema");
	const { orderPayments } = await import("./payments-schema");
	const { refunds } = await import("../lifecycle/schema");
	const { statementTransactions } = await import("../money/schema");
	const { createOrderFromTransactionForOwner } = await import(
		"../money/reconcile.server"
	);
	const { mergeOrdersForOwner } = await import(
		"../lifecycle/duplicates.server"
	);
	const { upsertParsedOrder } = await import("./orders.server");
	const ledger = await import("./ledger.server");
	const audit = await import("#/integrations/audit-log/audit.server");
	const ownerId = crypto.randomUUID(),
		captureId = crypto.randomUUID();
	const orderDate = "2026-01-01";
	const manual = {
		merchantName: "Test shop",
		currency: "USD",
		total: "100",
		items: [{ title: "One", quantity: 1, total: "100" }],
		orderDate,
	};
	beforeAll(async () => {
		await db
			.insert(user)
			.values({ id: ownerId, name: "Test", email: `${ownerId}@example.test` });
		await db.insert(s.captures).values({
			id: captureId,
			ownerId,
			source: "generic",
			pageUrl: "https://example.test",
			capturedAt: new Date(),
			contentHash: captureId,
			kind: "html_snapshot",
			trigger: "manual",
		});
	});
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, ownerId));
	});

	it("audits full-length multiline notes and converts charges atomically at native precision", async () => {
		const { id } = await ledger.createManualOrderForOwner(
			ownerId,
			manualOrderInput.parse({ ...manual, currency: "JPY", total: "1000" }),
		);
		const notes = "x\n".repeat(2500);
		await ledger.updateOrderForOwner(ownerId, { id, notes });
		const [saved] = await db.select().from(s.orders).where(eq(s.orders.id, id));
		expect(saved).toMatchObject({ notes, totalMinor: 1000 });
		const [charge] = await db
			.insert(statementTransactions)
			.values({
				ownerId,
				postedDate: orderDate,
				description: "Test charge",
				currency: "KWD",
				amountMinor: 3456,
				raw: {},
				hash: crypto.randomUUID(),
			})
			.returning();
		const create = () =>
			createOrderFromTransactionForOwner(ownerId, { transactionId: charge.id });
		const spy = vi
			.spyOn(audit, "appendAuditEvent")
			.mockRejectedValueOnce(new Error("audit failed"));
		try {
			await expect(create()).rejects.toThrow("audit failed");
		} finally {
			spy.mockRestore();
		}
		const converted = await create();
		const detail = await ledger.getOrderForOwner(ownerId, converted.orderId);
		expect(detail.items[0].totalMinor).toBe(3456);
		await expect(create()).rejects.toThrow();
	});

	it("keeps paid and voided orders, redirects historical store keys across repeated merges", async () => {
		const create = (externalOrderId: string, currency = "USD") =>
			ledger.createManualOrderForOwner(ownerId, {
				...manual,
				externalOrderId,
				currency,
			});
		const paid = await create("paid"),
			other = await create("other"),
			third = await create("third"),
			foreign = await create("foreign", "JPY");
		const id = crypto.randomUUID();
		await db.insert(orderPayments).values({
			id,
			ownerId,
			orderId: paid.id,
			amountMinor: 2500,
			currency: "USD",
			paidOn: orderDate,
			kind: "deposit",
		});
		const drop = () => mergeOrdersForOwner(ownerId, other.id, paid.id);
		await expect(drop()).rejects.toThrow(/payment history/);
		await db
			.update(orderPayments)
			.set({ voidedAt: new Date() })
			.where(eq(orderPayments.id, id));
		await expect(drop()).rejects.toThrow(/payment history/);
		await expect(
			mergeOrdersForOwner(ownerId, paid.id, foreign.id),
		).rejects.toThrow(/currencies/);
		await mergeOrdersForOwner(ownerId, other.id, third.id);
		await mergeOrdersForOwner(ownerId, paid.id, other.id);
		for (const externalOrderId of ["third", "other", "paid"]) {
			const result = await db.transaction((tx) =>
				upsertParsedOrder(
					tx,
					ownerId,
					"generic",
					{ externalOrderId, currency: "USD", totalMinor: 10000 },
					captureId,
				),
			);
			expect(result).toMatchObject({ orderId: paid.id, created: false });
		}
		expect(
			await db.select().from(orderPayments).where(eq(orderPayments.id, id)),
		).toMatchObject([{ orderId: paid.id, voidedAt: expect.any(Date) }]);
	});

	it("retains refund targets on replay, rejects ignored claims and snapshots one concurrent net submission", async () => {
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
		const externalOrderId = "claim";
		const { id } = await ledger.createManualOrderForOwner(ownerId, {
			...manual,
			externalOrderId,
			entityId: biz.id,
			paymentMethodId: method.id,
		});
		const { items, allocations } = await ledger.getOrderForOwner(ownerId, id);
		const orderItemId = items[0].id;
		await db.insert(refunds).values({
			ownerId,
			orderId: id,
			orderItemId,
			currency: "USD",
			amountMinor: 3000,
			status: "refunded",
		});
		const replay = (title: string, currency = "USD") =>
			db.transaction((tx) =>
				upsertParsedOrder(
					tx,
					ownerId,
					"generic",
					{
						externalOrderId,
						currency,
						items: [{ title, totalMinor: 10000, quantity: 1 }],
					},
					captureId,
				),
			);
		expect((await replay("One")).itemsReplaced).toBe(true);
		expect((await replay("New")).reviewReason).toMatch(/linked/);
		expect((await replay("One", "JPY")).reviewReason).toMatch(/currency/);
		expect((await ledger.getOrderForOwner(ownerId, id)).items[0].id).toBe(
			orderItemId,
		);
		const submit = () =>
			ledger.createClaimForOwner(ownerId, {
				allocationIds: [allocations[0].id],
			});
		await ledger.updateOrderForOwner(ownerId, { id, reviewState: "ignored" });
		await expect(submit()).rejects.toThrow();
		await ledger.updateOrderForOwner(ownerId, { id, reviewState: "filed" });
		const race = await Promise.allSettled([submit(), submit()]);
		expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const claims = await db
			.select()
			.from(s.claims)
			.where(eq(s.claims.ownerId, ownerId));
		expect(claims).toMatchObject([{ totalMinor: 7000 }]);
		const claimId = claims[0].id;
		await expect(
			ledger.updateOrderForOwner(ownerId, { id, entityId: payer.id }),
		).rejects.toThrow(/reimbursement/);
		expect((await replay("One")).reviewReason).toMatch(/submitted/);
		const report = await import("./review-ui.server");
		expect(
			(await report.getClaimReportForOwner(ownerId, claimId)).lines,
		).toMatchObject([{ amountMinor: 7000 }]);
		await ledger.setClaimStatusForOwner(ownerId, {
			id: claimId,
			status: "void",
		});
		await ledger.updateOrderForOwner(ownerId, { id, entityId: payer.id });
		expect(
			(await ledger.getClaimForOwner(ownerId, claimId)).lines,
		).toMatchObject([{ amountMinor: 7000 }]);
	});
	it("uses the category slice for a budget and holds mixed tax suggestions", async () => {
		const [biz] = await db
			.insert(s.entities)
			.values({ ownerId, name: "Budget", kind: "business" })
			.returning();
		const [food, travel] = await db
			.insert(s.categories)
			.values(["Food", "Travel"].map((name) => ({ ownerId, name })))
			.returning();
		const { id } = await ledger.createManualOrderForOwner(ownerId, {
			...manual,
			entityId: biz.id,
			items: [
				{ title: "Food", quantity: 1, total: "20" },
				{ title: "Travel", quantity: 1, total: "80" },
			],
		});
		const { items } = await ledger.getOrderForOwner(ownerId, id);
		await ledger.updateOrderItemForOwner(ownerId, {
			itemId: items[0].id,
			categoryId: food.id,
		});
		await ledger.updateOrderItemForOwner(ownerId, {
			itemId: items[1].id,
			categoryId: travel.id,
		});
		const { budgets } = await import("../automation/schema");
		const { listBudgetsForOwner } = await import(
			"../automation/budgets.server"
		);
		const { getTaxSuggestionsForOwner } = await import("../money/tax.server");
		await db.insert(budgets).values({
			ownerId,
			entityId: biz.id,
			categoryId: food.id,
			currency: "USD",
			period: "month",
			amountMinor: 5000,
		});
		expect(
			await listBudgetsForOwner(ownerId, new Date(orderDate)),
		).toMatchObject([{ spentMinor: 2000 }]);
		const hints = await getTaxSuggestionsForOwner(ownerId, id);
		expect(hints.allocations[0].categoryBreakdown).toHaveLength(2);
		expect(hints.allocations[0].suggestions).toEqual([]);
	});
});
