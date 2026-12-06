/**
 * Provider errors often arrive as an HTTP status followed by the response's
 * JSON body. People need the message in it, not the JSON.
 */

interface ErrorBody {
	message?: unknown;
	detail?: unknown;
	error?: unknown;
}

/** The provider's own message from an error like `429 {"error":{"message":…}}`; other text is returned as is. */
export function readableError(text: string): string {
	const start = text.indexOf("{");
	if (start < 0) return text;
	let body: unknown;
	try {
		body = JSON.parse(text.slice(start));
	} catch {
		return text; // not JSON, or cut short
	}
	return messageOf(body) ?? text;
}

function messageOf(body: unknown): string | undefined {
	if (!body || typeof body !== "object") return undefined;
	const { message, detail, error } = body as ErrorBody;
	if (typeof error === "string" && error.trim()) return error.trim();
	const inner = error && typeof error === "object" ? error : undefined;
	// Anthropic adds a notice meant for people: "Fable requires usage credits" with what to do.
	const notice = (inner as { details?: { notice?: { title?: unknown; text?: unknown } } } | undefined)?.details?.notice;
	if (notice && typeof notice.title === "string" && typeof notice.text === "string") {
		return `${sentence(notice.title)} ${sentence(notice.text)}`;
	}
	if (inner) {
		const nested = messageOf(inner);
		if (nested) return nested;
	}
	if (typeof message === "string" && message.trim()) return message.trim();
	if (typeof detail === "string" && detail.trim()) return detail.trim();
	return undefined;
}

function sentence(s: string): string {
	const t = s.trim();
	return /[.!?]$/.test(t) ? t : `${t}.`;
}
