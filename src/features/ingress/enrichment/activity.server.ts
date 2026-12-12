import {
	and,
	count,
	desc,
	eq,
	inArray,
	isNotNull,
	sql,
	sum,
} from "drizzle-orm";
import { db } from "#/db";
import { publishLedgerEvent } from "#/features/ledger/events.server";
import { audit } from "#/features/ledger/orders.server";
import { captures } from "#/features/ledger/schema";
import {
	extensionReceipts as receipts,
	enrichmentTasks as tasks,
} from "../schema";

const recovery = sql<string>`case
 when lower(last_error) similar to '%(signed out|sign-in|login)%' then 'Sign in'
 when lower(last_error) similar to '%(challenge|rate limit|blocked)%' then 'Clear store challenge'
 when lower(last_error) similar to '%(missing|404|410)%' then 'Check detail URL'
 when lower(last_error) similar to '%(render|timed out)%' then 'Check rendered page'
 when lower(last_error) like '%permission%' then 'Allow tab access'
 when lower(last_error) similar to '%(offline|fetch failed)%' then 'Reconnect'
 else 'Inspect order data' end`;

export async function extensionActivityForOwner(
	ownerId: string,
	installation?: string,
) {
	const scope = and(
		eq(receipts.ownerId, ownerId),
		eq(captures.ownerId, ownerId),
		eq(captures.channel, "extension"),
		installation ? eq(receipts.installation, installation) : undefined,
	);
	const installations = await db
		.select({
			id: receipts.installation,
			last: sql<Date>`max(${receipts.receivedAt})`.mapWith(receipts.receivedAt),
		})
		.from(receipts)
		.where(and(eq(receipts.ownerId, ownerId), isNotNull(receipts.captureId)))
		.groupBy(receipts.installation)
		.orderBy(desc(sql`max(${receipts.receivedAt})`));
	const recent = await db
		.select({
			id: receipts.requestId,
			installation: receipts.installation,
			build: receipts.build,
			recorder: receipts.recorder,
			receivedAt: receipts.receivedAt,
			source: captures.source,
			status: captures.status,
			kind: captures.kind,
			pageTitle: captures.pageTitle,
			pageUrl: captures.pageUrl,
			trigger: captures.trigger,
			ordersFound: captures.ordersFound,
			version: captures.extensionVersion,
			canonicalId: captures.id,
		})
		.from(receipts)
		.innerJoin(captures, eq(captures.id, receipts.captureId))
		.where(scope)
		.orderBy(desc(receipts.receivedAt))
		.limit(10);
	const volume = await db
		.select({
			source: captures.source,
			total: count(),
			duplicates: sum(receipts.duplicate),
			lastDetail:
				sql<Date | null>`max(${receipts.receivedAt}) filter (where ${captures.pageType}='order_detail')`.mapWith(
					receipts.receivedAt,
				),
		})
		.from(receipts)
		.innerJoin(captures, eq(captures.id, receipts.captureId))
		.where(scope)
		.groupBy(captures.source);
	const ownerTasks = and(
		eq(tasks.ownerId, ownerId),
		eq(tasks.kind, "extension_fetch"),
	);
	const improvements = await db
		.select({
			source: tasks.source,
			improved: sql<number>`count(distinct order_id) filter(where cardinality(fields_filled)>0)::int`,
			fields: sql<number>`coalesce(sum(cardinality(fields_filled)),0)::int`,
			pending: sql<number>`count(*) filter(where status='pending')::int`,
		})
		.from(tasks)
		.where(ownerTasks)
		.groupBy(tasks.source);
	const failures = await db
		.select({
			source: tasks.source,
			action: recovery,
			n: count(),
			orderId: sql<string>`min(order_id::text)`,
		})
		.from(tasks)
		.where(and(ownerTasks, inArray(tasks.status, ["failed", "skipped"])))
		.groupBy(tasks.source, recovery);
	return { installations, recent, volume, improvements, failures };
}

export async function retryCauseForOwner(
	ownerId: string,
	source: string,
	action: string,
) {
	const result = await db.transaction(async (tx) => {
		const rows = await tx
			.update(tasks)
			.set({
				status: "pending",
				attempts: 0,
				claimedAt: null,
				lease: null,
				finishedAt: null,
				lastError: null,
			})
			.where(
				and(
					eq(tasks.ownerId, ownerId),
					eq(tasks.kind, "extension_fetch"),
					eq(tasks.source, source),
					inArray(tasks.status, ["failed", "skipped"]),
					eq(recovery, action),
				),
			)
			.returning({ id: tasks.id, orderId: tasks.orderId });
		for (const row of rows)
			await audit(
				tx,
				{ type: "user", id: ownerId },
				"enrichment.retried",
				row.orderId,
				{ taskId: row.id },
			);
		return rows.length;
	});
	if (result)
		publishLedgerEvent(ownerId, { type: "orders", orderIds: [], created: 0 });
	return result;
}
