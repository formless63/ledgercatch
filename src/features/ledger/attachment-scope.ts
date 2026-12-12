import { and, eq, inArray, or, sql } from "drizzle-orm";
import { documentLinks } from "../lifecycle/schema";
import { documents } from "./schema";

/** Owner-authorized proof linked to the order directly or through a secondary link. */
export function eligibleDocumentForOrder(ownerId: string, orderId: string) {
	return and(
		eq(documents.ownerId, ownerId),
		inArray(documents.kind, ["invoice", "receipt"]),
		or(
			eq(documents.orderId, orderId),
			sql`exists(select 1 from ${documentLinks} l where l.order_id=${orderId} and l.document_id="documents"."id")`,
		),
	);
}
