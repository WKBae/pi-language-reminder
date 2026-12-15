/** Classifier input and the reminder message, kept free of Pi runtime state. */
import { ALL_MODELS, type Settings } from "./settings.ts";

/** The question's key in the classifier request and its answer. */
export const REPLY_QUESTION = "replies_to_user";

/** Asked when the request follows a user message. */
export const USER_MESSAGE_QUESTION = {
	type: "bool",
	instructions:
		"The state is a coding agent's conversation up to now. The user has just sent a message, or the agent's latest tool calls have just finished, and the agent is about to respond. Judge whether the agent's next response will be a reply written to the user, such as a final answer, a report of finished work, or a question to the user, rather than only more tool calls. When present, agent_latest_reasoning is the agent's own reasoning written just before its latest tool calls; it often says what the agent plans to do after them. Steps with role notification are messages the harness delivered to the agent, such as a background command or a delegated task finishing. A short status note that ends the agent's turn while it waits for background commands or delegated tasks also counts as a reply to the user.",
	criteria: {
		true: "The work the user asked for looks finished, blocked, in need of the user's input, or waiting only on background work, so the next response addresses the user.",
		false: "The agent still has steps to take, so the next response will mostly be more tool calls.",
	},
} as const;

/** Asked when the request follows tool results or a notification. */
export const WORK_STEP_QUESTION = {
	type: "bool",
	instructions:
		"The state is a coding agent's conversation since the user's latest message. The agent is about to respond to the last entry of steps_since_request. Ask what the agent can usefully do right now. If a tool call is open to it (look up something the request depends on, read a result it has not looked at, make the next edit, run a check, retry a failure), it makes that call. If none is open, it writes to the user and ends its turn with an answer, a report, a question, or a short status note. Waiting is not an action: when a tool_result says a command is still running in the background, or a delegated task has not reported back, the agent does not poll and writes a status note. A notification step says a job finished or failed: when its content already shows the outcome the agent was waiting for, nothing is left to inspect; when it points to output or a result file the agent has not read, reading it is open. agent_latest_reasoning is its thinking before its latest tool calls.",
	criteria: {
		true: "No useful tool call is open right now: the answer or result is in hand, the agent needs the user's input, or everything left is running in the background and the last step brought nothing new to inspect.",
		false: "A useful tool call is open right now, such as inspecting a result that just arrived, continuing an unfinished edit, verifying a change, or retrying a failure.",
	},
} as const;

/** Longest text kept from one message in the classifier state. */
const TEXT_LIMIT = 2000;
/** Messages after the latest user message kept in the classifier state. */
const RECENT_LIMIT = 12;
/** Longest tail kept from the agent's latest reasoning. */
const REASONING_LIMIT = 1500;

interface MessageLike {
	role?: unknown;
	content?: unknown;
	toolName?: unknown;
	isError?: unknown;
	customType?: unknown;
}

function clip(text: string): string {
	return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT / 2)}\n…\n${text.slice(-TEXT_LIMIT / 2)}` : text;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function toolCallsOf(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	return content
		.filter((part): part is { type: "toolCall"; name: string; arguments: unknown } => part?.type === "toolCall")
		.map((part) => clip(`${part.name} ${JSON.stringify(part.arguments ?? {})}`));
}

function reasoningOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "thinking"; thinking: string } => part?.type === "thinking" && typeof part.thinking === "string")
		.map((part) => part.thinking)
		.join("\n")
		.trim();
}

/** Replaced in the reminder prompt by the language of the user's messages. */
export const LANGUAGE_PLACEHOLDER = "{language}";
/** Takes the placeholder's place when the language is not detected. */
export const UNDETECTED_LANGUAGE = "the language of the user's most recent message";
/** User messages read, latest first, when detecting the language. */
const LANGUAGE_MESSAGES = 3;
/** Characters read from one user message when detecting the language. */
const LANGUAGE_TEXT_LIMIT = 4000;
/** Han, kana, and Hangul characters plus words in other scripts that are
 *  enough to settle the language. */
const LANGUAGE_EVIDENCE = 4;

function count(text: string, pattern: RegExp): number {
	return text.match(pattern)?.length ?? 0;
}

/** The language of the user's latest messages, told apart by script, or
 *  undefined when they hold no more Han, kana, or Hangul characters than words
 *  in other scripts. Code, URLs, and paths are left out, and older messages are
 *  read while the latest ones hold too little text. */
export function detectLanguage(messages: readonly unknown[]): "Korean" | "Japanese" | "Chinese" | undefined {
	const list = messages as readonly MessageLike[];
	let hangul = 0;
	let kana = 0;
	let han = 0;
	let words = 0;
	let read = 0;
	for (let i = list.length - 1; i >= 0 && read < LANGUAGE_MESSAGES; i--) {
		if (list[i]?.role !== "user") continue;
		read++;
		const text = textOf(list[i]?.content)
			.slice(0, LANGUAGE_TEXT_LIMIT)
			.replace(/```[\s\S]*?```/g, " ")
			.replace(/`[^`\n]*`/g, " ")
			.replace(/https?:\/\/\S+/g, " ")
			.replace(/(?:[\w.~-]*\/)+[\w.-]*/g, " ");
		hangul += count(text, /\p{Script=Hangul}/gu);
		kana += count(text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
		han += count(text, /\p{Script=Han}/gu);
		words += count(text.replace(/[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu, " "), /\p{L}+/gu);
		if (hangul + kana + han + words >= LANGUAGE_EVIDENCE) break;
	}
	const cjk = hangul + kana + han;
	if (cjk === 0 || cjk <= words) return undefined;
	if (kana > 0) return "Japanese";
	return hangul >= han ? "Korean" : "Chinese";
}

/** The reminder prompt with the placeholder filled in. */
export function reminderText(prompt: string, language: string | undefined): string {
	return prompt.replaceAll(LANGUAGE_PLACEHOLDER, language ?? UNDETECTED_LANGUAGE);
}

/** Roles of the messages a request can follow when it is checked: a user
 *  message, finished tool calls, or a notification an extension delivered. */
export type CheckedRole = "user" | "toolResult" | "custom";

/** The role of the last message when the request follows one worth checking. */
export function checkedRole(messages: readonly unknown[]): CheckedRole | undefined {
	const role = (messages.at(-1) as MessageLike | undefined)?.role;
	return role === "user" || role === "toolResult" || role === "custom" ? role : undefined;
}

/** The question asked for a request that follows a message with this role. */
export function replyQuestion(after: CheckedRole): typeof USER_MESSAGE_QUESTION | typeof WORK_STEP_QUESTION {
	return after === "user" ? USER_MESSAGE_QUESTION : WORK_STEP_QUESTION;
}

/** The conversation as classifier state: the latest user message, the steps
 *  taken since it, and the agent's reasoning before its latest tool calls. */
export function classifierState(messages: readonly unknown[]): {
	user_request: string;
	steps_since_request: Record<string, string | string[] | boolean>[];
	agent_latest_reasoning?: string;
} {
	const list = messages as readonly MessageLike[];
	let userIndex = -1;
	for (let i = list.length - 1; i >= 0; i--) {
		if (list[i]?.role === "user" && textOf(list[i]?.content).trim() !== "") {
			userIndex = i;
			break;
		}
	}
	const steps: Record<string, string | string[] | boolean>[] = [];
	let reasoning = "";
	for (const message of list.slice(userIndex + 1)) {
		if (message?.role === "assistant") {
			const text = textOf(message.content);
			steps.push({ role: "assistant", ...(text.trim() ? { text: clip(text) } : {}), tool_calls: toolCallsOf(message.content) });
			reasoning = reasoningOf(message.content);
		} else if (message?.role === "toolResult") {
			steps.push({ role: "tool_result", tool: String(message.toolName ?? ""), is_error: message.isError === true, output: clip(textOf(message.content)) });
		} else if (message?.role === "custom") {
			steps.push({ role: "notification", type: String(message.customType ?? ""), content: clip(textOf(message.content)) });
		}
	}
	return {
		user_request: userIndex >= 0 ? clip(textOf(list[userIndex]?.content)) : "",
		steps_since_request: steps.slice(-RECENT_LIMIT),
		...(reasoning ? { agent_latest_reasoning: reasoning.slice(-REASONING_LIMIT) } : {}),
	};
}

export function isTargetModel(targets: Settings["targetModels"], model: { provider: string; id: string } | undefined): boolean {
	if (!model) return false;
	return targets === ALL_MODELS || targets.includes(`${model.provider}/${model.id}`);
}

/** The messages with the reminder appended. Models that accept system messages
 *  mid conversation get a system message; others get a user message, because Pi
 *  folds a later system message into the leading system prompt and that changes
 *  the cached prefix. */
export function withReminder<T>(messages: readonly T[], prompt: string, midConversationSystem: boolean, now = Date.now()): T[] {
	const reminder = midConversationSystem
		? { role: "system", content: prompt, timestamp: now }
		: { role: "user", content: [{ type: "text", text: `<system-reminder>\n${prompt}\n</system-reminder>` }], timestamp: now };
	return [...messages, reminder as T];
}
