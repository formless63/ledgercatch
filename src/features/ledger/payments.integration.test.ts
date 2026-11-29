import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe.skipIf(!process.env.DATABASE_URL)(
	"order payment records",
	async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const { orders, paymentMethods } = await import("./schema");
		const { orderPayments } = await import("./payments-schema");
		const { auditEvents } = await import("#/integrations/audit-log/schema");
		const {
			recordPaymentForOwner: record,
			getOrderPaymentsForOwner: list,
			voidPaymentForOwner: voidPayment,
		} = await import("./payments.server");
		const owner = `payments-${crypto.randomUUID()}`;
		const other = `payments-other-${crypto.randomUUID()}`;
		const invalidActor = `payments-${"x".repeat(130)}`;
		let orderId = "";
		let foreignId = "";
		let invalidOrderId = "";
		let foreignMethodId = "";
		const input = () => ({
			id: crypto.randomUUID(),
			orderId,
			amount: "300.00",
			paidOn: "2026-10-01",
			kind: "deposit" as const,
			reference: "Synthetic deposit",
		});
		beforeAll(async () => {
			await db.insert(user).values(
				[owner, other, invalidActor].map((id) => ({
					id,
					name: "Synthetic payments",
					email: `${id}@example.test`,
				})),
			);
			const rows = await db
				.insert(orders)
				.values(
					[owner, other, invalidActor].map((ownerId) => ({
						ownerId,
						source: "generic",
						externalOrderId: "SYNTHETIC-SPLIT-PAYMENT",
						currency: "USD",
						totalMinor: 100000,
					})),
				)
				.returning();
			[orderId, foreignId, invalidOrderId] = rows.map((row) => row.id);
			const [method] = await db
				.insert(paymentMethods)
				.values({ ownerId: other, label: "Foreign card" })
				.returning();
			foreignMethodId = method.id;
		});
		afterAll(async () => {
			await db
				.delete(user)
				.where(inArray(user.id, [owner, other, invalidActor]));
		});
		it("records deposit and balance separately, with idempotent audited requests", async () => {
			expect((await list(owner, orderId)).state).toBe("unrecorded");
			const deposit = input();
			await Promise.all([record(owner, deposit), record(owner, deposit)]);
			expect(await list(owner, orderId)).toMatchObject({
				paidMinor: 30000,
				remainingMinor: 70000,
				state: "partial",
				payments: [
					expect.objectContaining({ id: deposit.id, kind: "deposit" }),
				],
			});
			await expect(
				record(owner, { ...deposit, amount: "400" }),
			).rejects.toThrow("already used");
			await record(owner, { ...input(), amount: "700", kind: "balance" });
			expect(await list(owner, orderId)).toMatchObject({
				paidMinor: 100000,
				remainingMinor: 0,
				state: "paid",
			});
			const events = await db
				.select()
				.from(auditEvents)
				.where(eq(auditEvents.subjectId, orderId));
			expect(
				events.filter((event) => event.action === "order.payment_recorded"),
			).toHaveLength(2);
			const [order] = await db
				.select()
				.from(orders)
				.where(eq(orders.id, orderId));
			expect(order.totalMinor).toBe(100000);
		});
		it("voids a mistaken record without deleting its history or repeating the audit", async () => {
			const payment = (await list(owner, orderId)).payments.find(
				(row) => row.kind === "balance",
			);
			if (!payment) throw new Error("Missing synthetic balance");
			await voidPayment(owner, payment.id);
			await voidPayment(owner, payment.id);
			const result = await list(owner, orderId);
			expect(result).toMatchObject({
				state: "partial",
				paidMinor: 30000,
				remainingMinor: 70000,
			});
			expect(result.payments).toHaveLength(2);
			expect(
				result.payments.find((row) => row.id === payment.id)?.voidedAt,
			).toBeTruthy();
			const events = await db
				.select()
				.from(auditEvents)
				.where(eq(auditEvents.subjectId, orderId));
			expect(
				events.filter((event) => event.action === "order.payment_voided"),
			).toHaveLength(1);
		});
		it("enforces order/payment/method ownership and amount precision", async () => {
			await expect(list(owner, foreignId)).rejects.toThrow("NOT_FOUND");
			await expect(
				record(owner, { ...input(), orderId: foreignId }),
			).rejects.toThrow("NOT_FOUND");
			const payment = (await list(owner, orderId)).payments[0];
			await expect(voidPayment(other, payment.id)).rejects.toThrow("NOT_FOUND");
			await expect(
				record(owner, { ...input(), paymentMethodId: foreignMethodId }),
			).rejects.toThrow("Unknown payment method");
			await expect(
				record(owner, { ...input(), amount: "1.234" }),
			).rejects.toThrow("decimal places");
			await expect(record(owner, { ...input(), amount: "0" })).rejects.toThrow(
				"Invalid payment amount",
			);
		});
		it("rolls back the payment when required auditing fails", async () => {
			await expect(
				record(invalidActor, { ...input(), orderId: invalidOrderId }),
			).rejects.toThrow();
			expect(
				await db
					.select()
					.from(orderPayments)
					.where(eq(orderPayments.orderId, invalidOrderId)),
			).toEqual([]);
		});
	},
);
