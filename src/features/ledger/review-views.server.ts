import { and, eq, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { db } from "#/db";
import { enrichmentTasks } from "#/features/ingress/schema";
import { missingEvidenceForOrder } from "./attachment-scope";
import { type orderListInput, REVIEW_VIEWS } from "./inputs";
import { allocations, categories, orderItems, orders } from "./schema";

export function reviewConditions(ownerId: string) {
	const items = sql`not exists(select 1 from ${orderItems} i where i.order_id="orders"."id")`;
	const closed = sql`"orders"."status" in ('cancelled','returned')`;
	const allocation = sql`not exists(select 1 from ${allocations} a where a.order_id="orders"."id")`;
	const conflict = sql`(exists(select 1 from ${categories} c where c.owner_id=${ownerId} and c.id="orders"."category_id" and c.entity_id<>"orders"."entity_id")
 or exists(select 1 from ${orderItems} i where i.order_id="orders"."id" and (i.entity_id<>"orders"."entity_id" or i.category_id<>"orders"."category_id")))`;
	const details = sql`(exists(select 1 from ${enrichmentTasks} t where t.owner_id=${ownerId} and t.order_id="orders"."id" and t.status='failed')
 and ("orders"."total_minor" is null or "orders"."tax_minor" is null or ("orders"."payment_method_id" is null and coalesce("orders"."payment_hint",'')='')
 or ${items} or exists(select 1 from ${orderItems} i where i.order_id="orders"."id" and i.total_minor is null and i.unit_price_minor is null)
 or ${missingEvidenceForOrder(ownerId)}))`;
	return {
		ready: sql`("orders"."entity_id" is null and "orders"."total_minor" is not null and not (${closed}) and ${allocation})`,
		total: sql`"orders"."total_minor" is null`,
		items,
		closed,
		allocation,
		conflict,
		details,
	};
}

export async function reviewScopeForOwner(
	ownerId: string,
	filters: z.output<typeof orderListInput>,
) {
	const { orderListConditionsForOwner } = await import("./ledger.server");
	const criteria = reviewConditions(ownerId);
	const totals = Object.fromEntries(
		REVIEW_VIEWS.map((key) => [
			key,
			sql<number>`count(*) filter(where "orders"."review_state"=${key === "allocation" ? "filed" : "inbox"} and ${criteria[key]})::int`,
		]),
	) as Record<(typeof REVIEW_VIEWS)[number], SQL<number>>;
	const [counts] = await db
		.select(totals)
		.from(orders)
		.where(eq(orders.ownerId, ownerId));
	const rows = await db
		.select({
			id: orders.id,
			source: orders.source,
			merchant: orders.merchantName,
			status: orders.status,
			totalMinor: orders.totalMinor,
			currency: orders.currency,
			title: orderItems.title,
			sku: orderItems.sku,
		})
		.from(orders)
		.leftJoin(orderItems, eq(orderItems.orderId, orders.id))
		.where(and(...orderListConditionsForOwner(ownerId, filters)))
		.orderBy(orders.id, orderItems.position);
	type Group = {
		label: string;
		source: string;
		merchant: string;
		ids: Set<string>;
		samples: Set<string>;
		exceptions: Set<string>;
		field: "merchant" | "sku" | "item_title";
		value: string;
	};
	const groups = new Map<string, Group>();
	const selected = new Map<
		string,
		{ id: string; totalMinor: number | null; currency: string | null }
	>();
	for (const row of rows) {
		selected.set(row.id, {
			id: row.id,
			totalMinor: row.totalMinor,
			currency: row.currency,
		});
		const merchant = row.merchant?.trim() ?? "";
		const register = (field: Group["field"], value: string) => {
			const key = JSON.stringify([
				row.source,
				merchant.toLowerCase(),
				field,
				value.toLowerCase(),
			]);
			let group = groups.get(key);
			if (!group) {
				group = {
					source: row.source,
					merchant,
					field,
					value,
					label: [
						row.source,
						merchant || "Unknown merchant",
						field === "merchant"
							? ""
							: field === "sku"
								? `SKU ${value}`
								: value,
					]
						.filter(Boolean)
						.join(" · "),
					ids: new Set(),
					samples: new Set(),
					exceptions: new Set(),
				};
				groups.set(key, group);
			}
			group.ids.add(row.id);
			if (row.title && group.samples.size < 3) group.samples.add(row.title);
			if (
				!row.title ||
				row.totalMinor == null ||
				row.status === "cancelled" ||
				row.status === "returned"
			)
				group.exceptions.add(row.id);
		};
		register("merchant", merchant);
		if (row.sku?.trim()) register("sku", row.sku.trim());
		if (row.title?.trim() && row.title.trim().length > 3)
			register("item_title", row.title.trim());
	}
	const suggestions = await db
		.select({
			source: orders.source,
			merchant: sql<string>`min(trim(${orders.merchantName}))`,
			entityId: sql<string>`min(${orders.entityId}::text)`,
			count: sql<number>`count(*)::int`,
		})
		.from(orders)
		.where(
			and(
				eq(orders.ownerId, ownerId),
				sql`${orders.reviewState}<>'ignored' and 'entityId'=any(${orders.manualFields}) and trim(${orders.merchantName})<>''`,
			),
		)
		.groupBy(orders.source, sql`lower(trim(${orders.merchantName}))`)
		.having(
			sql`count(*)>=3 and count(distinct ${orders.entityId})=1 and count(${orders.entityId})=count(*)`,
		)
		.orderBy(sql`count(*) desc`);
	return {
		suggestions,
		counts,
		rows: [...selected.values()],
		groups: [...groups.values()]
			.filter((g) => g.ids.size > 1)
			.sort((a, b) => b.ids.size - a.ids.size || a.label.localeCompare(b.label))
			.map((g) => ({
				...g,
				ids: [...g.ids],
				samples: [...g.samples],
				exceptions: g.exceptions.size,
			})),
	};
}
