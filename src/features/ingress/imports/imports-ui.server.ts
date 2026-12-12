/** Server implementations for the spreadsheet import UI (owner-scoped). */
import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { db } from "#/db";
import { requireUser } from "#/features/ledger/ledger.server";
import { captures } from "#/features/ledger/schema";
import { sendJobInTransaction } from "#/integrations/jobs/client.server";
import { imports, importTemplates } from "../schema";
import {
	loadImportBytes,
	parseMapping,
	previewSpreadsheet,
} from "./files.server";
import { headerSignature } from "./presets";
import type { ImportMapping, ImportPreview } from "./types";

async function ownedImport(ownerId: string, id: string) {
	const [row] = await db
		.select()
		.from(imports)
		.where(and(eq(imports.id, id), eq(imports.ownerId, ownerId)));
	if (!row) throw new Error("NOT_FOUND");
	return row;
}

function summary(row: typeof imports.$inferSelect, rejected = 0) {
	const preview = (row.preview ?? {}) as Partial<ImportPreview>;
	return {
		id: row.id,
		fileName: row.fileName,
		source: row.source,
		status: row.status,
		rowCount: row.rowCount,
		ordersCreated: row.ordersCreated,
		staged: Math.max(
			0,
			(preview.stats?.newCaptures ?? 0) -
				row.ordersCreated -
				row.ordersUpdated -
				rejected,
		),
		rejected: rejected + (preview.stats?.errorRows ?? 0),
		possibleDuplicates: preview.possibleDuplicates?.length ?? 0,
		ordersUpdated: row.ordersUpdated,
		error: row.error,
		createdAt: row.createdAt.toISOString(),
		finishedAt: row.finishedAt?.toISOString() ?? null,
		documentId: row.documentId,
		detected: preview.detected ?? null,
		stats: preview.stats ?? null,
		errors: preview.errors ?? [],
	};
}
export type ImportSummary = ReturnType<typeof summary>;

export async function listImports() {
	const user = await requireUser();
	const rows = await db
		.select()
		.from(imports)
		.where(eq(imports.ownerId, user.id))
		.orderBy(desc(imports.createdAt))
		.limit(50);
	const counts = await rejectedByRun(user.id);
	return rows.map((row) =>
		summary(row, counts.get(String(row.preview?.runId ?? row.id)) ?? 0),
	);
}

async function rejectedByRun(ownerId: string) {
	const run = sql<string>`${captures.bodyJson}->>'runId'`;
	const failures = await db
		.select({ run, count: sql<number>`count(*)::int` })
		.from(captures)
		.where(
			and(
				eq(captures.ownerId, ownerId),
				eq(captures.channel, "import"),
				sql`not (${captures.bodyJson} ? 'committed')`,
				notInArray(captures.status, ["pending", "parsed"]),
			),
		)
		.groupBy(run);
	return new Map(failures.map((r) => [r.run, r.count]));
}
export async function getImport(id: string) {
	const user = await requireUser();
	const row = await ownedImport(user.id, id);
	const preview = (row.preview ?? null) as ImportPreview | null;
	return {
		...summary(
			row,
			(await rejectedByRun(user.id)).get(preview?.runId ?? row.id) ?? 0,
		),
		runId: preview?.runId ?? null,
		review: preview?.possibleDuplicates ?? [],
		templateId: row.templateId,
		preview: preview
			? {
					sheets: preview.sheets ?? [],
					sheet: preview.sheet ?? null,
					headerRow: preview.headerRow ?? 0,
					headers: preview.headers ?? [],
					rows: preview.rows ?? [],
					totalRows: preview.totalRows ?? 0,
					format: preview.format ?? "csv",
				}
			: null,
		mapping: parseMapping(row.mapping),
	};
}

/** Re-read the file using another worksheet and re-detect the mapping. */
export async function changeImportSheet(input: { id: string; sheet: string }) {
	const user = await requireUser();
	const row = await ownedImport(user.id, input.id);
	if (row.status === "mapped" || row.status === "processing")
		throw new Error("Import is running");
	if (!row.documentId) throw new Error("The uploaded file is no longer stored");
	const bytes = await loadImportBytes(user.id, row.documentId);
	const { preview, mapping, templateId } = await previewSpreadsheet({
		ownerId: user.id,
		bytes,
		fileName: row.fileName,
		sheet: input.sheet,
	});
	await db
		.update(imports)
		.set({
			preview,
			mapping,
			templateId,
			source: mapping.source,
			rowCount: preview.totalRows,
			status: "uploaded",
		})
		.where(and(eq(imports.ownerId, user.id), eq(imports.id, row.id)));
	return { ok: true };
}

async function insertTemplate(
	ownerId: string,
	name: string,
	headers: string[],
	mapping: ImportMapping,
) {
	const signature = headerSignature(headers);
	const [existing] = await db
		.select({ id: importTemplates.id })
		.from(importTemplates)
		.where(
			and(eq(importTemplates.ownerId, ownerId), eq(importTemplates.name, name)),
		);
	if (existing) {
		await db
			.update(importTemplates)
			.set({
				source: mapping.source,
				headerSignature: signature,
				mapping,
				options: {},
				updatedAt: new Date(),
			})
			.where(
				and(
					eq(importTemplates.ownerId, ownerId),
					eq(importTemplates.id, existing.id),
				),
			);
		return existing.id;
	}
	const [row] = await db
		.insert(importTemplates)
		.values({
			ownerId,
			name,
			source: mapping.source,
			headerSignature: signature,
			mapping,
			options: {},
		})
		.returning({ id: importTemplates.id });
	return row?.id ?? null;
}

export async function saveImportTemplate(input: {
	id: string;
	name: string;
	mapping: ImportMapping;
}) {
	const user = await requireUser();
	const row = await ownedImport(user.id, input.id);
	if (row.status === "mapped" || row.status === "processing")
		throw new Error("Import is running");
	const headers = (row.preview as Partial<ImportPreview> | null)?.headers ?? [];
	const templateId = await insertTemplate(
		user.id,
		input.name.trim(),
		headers,
		input.mapping,
	);
	await db
		.update(imports)
		.set({
			templateId,
			...(row.status === "uploaded" ? { mapping: input.mapping } : {}),
		})
		.where(and(eq(imports.ownerId, user.id), eq(imports.id, row.id)));
	return { templateId };
}

/** Save the mapping and enqueue imports.process. */
export async function startImport(input: {
	id: string;
	mapping: ImportMapping;
}) {
	const user = await requireUser();
	const row = await ownedImport(user.id, input.id);
	if (row.status === "mapped" || row.status === "processing")
		throw new Error("Import is already running");
	const fields = input.mapping.fields;
	if (!fields.externalOrderId && !fields.total && !fields.title)
		throw new Error("Map at least an order ID, a total or an item title");
	return enqueueImport(
		user.id,
		row,
		{
			...row.preview,
			runId: crypto.randomUUID(),
			decisions: {},
			possibleDuplicates: [],
			stats: undefined,
			errors: [],
		},
		input.mapping,
	);
}

export async function reviewImport(input: {
	id: string;
	runId: string;
	decisions: Array<{ row: number; decision: "keep" | "skip" }>;
}) {
	const user = await requireUser();
	const row = await ownedImport(user.id, input.id);
	const preview = row.preview as Partial<ImportPreview>;
	if (row.status !== "done" || preview.runId !== input.runId)
		throw new Error("Import changed. Refresh before deciding.");
	const decisions = { ...preview.decisions };
	const allowed = new Set(preview.possibleDuplicates?.map((item) => item.row));
	for (const { row, decision } of input.decisions) {
		if (!allowed.delete(row)) throw new Error("Selection changed");
		decisions[String(row)] = decision;
	}
	return enqueueImport(user.id, row, { ...preview, decisions });
}

async function enqueueImport(
	ownerId: string,
	row: typeof imports.$inferSelect,
	preview: Partial<ImportPreview>,
	mapping?: ImportMapping,
) {
	return db.transaction(async (tx) => {
		const [updated] = await tx
			.update(imports)
			.set({
				...(mapping
					? {
							mapping,
							source: mapping.source,
							ordersCreated: 0,
							ordersUpdated: 0,
						}
					: {}),
				preview,
				status: "mapped",
				error: null,
				finishedAt: null,
			})
			.where(
				and(
					eq(imports.id, row.id),
					eq(imports.ownerId, ownerId),
					notInArray(imports.status, ["mapped", "processing"]),
					sql`${imports.preview} is not distinct from ${JSON.stringify(row.preview)}::jsonb`,
				),
			)
			.returning({ id: imports.id });
		if (!updated) throw new Error("Import changed. Refresh before continuing.");
		await sendJobInTransaction(tx, "imports.process", { importId: row.id });
		return { queued: true };
	});
}

export async function deleteImport(id: string) {
	const user = await requireUser();
	const row = await ownedImport(user.id, id);
	if (row.status === "mapped" || row.status === "processing")
		throw new Error("Import is running");
	await db
		.delete(imports)
		.where(and(eq(imports.ownerId, user.id), eq(imports.id, row.id)));
	return { ok: true };
}

export async function listImportTemplates() {
	const user = await requireUser();
	const rows = await db
		.select()
		.from(importTemplates)
		.where(eq(importTemplates.ownerId, user.id))
		.orderBy(importTemplates.name);
	return rows.flatMap((row) => {
		const mapping = parseMapping(row.mapping);
		return mapping
			? [
					{
						id: row.id,
						name: row.name,
						source: row.source,
						mapping,
						updatedAt: row.updatedAt.toISOString(),
					},
				]
			: [];
	});
}

export async function deleteImportTemplate(id: string) {
	const user = await requireUser();
	await db
		.delete(importTemplates)
		.where(
			and(eq(importTemplates.id, id), eq(importTemplates.ownerId, user.id)),
		);
	return { ok: true };
}
