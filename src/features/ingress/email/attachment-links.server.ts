import { and, eq, sql } from "drizzle-orm";
import { audit, type Tx } from "#/features/ledger/orders.server";
import { orderPayments } from "#/features/ledger/payments-schema";
import {
	documents,
	exports,
	orderCaptures,
	type orderItems,
	orders,
} from "#/features/ledger/schema";
import { documentLinks } from "#/features/lifecycle/schema";
import { transactionMatches } from "#/features/money/schema";
import type { ParsedOrder } from "#/features/parsing/types";
import type { CaptureRow, KindParseOutcome } from "../types";
import { amountsDisagree } from "./attachments.server";

/** Triggers rollback of the entire message before marking it for review. */
export class EmailReview extends Error {}

export async function checkEmailMergeForOwner(
	tx: Tx,
	ownerId: string,
	existing: typeof orders.$inferSelect,
	items: (typeof orderItems.$inferSelect)[],
	incoming: ParsedOrder,
) {
	if (amountsDisagree(existing, incoming))
		throw new EmailReview(
			"Invoice amounts or currency conflict with the existing order.",
		);
	if (
		existing.manualFields.length ||
		existing.reviewState !== "inbox" ||
		existing.entityId ||
		existing.categoryId ||
		items.some((i) => i.entityId || i.categoryId)
	)
		throw new EmailReview(
			"Review attachment changes to a previously assigned order.",
		);
	const [settled] = await tx
		.select({ id: orders.id })
		.from(orders)
		.where(
			and(
				eq(orders.id, existing.id),
				eq(orders.ownerId, ownerId),
				sql`(
			exists (select 1 from ${orderPayments} p where p.owner_id = ${ownerId} and p.order_id = "orders"."id" and p.voided_at is null)
			or exists (select 1 from ${transactionMatches} m where m.owner_id = ${ownerId} and m.order_id = "orders"."id" and m.status = 'confirmed')
			or exists (select 1 from ${exports} e where e.order_id = "orders"."id")
		)`,
			),
		);
	if (settled)
		throw new EmailReview(
			"Review attachment changes to a paid, reconciled or exported order.",
		);
}

export async function checkEmailHistoryForOwner(
	tx: Tx,
	capture: CaptureRow,
	keys: string[],
) {
	const history = await tx
		.select({ source: orders.source, key: orders.externalOrderId })
		.from(orderCaptures)
		.innerJoin(orders, eq(orders.id, orderCaptures.orderId))
		.where(
			and(
				eq(orders.ownerId, capture.ownerId),
				eq(orderCaptures.captureId, capture.id),
			),
		);
	if (
		history.some(
			(row) => row.source !== capture.source || !keys.includes(row.key),
		)
	)
		throw new EmailReview(
			"The new attachment identity differs from this email’s previous order.",
		);
}

export async function attachEmailDocumentsForOwner(
	tx: Tx,
	ownerId: string,
	source: string,
	orderId: string,
	order: ParsedOrder,
	links: NonNullable<KindParseOutcome["emailEvidence"]>,
) {
	for (const link of links) {
		const [doc] = await tx
			.select()
			.from(documents)
			.where(
				and(eq(documents.ownerId, ownerId), eq(documents.id, link.documentId)),
			)
			.for("update");
		if (
			!doc ||
			(doc.orderId && doc.orderId !== orderId) ||
			(doc.externalOrderId &&
				(doc.externalOrderId !== order.externalOrderId ||
					doc.source !== source)) ||
			!["invoice", "receipt", "other"].includes(doc.kind)
		)
			throw new EmailReview(
				"Attachment is unavailable, already identified differently or not a receipt.",
			);
		const [other] = await tx
			.select({ id: orders.id })
			.from(documentLinks)
			.innerJoin(orders, eq(orders.id, documentLinks.orderId))
			.where(
				and(
					eq(orders.ownerId, ownerId),
					eq(documentLinks.documentId, doc.id),
					sql`${orders.id} <> ${orderId}`,
				),
			)
			.limit(1);
		if (other) throw new EmailReview("Attachment is linked to another order.");
		if (doc.orderId) continue;
		await tx
			.update(documents)
			.set({
				orderId,
				source,
				externalOrderId: order.externalOrderId,
				kind: doc.kind === "other" ? link.kind : undefined,
			})
			.where(and(eq(documents.ownerId, ownerId), eq(documents.id, doc.id)));
		await audit(
			tx,
			{ type: "system", id: "ingest" },
			"order.document_linked",
			orderId,
			{ documentId: doc.id, primary: true },
		);
	}
}
