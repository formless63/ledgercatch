import { describe, expect, it } from "vitest";
import { paymentAmountMinor, paymentSummary } from "./payments";

describe("recorded payments", () => {
	it("keeps decimal amounts exact and rejects excess precision", () => {
		expect(paymentAmountMinor("0.29", "USD")).toBe(29);
		expect(paymentAmountMinor("300", "USD")).toBe(30000);
		expect(paymentAmountMinor("1250", "JPY")).toBe(1250);
		expect(paymentAmountMinor("1.234", "KWD")).toBe(1234);
		for (const value of ["0", "-1", "1.234", "NaN", "1e3", "1,000"])
			expect(() => paymentAmountMinor(value, "USD")).toThrow();
		expect(() => paymentAmountMinor("1.01", "JPY")).toThrow();
	});
	it("distinguishes unknown payments from paid, partial and overpaid", () => {
		expect(paymentSummary(100000, []).state).toBe("unrecorded");
		expect(paymentSummary(100000, [30000])).toMatchObject({
			state: "partial",
			paidMinor: 30000,
			remainingMinor: 70000,
		});
		expect(paymentSummary(100000, [30000, 70000])).toMatchObject({
			state: "paid",
			remainingMinor: 0,
		});
		expect(paymentSummary(100000, [110000])).toMatchObject({
			state: "overpaid",
			remainingMinor: 0,
			overpaidMinor: 10000,
		});
		expect(paymentSummary(null, [30000])).toMatchObject({
			state: "recorded",
			remainingMinor: null,
		});
		expect(() => paymentSummary(null, [Number.MAX_SAFE_INTEGER, 1])).toThrow();
	});
});
