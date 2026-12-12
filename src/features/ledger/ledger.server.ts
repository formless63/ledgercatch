/**
 * Owner-scoped queries and mutations behind the ledger UI. Every function
 * resolves the session user first; nothing trusts client-supplied owners.
 */
import {
	and,
	asc,
	count,
	desc,
	eq,
	exists,
	gte,
	inArray,
	isNull,
	lte,
	type SQL,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { claimableAllocationsForOwner } from "#/features/lifecycle/refunds.server";
import { loadCaptureBody } from "#/features/ops/compaction.server";
import {
	appendAuditEvent,
	createAuditActor,
	createAuditSubject,
} from "#/integrations/audit-log/audit.server";
import { auditEvents } from "#/integrations/audit-log/schema";
import { auth } from "#/lib/auth";
import { buildClaimPayload } from "../automation/webhook-events";
import { exactMinor } from "./amount";
import {
	evidenceCountForOrder,
	linkedDocumentForOrder,
	missingEvidenceForOrder,
} from "./attachment-scope";
import { requeueCapture } from "./captures.server";
import {
	deleteEvidenceForOwner,
	linkInTransaction,
	unlinkForOwner,
} from "./evidence.server";
import { evidenceExceptions } from "./evidence-schema";
import { orderIdentityForOwner } from "./identity.server";
import type {
	bulkOrderUpdateInput,
	captureListInput,
	categoryInput,
	claimStatusInput,
	createClaimInput,
	entityInput,
	manualOrderInput,
	orderItemUpdateInput,
	orderListInput,
	orderUpdateInput,
	paymentMethodInput,
	reimbursementStatusInput,
	ruleInput,
} from "./inputs";
import { audit, recomputeAllocations, type Tx } from "./orders.server";
import { afterClaims } from "./outbound.server";
import { payerPlan } from "./payer.server";
import { applyRulesToInbox, loadRuleSubject } from "./process.server";
import { reviewConditions } from "./review-views.server";
import { evaluateRules, ruleMatches } from "./rules";
import {
	allocations,
	captures,
	categories,
	claimLines,
	claims,
	connections,
	documents,
	entities,
	exportAttempts,
	exportReceipts,
	exports,
	orderCaptures,
	orderItems,
	orders,
	paymentMethods,
	rules,
	shipments,
} from "./schema";
import {
	recordOrderChanges,
	recordOrderCreated,
	recordTransition,
} from "./transitions.server";

export async function requireUser() {
	// Lazy: worker bundles reuse the *ForOwner cores without the request runtime.
	const { getRequestHeaders } = await import("@tanstack/react-start/server");
	const session = await auth.api.getSession({ headers: getRequestHeaders() });
	if (!session?.user) throw new Error("UNAUTHORIZED");
	return session.user;
}

async function ownedOrder(ownerId: string, orderId: string) {
	const [row] = await db
		.select({ id: orders.id })
		.from(orders)
		.where(and(eq(orders.id, orderId), eq(orders.ownerId, ownerId)));
	if (!row) throw new Error("NOT_FOUND");
	return row.id;
}

async function assertOwnedRefs(
	ownerId: string,
	refs: { categoryId?: string | null; paymentMethodId?: string | null },
) {
	if (refs.categoryId) {
		const [row] = await db
			.select({ id: categories.id })
			.from(categories)
			.where(
				and(
					eq(categories.id, refs.categoryId),
					eq(categories.ownerId, ownerId),
				),
			);
		if (!row) throw new Error("Unknown category");
	}
	if (refs.paymentMethodId) {
		const [row] = await db
			.select({ id: paymentMethods.id })
			.from(paymentMethods)
			.where(
				and(
					eq(paymentMethods.id, refs.paymentMethodId),
					eq(paymentMethods.ownerId, ownerId),
				),
			);
		if (!row) throw new Error("Unknown payment method");
	}
}

async function assertOwnedEntity(
	ownerId: string,
	entityId: string | null | undefined,
) {
	if (!entityId) return;
	const [row] = await db
		.select({ id: entities.id })
		.from(entities)
		.where(and(eq(entities.id, entityId), eq(entities.ownerId, ownerId)));
	if (!row) throw new Error("Unknown entity");
}

/* ───────────────────────── bootstrap ───────────────────────── */

export async function getBootstrap() {
	const user = await requireUser();
	const [entityRows, categoryRows, methodRows, inbox, pending, failed] =
		await Promise.all([
			db
				.select()
				.from(entities)
				.where(eq(entities.ownerId, user.id))
				.orderBy(asc(entities.sort), asc(entities.name)),
			db
				.select()
				.from(categories)
				.where(eq(categories.ownerId, user.id))
				.orderBy(asc(categories.code), asc(categories.name)),
			db
				.select()
				.from(paymentMethods)
				.where(eq(paymentMethods.ownerId, user.id))
				.orderBy(asc(paymentMethods.label)),
			db
				.select({ n: count() })
				.from(orders)
				.where(
					and(eq(orders.ownerId, user.id), eq(orders.reviewState, "inbox")),
				),
			db
				.select({
					id: allocations.id,
					currency: allocations.currency,
				})
				.from(allocations)
				.innerJoin(orders, eq(orders.id, allocations.orderId))
				.where(
					and(
						eq(orders.ownerId, user.id),
						eq(allocations.reimbursementStatus, "pending"),
						isNull(allocations.claimId),
						eq(allocations.reimbursable, true),
						sql`${orders.reviewState} <> 'ignored'`,
					),
				),
			db
				.select({ n: count() })
				.from(captures)
				.where(
					and(
						eq(captures.ownerId, user.id),
						inArray(captures.status, ["failed", "needs_review"]),
					),
				),
		]);
	const pendingDecisions = await claimableAllocationsForOwner(
		user.id,
		pending.map((row) => row.id),
	);
	const pendingByCurrency = new Map<
		string,
		{ currency: string; total: number; n: number }
	>();
	for (const row of pending) {
		const decision = pendingDecisions.get(row.id);
		if (!decision?.claimable) continue;
		const bucket = pendingByCurrency.get(row.currency) ?? {
			currency: row.currency,
			total: 0,
			n: 0,
		};
		bucket.total += decision.claimMinor;
		bucket.n++;
		pendingByCurrency.set(row.currency, bucket);
	}
	const [lastCapture] = await db
		.select({
			receivedAt: captures.receivedAt,
			extensionVersion: captures.extensionVersion,
		})
		.from(captures)
		.where(eq(captures.ownerId, user.id))
		.orderBy(desc(captures.receivedAt))
		.limit(1);
	return {
		user: {
			id: user.id,
			name: user.name,
			email: user.email,
			image: user.image ?? null,
		},
		entities: entityRows,
		categories: categoryRows,
		paymentMethods: methodRows,
		counts: {
			inbox: inbox[0]?.n ?? 0,
			capturesNeedingAttention: failed[0]?.n ?? 0,
			pendingReimbursement: [...pendingByCurrency.values()],
		},
		lastCapture: lastCapture
			? {
					receivedAt: lastCapture.receivedAt.toISOString(),
					extensionVersion: lastCapture.extensionVersion,
				}
			: null,
		onboarded: entityRows.length > 0,
	};
}

/* ───────────────────────── orders ───────────────────────── */

export async function listOrders(input: z.output<typeof orderListInput>) {
	return listOrdersForOwner((await requireUser()).id, input);
}

export function orderListConditionsForOwner(
	ownerId: string,
	input: z.output<typeof orderListInput>,
) {
	const user = { id: ownerId };
	const where: SQL[] = [eq(orders.ownerId, user.id)];
	if (input.view !== "all") where.push(eq(orders.reviewState, input.view));
	if (input.categoryId === "uncategorized")
		where.push(isNull(orders.categoryId));
	else if (input.categoryId)
		where.push(eq(orders.categoryId, input.categoryId));
	if (input.entityId === "unassigned") where.push(isNull(orders.entityId));
	else if (input.entityId)
		where.push(
			sql`(${orders.entityId} = ${input.entityId} or exists (select 1 from ${allocations} a where a.order_id = "orders"."id" and a.entity_id = ${input.entityId}))`,
		);
	if (input.source) where.push(eq(orders.source, input.source));
	if (input.status) where.push(eq(orders.status, input.status as never));
	if (input.from) where.push(gte(orders.orderDate, input.from));
	if (input.to) where.push(lte(orders.orderDate, input.to));
	if (input.reimbursement) {
		const statusClause =
			input.reimbursement === "reimbursable"
				? eq(allocations.reimbursable, true)
				: eq(allocations.reimbursementStatus, input.reimbursement);
		where.push(
			exists(
				db
					.select({ one: sql`1` })
					.from(allocations)
					.where(and(eq(allocations.orderId, orders.id), statusClause)),
			),
		);
	}
	if (input.missingInvoice) where.push(missingEvidenceForOrder(ownerId));
	if (input.exception) where.push(reviewConditions(ownerId)[input.exception]);
	if (input.q) {
		const query = input.q;
		where.push(
			sql`(${orders.searchVector} @@ websearch_to_tsquery('simple', ${query}) or ${orders.externalOrderId} ilike ${`%${query}%`} or ${orders.merchantName} ilike ${`%${query}%`})`,
		);
	}
	return where;
}
export async function listOrdersForOwner(
	ownerId: string,
	input: z.output<typeof orderListInput>,
) {
	const where = orderListConditionsForOwner(ownerId, input);
	const orderBy =
		input.sort === "date_asc"
			? [asc(orders.orderDate), asc(orders.firstSeenAt)]
			: input.sort === "total_desc"
				? [sql`${orders.totalMinor} desc nulls last`]
				: input.sort === "captured_desc"
					? [desc(orders.lastCapturedAt)]
					: [
							sql`${orders.orderDate} desc nulls last`,
							desc(orders.firstSeenAt),
						];

	const rows = await db
		.select({
			id: orders.id,
			source: orders.source,
			externalOrderId: orders.externalOrderId,
			merchantName: orders.merchantName,
			orderUrl: orders.orderUrl,
			orderDate: orders.orderDate,
			status: orders.status,
			statusText: orders.statusText,
			currency: orders.currency,
			totalMinor: orders.totalMinor,
			taxMinor: orders.taxMinor,
			entityId: orders.entityId,
			categoryId: orders.categoryId,
			paymentMethodId: orders.paymentMethodId,
			paymentHint: orders.paymentHint,
			reimbursableOverride: orders.reimbursableOverride,
			reviewState: orders.reviewState,
			tags: orders.tags,
			ruleId: orders.ruleId,
			firstSeenAt: orders.firstSeenAt,
			lastCapturedAt: orders.lastCapturedAt,
			itemCount:
				sql<number>`(select count(*) from ${orderItems} i where i.order_id = "orders"."id")`.mapWith(
					Number,
				),
			firstItemTitle: sql<
				string | null
			>`(select i.title from ${orderItems} i where i.order_id = "orders"."id" order by i.position limit 1)`,
			firstItemImage: sql<
				string | null
			>`(select i.image_url from ${orderItems} i where i.order_id = "orders"."id" and i.image_url is not null order by i.position limit 1)`,
			documentCount: evidenceCountForOrder(ownerId),
			total: sql<number>`count(*) over()`.mapWith(Number),
		})
		.from(orders)
		.where(and(...where))
		.orderBy(...orderBy, orders.id)
		.limit(input.limit)
		.offset(input.offset);

	const ids = rows.map((row) => row.id);
	const allocationRows = ids.length
		? await db
				.select({
					id: allocations.id,
					orderId: allocations.orderId,
					entityId: allocations.entityId,
					categoryBreakdown: allocations.categoryBreakdown,
					categoryId: allocations.categoryId,
					amountMinor: allocations.amountMinor,
					currency: allocations.currency,
					reimbursable: allocations.reimbursable,
					reimbursementStatus: allocations.reimbursementStatus,
				})
				.from(allocations)
				.where(inArray(allocations.orderId, ids))
		: [];
	const byOrder = new Map<string, typeof allocationRows>();
	for (const row of allocationRows) {
		const list = byOrder.get(row.orderId) ?? [];
		list.push(row);
		byOrder.set(row.orderId, list);
	}
	return {
		total: rows[0]?.total ?? 0,
		orders: rows.map(({ total: _total, ...row }) => ({
			...row,
			firstSeenAt: row.firstSeenAt.toISOString(),
			lastCapturedAt: row.lastCapturedAt.toISOString(),
			allocations: byOrder.get(row.id) ?? [],
		})),
	};
}

export type OrderListResult = Awaited<ReturnType<typeof listOrders>>;
export type OrderListRow = OrderListResult["orders"][number];

export async function getOrder(orderId: string) {
	return getOrderForOwner((await requireUser()).id, orderId);
}

export async function getOrderForOwner(ownerId: string, orderId: string) {
	const user = { id: ownerId };
	const [order] = await db
		.select()
		.from(orders)
		.where(and(eq(orders.id, orderId), eq(orders.ownerId, user.id)));
	if (!order) throw new Error("NOT_FOUND");
	const [
		attemptRows,
		receiptRows,
		items,
		shipmentRows,
		allocationRows,
		documentRows,
		captureRows,
		history,
		exportRows,
		[exception],
	] = await Promise.all([
		db
			.select()
			.from(exportAttempts)
			.where(
				and(
					eq(exportAttempts.ownerId, ownerId),
					eq(exportAttempts.orderId, orderId),
				),
			)
			.orderBy(desc(exportAttempts.createdAt)),
		db
			.select({
				attemptId: exportReceipts.attemptId,
				reference: exportReceipts.reference,
				remoteId: exportReceipts.remoteId,
			})
			.from(exportReceipts)
			.innerJoin(
				exportAttempts,
				eq(exportAttempts.id, exportReceipts.attemptId),
			)
			.where(
				and(
					eq(exportReceipts.ownerId, ownerId),
					eq(exportAttempts.ownerId, ownerId),
					eq(exportAttempts.orderId, orderId),
				),
			),
		db
			.select()
			.from(orderItems)
			.where(eq(orderItems.orderId, orderId))
			.orderBy(asc(orderItems.position)),
		db.select().from(shipments).where(eq(shipments.orderId, orderId)),
		db.select().from(allocations).where(eq(allocations.orderId, orderId)),
		db
			.select({
				id: documents.id,
				kind: documents.kind,
				fileName: documents.fileName,
				contentType: documents.contentType,
				sizeBytes: documents.sizeBytes,
				sha256: documents.sha256,
				originUrl: documents.originUrl,
				createdAt: documents.createdAt,
			})
			.from(documents)
			.where(linkedDocumentForOrder(ownerId, orderId))
			.orderBy(desc(documents.createdAt)),
		db
			.select({
				id: captures.id,
				kind: captures.kind,
				trigger: captures.trigger,
				pageType: captures.pageType,
				pageUrl: captures.pageUrl,
				status: captures.status,
				parserId: captures.parserId,
				capturedAt: captures.capturedAt,
				error: captures.error,
				screenshotDocumentId: captures.screenshotDocumentId,
			})
			.from(orderCaptures)
			.innerJoin(captures, eq(captures.id, orderCaptures.captureId))
			.where(eq(orderCaptures.orderId, orderId))
			.orderBy(desc(captures.capturedAt)),
		db
			.select()
			.from(auditEvents)
			.where(
				and(
					eq(auditEvents.subjectType, "order"),
					eq(auditEvents.subjectId, orderId),
				),
			)
			.orderBy(desc(auditEvents.createdAt))
			.limit(100),
		db
			.select({
				id: exports.id,
				attemptId: exports.attemptId,
				currency: exports.currency,
				reviewedAt: exports.reviewedAt,
				allocationId: exports.allocationId,
				entityId: exports.entityId,
				amountMinor: exports.amountMinor,
				status: exports.status,
				remoteId: exports.remoteId,
				remoteUrl: exports.remoteUrl,
				error: exports.error,
				sentAt: exports.sentAt,
				connectionId: connections.id,
				connectionName: connections.name,
				provider: connections.provider,
			})
			.from(exports)
			.innerJoin(connections, eq(connections.id, exports.connectionId))
			.where(
				and(eq(connections.ownerId, ownerId), eq(exports.orderId, orderId)),
			),
		db
			.select({ reason: evidenceExceptions.reason })
			.from(evidenceExceptions)
			.where(
				and(
					eq(evidenceExceptions.ownerId, ownerId),
					eq(evidenceExceptions.orderId, orderId),
				),
			),
	]);
	return {
		order: {
			...order,
			searchVector: undefined,
			firstSeenAt: order.firstSeenAt.toISOString(),
			lastCapturedAt: order.lastCapturedAt.toISOString(),
			filedAt: order.filedAt?.toISOString() ?? null,
			updatedAt: order.updatedAt.toISOString(),
		},
		items,
		shipments: shipmentRows.map((s) => ({
			...s,
			updatedAt: s.updatedAt.toISOString(),
		})),
		allocations: allocationRows.map((a) => ({
			...a,
			updatedAt: a.updatedAt.toISOString(),
		})),
		unavailable: exception?.reason ?? null,
		documents: documentRows.map((d) => ({
			...d,
			createdAt: d.createdAt.toISOString(),
		})),
		captures: captureRows.map((c) => ({
			...c,
			capturedAt: c.capturedAt.toISOString(),
		})),
		history: history.map((event) => ({
			id: event.id,
			action: event.action,
			actorType: event.actorType,
			actorId: event.actorId,
			metadata: event.metadata,
			createdAt: event.createdAt.toISOString(),
		})),
		exports: exportRows.map((e) => ({
			requests: attemptRows
				.filter((row) => row.exportId === e.id)
				.map((row) => ({
					reference: row.reference,
					destination: row.snapshot.destinationName,
					currency: row.currency,
					grossMinor: row.grossMinor,
					amountMinor: row.amountMinor,
					files: row.snapshot.documents.map((doc) => doc.fileName),
					categories: row.snapshot.categories.map(
						({ categoryId, name, amountMinor }, i) => ({
							categoryId,
							name,
							amountMinor,
							remoteId:
								receiptRows.find(
									(r) =>
										r.attemptId === row.id &&
										r.reference ===
											(row.snapshot.categories.length === 1
												? row.reference
												: `${row.reference}-${i + 1}`),
								)?.remoteId ?? null,
						}),
					),
				})),
			...e,
			sentAt: e.sentAt?.toISOString() ?? null,
		})),
	};
}
export type OrderDetail = Awaited<ReturnType<typeof getOrder>>;

export async function updateOrder(input: z.output<typeof orderUpdateInput>) {
	return updateOrderForOwner((await requireUser()).id, input);
}

async function editOrdersForOwner(
	ownerId: string,
	ids: string[],
	changes: Omit<z.output<typeof orderUpdateInput>, "id">,
) {
	await assertOwnedEntity(ownerId, changes.entityId);
	await assertOwnedRefs(ownerId, changes);
	const fields = Object.keys(changes).filter(
		(k) => changes[k as keyof typeof changes] !== undefined,
	);
	return db.transaction(async (tx) => {
		const owned = await tx
			.select({
				id: orders.id,
				entityId: orders.entityId,
				reviewState: orders.reviewState,
			})
			.from(orders)
			.where(and(eq(orders.ownerId, ownerId), inArray(orders.id, ids)))
			.orderBy(orders.id)
			.for("update");
		for (const before of owned) {
			const [after] = await tx
				.update(orders)
				.set({
					...changes,
					manualFields: sql`array(select distinct unnest(${orders.manualFields} || ${sql.param(fields)}::text[]))`,
					filedAt:
						changes.reviewState === undefined ||
						changes.reviewState === before.reviewState
							? undefined
							: changes.reviewState === "filed"
								? new Date()
								: null,
					updatedAt: new Date(),
				})
				.where(and(eq(orders.ownerId, ownerId), eq(orders.id, before.id)))
				.returning();
			if (!after) throw new Error("NOT_FOUND");
			await recomputeAllocations(tx, before.id);
			await audit(
				tx,
				{ type: "user", id: ownerId },
				"order.updated",
				before.id,
				{ fields },
			);
			await recordOrderChanges(tx, before, after);
		}
		return { updated: owned.length };
	});
}
export async function updateOrderForOwner(
	ownerId: string,
	input: z.output<typeof orderUpdateInput>,
) {
	const { id, ...changes } = input;
	const result = await editOrdersForOwner(ownerId, [id], changes);
	if (!result.updated) throw new Error("NOT_FOUND");
	return { ok: true };
}

export async function bulkUpdateOrders(
	input: z.output<typeof bulkOrderUpdateInput>,
) {
	return bulkUpdateOrdersForOwner((await requireUser()).id, input);
}

export async function bulkUpdateOrdersForOwner(
	ownerId: string,
	input: z.output<typeof bulkOrderUpdateInput>,
) {
	const { ids, ...changes } = input;
	return editOrdersForOwner(ownerId, ids, changes);
}

export async function updateOrderItem(
	input: z.output<typeof orderItemUpdateInput>,
) {
	return updateOrderItemForOwner((await requireUser()).id, input);
}

export async function updateOrderItemForOwner(
	ownerId: string,
	input: z.output<typeof orderItemUpdateInput>,
) {
	const user = { id: ownerId };
	const [item] = await db
		.select({ id: orderItems.id, orderId: orderItems.orderId })
		.from(orderItems)
		.innerJoin(orders, eq(orders.id, orderItems.orderId))
		.where(and(eq(orderItems.id, input.itemId), eq(orders.ownerId, user.id)));
	if (!item) throw new Error("NOT_FOUND");
	await assertOwnedEntity(user.id, input.entityId);
	await assertOwnedRefs(
		user.id,
		input as { categoryId?: string | null; paymentMethodId?: string | null },
	);
	const set: Partial<typeof orderItems.$inferInsert> = {};
	if (input.entityId !== undefined) set.entityId = input.entityId;
	if (input.categoryId !== undefined) set.categoryId = input.categoryId;
	await db.transaction(async (tx) => {
		await tx.update(orderItems).set(set).where(eq(orderItems.id, item.id));
		await recomputeAllocations(tx, item.orderId);
		await audit(
			tx,
			{ type: "user", id: user.id },
			"order.item_updated",
			item.orderId,
			{
				itemId: item.id,
				...set,
			},
		);
	});
	return { ok: true };
}

export async function createManualOrder(
	input: z.output<typeof manualOrderInput>,
) {
	return createManualOrderForOwner((await requireUser()).id, input);
}

export async function createManualOrderForOwner(
	ownerId: string,
	input: z.output<typeof manualOrderInput>,
	transaction?: Tx,
) {
	const toMinor = (value?: string) => {
		if (value === undefined) return null;
		const result = exactMinor(value, input.currency);
		if (result === null) throw new Error("Invalid amount for currency");
		return result;
	};
	const user = { id: ownerId };
	await assertOwnedEntity(user.id, input.entityId);
	await assertOwnedRefs(
		user.id,
		input as { categoryId?: string | null; paymentMethodId?: string | null },
	);
	const externalOrderId = input.externalOrderId || `MAN-${crypto.randomUUID()}`;
	const insert = async (tx: Tx) => {
		const [duplicate] = await tx
			.select({ id: orders.id })
			.from(orders)
			.where(orderIdentityForOwner(ownerId, "generic", externalOrderId))
			.for("update");
		if (duplicate) throw new Error("An order already uses this reference.");
		const [row] = await tx
			.insert(orders)
			.values({
				ownerId: user.id,
				source: "generic",
				externalOrderId,
				merchantName: input.merchantName,
				orderDate: input.orderDate,
				currency: input.currency,
				totalMinor: toMinor(input.total),
				taxMinor: toMinor(input.tax),
				shippingMinor: toMinor(input.shipping),
				entityId: input.entityId ?? null,
				categoryId: input.categoryId ?? null,
				paymentMethodId: input.paymentMethodId ?? null,
				notes: input.notes ?? null,
				status: "placed",
				itemsText: input.items.map((item) => item.title).join(" · "),
			})
			.returning({ id: orders.id });
		if (!row) throw new Error("Insert failed");
		if (input.items.length)
			await tx.insert(orderItems).values(
				input.items.map((item, position) => ({
					orderId: row.id,
					position,
					title: item.title,
					quantity: item.quantity,
					totalMinor: toMinor(item.total),
				})),
			);
		await recomputeAllocations(tx, row.id);
		await recordOrderCreated(tx, ownerId, row.id);
		await audit(
			tx,
			{ type: "user", id: user.id },
			"order.created_manually",
			row.id,
		);
		return row.id;
	};
	const orderId = transaction
		? await insert(transaction)
		: await db.transaction(insert);
	return { id: orderId };
}

/* ───────────────────────── reimbursements ───────────────────────── */

export async function setReimbursementStatus(
	input: z.output<typeof reimbursementStatusInput>,
) {
	return setReimbursementStatusForOwner((await requireUser()).id, input);
}

export async function setReimbursementStatusForOwner(
	ownerId: string,
	input: z.output<typeof reimbursementStatusInput>,
) {
	const user = { id: ownerId };
	const owned = await db
		.select({ id: allocations.id, orderId: allocations.orderId })
		.from(allocations)
		.innerJoin(orders, eq(orders.id, allocations.orderId))
		.where(
			and(
				eq(orders.ownerId, user.id),
				inArray(allocations.id, input.allocationIds),
			),
		);
	await db.transaction(async (tx) => {
		for (const row of owned) {
			await tx
				.update(allocations)
				.set({
					reimbursementStatus: input.status,
					...(input.status === "none"
						? { reimbursable: false }
						: { reimbursable: true }),
					updatedAt: new Date(),
				})
				.where(
					and(
						eq(allocations.id, row.id),
						isNull(allocations.claimId),
						sql`${allocations.reimbursementStatus} not in ('submitted','reimbursed')`,
					),
				)
				.returning({ id: allocations.id })
				.then((rows) => {
					if (!rows.length)
						throw new Error(
							"Resolve the submitted or paid reimbursement first",
						);
				});
			await audit(
				tx,
				{ type: "user", id: user.id },
				"order.reimbursement",
				row.orderId,
				{
					allocationId: row.id,
					status: input.status,
				},
			);
		}
	});
	return { updated: owned.length };
}

export async function getReimbursements() {
	return getReimbursementsForOwner((await requireUser()).id);
}

export async function getReimbursementsForOwner(ownerId: string) {
	const user = { id: ownerId };
	const open = await db
		.select({
			id: allocations.id,
			orderId: allocations.orderId,
			entityId: allocations.entityId,
			amountMinor:
				sql<number>`coalesce(${claimLines.amountMinor},${allocations.amountMinor})`.mapWith(
					Number,
				),
			currency: sql<string>`coalesce(${claimLines.currency}, ${allocations.currency})`,
			reimbursementStatus: allocations.reimbursementStatus,
			claimId: allocations.claimId,
			externalOrderId: orders.externalOrderId,
			merchantName: orders.merchantName,
			source: orders.source,
			orderDate: orders.orderDate,
			payingEntityId: sql<
				string | null
			>`coalesce(${claimLines.payerEntityId}, ${paymentMethods.payingEntityId})`,
			paymentLabel: sql<
				string | null
			>`case when ${claimLines.claimId} is not null then ${claimLines.paymentLabel} else ${paymentMethods.label} end`,
			documentCount: evidenceCountForOrder(user.id),
		})
		.from(allocations)
		.innerJoin(orders, eq(orders.id, allocations.orderId))
		.leftJoin(
			claimLines,
			and(
				eq(claimLines.ownerId, ownerId),
				eq(claimLines.claimId, allocations.claimId),
				eq(claimLines.allocationId, allocations.id),
			),
		)
		.leftJoin(paymentMethods, eq(paymentMethods.id, orders.paymentMethodId))
		.where(
			and(
				eq(orders.ownerId, user.id),
				eq(allocations.reimbursable, true),
				sql`${orders.reviewState} <> 'ignored'`,
				inArray(allocations.reimbursementStatus, [
					"pending",
					"submitted",
					"rejected",
				]),
			),
		)
		.orderBy(asc(orders.orderDate));
	const decisions = await claimableAllocationsForOwner(
		ownerId,
		open.filter((row) => !row.claimId).map((row) => row.id),
	);
	const claimRows = await db
		.select()
		.from(claims)
		.where(eq(claims.ownerId, user.id))
		.orderBy(desc(claims.createdAt));
	return {
		open: open.flatMap((row) => {
			if (row.claimId) return [row];
			const decision = decisions.get(row.id);
			return decision?.claimable
				? [{ ...row, amountMinor: decision.claimMinor }]
				: [];
		}),
		claims: claimRows.map((claim) => ({
			...claim,
			createdAt: claim.createdAt.toISOString(),
			submittedAt: claim.submittedAt?.toISOString() ?? null,
			paidAt: claim.paidAt?.toISOString() ?? null,
		})),
	};
}

export async function createClaim(input: z.output<typeof createClaimInput>) {
	return createClaimForOwner((await requireUser()).id, input);
}

export async function createClaimForOwner(
	ownerId: string,
	input: z.output<typeof createClaimInput>,
) {
	const user = { id: ownerId };
	const created = await db.transaction(async (tx) => {
		// Serialize against refund, reclassification and merge mutations first.
		await tx
			.select({ id: orders.id })
			.from(orders)
			.where(
				and(
					eq(orders.ownerId, ownerId),
					inArray(
						orders.id,
						tx
							.select({ id: allocations.orderId })
							.from(allocations)
							.where(inArray(allocations.id, input.allocationIds)),
					),
				),
			)
			.orderBy(orders.id)
			.for("update");
		const candidateRows = await tx
			.select({
				id: allocations.id,
				orderId: allocations.orderId,
				entityId: allocations.entityId,
				amountMinor: allocations.amountMinor,
				currency: allocations.currency,
				payingEntityId: paymentMethods.payingEntityId,
				paymentMethodId: paymentMethods.id,
				paymentLabel: paymentMethods.label,
				paymentLast4: paymentMethods.last4,
				categoryBreakdown: allocations.categoryBreakdown,
				source: orders.source,
				merchantName: orders.merchantName,
				externalOrderId: orders.externalOrderId,
				orderDate: orders.orderDate,
				grossMinor: allocations.amountMinor,
			})
			.from(allocations)
			.innerJoin(orders, eq(orders.id, allocations.orderId))
			.leftJoin(paymentMethods, eq(paymentMethods.id, orders.paymentMethodId))
			.where(
				and(
					eq(orders.ownerId, user.id),
					sql`${orders.reviewState} <> 'ignored'`,
					eq(paymentMethods.ownerId, ownerId),
					inArray(allocations.id, input.allocationIds),
					// Never claim the same allocation twice.
					isNull(allocations.claimId),
					eq(allocations.reimbursable, true),
					inArray(allocations.reimbursementStatus, ["pending", "rejected"]),
				),
			)
			.orderBy(allocations.id)
			.for("update", { of: allocations });
		if (candidateRows.length !== new Set(input.allocationIds).size)
			throw new Error("Selection changed or no longer claimable");
		// Refunds reduce what can be claimed; fully refunded/cancelled items drop out.
		const decisions = await claimableAllocationsForOwner(
			user.id,
			candidateRows.map((row) => row.id),
			tx,
		);
		const rows = candidateRows.flatMap((row) => {
			const decision = decisions.get(row.id);
			if (!decision?.claimable)
				throw new Error(
					"Selection contains an ineligible refund or cancellation",
				);
			return [{ ...row, amountMinor: decision.claimMinor }];
		});
		if (rows.length === 0) throw new Error("Nothing to claim");
		const groups = new Map<string, typeof rows>();
		for (const row of rows) {
			if (!row.payingEntityId)
				throw new Error(
					"Some orders have no paying entity. Map their payment method to an entity first.",
				);
			const key = `${row.payingEntityId}|${row.entityId}|${row.currency}`;
			groups.set(key, [...(groups.get(key) ?? []), row]);
		}
		const created: string[] = [];

		for (const [key, group] of groups) {
			const [payerEntityId, owingEntityId, currency] = key.split("|") as [
				string,
				string,
				string,
			];
			const totalMinor = group.reduce((sum, row) => sum + row.amountMinor, 0);
			if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0)
				throw new Error("Invalid claim amount");
			const [claim] = await tx
				.insert(claims)
				.values({
					ownerId: user.id,
					payerEntityId,
					owingEntityId,
					currency,
					status: "submitted",
					submittedAt: new Date(),
					totalMinor,
					reference: input.reference ?? null,
					notes: input.notes ?? null,
				})
				.returning();
			if (!claim) throw new Error("Claim insert failed");
			created.push(claim.id);
			await recordTransition(
				tx,
				ownerId,
				"claim.created",
				claim.id,
				buildClaimPayload(claim, process.env.APP_BASE_URL),
			);
			for (const row of group) {
				const { id, payingEntityId, paymentMethodId, ...values } = row;
				if (!paymentMethodId || payingEntityId !== payerEntityId)
					throw new Error("Check funding method");
				await tx.insert(claimLines).values({
					...values,
					allocationId: id,
					ownerId,
					claimId: claim.id,
					paymentMethodId,
					payerEntityId,
				});
				await tx
					.update(allocations)
					.set({
						claimId: claim.id,
						reimbursementStatus: "submitted",
						updatedAt: new Date(),
					})
					.where(eq(allocations.id, row.id));
				await audit(
					tx,
					{ type: "user", id: user.id },
					"order.claim_created",
					row.orderId,
					{
						claimId: claim.id,
					},
				);
			}
		}
		return created;
	});
	void afterClaims(user.id, created);
	return { claimIds: created };
}

export async function setClaimStatus(input: z.output<typeof claimStatusInput>) {
	return setClaimStatusForOwner((await requireUser()).id, input);
}

export async function setClaimStatusForOwner(
	ownerId: string,
	input: z.output<typeof claimStatusInput>,
) {
	const user = { id: ownerId };
	const allocationStatus =
		input.status === "paid"
			? "reimbursed"
			: input.status === "void"
				? "pending"
				: "submitted";
	await db.transaction(async (tx) => {
		const [claim] = await tx
			.select({
				id: claims.id,
				status: claims.status,
				amountChangedAt: claims.amountChangedAt,
			})
			.from(claims)
			.where(and(eq(claims.id, input.id), eq(claims.ownerId, user.id)))
			.for("update");
		if (!claim) throw new Error("NOT_FOUND");
		if (claim.amountChangedAt && input.status === "paid")
			throw new Error(
				"Review the changed claim and void it before resubmitting.",
			);
		if (claim.status === "void")
			throw new Error("Voided claims cannot be reopened");
		const linked = await tx
			.select({ id: allocations.id, orderId: allocations.orderId })
			.from(allocations)
			.innerJoin(orders, eq(orders.id, allocations.orderId))
			.where(
				and(eq(allocations.claimId, claim.id), eq(orders.ownerId, user.id)),
			)
			.for("update", { of: allocations });
		await tx
			.update(claims)
			.set({
				status: input.status,
				...(input.reference !== undefined
					? { reference: input.reference }
					: {}),
				paidAt: input.status === "paid" ? new Date() : null,
				...(input.status === "submitted" ? { submittedAt: new Date() } : {}),
			})
			.where(and(eq(claims.id, claim.id), eq(claims.ownerId, user.id)));
		if (claim.status !== "paid" && input.status === "paid") {
			const [paid] = await tx
				.select()
				.from(claims)
				.where(and(eq(claims.id, claim.id), eq(claims.ownerId, ownerId)));
			if (paid)
				await recordTransition(
					tx,
					ownerId,
					"claim.paid",
					`${claim.id}:${paid.paidAt?.toISOString()}`,
					buildClaimPayload(paid, process.env.APP_BASE_URL),
				);
		}
		if (linked.length > 0)
			await tx
				.update(allocations)
				.set({
					reimbursementStatus: allocationStatus,
					...(input.status === "void" ? { claimId: null } : {}),
					updatedAt: new Date(),
				})
				.where(
					and(
						eq(allocations.claimId, claim.id),
						inArray(
							allocations.id,
							linked.map((row) => row.id),
						),
						inArray(
							allocations.orderId,
							tx
								.select({ id: orders.id })
								.from(orders)
								.where(eq(orders.ownerId, user.id)),
						),
					),
				);
		await appendAuditEvent(tx, {
			actor: createAuditActor("user", user.id),
			action: "claim.status_changed",
			subject: createAuditSubject("claim", claim.id),
			outcome: "success",
			metadata: {
				previousStatus: claim.status,
				status: input.status,
				reimbursementStatus: allocationStatus,
				allocationCount: linked.length,
			},
		});
		for (const row of linked) {
			await audit(
				tx,
				{ type: "user", id: user.id },
				"order.claim_status_changed",
				row.orderId,
				{
					claimId: claim.id,
					allocationId: row.id,
					status: input.status,
					reimbursementStatus: allocationStatus,
				},
			);
		}
	});

	return { ok: true };
}

export async function getClaim(claimId: string) {
	return getClaimForOwner((await requireUser()).id, claimId);
}

export async function getClaimForOwner(ownerId: string, claimId: string) {
	const user = { id: ownerId };
	const [claim] = await db
		.select()
		.from(claims)
		.where(and(eq(claims.id, claimId), eq(claims.ownerId, user.id)));
	if (!claim) throw new Error("NOT_FOUND");
	const snapshot = await db
		.select()
		.from(claimLines)
		.where(
			and(eq(claimLines.claimId, claim.id), eq(claimLines.ownerId, ownerId)),
		)
		.orderBy(asc(claimLines.orderDate), asc(claimLines.allocationId));
	const lines = snapshot.length
		? snapshot.map(
				({
					allocationId,
					orderId,
					externalOrderId,
					merchantName,
					source,
					orderDate,
					amountMinor,
					currency,
				}) => ({
					allocationId,
					orderId,
					externalOrderId,
					merchantName,
					source,
					orderDate,
					amountMinor,
					currency,
				}),
			)
		: await db
				.select({
					allocationId: allocations.id,
					orderId: orders.id,
					externalOrderId: orders.externalOrderId,
					merchantName: orders.merchantName,
					source: orders.source,
					orderDate: orders.orderDate,
					amountMinor: allocations.amountMinor,
					currency: allocations.currency,
				})
				.from(allocations)
				.innerJoin(orders, eq(orders.id, allocations.orderId))
				.where(
					and(eq(allocations.claimId, claim.id), eq(orders.ownerId, ownerId)),
				)
				.orderBy(asc(orders.orderDate));
	return {
		claim: {
			...claim,
			createdAt: claim.createdAt.toISOString(),
			submittedAt: claim.submittedAt?.toISOString() ?? null,
			paidAt: claim.paidAt?.toISOString() ?? null,
		},
		lines,
		snapshotAvailable: snapshot.length > 0,
	};
}

/* ───────────────────────── settings ───────────────────────── */

export async function saveEntity(input: z.output<typeof entityInput>) {
	return saveEntityForOwner((await requireUser()).id, input);
}

export async function saveEntityForOwner(
	ownerId: string,
	input: z.output<typeof entityInput>,
) {
	const user = { id: ownerId };
	const values = {
		name: input.name,
		shortName: input.shortName ?? null,
		kind: input.kind,
		color: input.color,
		isDefault: input.isDefault ?? false,
		sort: input.sort ?? 0,
		archivedAt: input.archived ? new Date() : null,
		updatedAt: new Date(),
	};
	return db.transaction(async (tx) => {
		if (values.isDefault)
			await tx
				.update(entities)
				.set({ isDefault: false })
				.where(eq(entities.ownerId, user.id));
		if (input.id) {
			const [row] = await tx
				.update(entities)
				.set(values)
				.where(and(eq(entities.id, input.id), eq(entities.ownerId, user.id)))
				.returning({ id: entities.id });
			if (!row) throw new Error("NOT_FOUND");
			return row;
		}
		const [row] = await tx
			.insert(entities)
			.values({ ...values, ownerId: user.id })
			.returning({ id: entities.id });
		return row;
	});
}

export async function saveCategory(input: z.output<typeof categoryInput>) {
	return saveCategoryForOwner((await requireUser()).id, input);
}

export async function saveCategoryForOwner(
	ownerId: string,
	input: z.output<typeof categoryInput>,
) {
	const user = { id: ownerId };
	await assertOwnedEntity(user.id, input.entityId);
	await assertOwnedRefs(
		user.id,
		input as { categoryId?: string | null; paymentMethodId?: string | null },
	);
	const values = {
		name: input.name,
		code: input.code ?? null,
		entityId: input.entityId ?? null,
		archivedAt: input.archived ? new Date() : null,
	};
	if (input.id) {
		const [row] = await db
			.update(categories)
			.set(values)
			.where(and(eq(categories.id, input.id), eq(categories.ownerId, user.id)))
			.returning({ id: categories.id });
		if (!row) throw new Error("NOT_FOUND");
		return row;
	}
	const [row] = await db
		.insert(categories)
		.values({ ...values, ownerId: user.id })
		.returning({ id: categories.id });
	return row;
}

export async function savePaymentMethod(
	input: z.output<typeof paymentMethodInput> & { token?: string },
) {
	return savePaymentMethodForOwner(
		(await requireUser()).id,
		input,
		input.token ?? null,
	);
}
export async function savePaymentMethodForOwner(
	ownerId: string,
	input: z.output<typeof paymentMethodInput>,
	sessionToken?: string | null,
) {
	const user = { id: ownerId };
	await assertOwnedEntity(user.id, input.payingEntityId);
	const values = {
		label: input.label,
		...(input.brand !== undefined ? { brand: input.brand } : {}),
		...(input.last4 !== undefined ? { last4: input.last4 } : {}),
		payingEntityId: input.payingEntityId ?? null,
		archivedAt: input.archived ? new Date() : null,
	};
	const id = await db.transaction(
		async (tx) => {
			const plan = input.id
				? await payerPlan(tx, ownerId, input.id, values.payingEntityId, true)
				: null;
			if (sessionToken !== undefined && (plan?.token ?? null) !== sessionToken)
				throw new Error(
					"Purchases or payment method changed. Review the impact again.",
				);
			if (plan?.protectedLines)
				throw new Error(
					"Submitted or paid reimbursements lock this payer. Review the claim history.",
				);
			let methodId: string;
			if (input.id) {
				const [row] = await tx
					.update(paymentMethods)
					.set(values)
					.where(
						and(
							eq(paymentMethods.id, input.id),
							eq(paymentMethods.ownerId, user.id),
						),
					)
					.returning({ id: paymentMethods.id });
				if (!row) throw new Error("NOT_FOUND");
				methodId = row.id;
			} else {
				const [row] = await tx
					.insert(paymentMethods)
					.values({ ...values, ownerId: user.id })
					.returning({ id: paymentMethods.id });
				if (!row) throw new Error("Insert failed");
				methodId = row.id;
			}
			if (plan) {
				for (const orderId of plan.ids) await recomputeAllocations(tx, orderId);
				await appendAuditEvent(tx, {
					actor: createAuditActor("user", ownerId),
					action: "payment_method.payer_changed",
					subject: createAuditSubject("payment_method", methodId),
					outcome: "success",
					metadata: {
						previousPayerId: plan.previous,
						payerId: values.payingEntityId,
						orders: plan.ids.length,
						ignored: plan.ignored,
						pendingChanged: plan.pending.reduce((n, t) => n + t.changed, 0),
					},
				});
			}
			return methodId;
		},
		{ isolationLevel: "serializable" },
	);
	return { id };
}

/* ───────────────────────── rules ───────────────────────── */

export async function listRules() {
	return listRulesForOwner((await requireUser()).id);
}

export async function listRulesForOwner(ownerId: string) {
	const user = { id: ownerId };
	const rows = await db
		.select()
		.from(rules)
		.where(eq(rules.ownerId, user.id))
		.orderBy(asc(rules.priority), asc(rules.createdAt));
	return rows.map((rule) => ({
		...rule,
		createdAt: rule.createdAt.toISOString(),
		updatedAt: rule.updatedAt.toISOString(),
		lastMatchedAt: rule.lastMatchedAt?.toISOString() ?? null,
	}));
}

export async function saveRule(input: z.output<typeof ruleInput>) {
	return saveRuleForOwner((await requireUser()).id, input);
}

export async function saveRuleForOwner(
	ownerId: string,
	input: z.output<typeof ruleInput>,
) {
	const user = { id: ownerId };
	await assertOwnedEntity(user.id, input.actions.entityId);
	await assertOwnedRefs(user.id, { categoryId: input.actions.categoryId });
	const values = {
		name: input.name,
		enabled: input.enabled,
		priority: input.priority,
		match: input.match,
		conditions: input.conditions,
		actions: input.actions,
		updatedAt: new Date(),
	};
	if (input.id) {
		const [row] = await db
			.update(rules)
			.set(values)
			.where(and(eq(rules.id, input.id), eq(rules.ownerId, user.id)))
			.returning({ id: rules.id });
		if (!row) throw new Error("NOT_FOUND");
		return row;
	}
	const [row] = await db
		.insert(rules)
		.values({ ...values, ownerId: user.id })
		.returning({ id: rules.id });
	return row;
}

export async function deleteRule(ruleId: string) {
	return deleteRuleForOwner((await requireUser()).id, ruleId);
}

export async function deleteRuleForOwner(ownerId: string, ruleId: string) {
	const user = { id: ownerId };
	await db
		.delete(rules)
		.where(and(eq(rules.id, ruleId), eq(rules.ownerId, user.id)));
	return { ok: true };
}

/** Show draft matches and effective changes under the complete inbox rule set. */
export async function dryRunRule(input: z.output<typeof ruleInput>) {
	return previewInboxDraftForOwner((await requireUser()).id, input);
}

export async function previewInboxDraftForOwner(
	ownerId: string,
	input: z.output<typeof ruleInput>,
) {
	const { previewReviewForOwner } = await import("./review-plan.server");
	const preview = await previewReviewForOwner(
		ownerId,
		{ mode: "rules" },
		input,
	);
	const matches = preview.rows.filter((row) =>
		row.matchingIds.includes(input.id ?? "draft"),
	);
	return { scanned: preview.scanned, matches, matchCount: matches.length };
}

/** REST and MCP keep their historical sample, including already filed orders. */
export async function dryRunRuleForOwner(
	ownerId: string,
	input: z.output<typeof ruleInput>,
) {
	const recent = await db
		.select({
			id: orders.id,
			externalOrderId: orders.externalOrderId,
			merchantName: orders.merchantName,
			source: orders.source,
			orderDate: orders.orderDate,
			totalMinor: orders.totalMinor,
			currency: orders.currency,
			paymentLast4: paymentMethods.last4,
			placedByGroup: orders.placedByGroup,
			shipToAddress: orders.shipToAddress,
			checkoutEmailDomain: orders.checkoutEmailDomain,
			itemTitles: sql<
				string[]
			>`array(select i.title from ${orderItems} i where i.order_id="orders"."id")`,
			skus: sql<
				string[]
			>`array(select i.sku from ${orderItems} i where i.order_id="orders"."id" and i.sku is not null)`,
		})
		.from(orders)
		.leftJoin(
			paymentMethods,
			and(
				eq(paymentMethods.id, orders.paymentMethodId),
				eq(paymentMethods.ownerId, ownerId),
			),
		)
		.where(eq(orders.ownerId, ownerId))
		.orderBy(desc(orders.lastCapturedAt), asc(orders.id))
		.limit(300);
	const draft = { ...input, id: input.id ?? "draft" };
	const matches = recent
		.filter((row) => ruleMatches(draft, { ...row, merchant: row.merchantName }))
		.map(
			({
				id,
				externalOrderId,
				merchantName,
				source,
				orderDate,
				totalMinor,
				currency,
			}) => ({
				id,
				externalOrderId,
				merchantName,
				source,
				orderDate,
				totalMinor,
				currency,
			}),
		);
	return {
		scanned: recent.length,
		matches: matches.slice(0, 50),
		matchCount: matches.length,
	};
}

export async function runRulesOnInbox() {
	return runRulesOnInboxForOwner((await requireUser()).id);
}

export async function runRulesOnInboxForOwner(ownerId: string) {
	const user = { id: ownerId };
	return applyRulesToInbox(user.id);
}

/** Explain which rules would fire for one order (inspector hint). */
export async function explainRules(orderId: string) {
	return explainRulesForOwner((await requireUser()).id, orderId);
}

export async function explainRulesForOwner(ownerId: string, orderId: string) {
	const user = { id: ownerId };
	await ownedOrder(user.id, orderId);
	const subject = await loadRuleSubject(db, ownerId, orderId);
	const active = await db
		.select()
		.from(rules)
		.where(and(eq(rules.ownerId, user.id), eq(rules.enabled, true)));
	return subject
		? evaluateRules(active, subject)
		: { actions: {}, matchedRuleIds: [] };
}

/* ───────────────────────── captures ───────────────────────── */

export async function listCaptures(input: z.output<typeof captureListInput>) {
	return listCapturesForOwner((await requireUser()).id, input);
}

export async function listCapturesForOwner(
	ownerId: string,
	input: Omit<z.output<typeof captureListInput>, "channel"> & {
		channel?: string;
	},
) {
	const user = { id: ownerId };
	const where: SQL[] = [eq(captures.ownerId, user.id)];
	if (input.status) where.push(eq(captures.status, input.status));
	if (input.source) where.push(eq(captures.source, input.source));
	if (input.channel) where.push(eq(captures.channel, input.channel));
	const rows = await db
		.select({
			id: captures.id,
			source: captures.source,
			kind: captures.kind,
			trigger: captures.trigger,
			pageType: captures.pageType,
			pageUrl: captures.pageUrl,
			pageTitle: captures.pageTitle,
			capturedAt: captures.capturedAt,
			receivedAt: captures.receivedAt,
			status: captures.status,
			parserId: captures.parserId,
			parserVersion: captures.parserVersion,
			ordersFound: captures.ordersFound,
			error: captures.error,
			sizeBytes:
				sql<number>`coalesce(octet_length(${captures.bodyText}), 0) + coalesce(octet_length(${captures.bodyJson}::text), 0)`.mapWith(
					Number,
				),
			total: sql<number>`count(*) over()`.mapWith(Number),
		})
		.from(captures)
		.where(and(...where))
		.orderBy(desc(captures.receivedAt))
		.limit(input.limit)
		.offset(input.offset);
	return {
		total: rows[0]?.total ?? 0,
		captures: rows.map(({ total: _total, ...row }) => ({
			...row,
			capturedAt: row.capturedAt.toISOString(),
			receivedAt: row.receivedAt.toISOString(),
		})),
	};
}

const emailSummary = z.object({
	skippedAttachments: z.number().optional(),
	from: z.object({ address: z.string() }).nullish(),
	attachments: z
		.array(
			z.object({
				documentId: z.string().uuid(),
				fileName: z.string(),
				size: z.number(),
			}),
		)
		.default([]),
});

async function emailSummaryForOwner(ownerId: string, body: unknown) {
	const parsed = emailSummary.safeParse(body);
	if (!parsed.success) return null;
	const { from, attachments } = parsed.data;
	const stored = attachments.length
		? await db
				.select({
					id: documents.id,
					linked: sql<boolean>`exists(select 1 from ${orders} where "orders"."owner_id"=${ownerId} and ${linkedDocumentForOrder(ownerId, sql`"orders"."id"`)})`,
				})
				.from(documents)
				.where(
					and(
						eq(documents.ownerId, ownerId),
						inArray(
							documents.id,
							attachments.map((a) => a.documentId),
						),
					),
				)
		: [];
	const links = new Map(stored.map((doc) => [doc.id, doc.linked]));
	return {
		from: from?.address ?? null,
		skippedAttachments: parsed.data.skippedAttachments ?? 0,
		attachments: attachments.map((a) => ({
			...a,
			linked: links.get(a.documentId) ?? null,
		})),
	};
}

export async function getCapture(captureId: string) {
	const ownerId = (await requireUser()).id;
	const { detail, body } = await loadCaptureDetailForOwner(ownerId, captureId);
	// Email metadata can follow a large HTML part beyond the raw preview limit.
	const email =
		detail.channel === "email"
			? await emailSummaryForOwner(ownerId, body)
			: null;
	return { ...detail, email };
}

export async function getCaptureForOwner(ownerId: string, captureId: string) {
	return (await loadCaptureDetailForOwner(ownerId, captureId)).detail;
}

async function loadCaptureDetailForOwner(ownerId: string, captureId: string) {
	const user = { id: ownerId };
	let [row] = await db
		.select()
		.from(captures)
		.where(and(eq(captures.id, captureId), eq(captures.ownerId, user.id)));
	if (!row) throw new Error("NOT_FOUND");
	row = await loadCaptureBody(row);
	const linked = await db
		.select({
			id: orders.id,
			externalOrderId: orders.externalOrderId,
			source: orders.source,
		})
		.from(orderCaptures)
		.innerJoin(orders, eq(orders.id, orderCaptures.orderId))
		.where(
			and(eq(orderCaptures.captureId, captureId), eq(orders.ownerId, ownerId)),
		);
	const LIMIT = 400_000;
	const json =
		row.bodyJson == null ? null : JSON.stringify(row.bodyJson, null, 2);
	const detail = {
		...row,
		capturedAt: row.capturedAt.toISOString(),
		receivedAt: row.receivedAt.toISOString(),
		parsedAt: row.parsedAt?.toISOString() ?? null,
		bodyJson: undefined,
		bodyText: row.bodyText ? row.bodyText.slice(0, LIMIT) : null,
		bodyJsonText: json ? json.slice(0, LIMIT) : null,
		truncated:
			(row.bodyText?.length ?? 0) > LIMIT || (json?.length ?? 0) > LIMIT,
		orders: linked,
	};
	return { detail, body: row.bodyJson };
}

export async function reprocessCaptures(captureIds: string[]) {
	return reprocessCapturesForOwner((await requireUser()).id, captureIds);
}

export async function reprocessCapturesForOwner(
	ownerId: string,
	captureIds: string[],
) {
	const user = { id: ownerId };
	for (const id of captureIds.slice(0, 200)) await requeueCapture(user.id, id);
	return { queued: Math.min(captureIds.length, 200) };
}

export async function ignoreCapture(captureId: string) {
	return ignoreCaptureForOwner((await requireUser()).id, captureId);
}

export async function ignoreCaptureForOwner(
	ownerId: string,
	captureId: string,
) {
	const user = { id: ownerId };
	await db
		.update(captures)
		.set({ status: "ignored" })
		.where(and(eq(captures.id, captureId), eq(captures.ownerId, user.id)));
	return { ok: true };
}

/* ───────────────────────── documents ───────────────────────── */

export async function findOwnedDocument(ownerId: string, documentId: string) {
	const [row] = await db
		.select()
		.from(documents)
		.where(and(eq(documents.id, documentId), eq(documents.ownerId, ownerId)));
	return row ?? null;
}

export async function deleteDocument(documentId: string) {
	return deleteDocumentForOwner((await requireUser()).id, documentId);
}

export async function deleteDocumentForOwner(
	ownerId: string,
	documentId: string,
) {
	return deleteEvidenceForOwner(ownerId, documentId);
}
export async function attachDocumentToOrder(
	documentId: string,
	orderId: string | null,
) {
	return attachDocumentToOrderForOwner(
		(await requireUser()).id,
		documentId,
		orderId,
	);
}

export async function attachDocumentToOrderForOwner(
	ownerId: string,
	documentId: string,
	orderId: string | null,
) {
	if (orderId)
		return db.transaction((tx) =>
			linkInTransaction(tx, ownerId, documentId, orderId),
		);
	const doc = await findOwnedDocument(ownerId, documentId);
	if (!doc) throw new Error("NOT_FOUND");
	return doc.orderId
		? unlinkForOwner(ownerId, documentId, doc.orderId)
		: { ok: true };
}
