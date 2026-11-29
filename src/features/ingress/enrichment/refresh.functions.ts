import { createServerFn } from "@tanstack/react-start";
import { idInput } from "#/features/ledger/inputs";

export const refreshOrderDetails = createServerFn({ method: "POST" })
	.inputValidator(idInput)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { refreshOrderDetailsForOwner } = await import("./refresh.server");
		return refreshOrderDetailsForOwner((await requireUser()).id, data.id);
	});
