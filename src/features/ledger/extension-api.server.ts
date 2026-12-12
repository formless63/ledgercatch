/**
 * Machine API used by the browser extension (X-API-Key, API Platform keys).
 * Contract: src/shared/capture.ts.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { db } from "#/db";
import { user } from "#/db/schema";
import { env } from "#/env";
import {
	browserAccount,
	deliveryStatusForOwner,
	receiptForOwner,
	verifyBinding,
} from "#/features/ingress/enrichment/delivery.server";
import { hasRequiredPermissions } from "#/integrations/api-platform/permissions";
import { requireApiKey } from "#/integrations/api-platform/principal.server";
import {
	ApiHttpError,
	apiErrorResponse,
} from "#/integrations/api-platform/responses";
import { readMultipart } from "#/lib/multipart.server";
import {
	captureEnvelopeSchema,
	documentUploadMetaSchema,
	extensionStatusSchema,
	MAX_DOCUMENT_BYTES,
	orderLookupRequestSchema,
	orderLookupResponseSchema,
} from "#/shared/capture";
import { evidenceCountForOrder } from "./attachment-scope";
import { ingestCapture } from "./captures.server";
import { storeUploadedDocument } from "./documents.server";
import { orderAliases, orders } from "./schema";

const MAX_CAPTURE_BODY = 12 * 1024 * 1024;

async function readBounded(
	request: Request,
	maxBytes: number,
): Promise<Uint8Array> {
	const declared = request.headers.get("content-length");
	if (declared && Number(declared) > maxBytes)
		throw new ApiHttpError(
			413,
			"payload_too_large",
			"Request body is too large.",
		);
	const reader = request.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel().catch(() => {});
			throw new ApiHttpError(
				413,
				"payload_too_large",
				"Request body is too large.",
			);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
	const parsed = schema.safeParse(value);
	if (!parsed.success)
		throw new ApiHttpError(
			422,
			"validation_error",
			"Request body is invalid.",
			parsed.error.issues.slice(0, 20).map((issue) => ({
				path: issue.path.join("."),
				message: issue.message,
			})),
		);
	return parsed.data;
}

async function readJson<T>(
	request: Request,
	schema: z.ZodType<T>,
	maxBytes: number,
) {
	const bytes = await readBounded(request, maxBytes);
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new ApiHttpError(400, "bad_request", "Request body must be JSON.");
	}
	return validate(schema, value);
}

export function dashboardOrderUrl(orderId: string) {
	return `${env.APP_BASE_URL.replace(/\/$/, "")}/app/orders/${orderId}`;
}

export async function extensionStatusApi(request: Request) {
	try {
		const principal = await requireApiKey(request, {});
		const [owner] = await db
			.select({ name: user.name, email: user.email })
			.from(user)
			.where(eq(user.id, principal.userId));
		const capabilities = {
			capturesWrite: hasRequiredPermissions(principal.permissions, {
				captures: ["write"],
			}),
			ordersRead: hasRequiredPermissions(principal.permissions, {
				orders: ["read"],
			}),
		};
		const params = new URL(request.url).searchParams;
		const installation = params.get("installation");
		const valid = (value: string) =>
			/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
		const activity =
			installation &&
			valid(installation) &&
			capabilities.capturesWrite &&
			capabilities.ordersRead
				? await deliveryStatusForOwner(
						principal.userId,
						installation,
						(params.get("receipts") ?? "")
							.split(",")
							.filter(valid)
							.slice(0, 100),
					)
				: { receipts: [], lastAccepted: null };
		return Response.json(
			extensionStatusSchema.parse({
				account: browserAccount(principal.userId),
				capabilities,
				...activity,
				appName: env.APP_NAME,
				user: { name: owner?.name ?? "", email: owner?.email ?? "" },
				serverTime: new Date().toISOString(),
			}),
		);
	} catch (error) {
		return apiErrorResponse(error);
	}
}

export async function createCaptureApi(request: Request) {
	try {
		const principal = await requireApiKey(request, { captures: ["write"] });
		const envelope = await readJson(
			request,
			captureEnvelopeSchema,
			MAX_CAPTURE_BODY,
		);
		verifyBinding(principal.userId, envelope.client);
		const result = await ingestCapture(principal.userId, envelope);
		await receiptForOwner(
			principal.userId,
			envelope.client,
			envelope.captureId,
			{
				captureId: result.canonicalId,
				duplicate: result.status === "duplicate",
			},
			envelope.detail,
		);
		return Response.json(result, {
			status: result.status === "accepted" ? 201 : 200,
		});
	} catch (error) {
		return apiErrorResponse(error);
	}
}

export async function uploadDocumentApi(request: Request) {
	try {
		const principal = await requireApiKey(request, { captures: ["write"] });
		let form: FormData;
		try {
			form = await readMultipart(request, MAX_DOCUMENT_BYTES + 256 * 1024);
		} catch (error) {
			if (error instanceof ApiHttpError) throw error;
			throw new ApiHttpError(
				400,
				"bad_request",
				"Expected multipart/form-data.",
			);
		}
		const rawMeta = form.get("meta");
		const file = form.get("file");
		if (typeof rawMeta !== "string" || !(file instanceof Blob))
			throw new ApiHttpError(
				400,
				"bad_request",
				"Fields `meta` and `file` are required.",
			);
		let metaJson: unknown;
		try {
			metaJson = JSON.parse(rawMeta);
		} catch {
			throw new ApiHttpError(400, "bad_request", "`meta` must be JSON.");
		}
		const meta = validate(documentUploadMetaSchema, metaJson);
		verifyBinding(principal.userId, meta.client);
		if (file.size === 0 || file.size > MAX_DOCUMENT_BYTES)
			throw new ApiHttpError(
				413,
				"payload_too_large",
				"Document is empty or too large.",
			);
		const bytes = new Uint8Array(await file.arrayBuffer());
		const stored = await storeUploadedDocument(
			principal.userId,
			meta,
			bytes,
			file.type || "application/octet-stream",
		);
		await receiptForOwner(principal.userId, meta.client, meta.requestId, {
			documentId: stored.id,
			documentSource: meta.source,
			documentExternalOrderId: meta.externalOrderId,
			duplicate: stored.duplicate,
		});
		return Response.json(
			{
				requestId: meta.requestId,
				documentId: stored.id,
				duplicate: stored.duplicate,
				orderId: stored.orderId,
			},
			{ status: stored.duplicate ? 200 : 201 },
		);
	} catch (error) {
		return apiErrorResponse(error);
	}
}

export async function lookupOrdersApi(request: Request) {
	try {
		const principal = await requireApiKey(request, { orders: ["read"] });
		const body = await readJson(request, orderLookupRequestSchema, 64 * 1024);
		const ids = [...new Set(body.externalOrderIds)];
		const ownerId = principal.userId;
		const [direct, aliases] = ids.length
			? await Promise.all([
					db
						.select({
							id: orders.id,
							externalOrderId: orders.externalOrderId,
							proof: evidenceCountForOrder(ownerId),
						})
						.from(orders)
						.where(
							and(
								eq(orders.ownerId, ownerId),
								eq(orders.source, body.source),
								inArray(orders.externalOrderId, ids),
							),
						),
					db
						.select({
							id: orders.id,
							externalOrderId: orderAliases.externalOrderId,
							proof: evidenceCountForOrder(ownerId),
						})
						.from(orderAliases)
						.innerJoin(orders, eq(orders.id, orderAliases.orderId))
						.where(
							and(
								eq(orders.ownerId, ownerId),
								eq(orderAliases.ownerId, ownerId),
								eq(orderAliases.source, body.source),
								inArray(orderAliases.externalOrderId, ids),
							),
						),
				])
			: [[], []];
		const rows = [...direct, ...aliases];
		return Response.json(
			orderLookupResponseSchema.parse({
				orders: rows.map((row) => ({
					externalOrderId: row.externalOrderId,
					orderId: row.id,
					hasInvoice: row.proof > 0,
					dashboardUrl: dashboardOrderUrl(row.id),
				})),
			}),
		);
	} catch (error) {
		return apiErrorResponse(error);
	}
}
