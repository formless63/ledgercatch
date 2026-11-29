import { and, eq, inArray } from "drizzle-orm";
import { db } from "#/db";
import { publishLedgerEvent } from "#/features/ledger/events.server";
import { audit } from "#/features/ledger/orders.server";
import { orders } from "#/features/ledger/schema";
import { enrichmentTasks } from "../schema";
import { orderDetailUrl } from "./urls";

/** An explicit refresh can retry finished work, but never steals an active claim. */
export async function refreshOrderDetailsForOwner(
	ownerId: string,
	orderId: string,
) {
	const result = await db.transaction(async (tx) => {
		const [order] = await tx
			.select({
				source: orders.source,
				externalOrderId: orders.externalOrderId,
				orderUrl: orders.orderUrl,
				currency: orders.currency,
			})
			.from(orders)
			.where(and(eq(orders.id, orderId), eq(orders.ownerId, ownerId)));
		if (!order) throw new Error("NOT_FOUND");
		const url = orderDetailUrl(order.source, order.externalOrderId, order);
		if (!url) return { status: "unsupported" as const };

		const [task] = await tx
			.insert(enrichmentTasks)
			.values({
				ownerId,
				orderId,
				kind: "extension_fetch",
				source: order.source,
				externalOrderId: order.externalOrderId,
				url,
				status: "pending",
			})
			.onConflictDoUpdate({
				target: [enrichmentTasks.orderId, enrichmentTasks.kind],
				set: {
					url,
					externalOrderId: order.externalOrderId,
					status: "pending",
					attempts: 0,
					lastError: null,
					claimedAt: null,
					finishedAt: null,
				},
				setWhere: and(
					eq(enrichmentTasks.ownerId, ownerId),
					inArray(enrichmentTasks.status, ["done", "failed", "skipped"]),
				),
			})
			.returning({ id: enrichmentTasks.id });
		if (!task) return { status: "already_queued" as const };
		await audit(
			tx,
			{ type: "user", id: ownerId },
			"enrichment.requested",
			orderId,
			{
				taskId: task.id,
			},
		);
		return { status: "queued" as const };
	});
	if (result.status === "queued")
		publishLedgerEvent(ownerId, {
			type: "orders",
			orderIds: [orderId],
			created: 0,
		});
	return result;
}
