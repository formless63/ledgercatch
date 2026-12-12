import { type SQLWrapper, sql } from "drizzle-orm";
import { documentLinks } from "../lifecycle/schema";
import { evidenceExceptions } from "./evidence-schema";
import { documents, orders } from "./schema";

type OrderRef = string | SQLWrapper;
const currentOrder = sql`"orders"."id"`;

/** Both ends must belong to this owner, including secondary and combined invoices. */
export function linkedDocumentForOrder(ownerId: string, orderId: OrderRef) {
	return sql`("documents"."owner_id"=${ownerId}
 and exists (select 1 from ${orders} owned where owned.id=${orderId} and owned.owner_id=${ownerId})
 and ("documents"."order_id"=${orderId} or exists(select 1 from ${documentLinks} l where l.order_id=${orderId} and l.document_id="documents"."id")))`;
}
export function eligibleDocumentForOrder(ownerId: string, orderId: OrderRef) {
	return sql`(${linkedDocumentForOrder(ownerId, orderId)} and "documents"."kind" in ('invoice','receipt'))`;
}
export function evidenceCountForOrder(
	ownerId: string,
	orderId: OrderRef = currentOrder,
) {
	return sql<number>`(select count(*) from ${documents} where ${eligibleDocumentForOrder(ownerId, orderId)})`.mapWith(
		Number,
	);
}
export function missingEvidenceForOrder(
	ownerId: string,
	orderId: OrderRef = currentOrder,
) {
	return sql`(not exists(select 1 from ${documents} where ${eligibleDocumentForOrder(ownerId, orderId)}) and not exists(select 1 from ${evidenceExceptions} e where e.order_id=${orderId} and e.owner_id=${ownerId}))`;
}
