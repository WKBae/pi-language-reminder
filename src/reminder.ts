/** Classifier input and the reminder message, kept free of Pi runtime state. */
import { ALL_MODELS, type Settings } from "./settings.ts";

/** The question's key in the classifier request and its answer. */
export const REPLY_QUESTION = "replies_to_user";

/** Asked when the request follows a user message the agent has not responded to yet. */
export const USER_MESSAGE_QUESTION = {
	type: "bool",
	instructions:
		"The state is a coding agent's conversation up to now. The user has just sent a message, and the agent is about to respond. Judge whether the agent's next response will be a reply written to the user, such as a final answer, a report of finished work, or a question to the user, rather than only more tool calls. Steps with role notification are messages the harness delivered to the agent along with the user's message. A short status note that ends the agent's turn while it waits for background commands or delegated tasks also counts as a reply to the user.",
	criteria: {
		true: "The work the user asked for looks finished, blocked, in need of the user's input, or waiting only on background work, so the next response addresses the user.",
		false: "The agent still has steps to take, so the next response will mostly be more tool calls.",
	},
} as const;

/** Asked when the request follows the agent's own steps: tool results or a notification. */
export const WORK_STEP_QUESTION = {
	type: "bool",
	instructions:
		"The state is a coding agent's conversation since the user's latest message. The agent is about to respond to the last entry of steps_since_request. Ask what the agent can usefully do right now. If a tool call is open to it (look up something the request depends on, read a result it has not looked at, make the next edit, run a check, retry a failure), it makes that call. If none is open, it writes to the user and ends its turn with an answer, a report, a question, or a short status note. Waiting is not an action: when a tool_result says a command is still running in the background, or a delegated task has not reported back, the agent does not poll and writes a status note. A notification step says a job finished or failed: when its content already shows the outcome the agent was waiting for, nothing is left to inspect; when it points to output or a result file the agent has not read, reading it is open. An assistant step's reasoning is the agent's thinking before that step's text and tool calls.",
	criteria: {
		true: "No useful tool call is open right now: the answer or result is in hand, the agent needs the user's input, or everything left is running in the background and the last step brought nothing new to inspect.",
		false: "A useful tool call is open right now, such as inspecting a result that just arrived, continuing an unfinished edit, verifying a change, or retrying a failure.",
	},
} as const;

/** Longest text kept from the user's request, an assistant step, or a notification. */
const TEXT_LIMIT = 2000;
/** Longest text kept from one tool output or one tool call. */
const TOOL_LIMIT = 300;
/** Tool calls listed for one assistant step. */
const TOOL_CALLS_LIMIT = 10;
/** Longest tail kept from the reasoning of one assistant step. */
const REASONING_LIMIT = 1500;
/** Steps after the latest user message kept in the classifier state. */
const RECENT_LIMIT = 12;
/** Stands in for an image in the classifier state. */
export const IMAGE_PLACEHOLDER = "[image]";

interface MessageLike {
	role?: unknown;
	content?: unknown;
	timestamp?: unknown;
	toolName?: unknown;
	toolCallId?: unknown;
	isError?: unknown;
	customType?: unknown;
	stopReason?: unknown;
	excludeFromContext?: unknown;
}

function clip(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit / 2)}\n…\n${text.slice(-limit / 2)}` : text;
}

/** The text parts of a message's content; images become a placeholder when `images` is set. */
function textOf(content: unknown, images = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : images && part?.type === "image" ? [IMAGE_PLACEHOLDER] : []))
		.join("\n");
}

function toolCallsOf(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	const calls = content
		.filter((part): part is { type: "toolCall"; name: string; arguments: unknown } => part?.type === "toolCall")
		.map((part) => clip(`${part.name} ${JSON.stringify(part.arguments ?? {})}`, TOOL_LIMIT));
	return calls.length > TOOL_CALLS_LIMIT ? [...calls.slice(0, TOOL_CALLS_LIMIT), `… ${calls.length - TOOL_CALLS_LIMIT} more`] : calls;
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
/** Characters read from one user message, after code is left out, when detecting the language. */
const LANGUAGE_TEXT_LIMIT = 4000;
/** Han, kana, and Hangul characters plus words in other scripts that are
 *  enough to settle the language. */
const LANGUAGE_EVIDENCE = 4;
/** Share of kana among kana and Han characters from which text without
 *  mostly Hangul is Japanese. Japanese writes particles, endings, and loanwords
 *  in kana, so even terse text full of Han terms keeps about a third of its
 *  characters in kana, while Chinese text holds kana only in a quoted
 *  Japanese word. */
const JAPANESE_KANA_SHARE = 0.25;

function count(text: string, pattern: RegExp): number {
	return text.match(pattern)?.length ?? 0;
}

/** The message text without code, URLs, and paths. An unclosed code fence runs
 *  to the end of the message. */
function prose(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/```[\s\S]*$/, " ")
		.replace(/`[^`\n]*`/g, " ")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/(?:[\w.~-]*\/)+[\w.-]*/g, " ");
}

/** The language of the user's latest messages, told apart by script, or
 *  undefined when they hold no more Han, kana, or Hangul characters than words
 *  in other scripts. Code, URLs, and paths are left out, and older messages are
 *  read while the latest ones hold too little text. Mostly Hangul is Korean;
 *  otherwise enough kana among the Han characters is Japanese, and the larger
 *  of Hangul and Han decides between Korean and Chinese. */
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
		const text = prose(textOf(list[i]?.content)).slice(0, LANGUAGE_TEXT_LIMIT);
		hangul += count(text, /\p{Script=Hangul}/gu);
		kana += count(text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
		han += count(text, /\p{Script=Han}/gu);
		words += count(text.replace(/[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu, " "), /\p{L}+/gu);
		if (hangul + kana + han + words >= LANGUAGE_EVIDENCE) break;
	}
	const cjk = hangul + kana + han;
	if (cjk === 0 || cjk <= words) return undefined;
	if (hangul > kana + han) return "Korean";
	if (kana > 0 && kana >= JAPANESE_KANA_SHARE * (kana + han)) return "Japanese";
	return hangul >= han ? "Korean" : "Chinese";
}

/** The reminder prompt with the placeholder filled in. */
export function reminderText(prompt: string, language: string | undefined): string {
	return prompt.replaceAll(LANGUAGE_PLACEHOLDER, language ?? UNDETECTED_LANGUAGE);
}

/** Roles of the messages a request can follow when it is checked: a user
 *  message, finished tool calls, or a notification an extension delivered. */
export type CheckedRole = "user" | "toolResult" | "custom";

/** The message a request is checked after: the last one the model reads as
 *  conversation, past system messages and messages left out of the context. */
export interface Trigger {
	role: CheckedRole;
	/** Identifies the message in later requests; see {@link messageKey}. */
	key: string;
	/** True when no assistant message follows the latest user message. */
	userTurn: boolean;
}

/** A string that identifies a message across requests. */
export function messageKey(message: unknown): string {
	const m = message as MessageLike;
	const parts = [String(m?.role), String(m?.timestamp)];
	if (m?.role === "toolResult") parts.push(String(m.toolCallId ?? ""));
	if (m?.role === "custom") parts.push(String(m.customType ?? ""));
	return parts.join(":");
}

/** The message the request follows when it is one worth checking. */
export function triggerOf(messages: readonly unknown[]): Trigger | undefined {
	const list = messages as readonly MessageLike[];
	let index = list.length - 1;
	while (index >= 0 && (list[index]?.role === "system" || list[index]?.excludeFromContext === true)) index--;
	const message = list[index];
	const role = message?.role;
	if (role !== "user" && role !== "toolResult" && role !== "custom") return undefined;
	let userTurn = true;
	for (let i = list.length - 1; i >= 0 && list[i]?.role !== "user"; i--) {
		if (list[i]?.role === "assistant") userTurn = false;
	}
	return { role, key: messageKey(message), userTurn };
}

/** The question asked for a request that follows this trigger. */
export function replyQuestion(trigger: Trigger): typeof USER_MESSAGE_QUESTION | typeof WORK_STEP_QUESTION {
	return trigger.userTurn ? USER_MESSAGE_QUESTION : WORK_STEP_QUESTION;
}

type Step = Record<string, string | string[] | boolean>;

/** The conversation as classifier state: the latest user message and the
 *  steps taken since it. Assistant messages that ended in an error or were
 *  aborted are left out. */
export function classifierState(messages: readonly unknown[]): { user_request: string; steps_since_request: Step[] } {
	const list = messages as readonly MessageLike[];
	let userIndex = list.length - 1;
	while (userIndex >= 0 && list[userIndex]?.role !== "user") userIndex--;
	const steps: Step[] = [];
	for (const message of list.slice(userIndex + 1)) {
		if (message?.role === "assistant") {
			if (message.stopReason === "error" || message.stopReason === "aborted") continue;
			const reasoning = reasoningOf(message.content);
			const text = textOf(message.content);
			steps.push({
				role: "assistant",
				...(reasoning ? { reasoning: reasoning.slice(-REASONING_LIMIT) } : {}),
				...(text.trim() ? { text: clip(text, TEXT_LIMIT) } : {}),
				tool_calls: toolCallsOf(message.content),
			});
		} else if (message?.role === "toolResult") {
			steps.push({ role: "tool_result", tool: String(message.toolName ?? ""), is_error: message.isError === true, output: clip(textOf(message.content, true), TOOL_LIMIT) });
		} else if (message?.role === "custom") {
			steps.push({ role: "notification", type: String(message.customType ?? ""), content: clip(textOf(message.content, true), TEXT_LIMIT) });
		}
	}
	let lastAssistant = steps.length - 1;
	while (lastAssistant >= 0 && steps[lastAssistant]?.role !== "assistant") lastAssistant--;
	const start = Math.max(0, steps.length - RECENT_LIMIT);
	return {
		user_request: userIndex >= 0 ? clip(textOf(list[userIndex]?.content, true), TEXT_LIMIT) : "",
		steps_since_request: steps.slice(lastAssistant >= 0 ? Math.min(start, lastAssistant) : start),
	};
}

export function isTargetModel(targets: Settings["targetModels"], model: { provider: string; id: string } | undefined): boolean {
	if (!model) return false;
	return targets === ALL_MODELS || targets.includes(`${model.provider}/${model.id}`);
}

/** A reminder added after the message with key `anchor`. */
export interface Reminder {
	anchor: string;
	role: "system" | "user";
	prompt: string;
}

/** The text a user-role reminder adds to its anchor message. */
export function userReminderText(prompt: string): string {
	return `<system-reminder>\n${prompt}\n</system-reminder>`;
}

/** The messages with each reminder placed at its anchor, or undefined when no
 *  anchor is among them. A system reminder is a system message right after
 *  its anchor. A user reminder is a text part appended to the anchor's
 *  content, so no second user message follows it and providers that bridge a
 *  tool result and a user message with a synthetic assistant message do not.
 *  The same reminders on the same messages give the same request prefix, so
 *  later requests keep reading the provider's prompt cache. */
export function withReminders<T>(messages: readonly T[], reminders: ReadonlyMap<string, Reminder>): T[] | undefined {
	if (reminders.size === 0) return undefined;
	let changed = false;
	const result: T[] = [];
	for (const message of messages) {
		const reminder = reminders.get(messageKey(message));
		if (!reminder) {
			result.push(message);
			continue;
		}
		changed = true;
		const m = message as MessageLike;
		if (reminder.role === "system") {
			result.push(message, { role: "system", content: reminder.prompt, timestamp: m.timestamp } as T);
		} else {
			const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
			result.push({ ...m, content: [...content, { type: "text", text: userReminderText(reminder.prompt) }] } as T);
		}
	}
	return changed ? result : undefined;
}
