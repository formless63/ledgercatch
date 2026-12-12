import type { z } from "zod";
import { readReportForOwner, weeklyForOwner } from "./close.server";
import type { insightsInput } from "./inputs";
import { requireUser } from "./ledger.server";

type Filter = z.output<typeof insightsInput>;
function group<T>(map: Map<string, T>, keys: unknown[], empty: T) {
	const key = JSON.stringify(keys);
	const row = map.get(key) ?? empty;
	map.set(key, row);
	return row;
}
function summary(currency: string | null) {
	return {
		currency,
		amountMinor: 0,
		taxMinor: 0,
		orders: 0,
		unassigned: 0,
		unknown: 0,
		unknownTax: 0,
		missingInvoices: 0,
		allocatedMinor: 0,
		refundedMinor: 0,
		netMinor: 0,
		verifiedMinor: 0,
		pendingMinor: 0,
		recordedMinor: 0,
		confirmedMinor: 0,
		exportedMinor: 0,
		unknownExports: 0,
		unrecorded: 0,
		business: 0,
		withEvidence: 0,
	};
}
async function report(ownerId: string, input: Filter) {
	const to = input.to ?? new Date().toISOString().slice(0, 10);
	const from =
		input.from ??
		new Date(new Date(to).getTime() - 365 * 86400000)
			.toISOString()
			.slice(0, 10);
	const range = { from, to, entityId: input.entityId };
	const { cohort, rows } = await readReportForOwner(ownerId, range);
	const totals = new Map<string, ReturnType<typeof summary>>();
	const sources = new Map<
		string,
		{
			source: string;
			currency: string | null;
			amountMinor: number;
			orders: number;
		}
	>();
	const entities = new Map<
		string,
		{ entityId: string; currency: string; amountMinor: number; orders: number }
	>();
	const monthly = new Map<
		string,
		{ month: string; entityId: string; currency: string; amountMinor: number }
	>();
	const categories = new Map<
		string,
		{
			categoryId: string | null;
			name: string | null;
			currency: string;
			amountMinor: number;
		}
	>();
	const reimbursement = new Map<
		string,
		{ status: string; currency: string; amountMinor: number; count: number }
	>();
	for (const row of rows) {
		if (row.exception) continue;
		const c = row.currency;
		const t = group(totals, [c], summary(c));
		t.allocatedMinor += row.allocated;
		t.refundedMinor += row.refunded;
		t.netMinor += row.net ?? 0;
		t.verifiedMinor += row.verified;
		t.pendingMinor += row.pending;
		t.recordedMinor += row.recorded;
		t.confirmedMinor += row.confirmed;
		t.exportedMinor += row.exported;
		t.unknownExports += row.unknownExports;
		if (!row.ordersInScope) continue;
		t.orders++;
		t.amountMinor += row.gross ?? 0;
		t.taxMinor += row.tax ?? 0;
		if (row.tax === null) t.unknownTax++;
		if (row.unknown) t.unknown++;
		if (!row.assigned) t.unassigned++;
		if (row.missing) t.missingInvoices++;
		if (row.business) {
			t.business++;
			if (row.proof) t.withEvidence++;
		}
		if (!input.entityId && !row.payments && (row.gross ?? 0) > 0)
			t.unrecorded++;
		const s = group(sources, [c, row.source], {
			source: row.source,
			currency: c,
			amountMinor: 0,
			orders: 0,
		});
		s.amountMinor += row.gross ?? 0;
		s.orders++;
	}
	const missingInvoices = [];
	for (const o of cohort) {
		if (!o.included) continue;
		const month = o.orderDate?.slice(0, 7) ?? "";
		if (o.missing && o.parts.length) {
			const { id, orderDate, source, merchantName, externalOrderId } = o;
			const scoped = input.entityId ? o.parts[0] : null;
			missingInvoices.push({
				id,
				orderDate,
				source,
				merchantName,
				externalOrderId,
				entityId: scoped?.entityId ?? o.entityId,
				currency: scoped?.currency ?? o.currency,
				totalMinor: scoped?.amountMinor ?? o.totalMinor,
			});
		}
		for (const a of o.parts) {
			const { entityId, currency, amountMinor, status } = a;
			const t = group(entities, [entityId, currency], {
				entityId,
				currency,
				amountMinor: 0,
				orders: 0,
			});
			t.amountMinor += amountMinor;
			t.orders++;
			group(monthly, [month, entityId, currency], {
				month,
				entityId,
				currency,
				amountMinor: 0,
			}).amountMinor += amountMinor;
			for (const { categoryId, name, amountMinor } of a.categories)
				group(categories, [categoryId, currency], {
					categoryId,
					name,
					currency,
					amountMinor: 0,
				}).amountMinor += amountMinor;
			if (a.claimMinor !== null) {
				const r = group(reimbursement, [status, currency], {
					status,
					currency,
					amountMinor: 0,
					count: 0,
				});
				r.amountMinor += a.claimMinor;
				r.count++;
			}
		}
	}
	const data = {
		range: { from, to },
		scope: input.entityId ? "allocation" : "order",
		byMonthEntity: [...monthly.values()].sort((a, b) =>
			a.month.localeCompare(b.month),
		),
		byEntity: [...entities.values()],
		byCategory: [...categories.values()],
		bySource: [...sources.values()],
		reimbursement: [...reimbursement.values()],
		totals: [...totals.values()].map((t) => ({
			...t,
			recordedMinor: input.entityId ? null : t.recordedMinor,
			confirmedMinor: input.entityId ? null : t.confirmedMinor,
			unrecorded: input.entityId ? null : t.unrecorded,
			taxMinor: input.entityId ? null : t.taxMinor,
		})),
		missingInvoices,
		changedClaims: new Set(
			rows.flatMap((r) => r.claims.filter((c) => c.changed).map((c) => c.id)),
		).size,
		changedExports: new Set(
			rows.flatMap((r) => r.postings.filter((c) => c.changed).map((c) => c.id)),
		).size,
		exceptions: new Set(rows.filter((r) => r.exception).map((r) => r.id)).size,
	};
	return { data, rows };
}

export async function getInsightsForOwner(ownerId: string, input: Filter) {
	return (await report(ownerId, input)).data;
}
export async function getInsights(input: Filter) {
	const ownerId = (await requireUser()).id;
	const { data, rows } = await report(ownerId, input);
	return { ...data, rows, weekly: await weeklyForOwner(ownerId, data.range) };
}
export async function orderFunding(id: string) {
	const { rows } = await readReportForOwner(
		(await requireUser()).id,
		{ from: "", to: "" },
		id,
	);
	return rows;
}
