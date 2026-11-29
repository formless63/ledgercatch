import { and, asc, eq, isNull } from "drizzle-orm";
import type { z } from "zod";
import { db } from "#/db";
import { audit } from "./orders.server";
import {
	paymentAmountMinor,
	paymentSummary,
	type recordPaymentInput,
} from "./payments";
import { orderPayments } from "./payments-schema";
import { orders, paymentMethods } from "./schema";

export async function getOrderPaymentsForOwner(
	ownerId: string,
	orderId: string,
) {
	const [order] = await db
		.select({ totalMinor: orders.totalMinor, currency: orders.currency })
		.from(orders)
		.where(and(eq(orders.id, orderId), eq(orders.ownerId, ownerId)));
	if (!order) throw new Error("NOT_FOUND");
	const rows = await db
		.select()
		.from(orderPayments)
		.where(
			and(
				eq(orderPayments.ownerId, ownerId),
				eq(orderPayments.orderId, orderId),
			),
		)
		.orderBy(
			asc(orderPayments.paidOn),
			asc(orderPayments.createdAt),
			asc(orderPayments.id),
		);
	return {
		...paymentSummary(
			order.totalMinor,
			rows.filter((row) => !row.voidedAt).map((row) => row.amountMinor),
		),
		payments: rows.map((row) => ({
			...row,
			createdAt: row.createdAt.toISOString(),
			voidedAt: row.voidedAt?.toISOString() ?? null,
		})),
	};
}

export async function recordPaymentForOwner(
	ownerId: string,
	input: z.output<typeof recordPaymentInput>,
) {
	return db.transaction(async (tx) => {
		const [order] = await tx
			.select({ currency: orders.currency })
			.from(orders)
			.where(and(eq(orders.id, input.orderId), eq(orders.ownerId, ownerId)))
			.for("update");
		if (!order) throw new Error("NOT_FOUND");
		if (!order.currency)
			throw new Error("The order needs a currency before recording payments");
		const amountMinor = paymentAmountMinor(input.amount, order.currency);
		if (input.paymentMethodId) {
			const [method] = await tx
				.select({ id: paymentMethods.id })
				.from(paymentMethods)
				.where(
					and(
						eq(paymentMethods.id, input.paymentMethodId),
						eq(paymentMethods.ownerId, ownerId),
					),
				);
			if (!method) throw new Error("Unknown payment method");
		}
		const values = {
			id: input.id,
			ownerId,
			orderId: input.orderId,
			currency: order.currency,
			amountMinor,
			paidOn: input.paidOn,
			kind: input.kind,
			reference: input.reference || null,
			paymentMethodId: input.paymentMethodId ?? null,
		};
		const [created] = await tx
			.insert(orderPayments)
			.values(values)
			.onConflictDoNothing()
			.returning({ id: orderPayments.id });
		if (!created) {
			const [existing] = await tx
				.select()
				.from(orderPayments)
				.where(
					and(
						eq(orderPayments.id, input.id),
						eq(orderPayments.ownerId, ownerId),
						eq(orderPayments.orderId, input.orderId),
					),
				);
			if (
				!existing ||
				existing.voidedAt ||
				Object.entries(values).some(
					([key, value]) => existing[key as keyof typeof existing] !== value,
				)
			)
				throw new Error(
					"Payment record ID already used; reopen the payment form",
				);
			return { id: existing.id };
		}
		const active = await tx
			.select({ amountMinor: orderPayments.amountMinor })
			.from(orderPayments)
			.where(
				and(
					eq(orderPayments.ownerId, ownerId),
					eq(orderPayments.orderId, input.orderId),
					isNull(orderPayments.voidedAt),
				),
			);
		paymentSummary(
			null,
			active.map((row) => row.amountMinor),
		);
		await audit(
			tx,
			{ type: "user", id: ownerId },
			"order.payment_recorded",
			input.orderId,
			{
				paymentId: input.id,
				amountMinor,
				currency: order.currency,
				kind: input.kind,
			},
		);
		return { id: created.id };
	});
}

export async function voidPaymentForOwner(ownerId: string, id: string) {
	await db.transaction(async (tx) => {
		const [payment] = await tx
			.select({ id: orderPayments.id, orderId: orderPayments.orderId })
			.from(orderPayments)
			.innerJoin(orders, eq(orders.id, orderPayments.orderId))
			.where(
				and(
					eq(orderPayments.id, id),
					eq(orderPayments.ownerId, ownerId),
					eq(orders.ownerId, ownerId),
				),
			);
		if (!payment) throw new Error("NOT_FOUND");
		const [voided] = await tx
			.update(orderPayments)
			.set({ voidedAt: new Date() })
			.where(
				and(
					eq(orderPayments.id, id),
					eq(orderPayments.ownerId, ownerId),
					isNull(orderPayments.voidedAt),
				),
			)
			.returning({ id: orderPayments.id });
		if (voided)
			await audit(
				tx,
				{ type: "user", id: ownerId },
				"order.payment_voided",
				payment.orderId,
				{ paymentId: id },
			);
	});
	return { ok: true };
}
