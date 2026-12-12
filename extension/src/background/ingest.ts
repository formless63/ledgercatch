/** Turn drafts from content scripts / popup into validated outbox items. */

import type { DocumentUploadMeta } from "@app/shared/capture";
import { documentUploadMetaSchema } from "@app/shared/capture";
import { formatCaptureTimestamp } from "@app/shared/capture-time";
import { buildFingerprint, extensionVersion } from "@/lib/app";
import { isRecentDuplicate, rememberHash } from "@/lib/dedupe";
import { buildEnvelope, type CaptureDraft, dedupeMaterial } from "@/lib/envelope";
import type { SubmitOutcome } from "@/lib/messaging";
import { destination, getSettings, isConfigured, requireActive } from "@/lib/settings";
import { getState, setState } from "@/lib/state";
import { STORE_LABELS } from "@/lib/stores";
import { sha256Hex } from "@/lib/util";
import { enqueue } from "./flusher";
import { addHistory } from "./history";
import { evidenceUrl, minimizeHtml } from "@/lib/html";
import { generation } from "./outbox";
import { rememberMouserInvoiceOrders } from "./mouser-invoices";

const KIND_LABEL = { api_json: "API JSON", html_snapshot: "HTML snapshot", page_text: "Page text" } as const;

let chain: Promise<unknown> = Promise.resolve();
export function ingestCapture(
	draft: CaptureDraft,
	context?: { scope: string; detail?: { id: string; lease: string }; version?: number },
): Promise<SubmitOutcome> {
	const settings = getSettings();
	const run = chain.then(async () => capture(draft, await settings, context));
	chain = run.catch(() => {});
	return run;
}
async function capture(
	draft: CaptureDraft,
	settings: Awaited<ReturnType<typeof getSettings>>,
	context?: { scope: string; detail?: { id: string; lease: string }; version?: number },
): Promise<SubmitOutcome> {
	const scope = destination(settings);
	if (!scope) return { status: "skipped", reason: "unconfigured" };
	if (settings.paused || (context && context.scope !== scope)) return { status: "skipped", reason: "disabled" };
	const version = context?.version ?? (await generation(scope));
	const payload = draft.payload;
	draft = {
		...draft,
		pageUrl: evidenceUrl(draft.pageUrl),
		payload:
			payload.type === "json"
				? { ...payload, requestUrl: evidenceUrl(payload.requestUrl) }
				: payload.type === "html"
					? { ...payload, html: minimizeHtml(payload.html) }
					: { ...payload, html: payload.html ? minimizeHtml(payload.html) : undefined },
	};

	const passive = draft.trigger === "passive";
	if (passive) {
		if (!isConfigured(settings)) return { status: "skipped", reason: "unconfigured" };
		if (!settings.passiveCapture) return { status: "skipped", reason: "disabled" };
		// Passive "generic" captures only come from the opt-in auto-detector.
		if (draft.source === "generic" ? !settings.autoDetectOrders : !settings.stores[draft.source]) {
			return { status: "skipped", reason: "disabled" };
		}
	}

	const captureId = crypto.randomUUID();
	const built = buildEnvelope(draft, {
		captureId,
		capturedAt: formatCaptureTimestamp(),
		extensionVersion: extensionVersion(),
	});
	if (!built.ok) {
		await addHistory(
			{
				id: captureId,
				at: Date.now(),
				type: "capture",
				kind: draft.kind,
				source: draft.source,
				pageType: draft.pageType,
				url: draft.pageUrl.slice(0, 500),
				label: `${STORE_LABELS[draft.source]} ${KIND_LABEL[draft.kind]}`,
				status: "error",
				message: `invalid capture: ${built.error.slice(0, 250)}`,
			},
			scope,
		);
		return { status: "invalid", error: built.error };
	}

	if (draft.source === "mouser" && draft.payload.type === "json")
		await rememberMouserInvoiceOrders(draft.payload.body, scope);

	const env = built.envelope;
	const generic = passive && env.source === "generic" && env.payload.type === "html";
	const material =
		generic && env.payload.type === "html"
			? new URL(env.pageUrl).origin +
				"|" +
				(env.orderIdHints.length === 1 ? env.orderIdHints[0] : env.payload.html.replace(/\s+/g, " ").trim())
			: dedupeMaterial(draft);
	const hash = passive ? await sha256Hex(material) : null;
	if (
		hash &&
		isRecentDuplicate(await getState("recentHashes", scope), hash, Date.now(), generic ? 5 * 60000 : undefined)
	)
		return { status: "skipped", reason: "duplicate" };
	env.client = {
		account: settings.account,
		installation: settings.installation,
		build: buildFingerprint,
		recorder: settings.recorderMode,
	};
	env.detail = context?.detail;
	await enqueue(
		{
			type: "capture",
			scope,
			uncertain: 0,
			id: captureId,
			historyId: captureId,
			createdAt: Date.now(),
			attempts: 0,
			nextAttemptAt: 0,
			status: "pending",
			envelope: env,
			label: `${STORE_LABELS[env.source]} ${KIND_LABEL[env.kind]} · ${env.pageType.replace("_", " ")}`,
		},
		version,
	);
	if (hash)
		await setState("recentHashes", rememberHash(await getState("recentHashes", scope), hash, Date.now()), scope);
	return { status: "queued", captureId };
}

export async function ingestDocument(input: {
	scope?: string;
	version?: number;
	meta: DocumentUploadMeta;
	file: Blob;
	label: string;
}): Promise<string> {
	const scope = input.scope ?? destination(await getSettings());
	const settings = await requireActive(scope);
	const version = input.version ?? (await generation(scope));
	const meta = documentUploadMetaSchema.parse({
		...input.meta,
		originUrl: input.meta.originUrl ? evidenceUrl(input.meta.originUrl) : undefined,
		client: {
			account: settings.account,
			installation: settings.installation,
			build: buildFingerprint,
			recorder: settings.recorderMode,
		},
	});
	const id = crypto.randomUUID();
	await enqueue(
		{
			type: "document",
			scope,
			uncertain: 0,
			id,
			historyId: id,
			createdAt: Date.now(),
			attempts: 0,
			nextAttemptAt: 0,
			status: "pending",
			meta: { ...meta, requestId: id },
			file: input.file,
			label: `${STORE_LABELS[meta.source]} ${meta.kind} · ${meta.fileName}`,
		},
		version,
	);
	return id;
}
