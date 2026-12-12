import { afterEach, expect, it, vi } from "vitest";
import type { IngressSourceRow } from "../types";

const record = vi.hoisted(() =>
	vi.fn().mockResolvedValue({ created: true, captureId: "test" }),
);
vi.mock("#/db", () => ({ db: {} }));
vi.mock("#/features/connectors/crypto.server", () => ({
	decryptSecret: () => ({ clientSecret: "test", token: "test" }),
}));
vi.mock("#/features/ledger/documents.server", () => ({
	storeDocument: async () => ({ id: "test" }),
}));
vi.mock("../captures.server", () => ({ createServerCapture: record }));

import { digikeySource } from "./digikey.server";
import { paperlessSource } from "./paperless.server";

afterEach(() => {
	vi.unstubAllGlobals();
	record.mockClear();
});
const source = {
	id: "one",
	ownerId: "owner",
	config: { clientId: "test", baseUrl: "https://source.invalid" },
	secretCiphertext: "test",
} as unknown as IngressSourceRow;

it("resumes a 201-order window without advancing its end date", async () => {
	vi.stubGlobal("fetch", async (url: string) => {
		const page = new URL(url).searchParams.get("PageNumber");
		if (!page) return Response.json({ access_token: "test" });
		return Response.json({
			TotalOrders: 201,
			Orders: Array.from({ length: page === "9" ? 1 : 25 }, (_, i) => ({
				SalesOrders: [{ SalesOrderId: 10000 + Number(page) * 25 + i }],
			})),
		});
	});
	const first = await digikeySource.poll(source);
	expect(first.cursor?.nextPage).toBe(9);
	expect(first.created).toBe(200);
	const second = await digikeySource.poll({
		...source,
		cursor: first.cursor ?? null,
	});
	expect(second.cursor).toEqual({ lastEndDate: first.cursor?.end });
	expect(second.created).toBe(1);
});

it("resumes tied timestamps, records oversized evidence for review and captures revisions", async () => {
	const modified = "2026-01-02T03:04:05Z";
	let title = "Invoice";
	vi.stubGlobal("fetch", async (url: string) => {
		const path = new URL(url).pathname;
		if (path.endsWith("/download/"))
			return new Response("pdf", {
				headers: { "content-length": path.includes("/1/") ? "30000000" : "3" },
			});
		if (path.endsWith("/documents/"))
			return Response.json({
				results: Array.from({ length: 51 }, (_, i) => ({
					id: i + 1,
					modified,
					title,
				})),
			});
		return Response.json({ results: [] });
	});
	const first = await paperlessSource.poll(source);
	expect(record.mock.calls[0]?.[0].bodyJson.paperless.oversized).toBe(true);
	expect(first.cursor).toEqual({ modifiedAfter: modified, lastId: 50 });
	const second = await paperlessSource.poll({
		...source,
		cursor: first.cursor ?? null,
	});
	expect(second.created).toBe(1);
	title = "Receipt";
	await paperlessSource.poll({ ...source, cursor: first.cursor ?? null });
	expect(record.mock.calls[50]?.[0].sourceRef).not.toBe(
		record.mock.calls[51]?.[0].sourceRef,
	);
});
