import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "#/features/ledger/orders.server";
import { captures, orderCaptures, orders } from "#/features/ledger/schema";
import { enrichmentTasks as tasks } from "../schema";
import { missingParts } from "./urls";

/** Snapshot only field presence, never store amounts or payment details in diagnostics. */
export async function gapsForOwner(tx: Tx, ownerId: string, orderId: string) {
	const [row] = await tx
		.select({
			totalMinor: orders.totalMinor,
			taxMinor: orders.taxMinor,
			hasPayment: sql<boolean>`("orders"."payment_hint" is not null or "orders"."payment_method_id" is not null)`,
			itemCount: sql<number>`(select count(*)::int from order_items i where i.order_id="orders"."id")`,
			itemsWithoutPrice: sql<number>`(select count(*)::int from order_items i where i.order_id="orders"."id" and unit_price_minor is null and total_minor is null)`,
			hasInvoice: sql<boolean>`exists(select 1 from documents d where d.owner_id=${ownerId} and d.order_id="orders"."id" and d.kind in ('receipt','invoice'))`,
		})
		.from(orders)
		.where(and(eq(orders.ownerId, ownerId), eq(orders.id, orderId)));
	if (!row) throw new Error("Order no longer exists");
	return missingParts(row);
}

export async function settleDetailReceiptsForOwner(
	tx: Tx,
	ownerId: string,
	captureId: string,
) {
	const [capture] = await tx
		.select({
			status: captures.status,
			pageType: captures.pageType,
			source: captures.source,
		})
		.from(captures)
		.where(and(eq(captures.ownerId, ownerId), eq(captures.id, captureId)));
	if (!capture || capture.status === "pending") return;
	const linked =
		capture.status === "parsed"
			? await tx
					.select({ id: orders.id })
					.from(orderCaptures)
					.innerJoin(orders, eq(orders.id, orderCaptures.orderId))
					.where(
						and(
							eq(orders.ownerId, ownerId),
							eq(orderCaptures.captureId, captureId),
							eq(orderCaptures.supportedByParser, true),
						),
					)
			: [];
	const ids = linked.map((x) => x.id);
	const scope = and(
		eq(tasks.ownerId, ownerId),
		eq(tasks.kind, "extension_fetch"),
	);
	const active = await tx
		.select()
		.from(tasks)
		.where(
			and(scope, eq(tasks.status, "claimed"), eq(tasks.captureId, captureId)),
		)
		.for("update");
	for (const task of active) {
		const matched =
			ids.includes(task.orderId) && capture.source === task.source;
		const remaining = await gapsForOwner(tx, ownerId, task.orderId);
		await tx
			.update(tasks)
			.set({
				status: matched ? "done" : "failed",
				finishedAt: new Date(),
				lastError: matched
					? null
					: "no_match: accepted capture did not parse the requested order",
				fieldsFilled: matched
					? (task.missingBefore?.filter((x) => !remaining.includes(x)) ?? [])
					: [],
			})
			.where(and(scope, eq(tasks.id, task.id)));
	}
	// A later independent detail can make a failed request obsolete.
	if (ids.length && ["order_detail", "invoice"].includes(capture.pageType)) {
		const prior = await tx
			.select()
			.from(tasks)
			.where(
				and(
					scope,
					inArray(tasks.status, ["failed", "skipped"]),
					inArray(tasks.orderId, ids),
				),
			)
			.for("update");
		for (const task of prior) {
			const remaining = await gapsForOwner(tx, ownerId, task.orderId);
			if (
				remaining.some(
					(x) =>
						x !== "invoice" &&
						(!task.missingBefore || task.missingBefore.includes(x)),
				)
			)
				continue;
			await tx
				.update(tasks)
				.set({
					status: "done",
					captureId,
					finishedAt: new Date(),
					lastError: "Resolved by later detail",
					fieldsFilled: [],
				})
				.where(and(scope, eq(tasks.id, task.id)));
		}
	}
}
