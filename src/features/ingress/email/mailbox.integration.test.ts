import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { EmailCaptureBody } from "./types";

const files = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("#/lib/storage.server", () => ({
	getApplicationStorage: () => ({
		createKey: () => crypto.randomUUID(),
		putObject: async (key: string, bytes: Uint8Array) => files.set(key, bytes),
		getObject: async (key: string) => ({
			body: { transformToByteArray: async () => files.get(key) },
		}),
	}),
}));
vi.mock("#/features/ledger/outbound.server", () => ({
	afterDocument: vi.fn(),
}));
vi.mock("#/integrations/jobs/client.server", () => ({
	sendJobInTransaction: vi.fn(),
}));

function email(id: number, attachment?: string) {
	return [
		`Message-ID: <${id}@example.test>`,
		"Subject: Receipt",
		...(attachment
			? [
					"MIME-Version: 1.0",
					"Content-Type: multipart/mixed; boundary=parts",
					"",
					"--parts",
					"Content-Type: text/plain",
					"",
					"Order",
					"--parts",
					`Content-Type: ${attachment}`,
					"Content-Disposition: attachment; filename=order.pdf",
					"",
					`%PDF-1.4 ${id}`,
					"--parts--",
				]
			: ["", "Order"]),
		"",
	].join("\r\n");
}

/** Exercise the actual ImapFlow command path, including UIDPLUS and BODY.PEEK. */
function fakeMailbox() {
	const messages = new Map<number, string>([[1, email(1)]]);
	const changes: string[] = [];
	const state = { uidPlus: true, validity: 81, failDelete: false };
	const server = createServer((socket) => {
		socket.setNoDelay(true);
		const send = (line: string) => socket.write(`${line}\r\n`);
		send("* OK fixture");
		createInterface({ input: socket }).on("line", (line) => {
			const [tag, ...parts] = line.split(" ");
			const cmd = parts.join(" ");
			const ids = [...messages.keys()];
			if (cmd === "CAPABILITY")
				send(`* CAPABILITY IMAP4rev1${state.uidPlus ? " UIDPLUS" : ""}`);
			if (cmd.startsWith("LIST ")) send('* LIST () "/" ""');
			if (cmd.startsWith("SELECT ")) {
				send("* FLAGS (\\Seen \\Deleted)");
				send(`* ${ids.length} EXISTS`);
				send(`* OK [UIDVALIDITY ${state.validity}] valid`);
				send(`* OK [UIDNEXT ${Math.max(...ids) + 1}] next`);
			}
			if (cmd.startsWith("UID SEARCH ")) {
				const range = /UID (\d+)(:\*)?$/.exec(cmd);
				const found = range
					? ids.filter((uid) =>
							range[2] ? uid >= Number(range[1]) : uid === Number(range[1]),
						)
					: ids;
				send(`* SEARCH ${found.join(" ")}`.trim());
			}
			if (cmd.startsWith("UID FETCH ")) {
				for (const uid of parts[2].split(",").map(Number)) {
					const raw = messages.get(uid);
					if (!raw) continue;
					const data = cmd.includes("BODY.PEEK[]")
						? `FLAGS () BODY[] {${raw.length}}\r\n${raw}`
						: `RFC822.SIZE ${raw.length}`;
					send(`* ${ids.indexOf(uid) + 1} FETCH (UID ${uid} ${data})`);
				}
			}
			if (/^(UID )?(STORE|EXPUNGE|MOVE|CLOSE)\b/.test(cmd)) changes.push(cmd);
			if (cmd.startsWith("UID EXPUNGE ")) {
				if (state.failDelete) {
					send(`${tag} NO failed`);
					return;
				}
				const uid = Number(parts[2]);
				send(`* ${ids.indexOf(uid) + 1} EXPUNGE`);
				messages.delete(uid);
			}
			if (cmd === "LOGOUT") send("* BYE");
			send(`${tag} OK done`);
		});
	});
	return { messages, changes, state, server };
}

describe.skipIf(!process.env.DATABASE_URL)("IMAP lifecycle", () => {
	it("deletes only verified complete new imports or confirmed owner selections", async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const { captures, documents, orders, orderCaptures } = await import(
			"#/features/ledger/schema"
		);
		const { auditEvents } = await import("#/integrations/audit-log/schema");
		const { ingressSources } = await import("../schema");
		const { encryptSecret } = await import(
			"#/features/connectors/crypto.server"
		);
		const { pollSource } = await import("../poll.server");
		const { imapConfigSchema, updatedImapCursor } = await import(
			"../sources/imap.server"
		);
		const { mailboxStateForOwner, deleteMailboxMessageForOwner } = await import(
			"./mailbox.server"
		);
		const { messages, changes, state, server } = fakeMailbox();
		const ownerId = crypto.randomUUID();
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		try {
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("no fixture port");
			await db.insert(user).values({
				id: ownerId,
				name: "Fixture",
				email: `${ownerId}@example.test`,
			});
			const config = {
				host: address.address,
				port: address.port,
				tls: false,
				backfillDays: 0,
			};
			expect(imapConfigSchema.parse(config).deleteAfterImport).toBe(false);
			const enabled = { ...config, deleteAfterImport: true };
			expect(
				imapConfigSchema.safeParse({ ...enabled, moveTo: "Archive" }).success,
			).toBe(false);
			const [source] = await db
				.insert(ingressSources)
				.values({
					ownerId,
					name: "Test",
					kind: "imap",
					config: enabled,
					secretCiphertext: encryptSecret({
						username: "test",
						password: crypto.randomUUID(),
					}),
				})
				.returning();
			const poll = () => pollSource(source.id, ownerId);
			const capture = async (uid: number) => {
				const [row] = await db
					.select()
					.from(captures)
					.where(
						and(
							eq(captures.ownerId, ownerId),
							eq(captures.sourceRef, `${uid}@example.test`),
						),
					);
				return row;
			};
			expect(await poll()).toMatchObject({ created: 1 });
			messages.set(2, email(2));
			messages.set(3, email(3));
			messages.set(4, email(4, "application/octet-stream"));
			messages.set(5, email(5, "application/pdf"));
			messages.set(6, `${email(2)}other`);
			messages.set(7, email(7));
			messages.set(8, email(8, "application/pdf"));
			expect(await poll()).toMatchObject({
				created: 6,
				summary: expect.stringContaining("1 conflicting"),
			});
			await poll(); // parser jobs still pending
			expect(changes).toEqual([]);
			const [order] = await db
				.insert(orders)
				.values({
					ownerId,
					source: "generic",
					externalOrderId: "example",
					totalMinor: 500,
					currency: "USD",
				})
				.returning();
			for (const uid of [1, 2, 3, 4, 5, 7, 8]) {
				const { id } = await capture(uid);
				await db
					.update(captures)
					.set({
						status: uid === 3 ? "needs_review" : "parsed",
						ordersFound: 1,
						parsedAt: new Date(),
						parserId: uid === 5 || uid === 8 ? "email-attachments" : "email",
					})
					.where(and(eq(captures.ownerId, ownerId), eq(captures.id, id)));
				if (uid !== 7)
					await db.insert(orderCaptures).values({
						orderId: order.id,
						captureId: id,
						supportedByParser: true,
					});
			}
			const linked = (await capture(8)).bodyJson as EmailCaptureBody;
			await db
				.update(documents)
				.set({ orderId: order.id })
				.where(
					and(
						eq(documents.ownerId, ownerId),
						eq(documents.id, linked.attachments[0].documentId),
					),
				);
			expect(await poll()).toMatchObject({
				summary: expect.stringContaining("2 removed"),
			});
			expect([...messages.keys()]).toEqual([1, 3, 4, 5, 6, 7]);
			expect(changes).toEqual([
				expect.stringMatching(/^UID STORE 2 /),
				"UID EXPUNGE 2",
				expect.stringMatching(/^UID STORE 8 /),
				"UID EXPUNGE 8",
			]);
			const imported = await capture(2);
			expect(await mailboxStateForOwner(ownerId, imported.id)).toMatchObject({
				deleted: true,
				canDelete: false,
			});
			expect(
				(await deleteMailboxMessageForOwner(ownerId, imported.id)).ok,
			).toBe(true);
			const junk = await capture(3);
			const body = junk.bodyJson as EmailCaptureBody;
			delete body.channel.uidValidity; // pre-upgrade capture
			await db
				.update(captures)
				.set({ bodyJson: body })
				.where(and(eq(captures.ownerId, ownerId), eq(captures.id, junk.id)));
			const remove = () => deleteMailboxMessageForOwner(ownerId, junk.id);
			expect(
				(await deleteMailboxMessageForOwner(crypto.randomUUID(), junk.id)).ok,
			).toBe(false);
			state.uidPlus = false;
			expect((await remove()).ok).toBe(false);
			state.uidPlus = true;
			state.validity++;
			expect((await remove()).ok).toBe(false);
			state.validity--;
			messages.set(3, email(30));
			expect((await remove()).ok).toBe(false);
			messages.set(3, email(3));
			expect(changes).toHaveLength(4);
			state.failDelete = true;
			expect((await remove()).ok).toBe(false);
			expect(changes.at(-1)).toMatch(/^UID STORE 3 -FLAGS/);
			state.failDelete = false;
			expect((await remove()).ok).toBe(true);
			expect(messages.has(3)).toBe(false);
			expect((await capture(3)).documentId).toBe(junk.documentId);
			const successes = await db
				.select()
				.from(auditEvents)
				.where(
					and(
						eq(auditEvents.actorId, ownerId),
						eq(auditEvents.action, "imap.delete"),
						eq(auditEvents.outcome, "success"),
					),
				);
			expect(successes.map((row) => row.actorType).sort()).toEqual([
				"system",
				"system",
				"user",
			]);
			const cursor = updatedImapCursor(
				source,
				imapConfigSchema.parse(enabled),
				true,
				true,
			);
			await db
				.update(ingressSources)
				.set({ cursor: { ...cursor, lastUid: 7, uidValidity: "81" } })
				.where(
					and(
						eq(ingressSources.ownerId, ownerId),
						eq(ingressSources.id, source.id),
					),
				);
			expect(
				await mailboxStateForOwner(ownerId, (await capture(1)).id),
			).toMatchObject({ canDelete: false });
		} finally {
			server.close();
			await db.delete(auditEvents).where(eq(auditEvents.actorId, ownerId));
			await db.delete(user).where(eq(user.id, ownerId));
		}
	}, 20000);
});
