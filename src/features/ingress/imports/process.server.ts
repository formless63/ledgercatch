/**
 * Job `imports.process {importId}`: read the stored spreadsheet, group rows
 * into orders with the saved mapping and create one capture per order
 * (channel "import", kind "import_row"). Parsing/merging then happens in the
 * normal captures.process pipeline.
 *
 * Idempotency: sourceRef = hash(source, pageUrl, order content), so importing
 * the same file twice creates no new captures.
 *
 * Generic imports (source "generic", e.g. PayPal or "other store" files):
 * process.server namespaces generic order ids by the host of orderUrl or the
 * capture pageUrl. Import captures therefore use pageUrl
 * `import://<merchant-slug>` so "#1001" from two merchants never merges
 * (stored key `<merchant-slug>:1001`) unless the row has its own http(s)
 * order URL, whose host is used instead.
 */
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "#/db";
import { captures } from "#/features/ledger/schema";
import { createServerCapture } from "../captures.server";
import { imports } from "../schema";
import { loadImportBytes, MAX_IMPORT_ROWS, parseMapping } from "./files.server";
import { importSourceRef } from "./keys.server";
import { readSpreadsheet, splitHeader } from "./read.server";
import { buildOrders, merchantSlug } from "./transform";
import type { ImportPreview, ImportStats } from "./types";

export function importPageUrl(source: string, merchantName?: string) {
	return source === "generic"
		? `import://${merchantSlug(merchantName)}`
		: `import://${source}`;
}

export async function processImport(importId: string) {
	const [row] = await db.select().from(imports).where(eq(imports.id, importId));
	if (!row) return { skipped: "missing" };
	// Retries after a crash simply run again: captures are idempotent.
	const scope = and(eq(imports.id, importId), eq(imports.ownerId, row.ownerId));
	const fail = async (message: string) => {
		await db
			.update(imports)
			.set({
				status: "failed",
				error: message.slice(0, 2000),
				finishedAt: new Date(),
			})
			.where(scope);
		return { failed: message };
	};
	const mapping = parseMapping(row.mapping);
	if (!mapping) return fail("No valid column mapping saved");
	if (!row.documentId) return fail("The uploaded file is no longer stored");
	await db
		.update(imports)
		.set({ status: "processing", error: null, finishedAt: null })
		.where(scope);

	try {
		const preview = (row.preview ?? {}) as Partial<ImportPreview>;
		const bytes = await loadImportBytes(row.ownerId, row.documentId);
		const read = await readSpreadsheet(bytes, row.fileName, {
			sheet: preview.sheet ?? null,
			maxRows: MAX_IMPORT_ROWS + (preview.headerRow ?? 0) + 1,
		});
		const { headerRow, headers, data } = splitHeader(
			read.rows,
			preview.headerRow,
		);
		const result = buildOrders({
			headers,
			rows: data.slice(0, MAX_IMPORT_ROWS),
			mapping,
			fileName: row.fileName,
			firstRowNumber: headerRow + 2,
			maxErrors: 100,
			digest: (value) => createHash("sha256").update(value).digest("hex"),
		});
		const errors = [...result.errors];
		const stats: ImportStats = {
			orders: result.orders.length,
			newCaptures: 0,
			unchanged: 0,
			skippedRows: result.skippedRows,
			errorRows: result.errorRows,
		};
		const possibleDuplicates: NonNullable<ImportPreview["possibleDuplicates"]> =
			[];
		const runId = preview.runId ?? row.id;
		const sheet = preview.sheet ?? "";
		const sheetKey = createHash("sha256")
			.update(bytes)
			.update(JSON.stringify(sheet))
			.digest("hex")
			.slice(0, 32);
		const originalRows = new Map<string, string>();
		// The first capture claims the row fingerprint. Later files must be
		// reviewed before creating an additional order with that fingerprint.
		const previous = !mapping.fields.externalOrderId
			? await db
					.select({
						key: sql<string>`${captures.bodyJson}->>'rowKey'`,
						file: captures.pageTitle,
						id: captures.id,
						sheetKey: sql<string>`${captures.bodyJson}->>'sheetKey'`,
						externalId: sql<string>`${captures.bodyJson}->'order'->>'externalOrderId'`,
					})
					.from(captures)
					.where(
						and(
							eq(captures.ownerId, row.ownerId),
							eq(captures.channel, "import"),
							eq(captures.source, mapping.source),
							sql`${captures.bodyJson} ? 'rowKey'`,
						),
					)
			: [];
		const byKey = new Map(previous.map((prev) => [prev.key, prev]));
		for (const prev of previous)
			if (prev.sheetKey === sheetKey)
				originalRows.set(prev.key, prev.externalId);
		for (const imported of result.orders) {
			const { order } = imported;
			const pageUrl = importPageUrl(mapping.source, order.merchantName);
			const number = imported.rows[0] ?? 0;
			const rowKey = mapping.fields.externalOrderId
				? undefined
				: order.externalOrderId;
			const decision = preview.decisions?.[String(number)];
			const hold = (prior: { id: string; file: string }) => {
				possibleDuplicates.push({
					row: number,
					previousFile: prior.file,
					previousId: prior.id,
					description: [
						order.orderDate,
						order.merchantName,
						order.items?.[0]?.title,
						order.totalMinor != null
							? `${order.totalMinor} minor units ${order.currency ?? ""}`
							: null,
						order.paymentHint,
					]
						.filter(Boolean)
						.join(" · "),
				});
			};
			if (rowKey) {
				const prior = byKey.get(rowKey);
				if (originalRows.has(rowKey))
					order.externalOrderId = originalRows.get(rowKey) ?? rowKey;
				else if (decision === "skip") {
					stats.unchanged++;
					continue;
				} else if (decision === "keep")
					order.externalOrderId = `${rowKey}-${sheetKey}`;
				else if (prior) {
					hold(prior);
					continue;
				}
			}
			try {
				const { created, captureId } = await createServerCapture({
					ownerId: row.ownerId,
					channel: "import",
					kind: "import_row",
					sourceRef: importSourceRef(mapping.source, pageUrl, order),
					source: mapping.source,
					pageType: "order_detail",
					pageUrl,
					pageTitle: row.fileName,
					bodyJson: { importId, runId, order, rowKey, sheetKey },
					documentId: row.documentId,
					note: `Import ${row.fileName} rows ${imported.rows.slice(0, 5).join(", ")}${imported.rows.length > 5 ? "…" : ""}`,
					orderIdHints: [order.externalOrderId],
				});
				if (created) stats.newCaptures++;
				else {
					const [prior] = await db
						.select({
							file: captures.pageTitle,
							body: captures.bodyJson,
							id: captures.id,
						})
						.from(captures)
						.where(
							and(
								eq(captures.ownerId, row.ownerId),
								eq(captures.id, captureId),
							),
						);
					if (!prior) throw new Error("Missing import capture");
					const priorBody = prior.body as { runId?: string; sheetKey?: string };
					if (rowKey && priorBody.sheetKey !== sheetKey) {
						hold(prior);
						continue;
					}
					if (priorBody.runId === runId) stats.newCaptures++;
					else stats.unchanged++;
				}
				if (order.orderDate) {
					if (!stats.minDate || order.orderDate < stats.minDate)
						stats.minDate = order.orderDate;
					if (!stats.maxDate || order.orderDate > stats.maxDate)
						stats.maxDate = order.orderDate;
				}
			} catch {
				stats.errorRows++;
				if (errors.length < 100)
					errors.push({
						row: imported.rows[0] ?? 0,
						message: "Unable to stage purchase. Retry this file.",
					});
			}
		}
		await db
			.update(imports)
			.set({
				status: "done",
				rowCount: result.dataRows,
				finishedAt: new Date(),
				error: read.truncated
					? `Only the first ${MAX_IMPORT_ROWS.toLocaleString("en")} rows were imported`
					: null,
				preview: { ...preview, runId, possibleDuplicates, errors, stats },
			})
			.where(scope);
		return {
			orders: result.orders.length,
			staged: stats.newCaptures,
			duplicates: stats.unchanged,
			review: possibleDuplicates.length,
		};
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
}
