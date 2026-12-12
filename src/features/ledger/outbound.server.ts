/**
 * Best-effort outbound events (webhooks, Invoice Ninja drafts, Paperless push).
 * Never throws: ledger writes must not fail because a downstream hook did.
 */
import { and, eq } from "drizzle-orm";
import { db } from "#/db";
import { orders } from "./schema";

const baseUrl = () => process.env.APP_BASE_URL;

async function quietly(run: () => Promise<unknown>) {
	try {
		await run();
	} catch {
		/* downstream failures are visible in their own delivery logs */
	}
}

export function emitOrderEvent(
	ownerId: string,
	orderId: string,
	type: "order.filed" | "order.assigned",
) {
	return quietly(async () => {
		const [row] = await db
			.select()
			.from(orders)
			.where(and(eq(orders.id, orderId), eq(orders.ownerId, ownerId)));
		if (!row || row.ownerId !== ownerId) return;
		const { emitLedgerWebhook } = await import(
			"#/features/automation/webhooks.server"
		);
		const { buildOrderPayload } = await import(
			"#/features/automation/webhook-events"
		);
		await emitLedgerWebhook(ownerId, type, buildOrderPayload(row, baseUrl()));
	});
}

export function afterClaims(ownerId: string, claimIds: string[]) {
	return quietly(async () => {
		const { afterClaimsCreated } = await import(
			"#/features/automation/invoice-ninja.server"
		);
		await afterClaimsCreated(ownerId, claimIds);
	});
}

export function afterDocument(ownerId: string, documentId: string) {
	return quietly(async () => {
		const { afterDocumentStored } = await import(
			"#/features/automation/paperless.server"
		);
		await afterDocumentStored(ownerId, documentId);
	});
}
