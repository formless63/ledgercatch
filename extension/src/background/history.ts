import { destination, getSettings } from "@/lib/settings";
/** Recent-activity log + counters shown in the popup (chrome.storage.local). */
import { browser } from "wxt/browser";
import { HISTORY_LIMIT, type HistoryEntry, type StateShape, getState, setState } from "@/lib/state";
import { localDay } from "@/lib/util";
import { counts } from "./outbox";

/** Serialize read-modify-write cycles on storage keys within this worker. */
let chain: Promise<unknown> = Promise.resolve();
export function serialized<T>(fn: () => Promise<T>): Promise<T> {
	const next = chain.then(fn, fn);
	chain = next.catch(() => undefined);
	return next;
}

export function addHistory(entry: HistoryEntry, scope: string): Promise<void> {
	return serialized(async () => {
		const history = await getState("history", scope);
		await setState("history", [entry, ...history.filter((h) => h.id !== entry.id)].slice(0, HISTORY_LIMIT), scope);
	});
}

export function updateHistory(id: string, patch: Partial<HistoryEntry>, scope: string): Promise<void> {
	return serialized(async () => {
		const history = await getState("history", scope);
		const idx = history.findIndex((h) => h.id === id);
		if (idx < 0) return;
		const next = [...history];
		next[idx] = { ...next[idx], ...patch } as HistoryEntry;
		await setState("history", next, scope);
	});
}

export function bumpSentToday(scope: string): Promise<void> {
	return serialized(async () => {
		const today = localDay(Date.now());
		const stats = await getState("stats", scope);
		await setState(
			"stats",
			stats.day === today ? { day: today, sent: stats.sent + 1 } : { day: today, sent: 1 },
			scope,
		);
	});
}

const BADGE_COLORS = { pending: "#38BDF8", error: "#EF4444", auth: "#F59E0B" } as const;

/** Recompute the outbox summary and the toolbar badge. */
export async function refreshSummary(): Promise<StateShape["outboxSummary"]> {
	const settings = await getSettings();
	const scope = destination(settings);
	const { pending, failed, ...rest } = await counts(scope);
	const summary = { pending, failed, ...rest, updatedAt: Date.now() };
	await setState("outboxSummary", summary, scope);
	const paused = await getState("authPaused", scope);
	let text = "";
	let color: string = BADGE_COLORS.pending;
	if (settings.recorderMode) {
		text = "REC";
		color = BADGE_COLORS.error;
	} else if (settings.paused) {
		text = "Ⅱ";
		color = BADGE_COLORS.auth;
	} else if (paused) {
		text = "!";
		color = BADGE_COLORS.auth;
	} else if (failed > 0) {
		text = String(failed > 99 ? "99+" : failed);
		color = BADGE_COLORS.error;
	} else if (pending > 0) {
		text = String(pending > 99 ? "99+" : pending);
	}
	try {
		await browser.action.setBadgeText({ text });
		await browser.action.setBadgeBackgroundColor({ color });
		await browser.action.setBadgeTextColor?.({ color: "#0B0F17" });
	} catch {
		/* badge API unavailable */
	}
	return summary;
}
