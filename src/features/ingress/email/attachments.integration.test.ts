import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeTestPdf } from "../documents/test-pdf";

const objects = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("#/lib/storage.server", () => ({
	getApplicationStorage: () => ({
		getObject: async (key: string) => ({
			body: { transformToByteArray: async () => objects.get(key) },
		}),
	}),
}));

describe.skipIf(!process.env.DATABASE_URL)(
	"email attachment reconciliation",
	async () => {
		const { db } = await import("#/db");
		const { captures, documents, orders, user } = await import("#/db/schema");
		const { orderPayments } = await import("#/features/ledger/payments-schema");
		const { processCapture } = await import("#/features/ledger/process.server");
		const ownerId = crypto.randomUUID();
		const other = crypto.randomUUID();
		beforeAll(async () => {
			await db.insert(user).values(
				[ownerId, other].map((id) => ({
					id,
					name: "Test",
					email: `${id}@example.test`,
				})),
			);
		});
		afterAll(async () => {
			await db.delete(user).where(inArray(user.id, [ownerId, other]));
		});
		async function pdf(number: string, owner = ownerId) {
			const id = crypto.randomUUID();
			const bytes = makeTestPdf([
				{ x: 50, y: 740, size: 22, text: "Fabrikam Tools" },
				{ x: 380, y: 700, size: 10, text: `Order #: ${number}` },
				{ x: 380, y: 686, size: 10, text: "Order Date: 2026-02-01" },
				{ x: 400, y: 200, size: 10, text: "Subtotal: $40.00" },
				{ x: 400, y: 186, size: 10, text: "Tax: $3.20" },
				{ x: 400, y: 172, size: 10, text: "Total: $43.20" },
			]);
			objects.set(id, bytes);
			await db.insert(documents).values({
				id,
				ownerId: owner,
				storageKey: id,
				sha256: id,
				kind: "invoice",
				fileName: "invoice.pdf",
				contentType: "application/pdf",
				sizeBytes: bytes.length,
			});
			return id;
		}
		async function message(
			ids: string[],
			text = "Invoice attached.",
			host = "fabrikam.test",
		) {
			const id = crypto.randomUUID();
			await db.insert(captures).values({
				id,
				ownerId,
				channel: "email",
				kind: "email",
				source: "generic",
				trigger: "manual",
				contentHash: id,
				capturedAt: new Date(),
				pageUrl: `email:${id}`,
				bodyText: text,
				bodyJson: {
					version: 1,
					from: { address: `orders@${host}` },
					subject: "Order confirmation",
					attachments: ids.map((documentId) => ({
						documentId,
						fileName: "invoice.pdf",
						contentType: "application/pdf",
						size: objects.get(documentId)?.length,
					})),
				},
			});
			await processCapture(id);
			const [row] = await db
				.select()
				.from(captures)
				.where(and(eq(captures.ownerId, ownerId), eq(captures.id, id)));
			return row;
		}
		const byNumber = (number: string) =>
			db
				.select()
				.from(orders)
				.where(
					and(
						eq(orders.ownerId, ownerId),
						eq(orders.externalOrderId, `fabrikam.test:${number}`),
					),
				);
		it("keeps one ledger identity, body and link across duplicate files, replays and follow-up messages", async () => {
			const doc = await pdf("MT-55120");
			const row = await message([doc, doc]);
			expect(row).toMatchObject({
				parserId: "email-attachments",
				status: "parsed",
				ordersFound: 1,
				bodyText: "Invoice attached.",
				bodyJson: { version: 1 },
			});
			expect(await processCapture(row.id)).toMatchObject({
				orders: 1,
				created: 0,
			});
			const followup = await message(
				[doc],
				"Order #MT-55120\nOrder total: $43.20",
			);
			expect(followup, followup.error ?? undefined).toMatchObject({
				status: "parsed",
				ordersFound: 1,
			});
			const rows = await byNumber("MT-55120");
			expect(rows).toMatchObject([
				{
					totalMinor: 4320,
					taxMinor: 320,
					currency: "USD",
					orderDate: "2026-02-01",
					orderUrl: "https://fabrikam.test/",
				},
			]);
			expect(
				await db
					.select()
					.from(documents)
					.where(and(eq(documents.ownerId, ownerId), eq(documents.id, doc))),
			).toMatchObject([{ orderId: rows[0].id }]);
			const mismatch = await message([doc], undefined, "different.test");
			expect(mismatch.status).toBe("needs_review");
			expect(
				await db
					.select()
					.from(orders)
					.where(
						and(
							eq(orders.ownerId, ownerId),
							eq(orders.externalOrderId, "different.test:MT-55120"),
						),
					),
			).toHaveLength(0);
		});
		it("withholds the whole email on amount, identity and ownership conflicts", async () => {
			const doc = await pdf("MT-55121");
			for (const text of [
				"Order #MT-55121\nOrder total: $45.20",
				"Order #MT-55321\nOrder total: $43.20",
			]) {
				expect((await message([doc], text)).status).toBe("needs_review");
			}
			expect((await message([doc, await pdf("MT-55122", other)])).status).toBe(
				"needs_review",
			);
			expect(await byNumber("MT-55121")).toHaveLength(0);
			expect(await byNumber("MT-55321")).toHaveLength(0);
			expect(await byNumber("MT-55122")).toHaveLength(0);
		});
		it("rolls back earlier orders and links when a later order has a manual decision or settlement", async () => {
			const first = await pdf("MT-55123");
			const second = await pdf("MT-55124");
			const [prior] = await db
				.insert(orders)
				.values({
					ownerId,
					source: "generic",
					externalOrderId: "fabrikam.test:MT-55124",
					manualFields: ["paymentMethodId"],
				})
				.returning();
			expect((await message([first, second])).status).toBe("needs_review");
			await db
				.update(orders)
				.set({ manualFields: [] })
				.where(and(eq(orders.id, prior.id), eq(orders.ownerId, ownerId)));
			await db.insert(orderPayments).values({
				ownerId,
				id: crypto.randomUUID(),
				orderId: prior.id,
				paidOn: "2026-02-01",
				currency: "USD",
				amountMinor: 4000,
				kind: "deposit",
			});
			expect((await message([first, second])).status).toBe("needs_review");
			expect(await byNumber("MT-55123")).toHaveLength(0);
			expect(await byNumber("MT-55124")).toMatchObject([{ totalMinor: null }]);
			expect(
				await db
					.select()
					.from(documents)
					.where(
						and(
							eq(documents.ownerId, ownerId),
							inArray(documents.id, [first, second]),
						),
					),
			).toMatchObject([{ orderId: null }, { orderId: null }]);
		});
	},
);
