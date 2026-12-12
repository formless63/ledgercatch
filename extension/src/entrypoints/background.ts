import { type Browser, browser } from "wxt/browser";
import { defineBackground } from "wxt/utils/define-background";
import { getStatus, lookupOrders } from "@/background/api";
import { ingestDetected, onPermissionsRemoved, syncDetector } from "@/background/detector";
import { refreshEnrichmentCount, runEnrichment } from "@/background/enrichment";
import { FLUSH_ALARM, cancelRun, refreshReceipts, flushOutbox, retryNow } from "@/background/flusher";
import { refreshSummary, serialized } from "@/background/history";
import { ingestCapture, ingestDocument } from "@/background/ingest";
import { runInvoiceJob, saveVisitedMouserInvoice } from "@/background/invoices";
import { clearMouserInvoiceOrders } from "@/background/mouser-invoices";
import { clearItems, getItem } from "@/background/outbox";
import { ENRICH_ALARM, ENRICH_PERIOD_MINUTES } from "@/lib/enrichment";
import {
	ENRICHMENT_DIAGNOSTIC_ALARM,
	clearEnrichmentDiagnostic,
	readEnrichmentDiagnostic,
} from "@/lib/enrichment-diagnostics";
import { type BackgroundHandlers, isBackgroundMessage, type Result } from "@/lib/messaging";
import { destination, getSettings, isConfigured, saveSettings, requireActive } from "@/lib/settings";
import { getState, setState } from "@/lib/state";
import { base64ToBytes, errorMessage, normalizeServerUrl } from "@/lib/util";

const handlers: BackgroundHandlers = {
	"capture/submit": (draft) => ingestCapture(draft),

	"capture/detected": (draft) => ingestDetected(draft),

	"document/submit": async ({ meta, base64, contentType }) => {
		const id = await ingestDocument({
			meta,
			file: new Blob([base64ToBytes(base64)], { type: contentType || "application/octet-stream" }),
			label: meta.fileName,
		});
		return { queued: true, id };
	},

	"outbox/retry": async (data) => {
		await retryNow(data?.id, data?.scope);
		return { flushed: true };
	},
	"outbox/refresh": async () => {
		await refreshReceipts();
		return null;
	},
	"outbox/inspect": async ({ id, scope: expected }) => {
		const scope = destination(await getSettings());
		const item = await getItem(id);
		if (!scope || expected !== scope || item?.scope !== scope || destination(await getSettings()) !== scope)
			throw new Error("Upload no longer queued");
		return JSON.stringify(
			item.type === "capture" ? item.envelope : { ...item.meta, bytes: item.file.size },
			null,
			2,
		).slice(0, 20000);
	},
	"outbox/legacy": async () => {
		const ids = await clearItems("legacy");
		await refreshSummary();
		return ids.length;
	},
	"outbox/clear": async ({ history }) => {
		const scope = destination(await getSettings());
		const sent = cancelRun(scope);
		const ids = await clearItems(scope);
		await setState(
			"history",
			history
				? []
				: (await getState("history", scope)).map((h) =>
						ids.includes(h.id)
							? {
									...h,
									status: "skipped" as const,
									message: h.id === sent ? "Already transmitted • verify on server" : "Cancelled locally",
								}
							: h,
					),
			scope,
		);
		await serialized(async () => {
			await setState("recentHashes", {}, scope);
			await setState("invoiceJob", null, scope);
			if (history) {
				await setState("stats", { day: "", sent: 0 }, scope);
				await clearMouserInvoiceOrders(scope);
			}
		});
		await refreshSummary();
		return { removed: ids.length, transmitted: Boolean(sent) };
	},
	"connection/test": async (input) => {
		const previous = await getSettings();
		const serverUrl = normalizeServerUrl(input.serverUrl);
		if (!serverUrl) throw new Error("Invalid server URL");
		const proposed = { ...previous, serverUrl, apiKey: input.apiKey.trim(), account: "", installation: "" };
		const status = await getStatus(proposed);
		if (!status.capabilities.capturesWrite || !status.capabilities.ordersRead)
			throw new Error("Key requires captures:write and orders:read. Connection unchanged.");
		proposed.account = status.account;
		const key = "installation:" + JSON.stringify([serverUrl, status.account]);
		const stored = (await browser.storage.local.get(key))[key];
		const installation = typeof stored === "string" ? stored : crypto.randomUUID();
		await browser.storage.local.set({ [key]: installation });
		const scope = destination({ ...proposed, installation });
		cancelRun(destination(previous));
		const changed = scope !== destination(previous);
		if (changed) await clearEnrichmentDiagnostic();
		await saveSettings({
			serverUrl,
			apiKey: proposed.apiKey,
			account: status.account,
			installation,
			...(changed ? { recorderMode: false, recorderUntil: 0, backgroundStores: {}, autoDetectOrders: false } : {}),
		});
		await setState("authPaused", null, scope);
		await setState(
			"connection",
			{
				state: "ok",
				checkedAt: Date.now(),
				userName: status.user.name,
				userEmail: status.user.email,
				serverAppName: status.appName,
			},
			scope,
		);
		await refreshSummary();
		await syncDetector();
		void flushOutbox();
		return status;
	},
	"orders/lookup": async (input) => lookupOrders(await requireActive(destination(await getSettings())), input),
	"invoices/save": async ({ tabId, source, pageUrl, candidates, scope }) => ({
		jobId: await runInvoiceJob(tabId, source, pageUrl, candidates, scope),
	}),

	"enrichment/run": () => runEnrichment("manual"),

	"enrichment/refresh": () => refreshEnrichmentCount(),

	"settings/changed": async () => {
		const settings = await getSettings();
		if (settings.paused) cancelRun(destination(settings));
		if (settings.recorderMode) await browser.alarms.create("recorder-end", { when: settings.recorderUntil });
		else await clearEnrichmentDiagnostic();
		if (!isConfigured(settings)) await setState("connection", { state: "unconfigured" });
		await refreshSummary();
		await syncDetector();
		void flushOutbox();
		return null;
	},
};

function dispatch(message: unknown, sender: Browser.runtime.MessageSender): Promise<unknown> | null {
	if (!isBackgroundMessage(message)) return null;
	if (
		sender.tab &&
		!sender.url?.startsWith(browser.runtime.getURL("/")) &&
		!["capture/submit", "capture/detected"].includes(message.type)
	)
		return null;
	const handler = handlers[message.type] as
		((data: unknown, s: Browser.runtime.MessageSender) => Promise<unknown>) | undefined;
	if (!handler) return null;
	return handler(message.data, sender);
}

export default defineBackground({
	type: "module",
	main() {
		browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
			const pending = dispatch(message, sender);
			if (!pending) return false;
			pending.then(
				(data) => sendResponse({ ok: true, data } satisfies Result<unknown>),
				(err: unknown) => sendResponse({ ok: false, error: errorMessage(err) } satisfies Result<unknown>),
			);
			return true; // keep the channel open for the async response
		});

		browser.tabs.onUpdated.addListener((tabId, info, tab) => {
			if (info.status === "complete" && tab.url)
				void saveVisitedMouserInvoice(tabId, tab.url).catch((err) => {
					console.debug("[ledgercatch] PDF invoice capture failed:", errorMessage(err));
				});
		});

		browser.alarms.onAlarm.addListener((alarm) => {
			if (alarm.name === FLUSH_ALARM)
				void flushOutbox()
					.then(refreshReceipts)
					.catch(() => {});
			if (alarm.name === "recorder-end")
				void getSettings().then(async (s) => {
					if (!s.recorderMode) {
						await saveSettings({ recorderMode: false });
						await clearEnrichmentDiagnostic();
						await refreshSummary();
					}
				});
			if (alarm.name === ENRICH_ALARM) void runEnrichment("alarm").catch(() => {});
			if (alarm.name === ENRICHMENT_DIAGNOSTIC_ALARM) void readEnrichmentDiagnostic().catch(() => {});
		});

		const ensureAlarm = async () => {
			const existing = await browser.alarms.get(FLUSH_ALARM);
			if (!existing) await browser.alarms.create(FLUSH_ALARM, { periodInMinutes: 1, delayInMinutes: 1 });
			if (!(await browser.alarms.get(ENRICH_ALARM)))
				await browser.alarms.create(ENRICH_ALARM, { periodInMinutes: ENRICH_PERIOD_MINUTES, delayInMinutes: 2 });
		};

		browser.permissions.onAdded.addListener(() => {
			void syncDetector();
		});
		browser.permissions.onRemoved.addListener(() => {
			void onPermissionsRemoved();
		});

		browser.runtime.onInstalled.addListener((details) => {
			void ensureAlarm();
			void refreshSummary();
			// Updates replace the script file; re-register so the detector follows.
			void syncDetector();
			if (details.reason === "install") void browser.runtime.openOptionsPage();
		});
		browser.runtime.onStartup.addListener(() => {
			void ensureAlarm();
			void syncDetector();
			void flushOutbox();
		});

		void ensureAlarm();
		void (async () => {
			const settings = await getSettings();
			if (!isConfigured(settings)) await setState("connection", { state: "unconfigured" });
			await refreshSummary();
			// A worker killed mid-run leaves the flag set; this is a fresh worker.
			const enrichment = await getState("enrichment");
			if (enrichment.running) await setState("enrichment", { ...enrichment, running: false });
		})();
	},
});
