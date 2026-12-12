import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "#/db";
import { enrichmentTasks } from "../ingress/schema";
import { claimDecision, type NetAllocation } from "../lifecycle/refunds";
import { netAllocationsForOrders } from "../lifecycle/refunds.server";
import { refunds } from "../lifecycle/schema";
import {
	statementTransactions as charges,
	transactionMatches as matches,
} from "../money/schema";
import {
	eligibleDocumentForOrder,
	evidenceCountForOrder,
	missingEvidenceForOrder,
} from "./attachment-scope";
import type { Tx } from "./orders.server";
import { orderPayments } from "./payments-schema";
import {
	allocations,
	categories,
	claimLines,
	claims,
	connections,
	documents,
	entities,
	exportAttempts,
	exportReceipts,
	exports,
	orders,
	paymentMethods,
} from "./schema";

export type Range = { from: string; to: string; entityId?: string };
function index<T extends { orderId: string | null }>(rows: T[]) {
	const result = new Map<string, T[]>();
	for (const row of rows)
		if (row.orderId) {
			const group = result.get(row.orderId) ?? [];
			group.push(row);
			result.set(row.orderId, group);
		}
	return (id: string) => result.get(id) ?? [];
}

// Purchase cohort by order date. Statement dates are only used for unmatched charges.
async function readCohort(tx: Tx, ownerId: string, range: Range, id?: string) {
	const where = and(
		eq(orders.ownerId, ownerId),
		id
			? eq(orders.id, id)
			: and(gte(orders.orderDate, range.from), lte(orders.orderDate, range.to)),
	);
	const purchases = await tx
		.select({
			id: orders.id,
			orderDate: orders.orderDate,
			source: orders.source,
			merchantName: orders.merchantName,
			externalOrderId: orders.externalOrderId,
			entityId: orders.entityId,
			currency: orders.currency,
			totalMinor: orders.totalMinor,
			taxMinor: orders.taxMinor,
			status: orders.status,
			reviewState: orders.reviewState,
			methodId: orders.paymentMethodId,
			payer: paymentMethods.payingEntityId,
			proof: evidenceCountForOrder(ownerId),
			missing: missingEvidenceForOrder(ownerId).mapWith(Boolean),
		})
		.from(orders)
		.leftJoin(
			paymentMethods,
			and(
				eq(paymentMethods.ownerId, ownerId),
				eq(paymentMethods.id, orders.paymentMethodId),
			),
		)
		.where(where)
		.orderBy(sql`${orders.orderDate} desc`, orders.id);
	const shares = index(
		await tx
			.select({ orderId: orders.id, a: allocations, business: entities.kind })
			.from(orders)
			.innerJoin(allocations, eq(allocations.orderId, orders.id))
			.innerJoin(
				entities,
				and(
					eq(entities.id, allocations.entityId),
					eq(entities.ownerId, ownerId),
				),
			)
			.where(where),
	);
	const lines = index(
		await tx
			.select({ orderId: orders.id, line: claimLines, status: claims.status })
			.from(orders)
			.innerJoin(
				claimLines,
				and(eq(claimLines.orderId, orders.id), eq(claimLines.ownerId, ownerId)),
			)
			.innerJoin(
				claims,
				and(eq(claims.id, claimLines.claimId), eq(claims.ownerId, ownerId)),
			)
			.where(where),
	);
	const paid = index(
		await tx
			.select({
				orderId: orders.id,
				currency: orderPayments.currency,
				amount: orderPayments.amountMinor,
			})
			.from(orders)
			.innerJoin(
				orderPayments,
				and(
					eq(orderPayments.orderId, orders.id),
					eq(orderPayments.ownerId, ownerId),
					isNull(orderPayments.voidedAt),
				),
			)
			.where(where),
	);
	const matched = index(
		await tx
			.select({
				orderId: orders.id,
				currency: charges.currency,
				amount: charges.amountMinor,
				id: charges.id,
			})
			.from(orders)
			.innerJoin(
				matches,
				and(
					eq(matches.orderId, orders.id),
					eq(matches.ownerId, ownerId),
					eq(matches.status, "confirmed"),
				),
			)
			.innerJoin(
				charges,
				and(
					eq(charges.id, matches.transactionId),
					eq(charges.ownerId, ownerId),
					eq(charges.kind, "charge"),
				),
			)
			.where(where),
	);
	const credits = index(
		await tx
			.select({
				orderId: orders.id,
				currency: refunds.currency,
				amount: refunds.amountMinor,
			})
			.from(orders)
			.innerJoin(
				refunds,
				and(
					eq(refunds.orderId, orders.id),
					eq(refunds.ownerId, ownerId),
					eq(refunds.status, "refunded"),
				),
			)
			.where(where),
	);
	const postings = index(
		await tx
			.select({
				orderId: orders.id,
				id: exports.id,
				attempt: exportAttempts.id,
				entityId: exports.entityId,
				allocationId: exports.allocationId,

				currency: exports.currency,
				status: exports.status,
				reviewed: exports.reviewedAt,
				changedFiles: sql<boolean>`"export_attempts"."snapshot"->'documents' is distinct from (select coalesce(jsonb_agg(jsonb_build_object('id',"documents"."id",'fileName',"documents"."file_name",'sizeBytes',"documents"."size_bytes",'contentType',"documents"."content_type",'sha256',"documents"."sha256",'kind',"documents"."kind") order by "documents"."id"),'[]'::jsonb) from ${documents} where ${eligibleDocumentForOrder(ownerId, sql`"orders"."id"`)})`,
				sent: exports.sentAt,
				remote: exports.remoteId,
				net: exportAttempts.amountMinor,
				original: exportAttempts.currency,
				entity: exportAttempts.entityId,
				ref: exportAttempts.reference,
				parts: sql<Array<{
					amountMinor: number;
				}> | null>`"export_attempts"."snapshot"->'categories'`,
			})
			.from(orders)
			.innerJoin(exports, eq(exports.orderId, orders.id))
			.innerJoin(
				connections,
				and(
					eq(connections.id, exports.connectionId),
					eq(connections.ownerId, ownerId),
				),
			)
			.leftJoin(
				exportAttempts,
				and(
					eq(exportAttempts.id, exports.attemptId),
					eq(exportAttempts.ownerId, ownerId),
				),
			)
			.where(where),
	);
	const receipts = new Set(
		(
			await tx
				.select({
					attempt: exportReceipts.attemptId,
					ref: exportReceipts.reference,
				})
				.from(exportReceipts)
				.innerJoin(
					exportAttempts,
					and(
						eq(exportAttempts.ownerId, ownerId),
						eq(exportAttempts.id, exportReceipts.attemptId),
					),
				)
				.innerJoin(orders, eq(orders.id, exportAttempts.orderId))
				.where(and(where, eq(exportReceipts.ownerId, ownerId)))
		).map((r) => `${r.attempt}|${r.ref}`),
	);
	const names = new Map(
		(
			await tx
				.select({ id: categories.id, name: categories.name })
				.from(categories)
				.where(eq(categories.ownerId, ownerId))
		).map((c) => [c.id, c.name]),
	);
	const net = new Map<string, NetAllocation[]>();
	for (let i = 0; i < purchases.length; i += 1000)
		for (const [key, value] of await netAllocationsForOrders(
			purchases.slice(i, i + 1000).map((p) => p.id),
			tx,
		))
			net.set(key, value);
	const scope = range.entityId;
	return purchases.flatMap((o) => {
		const included = o.reviewState !== "ignored" && o.status !== "cancelled";
		const scoped = shares(o.id).filter(
			({ a }) => !scope || a.entityId === scope,
		);
		const history = lines(o.id).filter(
			({ line }) => !scope || line.entityId === scope,
		);
		const requests = postings(o.id).filter(
			(r) => !scope || (r.entity ?? r.entityId) === scope,
		);
		if (scope && !scoped.length && !history.length && !requests.length)
			return [];
		const parts = scoped.map(({ a, business }) => {
			const live = net.get(o.id)?.find((n) => n.id === a.id);
			const decision = live && claimDecision(live, o.status);
			const frozen = history.find(
				({ line: l }) => l.claimId === a.claimId && l.allocationId === a.id,
			)?.line;
			const claimMinor = !a.reimbursable
				? null
				: a.claimId
					? (frozen?.amountMinor ?? a.amountMinor)
					: decision?.claimable
						? decision.claimMinor
						: null;
			return {
				id: a.id,
				entityId: a.entityId,
				business: business === "business",
				amountMinor: a.amountMinor,
				currency: a.currency,
				refundedMinor: live?.refundedMinor ?? 0,
				netMinor: live?.netMinor ?? a.amountMinor,
				claimMinor,
				claimId: a.claimId,
				status: a.reimbursementStatus,
				categories: (
					a.categoryBreakdown ?? [
						{ categoryId: a.categoryId, amountMinor: a.amountMinor },
					]
				).map((c) => ({
					...c,
					name: c.categoryId ? (names.get(c.categoryId) ?? null) : null,
				})),
			};
		});
		const snapshots = history.map(({ line: l, status }) => {
			const a = parts.find((p) => p.id === l.allocationId);
			return {
				id: l.claimId,
				status,
				amountMinor: l.amountMinor,
				currency: l.currency,
				changed:
					!a ||
					a.netMinor !== l.amountMinor ||
					a.amountMinor !== l.grossMinor ||
					a.currency !== l.currency ||
					o.methodId !== l.paymentMethodId ||
					o.payer !== l.payerEntityId ||
					a.entityId !== l.entityId ||
					o.orderDate !== l.orderDate ||
					o.source !== l.source ||
					o.externalOrderId !== l.externalOrderId ||
					o.merchantName !== l.merchantName ||
					!!(
						l.categoryBreakdown &&
						JSON.stringify(
							l.categoryBreakdown.map((p) => [p.categoryId, p.amountMinor]),
						) !==
							JSON.stringify(
								a.categories.map((p) => [p.categoryId, p.amountMinor]),
							)
					),
			};
		});
		const exported = requests.map((r) => {
			const current = parts.find((p) => p.id === r.allocationId);
			// Only receipts prove a provider acknowledged a specific category.
			// Failed pushes and unverified duplicates can also supply a remote ID.
			const unverified = !!(
				r.sent ||
				r.remote ||
				r.status === "sent" ||
				r.status === "stale" ||
				r.status === "failed"
			);
			const settled =
				r.parts?.filter((_, i) =>
					receipts.has(
						r.attempt +
							"|" +
							r.ref +
							(r.parts?.length === 1 ? "" : `-${i + 1}`),
					),
				) ?? [];
			const amountMinor = settled.reduce((s, p) => s + p.amountMinor, 0);
			const currency = r.original ?? r.currency;
			return {
				id: r.id,
				currency,
				amountMinor,
				reviewed: !!r.reviewed,
				posted: !r.reviewed && settled.length > 0,
				incomplete:
					!r.reviewed &&
					(!r.parts?.length || settled.length !== r.parts.length) &&
					(settled.length > 0 || unverified),
				changed:
					!r.reviewed &&
					(r.status === "stale" ||
						!!(
							r.attempt &&
							(r.changedFiles ||
								!current ||
								current.netMinor !== r.net ||
								current.currency !== currency)
						)),
			};
		});
		return [
			{
				...o,
				included,
				parts,
				snapshots,
				exported,
				paid: scope ? [] : paid(o.id),
				matched: scope ? [] : matched(o.id),
				credits: scope ? [] : credits(o.id),
			},
		];
	});
}

type Purchase = Awaited<ReturnType<typeof readCohort>>[number];
function reconcile(o: Purchase, scoped: boolean) {
	const currencies = new Set(
		[
			...o.parts,
			...o.paid,
			...o.matched,
			...o.credits,
			...o.exported,
			...o.snapshots,
		].map((r) => r.currency),
	);
	if (!scoped) currencies.add(o.currency);
	return [...currencies].flatMap((currency) => {
		const parts = o.parts.filter((p) => p.currency === currency);
		const ordersInScope = scoped ? parts.length > 0 : o.currency === currency;
		const gross = ordersInScope
			? scoped
				? parts.reduce((s, p) => s + p.amountMinor, 0)
				: o.totalMinor
			: null;
		const allocated = parts.reduce((s, p) => s + p.amountMinor, 0);
		const refunded = scoped
			? parts.reduce((s, p) => s + p.refundedMinor, 0)
			: o.credits
					.filter((c) => c.currency === currency)
					.reduce((s, c) => s + c.amount, 0);
		const paid = o.paid.filter((p) => p.currency === currency);
		const matched = o.matched.filter((p) => p.currency === currency);
		const pending = parts.reduce(
			(s, p) => s + (p.status === "pending" ? (p.claimMinor ?? 0) : 0),
			0,
		);
		const postings = o.exported.filter((e) => e.currency === currency);
		const history = o.snapshots.filter((s) => s.currency === currency);
		if (
			!o.included &&
			!history.length &&
			!postings.length &&
			!paid.length &&
			!matched.length &&
			!refunded &&
			!parts.some((p) => p.claimId || p.status === "reimbursed")
		)
			return [];
		return [
			{
				id: o.id,
				externalOrderId: o.externalOrderId,
				orderDate: o.orderDate,
				source: o.source,
				exception: o.included
					? null
					: o.reviewState === "ignored"
						? "ignored"
						: "cancelled",
				currency,
				ordersInScope,
				gross,
				allocated,
				refunded,
				net: gross === null ? null : gross - refunded,
				verified: o.payer ? allocated : 0,
				mapped: !!o.payer,
				pending,
				recorded: paid.reduce((s, r) => s + r.amount, 0),
				payments: paid.length,
				confirmed: matched.reduce((s, r) => s + r.amount, 0),
				charges: matched.length,
				exported: postings.reduce(
					(s, r) => s + (r.posted ? (r.amountMinor ?? 0) : 0),
					0,
				),
				unknownExports: postings.filter((p) => p.incomplete).length,
				claims: history,
				postings,
				business: parts.some((p) => p.business),
				proof: o.proof,
				missing: !!parts.length && o.missing,
				assigned: parts.length > 0,
				unknown: ordersInScope && (o.totalMinor === null || !o.currency),
				tax: scoped ? null : o.taxMinor,
			},
		];
	});
}

export async function readReportForOwner(
	ownerId: string,
	range: Range,
	id?: string,
) {
	return db.transaction(
		async (tx) => {
			const cohort = await readCohort(tx, ownerId, range, id);
			return {
				cohort,
				rows: cohort.flatMap((o) => reconcile(o, !!range.entityId)),
			};
		},
		{ isolationLevel: "repeatable read", accessMode: "read only" },
	);
}

export async function weeklyForOwner(ownerId: string, range: Range) {
	const open = await db
		.select({
			id: orders.id,
			date: orders.orderDate,
			seen: orders.firstSeenAt,
			inbox: orders.reviewState,
			entityId: orders.entityId,
			unknown: sql<boolean>`(${orders.totalMinor} is null or ${orders.currency} is null)`,
		})
		.from(orders)
		.where(
			and(
				eq(orders.ownerId, ownerId),
				sql`${orders.reviewState} <> 'ignored' and ${orders.status} <> 'cancelled'`,
			),
		);
	const now = Date.now();
	const week = 86400000 * 7;
	const tasks = await db
		.select({
			id: enrichmentTasks.orderId,
			requestId: enrichmentTasks.id,
			fields: enrichmentTasks.fieldsFilled,
			status: enrichmentTasks.status,
		})
		.from(enrichmentTasks)
		.where(
			and(
				eq(enrichmentTasks.ownerId, ownerId),
				gte(enrichmentTasks.finishedAt, new Date(now - week)),
			),
		);
	const unmatched = await db
		.select({
			id: charges.id,
			currency: charges.currency,
			amountMinor: charges.amountMinor,
			postedDate: charges.postedDate,
		})
		.from(charges)
		.where(
			and(
				eq(charges.ownerId, ownerId),
				eq(charges.kind, "charge"),
				inArray(charges.status, ["unmatched", "suggested"]),
				gte(charges.postedDate, range.from),
				lte(charges.postedDate, range.to),
			),
		);
	const inbox = open
		.filter((r) => r.inbox === "inbox")
		.map((r) => ({
			id: r.id,
			days: Math.max(0, Math.floor((now - r.seen.getTime()) / 86400000)),
		}));
	const unassigned = open
		.filter((r) => !r.entityId)
		.map((r) => ({
			id: r.id,
			date: r.date ?? r.seen.toISOString().slice(0, 10),
		}))
		.sort((a, b) => a.date.localeCompare(b.date));
	return {
		inbox,
		unassigned,
		unresolved: open.filter((r) => r.unknown).map((r) => r.id),
		undated: open.filter((r) => !r.date).map((r) => r.id),
		tasks,
		unmatched,
	};
}
