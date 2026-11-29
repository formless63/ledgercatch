import { createServerFn } from "@tanstack/react-start";
import {
	orderPaymentsInput,
	recordPaymentInput,
	voidPaymentInput,
} from "./payments";

export const getOrderPayments = createServerFn({ method: "GET" })
	.inputValidator(orderPaymentsInput)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { getOrderPaymentsForOwner } = await import("./payments.server");
		return getOrderPaymentsForOwner((await requireUser()).id, data.orderId);
	});
export const recordPayment = createServerFn({ method: "POST" })
	.inputValidator(recordPaymentInput)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { recordPaymentForOwner } = await import("./payments.server");
		return recordPaymentForOwner((await requireUser()).id, data);
	});
export const voidPayment = createServerFn({ method: "POST" })
	.inputValidator(voidPaymentInput)
	.handler(async ({ data }) => {
		const { requireUser } = await import("#/lib/session.server");
		const { voidPaymentForOwner } = await import("./payments.server");
		return voidPaymentForOwner((await requireUser()).id, data.id);
	});
