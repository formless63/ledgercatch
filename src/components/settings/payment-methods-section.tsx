import {
	IconAlertTriangle,
	IconArchive,
	IconArrowBackUp,
	IconCreditCard,
	IconPlus,
	IconX,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { formatDate, formatMoney } from "#/components/app/format";
import {
	Button,
	EntityDot,
	Field,
	Input,
	Panel,
	Select,
	Tag,
} from "#/components/app/primitives";
import {
	type PaymentMethodRow,
	useBootstrap,
	useInvalidateLedger,
} from "#/features/ledger/hooks";
import {
	paymentHints,
	previewPayer,
	savePaymentMethod,
} from "#/features/ledger/ledger.functions";
import { cn } from "#/lib/utils";
import { useReviewBatch } from "../orders/review-batch";
import { Callout, errorText } from "./ui";

type Usage = Record<
	string,
	{ orders: number; lastUsed: string | null; totalMinor: number }
>;

type SaveInput = {
	method?: PaymentMethodRow;
	label: string;
	brand?: string;
	last4?: string;
	payingEntityId: string | null;
	archived?: boolean;
};

function MethodRow({
	method,
	usage,
	onSave,
	pending,
}: {
	method: PaymentMethodRow;
	usage: Usage[string] | undefined;
	onSave: (input: SaveInput) => void;
	pending: boolean;
}) {
	const { activeEntities, entityById } = useBootstrap();
	const [label, setLabel] = useState(method.label);
	const archived = Boolean(method.archivedAt);
	const unmapped = !archived && !method.payingEntityId;
	const payer = method.payingEntityId
		? entityById.get(method.payingEntityId)
		: undefined;
	const commitLabel = () => {
		const next = label.trim();
		if (!next) return setLabel(method.label);
		if (next !== method.label)
			onSave({
				method,
				label: next,
				payingEntityId: method.payingEntityId,
				archived,
			});
	};
	return (
		<li
			className={cn(
				"grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-l-2 py-1.5 pl-2 sm:grid-cols-[auto_minmax(0,1fr)_12rem_6.5rem_auto]",
				unmapped ? "border-amber-500 bg-amber-500/5" : "border-transparent",
				archived && "opacity-60",
			)}
		>
			<span className="inline-flex h-5 min-w-14 items-center justify-center gap-1 rounded-sm border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground">
				<span className="uppercase">{method.brand || "card"}</span>
				{method.last4 && <span>••{method.last4}</span>}
			</span>
			<Input
				aria-label={`Label for ${method.label}`}
				value={label}
				disabled={archived}
				onChange={(e) => setLabel(e.target.value)}
				onBlur={commitLabel}
				onKeyDown={(e) => {
					if (e.key === "Enter") (e.target as HTMLInputElement).blur();
					if (e.key === "Escape") setLabel(method.label);
				}}
				className="font-sans"
			/>
			<span className="flex items-center justify-end gap-1 sm:order-last">
				{unmapped && (
					<Tag
						tone="warning"
						title="No paying entity — reimbursement can't be computed"
					>
						unmapped
					</Tag>
				)}
				{archived && <Tag tone="neutral">archived</Tag>}
				<Button
					variant="ghost"
					size="xs"
					aria-label={
						archived ? `Restore ${method.label}` : `Archive ${method.label}`
					}
					disabled={pending}
					onClick={() =>
						onSave({
							method,
							label: method.label,
							payingEntityId: method.payingEntityId,
							archived: !archived,
						})
					}
				>
					{archived ? <IconArrowBackUp /> : <IconArchive />}
				</Button>
			</span>
			<div className="col-span-3 flex items-center gap-1.5 sm:col-span-1">
				{payer ? (
					<EntityDot color={payer.color} />
				) : (
					<IconAlertTriangle className="size-3 shrink-0 text-amber-500" />
				)}
				<Select
					aria-label={`Paying entity for ${method.label}`}
					value={method.payingEntityId ?? ""}
					disabled={archived || pending}
					onChange={(e) =>
						onSave({
							method,
							label: method.label,
							payingEntityId: e.target.value || null,
						})
					}
				>
					<option value="">— who pays this card? —</option>
					{activeEntities.map((entity) => (
						<option key={entity.id} value={entity.id}>
							Paid by {entity.name}
						</option>
					))}
				</Select>
			</div>
			<span className="col-span-3 font-mono text-[11px] tabular-nums text-muted-foreground sm:col-span-1 sm:text-right">
				{usage?.orders ?? 0} orders
				{usage?.lastUsed ? ` · ${formatDate(usage.lastUsed)}` : ""}
			</span>
		</li>
	);
}

function AddMethodForm({
	onSave,
	onCancel,
	pending,
}: {
	onSave: (input: SaveInput) => void;
	onCancel: () => void;
	pending: boolean;
}) {
	const { activeEntities } = useBootstrap();
	const [draft, setDraft] = useState({
		brand: "VISA",
		last4: "",
		label: "",
		payingEntityId: "",
	});
	const autoLabel = `${draft.brand || "Card"}${draft.last4 ? ` ••${draft.last4}` : ""}`;
	return (
		<form
			className="grid grid-cols-2 items-end gap-2 rounded-sm border border-primary/40 bg-background/40 p-2 sm:grid-cols-[6rem_5rem_minmax(0,1fr)_minmax(0,1fr)_auto]"
			onSubmit={(e) => {
				e.preventDefault();
				onSave({
					label: draft.label.trim() || autoLabel,
					brand: draft.brand.trim(),
					last4: draft.last4,
					payingEntityId: draft.payingEntityId || null,
				});
			}}
		>
			<Field label="Brand">
				<Input
					value={draft.brand}
					maxLength={30}
					onChange={(e) =>
						setDraft({ ...draft, brand: e.target.value.toUpperCase() })
					}
				/>
			</Field>
			<Field label="Last 4">
				<Input
					value={draft.last4}
					inputMode="numeric"
					pattern="\d{0,4}"
					maxLength={4}
					onChange={(e) =>
						setDraft({ ...draft, last4: e.target.value.replace(/\D/g, "") })
					}
				/>
			</Field>
			<Field label="Label">
				<Input
					value={draft.label}
					placeholder={autoLabel}
					className="font-sans"
					onChange={(e) => setDraft({ ...draft, label: e.target.value })}
				/>
			</Field>
			<Field label="Paying entity">
				<Select
					value={draft.payingEntityId}
					onChange={(e) =>
						setDraft({ ...draft, payingEntityId: e.target.value })
					}
				>
					<option value="">— unmapped —</option>
					{activeEntities.map((entity) => (
						<option key={entity.id} value={entity.id}>
							{entity.name}
						</option>
					))}
				</Select>
			</Field>
			<div className="col-span-2 flex justify-end gap-1 sm:col-span-1">
				<Button type="submit" variant="primary" disabled={pending}>
					Add
				</Button>
				<Button variant="ghost" aria-label="Cancel" onClick={onCancel}>
					<IconX />
				</Button>
			</div>
		</form>
	);
}

export function PaymentMethodsSection({
	usage,
	highlight,
}: {
	usage: Usage;
	highlight?: boolean;
}) {
	const { data } = useBootstrap();
	const invalidate = useInvalidateLedger();
	const [adding, setAdding] = useState(false);
	const [onlyUnmapped, setOnlyUnmapped] = useState(false);
	const [showArchived, setShowArchived] = useState(false);
	const all = data?.paymentMethods ?? [];
	const unmappedCount = all.filter(
		(m) => !m.archivedAt && !m.payingEntityId,
	).length;
	const archivedCount = all.filter((m) => m.archivedAt).length;
	const visible = all
		.filter((m) => showArchived || !m.archivedAt)
		.filter((m) => !onlyUnmapped || (!m.payingEntityId && !m.archivedAt))
		.sort(
			(a, b) =>
				Number(Boolean(a.payingEntityId)) - Number(Boolean(b.payingEntityId)) ||
				(usage[b.id]?.orders ?? 0) - (usage[a.id]?.orders ?? 0),
		);

	const save = useMutation({
		mutationFn: async (input: SaveInput) => {
			let token: string | undefined;
			if (
				input.method &&
				input.method.payingEntityId !== input.payingEntityId
			) {
				const impact = await previewPayer({
					data: { id: input.method.id, payer: input.payingEntityId },
				});
				if (impact.previous !== input.method.payingEntityId)
					throw new Error("Payment method changed. Refresh to continue.");
				if (impact.protectedLines)
					throw new Error(
						`${impact.protectedLines} locked reimbursement lines. Review the submitted or paid claims before changing payer.`,
					);
				const target =
					data?.entities.find((e) => e.id === input.payingEntityId)?.name ??
					"Unmapped";
				const lines = impact.pending.map(
					(t) =>
						`${t.currency} · ${t.changed} pending changes · ${t.countBefore} (${formatMoney(t.before, t.currency)}) → ${t.countAfter} (${formatMoney(t.after, t.currency)})`,
				);
				if (
					!window.confirm(
						[
							`${input.method.label} → ${target}`,
							`${impact.count} historical purchases · ${impact.ignored} ignored purchases excluded from recalculation`,
							...(lines.length ? lines : ["No pending reimbursement changes"]),
							"Save payer and recalculate?",
						].join("\n"),
					)
				)
					return null;
				token = impact.token;
			}
			return savePaymentMethod({
				data: {
					token,
					id: input.method?.id,
					label: input.label,
					...(input.method
						? {}
						: { brand: input.brand ?? "", last4: input.last4 ?? "" }),
					payingEntityId: input.payingEntityId,
					archived: input.archived ?? Boolean(input.method?.archivedAt),
				},
			});
		},
		onSuccess: async (_r, input) => {
			if (!_r) return;
			toast.success(
				input.method
					? input.payingEntityId !== input.method.payingEntityId
						? "Paying entity updated — reimbursements recomputed"
						: "Payment method saved"
					: "Payment method added",
			);
			setAdding(false);
			await invalidate();
		},
		onError: (error) => toast.error(errorText(error)),
	});

	return (
		<Panel
			title={
				<span className="flex items-center gap-2">
					Payment methods · {all.length - archivedCount}
					{unmappedCount > 0 && (
						<Tag tone="warning">{unmappedCount} unmapped</Tag>
					)}
				</span>
			}
			className={cn(highlight && unmappedCount > 0 && "border-amber-500/50")}
			action={
				<Button size="xs" onClick={() => setAdding(true)}>
					<IconPlus /> Card
				</Button>
			}
		>
			<div className="space-y-2">
				<Callout
					tone="info"
					icon={<IconCreditCard />}
					title="The paying entity drives reimbursement"
				>
					<p>
						Cards are created automatically from captured orders (e.g. “VISA
						••4821”). Set <strong>who funds each card</strong>. When an order
						paid with a card is assigned to a <em>different</em> entity, that
						share becomes reimbursable: a business purchase on your personal
						card means the business owes you. Changing the payer recomputes
						existing orders.
					</p>
				</Callout>
				{adding && (
					<AddMethodForm
						pending={save.isPending}
						onSave={(input) => save.mutate(input)}
						onCancel={() => setAdding(false)}
					/>
				)}
				{all.length > 0 && (
					<div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
						<label className="flex items-center gap-1.5">
							<input
								type="checkbox"
								checked={onlyUnmapped}
								onChange={(e) => setOnlyUnmapped(e.target.checked)}
							/>
							Unmapped only
						</label>
						{archivedCount > 0 && (
							<label className="flex items-center gap-1.5">
								<input
									type="checkbox"
									checked={showArchived}
									onChange={(e) => setShowArchived(e.target.checked)}
								/>
								Show archived ({archivedCount})
							</label>
						)}
					</div>
				)}
				{visible.length === 0 ? (
					<p className="py-4 text-center text-xs text-muted-foreground">
						{all.length === 0
							? "No payment methods yet — they appear as orders are captured."
							: "Nothing to show."}
					</p>
				) : (
					<ul className="divide-y divide-border">
						{visible.map((method) => (
							<MethodRow
								key={`${method.id}:${method.label}`}
								method={method}
								usage={usage[method.id]}
								pending={save.isPending}
								onSave={(input) => save.mutate(input)}
							/>
						))}
					</ul>
				)}
			</div>
			<PaymentHintGroups methods={all.filter((m) => !m.archivedAt)} />
		</Panel>
	);
}

function PaymentHintGroups({ methods }: { methods: PaymentMethodRow[] }) {
	const query = useQuery({
		queryKey: ["ledger", "payment-hints"],
		queryFn: () => paymentHints(),
	});
	const [choices, setChoices] = useState<Record<string, string>>({});
	const batch = useReviewBatch();
	const { entityById } = useBootstrap();
	if (query.isError) return <p>Payment hints unavailable</p>;
	const groups = query.data ?? [];
	if (!groups.length) return null;
	return (
		<section className="mt-2 border-t border-border pt-2 text-xs">
			<div className="flex flex-wrap items-center justify-between gap-1">
				<h3 className="font-medium">
					Unlinked inbox hints · {groups.reduce((n, g) => n + g.ids.length, 0)}{" "}
					purchases
				</h3>
				{batch.history}
			</div>
			<p className="my-1 text-muted-foreground">
				Suggestions use brand and card ending. Review each exact source hint
				before linking. Linking a method records no payment.
			</p>
			<div className="max-h-80 overflow-auto divide-y divide-border">
				{groups.map((g) => {
					const key = JSON.stringify([g.source, g.hint]);
					const choice = choices[key] ?? g.suggestion ?? "";
					return (
						<div
							key={key}
							className="grid items-center gap-2 py-1 md:grid-cols-[1fr_16rem_auto]"
						>
							<div className="break-words">
								{g.source} · {g.hint} · {g.ids.length} purchases{" "}
								{g.brand && <Tag tone="neutral">{g.brand}</Tag>}
							</div>
							<Select
								aria-label={`Method for ${g.source} ${g.hint}`}
								value={choice}
								onChange={(e) =>
									setChoices({ ...choices, [key]: e.target.value })
								}
							>
								<option value="">Choose method…</option>
								{methods.map((m) => (
									<option key={m.id} value={m.id}>
										{m.id === g.suggestion ? "Suggested · " : ""}
										{m.label} ·{" "}
										{entityById.get(m.payingEntityId ?? "")?.name ?? "Unmapped"}
									</option>
								))}
							</Select>
							<Button
								size="xs"
								disabled={batch.busy || !choice}
								onClick={() =>
									batch.start({
										mode: "manual",
										ids: g.ids,
										hintGroup: { source: g.source, hint: g.hint },
										changes: { paymentMethodId: choice },
									})
								}
							>
								Review link
							</Button>
						</div>
					);
				})}
			</div>
			{batch.panel}
		</section>
	);
}
