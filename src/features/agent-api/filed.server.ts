import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { z } from "zod";
import { db } from "#/db";
import {
	allocations,
	categories,
	documents,
	entities,
	orderAliases,
	orderItems,
	orders,
} from "#/features/ledger/schema";
import { netAllocations } from "#/features/lifecycle/refunds";
import { refunds } from "#/features/lifecycle/schema";
import {
	statementTransactions,
	transactionMatches,
} from "#/features/money/schema";
import { type filedQuery, filedResponse } from "./schemas";

// Read an entity slice consistently. Never spread order or item rows into the wire payload.
export async function filedForOwner(
	ownerId: string,
	{ entityId, after }: z.output<typeof filedQuery>,
) {
	return db.transaction(
		async (tx) => {
			const page = await tx
				.select({ order: orders, allocation: allocations })
				.from(orders)
				.innerJoin(allocations, eq(orders.id, allocations.orderId))
				.innerJoin(entities, eq(entities.id, allocations.entityId))
				.where(
					and(
						eq(orders.ownerId, ownerId),
						eq(entities.ownerId, ownerId),
						eq(orders.reviewState, "filed"),
						eq(entities.id, entityId),
						after ? gt(orders.id, after) : undefined,
					),
				)
				.orderBy(asc(orders.id))
				.limit(101);
			const selected = page.slice(0, 100);
			const ids = selected.map((p) => p.order.id);
			if (!ids.length) return { rows: [], next: null };
			const labels = await tx
				.select()
				.from(categories)
				.where(eq(categories.ownerId, ownerId));
			const items = await tx
				.select()
				.from(orderItems)
				.where(inArray(orderItems.orderId, ids))
				.orderBy(orderItems.position, orderItems.id);
			const shares = await tx
				.select()
				.from(allocations)
				.where(inArray(allocations.orderId, ids))
				.orderBy(allocations.entityId);
			const aliases = await tx
				.select()
				.from(orderAliases)
				.where(
					and(
						eq(orderAliases.ownerId, ownerId),
						inArray(orderAliases.orderId, ids),
					),
				)
				.orderBy(orderAliases.formerId);
			const credits = await tx
				.select()
				.from(refunds)
				.where(and(eq(refunds.ownerId, ownerId), inArray(refunds.orderId, ids)))
				.orderBy(refunds.refundedAt, refunds.id);
			const evidence = await tx
				.select({ id: documents.id, orderId: documents.orderId })
				.from(documents)
				.where(
					and(
						eq(documents.ownerId, ownerId),
						inArray(documents.orderId, ids),
						inArray(documents.kind, ["invoice", "receipt"]),
					),
				)
				.orderBy(documents.id);
			const matches = await tx
				.select({
					orderId: transactionMatches.orderId,
					amount: statementTransactions.amountMinor,
					currency: statementTransactions.currency,
					instrument: statementTransactions.paymentMethodId,
				})
				.from(transactionMatches)
				.innerJoin(
					statementTransactions,
					eq(statementTransactions.id, transactionMatches.transactionId),
				)
				.where(
					and(
						eq(transactionMatches.ownerId, ownerId),
						eq(statementTransactions.ownerId, ownerId),
						eq(transactionMatches.status, "confirmed"),
						inArray(transactionMatches.orderId, ids),
					),
				);
			return filedResponse.parse({
				next: page.length > 100 ? ids.at(-1) : null,
				rows: selected.map(({ order: o, allocation: a }) => {
					const lines = items.filter((i) => i.orderId === o.id);
					const own = lines.filter(
						(i) => (i.entityId ?? o.entityId) === entityId,
					);
					const split = shares.filter((s) => s.orderId === o.id);
					const mixed =
						own.length !== lines.length ||
						split.length !== 1 ||
						o.entityId !== entityId;
					const refundRows = credits.filter((c) => c.orderId === o.id);
					const received: typeof refundRows = [];
					let previous = 0;
					const parts = refundRows.flatMap((c) => {
						received.push(c);
						const net = netAllocations({
							allocations: split,
							items: lines,
							primaryEntityId: o.entityId,
							refunds: received,
						}).find((s) => s.id === a.id);
						if (!net) return [];
						const current = net.refundedMinor + net.pendingRefundMinor;
						const amount = current - previous;
						previous = current;
						return amount
							? [{ id: c.id, date: c.refundedAt, amount, status: c.status }]
							: [];
					});
					const charges = matches.filter(
						(m) =>
							m.orderId === o.id &&
							m.currency === o.currency &&
							m.instrument === o.paymentMethodId &&
							m.amount > 0,
					);
					return {
						orderId: o.id,
						allocationId: a.id,
						entityId,
						source: o.source,
						reference: o.externalOrderId,
						aliases: aliases
							.filter((x) => x.orderId === o.id)
							.map((x) => x.formerId),
						date: o.orderDate,
						status: o.status,
						currency: o.currency === a.currency ? o.currency : null,
						gross: a.amountMinor,
						notes: mixed ? null : o.notes,
						categories: (
							a.categoryBreakdown ?? [
								{ categoryId: a.categoryId, amountMinor: a.amountMinor },
							]
						).map((c) => ({
							...c,
							label:
								labels.find(
									(l) =>
										l.id === c.categoryId &&
										(!l.entityId || l.entityId === entityId),
								)?.name ?? null,
						})),
						lines: own.map((i) => ({
							id: i.id,
							title: i.title,
							sku: i.sku,
							quantity: i.quantity,
							categoryId: i.categoryId ?? o.categoryId,
							totalMinor: i.totalMinor,
						})),
						refunds: parts,
						mixed,
						receipts: mixed
							? []
							: evidence.filter((d) => d.orderId === o.id).map((d) => d.id),
						instrument: mixed ? null : o.paymentMethodId,
						reimbursement: a.reimbursementStatus,
						confirmed:
							mixed || !o.paymentMethodId || !charges.length
								? null
								: Number(
										charges.reduce((sum, c) => sum + BigInt(c.amount), 0n),
									),
						refundMismatch:
							refundRows.some((c) => c.currency !== o.currency) ||
							refundRows
								.filter((c) => c.status === "refunded")
								.reduce((n, c) => n + BigInt(c.amountMinor), 0n) >
								split.reduce((n, s) => n + BigInt(s.amountMinor), 0n),
					};
				}),
			});
		},
		{ isolationLevel: "repeatable read", accessMode: "read only" },
	);
}
