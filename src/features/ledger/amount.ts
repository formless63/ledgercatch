import { minorDigits } from "#/features/parsing/money";

/** Signed exact minor units, including zero for tax and shipping. */
export function exactMinor(amount: string, currency: string) {
	if (!/^[a-z]{3}$/i.test(currency) || !/^-?\d{1,16}(\.\d{1,3})?$/.test(amount))
		return null;
	const digits = minorDigits(currency.toUpperCase());
	const [whole, fraction = ""] = amount.split(".");
	if (fraction.length > digits) return null;
	const minor = Number(whole + fraction.padEnd(digits, "0"));
	return Number.isSafeInteger(minor) ? minor : null;
}
