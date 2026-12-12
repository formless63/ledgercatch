import { createHash } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import type { ImapFlow } from "imapflow";
import { db } from "#/db";
import { linkedDocumentForOrder } from "#/features/ledger/attachment-scope";
import { readDocumentBytes } from "#/features/ledger/documents.server";
import type { Tx } from "#/features/ledger/orders.server";
import {
	captures,
	documents,
	orderCaptures,
	orders,
} from "#/features/ledger/schema";
import { loadCaptureBody } from "#/features/ops/compaction.server";
import {
	appendAuditEvent,
	createAuditActor,
	createAuditSubject,
} from "#/integrations/audit-log/audit.server";
import { auditEvents } from "#/integrations/audit-log/schema";
import { ingressSources } from "../schema";
import {
	type CleanupCandidate,
	connected,
	type ImapCursor,
	imapConfigSchema,
} from "../sources/imap.server";
import type { CaptureRow, IngressSourceRow } from "../types";
import type { EmailCaptureBody } from "./types";

const unavailable = "Cannot verify the original message, source or folder.";
const unconfirmed =
	"IMAP removal could not be confirmed. Check the mailbox before retrying.";
const action = "imap.delete";
const sha = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

function ownedCapture(ownerId: string, id: string) {
	return and(
		eq(captures.ownerId, ownerId),
		eq(captures.id, id),
		eq(captures.channel, "email"),
		eq(captures.kind, "email"),
	);
}
function ownedSource(ownerId: string, id: string) {
	return and(
		eq(ingressSources.ownerId, ownerId),
		eq(ingressSources.id, id),
		eq(ingressSources.kind, "imap"),
	);
}

async function wasDeleted(
	reader: Tx | typeof db,
	ownerId: string,
	captureId: string,
) {
	const [row] = await reader
		.select({ id: auditEvents.id })
		.from(auditEvents)
		.where(
			and(
				eq(auditEvents.actorId, ownerId),
				eq(auditEvents.subjectType, "capture"),
				eq(auditEvents.subjectId, captureId),
				eq(auditEvents.action, action),
				eq(auditEvents.outcome, "success"),
			),
		)
		.limit(1);
	return Boolean(row);
}

function targetFor(source: IngressSourceRow, body: EmailCaptureBody) {
	const channel = body.channel;
	const config = imapConfigSchema.safeParse(source.config).data;
	const cursor = (source.cursor ?? {}) as ImapCursor;
	const { uid, mailbox } = channel;
	if (
		!source.secretCiphertext ||
		source.enabled !== "on" ||
		!config ||
		channel.via !== "imap" ||
		channel.sourceId !== source.id ||
		mailbox !== config.mailbox ||
		!uid ||
		!Number.isSafeInteger(uid) ||
		uid < 1 ||
		uid > 0xffffffff ||
		channel.mailboxVersion !== cursor.mailboxVersion
	)
		return null;
	// Older captures lacked UIDVALIDITY. Only use the uninterrupted cursor for
	// this source, and still compare both originals byte-for-byte by digest.
	const uidValidity =
		channel.uidValidity ??
		(!cursor.mailboxVersion && uid <= (cursor.lastUid ?? 0)
			? cursor.uidValidity
			: undefined);
	if (
		!uidValidity ||
		!/^[1-9]\d{0,9}$/.test(uidValidity) ||
		cursor.uidValidity !== uidValidity
	)
		return null;
	return { uid, uidValidity, mailbox };
}

async function lookupForOwner(ownerId: string, captureId: string) {
	const [row] = await db
		.select()
		.from(captures)
		.where(ownedCapture(ownerId, captureId));
	if (!row) return null;
	const body = (await loadCaptureBody(row)).bodyJson as EmailCaptureBody | null;
	if (body?.channel?.via !== "imap") return null;
	const { sourceId, mailbox } = body.channel;
	const deleted = await wasDeleted(db, ownerId, captureId);
	const [source] =
		sourceId && !deleted
			? await db
					.select()
					.from(ingressSources)
					.where(ownedSource(ownerId, sourceId))
			: [];
	const canDelete = Boolean(
		row.documentId && source && targetFor(source, body),
	);
	return {
		source,
		state: {
			mailbox: mailbox ?? "",
			deleted,
			canDelete,
			reason: canDelete || deleted ? null : unavailable,
		},
	};
}

export async function mailboxStateForOwner(ownerId: string, captureId: string) {
	return (await lookupForOwner(ownerId, captureId))?.state ?? null;
}

async function fullyImported(tx: Tx, row: CaptureRow, body: EmailCaptureBody) {
	if (
		row.status !== "parsed" ||
		!row.parsedAt ||
		row.error ||
		!row.parserId ||
		row.ordersFound < 1 ||
		body.skippedAttachments !== 0 ||
		(body.attachments.length && row.parserId !== "email-attachments")
	)
		return false;
	const linked = await tx
		.select({
			id: orders.id,
			total: orders.totalMinor,
			currency: orders.currency,
			review: orders.reviewState,
		})
		.from(orders)
		.innerJoin(orderCaptures, eq(orderCaptures.orderId, orders.id))
		.where(
			and(
				eq(orders.ownerId, row.ownerId),
				eq(orderCaptures.captureId, row.id),
				eq(orderCaptures.supportedByParser, true),
			),
		)
		.for("share");
	if (
		linked.length !== row.ordersFound ||
		linked.some(
			(order) =>
				order.total == null || !order.currency || order.review === "ignored",
		)
	)
		return false;
	if (!body.attachments.length) return true;
	const ids = [...new Set(body.attachments.map((part) => part.documentId))];
	const docs = await tx
		.select()
		.from(documents)
		.where(
			and(
				eq(documents.ownerId, row.ownerId),
				inArray(documents.id, ids),
				or(
					...linked.map((order) =>
						linkedDocumentForOrder(row.ownerId, order.id),
					),
				),
			),
		)
		.for("share");
	if (docs.length !== ids.length) return false;
	for (const doc of docs)
		if (sha(await readDocumentBytes(doc.storageKey)) !== doc.sha256)
			return false;
	return true;
}

type Outcome =
	| "deleted"
	| "retry"
	| "kept"
	| "unsupported"
	| "uncertain"
	| "missing";

async function removeVerified(
	source: IngressSourceRow,
	imap: ImapFlow,
	captureId: string,
	automatic?: CleanupCandidate,
): Promise<Outcome> {
	const { ownerId } = source;
	const event = {
		actor: createAuditActor(automatic ? "system" : "user", ownerId),
		action,
		subject: createAuditSubject("capture", captureId),
		metadata: { sourceId: source.id },
	};
	return db.transaction(async (tx): Promise<Outcome> => {
		// Serialize simultaneous manual/worker actions and protect against source
		// reconfiguration, reparse or evidence removal during the remote operation.
		const [current] = await tx
			.select()
			.from(ingressSources)
			.where(ownedSource(ownerId, source.id))
			.for("share");
		if (!current || current.secretCiphertext !== source.secretCiphertext)
			return "kept";
		const [row] = await tx
			.select()
			.from(captures)
			.where(ownedCapture(ownerId, captureId))
			.for("update");
		if (!row?.documentId || (await wasDeleted(tx, ownerId, captureId)))
			return "kept";
		const body = (await loadCaptureBody(row)).bodyJson as EmailCaptureBody;
		const target = targetFor(current, body);
		const mailbox = imap.mailbox;
		if (
			!target ||
			!mailbox ||
			mailbox.readOnly ||
			mailbox.path !== target.mailbox ||
			String(mailbox.uidValidity) !== target.uidValidity
		)
			return "kept";
		if (automatic) {
			const cursor = current.cursor as ImapCursor;
			if (
				!imapConfigSchema.parse(current.config).deleteAfterImport ||
				!cursor.deleteFromUid ||
				automatic.uid !== target.uid ||
				target.uid < cursor.deleteFromUid ||
				!cursor.pending?.some(
					(entry) => entry.captureId === captureId && entry.uid === target.uid,
				)
			)
				return "kept";
			if (row.status === "pending") return "retry";
			if (!(await fullyImported(tx, row, body))) return "kept";
		}
		if (!imap.capabilities.has("UIDPLUS")) return "unsupported";
		const [original] = await tx
			.select()
			.from(documents)
			.where(
				and(
					eq(documents.ownerId, ownerId),
					eq(documents.id, row.documentId),
					eq(documents.contentType, "message/rfc822"),
				),
			)
			.for("share");
		if (
			!original ||
			sha(await readDocumentBytes(original.storageKey)) !== original.sha256
		)
			return "kept";
		const uid = String(target.uid);
		const message = await imap.fetchOne(
			uid,
			{ uid: true, source: true, flags: true },
			{ uid: true },
		);
		if (!message) return "missing";
		if (
			message.uid !== target.uid ||
			!message.source ||
			sha(message.source) !== original.sha256
		)
			return "kept";
		// Persist intent before the independently committed IMAP operation. A
		// lost connection or database failure cannot erase the attempt record.
		await appendAuditEvent(db, { ...event, outcome: "attempt" });
		let success = false;
		try {
			// ImapFlow falls back to unrestricted EXPUNGE without UIDPLUS.
			if (!imap.capabilities.has("UIDPLUS")) return "unsupported";
			const removed = await imap.messageDelete(uid, { uid: true });
			const remaining = await imap.search({ uid }, { uid: true });
			success = Boolean(removed && remaining && remaining.length === 0);
			if (
				Array.isArray(remaining) &&
				remaining.includes(target.uid) &&
				message.flags &&
				!message.flags.has("\\Deleted")
			)
				await imap.messageFlagsRemove(uid, ["\\Deleted"], { uid: true });
		} catch {
			/* Never report a lost acknowledgment as a successful deletion. */
		}
		await appendAuditEvent(tx, {
			...event,
			outcome: success ? "success" : "uncertain",
		});
		return success ? "deleted" : "uncertain";
	});
}

export async function cleanupMailboxMessageForOwner(
	source: IngressSourceRow,
	imap: ImapFlow,
	entry: CleanupCandidate,
) {
	return removeVerified(source, imap, entry.captureId, entry);
}

export async function deleteMailboxMessageForOwner(
	ownerId: string,
	captureId: string,
) {
	try {
		const found = await lookupForOwner(ownerId, captureId);
		if (found?.state.deleted)
			return { ok: true, message: "Already removed from IMAP." };
		if (!found?.source || !found.state.canDelete)
			return { ok: false, message: unavailable };
		const source = found.source;
		const outcome = await connected(source, async (imap, config) => {
			const lock = await imap.getMailboxLock(config.mailbox);
			try {
				return await removeVerified(source, imap, captureId);
			} finally {
				lock.release();
			}
		});
		switch (outcome) {
			case "deleted":
				return { ok: true, message: "Removed from IMAP. Local copy kept." };
			case "unsupported":
				return { ok: false, message: "Safe deletion requires IMAP UIDPLUS." };
			case "missing":
				return {
					ok: false,
					message: "Message no longer in the original IMAP folder.",
				};
			case "uncertain":
				return { ok: false, message: unconfirmed };
			default:
				return { ok: false, message: unavailable };
		}
	} catch {
		return { ok: false, message: unconfirmed };
	}
}
