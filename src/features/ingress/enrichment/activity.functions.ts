import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { storeIdSchema } from "#/shared/capture";

export const extensionActivity = createServerFn({ method: "GET" })
	.inputValidator(z.object({ installation: z.string().uuid().optional() }))
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { extensionActivityForOwner } = await import("./activity.server");
		return extensionActivityForOwner(
			(await requireUser()).id,
			data.installation,
		);
	});
export const retryCause = createServerFn({ method: "POST" })
	.inputValidator(
		z.object({ source: storeIdSchema, action: z.string().max(80) }),
	)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { retryCauseForOwner } = await import("./activity.server");
		return retryCauseForOwner(
			(await requireUser()).id,
			data.source,
			data.action,
		);
	});
