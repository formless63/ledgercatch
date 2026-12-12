/**
 * Ledger archive: one ZIP per request with the owner’s ledger as
 * JSON + CSV and all stored document files, written straight to object
 * storage via multipart upload (memory bounded by one part + one document).
 */
import { createHash } from "node:crypto";
import {
	and,
	asc,
	desc,
	eq,
	getTableColumns,
	inArray,
	lt,
	type SQL,
} from "drizzle-orm";
import { db } from "#/db";
import { env } from "#/env";
import {
	appendAuditEvent,
	createAuditActor,
	createAuditSubject,
} from "#/integrations/audit-log/audit.server";
import { getApplicationStorage } from "#/lib/storage.server";
import {
	budgets,
	invoiceNinjaClaimDrafts,
	notificationPreferences,
	paperlessPushes,
} from "../automation/schema";
import {
	enrichmentTasks,
	extensionReceipts,
	imports,
	importTemplates,
	ingressSources,
} from "../ingress/schema";
import { readDocumentBytes } from "../ledger/documents.server";
import { cleanupForOwner } from "../ledger/evidence.server";
import {
	evidenceExceptions,
	pendingDocumentLinks,
} from "../ledger/evidence-schema";
import { orderPayments } from "../ledger/payments-schema";
import {
	allocations,
	captures,
	categories,
	claimLines,
	claims,
	connections,
	documents,
	entities,
	exportAttempts,
	exportReceipts,
	exports,
	ledgerTransitions,
	orderAliases,
	orderCaptures,
	orderItems,
	orders,
	paymentMethods,
	rules,
	shipments,
} from "../ledger/schema";
import {
	assetDocuments,
	assets,
	documentLinks,
	orderDuplicateDismissals,
	refunds,
	shipmentTracking,
} from "../lifecycle/schema";
import {
	allocationTax,
	entitySettings,
	moneySettings,
	statementImports,
	statementTransactions,
	transactionMatches,
} from "../money/schema";
import { captureRetentionSettings } from "../ops/schema";
import { entityShares } from "../sharing/schema";
import { recordsToCsv } from "./csv";
import { openMultipartSink } from "./multipart.server";
import { type ExportArchiveSummary, exportArchives } from "./schema";
import { createZipWriter, safeZipPath, ZipLimitError } from "./zip";

/** Archives are kept this long, then deleted lazily. */
export const EXPORT_ARCHIVE_TTL_MS = 7 * 86_400_000;
const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;
export const EXPORT_FORMAT_VERSION = 2;
const exclusions = [
	"Raw capture bodies, including compacted objects",
	"Secrets, credentials, notification topics, leases, invite tokens and webhook endpoints",
	"Connector and source configuration, sync cursors and diagnostic logs",
	"Authentication, audit, undo history, job, cache, cleanup and archive records",
	"Operator configuration and global exchange rates",
];

function maxArchiveBytes() {
	const raw = Number(process.env.BACKUP_EXPORT_MAX_BYTES);
	return Number.isFinite(raw) && raw > 1024 * 1024 ? raw : DEFAULT_MAX_BYTES;
}

async function auditArchive(
	actor: { type: "user" | "system"; id: string },
	action: string,
	archiveId: string,
	metadata?: Record<string, unknown>,
) {
	await appendAuditEvent(db, {
		actor: createAuditActor(actor.type, actor.id),
		action,
		subject: createAuditSubject("export_archive", archiveId),
		outcome: "success",
		metadata: metadata ?? null,
	}).catch(() => {});
}

function serializeArchive(row: typeof exportArchives.$inferSelect) {
	return {
		id: row.id,
		status: row.status,
		sizeBytes: row.sizeBytes,
		documentCount: row.documentCount,
		summary: row.summary,
		error: row.error,
		createdAt: row.createdAt.toISOString(),
		completedAt: row.completedAt?.toISOString() ?? null,
		expiresAt: row.expiresAt?.toISOString() ?? null,
	};
}
export type ExportArchiveView = ReturnType<typeof serializeArchive>;

/* ───────────────────────── owner API ───────────────────────── */

export async function listExportArchivesForOwner(ownerId: string) {
	await expireArchivesForOwner(ownerId);
	await cleanupForOwner(ownerId);
	const rows = await db
		.select()
		.from(exportArchives)
		.where(eq(exportArchives.ownerId, ownerId))
		.orderBy(desc(exportArchives.createdAt))
		.limit(10);
	return rows.map(serializeArchive);
}

function ownedArchive(ownerId: string, id: string) {
	return and(eq(exportArchives.ownerId, ownerId), eq(exportArchives.id, id));
}
async function removeStoredArchive(row: typeof exportArchives.$inferSelect) {
	if (!row.storageKey) return;
	const storage = getApplicationStorage();
	if (row.uploadId)
		try {
			await storage.abortMultipartUpload(row.storageKey, row.uploadId);
		} catch (error) {
			if (!(error instanceof Error && error.name === "NoSuchUpload"))
				throw error;
		}
	await storage.deleteObject(row.storageKey);
}
async function expireArchivesForOwner(ownerId: string) {
	const stale = await db
		.select()
		.from(exportArchives)
		.where(
			and(
				eq(exportArchives.ownerId, ownerId),
				eq(exportArchives.status, "ready"),
				lt(exportArchives.expiresAt, new Date()),
			),
		);
	for (const row of stale) {
		try {
			await removeStoredArchive(row);
		} catch {
			await db
				.update(exportArchives)
				.set({
					status: "failed",
					error: "Expired archive could not be removed. Retry deletion.",
				})
				.where(ownedArchive(ownerId, row.id));
			continue;
		}
		await db
			.update(exportArchives)
			.set({ status: "expired", storageKey: null })
			.where(ownedArchive(ownerId, row.id));
	}
}

type Enqueue = (name: string, payload: unknown) => Promise<unknown>;

export async function requestExportArchiveForOwner(ownerId: string) {
	const [inFlight] = await db
		.select()
		.from(exportArchives)
		.where(
			and(
				eq(exportArchives.ownerId, ownerId),
				inArray(exportArchives.status, ["queued", "running"]),
			),
		)
		.orderBy(desc(exportArchives.createdAt))
		.limit(1);
	if (
		inFlight &&
		Date.now() - inFlight.createdAt.getTime() < 2 * 60 * 60 * 1000
	)
		return serializeArchive(inFlight);
	const [row] = await db
		.insert(exportArchives)
		.values({ ownerId, status: "queued" })
		.returning();
	if (!row) throw new Error("Could not create export");
	await auditArchive(
		{ type: "user", id: ownerId },
		"backup.export_requested",
		row.id,
	);
	try {
		const { sendJob } = await import("#/integrations/jobs/client.server");
		// "backup.export" is registered by the application job registry.
		await (sendJob as unknown as Enqueue)(EXPORT_ARCHIVE_JOB, {
			archiveId: row.id,
		});
	} catch {
		const [failed] = await db
			.update(exportArchives)
			.set({
				status: "failed",
				error: "Could not queue export. Create another archive.",
			})
			.where(ownedArchive(ownerId, row.id))
			.returning();
		return serializeArchive(failed ?? row);
	}
	return serializeArchive(row);
}

export async function deleteExportArchiveForOwner(
	ownerId: string,
	archiveId: string,
) {
	await db.transaction(async (tx) => {
		const where = ownedArchive(ownerId, archiveId);
		const [row] = await tx
			.select()
			.from(exportArchives)
			.where(where)
			.for("update");
		if (!row) throw new Error("NOT_FOUND");
		if (row.status === "running" || row.status === "queued")
			throw new Error("Export in progress. Delete it when it finishes.");
		try {
			await removeStoredArchive(row);
		} catch {
			throw new Error("Storage unavailable. Retry deletion after it recovers.");
		}
		await tx.delete(exportArchives).where(where);
	});
	await auditArchive(
		{ type: "user", id: ownerId },
		"backup.export_deleted",
		archiveId,
	);
	return { ok: true as const };
}

export async function findReadyArchiveForOwner(
	ownerId: string,
	archiveId: string,
) {
	const [row] = await db
		.select()
		.from(exportArchives)
		.where(
			and(
				eq(exportArchives.id, archiveId),
				eq(exportArchives.ownerId, ownerId),
				eq(exportArchives.status, "ready"),
			),
		);
	if (!row?.storageKey) return null;
	if (row.expiresAt && row.expiresAt < new Date()) return null;
	return row;
}

/* ───────────────────────── job ───────────────────────── */

export const EXPORT_ARCHIVE_JOB = "backup.export";

/** One read-only ledger snapshot. Secrets and capture bodies are excluded. */
type Reader = Pick<typeof db, "select">;
async function collectTables(db: Reader, ownerId: string) {
	const { ntfyTopic: _topic, ...preferences } = getTableColumns(
		notificationPreferences,
	);
	const {
		lease: _lease,
		lastError: _error,
		...enrichment
	} = getTableColumns(enrichmentTasks);
	const { error: _pushErr, ...pushes } = getTableColumns(paperlessPushes);
	const {
		secretCiphertext: _secret,
		config: _config,
		cursor: _cursor,
		lastError: _lastError,
		pushTokenHash: _token,
		...ingress
	} = getTableColumns(ingressSources);
	const ownerDocuments = db
		.select({ id: documents.id })
		.from(documents)
		.where(eq(documents.ownerId, ownerId));
	const ownerAssets = db
		.select({ id: assets.id })
		.from(assets)
		.where(eq(assets.ownerId, ownerId));
	const ownerCaptures = db
		.select({ id: captures.id })
		.from(captures)
		.where(eq(captures.ownerId, ownerId));
	const ownerOrders = db
		.select({ id: orders.id })
		.from(orders)
		.where(eq(orders.ownerId, ownerId));
	const { searchVector: _itemVector, ...itemColumns } =
		getTableColumns(orderItems);
	const { searchVector: _sv, ...orderColumns } = getTableColumns(orders);
	const {
		bodyJson: _bj,
		error: _captureErr,
		requestUrl: _requestUrl,
		bodyText: _bt,
		...captureColumns
	} = getTableColumns(captures);
	const {
		secretCiphertext: _sc,
		config: _connectionConfig,
		lastError: _connectionError,
		...connectionColumns
	} = getTableColumns(connections);
	const { tokenHash: _th, ...shareColumns } = getTableColumns(entityShares);
	const inOwnerOrders = (column: Parameters<typeof inArray>[0]): SQL =>
		inArray(column, ownerOrders);
	const ownerConnections = db
		.select({ id: connections.id })
		.from(connections)
		.where(eq(connections.ownerId, ownerId));

	return {
		entities: await db
			.select()
			.from(entities)
			.where(eq(entities.ownerId, ownerId)),
		categories: await db
			.select()
			.from(categories)
			.where(eq(categories.ownerId, ownerId)),
		payment_methods: await db
			.select()
			.from(paymentMethods)
			.where(eq(paymentMethods.ownerId, ownerId)),
		rules: await db.select().from(rules).where(eq(rules.ownerId, ownerId)),
		orders: await db
			.select(orderColumns)
			.from(orders)
			.where(eq(orders.ownerId, ownerId))
			.orderBy(asc(orders.orderDate)),
		order_items: await db
			.select(itemColumns)
			.from(orderItems)
			.where(inOwnerOrders(orderItems.orderId))
			.orderBy(asc(orderItems.orderId), asc(orderItems.position)),
		shipments: await db
			.select()
			.from(shipments)
			.where(inOwnerOrders(shipments.orderId)),
		allocations: await db
			.select()
			.from(allocations)
			.where(inOwnerOrders(allocations.orderId)),
		claims: await db.select().from(claims).where(eq(claims.ownerId, ownerId)),
		documents: await db
			.select()
			.from(documents)
			.where(eq(documents.ownerId, ownerId))
			.orderBy(asc(documents.createdAt)),
		captures: await db
			.select(captureColumns)
			.from(captures)
			.where(eq(captures.ownerId, ownerId))
			.orderBy(asc(captures.receivedAt)),
		order_captures: await db
			.select()
			.from(orderCaptures)
			.where(
				and(
					inOwnerOrders(orderCaptures.orderId),
					inArray(orderCaptures.captureId, ownerCaptures),
				),
			),
		connections: await db
			.select(connectionColumns)
			.from(connections)
			.where(eq(connections.ownerId, ownerId)),
		exports: await db
			.select()
			.from(exports)
			.where(inArray(exports.connectionId, ownerConnections)),
		entity_shares: await db
			.select(shareColumns)
			.from(entityShares)
			.where(eq(entityShares.ownerId, ownerId)),
		asset_documents: await db
			.select()
			.from(assetDocuments)
			.where(
				and(
					inArray(assetDocuments.assetId, ownerAssets),
					inArray(assetDocuments.documentId, ownerDocuments),
				),
			),
		document_links: await db
			.select()
			.from(documentLinks)
			.where(
				and(
					inOwnerOrders(documentLinks.orderId),
					inArray(documentLinks.documentId, ownerDocuments),
				),
			),
		shipment_tracking: await db
			.select()
			.from(shipmentTracking)
			.where(
				inArray(
					shipmentTracking.shipmentId,
					db
						.select({ id: shipments.id })
						.from(shipments)
						.where(inOwnerOrders(shipments.orderId)),
				),
			),
		claim_lines: await db
			.select()
			.from(claimLines)
			.where(eq(claimLines.ownerId, ownerId)),
		order_aliases: await db
			.select()
			.from(orderAliases)
			.where(eq(orderAliases.ownerId, ownerId)),
		export_receipts: await db
			.select()
			.from(exportReceipts)
			.where(eq(exportReceipts.ownerId, ownerId)),
		export_attempts: await db
			.select()
			.from(exportAttempts)
			.where(eq(exportAttempts.ownerId, ownerId)),
		ledger_transitions: await db
			.select()
			.from(ledgerTransitions)
			.where(eq(ledgerTransitions.ownerId, ownerId)),
		order_payments: await db
			.select()
			.from(orderPayments)
			.where(eq(orderPayments.ownerId, ownerId)),
		evidence_exceptions: await db
			.select()
			.from(evidenceExceptions)
			.where(eq(evidenceExceptions.ownerId, ownerId)),
		pending_document_links: await db
			.select()
			.from(pendingDocumentLinks)
			.where(eq(pendingDocumentLinks.ownerId, ownerId)),
		capture_retention_settings: await db
			.select()
			.from(captureRetentionSettings)
			.where(eq(captureRetentionSettings.ownerId, ownerId)),
		budgets: await db
			.select()
			.from(budgets)
			.where(eq(budgets.ownerId, ownerId)),
		invoice_ninja_claim_drafts: await db
			.select()
			.from(invoiceNinjaClaimDrafts)
			.where(eq(invoiceNinjaClaimDrafts.ownerId, ownerId)),
		paperless_pushes: await db
			.select(pushes)
			.from(paperlessPushes)
			.where(eq(paperlessPushes.ownerId, ownerId)),
		notification_preferences: await db
			.select(preferences)
			.from(notificationPreferences)
			.where(eq(notificationPreferences.ownerId, ownerId)),
		imports: await db
			.select()
			.from(imports)
			.where(eq(imports.ownerId, ownerId)),
		import_templates: await db
			.select()
			.from(importTemplates)
			.where(eq(importTemplates.ownerId, ownerId)),
		extension_receipts: await db
			.select()
			.from(extensionReceipts)
			.where(eq(extensionReceipts.ownerId, ownerId)),
		enrichment_tasks: await db
			.select(enrichment)
			.from(enrichmentTasks)
			.where(eq(enrichmentTasks.ownerId, ownerId)),
		ingress_sources: await db
			.select(ingress)
			.from(ingressSources)
			.where(eq(ingressSources.ownerId, ownerId)),
		refunds: await db
			.select()
			.from(refunds)
			.where(eq(refunds.ownerId, ownerId)),
		assets: await db.select().from(assets).where(eq(assets.ownerId, ownerId)),
		order_duplicate_dismissals: await db
			.select()
			.from(orderDuplicateDismissals)
			.where(eq(orderDuplicateDismissals.ownerId, ownerId)),
		statement_imports: await db
			.select()
			.from(statementImports)
			.where(eq(statementImports.ownerId, ownerId)),
		statement_transactions: await db
			.select()
			.from(statementTransactions)
			.where(eq(statementTransactions.ownerId, ownerId)),
		transaction_matches: await db
			.select()
			.from(transactionMatches)
			.where(eq(transactionMatches.ownerId, ownerId)),
		money_settings: await db
			.select()
			.from(moneySettings)
			.where(eq(moneySettings.ownerId, ownerId)),
		entity_settings: await db
			.select()
			.from(entitySettings)
			.where(eq(entitySettings.ownerId, ownerId)),
		allocation_tax: await db
			.select()
			.from(allocationTax)
			.where(eq(allocationTax.ownerId, ownerId)),
	} satisfies Record<string, Record<string, unknown>[]>;
}

const PRECOMPRESSED =
	/^(image\/(jpeg|png|webp|gif|avif)|application\/(zip|gzip|x-7z|x-rar))/;

function documentPath(
	doc: {
		id: string;
		fileName: string;
		createdAt: Date;
		orderId: string | null;
	},
	order:
		| { orderDate: string | null; source: string; externalOrderId: string }
		| undefined,
) {
	const year = (order?.orderDate ?? doc.createdAt.toISOString()).slice(0, 4);
	const folder = order
		? `${order.source}_${order.externalOrderId}`.slice(0, 80)
		: "unlinked";
	return safeZipPath(
		`documents/${year}/${folder}/${doc.id}-${doc.fileName.slice(0, 120)}`,
	);
}

const README = (appName: string, generatedAt: string) =>
	`${appName} - ledger archive
Generated: ${generatedAt}
Format version: ${EXPORT_FORMAT_VERSION}

data/<table>.json   owner-scoped ledger rows, machine readable
data/<table>.csv    the same rows for spreadsheets (nested values as JSON)
documents/<year>/<store>_<order>/...   stored invoices, receipts and other files
manifest.json       row counts, document index (id -> path) and skipped files

Money columns (*_minor) are integer minor units (cents) in the row's currency.
Check manifest.json for omitted documents, reasons, SHA-256 hashes, links and exclusions.
Create a fresh archive to retry unavailable objects. Operator recovery requires a separate
PostgreSQL backup, object store and encryption configuration. See docs/OPERATIONS.md.
`;

export async function buildExportArchive(archiveId: string) {
	const [row] = await db
		.update(exportArchives)
		.set({ status: "running", startedAt: new Date(), error: null })
		.where(
			and(
				eq(exportArchives.id, archiveId),
				eq(exportArchives.status, "queued"),
			),
		)
		.returning();
	if (!row) return { skipped: true as const };
	const ownerId = row.ownerId;
	const where = ownedArchive(ownerId, archiveId);
	let active: Awaited<ReturnType<typeof openMultipartSink>> | undefined;
	try {
		const storage = getApplicationStorage();
		const key = `${storage.createKey("export-archives")}.zip`;
		await db.update(exportArchives).set({ storageKey: key }).where(where);
		const sink = await openMultipartSink(key, "application/zip");
		active = sink;
		await db
			.update(exportArchives)
			.set({ uploadId: sink.uploadId })
			.where(where);
		const zip = createZipWriter((chunk) => sink.write(chunk), {
			maxBytes: maxArchiveBytes(),
		});
		const generatedAt = new Date().toISOString();
		const tables = await db.transaction((tx) => collectTables(tx, ownerId), {
			isolationLevel: "repeatable read",
			accessMode: "read only",
		});
		const counts: Record<string, number> = {};
		const inventory = tables.documents.map(
			({ storageKey: _key, ...doc }) => doc,
		);
		for (const [name, rows] of Object.entries({
			...tables,
			documents: inventory,
		})) {
			counts[name] = rows.length;
			await zip.add(`data/${name}.json`, JSON.stringify(rows, null, 1));
			await zip.add(`data/${name}.csv`, recordsToCsv(rows));
		}

		const orderById = new Map(tables.orders.map((o) => [o.id, o]));
		const linked = new Map<string, string[]>();
		for (const link of tables.document_links) {
			const ids = linked.get(link.documentId) ?? [];
			ids.push(link.orderId);
			linked.set(link.documentId, ids);
		}
		type Entry = {
			id: string;
			fileName: string;
			orderId: string | null;
			linkedOrderIds: string[];
			sha256: string;
			sizeBytes: number;
		};
		const index: Array<Entry & { path: string }> = [];
		const skipped: Array<Entry & { reason: string }> = [];
		for (const doc of tables.documents) {
			const entry = {
				id: doc.id,
				fileName: doc.fileName,
				orderId: doc.orderId,
				linkedOrderIds: linked.get(doc.id) ?? [],
				sha256: doc.sha256,
				sizeBytes: doc.sizeBytes,
			};
			if (!zip.fits(doc.sizeBytes + 2048)) {
				skipped.push({
					...entry,
					reason: "size_limit",
				});
				continue;
			}
			let bytes: Uint8Array;
			try {
				bytes = await readDocumentBytes(doc.storageKey);
			} catch {
				skipped.push({
					...entry,
					reason: "read_failed",
				});
				continue;
			}
			if (
				bytes.byteLength !== doc.sizeBytes ||
				createHash("sha256").update(bytes).digest("hex") !== doc.sha256
			) {
				skipped.push({ ...entry, reason: "hash_mismatch" });
				continue;
			}
			const path = documentPath(
				doc,
				doc.orderId ? orderById.get(doc.orderId) : undefined,
			);
			try {
				await zip.add(path, bytes, {
					compress: !PRECOMPRESSED.test(doc.contentType),
					modified: doc.createdAt,
				});
			} catch (error) {
				if (!(error instanceof ZipLimitError)) throw error;
				skipped.push({
					...entry,
					reason: "size_limit",
				});
				continue;
			}
			index.push({ ...entry, path });
		}

		const summary: ExportArchiveSummary = {
			formatVersion: EXPORT_FORMAT_VERSION,
			generatedAt,
			counts,
			documents: index.length,
			skippedDocuments: skipped.length,
		};
		await zip.add(
			"manifest.json",
			JSON.stringify({ ...summary, exclusions, index, skipped }, null, 1),
		);
		await zip.add("README.txt", README(env.APP_NAME, generatedAt));
		await zip.finish();
		const { bytes } = await sink.complete();
		const completedAt = new Date();
		await db
			.update(exportArchives)
			.set({
				status: "ready",
				storageKey: key,
				uploadId: null,
				sizeBytes: bytes,
				documentCount: index.length,
				summary,
				completedAt,
				expiresAt: new Date(completedAt.getTime() + EXPORT_ARCHIVE_TTL_MS),
			})
			.where(where);
		await auditArchive(
			{ type: "system", id: "backup" },
			"backup.export_ready",
			archiveId,
			{
				ownerId,
				bytes,
				documents: index.length,
				skipped: skipped.length,
			},
		);
		return { skipped: false as const, bytes, documents: index.length };
	} catch (error) {
		// Keep the key and multipart ID until an explicit deletion confirms cleanup.
		await active?.abort().catch(() => undefined);
		await db
			.update(exportArchives)
			.set({
				status: "failed",
				error:
					error instanceof ZipLimitError
						? "Archive exceeds the size limit."
						: "Archive could not finish. Retry after storage recovers.",
				completedAt: new Date(),
			})
			.where(where);
		throw error;
	}
}
