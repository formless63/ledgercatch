import type { CategoryAmount, ReimbursementStatus } from "./schema";

export type AllocationOrderInput = {
	currency: string | null;
	entityId: string | null;
	totalMinor: number | null;
	subtotalMinor: number | null;
	shippingMinor: number | null;
	taxMinor: number | null;
	discountMinor: number | null;
	categoryId: string | null;
	reimbursableOverride: boolean | null;
};

export type AllocationItemInput = {
	totalMinor: number | null;
	entityId: string | null;
	categoryId: string | null;
};

export type ExistingAllocation = {
	entityId: string;
	reimbursementStatus: ReimbursementStatus;
};

export type ComputedAllocation = {
	categoryBreakdown: CategoryAmount[];
	entityId: string;
	categoryId: string | null;
	amountMinor: number;
	currency: string;
	reimbursable: boolean;
	reimbursementStatus: ReimbursementStatus;
};

/** Order total, falling back to items + charges when the store did not show one. */
export function effectiveTotal(
	order: AllocationOrderInput,
	items: AllocationItemInput[],
): number {
	if (order.totalMinor != null) return order.totalMinor;
	const itemSum = items.reduce((sum, item) => sum + (item.totalMinor ?? 0), 0);
	const base = order.subtotalMinor ?? itemSum;
	return (
		base +
		(order.shippingMinor ?? 0) +
		(order.taxMinor ?? 0) -
		Math.abs(order.discountMinor ?? 0)
	);
}

/** Exact largest-remainder split. Zero-weight participants never receive a cent. */
export function distribute<K extends string | null>(
	total: number,
	weights: Map<K, number>,
	preferred?: K,
) {
	if (!Number.isSafeInteger(total))
		throw new Error("Unsupported allocation amount");
	const sum = [...weights.values()].reduce((s, v) => s + BigInt(v), 0n);
	const parts = [...weights]
		.filter(([, v]) => v > 0)
		.map(([key, value]) => {
			const product = BigInt(Math.abs(total)) * BigInt(value);
			return { key, amount: Number(product / sum), rest: product % sum };
		})
		.sort(
			(a, b) =>
				Number(b.rest - a.rest) ||
				(a.key === preferred
					? -1
					: b.key === preferred
						? 1
						: String(a.key).localeCompare(String(b.key))),
		);
	let remaining = Math.abs(total) - parts.reduce((s, p) => s + p.amount, 0);
	return new Map(
		parts.map(
			({ key, amount }) =>
				[
					key,
					(amount + (remaining-- > 0 ? 1 : 0)) * (total < 0 ? -1 : 1),
				] as const,
		),
	);
}

export function computeAllocations(input: {
	order: AllocationOrderInput;
	items: AllocationItemInput[];
	payingEntityId: string | null;
	existing: ExistingAllocation[];
}): ComputedAllocation[] {
	const { order, items, payingEntityId, existing } = input;
	const primary =
		order.entityId ?? items.find((item) => item.entityId)?.entityId ?? null;
	if (!primary) return [];

	const currency = order.currency ?? "USD";
	const total = effectiveTotal(order, items);

	const weights = new Map<string, number>();
	const categories = new Map<string, Map<string | null, number>>();
	for (const item of items) {
		const entityId = item.entityId ?? primary;
		const weight = Math.max(0, item.totalMinor ?? 0);
		if (!weight) continue;
		weights.set(entityId, (weights.get(entityId) ?? 0) + weight);
		const categoryId = item.categoryId ?? order.categoryId;
		const map = categories.get(entityId) ?? new Map<string | null, number>();
		map.set(categoryId, (map.get(categoryId) ?? 0) + weight);
		categories.set(entityId, map);
	}
	if (!weights.size) {
		weights.set(primary, 1);
		categories.set(primary, new Map([[order.categoryId, 1]]));
	}
	const amounts = distribute(total, weights, primary);
	const previous = new Map(
		existing.map((row) => [row.entityId, row.reimbursementStatus]),
	);
	const result: ComputedAllocation[] = [];
	for (const [entityId, amountMinor] of amounts) {
		const reimbursable =
			order.reimbursableOverride ??
			(payingEntityId != null && payingEntityId !== entityId);
		const prior = previous.get(entityId);
		let reimbursementStatus: ReimbursementStatus = "none";
		if (reimbursable)
			reimbursementStatus = prior && prior !== "none" ? prior : "pending";
		const categoryBreakdown = [
			...distribute(
				amountMinor,
				categories.get(entityId) ?? new Map<string | null, number>(),
				order.categoryId,
			),
		].map(([categoryId, amountMinor]) => ({ categoryId, amountMinor }));
		result.push({
			entityId,
			categoryBreakdown,
			categoryId:
				categoryBreakdown.length === 1
					? (categoryBreakdown[0]?.categoryId ?? null)
					: null,
			amountMinor,
			currency,
			reimbursable,
			reimbursementStatus,
		});
	}
	return result.sort((a, b) =>
		a.entityId === primary ? -1 : b.entityId === primary ? 1 : 0,
	);
}
