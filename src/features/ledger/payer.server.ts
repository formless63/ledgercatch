import { createHash } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "#/db";
import { claimableAllocationsForOwner } from "../lifecycle/refunds.server";
import { brandFromHint, type Tx } from "./orders.server";
import { allocations, orders, paymentMethods } from "./schema";

export async function paymentHintsForOwner(ownerId: string) {
	const hints = await db
		.select({
			source: orders.source,
			hint: orders.paymentHint,
			ids: sql<string[]>`array_agg(${orders.id} order by ${orders.id})`,
		})
		.from(orders)
		.where(
			and(
				eq(orders.ownerId, ownerId),
				eq(orders.reviewState, "inbox"),
				isNull(orders.paymentMethodId),
				sql`${orders.status} <> 'cancelled' and trim(${orders.paymentHint}) <> '' and not ('paymentMethodId'=any(${orders.manualFields}))`,
			),
		)
		.groupBy(orders.source, orders.paymentHint)
		.orderBy(sql`count(*) desc`, orders.source, orders.paymentHint);
	const methods = await db
		.select()
		.from(paymentMethods)
		.where(
			and(
				eq(paymentMethods.ownerId, ownerId),
				isNull(paymentMethods.archivedAt),
			),
		);
	return hints.map(({ hint, source, ids }) => {
		const text = hint ?? "";
		const brand = brandFromHint(text);
		const endings = [...text.matchAll(/(?:^|\D)(\d{4})(?=\D|$)/g)].map(
			(m) => m[1],
		);
		const candidates = methods.filter(
			(m) =>
				(brand !== "card" || endings.length === 1) &&
				(brand === "card" || m.brand === brand) &&
				(!endings.length || (endings.length === 1 && m.last4 === endings[0])),
		);
		return {
			source,
			hint: text,
			ids,
			brand: brand === "card" ? null : brand,
			suggestion: candidates.length === 1 ? candidates[0]?.id : null,
		};
	});
}

type Pending = {
	currency: string;
	before: number;
	after: number;
	countBefore: number;
	countAfter: number;
	changed: number;
};
export async function pendingImpact(
	tx: Tx,
	ownerId: string,
	ids: string[],
	payer: string | null,
) {
	const rows = await tx
		.select({
			a: allocations,
			override: orders.reimbursableOverride,
			prior: paymentMethods.payingEntityId,
		})
		.from(orders)
		.innerJoin(allocations, eq(allocations.orderId, orders.id))
		.leftJoin(
			paymentMethods,
			and(
				eq(paymentMethods.ownerId, ownerId),
				eq(paymentMethods.id, orders.paymentMethodId),
			),
		)
		.where(
			and(
				eq(orders.ownerId, ownerId),
				sql`${orders.id}=any(${sql.param(ids)}::uuid[]) and ${orders.reviewState} <> 'ignored'`,
			),
		)
		.orderBy(allocations.id);
	const totals = new Map<string, Pending>();
	let protectedLines = 0;
	const fingerprint = createHash("sha256");
	for (let i = 0; i < rows.length; i += 1000) {
		const batch = rows.slice(i, i + 1000);
		const decisions = await claimableAllocationsForOwner(
			ownerId,
			batch.map((r) => r.a.id),
			tx,
		);
		for (const row of batch) {
			const { a, override, prior } = row;
			const decision = decisions.get(a.id);
			fingerprint.update(JSON.stringify([row, decision]));
			if (
				a.claimId ||
				a.reimbursementStatus === "submitted" ||
				a.reimbursementStatus === "reimbursed"
			) {
				protectedLines++;
				continue;
			}
			if (!decision?.claimable) continue;
			const before = a.reimbursementStatus === "pending";
			const after =
				(override ?? (payer !== null && payer !== a.entityId)) &&
				a.reimbursementStatus !== "rejected";
			if (!before && !after) continue;
			const t = totals.get(a.currency) ?? {
				currency: a.currency,
				before: 0,
				after: 0,
				countBefore: 0,
				countAfter: 0,
				changed: 0,
			};
			if (before) {
				t.before += decision.claimMinor;
				t.countBefore++;
			}
			if (after) {
				t.after += decision.claimMinor;
				t.countAfter++;
			}
			if (before !== after || payer !== prior) t.changed++;
			totals.set(a.currency, t);
		}
	}
	return {
		protectedLines,
		pending: [...totals.values()],
		digest: fingerprint.digest("hex"),
	};
}

export async function payerPlan(
	tx: Tx,
	ownerId: string,
	id: string,
	payer: string | null,
	lock = false,
) {
	const methods = tx
		.select()
		.from(paymentMethods)
		.where(and(eq(paymentMethods.id, id), eq(paymentMethods.ownerId, ownerId)));
	const [method] = await (lock ? methods.for("update") : methods);
	if (!method) throw new Error("NOT_FOUND");
	if (method.payingEntityId === payer) return null;
	const query = tx
		.select({
			id: orders.id,
			version: sql<string>`"orders".xmin::text`,
			review: orders.reviewState,
		})
		.from(orders)
		.where(and(eq(orders.ownerId, ownerId), eq(orders.paymentMethodId, id)))
		.orderBy(orders.id);
	const rows = await (lock ? query.for("update") : query);
	const ids = rows.filter((r) => r.review !== "ignored").map((r) => r.id);
	const { protectedLines, pending, digest } = await pendingImpact(
		tx,
		ownerId,
		ids,
		payer,
	);
	const token = createHash("sha256")
		.update(JSON.stringify([method, payer, rows, digest]))
		.digest("hex");
	return {
		ids,
		protectedLines,
		pending,
		ignored: rows.length - ids.length,
		token,
		previous: method.payingEntityId,
	};
}
export function previewPayerForOwner(
	ownerId: string,
	id: string,
	payer: string | null,
) {
	return db.transaction(
		async (tx) => {
			const plan = await payerPlan(tx, ownerId, id, payer);
			if (!plan)
				throw new Error("Payment method changed. Refresh and review again.");
			const { ids, ...result } = plan;
			return { ...result, count: ids.length };
		},
		{ isolationLevel: "repeatable read", accessMode: "read only" },
	);
}
