import { describe, expect, it } from "vitest";
import { readableError } from "../src/errors.js";

describe("readableError", () => {
	it("uses Anthropic's notice when there is one", () => {
		const text = '429 {"type":"error","error":{"type":"rate_limit_error","message":"Usage credits are required for this model.","details":{"error_code":"credits_required","notice":{"title":"Fable requires usage credits","text":"Buy usage credits to keep using Fable or switch models to continue this chat."}}},"request_id":"req_1"}';
		expect(readableError(text)).toBe("Fable requires usage credits. Buy usage credits to keep using Fable or switch models to continue this chat.");
	});

	it("takes the message out of common error bodies", () => {
		expect(readableError('400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}')).toBe("prompt is too long");
		expect(readableError('401 {"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}')).toBe("Incorrect API key provided");
		expect(readableError('Error: 500 {"detail":"Upstream failed"}')).toBe("Upstream failed");
		expect(readableError('{"error":"model not found"}')).toBe("model not found");
	});

	it("leaves other text alone", () => {
		expect(readableError("fetch failed")).toBe("fetch failed");
		expect(readableError('429 {"type":"error","error":{"message":"cut')).toBe('429 {"type":"error","error":{"message":"cut');
		expect(readableError('500 {"status":"bad"}')).toBe('500 {"status":"bad"}');
	});
});
