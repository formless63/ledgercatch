import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { db } from "#/db";
import type { ParsedOrder } from "#/features/parsing/types";
import {
	appendAuditEvent,
	createAuditActor,
	createAuditSubject,
} from "#/integrations/audit-log/audit.server";
import { assets, refunds } from "../lifecycle/schema";
import { computeAllocations } from "./allocation";
import { orderIdentityForOwner } from "./identity.server";
import { buildOrderPatch, itemsSearchText, shouldReplaceItems } from "./merge";
import {
	allocations,
	claimLines,
	exports,
	orderCaptures,
	orderItems,
	orders,
	paymentMethods,
	shipments,
} from "./schema";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type Actor =
	| { type: "user"; id: string }
	| { type: "system"; id: string };

export async function audit(
	tx: Tx,
	actor: Actor,
	action: string,
	orderId: string,
	metadata?: Record<string, unknown>,
) {
	await appendAuditEvent(tx, {
		actor: createAuditActor(actor.type, actor.id),
		action,
		subject: createAuditSubject("order", orderId),
		outcome: "success",
		metadata: metadata ?? {},
	});
}

const CARD_BRANDS = [
	"visa",
	"mastercard",
	"amex",
	"american express",
	"discover",
	"jcb",
	"unionpay",
	"paypal",
	"apple pay",
	"google pay",
];

export function brandFromHint(hint: string | undefined): string {
	const lower = (hint ?? "").toLowerCase();
	const brand = CARD_BRANDS.find((b) => lower.includes(b));
	if (!brand) return "card";
	return brand === "american express" ? "amex" : brand.replace(" ", "_");
}

const BRAND_LABELS: Record<string, string> = {
	visa: "Visa",
	mastercard: "Mastercard",
	amex: "Amex",
	discover: "Discover",
	jcb: "JCB",
	unionpay: "UnionPay",
	paypal: "PayPal",
	apple_pay: "Apple Pay",
	google_pay: "Google Pay",
};
function brandLabel(brand: string) {
	return BRAND_LABELS[brand] ?? "Card";
}

/** Find or create the payment method for a card last-4 seen on an order. */
export async function resolvePaymentMethod(
	tx: Tx,
	ownerId: string,
	last4: string,
	hint: string | undefined,
): Promise<string> {
	const brand = brandFromHint(hint);
	const existing = await tx
		.select({ id: paymentMethods.id, brand: paymentMethods.brand })
		.from(paymentMethods)
		.where(
			and(eq(paymentMethods.ownerId, ownerId), eq(paymentMethods.last4, last4)),
		);
	// Same last-4 on different brands are different cards; only merge when one
	// side is the generic "card" (brand unknown).
	const exact =
		existing.find((row) => row.brand === brand) ??
		existing.find((row) => row.brand === "card" || brand === "card");
	if (exact) return exact.id;
	const [created] = await tx
		.insert(paymentMethods)
		.values({
			ownerId,
			// The UI appends ••last4; the label is just the brand until renamed.
			label: brandLabel(brand),
			brand,
			last4,
		})
		.onConflictDoNothing()
		.returning({ id: paymentMethods.id });
	if (created) return created.id;
	const [again] = await tx
		.select({ id: paymentMethods.id })
		.from(paymentMethods)
		.where(
			and(
				eq(paymentMethods.ownerId, ownerId),
				eq(paymentMethods.brand, brand),
				eq(paymentMethods.last4, last4),
			),
		);
	if (!again) throw new Error("Payment method upsert failed");
	return again.id;
}

/** Insert or merge a parsed order. Returns the order id and whether it is new. */
export async function upsertParsedOrder(
	tx: Tx,
	ownerId: string,
	source: string,
	parsed: ParsedOrder,
	captureId: string,
	/** Channel-specific validation after acquiring the order and item locks. */
	checkMerge?: (
		tx: Tx,
		ownerId: string,
		existing: typeof orders.$inferSelect,
		items: (typeof orderItems.$inferSelect)[],
		parsed: ParsedOrder,
	) => Promise<void>,
): Promise<{
	orderId: string;
	created: boolean;
	itemsReplaced: boolean;
	reviewReason?: string;
}> {
	const lookup = () =>
		tx
			.select()
			.from(orders)
			.where(orderIdentityForOwner(ownerId, source, parsed.externalOrderId))
			.for("update");
	// A concurrent merge may commit while the first statement waits on the losing row.
	const existing = (await lookup())[0] ?? (await lookup())[0];
	const currentItems = existing
		? await tx
				.select()
				.from(orderItems)
				.where(eq(orderItems.orderId, existing.id))
				.orderBy(asc(orderItems.position))
				.for("update")
		: [];
	if (existing) await checkMerge?.(tx, ownerId, existing, currentItems, parsed);
	const itemsReplaced = shouldReplaceItems(parsed, currentItems.length);
	const unmatched = new Set(currentItems);
	const incoming =
		itemsReplaced && parsed.items
			? parsed.items.map((item, position) => ({
					position,
					externalItemId: item.externalItemId ?? null,
					title: item.title.slice(0, 1000),
					sku: item.sku ?? null,
					variant: item.variant ?? null,
					quantity: item.quantity > 0 ? item.quantity : 1,
					unitPriceMinor: item.unitPriceMinor ?? null,
					totalMinor:
						item.totalMinor ??
						(item.unitPriceMinor != null
							? Math.round(item.unitPriceMinor * (item.quantity || 1))
							: null),
					imageUrl: item.imageUrl ?? null,
					itemUrl: item.itemUrl ?? null,
				}))
			: [];
	const matches = incoming.map((item) => {
		const candidates = [...unmatched].filter((old) =>
			item.externalItemId && old.externalItemId
				? item.externalItemId === old.externalItemId
				: item.title === old.title &&
					item.sku === old.sku &&
					item.variant === old.variant,
		);
		const prior =
			candidates.find(
				(old) =>
					old.totalMinor === item.totalMinor &&
					old.quantity === item.quantity &&
					old.variant === item.variant &&
					old.sku === item.sku &&
					old.title === item.title,
			) ?? (candidates.length === 1 ? candidates[0] : undefined);
		if (prior) unmatched.delete(prior);
		return { prior, item };
	});
	if (existing) {
		const hold = async (reviewReason: string) => {
			await tx
				.insert(orderCaptures)
				.values({ orderId: existing.id, captureId, supportedByParser: true })
				.onConflictDoUpdate({
					target: [orderCaptures.orderId, orderCaptures.captureId],
					set: { supportedByParser: true },
				});
			await audit(
				tx,
				{ type: "system", id: "ingest" },
				"order.replay_held",
				existing.id,
				{ captureId, reviewReason },
			);
			return {
				orderId: existing.id,
				created: false,
				itemsReplaced: false,
				reviewReason,
			};
		};
		if (
			existing.currency &&
			parsed.currency &&
			parsed.currency.toUpperCase() !== existing.currency
		)
			return hold("Conflicting source currency");
		if (
			existing.source !== source ||
			existing.externalOrderId !== parsed.externalOrderId
		)
			return hold("Capture refers to a merged identity");
		const [protectedRow] = await tx
			.select({ id: allocations.id })
			.from(allocations)
			.where(
				and(
					eq(allocations.orderId, existing.id),
					sql`(${allocations.claimId} is not null or ${allocations.reimbursementStatus} in ('submitted','reimbursed'))`,
				),
			)
			.for("update");
		if (protectedRow) return hold("Order has submitted or paid allocations");
		if (
			existing.totalMinor != null &&
			parsed.totalMinor != null &&
			existing.totalMinor !== parsed.totalMinor &&
			(existing.reviewState !== "inbox" ||
				existing.entityId ||
				currentItems.some((i) => i.entityId || i.categoryId))
		)
			return hold("Reviewed order total changed");
		if (
			itemsReplaced &&
			matches.some(
				({ prior, item }) =>
					prior?.totalMinor != null &&
					item.totalMinor != null &&
					item.totalMinor !== prior.totalMinor &&
					(prior.entityId || prior.categoryId),
			)
		)
			return hold("Assigned item amount changed");
		if (itemsReplaced && unmatched.size) {
			if ([...unmatched].some((row) => row.entityId || row.categoryId))
				return hold("Cannot identify a manually assigned item");
			const lost = [...unmatched].map((row) => row.id);
			const [linked] = await tx
				.select({ id: orderItems.id })
				.from(orderItems)
				.where(
					and(
						eq(orderItems.orderId, existing.id),
						inArray(orderItems.id, lost),
						sql`(exists(select 1 from ${refunds} r where r.owner_id=${ownerId} and r.order_item_id="order_items"."id") or exists(select 1 from ${assets} a where a.owner_id=${ownerId} and a.order_item_id="order_items"."id"))`,
					),
				)
				.limit(1);
			if (linked) return hold("Cannot identify a linked item");
		}
	}
	const patch = buildOrderPatch(existing ?? null, parsed);
	const paymentMethodId =
		parsed.paymentLast4 &&
		!existing?.paymentMethodId &&
		!existing?.manualFields.includes("paymentMethodId")
			? await resolvePaymentMethod(
					tx,
					ownerId,
					parsed.paymentLast4,
					parsed.paymentHint,
				)
			: undefined;

	let orderId: string;
	let created = false;
	if (existing) {
		orderId = existing.id;
		await tx
			.update(orders)
			.set({
				...patch,
				...(paymentMethodId ? { paymentMethodId } : {}),
				lastCapturedAt: new Date(),
				updatedAt: new Date(),
			})
			.where(eq(orders.id, orderId));
	} else {
		const [row] = await tx
			.insert(orders)
			.values({
				ownerId,
				source,
				externalOrderId: parsed.externalOrderId,
				...patch,
				paymentMethodId: paymentMethodId ?? null,
			})
			.returning({ id: orders.id });
		if (!row) throw new Error("Order insert failed");
		orderId = row.id;
		created = true;
	}

	if (parsed.items && itemsReplaced) {
		if (unmatched.size)
			await tx.delete(orderItems).where(
				and(
					eq(orderItems.orderId, orderId),
					inArray(
						orderItems.id,
						[...unmatched].map((row) => row.id),
					),
				),
			);
		for (const { prior, item } of matches) {
			if (prior)
				await tx
					.update(orderItems)
					.set({
						...item,
						externalItemId: item.externalItemId ?? prior.externalItemId,
						unitPriceMinor: item.unitPriceMinor ?? prior.unitPriceMinor,
						totalMinor: item.totalMinor ?? prior.totalMinor,
						imageUrl: item.imageUrl ?? prior.imageUrl,
						itemUrl: item.itemUrl ?? prior.itemUrl,
						sku: item.sku ?? prior.sku,
						variant: item.variant ?? prior.variant,
					})
					.where(
						and(eq(orderItems.id, prior.id), eq(orderItems.orderId, orderId)),
					);
			else await tx.insert(orderItems).values({ orderId, ...item });
		}
		await tx
			.update(orders)
			.set({ itemsText: itemsSearchText(parsed.items) })
			.where(eq(orders.id, orderId));
	}

	for (const shipment of parsed.shipments ?? []) {
		if (!shipment.trackingNumber) continue;
		await tx
			.insert(shipments)
			.values({ orderId, ...shipment })
			.onConflictDoUpdate({
				target: [shipments.orderId, shipments.trackingNumber],
				set: {
					carrier: shipment.carrier,
					status: shipment.status,
					shippedAt: shipment.shippedAt,
					deliveredAt: shipment.deliveredAt,
					etaText: shipment.etaText,
					updatedAt: new Date(),
				},
			});
	}

	await tx
		.insert(orderCaptures)
		.values({ orderId, captureId, supportedByParser: true })
		.onConflictDoUpdate({
			target: [orderCaptures.orderId, orderCaptures.captureId],
			set: { supportedByParser: true },
		});

	return { orderId, created, itemsReplaced };
}

/** Recompute derived allocations for one order (see docs/SPEC.md). */
export async function recomputeAllocations(tx: Tx, orderId: string) {
	const [order] = await tx
		.select({
			currency: orders.currency,
			ownerId: orders.ownerId,
			entityId: orders.entityId,
			totalMinor: orders.totalMinor,
			subtotalMinor: orders.subtotalMinor,
			shippingMinor: orders.shippingMinor,
			taxMinor: orders.taxMinor,
			discountMinor: orders.discountMinor,
			categoryId: orders.categoryId,
			reimbursableOverride: orders.reimbursableOverride,
			paymentMethodId: orders.paymentMethodId,
		})
		.from(orders)
		.where(eq(orders.id, orderId))
		.for("update");
	if (!order) return;
	const items = await tx
		.select({
			totalMinor: orderItems.totalMinor,
			entityId: orderItems.entityId,
			categoryId: orderItems.categoryId,
		})
		.from(orderItems)
		.where(eq(orderItems.orderId, orderId));
	let payingEntityId: string | null = null;
	if (order.paymentMethodId) {
		const [method] = await tx
			.select({ payingEntityId: paymentMethods.payingEntityId })
			.from(paymentMethods)
			.where(eq(paymentMethods.id, order.paymentMethodId));
		payingEntityId = method?.payingEntityId ?? null;
	}
	const existing = await tx
		.select()
		.from(allocations)
		.where(eq(allocations.orderId, orderId))
		.orderBy(allocations.id)
		.for("update");
	const computed = computeAllocations({
		order,
		items,
		payingEntityId,
		existing,
	});
	for (const prev of existing) {
		if (
			!prev.claimId &&
			!["submitted", "reimbursed"].includes(prev.reimbursementStatus)
		)
			continue;
		const next = computed.find((row) => row.entityId === prev.entityId);
		const [snapshot] = prev.claimId
			? await tx
					.select()
					.from(claimLines)
					.where(
						and(
							eq(claimLines.ownerId, order.ownerId),
							eq(claimLines.claimId, prev.claimId),
							eq(claimLines.allocationId, prev.id),
						),
					)
			: [];
		if (
			!next ||
			next.amountMinor !== prev.amountMinor ||
			next.currency !== prev.currency ||
			next.reimbursable !== prev.reimbursable ||
			next.categoryId !== prev.categoryId ||
			(prev.categoryBreakdown &&
				JSON.stringify(
					prev.categoryBreakdown.map((c) => [c.categoryId, c.amountMinor]),
				) !==
					JSON.stringify(
						next.categoryBreakdown.map((c) => [c.categoryId, c.amountMinor]),
					)) ||
			(snapshot &&
				(snapshot.paymentMethodId !== order.paymentMethodId ||
					snapshot.payerEntityId !== payingEntityId))
		)
			throw new Error(
				"Resolve the submitted or paid reimbursement before changing this allocation.",
			);
	}
	for (const prior of existing) {
		const next = computed.find((c) => c.entityId === prior.entityId);
		if (
			next &&
			prior.amountMinor === next.amountMinor &&
			prior.currency === next.currency &&
			prior.categoryId === next.categoryId &&
			prior.reimbursable === next.reimbursable &&
			(!prior.categoryBreakdown ||
				prior.categoryBreakdown.every((p) =>
					next.categoryBreakdown.some(
						(n) =>
							p.categoryId === n.categoryId && p.amountMinor === n.amountMinor,
					),
				))
		)
			continue;
		await tx
			.update(exports)
			.set({
				orderId,
				entityId: prior.entityId,
				status: "stale",
				error: next
					? "Allocation changed. Check the remote posting."
					: "Allocation removed. Check the remote posting.",
			})
			.where(
				and(
					eq(exports.allocationId, prior.id),
					inArray(exports.status, ["sent", "queued", "sending", "failed"]),
				),
			);
	}
	const keep = computed.map((row) => row.entityId);
	if (keep.length === 0) {
		await tx.delete(allocations).where(eq(allocations.orderId, orderId));
		return;
	}
	await tx
		.delete(allocations)
		.where(
			and(
				eq(allocations.orderId, orderId),
				notInArray(allocations.entityId, keep),
			),
		);
	for (const row of computed) {
		await tx
			.insert(allocations)
			.values({ orderId, ...row })
			.onConflictDoUpdate({
				target: [allocations.orderId, allocations.entityId],
				set: {
					categoryId: row.categoryId,
					categoryBreakdown: row.categoryBreakdown,
					amountMinor: row.amountMinor,
					currency: row.currency,
					reimbursable: row.reimbursable,
					reimbursementStatus: row.reimbursementStatus,
					updatedAt: new Date(),
				},
			});
	}
}
