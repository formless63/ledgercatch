import { and, eq, or, sql } from "drizzle-orm";
import { orderAliases, orders } from "./schema";

/** Resolve both the live store key and historical keys under the same owner. */
export function orderIdentityForOwner(
	ownerId: string,
	source: string,
	externalOrderId: string,
) {
	return and(
		eq(orders.ownerId, ownerId),
		or(
			and(
				eq(orders.source, source),
				eq(orders.externalOrderId, externalOrderId),
			),
			sql`exists(select 1 from ${orderAliases} a where a.order_id="orders"."id" and a.owner_id=${ownerId} and a.source=${source} and a.external_order_id=${externalOrderId})`,
		),
	);
}
