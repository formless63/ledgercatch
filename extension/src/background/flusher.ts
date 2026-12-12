import { afterRetryableFailure, classifyStatus, parseRetryAfter } from "@/lib/outbox-policy";
import { destination, getSettings, requireActive, type Settings } from "@/lib/settings";
import { getState, setState } from "@/lib/state";
import { errorMessage } from "@/lib/util";
import { HttpError, getStatus, postCapture, postDocument } from "./api";
import { addHistory, bumpSentToday, refreshSummary, updateHistory, serialized } from "./history";
import { type OutboxItem, deleteItem, dueKeys, generation, getItem, putItem, resetItems } from "./outbox";

export const FLUSH_ALARM = "outbox-flush";
let running: Promise<void> | null = null;
let rerun = false;
let active: { id: string; scope: string; controller: AbortController } | undefined;
let epoch = 0;
export function cancelRun(scope: string) {
	epoch++;
	const sent = active?.scope === scope ? active : undefined;
	sent?.controller.abort();
	return sent?.id;
}
export function flushOutbox(): Promise<void> {
	if (running) {
		rerun = true;
		return running;
	}
	running = (async () => {
		try {
			do {
				rerun = false;
				await flushOnce();
			} while (rerun);
		} finally {
			running = null;
			await refreshSummary().catch(() => {});
		}
	})();
	return running;
}
async function upload(item: OutboxItem, settings: Settings, signal: AbortSignal) {
	if (item.type === "capture") {
		const receipt = await postCapture(settings, item.envelope, signal);
		return { status: "accepted" as const, canonicalId: receipt.canonicalId, duplicate: receipt.status === "duplicate" };
	}
	const receipt = await postDocument(settings, item.meta, item.file, signal);
	return {
		status: receipt.orderId ? ("attached" as const) : ("stored" as const),
		canonicalId: receipt.documentId,
		duplicate: receipt.duplicate,
		orderIds: receipt.orderId ? [receipt.orderId] : [],
		message: receipt.orderId ? undefined : "Stored • waiting for order link",
	};
}
async function flushOnce() {
	const run = epoch;
	const settings = await getSettings(),
		scope = destination(settings);
	if (!scope || settings.paused || (await getState("authPaused", scope))) return;
	const version = await generation(scope);
	while (run === epoch) {
		const keys = await dueKeys(scope);
		if (!keys.length) return;
		for (const id of keys) {
			const item = await getItem(id);
			if (!item || item.scope !== scope) continue;
			if ((await getState("rateLimit", scope)) > Date.now() || version !== (await generation(scope))) return;
			const current = await getSettings();
			if (current.paused || destination(current) !== scope || current.apiKey !== settings.apiKey || run !== epoch)
				return;
			const controller = new AbortController();
			active = { id, scope, controller };
			try {
				const receipt = await upload(item, settings, controller.signal);
				if (run !== epoch || version !== (await generation(scope))) return;
				// Persist confirmation before dropping the sole local payload. Replays use the same request ID.
				await addHistory({ ...historyFor(item), ...receipt }, scope);
				await deleteItem(id);
				await bumpSentToday(scope);
				await setState(
					"connection",
					{ ...(await getState("connection", scope)), state: "ok", checkedAt: Date.now() },
					scope,
				);
			} catch (error) {
				if (run !== epoch || version !== (await generation(scope))) return;
				const now = Date.now();
				const outcome = error instanceof HttpError ? classifyStatus(error.status) : "retry";
				if (outcome === "auth" && error instanceof HttpError) {
					await setState("authPaused", { at: now, status: error.status }, scope);
					await setState(
						"connection",
						{ state: "auth_error", checkedAt: now, status: error.status, message: "Check your key in Options." },
						scope,
					);
					return;
				}
				const message = errorMessage(error).slice(0, 200);
				const permanent = outcome === "permanent";
				const next = afterRetryableFailure(
					item,
					message,
					now,
					error instanceof HttpError ? parseRetryAfter(error.retryAfter, now) : null,
				);
				if (permanent) next.status = "failed";
				if (!(await putItem({ ...item, ...next, uncertain: permanent ? 0 : 1 }, version, true))) return;
				await updateHistory(
					id,
					{
						status: next.status === "failed" ? "error" : "unconfirmed",
						message: `${message} (attempt ${next.attempts})`,
					},
					scope,
				);
				if (!permanent) return;
			} finally {
				active = undefined;
			}
		}
	}
}
export async function retryNow(id?: string, expected?: string) {
	const scope = expected ?? destination(await getSettings());
	await requireActive(scope);
	await resetItems(scope, id);
	await flushOutbox();
}
function historyFor(item: OutboxItem) {
	return {
		id: item.historyId,
		at: item.createdAt,
		type: item.type,
		kind: item.type === "capture" ? item.envelope.kind : item.meta.kind,
		source: item.type === "capture" ? item.envelope.source : item.meta.source,
		pageType: item.type === "capture" ? item.envelope.pageType : undefined,
		url: item.type === "capture" ? item.envelope.pageUrl : (item.meta.originUrl ?? ""),
		label: item.label,
		status: "queued" as const,
	};
}
export async function enqueue(item: OutboxItem, version: number) {
	await requireActive(item.scope);
	if (!(await putItem(item, version))) throw new Error("Outbox cleared");
	await addHistory(historyFor(item), item.scope);
	await refreshSummary();
	void flushOutbox();
}

export async function refreshReceipts() {
	const settings = await getSettings(),
		scope = destination(settings);
	if (
		!scope ||
		settings.paused ||
		(await getState("authPaused", scope)) ||
		(await getState("rateLimit", scope)) > Date.now()
	)
		return;
	const ids = (await getState("history", scope))
		.filter((x) => x.canonicalId && ["accepted", "stored", "needs_review"].includes(x.status))
		.map((x) => x.id);
	if (!ids.length) return;
	const status = await getStatus(settings, ids);
	if (status.account !== settings.account || !status.capabilities.ordersRead || !status.capabilities.capturesWrite)
		return;
	await serialized(async () => {
		const history = await getState("history", scope);
		await setState(
			"history",
			history.map((h) => {
				const result = status.receipts.find((x) => x.requestId === h.id && x.canonicalId === h.canonicalId);
				return result ? { ...h, status: result.outcome, orderIds: result.orderIds, message: result.message } : h;
			}),
			scope,
		);
	});
}
