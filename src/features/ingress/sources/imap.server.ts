/**
 * IMAP mailbox poller: new messages since the last seen UID become email
 * captures (ingestRawEmail). Point it at a dedicated folder/label (e.g. a
 * Gmail label filled by a filter) or a whole inbox with a sender allowlist.
 *
 * Store cleanup candidates only after a complete ingest. Leave an
 * uncommitted message unread and retry its UID on the next poll.
 */
import { ImapFlow } from "imapflow";
import { z } from "zod";
import { decryptSecret } from "#/features/connectors/crypto.server";
import { emailDomain } from "#/features/parsing/email/detect";
import { EmailIdentityConflict, ingestRawEmail } from "../email/ingest.server";
import { MAX_EMAIL_BYTES } from "../email/mime.server";
import type { IngressSourceRow, SourceModule } from "../types";

const MAX_PER_POLL = 50;

const boolish = z.preprocess(
	(v) => (typeof v === "string" ? v === "true" || v === "on" || v === "1" : v),
	z.boolean(),
);
const optionalText = z.preprocess(
	(v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
	z.string().trim().max(500).optional(),
);

export const imapConfigSchema = z
	.object({
		host: z.string().trim().min(1).max(255),
		port: z.coerce.number().int().min(1).max(65535).default(993),
		tls: boolish.default(true),
		mailbox: z.preprocess(
			(v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
			z.string().trim().max(500).default("INBOX"),
		),
		markSeen: boolish.default(false),
		deleteAfterImport: boolish.default(false),
		moveTo: optionalText,
		/** Comma/space separated sender domains; empty = accept everything. */
		onlyFrom: optionalText,
		/** First run only: import messages from the last N days. */
		backfillDays: z.coerce.number().int().min(0).max(3650).default(30),
	})
	.refine((config) => !(config.deleteAfterImport && config.moveTo), {
		message: "Choose either move or delete after import.",
	});
export type ImapConfig = z.output<typeof imapConfigSchema>;

export const imapSecretSchema = z.object({
	username: z.string().min(1).max(500),
	password: z.string().min(1).max(2000),
});

export type CleanupCandidate = { captureId: string; uid: number };
export type ImapCursor = {
	mailboxVersion?: string;
	deleteFromUid?: number;
	pending?: CleanupCandidate[];
	uidValidity?: string;
	lastUid?: number;
	failedUid?: number;
	failedAttempts?: number;
};

/** Changing connections invalidates old UIDs, even if UIDVALIDITY happens to match. */
export function updatedImapCursor(
	source: IngressSourceRow,
	config: ImapConfig,
	credentialsChanged: boolean,
	enabled: boolean,
) {
	const previous = imapConfigSchema.safeParse(source.config).data;
	if (
		credentialsChanged ||
		!previous ||
		config.host !== previous.host ||
		config.port !== previous.port ||
		config.tls !== previous.tls ||
		config.mailbox !== previous.mailbox
	)
		return { mailboxVersion: crypto.randomUUID() };
	if (config.deleteAfterImport !== previous.deleteAfterImport || !enabled) {
		const { pending, deleteFromUid, ...progress } = (source.cursor ??
			{}) as ImapCursor;
		return progress;
	}
	return undefined;
}

function loadSource(source: IngressSourceRow) {
	const config = imapConfigSchema.parse(source.config ?? {});
	if (!source.secretCiphertext)
		throw new Error("IMAP credentials are missing — edit the source");
	const secret = imapSecretSchema.parse(
		decryptSecret<unknown>(source.secretCiphertext),
	);
	return { config, secret };
}

function client(config: ImapConfig, secret: z.output<typeof imapSecretSchema>) {
	return new ImapFlow({
		host: config.host,
		port: config.port,
		secure: config.tls,
		auth: { user: secret.username, pass: secret.password },
		logger: false,
		connectionTimeout: 20_000,
		greetingTimeout: 15_000,
		socketTimeout: 120_000,
	});
}

function friendlyError(error: unknown): Error {
	const e = error as {
		authenticationFailed?: boolean;

		code?: string;
	};
	if (e?.authenticationFailed)
		return new Error(
			"Authentication failed (Gmail/Outlook need an app password)",
		);
	if (e?.code === "ENOTFOUND") return new Error("IMAP host not found");
	if (e?.code === "ECONNREFUSED") return new Error("Connection refused");
	if (e?.code === "ETIMEDOUT" || e?.code === "CONNECT_TIMEOUT")
		return new Error("Connection timed out");
	return new Error(
		"IMAP request failed. Check connection and folder settings.",
	);
}

export function allowedSender(
	address: string | undefined,
	onlyFrom: string | undefined,
): boolean {
	if (!onlyFrom) return true;
	const domains = onlyFrom
		.split(/[\s,;]+/)
		.map((d) => d.trim().toLowerCase().replace(/^@/, ""))
		.filter(Boolean);
	if (domains.length === 0) return true;
	const domain = emailDomain(address);
	return domains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

export async function connected<T>(
	source: IngressSourceRow,
	work: (imap: ImapFlow, config: ImapConfig) => Promise<T>,
): Promise<T> {
	const { config, secret } = loadSource(source);
	const imap = client(config, secret);
	// Socket errors are also emitted; without a listener they crash the worker.
	imap.on("error", () => {});
	try {
		await imap.connect();
	} catch (error) {
		throw friendlyError(error);
	}
	try {
		return await work(imap, config);
	} catch (error) {
		throw friendlyError(error);
	} finally {
		await imap.logout().catch(() => imap.close());
	}
}

async function pollImap(source: IngressSourceRow) {
	return connected(source, async (imap, config) => {
		const lock = await imap.getMailboxLock(config.mailbox);
		try {
			const mailbox = imap.mailbox;
			if (!mailbox) throw new Error(`Could not open ${config.mailbox}`);
			const prev = (source.cursor ?? {}) as ImapCursor;
			const uidValidity = String(mailbox.uidValidity);
			const sameMailbox = prev.uidValidity === uidValidity;
			const lastUid = sameMailbox ? (prev.lastUid ?? 0) : 0;
			const mailboxVersion =
				prev.uidValidity && !sameMailbox
					? crypto.randomUUID()
					: prev.mailboxVersion;
			// Establish a boundary from the server before searching. Even a multi-poll
			// backfill must never qualify messages present when this option was enabled.
			const deleteFromUid = config.deleteAfterImport
				? (sameMailbox && prev.deleteFromUid) ||
					(Number.isInteger(mailbox.uidNext) && mailbox.uidNext > 0
						? mailbox.uidNext
						: undefined)
				: undefined;
			const pending: CleanupCandidate[] = [];
			let deleted = 0;
			let retained = 0;
			if (deleteFromUid && sameMailbox && prev.pending?.length) {
				const { cleanupMailboxMessageForOwner } = await import(
					"../email/mailbox.server"
				);
				pending.push(...prev.pending.slice(MAX_PER_POLL));
				for (const entry of prev.pending.slice(0, MAX_PER_POLL)) {
					const outcome = await cleanupMailboxMessageForOwner(
						source,
						imap,
						entry,
					).catch(() => "retry");
					if (outcome === "deleted") deleted++;
					else if (outcome === "retry") pending.push(entry);
					else retained++;
				}
			}

			let uids: number[];
			if (!sameMailbox || !prev.lastUid) {
				// First run (or the mailbox was recreated): bounded backfill.
				const since = new Date(Date.now() - config.backfillDays * 86_400_000);
				const found = await imap.search(
					config.backfillDays > 0 ? { since } : { all: true },
					{ uid: true },
				);
				uids = found || [];
			} else {
				const found = await imap.search(
					{ uid: `${lastUid + 1}:*` },
					{ uid: true },
				);
				// "N:*" always matches the newest message, even when its UID < N.
				uids = (found || []).filter((uid) => uid > lastUid);
			}
			uids.sort((a, b) => a - b);
			const foundCount = uids.length;
			uids = uids.slice(0, MAX_PER_POLL);
			const meta = new Map<number, { size?: number; from?: string }>();
			if (uids.length)
				for await (const msg of imap.fetch(
					uids.join(","),
					{ uid: true, size: true, envelope: true },
					{ uid: true },
				))
					meta.set(msg.uid, {
						size: msg.size,
						from: msg.envelope?.from?.[0]?.address,
					});

			let cursorUid = lastUid;
			let created = 0;
			let duplicates = 0;
			let skipped = 0;
			let conflicts = 0;
			let failure: { uid: number; message: string } | undefined;
			let failedAttempts = 0;
			for (const uid of uids) {
				const info = meta.get(uid);
				if (!info) {
					cursorUid = uid; // expunged meanwhile
					continue;
				}
				if (
					(info.size ?? 0) > MAX_EMAIL_BYTES ||
					!allowedSender(info.from, config.onlyFrom)
				) {
					skipped++;
					cursorUid = uid;
					continue;
				}
				try {
					const full = await imap.fetchOne(
						String(uid),
						{ source: true, uid: true },
						{ uid: true },
					);
					if (!full || !full.source || full.uid !== uid)
						throw new Error("message vanished");
					const result = await ingestRawEmail(
						source.ownerId,
						new Uint8Array(full.source),
						{
							via: "imap",
							sourceId: source.id,
							mailbox: config.mailbox,
							uid,
							uidValidity,
							mailboxVersion,
						},
					);
					if (result.created) {
						created++;
						if (deleteFromUid && uid >= deleteFromUid)
							pending.push({ captureId: result.captureId, uid });
					} else duplicates++;
				} catch (error) {
					if (error instanceof EmailIdentityConflict) {
						conflicts++;
						cursorUid = uid;
						continue;
					}
					failure = { uid, message: "Message not stored. Retrying next poll." };
					failedAttempts =
						prev.failedUid === uid ? (prev.failedAttempts ?? 0) + 1 : 1;
					break;
				}
				cursorUid = uid;
				if (config.markSeen)
					await imap
						.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true })
						.catch(() => false);
				if (
					config.moveTo &&
					(imap.capabilities.has("MOVE") || imap.capabilities.has("UIDPLUS"))
				)
					await imap
						.messageMove(String(uid), config.moveTo, { uid: true })
						.catch(() => false);
			}
			const parts = [
				`${config.mailbox}: ${created} new`,
				duplicates ? `${duplicates} already imported` : "",
				skipped ? `${skipped} skipped` : "",
				conflicts
					? `${conflicts} conflicting Message-ID(s) left on server`
					: "",
				deleted ? `${deleted} removed from IMAP` : "",
				retained ? `${retained} kept on IMAP` : "",
				pending.length ? `${pending.length} awaiting cleanup` : "",
				config.deleteAfterImport && !imap.capabilities.has("UIDPLUS")
					? "Cleanup unavailable without UIDPLUS"
					: "",
				foundCount > uids.length
					? `${foundCount - uids.length} more queued`
					: "",
				failure
					? `UID ${failure.uid} failed (attempt ${failedAttempts}): ${failure.message}`
					: "",
			].filter(Boolean);
			return {
				cursor: {
					uidValidity,
					lastUid: cursorUid,
					mailboxVersion,
					deleteFromUid,
					...(pending.length ? { pending } : {}),
					...(failure ? { failedUid: failure.uid, failedAttempts } : {}),
				} satisfies ImapCursor,
				created,
				summary: parts.join(", "),
			};
		} finally {
			lock.release();
		}
	});
}

export const imapSource: SourceModule = {
	label: "IMAP mailbox",
	description:
		"Polls a mailbox (or a dedicated folder/label) for order confirmations, shipping notices and invoices. Gmail/Outlook/iCloud need an app password.",
	configFields: [
		{
			key: "host",
			label: "IMAP host",
			type: "text",
			placeholder: "imap.gmail.com",
			required: true,
		},
		{ key: "port", label: "Port", type: "number", placeholder: "993" },
		{
			key: "tls",
			label: "Use TLS (port 993). Off = STARTTLS when offered",
			type: "checkbox",
		},
		{
			key: "mailbox",
			label: "Mailbox / folder",
			type: "text",
			placeholder: "INBOX",
			help: "A Gmail label is a folder, e.g. “Orders”. Default INBOX.",
		},
		{
			key: "onlyFrom",
			label: "Only import from sender domains",
			type: "text",
			placeholder: "amazon.com, ebay.com, digikey.com",
			help: "Optional allowlist (subdomains match). Include your own domain to keep forwarded mail.",
		},
		{
			key: "backfillDays",
			label: "First run: import last N days",
			type: "number",
			placeholder: "30",
		},
		{
			key: "markSeen",
			label: "Mark imported messages as read",
			type: "checkbox",
		},
		{
			key: "deleteAfterImport",
			label: "Delete from IMAP after successful import",
			type: "checkbox",
			help: "Only messages arriving after the first poll with this enabled. A later poll removes verified imports from the server and keeps the local copy. Requires UIDPLUS. Leave move-to empty.",
		},
		{
			key: "moveTo",
			label: "Move imported messages to folder",
			type: "text",
			placeholder: "Orders/Imported",
			help: "Optional; the folder must exist.",
		},
	],
	secretFields: [
		{ key: "username", label: "Username", type: "text", required: true },
		{
			key: "password",
			label: "Password / app password",
			type: "password",
			required: true,
		},
	],
	poll: pollImap,
	async test(source) {
		try {
			return await connected(source, async (imap, config) => {
				const status = await imap.status(config.mailbox, {
					messages: true,
					unseen: true,
					uidNext: true,
				});
				if (!status)
					return {
						ok: false,
						message: `Mailbox “${config.mailbox}” not found`,
					};
				if (config.deleteAfterImport && !imap.capabilities.has("UIDPLUS"))
					return {
						ok: false,
						message: "Connected, but safe deletion requires UIDPLUS.",
					};
				if (
					config.moveTo &&
					!imap.capabilities.has("MOVE") &&
					!imap.capabilities.has("UIDPLUS")
				)
					return {
						ok: false,
						message: "Connected, but safe moves require MOVE or UIDPLUS.",
					};
				if (config.moveTo) {
					const folders = await imap.list();
					if (!folders.some((f) => f.path === config.moveTo))
						return {
							ok: false,
							message: `Connected, but move-to folder “${config.moveTo}” does not exist`,
						};
				}
				return {
					ok: true,
					message: `Connected to ${config.host} — ${config.mailbox}: ${status.messages ?? 0} messages (${status.unseen ?? 0} unseen)`,
				};
			});
		} catch (error) {
			return {
				ok: false,
				message: error instanceof Error ? error.message : String(error),
			};
		}
	},
};
