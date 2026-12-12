/** Inbox: keyboard-first triage queue of orders with reviewState "inbox". */
import {
	IconAdjustmentsBolt,
	IconArchive,
	IconCheck,
	IconFileInvoice,
	IconFileOff,
	IconInbox,
	IconPlugConnected,
	IconPlus,
	IconSearch,
	IconUsersGroup,
	IconX,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link, useHydrated, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	formatDate,
	formatRelative,
	storeLabel,
} from "#/components/app/format";
import {
	Button,
	EmptyState,
	EntityChip,
	EntityDot,
	Input,
	Kbd,
	Money,
	Select,
	StoreMark,
	Tag,
} from "#/components/app/primitives";
import { RuleEditor } from "#/components/rules/rule-editor";
import {
	condition,
	emptyDraft,
	type RuleDraft,
} from "#/components/rules/rule-utils";
import {
	type EntityRow,
	ledgerKeys,
	useBootstrap,
} from "#/features/ledger/hooks";
import type { OrderListInput } from "#/features/ledger/inputs";
import { REVIEW_LABELS, REVIEW_VIEWS } from "#/features/ledger/inputs";
import { listOrders } from "#/features/ledger/ledger.functions";
import type { OrderListRow } from "#/features/ledger/ledger.server";
import { getReviewScope } from "#/features/ledger/review.functions";
import type { ReviewChanges } from "#/features/ledger/review-input";
import { cn } from "#/lib/utils";
import { STORE_IDS } from "#/shared/capture";
import { OrderInspector } from "./inspector";
import { ManualOrderDialog } from "./manual-order-dialog";
import { useReviewBatch } from "./review-batch";
import {
	categoryLabel,
	errorMessage,
	nextReimbursable,
	paymentMethodLabel,
	useHotkeys,
	useMediaQuery,
} from "./shared";
import { useOrderSelection } from "./use-order-selection";

type Sort = "captured_desc" | "date_desc" | "total_desc";
const INBOX_STATUSES = [
	"placed",
	"processing",
	"shipped",
	"delivered",
	"cancelled",
	"returned",
	"unknown",
];

export function InboxPage() {
	const hydrated = useHydrated();
	const navigate = useNavigate();
	const bootstrap = useBootstrap();
	const { activeEntities, activeCategories, entityById } = bootstrap;

	const [exception, setException] = useState<OrderListInput["exception"]>();
	const [draft, setDraft] = useState<RuleDraft | null>(null);
	const isWide = useMediaQuery("(min-width: 1024px)");
	const [sort, setSort] = useState<Sort>("captured_desc");
	const [q, setQ] = useState("");
	const [search, setSearch] = useState("");
	const [entityId, setEntityId] = useState("");
	const [source, setSource] = useState("");
	const [status, setStatus] = useState("");
	const [missingInvoice, setMissingInvoice] = useState(false);
	const [manualOpen, setManualOpen] = useState(false);

	useEffect(() => {
		const timer = setTimeout(() => setSearch(q.trim()), 300);
		return () => clearTimeout(timer);
	}, [q]);
	const filters: OrderListInput = useMemo(
		() => ({
			view: exception === "allocation" ? "filed" : "inbox",
			exception,
			sort,
			limit: 300,
			q: search || undefined,
			entityId: entityId || undefined,
			source: STORE_IDS.find((store) => store === source),
			status: status || undefined,
			missingInvoice: missingInvoice || undefined,
		}),
		[sort, search, entityId, source, status, missingInvoice, exception],
	);
	const filterScope = JSON.stringify([
		q,
		entityId,
		source,
		status,
		exception,
		missingInvoice,
	]);
	const filtering = q.trim() !== search;
	const hasFilters = Boolean(
		q || entityId || source || status || missingInvoice || exception,
	);
	const clearFilters = () => {
		setQ("");
		setSearch("");
		setEntityId("");
		setSource("");
		setStatus("");
		setMissingInvoice(false);
		setException(undefined);
	};
	const query = useQuery({
		queryKey: ledgerKeys.orders(filters),
		queryFn: () => listOrders({ data: filters }),
		refetchInterval: 15_000,
	});
	const rows = query.data?.orders ?? [];
	const total = query.data?.total ?? 0;

	const scope = useQuery({
		queryKey: ["ledger", "review-scope", filters],
		queryFn: () => getReviewScope({ data: filters }),
		refetchInterval: 15000,
	});
	const ordersSearch = {
		view: filters.view,
		q: filters.q,
		source: filters.source,
		status: filters.status,
		entity: filters.entityId,
		sort: filters.sort,
		missingInvoice: filters.missingInvoice,
		exception,
	};
	/* current row + multi-select */
	const [currentId, setCurrentId] = useState<string | null>(null);
	const {
		selected,
		setSelected,
		toggle: toggleSelected,
	} = useOrderSelection(rows, filterScope, scope.data?.rows);
	const lastIndex = useRef(0);
	const currentIndex = rows.findIndex((row) => row.id === currentId);
	if (currentIndex >= 0) lastIndex.current = currentIndex;
	const current = currentIndex >= 0 ? rows[currentIndex] : undefined;

	// Order created from the dialog: keep it focused until the refetch lands.
	const pendingFocus = useRef<string | null>(null);
	const fetching = query.isFetching;
	useEffect(() => {
		if (currentIndex === -1 && rows.length > 0) {
			if (
				pendingFocus.current &&
				pendingFocus.current === currentId &&
				fetching
			)
				return;
			pendingFocus.current = null;
			const index = Math.min(lastIndex.current, rows.length - 1);
			setCurrentId(rows[index]?.id ?? null);
		}
	}, [currentIndex, rows, currentId, fetching]);

	useEffect(() => {
		if (!currentId) return;
		document
			.getElementById(`inbox-row-${currentId}`)
			?.scrollIntoView({ block: "nearest" });
	}, [currentId]);

	const selectedIds = [...selected];
	const amounts = new Map<
		string,
		{ sum: number; count: number; missing: number }
	>();
	for (const row of scope.data?.rows ?? []) {
		if (!selected.has(row.id)) continue;
		const currency = row.currency ?? "Unknown";
		const group = amounts.get(currency) ?? { sum: 0, count: 0, missing: 0 };
		group.count++;
		if (row.totalMinor === null) group.missing++;
		else group.sum += row.totalMinor;
		amounts.set(currency, group);
	}
	const batch = useReviewBatch((input) => {
		if (input.mode === "manual" && input.changes.reviewState)
			setSelected(new Set());
	});
	const selectedGroup = scope.data?.groups.find(
		(g) =>
			g.ids.length === selected.size && g.ids.every((id) => selected.has(id)),
	);
	const quick = (id: string, changes: ReviewChanges) =>
		batch.start({ mode: "manual", ids: [id], filters, changes }, true);
	/* actions */
	const move = (delta: number) => {
		if (rows.length === 0) return;
		const base = currentIndex >= 0 ? currentIndex : 0;
		const next = Math.max(0, Math.min(rows.length - 1, base + delta));
		setCurrentId(rows[next]?.id ?? null);
	};

	const assign = (row: OrderListRow | undefined, entityId: string | null) => {
		if (!row || row.entityId === entityId) return;
		quick(row.id, { entityId });
	};

	const cycleReimbursable = (
		row: OrderListRow | undefined,
		value?: boolean | null,
	) => {
		if (!row) return;
		const next =
			value === undefined ? nextReimbursable(row.reimbursableOverride) : value;
		quick(row.id, { reimbursableOverride: next });
	};
	const setReview = (
		row: OrderListRow | undefined,
		reviewState: "filed" | "ignored",
	) => {
		if (!row) return;
		quick(row.id, { reviewState });
	};
	const bulkUpdate = (changes: ReviewChanges) => {
		if (selectedIds.length)
			batch.start({ mode: "manual", ids: selectedIds, filters, changes });
	};
	const openDetail = (row: OrderListRow | undefined) => {
		if (row)
			void navigate({
				to: "/app/orders/$orderId",
				params: { orderId: row.id },
			});
	};

	useHotkeys((event) => {
		const key = event.key;
		const onControl =
			event.target instanceof HTMLElement && event.target.closest("button, a");
		if (key === "j" || key === "ArrowDown") {
			event.preventDefault();
			move(1);
		} else if (key === "k" || key === "ArrowUp") {
			event.preventDefault();
			move(-1);
		} else if (/^[1-9]$/.test(key) && !event.shiftKey) {
			const entity = activeEntities[Number(key) - 1];
			if (entity) assign(current, entity.id);
		} else if (key === "0") {
			assign(current, null);
		} else if (key === "r") {
			cycleReimbursable(current);
		} else if (key === "E" && event.shiftKey) {
			bulkUpdate({ reviewState: "filed" });
		} else if (key === "e" || (key === "Enter" && !onControl)) {
			event.preventDefault();
			setReview(current, "filed");
		} else if (key === "i") {
			setReview(current, "ignored");
		} else if (key === "x") {
			if (current && !filtering) toggleSelected(current.id);
		} else if (key === "/") {
			event.preventDefault();
			document.getElementById("inbox-search")?.focus();
		} else if (key === "o") {
			openDetail(current);
		} else if (key === "Escape") {
			setSelected(new Set());
		}
	});

	/* empty / onboarding states */
	const noEntities = bootstrap.isSuccess && activeEntities.length === 0;

	return (
		<div className="flex h-full min-h-0 flex-col">
			<header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
				{batch.panel}
				{batch.history}
				<h1 className="text-base font-semibold tracking-tight">Inbox</h1>
				<span className="font-mono text-xs text-muted-foreground">
					{query.isPending
						? "…"
						: rows.length < total
							? `${rows.length} of ${total}`
							: total}
				</span>
				{query.isFetching && !query.isPending && (
					<span
						className="size-1.5 animate-pulse rounded-full bg-primary"
						title="Refreshing"
					/>
				)}
				<div className="ml-auto flex flex-wrap items-center gap-2">
					<Select
						aria-label="Sort inbox"
						value={sort}
						onChange={(event) => setSort(event.target.value as Sort)}
						className="w-auto"
					>
						<option value="captured_desc">Newest captured</option>
						<option value="date_desc">Order date</option>
						<option value="total_desc">Largest total</option>
					</Select>
					<Button
						onClick={() => batch.start({ mode: "rules" })}
						disabled={batch.busy}
					>
						<IconAdjustmentsBolt />
						{batch.busy ? "Checking…" : "Preview inbox rules"}
					</Button>
					<Button variant="primary" onClick={() => setManualOpen(true)}>
						<IconPlus />
						Add order
					</Button>
				</div>
			</header>

			<fieldset
				disabled={!hydrated}
				aria-label="Inbox filters"
				className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1.5"
			>
				<div className="relative min-w-40 max-w-sm flex-1">
					<IconSearch className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<Input
						id="inbox-search"
						type="search"
						aria-label="Search inbox"
						placeholder="Search inbox…"
						maxLength={200}
						value={q}
						onChange={(event) => setQ(event.target.value)}
						className="w-full pl-7"
					/>
				</div>
				<Select
					aria-label="Filter inbox by entity"
					value={entityId}
					onChange={(event) => setEntityId(event.target.value)}
					className="w-auto max-w-48"
				>
					<option value="">All entities</option>
					<option value="unassigned">Unassigned</option>
					{activeEntities.map((entity) => (
						<option key={entity.id} value={entity.id}>
							{entity.name}
						</option>
					))}
				</Select>
				<Select
					aria-label="Filter inbox by store"
					value={source}
					onChange={(event) => setSource(event.target.value)}
					className="w-auto"
				>
					<option value="">All stores</option>
					{STORE_IDS.map((store) => (
						<option key={store} value={store}>
							{storeLabel(store)}
						</option>
					))}
				</Select>
				<Select
					aria-label="Filter inbox by status"
					value={status}
					className="w-auto capitalize"
					onChange={(event) => setStatus(event.target.value)}
				>
					<option value="">Any status</option>
					{INBOX_STATUSES.map((value) => (
						<option key={value} value={value}>
							{value === "cancelled" ? "Cancelled / closed" : value}
						</option>
					))}
				</Select>
				<label className="inline-flex items-center gap-1.5 text-xs">
					<input
						type="checkbox"
						checked={missingInvoice}
						onChange={(event) => setMissingInvoice(event.target.checked)}
						className="size-3.5 accent-[var(--primary)]"
					/>
					Missing invoice
				</label>
				{hasFilters && (
					<Button variant="ghost" onClick={clearFilters}>
						Clear filters
					</Button>
				)}
				<Button
					variant="ghost"
					disabled={!rows.length || filtering}
					onClick={() => setSelected(new Set(rows.map((row) => row.id)))}
				>
					Select all shown
				</Button>
				<Button
					variant="ghost"
					disabled={filtering || !scope.data?.rows.length}
					onClick={() =>
						setSelected(new Set(scope.data?.rows.map((row) => row.id)))
					}
				>
					Select all matching ({scope.data?.rows.length ?? "…"})
				</Button>
				<Link
					className="text-xs underline"
					to="/app/orders"
					search={ordersSearch}
				>
					Open in Orders
				</Link>
			</fieldset>

			<div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1 text-xs">
				<Select
					aria-label="Review exceptions"
					className="w-auto max-w-full"
					value={exception ?? ""}
					onChange={(e) => {
						clearFilters();
						setException(REVIEW_VIEWS.find((v) => v === e.target.value));
					}}
				>
					<option value="">All inbox orders</option>
					{REVIEW_VIEWS.map((v) => (
						<option key={v} value={v}>
							{REVIEW_LABELS[v][0]} ({scope.data?.counts?.[v] ?? "…"})
						</option>
					))}
				</Select>
				{exception && <span>{REVIEW_LABELS[exception][1]}</span>}
				{scope.isError && <span role="alert">{errorMessage(scope.error)}</span>}
				{scope.data?.groups.length ? (
					<Select
						aria-label="Select review group"
						className="w-auto max-w-full sm:max-w-80"
						value=""
						disabled={filtering}
						onChange={(e) => {
							const group = scope.data?.groups[Number(e.target.value)];
							if (group && e.target.value) setSelected(new Set(group.ids));
						}}
					>
						<option value="">Group by store, merchant or item…</option>
						{scope.data.groups.map((g, index) => (
							<option
								key={JSON.stringify([g.source, g.merchant, g.field, g.value])}
								value={index}
							>
								{g.ids.length} · {g.label} · {g.exceptions} exceptions
							</option>
						))}
					</Select>
				) : null}
				{selectedGroup && (
					<span
						className="max-w-lg truncate"
						title={selectedGroup.samples.join(" · ")}
					>
						{selectedGroup.label} · {selectedGroup.exceptions} exceptions ·{" "}
						{selectedGroup.samples.join(" · ")}
					</span>
				)}
				{scope.data?.suggestions.length ? (
					<Select
						aria-label="Review suggested rule"
						className="w-auto max-w-full sm:max-w-80"
						value=""
						onChange={(e) => {
							const suggestion =
								scope.data?.suggestions[Number(e.target.value)];
							if (suggestion && e.target.value)
								setDraft({
									...emptyDraft(100),
									name: suggestion.merchant,
									entityId: suggestion.entityId,
									conditions: [
										condition("source", suggestion.source, "equals"),
										condition("merchant", suggestion.merchant, "equals"),
									],
								});
						}}
					>
						<option value="">Preview a rule from repeated decisions…</option>
						{scope.data.suggestions.map((g, index) => (
							<option key={g.source + g.merchant} value={index}>
								{g.count} × {g.source} · {g.merchant} →{" "}
								{entityById.get(g.entityId)?.name}
							</option>
						))}
					</Select>
				) : null}
			</div>
			{draft && (
				<dialog
					aria-label="Review suggested rule"
					className="m-auto max-h-[90dvh] max-w-2xl overflow-auto rounded bg-background p-4 text-foreground backdrop:bg-black/40"
					ref={(node) => {
						if (node && !node.open) node.showModal();
					}}
					onCancel={() => setDraft(null)}
				>
					<RuleEditor
						initial={draft}
						onClose={() => setDraft(null)}
						onSaved={() => setDraft(null)}
					/>
				</dialog>
			)}
			{noEntities && (
				<div className="flex flex-wrap items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300">
					<IconUsersGroup className="size-3.5" />
					Set up your entities (Personal, businesses) before triaging — number
					keys assign orders to them.
					<Link
						to="/app/settings"
						className="font-semibold underline underline-offset-2"
					>
						Open settings
					</Link>
				</div>
			)}

			{selectedIds.length > 0 && (
				<div className="flex flex-wrap items-center gap-2 border-b border-border bg-primary/5 px-3 py-1.5 text-xs">
					<span className="font-mono font-semibold">
						{selectedIds.length} selected
					</span>
					{[...amounts].map(([currency, t]) => (
						<span key={currency}>
							{t.count} {currency} ·{" "}
							<Money
								minor={t.count === t.missing ? null : t.sum}
								currency={currency === "Unknown" ? null : currency}
							/>
							{t.missing > 0 && ` + ${t.missing} unknown`}
						</span>
					))}
					<Select
						aria-label="Assign selected to entity"
						value=""
						className="w-auto"
						onChange={(event) => {
							const value = event.target.value;
							if (value)
								bulkUpdate({ entityId: value === "none" ? null : value });
						}}
					>
						<option value="">Assign entity…</option>
						{activeEntities.map((entity) => (
							<option key={entity.id} value={entity.id}>
								{entity.name}
							</option>
						))}
						<option value="none">Unassign</option>
					</Select>
					<Select
						aria-label="Assign selected to category"
						value=""
						className="w-auto max-w-64"
						onChange={(event) => {
							const value = event.target.value;
							if (value)
								bulkUpdate({ categoryId: value === "none" ? null : value });
						}}
					>
						<option value="">Assign category…</option>
						{activeCategories.map((category) => (
							<option key={category.id} value={category.id}>
								{categoryLabel(category)}
							</option>
						))}
						<option value="none">Clear category</option>
					</Select>
					<Select
						aria-label="Assign selected funding method"
						className="w-auto max-w-60"
						value=""
						onChange={(e) => {
							if (e.target.value)
								bulkUpdate({
									paymentMethodId:
										e.target.value === "none" ? null : e.target.value,
								});
						}}
					>
						<option value="">Funding method…</option>
						{bootstrap.data?.paymentMethods
							.filter((p) => !p.archivedAt)
							.map((p) => (
								<option key={p.id} value={p.id}>
									{paymentMethodLabel(p)}
								</option>
							))}
						<option value="none">Clear method</option>
					</Select>
					<Button onClick={() => bulkUpdate({ reviewState: "filed" })}>
						<IconCheck />
						File <Kbd>⇧E</Kbd>
					</Button>
					<Button
						title="Ignore unused or unpaid seller orders"
						onClick={() => bulkUpdate({ reviewState: "ignored" })}
					>
						<IconArchive />
						Ignore
					</Button>
					<Button
						variant="ghost"
						aria-label="Clear selection"
						onClick={() => setSelected(new Set())}
					>
						<IconX />
						Clear <Kbd>esc</Kbd>
					</Button>
				</div>
			)}

			<div className="flex min-h-0 flex-1">
				<div
					className={cn(
						"min-h-0 overflow-y-auto",
						isWide
							? "w-[46%] min-w-[420px] max-w-[640px] border-r border-border"
							: "w-full",
					)}
				>
					{query.isPending ? (
						<ListSkeleton />
					) : query.isError ? (
						<p className="p-4 text-xs text-red-600 dark:text-red-400">
							Could not load the inbox: {errorMessage(query.error)}
						</p>
					) : rows.length === 0 ? (
						<div className="p-4">
							<EmptyState
								icon={<IconInbox className="size-6" />}
								title={hasFilters ? "No matching inbox orders" : "Inbox zero"}
								action={
									hasFilters ? (
										<Button onClick={clearFilters}>Clear filters</Button>
									) : (
										<div className="flex flex-wrap justify-center gap-2">
											<Button
												onClick={() =>
													void navigate({ to: "/app/settings/extension" })
												}
											>
												<IconPlugConnected />
												Install the extension
											</Button>
											<Button onClick={() => setManualOpen(true)}>
												<IconPlus />
												Add order manually
											</Button>
										</div>
									)
								}
							>
								{hasFilters ? (
									"Try another search or clear the filters."
								) : (
									<>
										New captures land here automatically while you browse your
										order history on Amazon, AliExpress, eBay, DigiKey and
										others.
										{bootstrap.data?.lastCapture
											? ` Last capture ${formatRelative(bootstrap.data.lastCapture.receivedAt)}.`
											: " No captures received yet."}
									</>
								)}
							</EmptyState>
						</div>
					) : (
						<div role="listbox" aria-label="Inbox orders" aria-multiselectable>
							{rows.map((row) => (
								<InboxRow
									key={row.id}
									row={row}
									current={row.id === current?.id}
									checked={selected.has(row.id)}
									selectionDisabled={filtering}
									entity={
										row.entityId ? entityById.get(row.entityId) : undefined
									}
									onToggle={(range) => toggleSelected(row.id, range)}
									onClick={() => {
										if (isWide) setCurrentId(row.id);
										else openDetail(row);
									}}
								/>
							))}
							{total > rows.length && (
								<p className="px-3 py-2 text-center text-[11px] text-muted-foreground">
									Showing {rows.length} of {total}.{" "}
									<Link
										to="/app/orders"
										search={ordersSearch}
										className="underline underline-offset-2"
									>
										See all in Orders
									</Link>
								</p>
							)}
						</div>
					)}
				</div>
				{isWide && (
					<aside
						aria-label="Order inspector"
						className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background"
					>
						{current ? (
							<OrderInspector
								key={current.id}
								orderId={current.id}
								onAssign={(entityId) => assign(current, entityId)}
								onReimbursable={(value) => cycleReimbursable(current, value)}
								onFile={() => setReview(current, "filed")}
								onIgnore={() => setReview(current, "ignored")}
							/>
						) : (
							<div className="grid h-full place-items-center text-xs text-muted-foreground">
								{rows.length ? "Select an order" : ""}
							</div>
						)}
					</aside>
				)}
			</div>

			<KeyboardHints entities={activeEntities} />

			<ManualOrderDialog
				open={manualOpen}
				onOpenChange={setManualOpen}
				onCreated={(id) => {
					pendingFocus.current = id;
					setCurrentId(id);
				}}
			/>
		</div>
	);
}

function KeyboardHints({ entities }: { entities: EntityRow[] }) {
	return (
		<footer className="hidden shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-card px-3 py-1 text-[11px] text-muted-foreground md:flex">
			<Hint keys={["j", "k"]}>move</Hint>
			{entities.slice(0, 9).map((entity, index) => (
				<span key={entity.id} className="inline-flex items-center gap-1">
					<Kbd>{index + 1}</Kbd>
					<EntityDot color={entity.color} />
					{entity.shortName || entity.name}
				</span>
			))}
			<Hint keys={["0"]}>unassign</Hint>
			<Hint keys={["r"]}>reimbursable</Hint>
			<Hint keys={["e"]}>file</Hint>
			<Hint keys={["i"]}>ignore</Hint>
			<Hint keys={["x"]}>select</Hint>
			<Hint keys={["⇧", "click"]}>range</Hint>
			<Hint keys={["/"]}>search</Hint>
			<Hint keys={["⇧E"]}>file selected</Hint>
			<Hint keys={["o"]}>open</Hint>
		</footer>
	);
}

function Hint({ keys, children }: { keys: string[]; children: string }) {
	return (
		<span className="inline-flex items-center gap-1">
			{keys.map((key) => (
				<Kbd key={key}>{key}</Kbd>
			))}
			{children}
		</span>
	);
}

function ListSkeleton() {
	return (
		<div aria-busy="true" className="flex flex-col">
			{Array.from({ length: 8 }, (_, index) => (
				<div
					// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton
					key={index}
					className="flex h-11 items-center gap-2 border-b border-border px-3"
				>
					<div className="h-3 w-10 animate-pulse rounded-sm bg-muted" />
					<div className="h-3 flex-1 animate-pulse rounded-sm bg-muted" />
					<div className="h-3 w-14 animate-pulse rounded-sm bg-muted" />
				</div>
			))}
		</div>
	);
}

function ReimbursementHint({ row }: { row: OrderListRow }) {
	const reimbursable = row.allocations.find((a) => a.reimbursable);
	if (reimbursable) {
		const tone =
			reimbursable.reimbursementStatus === "reimbursed"
				? "success"
				: reimbursable.reimbursementStatus === "submitted"
					? "info"
					: reimbursable.reimbursementStatus === "rejected"
						? "danger"
						: "warning";
		return (
			<Tag
				tone={tone}
				title={`Reimbursement ${reimbursable.reimbursementStatus}`}
			>
				reimb
			</Tag>
		);
	}
	if (row.reimbursableOverride === true)
		return (
			<Tag tone="warning" title="Forced reimbursable">
				reimb
			</Tag>
		);
	return null;
}

function InboxRow({
	row,
	current,
	checked,
	selectionDisabled,
	entity,
	onToggle,
	onClick,
}: {
	row: OrderListRow;
	current: boolean;
	checked: boolean;
	selectionDisabled: boolean;
	entity: Parameters<typeof EntityChip>[0]["entity"];
	onToggle: (range: boolean) => void;
	onClick: () => void;
}) {
	const split = new Set(row.allocations.map((a) => a.entityId)).size > 1;
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: keyboard handled globally via hotkeys
		<div
			id={`inbox-row-${row.id}`}
			role="option"
			aria-selected={checked}
			tabIndex={-1}
			onClick={onClick}
			className={cn(
				"group flex cursor-pointer gap-2 border-b border-l-2 border-b-border border-l-transparent px-2 py-1.5 hover:bg-accent/50",
				current && "border-l-primary bg-accent/70",
				checked && "bg-primary/5",
			)}
		>
			<input
				type="checkbox"
				aria-label={`Select order ${row.externalOrderId}`}
				checked={checked}
				disabled={selectionDisabled}
				onChange={(event) =>
					onToggle(
						"shiftKey" in event.nativeEvent &&
							event.nativeEvent.shiftKey === true,
					)
				}
				title="Shift-click to select a range"
				onMouseDown={(event) => {
					if (event.shiftKey) event.preventDefault();
				}}
				onClick={(event) => event.stopPropagation()}
				className="mt-0.5 size-3.5 shrink-0 accent-[var(--primary)]"
			/>
			{row.firstItemImage ? (
				<img
					src={row.firstItemImage}
					alt=""
					loading="lazy"
					referrerPolicy="no-referrer"
					className="size-8 shrink-0 rounded-[3px] border border-border bg-muted object-cover"
				/>
			) : (
				<span className="size-8 shrink-0 rounded-[3px] border border-border bg-muted" />
			)}
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-2 text-xs">
					<StoreMark
						source={row.source}
						className="shrink-0 [&>span:last-child]:hidden"
					/>
					<span className="truncate font-medium">
						{row.merchantName ?? "Unknown merchant"}
					</span>
					<span className="hidden truncate font-mono text-[10px] text-muted-foreground sm:inline">
						{row.externalOrderId}
					</span>
					<Money
						minor={row.totalMinor}
						currency={row.currency}
						className="ml-auto shrink-0 text-xs font-semibold"
					/>
				</div>
				<div className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
					<span className="min-w-0 flex-1 truncate">
						{row.firstItemTitle ?? "No items"}
						{row.itemCount > 1 && (
							<span className="ml-1 font-mono text-[10px]">
								+{row.itemCount - 1} item{row.itemCount > 2 ? "s" : ""}
							</span>
						)}
					</span>
					<ReimbursementHint row={row} />
					{split ? (
						<Tag tone="primary" title="Split across entities">
							split
						</Tag>
					) : (
						<EntityChip entity={entity} short className="max-w-28" />
					)}
					{row.documentCount > 0 ? (
						<IconFileInvoice
							className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
							aria-label="Has invoice"
						/>
					) : (
						<IconFileOff
							className="size-3.5 shrink-0 text-muted-foreground/60"
							aria-label="No invoice"
						/>
					)}
					<span
						className="w-14 shrink-0 text-right font-mono text-[10px]"
						title={`Captured ${new Date(row.lastCapturedAt).toLocaleString()}`}
					>
						{formatDate(row.orderDate)}
					</span>
					<span className="hidden w-14 shrink-0 text-right font-mono text-[10px] sm:inline">
						{formatRelative(row.firstSeenAt)}
					</span>
				</div>
			</div>
		</div>
	);
}
