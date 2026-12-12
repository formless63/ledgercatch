/**
 * Opt-in auto-detection of storefront order pages on other sites.
 *
 * The detector content script (`order-detector.content.ts`) is never in the
 * manifest. It is registered with `scripting.registerContentScripts` only
 * while the setting is on AND the optional all-sites host permission is
 * granted, and unregistered otherwise.
 */
import { browser } from "wxt/browser";
import type { CaptureDraft } from "@/lib/envelope";
import type { SubmitOutcome } from "@/lib/messaging";
import { ALL_SITES_PATTERNS, detectorExcludeMatches, isExcludedUrl } from "@/lib/order-detector";
import { destination, getSettings, isConfigured, saveSettings } from "@/lib/settings";

import { ingestCapture } from "./ingest";

export const DETECTOR_SCRIPT_ID = "ledgercatch-order-detector";
/** WXT output path of `entrypoints/order-detector.content.ts`. */
export const DETECTOR_SCRIPT_FILE = "content-scripts/order-detector.js";

export function hasAllSitesPermission(): Promise<boolean> {
	return browser.permissions.contains({ origins: ALL_SITES_PATTERNS }).catch(() => false);
}

/** Register / update / unregister the detector to match settings + permission. */
export async function syncDetector(): Promise<void> {
	const settings = await getSettings();
	const granted = await hasAllSitesPermission();
	const want =
		!settings.paused && settings.autoDetectOrders && settings.passiveCapture && isConfigured(settings) && granted;
	let existing: { id: string }[] = [];
	try {
		existing = await browser.scripting.getRegisteredContentScripts({ ids: [DETECTOR_SCRIPT_ID] });
	} catch {
		existing = [];
	}
	try {
		if (!want) {
			if (existing.length > 0) await browser.scripting.unregisterContentScripts({ ids: [DETECTOR_SCRIPT_ID] });
			return;
		}
		const script = {
			id: DETECTOR_SCRIPT_ID,
			js: [DETECTOR_SCRIPT_FILE],
			matches: ALL_SITES_PATTERNS,
			excludeMatches: detectorExcludeMatches(settings.serverUrl),
			runAt: "document_idle" as const,
			allFrames: false,
			persistAcrossSessions: true,
		};
		if (existing.length > 0) await browser.scripting.updateContentScripts([script]);
		else await browser.scripting.registerContentScripts([script]);
	} catch (err) {
		console.warn("[ledgercatch] detector registration failed:", err);
	}
}

/** The user revoked the all-sites permission: turn the feature off. */
export async function onPermissionsRemoved(): Promise<void> {
	const settings = await getSettings();
	if (settings.autoDetectOrders && !(await hasAllSitesPermission())) {
		await saveSettings({ autoDetectOrders: false });
	}
	await syncDetector();
}

export async function ingestDetected(draft: CaptureDraft): Promise<SubmitOutcome> {
	const settings = await getSettings();
	if (!isConfigured(settings)) return { status: "skipped", reason: "unconfigured" };
	if (!settings.autoDetectOrders || !settings.passiveCapture) return { status: "skipped", reason: "disabled" };
	if (
		draft.source !== "generic" ||
		draft.trigger !== "passive" ||
		draft.kind !== "html_snapshot" ||
		(draft.pageType !== "order_confirmation" && draft.pageType !== "order_detail")
	) {
		return { status: "invalid", error: "unexpected auto-detected capture" };
	}
	if (isExcludedUrl(draft.pageUrl, settings.serverUrl)) return { status: "skipped", reason: "disabled" };
	return ingestCapture(draft, { scope: destination(settings) });
}
