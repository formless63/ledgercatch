import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const capture = z.object({ captureId: z.string().uuid() });

export const getMailboxState = createServerFn({ method: "GET" })
	.validator(capture)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/features/ledger/ledger.server");
		const { mailboxStateForOwner } = await import("./mailbox.server");
		return mailboxStateForOwner((await requireUser()).id, data.captureId);
	});

export const deleteMailboxMessage = createServerFn({ method: "POST" })
	.validator(capture.extend({ confirm: z.literal(true) }))
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/features/ledger/ledger.server");
		const { deleteMailboxMessageForOwner } = await import("./mailbox.server");
		return deleteMailboxMessageForOwner(
			(await requireUser()).id,
			data.captureId,
		);
	});
