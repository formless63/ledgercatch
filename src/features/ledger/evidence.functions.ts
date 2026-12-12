import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
export const existingDocuments = createServerFn({ method: "GET" })
	.inputValidator(
		z.object({ orderId: z.string().uuid(), q: z.string().max(200) }),
	)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { existingDocumentsForOwner } = await import("./evidence.server");
		return existingDocumentsForOwner(
			(await requireUser()).id,
			data.orderId,
			data.q,
		);
	});
export const markEvidence = createServerFn({ method: "POST" })
	.inputValidator(
		z.object({
			orderId: z.string().uuid(),
			reason: z.string().trim().min(1).max(500).nullable(),
		}),
	)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { markEvidenceForOwner } = await import("./evidence.server");
		return markEvidenceForOwner(
			(await requireUser()).id,
			data.orderId,
			data.reason,
		);
	});
