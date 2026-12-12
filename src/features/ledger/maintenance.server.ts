/** Never send from maintenance. Inspect native job state and surface ambiguous outcomes. */
import { and, asc, eq, lt, or, sql } from "drizzle-orm";
import { db } from "#/db";
import { settleDetailReceiptsForOwner } from "#/features/ingress/enrichment/receipts.server";
import { jobsSchema } from "#/integrations/jobs/boss.server";
import {
	afterCaptureProcessed,
	afterExportPushed,
} from "../automation/jobs.server";
import { allocations, captures, connections, exports, orders } from "./schema";
import {
	recordCaptureFailure,
	recordExportOutcome,
} from "./transitions.server";

const queue = () => sql`${sql.identifier(jobsSchema())}.job`;
const pendingJob = (exclude?: string) =>
	sql`exists(select 1 from ${queue()} j where j.name='captures.process' and j.data->>'captureId'="captures"."id"::text and j.state in ('created','retry','active') ${exclude ? sql`and j.id<>${exclude}::uuid` : sql``})`;

export async function failPendingCapture(id: string, jobId?: string) {
	const failed = await db.transaction(async (tx) => {
		const [row] = await tx
			.update(captures)
			.set({
				status: "failed",
				parsedAt: new Date(),
				error:
					"Processing stopped without a result. Review stored evidence and retry.",
			})
			.where(
				and(
					eq(captures.id, id),
					eq(captures.status, "pending"),
					sql`not ${pendingJob(jobId)}`,
				),
			)
			.returning();
		if (!row) return false;
		await settleDetailReceiptsForOwner(tx, row.ownerId, row.id);
		await recordCaptureFailure(tx, row);
		return true;
	});
	if (failed) await afterCaptureProcessed(id).catch(() => {});
	return failed;
}

export async function sweepStuckExports(olderThanMinutes = 15) {
	const cutoff = new Date(Date.now() - olderThanMinutes * 60000);
	// Only recover identities proven by a surviving allocation and same-owner connection.
	// Never infer a historical amount from today's live value.
	await db.execute(sql`update ${exports} e set order_id=a.order_id,entity_id=a.entity_id
 from ${allocations} a join ${orders} o on o.id=a.order_id join ${connections} c on c.owner_id=o.owner_id and c.entity_id=a.entity_id
 where e.connection_id=c.id and e.allocation_id=a.id and e.attempt_id is null and e.order_id is null and e.entity_id is null`);
	const swept = await db.transaction(async (tx) => {
		const rows = await tx
			.update(exports)
			.set({
				status: "failed",
				error:
					"Delivery stopped without confirmation. Check the remote posting before retrying.",
			})
			.where(
				or(
					and(eq(exports.status, "sending"), lt(exports.startedAt, cutoff)),
					and(
						eq(exports.status, "queued"),
						lt(exports.createdAt, cutoff),
						sql`not exists(select 1 from ${queue()} j where j.name='exports.push' and j.data->>'exportId'="exports"."id"::text and j.state in ('created','retry','active'))`,
					),
				),
			)
			.returning();
		for (const row of rows) {
			const [dest] = await tx
				.select({ ownerId: connections.ownerId })
				.from(connections)
				.where(eq(connections.id, row.connectionId));
			if (dest) await recordExportOutcome(tx, dest.ownerId, row);
		}
		return rows;
	});
	for (const row of swept) await afterExportPushed(row.id).catch(() => {});
	const orphaned = await db
		.select({ id: captures.id })
		.from(captures)
		.where(
			and(
				eq(captures.status, "pending"),
				lt(captures.receivedAt, cutoff),
				sql`not ${pendingJob()}`,
			),
		)
		.orderBy(asc(captures.receivedAt))
		.limit(100);
	let recovered = 0;
	for (const row of orphaned) if (await failPendingCapture(row.id)) recovered++;
	const oldest = await db
		.select({
			ownerId: captures.ownerId,
			receivedAt: sql<Date>`min(${captures.receivedAt})`.mapWith(
				captures.receivedAt,
			),
			count: sql<number>`count(*)`.mapWith(Number),
		})
		.from(captures)
		.where(and(eq(captures.status, "pending"), lt(captures.receivedAt, cutoff)))
		.groupBy(captures.ownerId);
	for (const row of oldest) {
		const { alertStalledCaptures } = await import("../automation/jobs.server");
		await alertStalledCaptures(row.ownerId, row.receivedAt, row.count).catch(
			() => {},
		);
	}
	return { swept: swept.length, recovered };
}
