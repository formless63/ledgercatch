/**
 * DB-backed checks for extension enrichment claims. Needs DATABASE_URL (e.g.
 * load .env.local) and applied migrations; skipped otherwise.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("enrichment claims (database)", async () => {
	const { db } = await import("#/db");
	const { user } = await import("#/db/schema");
	const { orders, orderCaptures, captures } = await import(
		"#/features/ledger/schema"
	);
	const { enrichmentTasks } = await import("../schema");
	const { claimEnrichmentTasks, recordEnrichmentResult } = await import(
		"./api.server"
	);

	const ownerId = `enrichment-${crypto.randomUUID()}`;

	beforeAll(async () => {
		await db.insert(user).values({
			id: ownerId,
			name: "Enrichment",
			email: `${ownerId}@example.test`,
		});
		const rows = await db
			.insert(orders)
			.values([
				{ ownerId, source: "aliexpress", externalOrderId: "8299000000000001" },
				{ ownerId, source: "ebay", externalOrderId: "01-00000-00001" },
			])
			.returning({
				id: orders.id,
				source: orders.source,
				externalOrderId: orders.externalOrderId,
			});
		await db.insert(enrichmentTasks).values(
			rows.map((row) => ({
				ownerId,
				orderId: row.id,
				kind: "extension_fetch" as const,
				source: row.source,
				externalOrderId: row.externalOrderId,
				url:
					row.source === "ebay"
						? `https://order.ebay.com/ord/show?orderId=${row.externalOrderId}`
						: `https://www.aliexpress.com/p/order/detail.html?orderId=${row.externalOrderId}`,
			})),
		);
	});

	afterAll(async () => {
		await db
			.delete(enrichmentTasks)
			.where(eq(enrichmentTasks.ownerId, ownerId));
		await db.delete(orders).where(eq(orders.ownerId, ownerId));
		await db.delete(user).where(eq(user.id, ownerId));
	});

	it("leaves skipped sources pending without spending an attempt", async () => {
		const first = await claimEnrichmentTasks(ownerId, 5, ["aliexpress"]);
		expect(first.tasks.map((t) => t.source)).toEqual(["ebay"]);
		expect(first.pending).toBe(0);

		const [waiting] = await db
			.select({
				status: enrichmentTasks.status,
				attempts: enrichmentTasks.attempts,
			})
			.from(enrichmentTasks)
			.where(
				and(
					eq(enrichmentTasks.ownerId, ownerId),
					eq(enrichmentTasks.source, "aliexpress"),
				),
			);
		expect(waiting).toEqual({ status: "pending", attempts: 0 });

		const second = await claimEnrichmentTasks(ownerId, 5);
		expect(second.tasks.map((t) => t.source)).toEqual(["aliexpress"]);
		const task = second.tasks[0];
		if (!task) throw new Error("Expected a leased task");
		const { receiptForOwner, browserAccount, deliveryStatusForOwner } =
			await import("./delivery.server");
		const { extensionActivityForOwner, retryCauseForOwner } = await import(
			"./activity.server"
		);
		const { settleDetailReceiptsForOwner } = await import("./receipts.server");
		await expect(
			recordEnrichmentResult(ownerId, task.id, {
				status: "done",
				lease: task.lease,
			}),
		).rejects.toThrow("Completion requires");
		await expect(
			recordEnrichmentResult(ownerId, task.id, {
				status: "failed",
				lease: crypto.randomUUID(),
			}),
		).rejects.toThrow();
		await recordEnrichmentResult(ownerId, task.id, {
			status: "skipped",
			lease: task.lease,
			defer: true,
		});
		const [next] = (await claimEnrichmentTasks(ownerId, 1)).tasks;
		if (!next) throw new Error("Expected another claim");
		expect(next.lease).not.toEqual(task.lease);
		const client = {
			account: browserAccount(ownerId),
			installation: crypto.randomUUID(),
			build: "a".repeat(12),
			recorder: false,
		};
		const captureId = crypto.randomUUID();
		await db.insert(captures).values({
			ownerId,
			id: captureId,
			source: task.source,
			pageType: "order_detail",
			kind: "html_snapshot",
			trigger: "backfill",
			pageUrl: task.url,
			capturedAt: new Date(),
			contentHash: captureId,
		});
		const current = async () =>
			(
				await db
					.select()
					.from(enrichmentTasks)
					.where(
						and(
							eq(enrichmentTasks.ownerId, ownerId),
							eq(enrichmentTasks.id, task.id),
						),
					)
			)[0];
		await receiptForOwner(
			ownerId,
			client,
			crypto.randomUUID(),
			{ captureId, duplicate: true },
			task,
		);
		expect(await current()).toMatchObject({
			status: "claimed",
			captureId: null,
			attempts: 1,
		});
		await receiptForOwner(
			ownerId,
			client,
			captureId,
			{ captureId, duplicate: false },
			next,
		);
		expect(await current()).toMatchObject({ status: "claimed", captureId });
		const [other] = await db
			.select()
			.from(orders)
			.where(and(eq(orders.ownerId, ownerId), eq(orders.source, "ebay")));
		if (!other) throw new Error("Expected second order");
		await db.transaction(async (tx) => {
			await tx
				.insert(orderCaptures)
				.values({ orderId: other.id, captureId, supportedByParser: true });
			await tx
				.update(captures)
				.set({ status: "parsed" })
				.where(and(eq(captures.ownerId, ownerId), eq(captures.id, captureId)));
			await settleDetailReceiptsForOwner(tx, ownerId, captureId);
		});
		expect(await current()).toMatchObject({ status: "failed", captureId });
		expect(
			(await deliveryStatusForOwner(ownerId, crypto.randomUUID(), [captureId]))
				.receipts,
		).toHaveLength(0);
		const activity = await extensionActivityForOwner(
			ownerId,
			client.installation,
		);
		expect(activity.recent).toHaveLength(2);
		expect(activity.failures).toMatchObject([{ source: task.source, n: 1 }]);
		expect(
			await retryCauseForOwner(ownerId, task.source, "Inspect order data"),
		).toBe(1);
		const [last] = (await claimEnrichmentTasks(ownerId, 1)).tasks;
		if (!last) throw new Error("Expected retry");
		const orderId = (await current())?.orderId;
		if (!orderId) throw new Error("Missing task order");
		await db.transaction(async (tx) => {
			await tx
				.insert(orderCaptures)
				.values({ captureId, orderId, supportedByParser: true });
			await tx
				.update(orders)
				.set({ totalMinor: 1200 })
				.where(and(eq(orders.ownerId, ownerId), eq(orders.id, orderId)));
		});
		await receiptForOwner(
			ownerId,
			client,
			crypto.randomUUID(),
			{ captureId, duplicate: true },
			last,
		);
		expect(await current()).toMatchObject({
			status: "done",
			captureId,
			fieldsFilled: ["total"],
		});
	});
});
