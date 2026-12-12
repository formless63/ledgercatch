import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "#/features/ledger/orders.server";
import { captures } from "#/features/ledger/schema";
import { imports } from "../schema";

/** Only the first successful merge counts, in the transaction that merged it.
 * The run ID prevents a delayed capture from changing a subsequent remap.
 */
export async function recordImportOutcomeForOwner(
	tx: Tx,
	ownerId: string,
	captureId: string,
	created: boolean,
) {
	const disposition = created ? "created" : "updated";
	const [receipt] = await tx
		.update(captures)
		.set({
			bodyJson: sql`jsonb_set(${captures.bodyJson},'{committed}',to_jsonb(${disposition}::text))`,
		})
		.where(
			and(
				eq(captures.id, captureId),
				eq(captures.ownerId, ownerId),
				eq(captures.channel, "import"),
				sql`${captures.bodyJson} ? 'runId' and not (${captures.bodyJson} ? 'committed')`,
			),
		)
		.returning({ body: captures.bodyJson });
	if (!receipt) return;
	const { importId, runId } = receipt.body as {
		importId: string;
		runId: string;
	};
	await tx
		.update(imports)
		.set(
			created
				? { ordersCreated: sql`${imports.ordersCreated}+1` }
				: { ordersUpdated: sql`${imports.ordersUpdated}+1` },
		)
		.where(
			and(
				eq(imports.id, importId),
				eq(imports.ownerId, ownerId),
				sql`coalesce(${imports.preview}->>'runId',${imports.id}::text)=${runId}`,
			),
		);
}
