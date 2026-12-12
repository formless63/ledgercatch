/**
 * One document, several orders (risk 9: AliExpress combined invoices).
 * `documents.order_id` remains the primary link; `document_links` adds more.
 */
import { and, desc, eq } from "drizzle-orm";
import { db } from "#/db";
import {
	linkInTransaction,
	unlinkForOwner,
} from "#/features/ledger/evidence.server";

import { documents } from "#/features/ledger/schema";
import { assertOwnedOrder } from "./owner.server";
import { documentLinks } from "./schema";

/**
 * Link a document to an order. Without a primary link it becomes the
 * primary (documents.order_id); otherwise an extra link row is added.
 */
export async function linkDocumentToOrderForOwner(
	ownerId: string,
	documentId: string,
	orderId: string,
) {
	return db.transaction((tx) =>
		linkInTransaction(tx, ownerId, documentId, orderId),
	);
}
export const unlinkDocumentFromOrderForOwner = unlinkForOwner;

/** Documents linked to an order through extra links (not the primary). */
export async function listLinkedDocumentsForOwner(
	ownerId: string,
	orderId: string,
) {
	await assertOwnedOrder(ownerId, orderId);
	const rows = await db
		.select({
			id: documents.id,
			kind: documents.kind,
			fileName: documents.fileName,
			contentType: documents.contentType,
			sizeBytes: documents.sizeBytes,
			primaryOrderId: documents.orderId,
			createdAt: documents.createdAt,
		})
		.from(documentLinks)
		.innerJoin(documents, eq(documents.id, documentLinks.documentId))
		.where(
			and(eq(documentLinks.orderId, orderId), eq(documents.ownerId, ownerId)),
		)
		.orderBy(desc(documents.createdAt));
	return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
}
