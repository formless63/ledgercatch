/** Worker-side export push (no request/session imports). */
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "#/db";
import { decryptSecret } from "#/features/connectors/crypto.server";
import { buildContext, getProvider } from "#/features/connectors/registry";
import {
	type ConnectorProviderId,
	type ExpenseDocument,
	isConnectorError,
	minorToDecimalString,
} from "#/features/connectors/types";
import { eligibleDocumentForOrder } from "./attachment-scope";
import { readDocumentBytes } from "./documents.server";
import { expenseForOwner, sameExpense } from "./export-snapshot.server";
import { audit } from "./orders.server";
import {
	connections,
	documents,
	exportAttempts,
	exportReceipts,
	exports,
} from "./schema";
import { recordExportOutcome } from "./transitions.server";

export function contextFor(row: typeof connections.$inferSelect) {
	const provider = getProvider(row.provider as ConnectorProviderId);
	if (!provider)
		throw new Error(
			"Unsupported connection provider; retire this connection before exporting",
		);
	const secret = row.secretCiphertext
		? decryptSecret(row.secretCiphertext)
		: {};
	return { provider, ctx: buildContext(provider, row.config, secret) };
}

/** A worker can own only the queued revision named in its job. */
export async function pushExport(
	exportId: string,
	_skipFuzzyDuplicateCheck: boolean,
	attemptId?: string,
	terminal = false,
) {
	const [row] = await db
		.select({ connection: connections, attempt: exportAttempts })
		.from(exports)
		.innerJoin(connections, eq(connections.id, exports.connectionId))
		.innerJoin(
			exportAttempts,
			and(
				eq(exportAttempts.ownerId, connections.ownerId),
				eq(exportAttempts.id, exports.attemptId),
				eq(exportAttempts.exportId, exports.id),
				eq(exportAttempts.connectionId, connections.id),
			),
		)
		.where(
			and(
				eq(exports.id, exportId),
				eq(exports.status, "queued"),
				attemptId ? eq(exports.attemptId, attemptId) : undefined,
			),
		);
	if (!row || !attemptId) return { skipped: "missing or obsolete request" };
	const { connection, attempt: a } = row;
	const { snapshot: s, ownerId } = a;
	const scope = and(
		eq(exports.id, exportId),
		eq(exports.connectionId, connection.id),
		eq(exports.attemptId, attemptId),
	);
	const [lease] = await db
		.update(exports)
		.set({
			status: "sending",
			attempts: sql`${exports.attempts}+1`,
			startedAt: new Date(),
		})
		.where(and(scope, eq(exports.status, "queued")))
		.returning();
	if (!lease) return { skipped: "already claimed" };
	let remoteId: string | null = null,
		remoteUrl: string | null = null;
	const finish = async (
		status: "failed" | "queued" | "stale" | "sent",
		error: string | null,
	) =>
		db.transaction(async (tx) => {
			const [done] = await tx
				.update(exports)
				.set({
					status,
					error,
					remoteId,
					remoteUrl,
					sentAt: status === "sent" ? new Date() : null,
				})
				.where(
					and(
						scope,
						eq(exports.status, "sending"),
						eq(exports.attempts, lease.attempts),
					),
				)
				.returning();
			if (!done) return { skipped: "changed during delivery" };
			await audit(
				tx,
				{ type: "system", id: "exports" },
				"order.exported",
				a.orderId,
				{ exportId, attemptId, connectionId: connection.id, status },
			);
			await recordExportOutcome(tx, ownerId, done);
			return { status };
		});
	const current = async () =>
		db.transaction(async (tx) => {
			const [dest] = await tx
				.select()
				.from(connections)
				.where(
					and(
						eq(connections.id, a.connectionId),
						eq(connections.ownerId, ownerId),
					),
				);
			const live =
				dest && (await expenseForOwner(tx, ownerId, a.allocationId, dest));
			return !!live && sameExpense(a, live);
		});
	try {
		const { provider, ctx } = contextFor(connection);
		for (const [index, part] of s.categories.entries()) {
			const reference =
				s.categories.length === 1 ? a.reference : `${a.reference}-${index + 1}`;
			const [prior] = await db
				.select()
				.from(exportReceipts)
				.where(
					and(
						eq(exportReceipts.ownerId, ownerId),
						eq(exportReceipts.attemptId, a.id),
						eq(exportReceipts.reference, reference),
					),
				);
			if (prior) {
				remoteId = prior.remoteId;
				remoteUrl = prior.remoteUrl;
				continue;
			}
			if (!(await current()))
				return finish(
					"stale",
					"Source, files or destination changed. Review the previous request.",
				);
			const files: ExpenseDocument[] = s.documents.map((doc) => ({
				...doc,
				load: async () => {
					const [file] = await db
						.select({ key: documents.storageKey })
						.from(documents)
						.where(
							and(
								eq(documents.id, doc.id),
								eligibleDocumentForOrder(ownerId, a.orderId),
								eq(documents.sha256, doc.sha256),
							),
						);
					if (!file) throw new Error("Document no longer eligible");
					const bytes = await readDocumentBytes(file.key);
					if (
						bytes.byteLength !== doc.sizeBytes ||
						createHash("sha256").update(bytes).digest("hex") !== doc.sha256
					)
						throw new Error("Document verification failed");
					return bytes;
				},
			}));
			const result = await provider.pushExpense(
				ctx,
				{
					reference,
					orderRef: s.orderRef,
					date: s.date,
					vendorName: s.vendorName,
					amount: minorToDecimalString(part.amountMinor, a.currency),
					currency: a.currency,
					memo: [
						s.orderRef,
						part.name,
						s.mixed ? "Split allocation" : null,
						s.reimbursable ? "Reimbursable" : null,
					]
						.filter(Boolean)
						.join(" · "),
					expenseAccountId: part.expenseAccountId,
					paymentAccountId: s.paymentAccountId,
					reimbursable: s.reimbursable,
					lineSummary: part.lineSummary,
					documents: files,
				},
				{ skipFuzzyDuplicateCheck: false },
			);
			remoteId = result.remoteId ?? null;
			remoteUrl = result.remoteUrl ?? null;
			if (
				!remoteId ||
				(result.status === "duplicate" && !result.exact) ||
				result.warnings.length
			)
				return finish(
					"stale",
					"Verify the remote amount, currency, category and receipt uploads before correcting this request.",
				);
			await db
				.insert(exportReceipts)
				.values({ attemptId: a.id, ownerId, reference, remoteId, remoteUrl })
				.onConflictDoNothing();
		}
		if (!(await current()))
			return finish(
				"stale",
				"Ledger changed during delivery. Check the remote posting.",
			);
		return finish("sent", null);
	} catch (error) {
		const retry = isConnectorError(error) && error.retryable && !terminal;
		const message = isConnectorError(error)
			? error.message.slice(0, 500)
			: "Delivery could not be verified. Check the connection and remote posting.";
		const result = await finish(retry ? "queued" : "failed", message);
		if (retry) throw error;
		return result;
	}
}
