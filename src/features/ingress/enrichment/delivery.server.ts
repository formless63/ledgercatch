import { createHash } from "node:crypto";
import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import { db } from "#/db";
import { linkedDocumentForOrder } from "#/features/ledger/attachment-scope";
import {
	captures,
	documents,
	orderAliases,
	orderCaptures,
	orders,
} from "#/features/ledger/schema";
import { ApiHttpError } from "#/integrations/api-platform/responses";
import type { CaptureEnvelope, ExtensionStatus } from "#/shared/capture";
import {
	extensionReceipts as receipts,
	enrichmentTasks as tasks,
} from "../schema";
import { settleDetailReceiptsForOwner } from "./receipts.server";

export function browserAccount(ownerId: string) {
	return createHash("sha256")
		.update(`extension-account-v1:${ownerId}`)
		.digest("hex");
}
export function verifyBinding(
	ownerId: string,
	client: CaptureEnvelope["client"],
) {
	if (client && client.account !== browserAccount(ownerId))
		throw new ApiHttpError(
			403,
			"forbidden",
			"Account changed. Reconnect the extension.",
		);
}
export async function receiptForOwner(
	ownerId: string,
	client: CaptureEnvelope["client"],
	requestId: string | undefined,
	payload: {
		captureId?: string;
		documentId?: string;
		documentSource?: string | null;
		documentExternalOrderId?: string | null;
		duplicate: boolean;
	},
	detail?: CaptureEnvelope["detail"],
) {
	if (!client || !requestId) return;
	await db.transaction(async (tx) => {
		const [created] = await tx
			.insert(receipts)
			.values({
				ownerId,
				requestId,
				installation: client.installation,
				build: client.build,
				recorder: Number(client.recorder),
				...payload,
				duplicate: Number(payload.duplicate),
			})
			.onConflictDoNothing()
			.returning({ id: receipts.requestId });
		if (!created) {
			const [prior] = await tx
				.select()
				.from(receipts)
				.where(
					and(
						eq(receipts.ownerId, ownerId),
						eq(receipts.requestId, requestId),
						eq(receipts.installation, client.installation),
					),
				);
			if (
				!prior ||
				prior.captureId !== (payload.captureId ?? null) ||
				prior.documentId !== (payload.documentId ?? null) ||
				(prior.documentSource !== null &&
					(prior.documentSource !== payload.documentSource ||
						prior.documentExternalOrderId !==
							(payload.documentExternalOrderId ?? null)))
			)
				throw new ApiHttpError(409, "bad_request", "Upload identity conflict");
			return;
		}
		if (!detail || !payload.captureId) return;
		const [capture] = await tx
			.select({ source: captures.source })
			.from(captures)
			.where(
				and(
					eq(captures.id, payload.captureId),
					eq(captures.ownerId, ownerId),
					eq(captures.pageType, "order_detail"),
					eq(captures.channel, "extension"),
				),
			)
			.for("update");
		if (!capture) return;
		const [linked] = await tx
			.update(tasks)
			.set({ captureId: payload.captureId })
			.where(
				and(
					eq(tasks.ownerId, ownerId),
					eq(tasks.source, capture.source),
					eq(tasks.kind, "extension_fetch"),
					eq(tasks.id, detail.id),
					eq(tasks.lease, detail.lease),
					eq(tasks.status, "claimed"),
					isNull(tasks.captureId),
					gte(tasks.claimedAt, new Date(Date.now() - 30 * 60 * 1000)),
				),
			)
			.returning({ id: tasks.id });
		if (linked)
			await settleDetailReceiptsForOwner(tx, ownerId, payload.captureId);
	});
}
export async function deliveryStatusForOwner(
	ownerId: string,
	installation: string,
	ids: string[],
) {
	const scope = and(
		eq(receipts.ownerId, ownerId),
		eq(receipts.installation, installation),
	);
	const [last] = await db
		.select()
		.from(receipts)
		.where(and(scope, isNotNull(receipts.captureId)))
		.orderBy(desc(receipts.receivedAt))
		.limit(1);
	const recent = ids.length
		? await db
				.select({
					requestId: receipts.requestId,
					captureId: receipts.captureId,
					documentId: receipts.documentId,
					status: captures.status,
					orderId: orders.id,
				})
				.from(receipts)
				.leftJoin(
					captures,
					and(
						eq(captures.ownerId, ownerId),
						eq(captures.id, receipts.captureId),
					),
				)
				.leftJoin(
					documents,
					and(
						eq(documents.ownerId, ownerId),
						eq(documents.id, receipts.documentId),
					),
				)
				.leftJoin(
					orders,
					and(
						eq(orders.ownerId, ownerId),
						linkedDocumentForOrder(ownerId, orders.id),
						or(
							and(
								isNull(receipts.documentExternalOrderId),
								eq(orders.id, documents.orderId),
							),
							and(
								eq(orders.source, receipts.documentSource),
								eq(orders.externalOrderId, receipts.documentExternalOrderId),
							),
							sql`exists(select 1 from ${orderAliases} a where a.owner_id=${ownerId} and a.order_id="orders"."id" and a.source=${receipts.documentSource} and a.external_order_id=${receipts.documentExternalOrderId})`,
						),
					),
				)
				.where(and(scope, inArray(receipts.requestId, ids)))
		: [];
	const captureIds = recent.flatMap((x) => (x.captureId ? [x.captureId] : []));
	const links = captureIds.length
		? await db
				.select({ captureId: orderCaptures.captureId, id: orders.id })
				.from(orderCaptures)
				.innerJoin(orders, eq(orders.id, orderCaptures.orderId))
				.where(
					and(
						eq(orders.ownerId, ownerId),
						inArray(orderCaptures.captureId, captureIds),
						eq(orderCaptures.supportedByParser, true),
					),
				)
		: [];
	const entries: ExtensionStatus["receipts"] = [];
	for (const row of recent) {
		const canonicalId = row.documentId ?? row.captureId;
		if (!canonicalId) continue;
		const orderIds = row.orderId
			? [row.orderId]
			: links.filter((x) => x.captureId === row.captureId).map((x) => x.id);
		const outcome = row.documentId
			? row.orderId
				? "attached"
				: "stored"
			: row.status === "pending"
				? "accepted"
				: row.status === "parsed" && orderIds.length
					? "parsed"
					: "needs_review";
		entries.push({
			requestId: row.requestId,
			canonicalId,
			outcome,
			orderIds,
			message:
				outcome === "needs_review"
					? `Inspect capture • ${row.status ?? "unavailable"}`
					: outcome === "stored"
						? "Stored • waiting for order link"
						: undefined,
		});
	}
	return {
		receipts: entries,
		lastAccepted: last
			? {
					at: last.receivedAt.toISOString(),
					build: last.build,
					recorder: Boolean(last.recorder),
				}
			: null,
	};
}
