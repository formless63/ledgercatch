import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("./fx.server", () => ({
	ensureFxRates: async () => {},
	loadRateTable: async () => new Map(),
}));
describe.skipIf(!process.env.DATABASE_URL)(
	"reviewed statement decisions",
	async () => {
		const { db } = await import("#/db");
		const { user } = await import("#/db/schema");
		const { orders, paymentMethods } = await import("#/features/ledger/schema");
		const { statementTransactions, transactionMatches } = await import(
			"./schema"
		);
		const {
			getReconcileDataForOwner,
			confirmMatchesForOwner,
			unmatchTransactionForOwner,
		} = await import("./reconcile.server");
		const { importStatementForOwner, setStatementCardForOwner } = await import(
			"./statements.server"
		);
		const ownerId = crypto.randomUUID(),
			a = crypto.randomUUID(),
			b = crypto.randomUUID();
		beforeAll(async () => {
			await db.insert(user).values({
				id: ownerId,
				name: "Reconciliation test",
				email: `${ownerId}@example.test`,
			});
			await db.insert(paymentMethods).values(
				[a, b].map((id, i) => ({
					id,
					ownerId,
					label: "Card",
					last4: String(1000 + i),
				})),
			);
		});
		afterAll(async () => {
			await db.delete(user).where(eq(user.id, ownerId));
		});
		it("preserves repeated statement rows when an unknown card is assigned", async () => {
			const input = {
				fileName: "account.csv",
				bytes: new TextEncoder().encode(
					"Date,Description,Amount\n2026-01-01,Widgets,10.00\n2026-01-01,Widgets,10.00\n",
				),
			};
			const first = await importStatementForOwner(ownerId, input);
			expect(first.inserted).toBe(2);
			await setStatementCardForOwner(ownerId, {
				importId: first.importId,
				paymentMethodId: a,
			});
			expect(await importStatementForOwner(ownerId, input)).toMatchObject({
				inserted: 0,
				duplicates: 2,
			});
		});
		it("atomically rejects hidden rows, stale proposals and partial split groups, and reopens the entire split", async () => {
			const splitId = crypto.randomUUID();
			for (const [i, card] of [a, a, b].entries()) {
				const orderId = i < 2 ? splitId : crypto.randomUUID();
				if (i !== 1)
					await db.insert(orders).values({
						id: orderId,
						ownerId,
						source: "generic",
						externalOrderId: orderId,
						totalMinor: i === 0 ? 2000 : 1000,
						currency: "USD",
					});
				const transactionId = crypto.randomUUID();
				await db.insert(statementTransactions).values({
					id: transactionId,
					ownerId,
					paymentMethodId: card,
					postedDate: "2026-05-01",
					description: "Widgets",
					amountMinor: 1000,
					currency: "USD",
					status: "suggested",
					hash: transactionId,
					raw: {},
				});
				await db.insert(transactionMatches).values({
					ownerId,
					transactionId,
					orderId,
					score: 0.95,
					kind: i === 2 ? "single" : "split",
					groupKey: i === 2 ? null : "split",
					reasons: [],
				});
			}
			const filter = { paymentMethodId: a };
			const all = await getReconcileDataForOwner(ownerId);
			const view = () => getReconcileDataForOwner(ownerId, filter);
			const { suggested } = await view();
			expect(suggested).toHaveLength(2);
			const confirm = (matches: { id: string; version: string }[]) =>
				confirmMatchesForOwner(ownerId, { ...filter, minScore: 0.9, matches });
			await expect(confirm(all.suggested)).rejects.toThrow(/changed/);
			await expect(confirm(suggested.slice(0, 1))).rejects.toThrow(/changed/);
			await db
				.update(orders)
				.set({ merchantName: "Changed" })
				.where(and(eq(orders.ownerId, ownerId), eq(orders.id, splitId)));
			await expect(confirm(suggested)).rejects.toThrow(/changed/);
			expect(await confirm((await view()).suggested)).toMatchObject({
				confirmed: 2,
			});
			expect((await getReconcileDataForOwner(ownerId)).suggested).toHaveLength(
				1,
			);
			const { confirmed } = await view();
			expect(confirmed).toHaveLength(2);
			await expect(
				unmatchTransactionForOwner(ownerId, {
					...filter,
					matches: confirmed.slice(0, 1),
				}),
			).rejects.toThrow(/changed/);
			expect(
				await unmatchTransactionForOwner(ownerId, {
					...filter,
					matches: confirmed,
				}),
			).toMatchObject({ changed: 2 });
			expect((await view()).confirmed).toHaveLength(0);
		});
	},
);
