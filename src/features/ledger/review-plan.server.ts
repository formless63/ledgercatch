import { createHash } from "node:crypto";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { db } from "#/db";
import { publishLedgerEvent } from "./events.server";
import type { ruleInput } from "./inputs";
import { audit, recomputeAllocations, type Tx } from "./orders.server";
import { emitOrderEvent } from "./outbound.server";
import { pendingImpact } from "./payer.server";
import type { reviewInput } from "./review-input";
import {
	evaluateRules,
	type RuleLike,
	type RuleSubject,
	ruleMatches,
} from "./rules";
import {
	allocations,
	categories,
	entities,
	orderItems,
	orders,
	paymentMethods,
	type ReviewSnapshot,
	reviewBatches,
	rules,
} from "./schema";

type Request = z.output<typeof reviewInput>;
type Order = typeof orders.$inferSelect;
type Item = typeof orderItems.$inferSelect;
const snapshot = (o: Order): ReviewSnapshot => ({
	entityId: o.entityId,
	categoryId: o.categoryId,
	paymentMethodId: o.paymentMethodId,
	reimbursableOverride: o.reimbursableOverride,
	reviewState: o.reviewState,
	tags: o.tags,
	manualFields: o.manualFields,
	ruleId: o.ruleId,
	filedAt: o.filedAt?.toISOString() ?? null,
});
const revision = sql<string>`concat_ws(':',"orders".xmin,
 (select string_agg(i.id::text||':'||i.xmin::text,',' order by i.id) from ${orderItems} i where i.order_id="orders"."id"),
 (select string_agg(a.id::text||':'||a.xmin::text,',' order by a.id) from ${allocations} a where a.order_id="orders"."id"))`;
const selected = (ids: string[]) =>
	sql`"orders"."id"=any(${sql.param(ids)}::uuid[])`;
const digest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stale = () =>
	new Error("Orders or rules changed. Review the selection again.");
const displayKeys = [
	"entityId",
	"categoryId",
	"paymentMethodId",
	"reimbursableOverride",
	"reviewState",
	"tags",
] as const;
type Key = (typeof displayKeys)[number];

function proposal(
	order: Order,
	items: Item[],
	active: RuleLike[],
	last4: string | null,
	manual?: Partial<ReviewSnapshot>,
) {
	const before = snapshot(order);
	const after = { ...before };
	const preserved: string[] = [];
	const conflicts: string[] = [];
	const subject: RuleSubject = {
		source: order.source,
		merchant: order.merchantName,
		itemTitles: items.map((i) => i.title),
		skus: items.flatMap((i) => (i.sku ? [i.sku] : [])),
		paymentLast4: last4,
		placedByGroup: order.placedByGroup,
		shipToAddress: order.shipToAddress,
		checkoutEmailDomain: order.checkoutEmailDomain,
		totalMinor: order.totalMinor,
		currency: order.currency,
	};
	const matched = active.filter((r) => ruleMatches(r, subject));
	const { actions, matchedRuleIds } = evaluateRules(matched, subject);
	for (const key of [
		"entityId",
		"categoryId",
		"reimbursable",
		"file",
	] as const) {
		if (
			new Set(matched.map((r) => r.actions[key]).filter((v) => v !== undefined))
				.size > 1
		)
			conflicts.push(key);
	}
	const allocated = () =>
		Boolean(after.entityId || items.some((i) => i.entityId));
	const set = <K extends Key>(field: K, value: ReviewSnapshot[K]) => {
		if (JSON.stringify(before[field]) === JSON.stringify(value)) return;
		// Pre-upgrade assignments have no reliable provenance. Preserve them too.
		if (
			before.manualFields.includes(field) ||
			(before[field] != null && field !== "tags" && field !== "reviewState")
		)
			preserved.push(field);
		else after[field] = value;
	};
	if (manual) {
		for (const [key, value] of Object.entries(manual))
			if (value !== undefined) Object.assign(after, { [key]: value });
	} else {
		if (actions.entityId) set("entityId", actions.entityId);
		if (actions.categoryId) set("categoryId", actions.categoryId);
		if (actions.reimbursable)
			set(
				"reimbursableOverride",
				actions.reimbursable === "auto" ? null : actions.reimbursable === "yes",
			);
		if (actions.tags?.length)
			set("tags", [...new Set([...order.tags, ...actions.tags])]);
		if (actions.file && allocated()) set("reviewState", "filed");
	}
	const changed = displayKeys.filter(
		(k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
	);
	if (changed.length) {
		if (manual)
			after.manualFields = [...new Set([...before.manualFields, ...changed])];
		else after.ruleId = matchedRuleIds[0] ?? before.ruleId;
	}
	const unallocated =
		(manual?.reviewState === "filed" || !!actions.file) && !allocated();
	return {
		before,
		after,
		changed,
		preserved,
		conflicts,
		unallocated,
		ruleIds: matchedRuleIds,
		matchingIds: matched.map((r) => r.id),
		matched: matched.map((r) => r.name),
	};
}

async function buildPlan(
	tx: Tx,
	ownerId: string,
	input: Request,
	lock: boolean,
	draft?: RuleLike,
) {
	const manual = input.mode === "manual" ? input : null;
	const predicates = [eq(orders.ownerId, ownerId)];
	if (manual) {
		predicates.push(selected(manual.ids));
		if (manual.hintGroup) {
			predicates.push(
				eq(orders.source, manual.hintGroup.source),
				eq(orders.paymentHint, manual.hintGroup.hint),
				eq(orders.reviewState, "inbox"),
				isNull(orders.paymentMethodId),
				sql`${orders.status} <> 'cancelled' and not ('paymentMethodId'=any(${orders.manualFields}))`,
			);
		}
		if (manual.filters) {
			const { orderListConditionsForOwner } = await import("./ledger.server");
			predicates.push(...orderListConditionsForOwner(ownerId, manual.filters));
		}
	} else predicates.push(eq(orders.reviewState, "inbox"));
	const where = and(...predicates);
	const query = tx
		.select({ order: orders, version: revision })
		.from(orders)
		.where(where)
		.orderBy(orders.id);
	const rows = await (lock ? query.for("update") : query);
	if (manual && rows.length !== manual.ids.length) throw stale();
	const active: RuleLike[] = manual
		? []
		: await tx
				.select()
				.from(rules)
				.where(and(eq(rules.ownerId, ownerId), eq(rules.enabled, true)))
				.orderBy(asc(rules.priority), asc(rules.id));
	if (draft) {
		const index = active.findIndex((r) => r.id === draft.id);
		if (index >= 0) active.splice(index, 1);
		if (draft.enabled) active.push(draft);
		active.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
	}
	const items = await tx
		.select({ item: orderItems })
		.from(orders)
		.innerJoin(orderItems, eq(orderItems.orderId, orders.id))
		.where(where)
		.orderBy(orderItems.orderId, orderItems.position, orderItems.id);
	const byOrder = new Map<string, Item[]>();
	for (const { item } of items) {
		const group = byOrder.get(item.orderId) ?? [];
		group.push(item);
		byOrder.set(item.orderId, group);
	}
	const methods = await tx
		.select({
			id: paymentMethods.id,
			last4: paymentMethods.last4,
			archivedAt: paymentMethods.archivedAt,
			label: paymentMethods.label,
			payingEntityId: paymentMethods.payingEntityId,
		})
		.from(paymentMethods)
		.where(eq(paymentMethods.ownerId, ownerId))
		.orderBy(paymentMethods.id);
	const cards = new Map(methods.map((m) => [m.id, m]));
	const entitiesOwned = new Set(
		(
			await tx
				.select({ id: entities.id })
				.from(entities)
				.where(eq(entities.ownerId, ownerId))
		).map((e) => e.id),
	);
	const categoriesOwned = new Map(
		(
			await tx
				.select({ id: categories.id, entityId: categories.entityId })
				.from(categories)
				.where(eq(categories.ownerId, ownerId))
		).map((c) => [c.id, c.entityId]),
	);
	const totals = new Map<
		string,
		{ count: number; amountMinor: number; unknown: number }
	>();
	const planned = rows.flatMap(({ order }) => {
		const lines = byOrder.get(order.id) ?? [];
		const decision = proposal(
			order,
			lines,
			active,
			cards.get(order.paymentMethodId ?? "")?.last4 || null,
			manual?.changes,
		);
		if (!manual && !decision.matched.length) return [];
		const { after } = decision;
		if (after.entityId && !entitiesOwned.has(after.entityId))
			throw new Error("Unknown entity");
		if (after.categoryId && !categoriesOwned.has(after.categoryId))
			throw new Error("Unknown category");
		if (after.paymentMethodId && !cards.has(after.paymentMethodId))
			throw new Error("Unknown payment method");
		const restricted = categoriesOwned.get(after.categoryId ?? "");
		if (restricted && after.entityId && after.entityId !== restricted)
			decision.conflicts.push("category belongs to another entity");
		if (
			lines.some(
				(i) => i.entityId && after.entityId && i.entityId !== after.entityId,
			)
		)
			decision.conflicts.push("item assignment differs");
		if (
			lines.some(
				(i) =>
					i.categoryId && after.categoryId && i.categoryId !== after.categoryId,
			)
		)
			decision.conflicts.push("item category differs");
		const currency = order.currency ?? "Unknown";
		const total = totals.get(currency) ?? {
			count: 0,
			amountMinor: 0,
			unknown: 0,
		};
		total.count++;
		if (order.totalMinor == null) total.unknown++;
		else total.amountMinor += order.totalMinor;
		totals.set(currency, total);
		return [
			{
				...decision,
				id: order.id,
				merchantName: order.merchantName,
				externalOrderId: order.externalOrderId,
				orderDate: order.orderDate,
				source: order.source,
				totalMinor: order.totalMinor,
				currency: order.currency,
				status: order.status,
				items: lines.slice(0, 3).map((i) => i.title),
				paymentHint: order.paymentHint,
			},
		];
	});
	const target = manual?.changes.paymentMethodId;
	if (manual?.hintGroup && (!target || cards.get(target)?.archivedAt))
		throw stale();
	const funding =
		manual && target !== undefined && Object.keys(manual.changes).length === 1
			? await pendingImpact(
					tx,
					ownerId,
					manual.ids,
					cards.get(target ?? "")?.payingEntityId ?? null,
				)
			: null;
	const token = digest([
		funding,
		ownerId,
		input,
		active,
		methods,
		rows.map((r) => [r.order.id, r.version]),
		planned,
	]);
	return {
		token,
		funding,
		scanned: rows.length,
		rows: planned,
		totals: [...totals].map(([currency, v]) => ({ currency, ...v })),
		changed: planned.filter((r) => r.changed.length).length,
		unallocated: planned.filter((r) => r.unallocated).length,
	};
}

export function previewReviewForOwner(
	ownerId: string,
	input: Request,
	draft?: z.output<typeof ruleInput>,
) {
	return db.transaction(
		(tx) =>
			buildPlan(
				tx,
				ownerId,
				input,
				false,
				draft ? { ...draft, id: draft.id ?? "draft" } : undefined,
			),
		{ isolationLevel: "repeatable read", accessMode: "read only" },
	);
}

async function versions(tx: Tx, ownerId: string, ids: string[]) {
	const rows = await tx
		.select({ id: orders.id, version: revision })
		.from(orders)
		.where(and(eq(orders.ownerId, ownerId), selected(ids)))
		.orderBy(orders.id)
		.for("update");
	return new Map(rows.map((r) => [r.id, digest(r.version)]));
}
async function write(
	tx: Tx,
	ownerId: string,
	id: string,
	state: ReviewSnapshot,
	previous: ReviewSnapshot,
	undo = false,
) {
	await tx
		.update(orders)
		.set({
			...state,
			filedAt:
				state.reviewState !== "filed"
					? null
					: state.filedAt
						? new Date(state.filedAt)
						: new Date(),
			updatedAt: new Date(),
		})
		.where(and(eq(orders.ownerId, ownerId), eq(orders.id, id)));
	if (
		previous.entityId !== state.entityId ||
		previous.categoryId !== state.categoryId ||
		previous.reimbursableOverride !== state.reimbursableOverride ||
		previous.paymentMethodId !== state.paymentMethodId
	)
		await recomputeAllocations(tx, id);
	await audit(
		tx,
		{ type: "user", id: ownerId },
		undo ? "order.review_undone" : "order.reviewed",
		id,
		{
			fields: displayKeys.filter(
				(key) => JSON.stringify(previous[key]) !== JSON.stringify(state[key]),
			),
		},
	);
}
export async function commitReviewForOwner(
	ownerId: string,
	input: Request,
	expected?: string,
) {
	const result = await db.transaction(
		async (tx) => {
			const plan = await buildPlan(tx, ownerId, input, true);
			if (expected !== undefined && plan.token !== expected) throw stale();
			const changed = plan.rows.filter((row) => row.changed.length);
			if (!changed.length) return { changed: 0, batchId: null, events: [] };
			const ruleCounts = new Map<string, number>();
			for (const row of changed) {
				await write(tx, ownerId, row.id, row.after, row.before);
				for (const id of row.ruleIds)
					ruleCounts.set(id, (ruleCounts.get(id) ?? 0) + 1);
			}
			for (const [id, n] of ruleCounts)
				await tx
					.update(rules)
					.set({
						matchCount: sql`${rules.matchCount}+${n}`,
						lastMatchedAt: new Date(),
					})
					.where(and(eq(rules.ownerId, ownerId), eq(rules.id, id)));
			const revisions = await versions(
				tx,
				ownerId,
				changed.map((r) => r.id),
			);
			const batchId = crypto.randomUUID();
			await tx.insert(reviewBatches).values({
				id: batchId,
				ownerId,
				mode: input.mode,
				changes: changed.map((row) => ({
					id: row.id,
					before: row.before,
					version: revisions.get(row.id) ?? "",
				})),
			});
			return {
				changed: changed.length,
				batchId,
				events: changed.map((row) => ({
					id: row.id,
					file:
						row.after.reviewState === "filed" &&
						row.before.reviewState !== "filed",
					assign:
						row.after.entityId && row.after.entityId !== row.before.entityId,
				})),
			};
		},
		{ isolationLevel: "serializable" },
	);
	if (result.changed)
		publishLedgerEvent(ownerId, { type: "orders", orderIds: [], created: 0 });
	for (const event of result.events) {
		if (event.assign) void emitOrderEvent(ownerId, event.id, "order.assigned");
		if (event.file) void emitOrderEvent(ownerId, event.id, "order.filed");
	}
	return { changed: result.changed, batchId: result.batchId };
}
export async function undoReviewForOwner(ownerId: string, batchId: string) {
	const result = await db.transaction(
		async (tx) => {
			const scope = and(
				eq(reviewBatches.ownerId, ownerId),
				eq(reviewBatches.id, batchId),
				isNull(reviewBatches.undoneAt),
			);
			const [batch] = await tx
				.select()
				.from(reviewBatches)
				.where(scope)
				.for("update");
			if (!batch)
				throw new Error("This change is no longer available to undo.");
			const ids = batch.changes.map((c) => c.id);
			const revisions = await versions(tx, ownerId, ids);
			if (batch.changes.some((c) => revisions.get(c.id) !== c.version))
				throw new Error(
					"An order changed since this review. Nothing was undone.",
				);
			const current = await tx
				.select()
				.from(orders)
				.where(and(eq(orders.ownerId, ownerId), selected(ids)));
			const byId = new Map(current.map((o) => [o.id, snapshot(o)]));
			for (const row of batch.changes) {
				const previous = byId.get(row.id);
				if (!previous) throw stale();
				await write(tx, ownerId, row.id, row.before, previous, true);
			}
			await tx.update(reviewBatches).set({ undoneAt: new Date() }).where(scope);
			return { changed: ids.length };
		},
		{ isolationLevel: "serializable" },
	);
	publishLedgerEvent(ownerId, { type: "orders", orderIds: [], created: 0 });
	return result;
}
export async function recentReviewsForOwner(ownerId: string) {
	const rows = await db
		.select({
			id: reviewBatches.id,
			mode: reviewBatches.mode,
			createdAt: reviewBatches.createdAt,
			count: sql<number>`jsonb_array_length(${reviewBatches.changes})`,
		})
		.from(reviewBatches)
		.where(
			and(eq(reviewBatches.ownerId, ownerId), isNull(reviewBatches.undoneAt)),
		)
		.orderBy(desc(reviewBatches.createdAt))
		.limit(10);
	return rows.map((row) => ({
		...row,
		createdAt: row.createdAt.toISOString(),
	}));
}
