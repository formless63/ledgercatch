import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Button, Money } from "#/components/app/primitives";
import { useBootstrap, useInvalidateLedger } from "#/features/ledger/hooks";
import {
	commitReview,
	previewReview,
	recentReviews,
	undoReview,
} from "#/features/ledger/review.functions";
import type { ReviewRequest } from "#/features/ledger/review-input";
import { errorMessage, paymentMethodLabel } from "./shared";

type Preview = Awaited<ReturnType<typeof previewReview>>;
type Row = Preview["rows"][number];
const labels: Record<string, string> = {
	entityId: "Entity",
	categoryId: "Category",
	paymentMethodId: "Funding method",
	reimbursableOverride: "Reimbursable",
	reviewState: "Review state",
	tags: "Tags",
	file: "Filing",
};
export function useReviewDescription() {
	const { entityById, categoryById, paymentMethodById } = useBootstrap();
	function describe(key: string, value: unknown) {
		if (value === null) return key === "reimbursableOverride" ? "Auto" : "None";
		if (typeof value === "boolean") return value ? "Yes" : "No";
		if (Array.isArray(value)) return value.join(", ") || "None";
		const id = String(value);
		const method = paymentMethodById.get(id);
		return (
			entityById.get(id)?.name ??
			categoryById.get(id)?.name ??
			(method ? paymentMethodLabel(method) : id)
		);
	}
	return (row: Row) => (
		<div className="space-y-0.5 px-2 pb-1 text-xs">
			{row.matched.length > 0 && (
				<div className="text-muted-foreground">{row.matched.join(" · ")}</div>
			)}
			<div className="text-muted-foreground">
				After review · {describe("entityId", row.after.entityId)} /{" "}
				{describe("categoryId", row.after.categoryId)} /{" "}
				{describe("paymentMethodId", row.after.paymentMethodId)}
			</div>
			{row.changed.length === 0 && <div>No change</div>}
			{row.changed.map((key) => (
				<div key={key}>
					{labels[key]} · {describe(key, row.before[key])} →{" "}
					<strong>{describe(key, row.after[key])}</strong>
				</div>
			))}
			{row.preserved.map((key) => (
				<div key={key}>
					Preserving {labels[key]} ·{" "}
					{describe(key, row.before[key as keyof Row["before"]])}
				</div>
			))}
			{row.conflicts.length > 0 && (
				<div className="text-amber-700 dark:text-amber-300">
					Conflict · {row.conflicts.map((k) => labels[k] ?? k).join(", ")}
				</div>
			)}
			{row.unallocated && (
				<div className="text-destructive">
					No allocation
					{row.after.reviewState !== "filed" && " · auto-filing skipped"}
				</div>
			)}
		</div>
	);
}
export function useReviewBatch(onCommit?: (input: ReviewRequest) => void) {
	const invalidate = useInvalidateLedger();
	const [pending, setPending] = useState<{
		input: ReviewRequest;
		plan: Preview;
	} | null>(null);
	const history = useQuery({
		queryKey: ["ledger", "recent-reviews"],
		queryFn: () => recentReviews(),
	});
	const describe = useReviewDescription();
	const onError = (e: unknown) => toast.error(errorMessage(e));
	const undo = useMutation({
		mutationFn: (id: string) => undoReview({ data: { id } }),
		onSuccess: ({ changed }) => {
			toast.success(`Restored ${changed} orders`);
			void invalidate();
		},
		onError,
	});
	const apply = useMutation({
		mutationFn: ({ input, plan }: { input: ReviewRequest; plan: Preview }) =>
			commitReview({ data: { input, token: plan.token } }),
		onSuccess: ({ changed, batchId }, { input }) => {
			setPending(null);
			onCommit?.(input);
			toast.success(`Updated ${changed} order${changed === 1 ? "" : "s"}`, {
				action: batchId
					? { label: "Undo", onClick: () => undo.mutate(batchId) }
					: undefined,
			});
			void invalidate();
		},
		onError: (error) => {
			setPending(null);
			onError(error);
			void invalidate();
		},
	});
	const preview = useMutation({
		mutationFn: async ({
			input,
			quick,
		}: {
			input: ReviewRequest;
			quick: boolean;
		}) => ({ input, quick, plan: await previewReview({ data: input }) }),
		onSuccess: ({ input, plan, quick }) => {
			if (quick) {
				if (plan.unallocated) toast.warning("Filing without an allocation");
				apply.mutate({ input, plan });
			} else setPending({ input, plan });
		},
		onError,
	});
	const plan = pending?.plan;
	return {
		start: (input: ReviewRequest, quick = false) =>
			preview.mutate({ input, quick }),
		busy: preview.isPending || apply.isPending,
		history: history.data?.length ? (
			<select
				aria-label="Undo recent review"
				className="max-w-36 rounded border border-border bg-background p-1 text-xs"
				value=""
				disabled={undo.isPending}
				onChange={(e) => {
					if (e.target.value) undo.mutate(e.target.value);
				}}
			>
				<option value="">Undo review…</option>
				{history.data.map((change) => (
					<option key={change.id} value={change.id}>
						{change.mode} · {change.count} ·{" "}
						{new Date(change.createdAt).toLocaleString()}
					</option>
				))}
			</select>
		) : null,
		panel: pending && plan && (
			<dialog
				ref={(node) => {
					if (node && !node.open) node.showModal();
				}}
				aria-label="Review changes"
				className="m-auto w-[min(95vw,48rem)] rounded border border-border bg-background text-foreground shadow-xl backdrop:bg-black/40"
				onCancel={(event) => {
					event.preventDefault();
					if (!apply.isPending) setPending(null);
				}}
			>
				<header className="space-y-1 border-b border-border p-3 text-sm">
					<h2 className="font-semibold">
						{pending.input.mode === "rules"
							? "Review all enabled rules · entire inbox"
							: "Review selection"}
					</h2>
					<div>
						{plan.scanned} scanned · {plan.rows.length} matched · {plan.changed}{" "}
						will change
					</div>
					<div className="flex flex-wrap gap-3">
						{plan.totals.map((t) => (
							<span key={t.currency}>
								{t.count} {t.currency} ·{" "}
								<Money
									minor={t.unknown === t.count ? null : t.amountMinor}
									currency={t.currency === "Unknown" ? null : t.currency}
								/>
								{t.unknown > 0 && ` + ${t.unknown} missing totals`}
							</span>
						))}
					</div>
					{plan.funding && (
						<div>
							{plan.funding.pending.map((p) => (
								<p key={p.currency}>
									Pending reimbursement · {p.changed} changes · {p.countBefore}{" "}
									(<Money minor={p.before} currency={p.currency} />) →{" "}
									{p.countAfter} (
									<Money minor={p.after} currency={p.currency} />)
								</p>
							))}
							{plan.funding.pending.length === 0 &&
								"No pending reimbursement changes"}
							{plan.funding.protectedLines > 0 && (
								<p className="text-destructive">
									{plan.funding.protectedLines} locked claim lines. Review
									separately before changing methods.
								</p>
							)}
						</div>
					)}
					{plan.unallocated > 0 && (
						<p className="text-amber-700 dark:text-amber-300">
							{plan.unallocated} without allocation ·{" "}
							{pending.input.mode === "rules"
								? "auto-filing skipped"
								: "filing leaves these unallocated"}
						</p>
					)}
				</header>
				<ul className="max-h-[52dvh] divide-y divide-border overflow-y-auto text-xs">
					{plan.rows.map((row) => (
						<li className="break-words p-1.5" key={row.id}>
							<div className="flex flex-wrap gap-2 px-2">
								<strong>
									{row.merchantName || row.source} · {row.externalOrderId}
								</strong>
								<span>
									{row.orderDate} · {row.status}
								</span>
								<Money minor={row.totalMinor} currency={row.currency} />
							</div>
							<div className="px-2 text-muted-foreground">
								{row.items.join(" · ") || "Missing items"}
								{row.paymentHint && ` · Source hint ${row.paymentHint}`}
							</div>
							{describe(row)}
						</li>
					))}
				</ul>
				<footer className="flex justify-end gap-2 border-t border-border p-3">
					<Button disabled={apply.isPending} onClick={() => setPending(null)}>
						Cancel
					</Button>
					<Button
						variant="primary"
						disabled={
							!plan.changed || apply.isPending || !!plan.funding?.protectedLines
						}
						onClick={() => apply.mutate(pending)}
					>
						Apply reviewed changes
					</Button>
				</footer>
			</dialog>
		),
	};
}
