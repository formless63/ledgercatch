/**
 * Owner-side "Sharing" section: invite a bookkeeper by email as a read-only
 * viewer of one entity, list shares, copy invite links, revoke.
 * Mount in Settings → Ledger: <EntitySharing />.
 */
import {
	IconCheck,
	IconCopy,
	IconMailForward,
	IconShare,
	IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { formatMoney, formatRelative } from "#/components/app/format";
import {
	Button,
	EmptyState,
	EntityChip,
	Input,
	Panel,
	Select,
	Tag,
} from "#/components/app/primitives";
import {
	inviteEntityShare,
	listEntityShares,
	previewEntityShare,
	revokeEntityShare,
} from "#/features/sharing/sharing.functions";

import { SharedCategories } from "./category-split";

const sharingKey = ["sharing", "owner"] as const;

const STATUS_TONES = {
	pending: "warning",
	active: "success",
	expired: "neutral",
	revoked: "neutral",
} as const;

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function CopyButton({ value }: { value: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<Button
			size="xs"
			variant="ghost"
			aria-label="Copy invite link"
			onClick={async () => {
				try {
					await navigator.clipboard.writeText(value);
					setCopied(true);
					setTimeout(() => setCopied(false), 1500);
				} catch {
					toast.error("Copy failed");
				}
			}}
		>
			{copied ? <IconCheck /> : <IconCopy />}
			{copied ? "Copied" : "Copy link"}
		</Button>
	);
}

export function EntitySharing({ entityId }: { entityId?: string } = {}) {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: sharingKey,
		queryFn: () => listEntityShares(),
	});
	const [showRevoked, setShowRevoked] = useState(false);
	const [email, setEmail] = useState("");
	const [target, setTarget] = useState(entityId ?? "");
	const [lastInvite, setLastInvite] = useState<{
		email: string;
		url: string;
		emailed: boolean;
	} | null>(null);

	const activeEntities = useMemo(
		() => (query.data?.entities ?? []).filter((e) => !e.archivedAt),
		[query.data],
	);
	const entityById = useMemo(
		() => new Map((query.data?.entities ?? []).map((e) => [e.id, e])),
		[query.data],
	);
	const selectedEntity = target || entityId || activeEntities[0]?.id || "";

	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: sharingKey });
	const preview = useMutation({
		mutationFn: (data: { entityId: string; email: string }) =>
			previewEntityShare({ data }),
		onError: (error) => toast.error(errorMessage(error)),
	});
	const scope = preview.data;
	const invite = useMutation({
		mutationFn: (input: {
			entityId: string;
			email: string;
			previewHash: string;
		}) => inviteEntityShare({ data: { ...input, acknowledged: true } }),
		onSuccess: (result, input) => {
			preview.reset();
			setLastInvite({
				email: input.email,
				url: result.inviteUrl,
				emailed: result.emailed,
			});
			setEmail("");
			toast.success(
				result.emailed
					? `Invitation sent to ${input.email}`
					: "Invite created. Email delivery is unavailable: copy the link.",
			);
			void invalidate();
		},
		onError: (error) => toast.error(errorMessage(error)),
	});
	const revoke = useMutation({
		mutationFn: (shareId: string) => revokeEntityShare({ data: { shareId } }),
		onSuccess: () => {
			toast.success("Access revoked");
			void invalidate();
		},
		onError: (error) => toast.error(errorMessage(error)),
	});

	const shares = (query.data?.shares ?? []).filter(
		(share) =>
			(!entityId || share.entityId === entityId) &&
			(showRevoked || share.status !== "revoked"),
	);

	return (
		<Panel
			title="Sharing · read-only access"
			action={
				<label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
					<input
						type="checkbox"
						checked={showRevoked}
						onChange={(e) => setShowRevoked(e.target.checked)}
					/>
					Show revoked
				</label>
			}
			bodyClassName="flex flex-col gap-3 p-3"
		>
			<p className="text-xs text-muted-foreground">
				Viewers can read one entity’s allocated orders, claims, monthly totals
				and CSV exports. Access includes complete invoices and receipts,
				including any other purchases printed on them.
			</p>
			<form
				className="grid gap-1.5 sm:grid-cols-[12rem_minmax(0,1fr)_auto]"
				onSubmit={(event) => {
					event.preventDefault();
					if (!selectedEntity || !email.trim()) return;
					preview.mutate({ entityId: selectedEntity, email: email.trim() });
				}}
			>
				<Select
					aria-label="Entity"
					value={selectedEntity}
					disabled={!!entityId}
					onChange={(e) => {
						preview.reset();
						setTarget(e.target.value);
					}}
				>
					{activeEntities.map((entity) => (
						<option key={entity.id} value={entity.id}>
							{entity.name}
						</option>
					))}
				</Select>
				<Input
					type="email"
					aria-label="Grantee email"
					placeholder="accountant@example.com"
					value={email}
					onChange={(e) => {
						preview.reset();
						setEmail(e.target.value);
					}}
					required
				/>
				<Button
					type="submit"
					variant="primary"
					disabled={invite.isPending || !selectedEntity || !email.trim()}
				>
					<IconMailForward />
					Preview access
				</Button>
			</form>
			{scope && (
				<section className="grid gap-2 rounded-sm border border-border p-3 text-xs">
					<strong>
						{scope.entityName} · {scope.email} · {scope.orders.length} orders ·{" "}
						{scope.claims.length} claims
					</strong>
					<div className="max-h-72 divide-y divide-border overflow-auto">
						{scope.orders.map((order) => (
							<div key={order.allocationId} className="space-y-1 py-2">
								<div>
									{order.orderDate} · {order.merchantName || order.source} ·{" "}
									{order.externalOrderId} · Gross{" "}
									{formatMoney(order.amountMinor, order.currency)} · Net{" "}
									{formatMoney(order.netMinor, order.currency)}{" "}
									{order.sharedOrder && <Tag tone="warning">Mixed order</Tag>}
								</div>
								<div className="text-muted-foreground">
									<SharedCategories value={order} />
									{order.status} · {order.reviewState} ·{" "}
									{order.reimbursementStatus}{" "}
									{order.paymentLast4 && (
										<> · Card ending {order.paymentLast4}</>
									)}{" "}
									<span className="break-all">{order.orderUrl}</span>
								</div>
								{order.items.map((item) => (
									<div key={item.id}>
										{item.quantity} × {item.title} {item.variant} {item.sku} ·{" "}
										{formatMoney(item.unitPriceMinor, order.currency)} each ·{" "}
										{formatMoney(item.totalMinor, order.currency)}
									</div>
								))}
								{order.documents.map((file) => (
									<a
										className="block underline"
										key={file.id}
										href={`/api/documents/${file.id}`}
										target="_blank"
										rel="noreferrer"
									>
										Open full {file.kind} · {file.fileName}
									</a>
								))}
							</div>
						))}
						{scope.claims.map((claim) => (
							<div key={claim.id} className="py-2">
								<strong>
									{claim.counterparty?.name} · {claim.reference} ·{" "}
									{claim.direction} · {claim.status} ·{" "}
									{formatMoney(claim.totalMinor, claim.currency)}
								</strong>
								{claim.lines.map((line) => (
									<div key={line.orderId}>
										{line.orderDate} · {line.merchantName || line.source} ·{" "}
										{line.externalOrderId} ·{" "}
										{formatMoney(line.amountMinor, line.currency)}
									</div>
								))}
							</div>
						))}
					</div>
					<p role="alert">
						<strong>Full receipts and invoices are visible.</strong> These files
						can reveal other entities’ purchases, addresses and payment details.
						This viewer will also see future orders and files until you revoke
						access.
					</p>
					<div className="flex gap-2">
						<Button
							variant="primary"
							disabled={invite.isPending}
							onClick={() =>
								invite.mutate({
									entityId: scope.entityId,
									email: scope.email,
									previewHash: scope.previewHash,
								})
							}
						>
							Allow full receipts and invite
						</Button>
						<Button disabled={invite.isPending} onClick={() => preview.reset()}>
							Cancel
						</Button>
					</div>
				</section>
			)}
			{lastInvite && (
				<div className="flex flex-wrap items-center gap-2 rounded-sm border border-border bg-muted/40 px-2 py-1.5 text-[11px]">
					<span className="text-muted-foreground">
						{lastInvite.emailed ? "Emailed" : "Not emailed"} ·{" "}
						{lastInvite.email} · single use, expires in 14 days
					</span>
					<span className="min-w-0 flex-1 truncate font-mono">
						{lastInvite.url}
					</span>
					<CopyButton value={lastInvite.url} />
				</div>
			)}
			{query.isLoading ? (
				<div className="text-xs text-muted-foreground">Loading…</div>
			) : shares.length === 0 ? (
				<EmptyState
					icon={<IconShare className="size-5" />}
					title="Not shared with anyone"
					className="py-6"
				>
					Invite a viewer above. Access is per entity and can be revoked at any
					time.
				</EmptyState>
			) : (
				<div className="overflow-x-auto">
					<table className="w-full text-xs">
						<thead>
							<tr className="label-caps text-left">
								<th className="py-1 pr-2 font-normal">Entity</th>
								<th className="py-1 pr-2 font-normal">Grantee</th>
								<th className="py-1 pr-2 font-normal">Status</th>
								<th className="py-1 pr-2 font-normal">Last access</th>
								<th className="py-1 font-normal" />
							</tr>
						</thead>
						<tbody>
							{shares.map((share) => (
								<tr key={share.id} className="h-7 border-t border-border">
									<td className="pr-2">
										<EntityChip
											entity={entityById.get(share.entityId) ?? null}
											short
										/>
									</td>
									<td className="truncate pr-2 font-mono">
										{share.granteeEmail}
									</td>
									<td className="pr-2">
										<Tag tone={STATUS_TONES[share.status]}>{share.status}</Tag>
									</td>
									<td className="pr-2 font-mono text-muted-foreground">
										{share.status === "pending"
											? `invited ${formatRelative(share.createdAt)}`
											: formatRelative(share.lastAccessedAt)}
									</td>
									<td className="text-right">
										{share.status !== "revoked" && (
											<div className="flex justify-end gap-1">
												{share.status !== "active" && (
													<Button
														size="xs"
														variant="ghost"
														disabled={invite.isPending}
														onClick={() =>
															preview.mutate({
																entityId: share.entityId,
																email: share.granteeEmail,
															})
														}
													>
														<IconMailForward />
														Preview resend
													</Button>
												)}
												<Button
													size="xs"
													variant="danger"
													disabled={revoke.isPending}
													onClick={() => {
														if (
															window.confirm(
																`Revoke ${share.granteeEmail}'s access? They lose access immediately.`,
															)
														)
															revoke.mutate(share.id);
													}}
												>
													<IconTrash />
													Revoke
												</Button>
											</div>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</Panel>
	);
}
