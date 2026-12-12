import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { idInput, orderListInput } from "./inputs";
import { reviewInput } from "./review-input";

const owner = async () =>
	(await (await import("./ledger.server")).requireUser()).id;
const core = () => import("./review-plan.server");
export const getReviewScope = createServerFn({ method: "POST" })
	.validator(orderListInput)
	.handler(async ({ data }) =>
		(await import("./review-views.server")).reviewScopeForOwner(
			await owner(),
			data,
		),
	);
export const previewReview = createServerFn({ method: "POST" })
	.validator(reviewInput)
	.handler(async ({ data }) =>
		(await core()).previewReviewForOwner(await owner(), data),
	);
export const commitReview = createServerFn({ method: "POST" })
	.validator(z.object({ input: reviewInput, token: z.string().length(64) }))
	.handler(async ({ data }) =>
		(await core()).commitReviewForOwner(await owner(), data.input, data.token),
	);
export const undoReview = createServerFn({ method: "POST" })
	.validator(idInput)
	.handler(async ({ data }) =>
		(await core()).undoReviewForOwner(await owner(), data.id),
	);
export const recentReviews = createServerFn({ method: "GET" }).handler(
	async () => (await core()).recentReviewsForOwner(await owner()),
);
