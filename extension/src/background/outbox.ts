import type { CaptureEnvelope, DocumentUploadMeta } from "@app/shared/capture";
import { type DBSchema, type IDBPDatabase, openDB } from "idb";
import { resetForManualRetry, type RetryState } from "@/lib/outbox-policy";
interface ItemBase extends RetryState {
	id: string;
	createdAt: number;
	label: string;
	historyId: string;
	scope: string;
	uncertain: 0 | 1;
}
export interface CaptureItem extends ItemBase {
	type: "capture";
	envelope: CaptureEnvelope;
}
export interface DocumentItem extends ItemBase {
	type: "document";
	meta: DocumentUploadMeta;
	file: Blob;
}
export type OutboxItem = CaptureItem | DocumentItem;
interface OutboxDb extends DBSchema {
	outbox: {
		key: string;
		value: OutboxItem;
		indexes: { due: [string, string, number]; scope: string; uncertain: [string, number] };
	};
	generation: { key: string; value: number };
}
let database: Promise<IDBPDatabase<OutboxDb>> | undefined;
function db() {
	database ??= openDB<OutboxDb>("ledgercatch", 2, {
		upgrade(database, version, _next, tx) {
			const store = version ? tx.objectStore("outbox") : database.createObjectStore("outbox", { keyPath: "id" });
			store.createIndex("due", ["scope", "status", "nextAttemptAt"]);
			store.createIndex("scope", "scope");
			store.createIndex("uncertain", ["scope", "uncertain"]);
			database.createObjectStore("generation");
			// V1 rows have no proven destination. Never include them in a send index.
			if (version === 1)
				void (async () => {
					let cursor = await store.openCursor();
					while (cursor) {
						await cursor.update({ ...cursor.value, scope: "legacy", uncertain: 1 });
						cursor = await cursor.continue();
					}
				})();
		},
	});
	return database;
}
export async function generation(scope: string) {
	return (await (await db()).get("generation", scope)) ?? 0;
}
export async function putItem(item: OutboxItem, version: number, retry = false) {
	const tx = (await db()).transaction(["outbox", "generation"], "readwrite");
	if (((await tx.objectStore("generation").get(item.scope)) ?? 0) !== version) return false;
	const store = tx.objectStore("outbox");
	if (retry && !(await store.getKey(item.id))) return false;
	await store.put(item);
	await tx.done;
	return true;
}
export async function getItem(id: string) {
	return (await db()).get("outbox", id);
}
export async function deleteItem(id: string) {
	await (await db()).delete("outbox", id);
}
function range(scope: string, status: string, until = Infinity) {
	return IDBKeyRange.bound([scope, status, 0], [scope, status, until]);
}
export async function dueKeys(scope: string) {
	return (await db()).getAllKeysFromIndex("outbox", "due", range(scope, "pending", Date.now()), 8);
}
export async function resetItems(scope: string, id?: string) {
	const tx = (await db()).transaction("outbox", "readwrite");
	const index = tx.store.index("scope");
	let cursor = await index.openCursor(scope);
	while (cursor) {
		if (!id || cursor.primaryKey === id) await cursor.update(resetForManualRetry(cursor.value, Date.now()));
		cursor = await cursor.continue();
	}
	await tx.done;
}
export async function clearItems(scope: string) {
	const tx = (await db()).transaction(["outbox", "generation"], "readwrite");
	const versions = tx.objectStore("generation");
	await versions.put(((await versions.get(scope)) ?? 0) + 1, scope);
	const store = tx.objectStore("outbox");
	const ids = await store.index("scope").getAllKeys(scope);
	for (const id of ids) await store.delete(id);
	await tx.done;
	return ids;
}
export async function counts(scope: string) {
	const tx = (await db()).transaction("outbox");
	const index = tx.store.index("due");
	const [pending, failed, unconfirmed, legacy, total] = await Promise.all([
		index.count(range(scope, "pending")),
		index.count(range(scope, "failed")),
		tx.store.index("uncertain").count([scope, 1]),
		tx.store.index("scope").count("legacy"),
		tx.store.count(),
	]);
	return { pending, failed, unconfirmed, legacy, held: total - legacy - pending - failed };
}

// Page actual queued items independently of the bounded activity log. Read
// keys first, then project only this page's metadata, never the entire queue.
export async function unresolvedPage(scope: string, page: number) {
	if (!scope || scope === "legacy") throw new Error("Verify the original account first");
	const size = 10;
	const tx = (await db()).transaction("outbox");
	const ids = await tx.store.index("scope").getAllKeys(scope);
	const pages = Math.max(1, Math.ceil(ids.length / size));
	const current = Math.min(page, pages - 1);
	const rows = [];
	for (const id of ids.slice(current * size, (current + 1) * size)) {
		const item = await tx.store.get(id);
		if (!item || item.scope !== scope) continue;
		rows.push({
			id,
			label: item.label,
			at: item.createdAt,
			status: item.uncertain ? "Unconfirmed" : item.status === "failed" ? "Error" : "Queued",
			error: item.lastError,
		});
	}
	await tx.done;
	return { rows, pages, current, total: ids.length };
}
