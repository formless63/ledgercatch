/**
 * Accounting connections (per entity) and expense exports.
 * Providers live in src/features/connectors; this module owns persistence,
 * secrets-at-rest and job orchestration.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { encryptSecret } from "#/features/connectors/crypto.server";
import { getProvider, listProviders } from "#/features/connectors/registry";
import {
	errorMessage,
	minorToDecimalString,
} from "#/features/connectors/types";
import { sendJobInTransaction } from "#/integrations/jobs/client.server";
import { contextFor } from "./export-push.server";
import {
	type AcceptedExpense,
	expenseForOwner,
	sameExpense,
} from "./export-snapshot.server";
import { requireUser } from "./ledger.server";
import { audit, type Tx } from "./orders.server";
import {
	allocations,
	connections,
	entities,
	exportAttempts,
	exports,
	orders,
} from "./schema";

export const connectionInput = z.object({
	id: z.string().uuid().optional(),
	provider: z.enum(["custom_http", "invoice_ninja"]),
	name: z.string().trim().min(1).max(120),
	entityId: z.string().uuid(),
	enabled: z.boolean().default(true),
	config: z.record(z.string(), z.unknown()),
	/** Omit to keep the stored secret. */
	secret: z.record(z.string(), z.unknown()).optional(),
});

export function describeProviders() {
	return listProviders().map((provider) => ({
		id: provider.id,
		label: provider.label,
		description: provider.description,
		configFields: provider.configFields,
		secretFields: provider.secretFields,
	}));
}

async function ownedConnection(ownerId: string, id: string) {
	const [row] = await db
		.select()
		.from(connections)
		.where(and(eq(connections.id, id), eq(connections.ownerId, ownerId)));
	if (!row) throw new Error("NOT_FOUND");
	return row;
}

export async function listConnections() {
	return listConnectionsForOwner((await requireUser()).id);
}

export async function listConnectionsForOwner(ownerId: string) {
	const user = { id: ownerId };
	const rows = await db
		.select()
		.from(connections)
		.where(eq(connections.ownerId, user.id))
		.orderBy(asc(connections.name));
	return rows.map(({ secretCiphertext, ...row }) => ({
		...row,
		config: row.config as Record<string, string | Record<string, string>>,
		hasSecret: Boolean(secretCiphertext),
		lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	}));
}

export async function saveConnection(input: z.output<typeof connectionInput>) {
	return saveConnectionForOwner((await requireUser()).id, input);
}

export async function saveConnectionForOwner(
	ownerId: string,
	input: z.output<typeof connectionInput>,
) {
	const user = { id: ownerId };
	const [entity] = await db
		.select({ id: entities.id })
		.from(entities)
		.where(and(eq(entities.id, input.entityId), eq(entities.ownerId, user.id)));
	if (!entity) throw new Error("Unknown entity");
	const provider = getProvider(input.provider);
	const config = provider.configSchema.safeParse(input.config);
	if (!config.success)
		throw new Error(
			`Invalid settings: ${config.error.issues.map((i) => i.message).join("; ")}`,
		);
	let secretCiphertext: string | undefined;
	if (
		input.secret &&
		Object.values(input.secret).some((v) => v !== "" && v != null)
	) {
		const secret = provider.secretSchema.safeParse(input.secret);
		if (!secret.success) throw new Error("Invalid credentials");
		secretCiphertext = encryptSecret(secret.data);
	}
	const values = {
		provider: input.provider,
		name: input.name,
		entityId: input.entityId,
		enabled: input.enabled,
		config: config.data as Record<string, unknown>,
		...(secretCiphertext ? { secretCiphertext } : {}),
		updatedAt: new Date(),
	};
	if (input.id) {
		const current = await ownedConnection(user.id, input.id);
		if (current.provider !== input.provider)
			throw new Error("Create a new connection to change providers");
		// Any configuration change resets the prior test result.
		const endpointChanged =
			JSON.stringify(current.config) !== JSON.stringify(config.data);
		if (
			secretCiphertext ||
			endpointChanged ||
			current.provider !== input.provider
		)
			Object.assign(values, { status: "untested" as const });
		await db
			.update(connections)
			.set(values)
			.where(
				and(eq(connections.id, input.id), eq(connections.ownerId, ownerId)),
			);
		return { id: input.id };
	}
	const [row] = await db
		.insert(connections)
		.values({ ...values, ownerId: user.id })
		.returning({ id: connections.id });
	if (!row) throw new Error("Insert failed");
	return { id: row.id };
}

export async function deleteConnection(id: string) {
	return deleteConnectionForOwner((await requireUser()).id, id);
}

export async function deleteConnectionForOwner(ownerId: string, id: string) {
	const user = { id: ownerId };
	await ownedConnection(user.id, id);
	const [history] = await db
		.select({ id: exports.id })
		.from(exports)
		.innerJoin(connections, eq(connections.id, exports.connectionId))
		.where(and(eq(connections.id, id), eq(connections.ownerId, ownerId)))
		.limit(1);
	if (history)
		throw new Error("This connection has export history. Disable it instead.");
	await db
		.delete(connections)
		.where(and(eq(connections.id, id), eq(connections.ownerId, ownerId)));
	return { ok: true };
}

export async function testConnection(id: string) {
	return testConnectionForOwner((await requireUser()).id, id);
}

export async function testConnectionForOwner(ownerId: string, id: string) {
	const user = { id: ownerId };
	const row = await ownedConnection(user.id, id);
	let result: { ok: boolean; summary?: string; error?: string };
	try {
		const { provider, ctx } = contextFor(row);
		result = await provider.test(ctx);
	} catch (error) {
		result = { ok: false, error: errorMessage(error) };
	}
	await db
		.update(connections)
		.set({
			status: result.ok ? "ok" : "error",
			lastCheckedAt: new Date(),
			lastError: result.ok ? null : (result.error ?? "Unknown error"),
		})
		.where(and(eq(connections.id, id), eq(connections.ownerId, ownerId)));
	return result;
}

export async function connectionOptions(id: string) {
	return connectionOptionsForOwner((await requireUser()).id, id);
}

export async function connectionOptionsForOwner(ownerId: string, id: string) {
	const user = { id: ownerId };
	const row = await ownedConnection(user.id, id);
	const { provider, ctx } = contextFor(row);
	return provider.listOptions(ctx);
}

type Selection = {
	allocationIds?: string[];
	orderIds?: string[];
	connectionId?: string;
	force?: boolean;
	previewHash?: string;
};
async function prepare(tx: Tx, ownerId: string, input: Selection) {
	const where = [
		eq(orders.ownerId, ownerId),
		ne(orders.reviewState, "ignored"),
	];
	if (input.allocationIds?.length)
		where.push(inArray(allocations.id, input.allocationIds));
	else if (input.orderIds?.length)
		where.push(inArray(orders.id, input.orderIds));
	else throw new Error("Nothing selected");
	const targets = await tx
		.select({
			allocationId: allocations.id,
			entityId: allocations.entityId,
			orderId: orders.id,
		})
		.from(allocations)
		.innerJoin(orders, eq(orders.id, allocations.orderId))
		.where(and(...where))
		.orderBy(orders.id, allocations.id)
		.for("update", { of: orders });
	const destinations = await tx
		.select()
		.from(connections)
		.where(
			and(
				eq(connections.ownerId, ownerId),
				eq(connections.enabled, true),
				input.connectionId ? eq(connections.id, input.connectionId) : undefined,
			),
		)
		.orderBy(connections.id)
		.for("share");
	const packages: Array<{
		expense: AcceptedExpense;
		existing?: typeof exports.$inferSelect;
	}> = [];
	let skipped = 0;
	for (const target of targets) {
		const matches = destinations.filter((c) => c.entityId === target.entityId);
		if (!matches.length) skipped++;
		for (const dest of matches) {
			// A reassignment can replace the allocation UUID. Keep the old posting
			// visible until the owner resolves it, even if the new destination differs.
			const [unresolved] = await tx
				.select({ id: exports.id })
				.from(exports)
				.innerJoin(connections, eq(connections.id, exports.connectionId))
				.where(
					and(
						eq(connections.ownerId, ownerId),
						eq(exports.orderId, target.orderId),
						isNull(exports.allocationId),
						isNull(exports.reviewedAt),
						inArray(exports.status, ["sent", "failed", "stale", "sending"]),
					),
				)
				.limit(1);
			if (unresolved) {
				skipped++;
				continue;
			}

			const [existing] = await tx
				.select()
				.from(exports)
				.where(
					and(
						eq(exports.connectionId, dest.id),
						eq(exports.allocationId, target.allocationId),
					),
				)
				.for("update");
			if (
				existing &&
				!existing.reviewedAt &&
				(!["failed", "skipped"].includes(existing.status) ||
					!existing.attemptId)
			) {
				skipped++;
				continue;
			}
			const expense = await expenseForOwner(
				tx,
				ownerId,
				target.allocationId,
				dest,
			);
			if (!expense) {
				skipped++;
				continue;
			}
			packages.push({ expense, existing });
		}
	}
	const hash = createHash("sha256")
		.update(
			JSON.stringify(
				packages.map(({ expense, existing }) => [
					expense,
					existing?.id,
					existing?.attemptId,
					existing?.reviewedAt,
				]),
			),
		)
		.digest("hex");
	return { packages, hash, skipped };
}

export async function previewExports(input: Selection) {
	const ownerId = (await requireUser()).id;
	const { packages, hash, skipped } = await db.transaction((tx) =>
		prepare(tx, ownerId, input),
	);
	return {
		hash,
		skipped,
		lines: packages.map(({ expense: e }) => {
			const s = e.snapshot;
			return [
				`${s.destinationName} · ${s.orderRef}`,
				...s.categories.map(
					(c) =>
						(c.name ?? "Uncategorized") +
						" " +
						minorToDecimalString(c.amountMinor, e.currency) +
						" " +
						e.currency,
				),
				...s.documents.map((d) => d.fileName),
			].join(" · ");
		}),
		mixed: packages.some(
			({ expense: e }) => e.snapshot.mixed && e.snapshot.documents.length > 0,
		),
	};
}
export async function queueExports(input: Selection) {
	return queueExportsForOwner((await requireUser()).id, input);
}
export async function queueExportsForOwner(ownerId: string, input: Selection) {
	return db.transaction(async (tx) => {
		const { packages, hash, skipped } = await prepare(tx, ownerId, input);
		if (input.previewHash && input.previewHash !== hash)
			throw new Error("Export selection changed. Preview it again.");
		let queued = 0;
		for (const { expense, existing } of packages) {
			const {
				allocationId,
				orderId,
				entityId,
				connectionId,
				currency,
				amountMinor,
			} = expense;
			if (
				expense.snapshot.mixed &&
				expense.snapshot.documents.length &&
				!input.previewHash
			)
				throw new Error(
					"Review the complete mixed receipt in the export preview first.",
				);
			const exportId = existing?.id ?? crypto.randomUUID();
			let attemptId = existing?.reviewedAt ? null : existing?.attemptId;
			if (attemptId) {
				const [prior] = await tx
					.select()
					.from(exportAttempts)
					.where(
						and(
							eq(exportAttempts.id, attemptId),
							eq(exportAttempts.ownerId, ownerId),
						),
					);
				if (!prior || !sameExpense(prior, expense))
					throw new Error(
						"Expense changed. Reconcile the previous request before exporting again.",
					);
			} else {
				attemptId = crypto.randomUUID();
				await tx.insert(exportAttempts).values({
					...expense,
					exportId,
					id: attemptId,
					reference:
						(expense.provider === "custom_http" ? "LC-" : "OT-") + attemptId,
				});
			}
			const values = {
				connectionId,
				allocationId,
				orderId,
				entityId,
				currency,
				amountMinor,
				attemptId,
				reviewedAt: null,
				status: "queued" as const,
				error: null,
				startedAt: null,
				remoteId: null,
				remoteUrl: null,
				sentAt: null,
			};
			if (existing)
				await tx
					.update(exports)
					.set(values)
					.where(
						and(
							eq(exports.id, existing.id),
							eq(exports.connectionId, connectionId),
						),
					);
			else await tx.insert(exports).values({ ...values, id: exportId });
			await audit(
				tx,
				{ type: "user", id: ownerId },
				"order.export_queued",
				orderId,
				{ exportId, attemptId, connectionId, amountMinor, currency },
			);
			await sendJobInTransaction(tx, "exports.push", {
				exportId,
				attemptId,
				skipFuzzyDuplicateCheck: false,
			});
			queued++;
		}
		return { queued, skipped };
	});
}

/** The owner has checked the books and reversed any prior posting. Never re-send automatically. */
export async function confirmExportReversed(
	id: string,
	attemptId: string | null,
) {
	const ownerId = (await requireUser()).id;
	return db.transaction(async (tx) => {
		const [row] = await tx
			.update(exports)
			.set({
				reviewedAt: new Date(),
				status: "skipped",
				error: "Owner confirmed external reversal or no posting.",
			})
			.where(
				and(
					eq(exports.id, id),
					inArray(
						exports.connectionId,
						tx
							.select({ id: connections.id })
							.from(connections)
							.where(eq(connections.ownerId, ownerId)),
					),
					attemptId
						? eq(exports.attemptId, attemptId)
						: isNull(exports.attemptId),
					isNull(exports.reviewedAt),
					inArray(exports.status, ["failed", "stale", "skipped"]),
				),
			)
			.returning();
		if (!row?.orderId)
			throw new Error("Export changed. Refresh the order before confirming.");
		await audit(
			tx,
			{ type: "user", id: ownerId },
			"order.export_reversed",
			row.orderId,
			{ exportId: id, attemptId },
		);
		return { ok: true };
	});
}
