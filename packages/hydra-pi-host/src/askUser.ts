/**
 * `ask_user`: lets the model stop and ask the user a question, which Hydra
 * shows as a card in the agent view (through `ctx.ui`, like any package's
 * question). With `options` the user picks one, or "Something else" to type
 * their own answer; without, they type an answer. The answer is the result.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const ASK_USER_TOOL = "ask_user";
/** The last choice of a multiple-choice question, for an answer of the user's own. */
export const ASK_USER_OTHER = "Something else…";

interface AskUserParams {
	question: string;
	options?: string[];
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });

export function registerAskUser(pi: ExtensionAPI): void {
	pi.registerTool({
		name: ASK_USER_TOOL,
		label: "Ask user",
		description:
			"Ask the user a question and wait for the answer. Use it when you need a decision or a fact only the user has " +
			"(which approach, which file, a name or value) and guessing could waste work. Give `options` when there are a few " +
			"clear choices; the user can still answer in their own words. Ask one question per call.",
		promptSnippet: "ask_user: ask the user a question (optionally with choices) and wait for the answer",
		promptGuidelines: [
			"When a decision is the user's to make and the request does not settle it, ask with ask_user instead of guessing; don't ask about things you can find out yourself.",
		],
		parameters: {
			type: "object",
			properties: {
				question: { type: "string", description: "The question, short and self-contained." },
				options: {
					type: "array",
					items: { type: "string" },
					description: "Optional choices, 2 to 6 short labels. Leave out for a free-text answer.",
				},
			},
			required: ["question"],
		} as never,
		annotations: { readOnlyHint: true },
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
			const { question, options } = params as AskUserParams;
			const choices = [...new Set((options ?? []).map((o) => String(o).trim()).filter(Boolean))];
			let answer: string | undefined;
			if (choices.length > 0) {
				const picked = await ctx.ui.select(question, [...choices, ASK_USER_OTHER], { signal });
				answer = picked === ASK_USER_OTHER ? await ctx.ui.input(question, "Your answer", { signal }) : picked;
			} else {
				answer = await ctx.ui.input(question, "Your answer", { signal });
			}
			answer = answer?.trim();
			if (!answer) {
				return text("The user dismissed the question without answering. Don't ask again right away; carry on as best you can or stop and explain what you need.");
			}
			return text(`The user answered: ${answer}`);
		},
	});
}
