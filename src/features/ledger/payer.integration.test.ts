import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe.skipIf(!process.env.DATABASE_URL)("payer review", async () => {
	const { db } = await import("#/db");
	const { user } = await import("#/db/schema");
	const s = await import("./schema");
	const { refunds } = await import("../lifecycle/schema");
	const { previewPayerForOwner, paymentHintsForOwner } = await import(
		"./payer.server"
	);
	const ledger = await import("./ledger.server");
	const review = await import("./review-plan.server");
	const ownerId = crypto.randomUUID(),
		id = crypto.randomUUID(),
		orderId = crypto.randomUUID(),
		a = crypto.randomUUID(),
		b = crypto.randomUUID();
	beforeAll(async () => {
		await db
			.insert(user)
			.values({ id: ownerId, name: "Test", email: `${ownerId}@example.test` });
		await db.insert(s.entities).values([
			{ id: a, kind: "personal", name: "A", ownerId },
			{ id: b, kind: "business", name: "B", ownerId },
		]);
		await db
			.insert(s.paymentMethods)
			.values({ ownerId, id, label: "Card", brand: "visa", last4: "3210" });
		const base = {
			ownerId,
			entityId: b,
			source: "generic",
			paymentHint: "Visa ***3210",
			currency: "JPY",
			totalMinor: 100,
		};
		await db.insert(s.orders).values([
			{ ...base, id: orderId, externalOrderId: "link" },
			{ ...base, externalOrderId: "ignored", reviewState: "ignored" },
			{
				...base,
				externalOrderId: "protected",
				manualFields: ["paymentMethodId"],
			},
		]);
		await db
			.insert(s.allocations)
			.values({ orderId, entityId: b, currency: "JPY", amountMinor: 100 });
	});
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, ownerId));
	});
	it("requires a fresh exact-hint review and rechecks net pending impact after refunds", async () => {
		const groups = await paymentHintsForOwner(ownerId);
		expect(groups).toMatchObject([{ suggestion: id, ids: [orderId] }]);
		expect(await paymentHintsForOwner(crypto.randomUUID())).toEqual([]);
		const request = {
			mode: "manual" as const,
			ids: [orderId],
			hintGroup: { source: "generic", hint: "Visa ***3210" },
			changes: { paymentMethodId: id },
		};
		const selection = await review.previewReviewForOwner(ownerId, request);
		await expect(
			review.commitReviewForOwner(
				ownerId,
				{ ...request, hintGroup: { ...request.hintGroup, hint: "changed" } },
				selection.token,
			),
		).rejects.toThrow(/changed/);
		const link = await review.commitReviewForOwner(
			ownerId,
			request,
			selection.token,
		);
		expect(link.changed).toBe(1);
		expect(await paymentHintsForOwner(ownerId)).toEqual([]);
		const preview = await previewPayerForOwner(ownerId, id, a);
		expect(preview).toMatchObject({
			count: 1,
			pending: [{ before: 0, after: 100, countAfter: 1 }],
		});
		const input = { id, label: "Card", payingEntityId: a };
		await db.insert(refunds).values({
			ownerId,
			orderId,
			amountMinor: 10,
			currency: "JPY",
			status: "refunded",
		});
		await expect(
			ledger.savePaymentMethodForOwner(ownerId, input, preview.token),
		).rejects.toThrow(/changed/);
		const refreshed = await previewPayerForOwner(ownerId, id, a);
		expect(refreshed.pending).toMatchObject([{ after: 90, changed: 1 }]);
		await ledger.savePaymentMethodForOwner(ownerId, input, refreshed.token);
		expect(
			(await ledger.getReimbursementsForOwner(ownerId)).open,
		).toMatchObject([{ amountMinor: 90, payingEntityId: a }]);
		const [order] = await db
			.select()
			.from(s.orders)
			.where(eq(s.orders.id, orderId));
		expect(order.manualFields).toContain("paymentMethodId");
	});
});
