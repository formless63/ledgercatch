import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { ledgerKeys } from "#/features/ledger/hooks";
import {
	type getInsights,
	orderFunding,
} from "#/features/ledger/ledger.functions";
import { minorToDecimal } from "#/features/money/fx";
import { formatMoney } from "../app/format";
import { Button, Panel } from "../app/primitives";
import { downloadText, toCsv } from "../orders/shared";

type Report = Awaited<ReturnType<typeof getInsights>>;
type Row = Report["rows"][number];
function amounts(row: Row, scoped: boolean) {
	return [
		row.gross,
		row.allocated,
		row.refunded,
		row.net,
		row.pending,
		row.exported,
		...(scoped ? [] : [row.recorded, row.confirmed]),
	];
}
function labels(scoped: boolean) {
	return [
		scoped ? "Entity gross" : "Captured",
		"Allocated",
		"Refunded",
		"Net",
		"Pending",
		"Exported",
		...(scoped ? [] : ["Recorded", "Confirmed"]),
	];
}
const money = (value: number | null, currency: string | null) =>
	value === null
		? "Unknown"
		: currency
			? formatMoney(value, currency)
			: `${value} minor (unknown currency)`;
function snapshot(r: Row) {
	return [
		...r.claims.map(
			(c) =>
				"Claim " +
				c.status +
				" " +
				c.id +
				" " +
				money(c.amountMinor, c.currency) +
				(c.changed ? " · changed" : ""),
		),
		...r.postings.map(
			(c) =>
				"Export " +
				c.id +
				" " +
				(c.reviewed
					? "reversal or no posting confirmed"
					: c.posted
						? money(c.amountMinor, c.currency)
						: "unconfirmed") +
				(c.incomplete ? " · pending verification" : "") +
				(c.changed ? " · changed" : ""),
		),
	].join(" / ");
}

export function FundingSummary({ id }: { id: string }) {
	const query = useQuery({
		queryKey: [...ledgerKeys.order(id), "funding"],
		queryFn: () => orderFunding({ data: { id } }),
	});
	if (query.isError) return <p>Payment history unavailable</p>;
	if (!query.data?.length) return null;
	return (
		<div className="space-y-1 rounded border border-border p-2 text-xs">
			{query.data.map((row) => (
				<div key={row.currency ?? "?"}>
					{row.exception && (
						<strong>Excluded from totals · {row.exception}</strong>
					)}
					<div>
						Gross {money(row.gross, row.currency)} · allocated{" "}
						{money(row.allocated, row.currency)} · refunded{" "}
						{money(row.refunded, row.currency)} · net{" "}
						{money(row.net, row.currency)}
					</div>
					<div>
						{row.payments} recorded payments ·{" "}
						{money(row.recorded, row.currency)}
					</div>
					<div>
						{row.charges} confirmed statement charges ·{" "}
						{money(row.confirmed, row.currency)}
					</div>
					<div>
						Pending reimbursement {money(row.pending, row.currency)} · exported{" "}
						{money(row.exported, row.currency)}
					</div>
					{snapshot(row) && (
						<details className="break-all">
							<summary>Snapshot history</summary>
							{snapshot(row)}
						</details>
					)}
				</div>
			))}
		</div>
	);
}
function OrderLinks({
	items,
}: {
	items: { id: string; text?: string; key?: string }[];
}) {
	return (
		<details>
			<summary>{items.length} orders</summary>
			<div className="max-h-44 overflow-auto">
				{items.map((i) => (
					<Link
						className="block text-primary hover:underline"
						key={i.key ?? i.id}
						to="/app/orders/$orderId"
						params={{ orderId: i.id }}
					>
						{i.text} {i.id}
					</Link>
				))}
			</div>
		</details>
	);
}

function Drilldown({
	rows,
	scoped,
	title,
}: {
	rows: Row[];
	scoped: boolean;
	title: string;
}) {
	const [expanded, setExpanded] = useState(false);
	return (
		<details onToggle={(e) => setExpanded(e.currentTarget.open)}>
			<summary className="cursor-pointer py-1 font-medium">
				{title} · {rows.length} lines
			</summary>
			{expanded && (
				<div className="max-h-96 overflow-auto">
					<table className="w-full whitespace-nowrap text-right tabular-nums">
						<thead>
							<tr>
								{[
									"Purchase",
									...labels(scoped),
									"Evidence",
									"Payer",
									"History",
								].map((l) => (
									<th key={l} className="p-1">
										{l}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{rows.map((r) => (
								<tr
									key={`${r.id}|${r.currency}`}
									className="border-t border-border"
								>
									<td className="p-1 text-left">
										<Link
											to="/app/orders/$orderId"
											params={{ orderId: r.id }}
											className="text-primary hover:underline"
										>
											{r.orderDate} · {r.externalOrderId}
										</Link>{" "}
										{r.exception} {r.unknown && "· unresolved"}
									</td>
									{amounts(r, scoped).map((a, i) => (
										<td key={labels(scoped)[i]} className="p-1">
											{money(a, r.currency)}
										</td>
									))}
									<td>{r.proof || (r.missing ? "Missing" : "—")}</td>
									<td>{r.mapped ? "Mapped" : "—"}</td>
									<td className="max-w-xs whitespace-normal break-words p-1">
										{snapshot(r)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</details>
	);
}
export function ClosePanel({ data }: { data: Report }) {
	const { weekly: w, rows } = data;
	const scoped = data.scope === "allocation";
	const exceptions = rows.filter((r) => r.exception);
	const download = () =>
		downloadText(
			`close-${data.range.to}.csv`,
			toCsv([
				[
					"Scope",
					"Order",
					"Store",
					"Date",
					"Excluded",
					"Currency",
					...labels(scoped),
					"Unknown cost",
					"Evidence",
					"Snapshot history",
				],
				...rows.map((r) => [
					data.scope,
					r.externalOrderId,
					r.source,
					r.orderDate,
					r.exception,
					r.currency,
					...amounts(r, scoped).map((a) =>
						a === null || !r.currency ? null : minorToDecimal(a, r.currency),
					),
					Number(r.unknown),
					r.proof,
					snapshot(r),
				]),
			]),
			"text/csv;charset=utf-8",
		);
	return (
		<Panel
			title={
				scoped ? "Month-end · selected entity" : "Month-end · whole ledger"
			}
			action={
				<Button size="xs" onClick={download}>
					Download lines
				</Button>
			}
		>
			<div className="space-y-2 text-xs">
				<p className="text-muted-foreground">
					By purchase date, with all activity to date. Net deducts received
					refunds. Exported counts confirmed postings across destinations.{" "}
					{scoped
						? "Payments, tax and statement charges belong to whole orders."
						: "Recorded payments and statement charges are independent."}
				</p>
				{data.totals.map((t) => {
					const c = t.currency;
					const active = rows.filter((r) => r.currency === c && !r.exception);
					return (
						<section key={c ?? "?"} className="border-t border-border pt-2">
							<strong>
								{c ?? "Unknown currency"} · {t.orders} orders
							</strong>
							<dl className="my-2 flex flex-wrap gap-x-5 gap-y-2">
								{[
									t.amountMinor,
									t.allocatedMinor,
									t.refundedMinor,
									t.netMinor,
									t.pendingMinor,
									t.exportedMinor,
									...(scoped ? [] : [t.recordedMinor, t.confirmedMinor]),
								].map((v, i) => (
									<div key={labels(scoped)[i]}>
										<dt className="text-muted-foreground">
											{labels(scoped)[i]}
										</dt>
										<dd className="font-semibold">{money(v, c)}</dd>
									</div>
								))}
							</dl>
							<p>
								{t.unknown} unresolved costs · {t.unknownExports} incomplete
								export amounts · {t.withEvidence}/{t.business} business
								purchases with evidence ·{" "}
								{t.allocatedMinor
									? ((t.verifiedMinor / t.allocatedMinor) * 100).toFixed(1) +
										"%"
									: "—"}{" "}
								assigned cost with mapped payer{" "}
								{scoped
									? ""
									: `· ${t.unrecorded} positive orders without recorded payment · ${t.unknownTax} unknown tax`}
							</p>
							<Drilldown
								title="Inspect purchases and differences"
								scoped={scoped}
								rows={active}
							/>
						</section>
					);
				})}
				<p>
					{data.changedClaims} changed claims · {data.changedExports} changed
					exports
				</p>
				<Drilldown
					title="Changed snapshots"
					scoped={scoped}
					rows={rows.filter(
						(r) =>
							r.claims.some((c) => c.changed) ||
							r.postings.some((e) => e.changed),
					)}
				/>
				{exceptions.length > 0 && (
					<Drilldown
						title="Excluded financial history"
						scoped={scoped}
						rows={exceptions}
					/>
				)}
				<details className="border-t border-border pt-2">
					<summary className="cursor-pointer font-medium">
						Weekly review · whole ledger · {w.inbox.length} in inbox ·{" "}
						{w.unresolved.length} unresolved costs
					</summary>
					<div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
						<div>
							Oldest unassigned {w.unassigned[0]?.date ?? "—"}
							<OrderLinks
								items={w.unassigned.map((r) => ({ ...r, text: r.date }))}
							/>
						</div>
						{[0, 7, 30].map((min, i) => (
							<div key={min}>
								Inbox · {["0–6", "7–29", "30+"][i]} days
								<OrderLinks
									items={w.inbox
										.filter(
											(r) =>
												r.days >= min &&
												r.days < ([7, 30, Infinity][i] ?? Infinity),
										)
										.map((r) => ({ ...r, text: `${r.days}d` }))}
								/>
							</div>
						))}
						<div>
							Unresolved cost
							<OrderLinks items={w.unresolved.map((id) => ({ id }))} />
						</div>
						<div>
							Undated, outside report
							<OrderLinks items={w.undated.map((id) => ({ id }))} />
						</div>
						<div>
							Last 7 days ·{" "}
							{w.tasks.reduce((s, t) => s + (t.fields?.length ?? 0), 0)} fields
							gained / {w.tasks.length} concluded detail requests
							<OrderLinks
								items={w.tasks.map((t) => ({
									id: t.id,
									key: t.requestId,
									text: `${t.status} · ${t.fields?.join(", ") || "no fields"}`,
								}))}
							/>
						</div>
						<div>
							<Link
								className="text-primary hover:underline"
								to="/app/reconcile"
							>
								Review unmatched charges
							</Link>
							<details>
								<summary>{w.unmatched.length} posted in range</summary>
								{w.unmatched.map((r) => (
									<p key={r.id}>
										{r.postedDate} {money(r.amountMinor, r.currency)}
									</p>
								))}
							</details>
						</div>
					</div>
				</details>
			</div>
		</Panel>
	);
}
