import { z } from "zod";
import { minorDigits } from "#/features/parsing/money";

export const PAYMENT_KINDS = ["deposit", "balance", "other"] as const;
export const recordPaymentInput = z.object({
	id: z.string().uuid(),
	orderId: z.string().uuid(),
	amount: z
		.string()
		.trim()
		.regex(/^\d{1,12}(\.\d{1,3})?$/, "Enter a positive amount"),
	paidOn: z.string().date(),
	kind: z.enum(PAYMENT_KINDS),
	reference: z.string().trim().max(120).optional(),
	paymentMethodId: z.string().uuid().nullable().optional(),
});
export const orderPaymentsInput = z.object({ orderId: z.string().uuid() });
export const voidPaymentInput = z.object({ id: z.string().uuid() });

/** Exact decimal conversion; extra fractional digits are rejected, never rounded. */
export function paymentAmountMinor(amount: string, currency: string) {
	if (!/^\d{1,12}(\.\d{1,3})?$/.test(amount))
		throw new Error("Invalid payment amount");
	const [whole, fraction = ""] = amount.split(".");
	const digits = minorDigits(currency);
	if (fraction.length > digits)
		throw new Error(`Use at most ${digits} decimal places for ${currency}`);
	const value =
		Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, "0"));
	if (!Number.isSafeInteger(value) || value <= 0)
		throw new Error("Invalid payment amount");
	return value;
}

export function paymentSummary(totalMinor: number | null, amounts: number[]) {
	const paidMinor = amounts.reduce((sum, amount) => sum + amount, 0);
	if (!Number.isSafeInteger(paidMinor))
		throw new Error("Recorded payments exceed supported amount");
	return {
		paidMinor,
		remainingMinor:
			totalMinor == null ? null : Math.max(0, totalMinor - paidMinor),
		overpaidMinor: totalMinor == null ? 0 : Math.max(0, paidMinor - totalMinor),
		state:
			amounts.length === 0
				? "unrecorded"
				: totalMinor == null
					? "recorded"
					: paidMinor < totalMinor
						? "partial"
						: paidMinor === totalMinor
							? "paid"
							: "overpaid",
	};
}
