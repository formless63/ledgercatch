import { z } from "zod";
import { orderListInput, orderUpdateInput } from "./inputs";
export const reviewChanges = orderUpdateInput
	.pick({
		entityId: true,
		categoryId: true,
		paymentMethodId: true,
		reimbursableOverride: true,
		reviewState: true,
	})
	.strict();
export type ReviewChanges = z.infer<typeof reviewChanges>;
export const reviewInput = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("rules") }),
	z.object({
		mode: z.literal("manual"),
		ids: z.array(z.string().uuid()).min(1),
		filters: orderListInput.optional(),
		hintGroup: z.object({ source: z.string(), hint: z.string() }).optional(),
		changes: reviewChanges,
	}),
]);
export type ReviewRequest = z.input<typeof reviewInput>;
