import { and, eq, type SQL, sql } from "drizzle-orm";
import { webhookEndpoints } from "../automation/schema";
import {
	buildCapturePayload,
	buildExportPayload,
	buildLedgerWebhook,
	buildOrderPayload,
	endpointWants,
	type LedgerWebhookPayload,
	type LedgerWebhookType,
} from "../automation/webhook-events";
import type { Tx } from "./orders.server";
import {
	type captures,
	type exports,
	ledgerTransitions,
	orders,
} from "./schema";

/** Insert the event and all queue handoffs in the mutation transaction.
 * pg-boss retains the same signed bytes and event ID through delivery retries. */
export async function recordTransition<
	T extends Exclude<LedgerWebhookType, "endpoint.test">,
>(
	tx: Tx,
	ownerId: string,
	type: T,
	identity: string | SQL<string>,
	data: LedgerWebhookPayload<T>,
) {
	const { event, body } = buildLedgerWebhook(type, data);
	const [created] = await tx
		.insert(ledgerTransitions)
		.values({ ownerId, type, identity, eventId: event.id })
		.onConflictDoNothing()
		.returning({ id: ledgerTransitions.eventId });
	if (!created) return;
	const targets = await tx
		.select({ id: webhookEndpoints.id, events: webhookEndpoints.events })
		.from(webhookEndpoints)
		.where(
			and(
				eq(webhookEndpoints.ownerId, ownerId),
				eq(webhookEndpoints.enabled, true),
			),
		);
	for (const target of targets) {
		if (!endpointWants(target.events, type)) continue;
		const { sendJobInTransaction } = await import(
			"#/integrations/jobs/client.server"
		);
		const { ENDPOINT_TARGET_PREFIX } = await import("#/lib/webhooks.server");
		await sendJobInTransaction(tx, "webhooks.deliver", {
			targetRef: ENDPOINT_TARGET_PREFIX + target.id,
			eventId: event.id,
			eventType: event.type,
			body,
		});
	}
}

/** Compare the locked pre-image with UPDATE RETURNING. A repeated request
 * sees the committed state, while a later genuine reassignment or refiling
 * gets a distinct identity even if it restores an earlier value. */
export async function recordOrderChanges(
	tx: Tx,
	before: Pick<typeof orders.$inferSelect, "entityId" | "reviewState">,
	after: typeof orders.$inferSelect,
) {
	const assigned =
		after.entityId !== null && before.entityId !== after.entityId;
	const filed = after.reviewState === "filed" && before.reviewState !== "filed";
	if (!assigned && !filed) return;
	const data = buildOrderPayload(after, process.env.APP_BASE_URL);
	const identity = sql<string>`${after.id}::text||':'||pg_current_xact_id()::text`;
	if (assigned)
		await recordTransition(tx, after.ownerId, "order.assigned", identity, data);
	if (filed)
		await recordTransition(tx, after.ownerId, "order.filed", identity, data);
}

export async function recordOrderCreated(tx: Tx, ownerId: string, id: string) {
	const [row] = await tx
		.select()
		.from(orders)
		.where(and(eq(orders.ownerId, ownerId), eq(orders.id, id)));
	if (row)
		await recordTransition(
			tx,
			ownerId,
			"order.created",
			id,
			buildOrderPayload(row, process.env.APP_BASE_URL),
		);
}

export async function recordCaptureFailure(
	tx: Tx,
	row: typeof captures.$inferSelect,
) {
	if (row.status !== "failed") return;
	await recordTransition(
		tx,
		row.ownerId,
		"capture.failed",
		row.id,
		buildCapturePayload(
			{
				...row,
				error: "Capture processing failed. Review in the application.",
				pageUrl: "",
			},
			process.env.APP_BASE_URL,
		),
	);
}

export async function recordExportOutcome(
	tx: Tx,
	ownerId: string,
	row: typeof exports.$inferSelect,
) {
	if (row.status !== "sent" && row.status !== "failed") return;
	await recordTransition(
		tx,
		ownerId,
		row.status === "sent" ? "export.sent" : "export.failed",
		row.attemptId ?? row.id,
		buildExportPayload(row),
	);
}
