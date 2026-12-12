import { describe, it, expect, vi } from "vitest";
import { unresolvedPage, resetItems } from "@/background/outbox";

const records = Array.from({ length: 106 }, (_, i) => ({
	id: String(i),
	scope: i === 105 ? "B" : "A",
	status: "failed",
	label: "Invoice " + i,
	attempts: 12,
	createdAt: i,
	uncertain: 0,
	nextAttemptAt: Infinity,
	file: "private bytes",
}));
vi.mock("idb", () => ({
	openDB: async () => ({
		transaction: () => ({
			store: {
				get: async (id: string) => records[Number(id)],
				index: () => ({
					getAllKeys: async (scope: string) => records.filter((x) => x.scope === scope).map((x) => x.id),
					openCursor: async (scope: string) => {
						const entries = records.filter((x) => x.scope === scope);
						function cursor(i: number): unknown {
							const row = entries[i];
							if (!row) return null;
							return {
								value: row,
								primaryKey: row.id,
								update: async (value: unknown) => Object.assign(row, value),
								continue: async () => cursor(i + 1),
							};
						}
						return cursor(0);
					},
				}),
			},
		}),
	}),
}));
describe("destination outbox beyond retained history", () => {
	it("lists every scoped failure, excludes payload bytes and retries only the target", async () => {
		const last = await unresolvedPage("A", 10);
		expect(last.total).toBe(105);
		expect(last.rows.map((x) => x.id)).toEqual(["100", "101", "102", "103", "104"]);
		expect(last.rows[0]).not.toHaveProperty("file");
		await expect(unresolvedPage("legacy", 0)).rejects.toThrow();
		await resetItems("B", "0");
		expect(records[0]?.status).toBe("failed");
		await resetItems("A", "0");
		expect(records.filter((row) => row.status === "pending").map((row) => row.id)).toEqual(["0"]);
	});
});
