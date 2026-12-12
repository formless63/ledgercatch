import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray } from "drizzle-orm";
import { resolveMapping } from "../connectors/types";
import { netAllocationsForOrders } from "../lifecycle/refunds.server";
import { refunds } from "../lifecycle/schema";
import { distribute } from "./allocation";
import { eligibleDocumentForOrder } from "./attachment-scope";
import type { Tx } from "./orders.server";
import {
	allocations,
	categories,
	type connections,
	documents,
	type ExportSnapshot,
	type exportAttempts,
	orderItems,
	orders,
} from "./schema";

export type AcceptedExpense = Pick<
	typeof exportAttempts.$inferSelect,
	| "ownerId"
	| "orderId"
	| "entityId"
	| "allocationId"
	| "connectionId"
	| "provider"
	| "amountMinor"
	| "grossMinor"
	| "currency"
	| "snapshot"
>;
export function sameExpense(a: AcceptedExpense, b: AcceptedExpense) {
	return (
		a.ownerId === b.ownerId &&
		a.orderId === b.orderId &&
		a.allocationId === b.allocationId &&
		a.entityId === b.entityId &&
		a.connectionId === b.connectionId &&
		a.provider === b.provider &&
		a.currency === b.currency &&
		a.amountMinor === b.amountMinor &&
		a.grossMinor === b.grossMinor &&
		isDeepStrictEqual(a.snapshot, b.snapshot)
	);
}

/** Load under the order lock, both at queue time and immediately before I/O. */
export async function expenseForOwner(
	tx: Tx,
	ownerId: string,
	allocationId: string,
	connection: typeof connections.$inferSelect,
): Promise<AcceptedExpense | null> {
	if (!connection.enabled || connection.ownerId !== ownerId) return null;
	const [row] = await tx
		.select({ allocation: allocations, order: orders })
		.from(allocations)
		.innerJoin(orders, eq(orders.id, allocations.orderId))
		.where(
			and(
				eq(orders.ownerId, ownerId),
				eq(allocations.id, allocationId),
				eq(allocations.entityId, connection.entityId),
			),
		)
		.for("update", { of: orders });
	if (!row) return null;
	const { allocation: a, order: o } = row;
	if (
		o.reviewState === "ignored" ||
		o.status === "cancelled" ||
		o.currency !== a.currency
	)
		return null;
	const net = (await netAllocationsForOrders([o.id], tx)).get(o.id) ?? [];
	const amountMinor = net.find((r) => r.id === a.id)?.netMinor;
	if (!amountMinor || amountMinor < 0) return null;
	const items = await tx
		.select()
		.from(orderItems)
		.where(eq(orderItems.orderId, o.id))
		.orderBy(asc(orderItems.position), asc(orderItems.id));
	const own = items.filter(
		(item) => (item.entityId ?? o.entityId ?? net[0]?.entityId) === a.entityId,
	);
	const files = await tx
		.select({
			id: documents.id,
			fileName: documents.fileName,
			contentType: documents.contentType,
			sizeBytes: documents.sizeBytes,
			sha256: documents.sha256,
			kind: documents.kind,
		})
		.from(documents)
		.where(eligibleDocumentForOrder(ownerId, o.id))
		.orderBy(documents.id);
	const parts = a.categoryBreakdown ?? [
		{ categoryId: a.categoryId, amountMinor: a.amountMinor },
	];
	const ids = parts.flatMap((p) => (p.categoryId ? [p.categoryId] : []));
	const names = ids.length
		? await tx
				.select({ id: categories.id, name: categories.name })
				.from(categories)
				.where(
					and(eq(categories.ownerId, ownerId), inArray(categories.id, ids)),
				)
		: [];
	const weights = new Map(parts.map((p) => [p.categoryId, p.amountMinor]));
	// Item refunds reduce that category before proportional order-level refunds.
	if (amountMinor < a.amountMinor && weights.size > 1) {
		const credits = await tx
			.select()
			.from(refunds)
			.where(
				and(
					eq(refunds.ownerId, ownerId),
					eq(refunds.orderId, o.id),
					eq(refunds.currency, a.currency),
					eq(refunds.status, "refunded"),
				),
			);
		for (const credit of credits) {
			const item = own.find((i) => i.id === credit.orderItemId);
			if (!item) continue;
			const category = item.categoryId ?? o.categoryId;
			weights.set(
				category,
				Math.max(0, (weights.get(category) ?? 0) - credit.amountMinor),
			);
		}
	}
	const split = distribute(amountMinor, weights, a.categoryId);
	if ([...split.values()].reduce((sum, n) => sum + n, 0) !== amountMinor)
		throw new Error("Review the category breakdown before exporting");
	const snapshot: ExportSnapshot = {
		destination: createHash("sha256")
			.update(
				JSON.stringify([
					connection.id,
					connection.provider,
					connection.config,
					connection.secretCiphertext,
				]),
			)
			.digest("hex"),
		destinationName: connection.name,
		orderRef: `${o.source} ${o.externalOrderId}`,
		vendorName: o.merchantName || o.source,
		date: o.orderDate ?? o.firstSeenAt.toISOString().slice(0, 10),
		reimbursable: a.reimbursable,
		mixed: net.length > 1 || own.length !== items.length,
		categories: [...split]
			.filter(([, amount]) => amount > 0)
			.map(([categoryId, amountMinor]) => {
				const account = resolveMapping(connection.config, {
					categoryId,
				}).expenseAccountId;
				return {
					categoryId,
					amountMinor,
					name: names.find((n) => n.id === categoryId)?.name ?? null,
					...(account ? { expenseAccountId: account } : {}),
					lineSummary: own
						.filter(
							(i) =>
								parts.length === 1 ||
								(i.categoryId ?? o.categoryId) === categoryId,
						)
						.map((i) => `${i.quantity} × ${i.title}`)
						.slice(0, 30),
				};
			}),
		documents: files,
	};
	const payment = resolveMapping(connection.config, {
		paymentMethodId: o.paymentMethodId,
	}).paymentAccountId;
	if (payment) snapshot.paymentAccountId = payment;
	return {
		ownerId,
		orderId: o.id,
		entityId: a.entityId,
		allocationId: a.id,
		connectionId: connection.id,
		provider: connection.provider,
		currency: a.currency,
		grossMinor: a.amountMinor,
		amountMinor,
		snapshot,
	};
}
