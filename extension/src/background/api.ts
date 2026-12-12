/** HTTP client for the user's server. Runs in the service worker. */
import {
	type CaptureEnvelope,
	type EnrichmentNextResponse,
	type EnrichmentResultRequest,
	enrichmentNextResponseSchema,
	enrichmentResultRequestSchema,
	type DocumentUploadMeta,
	type ExtensionStatus,
	type OrderLookupResponse,
	captureResponseSchema,
	documentUploadResponseSchema,
	enrichmentResultResponseSchema,
	extensionStatusSchema,
	orderLookupRequestSchema,
	orderLookupResponseSchema,
} from "@app/shared/capture";
import { destination, type Settings } from "@/lib/settings";
import { errorMessage, normalizeServerUrl } from "@/lib/util";

import { getState, setState } from "@/lib/state";
import { parseRetryAfter } from "@/lib/outbox-policy";
const REQUEST_TIMEOUT_MS = 60_000;

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly retryAfter: string | null = null,
	) {
		super(message);
		this.name = "HttpError";
	}
}

/** Network-level failure (DNS, refused, CORS, timeout). Always retryable. */
export class NetworkError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NetworkError";
	}
}

async function request(settings: Settings, path: string, init: RequestInit): Promise<Response> {
	if (!settings.serverUrl || !settings.apiKey) throw new HttpError(0, "Server URL or API key not configured");
	if (!normalizeServerUrl(settings.serverUrl))
		throw new HttpError(0, "Use HTTPS for a remote server; HTTP is allowed only on loopback");
	const scope = destination(settings);
	if (scope && (await getState("rateLimit", scope)) > Date.now())
		throw new HttpError(429, "Waiting for server rate limit");
	const headers = new Headers(init.headers);
	headers.set("X-API-Key", settings.apiKey);
	headers.set("Accept", "application/json");
	let res: Response;
	try {
		res = await fetch(`${settings.serverUrl}${path}`, {
			...init,
			headers,
			credentials: "omit",
			redirect: "error",
			cache: "no-store",
			signal: init.signal
				? AbortSignal.any([init.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
				: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (err) {
		throw new NetworkError(errorMessage(err));
	}
	if (!res.ok) {
		const retry = res.headers.get("retry-after");
		if (res.status === 429 && scope)
			await setState("rateLimit", Date.now() + Math.max(1000, parseRetryAfter(retry, Date.now()) ?? 60000), scope);
		throw new HttpError(
			res.status,
			`HTTP ${res.status} • ${res.status === 413 ? "Payload too large" : res.status === 422 ? "Invalid upload. Inspect and retry" : "Request rejected"}`,
			retry,
		);
	}
	return res;
}

async function json(res: Response): Promise<unknown> {
	try {
		return (await res.json()) as unknown;
	} catch {
		throw new HttpError(res.status, "Server returned invalid JSON");
	}
}

export async function getStatus(settings: Settings, ids: string[] = []): Promise<ExtensionStatus> {
	const query = new URLSearchParams({ installation: settings.installation, receipts: ids.join(",") });
	const res = await request(settings, "/api/v1/extension/status?" + query, { method: "GET" });
	const parsed = extensionStatusSchema.safeParse(await json(res));
	if (!parsed.success) throw new HttpError(res.status, "Unexpected status response (is this the right server?)");
	return parsed.data;
}

export async function postCapture(settings: Settings, envelope: CaptureEnvelope, signal?: AbortSignal) {
	const res = await request(settings, "/api/v1/captures", {
		method: "POST",
		signal,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(envelope),
	});
	const receipt = captureResponseSchema.safeParse(await json(res));
	if (
		!receipt.success ||
		receipt.data.captureId !== envelope.captureId ||
		(receipt.data.status === "accepted" && receipt.data.canonicalId !== envelope.captureId)
	)
		throw new NetworkError("Unconfirmed capture receipt. Check server version or proxy.");
	return receipt.data;
}
export async function postDocument(settings: Settings, meta: DocumentUploadMeta, file: Blob, signal?: AbortSignal) {
	const form = new FormData();
	form.set("meta", JSON.stringify(meta));
	form.set("file", file, meta.fileName);
	const res = await request(settings, "/api/v1/documents", { method: "POST", body: form, signal });
	const receipt = documentUploadResponseSchema.safeParse(await json(res));
	if (!receipt.success || !meta.requestId || receipt.data.requestId !== meta.requestId)
		throw new NetworkError("Unconfirmed document receipt. Check server version or proxy.");
	return receipt.data;
}

export async function lookupOrders(
	settings: Settings,
	input: { source: CaptureEnvelope["source"]; externalOrderIds: string[] },
): Promise<OrderLookupResponse> {
	const body = orderLookupRequestSchema.parse(input);
	const res = await request(settings, "/api/v1/orders/lookup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const parsed = orderLookupResponseSchema.safeParse(await json(res));
	if (!parsed.success) throw new HttpError(res.status, "Unexpected lookup response");
	return parsed.data;
}

/** Claim up to `limit` enrichment tasks (`limit=0` only returns the pending count). */
export async function nextEnrichmentTasks(
	settings: Settings,
	limit: number,
	skipSources: readonly string[] = [],
): Promise<EnrichmentNextResponse> {
	const params = new URLSearchParams({ protocol: "2", limit: String(Math.max(0, Math.floor(limit))) });
	if (skipSources.length) params.set("skipSources", skipSources.join(","));
	const res = await request(settings, `/api/v1/enrichment/next?${params}`, {
		method: "GET",
	});
	const parsed = enrichmentNextResponseSchema.safeParse(await json(res));
	if (!parsed.success) throw new HttpError(res.status, "Unexpected enrichment response");
	return parsed.data;
}

export async function reportEnrichmentResult(
	settings: Settings,
	taskId: string,
	result: EnrichmentResultRequest,
): Promise<void> {
	const body = enrichmentResultRequestSchema.parse(result);
	const response = await request(settings, `/api/v1/enrichment/${encodeURIComponent(taskId)}/result`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const receipt = enrichmentResultResponseSchema.safeParse(await json(response));
	if (!receipt.success || receipt.data.id !== taskId || receipt.data.status !== result.status)
		throw new NetworkError("Unconfirmed detail result");
}
