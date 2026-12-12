/** Email and its attachments are one capture, even on replay. */
import {
	aiConfigured,
	extractWithAi,
} from "#/features/parsing/ai-extract.server";
import { buildEmailContext } from "#/features/parsing/email/common";
import { shopIdentity } from "#/features/parsing/email/generic";
import { parseEmailMessage } from "#/features/parsing/email/index";
import type { EmailMessage } from "#/features/parsing/email/types";
import type { ParseResult } from "#/features/parsing/types";
import { storeIdSchema } from "#/shared/capture";
import type { CaptureRow, KindParseOutcome } from "../types";
import { parseAttachments } from "./attachments.server";
import type { EmailCaptureBody } from "./types";

function bodyOf(capture: CaptureRow): Partial<EmailCaptureBody> {
	const json = capture.bodyJson;
	return json && typeof json === "object" && !Array.isArray(json)
		? (json as Partial<EmailCaptureBody>)
		: {};
}

export function emailFromCapture(capture: CaptureRow): EmailMessage {
	const body = bodyOf(capture);
	const bodyText = capture.bodyText ?? "";
	const looksHtml = /<(?:html|body|table|div|p|br)\b/i.test(
		bodyText.slice(0, 20_000),
	);
	const source = storeIdSchema.safeParse(capture.source);
	return {
		source: source.success ? source.data : "generic",
		messageId: body.messageId ?? capture.sourceRef ?? capture.id,
		from: body.from ?? null,
		subject: body.subject ?? capture.pageTitle,
		date: body.date ?? capture.capturedAt.toISOString(),
		html: body.html ?? (looksHtml ? bodyText : undefined),
		text: body.text ?? (looksHtml ? undefined : bodyText),
		attachments: (body.attachments ?? []).map((a) => ({
			fileName: a.fileName,
			contentType: a.contentType,
		})),
	};
}

async function aiFallback(
	capture: CaptureRow,
	email: EmailMessage,
	reason: string,
): Promise<KindParseOutcome | null> {
	if (!aiConfigured()) return null;
	const ctx = buildEmailContext(email);
	if (ctx.lines.length === 0) return null;
	const pageUrl =
		email.source === "generic"
			? (() => {
					const shop = shopIdentity(ctx);
					return shop.orderUrl ?? `https://${shop.host}/`;
				})()
			: `https://www.${email.source}.com/`;
	const result = await extractWithAi({
		source: email.source,
		kind: "page_text",
		pageType: "unknown",
		pageUrl,
		pageTitle: email.subject,
		capturedAt: capture.capturedAt.toISOString(),
		orderIdHints: [],
		payload: {
			type: "text",
			text: ctx.lines.join("\n").slice(0, 500_000),
			note: `Deterministic email parsers found nothing: ${reason}`,
		},
	});
	if (result.outcome !== "orders") return null;
	return { result, parserId: "email-ai", version: 2 };
}

export async function parseEmailCapture(
	capture: CaptureRow,
): Promise<KindParseOutcome> {
	const email = emailFromCapture(capture);
	let outcome: KindParseOutcome = parseEmailMessage(email);
	const body = bodyOf(capture);
	if (body.attachments?.length || body.skippedAttachments)
		return parseAttachments(capture, email, body, outcome);
	// Itemized Zoro replays also need the guarded merge, even without files.
	if (outcome.parserId === "email-zoro")
		return { ...outcome, emailEvidence: [] };
	if (outcome.result.outcome !== "orders") {
		const reason = outcome.result.reason;
		const ai = await aiFallback(capture, email, reason).catch(
			(error: unknown): KindParseOutcome => ({
				result: {
					outcome: "unsupported",
					reason: `AI extraction failed: ${error instanceof Error ? error.message : String(error)}`,
				},
				parserId: "email-ai",
				version: 2,
			}),
		);
		if (ai) outcome = ai;
		else if (!aiConfigured()) {
			const result: ParseResult = {
				outcome: "no_orders",
				reason: `${reason} (AI fallback not configured — review manually)`,
			};
			outcome = { ...outcome, result };
		}
	}
	return outcome;
}
