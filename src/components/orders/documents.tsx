/** Order documents: list, inline preview, upload (click or drop) and delete. */
import {
	IconDownload,
	IconExternalLink,
	IconEye,
	IconEyeOff,
	IconFileText,
	IconTrash,
	IconUpload,
} from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { formatBytes, formatRelative } from "#/components/app/format";
import { Button, Input, Panel, Select, Tag } from "#/components/app/primitives";
import { orderDetailUrl } from "#/features/ingress/enrichment/urls";
import {
	existingDocuments,
	markEvidence,
} from "#/features/ledger/evidence.functions";
import { useInvalidateLedger } from "#/features/ledger/hooks";
import { deleteDocument } from "#/features/ledger/ledger.functions";
import type { OrderDetail } from "#/features/ledger/ledger.server";
import {
	linkDocumentToOrder,
	unlinkDocumentFromOrder,
} from "#/features/lifecycle/lifecycle.functions";
import { cn } from "#/lib/utils";
import { errorMessage } from "./shared";

type DocumentRow = OrderDetail["documents"][number];

const KINDS = [
	["invoice", "Invoice"],
	["receipt", "Receipt"],
	["packing_slip", "Packing slip"],
	["order_page", "Order page"],
	["other", "Other"],
] as const;

const PREVIEWABLE = new Set([
	"application/pdf",
	"image/png",
	"image/jpeg",
	"image/webp",
]);

export function documentUrl(id: string, download = false) {
	return `/api/documents/${id}${download ? "?download" : ""}`;
}

async function uploadDocument(file: File, orderId: string, kind: string) {
	const body = new FormData();
	body.set("file", file);
	body.set("orderId", orderId);
	body.set("kind", kind);
	const response = await fetch("/api/documents/upload", {
		method: "POST",
		body,
		credentials: "same-origin",
	});
	const json = (await response.json().catch(() => ({}))) as {
		error?: string;
		duplicate?: boolean;
	};
	if (!response.ok || !("id" in json))
		throw new Error(json.error ?? `Upload failed (${response.status})`);
	return json;
}

export function DocumentPreview({ doc }: { doc: DocumentRow }) {
	if (doc.contentType === "application/pdf")
		return (
			<iframe
				title={`Preview of ${doc.fileName}`}
				src={documentUrl(doc.id)}
				className="h-[480px] w-full rounded-sm border border-border bg-white"
			/>
		);
	if (doc.contentType.startsWith("image/") && PREVIEWABLE.has(doc.contentType))
		return (
			<img
				src={documentUrl(doc.id)}
				alt={doc.fileName}
				className="max-h-[480px] w-full rounded-sm border border-border object-contain"
			/>
		);
	return (
		<p className="rounded-sm border border-dashed border-border p-3 text-xs text-muted-foreground">
			No inline preview for {doc.contentType}. Download it instead.
		</p>
	);
}

export function DocumentsPanel({
	orderId,
	order,
	unavailable,
	hasPage,
	documents,
	compact,
	className,
}: {
	orderId: string;
	order: OrderDetail["order"];
	unavailable: string | null;
	hasPage: boolean;
	documents: DocumentRow[];
	/** Inspector mode: no inline previews, smaller upload controls. */
	compact?: boolean;
	className?: string;
}) {
	const invalidate = useInvalidateLedger();
	const inputRef = useRef<HTMLInputElement>(null);
	const [kind, setKind] = useState<string>("invoice");
	const [previewId, setPreviewId] = useState<string | null>(null);
	const [dragging, setDragging] = useState(false);

	const [search, setSearch] = useState<string | null>(null);
	const [reason, setReason] = useState<string | null>(null);
	const storeUrl =
		orderDetailUrl(order.source, order.externalOrderId, order) ??
		order.orderUrl;
	const existing = useQuery({
		queryKey: ["evidence", orderId, search],
		queryFn: () => existingDocuments({ data: { orderId, q: search ?? "" } }),
		enabled: search !== null,
	});
	const edit = useMutation({
		mutationFn: async (
			input:
				| { type: "link" | "unlink"; documentId: string }
				| { type: "exception"; reason: string | null },
		) => {
			if (input.type === "exception")
				await markEvidence({ data: { orderId, reason: input.reason } });
			else
				await (input.type === "link"
					? linkDocumentToOrder
					: unlinkDocumentFromOrder)({
					data: { orderId, documentId: input.documentId },
				});
		},
		onSuccess: () => {
			setSearch(null);
			setReason(null);
			toast.success("Evidence updated");
		},
		onError: (e) => toast.error(errorMessage(e)),
		onSettled: async () => {
			await invalidate();
			if (search !== null) await existing.refetch();
		},
	});
	const upload = useMutation({
		mutationFn: async (files: File[]) => {
			let duplicates = 0;
			for (const file of files) {
				const result = await uploadDocument(file, orderId, kind);
				if (result.duplicate) duplicates++;
			}
			return { count: files.length, duplicates };
		},
		onSuccess: ({ count, duplicates }) => {
			toast.success(
				`Uploaded ${count} file${count === 1 ? "" : "s"}${duplicates ? ` (${duplicates} already stored)` : ""}`,
			);
		},
		onError: (error) => toast.error(errorMessage(error)),
		onSettled: () => void invalidate(),
	});

	const remove = useMutation({
		mutationFn: (id: string) => deleteDocument({ data: { id } }),
		onSuccess: () => toast.success("Document deleted"),
		onError: (error) => toast.error(errorMessage(error)),
		onSettled: () => void invalidate(),
	});

	const onFiles = (list: FileList | null) => {
		const files = Array.from(list ?? []);
		if (files.length) upload.mutate(files);
	};

	const hasInvoice = documents.some(
		(doc) => doc.kind === "invoice" || doc.kind === "receipt",
	);

	return (
		<Panel
			title={
				<span className="flex items-center gap-2">
					Documents
					{!hasInvoice &&
						(unavailable ? (
							<Tag tone="warning">Unavailable</Tag>
						) : (
							<Tag tone="danger">Proof needed</Tag>
						))}
				</span>
			}
			className={className}
			bodyClassName="p-0"
			action={
				<div className="flex items-center gap-1">
					<Select
						aria-label="Document kind for upload"
						value={kind}
						onChange={(event) => setKind(event.target.value)}
						className="h-5 w-auto text-[11px]"
					>
						{KINDS.map(([value, label]) => (
							<option key={value} value={value}>
								{label}
							</option>
						))}
					</Select>
					<Button
						size="xs"
						onClick={() => inputRef.current?.click()}
						disabled={upload.isPending}
						aria-label="Upload document"
					>
						<IconUpload />
						{upload.isPending ? "Uploading…" : "Upload"}
					</Button>
					<input
						ref={inputRef}
						type="file"
						multiple
						hidden
						accept="application/pdf,image/png,image/jpeg,image/webp,text/html,.pdf,.png,.jpg,.jpeg,.webp,.html"
						onChange={(event) => {
							onFiles(event.target.files);
							event.target.value = "";
						}}
					/>
				</div>
			}
		>
			<div className="space-y-1 border-b px-3 py-2 text-xs">
				<div className="flex flex-wrap items-center gap-2">
					{hasPage && <Tag tone="neutral">Store page</Tag>}
					{storeUrl && /^https:\/\//.test(storeUrl) && (
						<a
							href={storeUrl}
							target="_blank"
							rel="noreferrer"
							className="underline"
						>
							Open store order
						</a>
					)}
					<Button
						size="xs"
						onClick={() => setSearch(search === null ? "" : null)}
					>
						{search === null ? "Attach existing" : "Close files"}
					</Button>
					{!hasInvoice && !unavailable && (
						<Button
							size="xs"
							onClick={() => setReason(reason === null ? "" : null)}
						>
							Mark unavailable
						</Button>
					)}
					{unavailable && (
						<Button
							size="xs"
							disabled={edit.isPending}
							onClick={() => edit.mutate({ type: "exception", reason: null })}
						>
							Remove exception
						</Button>
					)}
				</div>
				{unavailable && (
					<p className="text-muted-foreground">
						Owner exception · {unavailable}
					</p>
				)}
				{!hasInvoice && !unavailable && storeUrl && (
					<p className="text-muted-foreground">
						On the store page, choose Save invoices in the extension. A page or
						screenshot alone does not verify a receipt.
					</p>
				)}
				{reason !== null && (
					<div className="flex gap-2">
						<Input
							aria-label="Reason unavailable"
							maxLength={500}
							value={reason}
							onChange={(e) => setReason(e.target.value)}
							placeholder="Reason unavailable"
						/>
						<Button
							size="xs"
							disabled={edit.isPending || !reason.trim()}
							onClick={() => edit.mutate({ type: "exception", reason })}
						>
							Save exception
						</Button>
					</div>
				)}
				{search !== null && (
					<div className="space-y-1">
						<Input
							aria-label="Search stored files"
							maxLength={200}
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							placeholder="Search by filename"
						/>
						{existing.isError && <p>{errorMessage(existing.error)}</p>}
						<div className="max-h-48 overflow-y-auto">
							{existing.data?.map((file) => (
								<div key={file.id} className="flex items-center gap-1 py-1">
									<span>{file.kind}</span>
									<a
										href={documentUrl(file.id)}
										className="min-w-0 flex-1 truncate underline"
										target="_blank"
										rel="noreferrer"
									>
										{file.fileName}
									</a>
									<Button
										size="xs"
										disabled={edit.isPending}
										onClick={() =>
											edit.mutate({ type: "link", documentId: file.id })
										}
									>
										Attach
									</Button>
								</div>
							))}
							{existing.data?.length === 0 && "No matching files"}
							{existing.data?.length === 50 &&
								"Newest 50 matches. Refine the filename to narrow results."}
						</div>
					</div>
				)}
			</div>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: drop zone supplements the Upload button */}
			<div
				onDragOver={(event) => {
					event.preventDefault();
					setDragging(true);
				}}
				onDragLeave={() => setDragging(false)}
				onDrop={(event) => {
					event.preventDefault();
					setDragging(false);
					onFiles(event.dataTransfer.files);
				}}
				className={cn(
					"min-h-10",
					dragging && "bg-primary/5 outline-1 outline-dashed outline-primary",
				)}
			>
				{documents.length === 0 ? (
					<p className="px-3 py-3 text-xs text-muted-foreground">
						No documents yet. Drop an invoice PDF or image here, or let the
						extension fetch it.
					</p>
				) : (
					<ul className="divide-y divide-border">
						{documents.map((doc) => {
							const open = previewId === doc.id;
							return (
								<li key={doc.id} className="px-3 py-1.5">
									<div className="flex min-h-6 items-center gap-2">
										<IconFileText className="size-3.5 shrink-0 text-muted-foreground" />
										<Tag
											tone={
												doc.kind === "invoice" || doc.kind === "receipt"
													? "success"
													: "neutral"
											}
										>
											{doc.kind.replace("_", " ")}
										</Tag>
										<a
											href={documentUrl(doc.id)}
											target="_blank"
											rel="noreferrer"
											className="min-w-0 flex-1 truncate text-xs hover:underline"
											title={doc.fileName}
										>
											{doc.fileName}
										</a>
										<span className="hidden font-mono text-[10px] text-muted-foreground sm:inline">
											{formatBytes(doc.sizeBytes)} ·{" "}
											{formatRelative(doc.createdAt)}
										</span>
										{!compact && (
											<Button
												variant="ghost"
												size="xs"
												aria-label={open ? "Hide preview" : "Show preview"}
												aria-expanded={open}
												onClick={() => setPreviewId(open ? null : doc.id)}
											>
												{open ? <IconEyeOff /> : <IconEye />}
											</Button>
										)}
										{compact && (
											<a
												href={documentUrl(doc.id)}
												target="_blank"
												rel="noreferrer"
												aria-label={`Open ${doc.fileName}`}
												className="rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
											>
												<IconExternalLink className="size-3.5" />
											</a>
										)}
										<a
											href={documentUrl(doc.id, true)}
											aria-label={`Download ${doc.fileName}`}
											className="rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
										>
											<IconDownload className="size-3.5" />
										</a>
										<Button
											size="xs"
											disabled={edit.isPending}
											onClick={() =>
												edit.mutate({ type: "unlink", documentId: doc.id })
											}
											title="Remove only this order link and keep the stored file"
										>
											Unlink
										</Button>
										<Button
											variant="ghost"
											size="xs"
											aria-label={`Delete ${doc.fileName}`}
											disabled={remove.isPending}
											onClick={() => {
												if (
													window.confirm(
														`Permanently delete the stored file and its only order link? ${doc.fileName}?`,
													)
												)
													remove.mutate(doc.id);
											}}
										>
											<IconTrash />
										</Button>
									</div>
									{open && (
										<div className="mt-1.5">
											<DocumentPreview doc={doc} />
										</div>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</Panel>
	);
}
