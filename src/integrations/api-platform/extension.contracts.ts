/**
 * OpenAPI contracts for the browser-extension machine API. Handlers live in
 * src/features/ledger/extension-api.server.ts; payload schemas are shared with
 * the extension through src/shared/capture.ts.
 */
import { z } from "zod";
import {
	captureEnvelopeSchema,
	captureResponseSchema,
	documentUploadMetaSchema,
	documentUploadResponseSchema,
	enrichmentNextResponseSchema,
	enrichmentResultRequestSchema,
	enrichmentResultResponseSchema,
	extensionStatusSchema,
	orderLookupRequestSchema,
	orderLookupResponseSchema,
} from "#/shared/capture";
import { type ApiOperation, defineApiOperation } from "./contracts";
import { apiErrorSchema } from "./responses";

export const apiTags = [
	{ name: "Extension", description: "Browser extension connection checks." },
	{ name: "Captures", description: "Raw order captures and documents." },
	{ name: "Orders", description: "Tracked order lookups." },
];

const authErrors = {
	401: { description: "Missing or invalid API key", schema: apiErrorSchema },
	403: {
		description: "Insufficient API-key permissions",
		schema: apiErrorSchema,
	},
	429: { description: "API-key rate limit exceeded", schema: apiErrorSchema },
	500: { description: "Unexpected server failure", schema: apiErrorSchema },
} as const;

const bodyErrors = {
	400: { description: "Malformed request", schema: apiErrorSchema },
	413: { description: "Request body is too large", schema: apiErrorSchema },
	409: { description: "Upload identity conflict", schema: apiErrorSchema },
	422: { description: "Request validation failed", schema: apiErrorSchema },
} as const;

export const documentUploadFormSchema = z
	.object({
		meta: z.string().meta({
			description: "JSON-encoded document metadata.",
			contentMediaType: "application/json",
			contentSchema: documentUploadMetaSchema,
		}),
		file: z.string().meta({
			description: "Document binary (PDF or image), up to 25 MiB.",
			contentMediaType: "application/octet-stream",
		}),
	})
	.meta({ id: "DocumentUploadForm" });

export { documentUploadResponseSchema };
export const extensionStatusOperation = defineApiOperation({
	method: "GET",
	path: "/api/v1/extension/status",
	operationId: "getExtensionStatus",
	summary: "Check the extension connection",
	description:
		"Returns account and capabilities. Pass installation (UUID) and optional comma-separated receipt request ids (up to 100). Only paired permissions return receipts.",
	tags: ["Extension"],
	machineAuth: true,
	queryParams: z.object({
		installation: z.string().uuid().optional(),
		receipts: z.string().optional(),
	}),
	permissions: {},
	responses: {
		200: { description: "Key is valid", schema: extensionStatusSchema },
		...authErrors,
	},
});

export const createCaptureOperation = defineApiOperation({
	method: "POST",
	path: "/api/v1/captures",
	operationId: "createCapture",
	summary: "Submit a raw capture",
	description:
		"Stores an immutable raw capture and queues parsing. Idempotent by captureId and content hash.",
	tags: ["Captures"],
	requestBody: captureEnvelopeSchema,
	machineAuth: true,
	permissions: { captures: ["write"] },
	responses: {
		200: {
			description: "Duplicate capture (already stored)",
			schema: captureResponseSchema,
		},
		201: { description: "Capture accepted", schema: captureResponseSchema },
		...bodyErrors,
		...authErrors,
	},
});

export const uploadDocumentOperation = defineApiOperation({
	method: "POST",
	path: "/api/v1/documents",
	operationId: "uploadDocument",
	summary: "Upload an order document",
	description:
		"Multipart upload (`meta` JSON + `file`). Links to an order by source and externalOrderId when possible; deduplicated by content hash.",
	tags: ["Captures"],
	requestBody: documentUploadFormSchema,
	requestContentType: "multipart/form-data",
	machineAuth: true,
	permissions: { captures: ["write"] },
	responses: {
		200: {
			description: "Duplicate document (already stored)",
			schema: documentUploadResponseSchema,
		},
		201: {
			description: "Document stored",
			schema: documentUploadResponseSchema,
		},
		...bodyErrors,
		...authErrors,
	},
});

export const lookupOrdersOperation = defineApiOperation({
	method: "POST",
	path: "/api/v1/orders/lookup",
	operationId: "lookupOrders",
	summary: "Look up tracked store orders",
	description:
		"Returns which store order IDs are already tracked and whether they have an invoice or receipt.",
	tags: ["Orders"],
	requestBody: orderLookupRequestSchema,
	machineAuth: true,
	permissions: { orders: ["read"] },
	responses: {
		200: { description: "Tracked orders", schema: orderLookupResponseSchema },
		...bodyErrors,
		...authErrors,
	},
});

export const apiOperations: ApiOperation[] = [
	defineApiOperation({
		operationId: "claimDetailRequests",
		method: "GET",
		path: "/api/v1/enrichment/next",
		summary: "Claim detail requests with expiring leases",
		description:
			"Returns pending tasks for eligible stores. Protocol 2 includes a per-attempt lease. Use limit 0 for counts only.",
		machineAuth: true,
		tags: ["Extension"],
		permissions: { orders: ["read"], captures: ["write"] },
		queryParams: z.object({
			protocol: z.literal("2"),
			limit: z.string().optional(),
			skipSources: z.string().optional(),
		}),
		responses: {
			200: {
				description: "Eligible tasks and remaining count",
				schema: enrichmentNextResponseSchema,
			},
			...authErrors,
			...bodyErrors,
		},
	}),
	defineApiOperation({
		operationId: "reportDetailFailure",
		method: "POST",
		path: "/api/v1/enrichment/{id}/result",
		summary: "Report a failed, skipped or deferred detail request",
		description:
			"Success is determined by parsing a capture with this lease. Client completion is rejected.",
		pathParams: z.object({ id: z.string().uuid() }),
		requestBody: enrichmentResultRequestSchema,
		machineAuth: true,
		tags: ["Extension"],
		permissions: { orders: ["read"], captures: ["write"] },
		responses: {
			200: {
				description: "Result recorded",
				schema: enrichmentResultResponseSchema,
			},
			404: { description: "Request not found", schema: apiErrorSchema },
			...bodyErrors,
			...authErrors,
		},
	}),
	extensionStatusOperation,
	createCaptureOperation,
	uploadDocumentOperation,
	lookupOrdersOperation,
];
