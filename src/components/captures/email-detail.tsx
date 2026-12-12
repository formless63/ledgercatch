import { IconDownload, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { formatBytes } from "#/components/app/format";
import { Button, SectionLabel, Tag } from "#/components/app/primitives";
import {
	deleteMailboxMessage,
	getMailboxState,
} from "#/features/ingress/email/mailbox.functions";
import { ledgerKeys, useInvalidateLedger } from "#/features/ledger/hooks";
import type { getCapture } from "#/features/ledger/ledger.functions";

type Capture = Pick<
	Awaited<ReturnType<typeof getCapture>>,
	"id" | "email" | "pageTitle" | "receivedAt" | "documentId"
>;

export function EmailDetail({
	capture,
	busy,
}: {
	capture: Capture;
	busy: boolean;
}) {
	const invalidate = useInvalidateLedger();
	const captureId = capture.id;
	const state = useQuery({
		queryKey: [...ledgerKeys.capture(captureId), "mailbox"],
		queryFn: () => getMailboxState({ data: { captureId } }),
		refetchInterval: 10_000,
	});
	const remove = useMutation({
		mutationFn: () =>
			deleteMailboxMessage({ data: { captureId, confirm: true } }),
		retry: false,
		onSuccess: (result) => {
			if (result.ok) toast.success(result.message);
			else toast.error(result.message);
		},
		onError: () =>
			toast.error(
				"Could not confirm deletion. Check the mailbox before trying again.",
			),
		onSettled: () => invalidate(),
	});
	const mailbox = state.data;
	const files = capture.email?.attachments ?? [];
	return (
		<section
			className="space-y-2 rounded border border-border bg-muted/30 p-2 text-xs"
			aria-label="Email"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="break-all">{capture.email?.from ?? "Email"}</span>
				{capture.documentId && (
					<a
						className="inline-flex items-center gap-1 text-primary hover:underline"
						href={`/api/documents/${capture.documentId}?download`}
					>
						<IconDownload className="size-3.5" /> Original email
					</a>
				)}
			</div>
			{files.length > 0 && (
				<>
					<SectionLabel>Stored attachments ({files.length})</SectionLabel>
					<ul className="space-y-1">
						{files.map((file) => (
							<li
								key={file.documentId + file.fileName}
								className="flex flex-wrap items-center gap-2"
							>
								{file.linked === null ? (
									<span className="break-all">
										{file.fileName} · unavailable
									</span>
								) : (
									<>
										<a
											className="break-all text-primary hover:underline"
											target="_blank"
											rel="noreferrer"
											href={`/api/documents/${file.documentId}`}
										>
											{file.fileName}
										</a>
										<span className="text-muted-foreground">
											{formatBytes(file.size)}
										</span>
										<Tag tone={file.linked ? "success" : "neutral"}>
											{file.linked ? "Linked to order" : "Unlinked"}
										</Tag>
										<a
											href={`/api/documents/${file.documentId}?download`}
											aria-label={`Download ${file.fileName}`}
											className="p-1 hover:bg-accent"
										>
											<IconDownload className="size-3.5" />
										</a>
									</>
								)}
							</li>
						))}
					</ul>
					{files.some((file) => file.linked === false) && (
						<p className="text-muted-foreground">
							Check existing orders before importing. Attach an existing file
							from the order, or download it and upload it in{" "}
							<Link
								to="/app/import/documents"
								className="text-primary underline"
							>
								Import → Documents
							</Link>{" "}
							for separate review.
						</p>
					)}
				</>
			)}
			{capture.email?.skippedAttachments ? (
				<p>
					{capture.email.skippedAttachments} attachment(s) available only in the
					original email.
				</p>
			) : null}
			<p className="text-muted-foreground">
				Re-process reads the saved email and attachments again. Ignore changes
				only the capture status.
			</p>
			{state.isError ? (
				<p role="alert">Mailbox status unavailable.</p>
			) : mailbox ? (
				<div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
					<span className="break-all">IMAP · {mailbox.mailbox}</span>
					{mailbox.deleted ? (
						<Tag tone="neutral">Deleted from IMAP</Tag>
					) : mailbox.canDelete ? (
						<Button
							variant="danger"
							disabled={busy || remove.isPending || remove.data?.ok}
							onClick={() => {
								if (
									window.confirm(
										`Permanently delete this message from IMAP (${mailbox.mailbox})?\n\n${capture.pageTitle?.slice(0, 160) || "(no subject)"}\nReceived ${new Date(capture.receivedAt).toLocaleString()}\n\nThis cannot be undone. The saved email, attachments and orders stay in the ledger.`,
									)
								)
									remove.mutate();
							}}
						>
							<IconTrash />{" "}
							{remove.isPending ? "Deleting…" : "Delete from IMAP"}
						</Button>
					) : (
						<span className="text-muted-foreground">
							{mailbox.reason ?? "Deletion unavailable"}
						</span>
					)}
				</div>
			) : null}
		</section>
	);
}
