import { and, desc, eq, ilike, inArray, not, sql } from "drizzle-orm";
import { db } from "#/db";
import { getApplicationStorage } from "#/lib/storage.server";
import { imports } from "../ingress/schema";
import {
	assetDocuments,
	assets,
	documentLinks,
	refunds,
} from "../lifecycle/schema";
import { linkedDocumentForOrder } from "./attachment-scope";
import {
	evidenceCleanup,
	evidenceExceptions,
	pendingDocumentLinks,
} from "./evidence-schema";
import { audit, type Tx } from "./orders.server";
import { captures, documents, orders } from "./schema";

export async function ownOrder(tx: Tx, ownerId: string, orderId: string) {
	const [order] = await tx
		.select({ id: orders.id })
		.from(orders)
		.where(and(eq(orders.ownerId, ownerId), eq(orders.id, orderId)))
		.for("key share");
	if (!order) throw new Error("Order not found");
}
export async function lockedDocument(tx: Tx, ownerId: string, id: string) {
	const [doc] = await tx
		.select()
		.from(documents)
		.where(and(eq(documents.ownerId, ownerId), eq(documents.id, id)))
		.for("update");
	if (!doc) throw new Error("Document not found");
	return doc;
}
export async function linkInTransaction(
	tx: Tx,
	ownerId: string,
	documentId: string,
	orderId: string,
) {
	await ownOrder(tx, ownerId, orderId);
	const doc = await lockedDocument(tx, ownerId, documentId);
	if (doc.orderId === orderId) return { ok: true, primary: true };
	if (!doc.orderId) {
		await tx
			.update(documents)
			.set({ orderId })
			.where(and(eq(documents.ownerId, ownerId), eq(documents.id, documentId)));
	} else {
		const [added] = await tx
			.insert(documentLinks)
			.values({ orderId, documentId })
			.onConflictDoNothing()
			.returning();
		if (!added) return { ok: true, primary: false };
	}
	await audit(
		tx,
		{ type: "user", id: ownerId },
		"order.document_linked",
		orderId,
		{ documentId, primary: !doc.orderId },
	);
	return { ok: true, primary: !doc.orderId };
}
export async function unlinkForOwner(
	ownerId: string,
	documentId: string,
	orderId: string,
) {
	await db.transaction(async (tx) => {
		await ownOrder(tx, ownerId, orderId);
		const doc = await lockedDocument(tx, ownerId, documentId);
		if (doc.orderId === orderId) {
			const [next] = await tx
				.select({ id: orders.id })
				.from(documentLinks)
				.innerJoin(orders, eq(orders.id, documentLinks.orderId))
				.where(
					and(
						eq(documentLinks.documentId, documentId),
						eq(orders.ownerId, ownerId),
					),
				)
				.orderBy(documentLinks.createdAt, orders.id)
				.limit(1);
			await tx
				.update(documents)
				.set({ orderId: next?.id ?? null, externalOrderId: null })
				.where(
					and(eq(documents.ownerId, ownerId), eq(documents.id, documentId)),
				);
			if (next)
				await tx
					.delete(documentLinks)
					.where(
						and(
							eq(documentLinks.documentId, documentId),
							eq(documentLinks.orderId, next.id),
						),
					);
		} else {
			const [removed] = await tx
				.delete(documentLinks)
				.where(
					and(
						eq(documentLinks.documentId, documentId),
						eq(documentLinks.orderId, orderId),
					),
				)
				.returning();
			if (!removed) throw new Error("Order link changed");
		}
		await audit(
			tx,
			{ type: "user", id: ownerId },
			"order.document_unlinked",
			orderId,
			{ documentId },
		);
	});
	return { ok: true };
}
export async function cleanupForOwner(ownerId: string) {
	const rows = await db
		.select()
		.from(evidenceCleanup)
		.where(eq(evidenceCleanup.ownerId, ownerId))
		.limit(50);
	for (const { storageKey } of rows) {
		try {
			await getApplicationStorage().deleteObject(storageKey);
		} catch {
			continue;
		}
		await db
			.delete(evidenceCleanup)
			.where(
				and(
					eq(evidenceCleanup.ownerId, ownerId),
					eq(evidenceCleanup.storageKey, storageKey),
				),
			);
	}
}
export async function deleteEvidenceForOwner(
	ownerId: string,
	documentId: string,
) {
	await db.transaction(async (tx) => {
		const doc = await lockedDocument(tx, ownerId, documentId);
		const [linked] = await tx
			.select({
				busy: sql<boolean>`exists(select 1 from ${documentLinks} l where l.document_id=${documentId})
 or exists(select 1 from ${pendingDocumentLinks} p where p.owner_id=${ownerId} and p.document_id=${documentId})
 or exists(select 1 from ${assetDocuments} l join ${assets} a on a.id=l.asset_id where a.owner_id=${ownerId} and l.document_id=${documentId})
 or exists(select 1 from ${refunds} r where r.owner_id=${ownerId} and r.document_id=${documentId})
 or exists(select 1 from ${captures} c where c.owner_id=${ownerId} and (c.document_id=${documentId} or c.screenshot_document_id=${documentId}))
 or exists(select 1 from ${imports} i where i.owner_id=${ownerId} and i.document_id=${documentId})`,
			})
			.from(documents)
			.where(and(eq(documents.ownerId, ownerId), eq(documents.id, documentId)));
		if (linked?.busy)
			throw new Error(
				"File has other references. Unlink it from this order instead.",
			);
		await tx
			.insert(evidenceCleanup)
			.values({ ownerId, storageKey: doc.storageKey });
		await tx
			.delete(documents)
			.where(and(eq(documents.ownerId, ownerId), eq(documents.id, documentId)));
		if (doc.orderId)
			await audit(
				tx,
				{ type: "user", id: ownerId },
				"order.document_removed",
				doc.orderId,
				{ documentId },
			);
	});
	await cleanupForOwner(ownerId);
	return { ok: true };
}
export async function existingDocumentsForOwner(
	ownerId: string,
	orderId: string,
	q: string,
) {
	return db
		.select({
			id: documents.id,
			kind: documents.kind,
			fileName: documents.fileName,
		})
		.from(documents)
		.where(
			and(
				eq(documents.ownerId, ownerId),
				inArray(documents.kind, [
					"invoice",
					"receipt",
					"order_page",
					"screenshot",
				]),
				not(linkedDocumentForOrder(ownerId, orderId)),
				q
					? ilike(
							documents.fileName,
							`%${q.replace(/[\\%_]/g, (x) => `\\${x}`)}%`,
						)
					: undefined,
			),
		)
		.orderBy(desc(documents.createdAt))
		.limit(50);
}
export async function markEvidenceForOwner(
	ownerId: string,
	orderId: string,
	reason: string | null,
) {
	await db.transaction(async (tx) => {
		await ownOrder(tx, ownerId, orderId);
		if (reason)
			await tx
				.insert(evidenceExceptions)
				.values({ ownerId, orderId, reason })
				.onConflictDoUpdate({
					target: evidenceExceptions.orderId,
					set: { reason, createdAt: new Date() },
					setWhere: eq(evidenceExceptions.ownerId, ownerId),
				});
		else
			await tx
				.delete(evidenceExceptions)
				.where(
					and(
						eq(evidenceExceptions.ownerId, ownerId),
						eq(evidenceExceptions.orderId, orderId),
					),
				);
		await audit(
			tx,
			{ type: "user", id: ownerId },
			reason ? "order.evidence_unavailable" : "order.evidence_reopened",
			orderId,
		);
	});
	return { ok: true };
}
