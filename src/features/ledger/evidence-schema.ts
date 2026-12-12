import {
	index,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { user } from "#/db/schema";
import { documents, orders } from "./schema";

const owner = () =>
	text("owner_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" });
const created = () =>
	timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
/** Owner decision, never an invoice and never visible to a recipient. */
export const evidenceExceptions = pgTable("evidence_exceptions", {
	ownerId: owner(),
	orderId: uuid("order_id")
		.primaryKey()
		.references(() => orders.id, { onDelete: "cascade" }),
	reason: text("reason").notNull(),
	createdAt: created(),
});
/** One SHA can arrive before multiple different orders have been parsed. */
export const pendingDocumentLinks = pgTable(
	"pending_document_links",
	{
		ownerId: owner(),
		documentId: uuid("document_id")
			.notNull()
			.references(() => documents.id, { onDelete: "cascade" }),
		source: text("source").notNull(),
		externalOrderId: text("external_order_id").notNull(),
		createdAt: created(),
	},
	(t) => [
		primaryKey({
			columns: [t.ownerId, t.source, t.externalOrderId, t.documentId],
		}),
	],
);
/** Never drop the final storage reference before a confirmed object deletion. */
export const evidenceCleanup = pgTable(
	"evidence_cleanup",
	{
		ownerId: owner(),
		storageKey: text("storage_key").primaryKey(),
		createdAt: created(),
	},
	(t) => [index("evidence_cleanup_owner_idx").on(t.ownerId, t.createdAt)],
);
