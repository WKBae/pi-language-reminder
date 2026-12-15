import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import piLanguageReminder, { CHECK_ENTRY_TYPE, TargetModelsMenu, ThresholdInput } from "../extensions/pi-language-reminder.ts";
import { checkedRole, classifierState, detectLanguage, isTargetModel, REPLY_QUESTION, reminderText, UNDETECTED_LANGUAGE, USER_MESSAGE_QUESTION, WORK_STEP_QUESTION, withReminder } from "../src/reminder.ts";
import { ALL_MODELS, DEFAULT_CLASSIFIER_MODEL, DEFAULT_REMINDER_PROMPT, DEFAULT_THRESHOLD, parseSettings, parseThreshold, readSettings, saveSetting, settingsDeps, settingsPath } from "../src/settings.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-language-reminder-test-"));
const realDeps = { ...settingsDeps };
/** The settings file content, or undefined when the file does not exist. */
let fileText: string | undefined;

before(() => {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	initTheme("dark");
	settingsDeps.readFile = (file) => {
		assert.equal(file, settingsPath(), "test isolation violation");
		if (fileText === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
		return fileText;
	};
	settingsDeps.writeFile = (file, data) => {
		assert.equal(file, settingsPath(), "test isolation violation");
		fileText = data;
	};
});
after(() => {
	Object.assign(settingsDeps, realDeps);
	rmSync(agentDir, { recursive: true, force: true });
});
beforeEach(() => {
	fileText = undefined;
});

const user = (text: string) => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string, calls: string[] = []) => ({
	role: "assistant",
	content: [...(text ? [{ type: "text", text }] : []), ...calls.map((name, i) => ({ type: "toolCall", id: `c${i}`, name, arguments: { path: "a.ts" } }))],
	timestamp: 1,
});
const toolResult = (output: string, isError = false) => ({ role: "toolResult", toolCallId: "c0", toolName: "read", content: [{ type: "text", text: output }], isError, timestamp: 1 });
const system = { role: "system", content: "You are Pi.", timestamp: 0 };
const notification = (text: string) => ({ role: "custom", customType: "background", content: text, display: true, timestamp: 1 });
const reasoning = (thinking: string, calls: string[]) => ({ ...assistant("", calls), content: [{ type: "thinking", thinking }, ...assistant("", calls).content] });

describe("settings", () => {
	it("uses defaults when the file is missing", () => {
		assert.deepEqual(readSettings(), {
			settings: { enabled: true, classifierModel: DEFAULT_CLASSIFIER_MODEL, threshold: DEFAULT_THRESHOLD, reminderPrompt: DEFAULT_REMINDER_PROMPT, targetModels: ALL_MODELS },
			source: {},
		});
	});

	it("keeps valid keys and reports mistyped and unknown ones", () => {
		const read = parseSettings(JSON.stringify({ enabled: "no", classifier_model: "openrouter/typesafe/jev-1.13", threshold: 2, target_models: ["a/b"], extra: true }));
		assert.equal(read.settings.enabled, true);
		assert.equal(read.settings.classifierModel, "openrouter/typesafe/jev-1.13");
		assert.equal(read.settings.threshold, DEFAULT_THRESHOLD);
		assert.deepEqual(read.settings.targetModels, ["a/b"]);
		assert.match(read.error ?? "", /enabled/);
		assert.match(read.error ?? "", /threshold/);
		assert.match(read.error ?? "", /unknown keys extra/);
	});

	it("reports invalid JSON", () => {
		assert.match(parseSettings("{").error ?? "", /invalid JSON/);
	});

	it("saves one key, keeping the others, and removes a key set to undefined", () => {
		fileText = JSON.stringify({ threshold: 0.7 });
		saveSetting("classifier_model", "p/m");
		assert.deepEqual(JSON.parse(fileText!), { threshold: 0.7, classifier_model: "p/m" });
		saveSetting("threshold", undefined);
		assert.deepEqual(JSON.parse(fileText!), { classifier_model: "p/m" });
	});

	it("refuses to save over a file it cannot parse", () => {
		fileText = "{";
		assert.throws(() => saveSetting("threshold", 0.3), /invalid JSON/);
		assert.equal(fileText, "{");
	});
});

describe("reminder", () => {
	it("checks only requests that follow a user message, tool results, or a notification", () => {
		assert.equal(checkedRole([system, user("hi"), assistant("", ["read"]), toolResult("x")]), "toolResult");
		assert.equal(checkedRole([system, user("hi")]), "user");
		assert.equal(checkedRole([system, user("hi"), assistant("Waiting."), notification("bg_1 completed")]), "custom");
		assert.equal(checkedRole([system, user("hi"), assistant("done")]), undefined);
		assert.equal(checkedRole([]), undefined);
	});

	it("adds notifications as steps and the latest reasoning to the state", () => {
		const state = classifierState([system, user("고쳐줘"), reasoning("Run the tests, then report.", ["bash"]), toolResult("started bg_1"), assistant("Waiting."), notification("bg_1 completed")]);
		assert.equal(state.user_request, "고쳐줘");
		assert.deepEqual(state.steps_since_request.at(-1), { role: "notification", type: "background", content: "bg_1 completed" });
		assert.equal(state.agent_latest_reasoning, undefined);
		const before = classifierState([system, user("고쳐줘"), reasoning("x".repeat(2000), ["bash"]), toolResult("ok")]);
		assert.equal(before.agent_latest_reasoning, "x".repeat(1500));
	});

	it("builds state from the latest user message and the steps after it", () => {
		const state = classifierState([system, user("old"), assistant("done"), user("새 요청"), assistant("Reading.", ["read"]), toolResult("x".repeat(5000), true)]);
		assert.equal(state.user_request, "새 요청");
		assert.equal(state.steps_since_request.length, 2);
		assert.deepEqual(state.steps_since_request[0], { role: "assistant", text: "Reading.", tool_calls: ['read {"path":"a.ts"}'] });
		const result = state.steps_since_request[1]!;
		assert.equal(result.role, "tool_result");
		assert.equal(result.is_error, true);
		assert.ok(String(result.output).length < 2100);
	});

	it("matches target models by provider and id", () => {
		const model = { provider: "anthropic", id: "claude" };
		assert.equal(isTargetModel(ALL_MODELS, model), true);
		assert.equal(isTargetModel(["anthropic/claude"], model), true);
		assert.equal(isTargetModel(["openai/gpt"], model), false);
		assert.equal(isTargetModel(ALL_MODELS, undefined), false);
	});

	it("detects the language of the user's latest messages by script", () => {
		assert.equal(detectLanguage([user("이제 이어서 진행하세요.")]), "Korean");
		assert.equal(detectLanguage([user("rebase하세요")]), "Korean");
		assert.equal(detectLanguage([user("README랑 settings.ts 업데이트하고 typecheck 돌려줘")]), "Korean");
		assert.equal(detectLanguage([user("pi-claude-bridge에서 steerBlocks가 호출되는 경로를 찾아 주세요")]), "Korean");
		assert.equal(detectLanguage([user("다음 에러를 봐줘: Cannot read properties of undefined")]), "Korean");
		assert.equal(detectLanguage([{ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }, { type: "text", text: "이 화면을 확인하세요" }], timestamp: 1 }]), "Korean");
		assert.equal(detectLanguage([user("テストを実行してください")]), "Japanese");
		assert.equal(detectLanguage([user("请运行测试")]), "Chinese");
		assert.equal(detectLanguage([user("Run the tests, please.")]), undefined);
		assert.equal(detectLanguage([user("Translate '안녕' into English.")]), undefined);
		assert.equal(detectLanguage([system]), undefined);
	});

	it("leaves code, URLs, and paths out of language detection", () => {
		assert.equal(detectLanguage([user("확인 https://example.com/search?q=language+detection+rules+for+messages")]), "Korean");
		assert.equal(detectLanguage([user("고쳐 주세요 `const value = readSettingsFromDisk()` /Users/me/project/src/index.ts https://example.com/docs")]), "Korean");
		assert.equal(detectLanguage([user("확인\n```ts\nexport function parseSettingsFile(text: string) {}\n```")]), "Korean");
	});

	it("reads older user messages while the latest ones hold too few letters", () => {
		assert.equal(detectLanguage([user("테스트를 돌려 주세요"), assistant("Done."), user("ok")]), "Korean");
		assert.equal(detectLanguage([user("Please run the tests"), user("ㅇㅇ")]), undefined);
		assert.equal(detectLanguage([user("테스트를 돌려 주세요"), user("Now please fix the failing test in the parser")]), undefined);
	});

	it("fills the language placeholder of the reminder prompt", () => {
		assert.equal(reminderText(DEFAULT_REMINDER_PROMPT, "Korean"), "When you reply to the user, write the reply in Korean, even if tool output, code, or your own notes are in another language.");
		assert.equal(reminderText(DEFAULT_REMINDER_PROMPT, undefined), `When you reply to the user, write the reply in ${UNDETECTED_LANGUAGE}, even if tool output, code, or your own notes are in another language.`);
		assert.equal(reminderText("Reply in Korean.", "Japanese"), "Reply in Korean.");
	});

	it("appends a system message or a user message", () => {
		const base = [system, user("hi")];
		assert.deepEqual(withReminder(base, "Use Korean.", true, 5).at(-1), { role: "system", content: "Use Korean.", timestamp: 5 });
		assert.deepEqual(withReminder(base, "Use Korean.", false, 5).at(-1), {
			role: "user",
			content: [{ type: "text", text: "<system-reminder>\nUse Korean.\n</system-reminder>" }],
			timestamp: 5,
		});
		assert.equal(base.length, 2);
	});
});

type Handler = (event: unknown, ctx: unknown) => Promise<{ messages: unknown[] } | undefined>;

/** The `context_with_system` handler, with the session entries it appended. */
function loadExtension() {
	const handlers = new Map<string, Handler>();
	const entries: { customType: string; data: unknown }[] = [];
	piLanguageReminder({
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		registerCommand: () => undefined,
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
	} as never);
	return Object.assign(handlers.get("context_with_system")!, { entries });
}

function context(options: { probability?: number; error?: string; midConvo?: boolean; model?: string } = {}) {
	const calls: unknown[] = [];
	const notices: string[] = [];
	const [provider, id] = (options.model ?? "anthropic/claude").split("/");
	return {
		calls,
		notices,
		ctx: {
			hasUI: true,
			ui: { notify: (message: string) => notices.push(message) },
			model: { provider, id, compat: options.midConvo ? { supportsMidConvoSystemMessages: true } : undefined },
			signal: undefined,
			modelRegistry: {
				findOfType: (type: string, p: string, i: string) => (type === "classifier" && p === "openrouter" && i === "typesafe/jev-1.13" ? { provider: p, id: i } : undefined),
				classify: async (_model: unknown, request: unknown, requestOptions: unknown) => {
					calls.push({ request, options: requestOptions });
					return options.error
						? { stopReason: "error", errorMessage: options.error, answers: {} }
						: { stopReason: "stop", answers: { [REPLY_QUESTION]: { type: "bool", probability: options.probability ?? 0.9 } } };
				},
			},
		},
	};
}

const afterTools = [system, user("고쳐줘"), assistant("", ["read"]), toolResult("ok")];

describe("context_with_system handler", () => {
	it("does nothing while disabled", async () => {
		fileText = JSON.stringify({ enabled: false, classifier_model: "openrouter/typesafe/jev-1.13" });
		const { ctx, calls } = context();
		const handler = loadExtension();
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(calls.length, 0);
		assert.deepEqual(handler.entries, []);
	});

	it("adds the reminder when the reply probability is above the threshold", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13", reminder_prompt: "Reply in Korean." });
		const { ctx, calls } = context({ probability: 0.8 });
		const handler = loadExtension();
		const result = await handler({ messages: afterTools }, ctx);
		assert.deepEqual(handler.entries, [
			{
				customType: CHECK_ENTRY_TYPE,
				data: { after: "toolResult", classifier_model: "openrouter/typesafe/jev-1.13", stop_reason: "stop", probability: 0.8, threshold: 0.6, reminder: "user", language: "Korean", prompt: "Reply in Korean." },
			},
		]);
		assert.equal(calls.length, 1);
		assert.deepEqual((calls[0] as { options: unknown }).options, { signal: undefined, timeoutMs: 10_000, maxRetries: 0 });
		assert.equal((calls[0] as { request: { questions: Record<string, unknown> } }).request.questions[REPLY_QUESTION], WORK_STEP_QUESTION);
		assert.equal(result?.messages.length, afterTools.length + 1);
		assert.deepEqual((result?.messages.at(-1) as { role: string }).role, "user");
	});

	it("checks the request that follows a user message", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13" });
		const { ctx, calls } = context({ probability: 0.8 });
		const messages = [system, user("안녕")];
		const result = await loadExtension()({ messages }, ctx);
		assert.deepEqual((calls[0] as { request: { state: unknown } }).request.state, { user_request: "안녕", steps_since_request: [] });
		assert.equal((calls[0] as { request: { questions: Record<string, unknown> } }).request.questions[REPLY_QUESTION], USER_MESSAGE_QUESTION);
		assert.equal(result?.messages.length, messages.length + 1);
	});

	it("records the detected language and sends the filled prompt", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13" });
		const { ctx } = context({ probability: 0.8 });
		const handler = loadExtension();
		const result = await handler({ messages: [system, user("테스트를 돌려 주세요")] }, ctx);
		const prompt = reminderText(DEFAULT_REMINDER_PROMPT, "Korean");
		assert.deepEqual((handler.entries[0] as { data: { language?: string; prompt?: string } }).data.language, "Korean");
		assert.deepEqual((handler.entries[0] as { data: { prompt?: string } }).data.prompt, prompt);
		assert.deepEqual(result?.messages.at(-1), withReminder([], prompt, false, (result?.messages.at(-1) as { timestamp: number }).timestamp)[0]);
	});

	it("checks the request that follows a notification", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13" });
		const { ctx, calls } = context({ probability: 0.8 });
		const handler = loadExtension();
		const messages = [system, user("고쳐줘"), assistant("Waiting."), notification("bg_1 completed")];
		const result = await handler({ messages }, ctx);
		assert.equal(calls.length, 1);
		assert.equal((handler.entries[0]?.data as { after: string }).after, "custom");
		assert.equal((calls[0] as { request: { questions: Record<string, unknown> } }).request.questions[REPLY_QUESTION], WORK_STEP_QUESTION);
		assert.equal(result?.messages.length, messages.length + 1);
	});

	it("adds a system message for models that accept one mid conversation", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13" });
		const { ctx } = context({ midConvo: true });
		const result = await loadExtension()({ messages: afterTools }, ctx);
		assert.deepEqual(result?.messages.at(-1), { role: "system", content: reminderText(DEFAULT_REMINDER_PROMPT, "Korean"), timestamp: (result?.messages.at(-1) as { timestamp: number }).timestamp });
	});

	it("leaves the request alone at or below the threshold", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13", threshold: 0.7 });
		const { ctx } = context({ probability: 0.7 });
		const handler = loadExtension();
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.deepEqual(handler.entries.map((entry) => entry.data), [
			{ after: "toolResult", classifier_model: "openrouter/typesafe/jev-1.13", stop_reason: "stop", probability: 0.7, threshold: 0.7, reminder: null },
		]);
	});

	it("skips requests that follow an assistant message, and models outside the targets", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13", target_models: ["openai/gpt"] });
		const handler = loadExtension();
		const { ctx, calls } = context();
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		const targeted = context({ model: "openai/gpt" });
		assert.equal(await handler({ messages: [system, user("hi"), assistant("done")] }, targeted.ctx), undefined);
		assert.equal(calls.length + targeted.calls.length, 0);
	});

	it("reports a classifier error once and leaves the request alone", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13" });
		const handler = loadExtension();
		const { ctx, notices } = context({ error: "rate limited" });
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.deepEqual(notices, ["pi-language-reminder: classifier failed: rate limited"]);
		assert.deepEqual(handler.entries.map((entry) => entry.data), Array(2).fill({ after: "toolResult", classifier_model: "openrouter/typesafe/jev-1.13", stop_reason: "error", error: "rate limited", threshold: 0.6, reminder: null }));
	});

	it("does not report an aborted classification", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13" });
		const { ctx, notices } = context();
		ctx.modelRegistry.classify = async () => ({ stopReason: "aborted", answers: {} }) as never;
		assert.equal(await loadExtension()({ messages: afterTools }, ctx), undefined);
		assert.deepEqual(notices, []);
	});

	it("uses the default classifier model when none is set", async () => {
		const { ctx, notices } = context();
		assert.equal(await loadExtension()({ messages: afterTools }, ctx), undefined);
		assert.deepEqual(notices, [`pi-language-reminder: classifier model ${DEFAULT_CLASSIFIER_MODEL} is not available`]);
	});

	it("reports a classifier model that is not available", async () => {
		fileText = JSON.stringify({ classifier_model: "gone/model" });
		const { ctx, notices, calls } = context();
		assert.equal(await loadExtension()({ messages: afterTools }, ctx), undefined);
		assert.equal(calls.length, 0);
		assert.deepEqual(notices, ["pi-language-reminder: classifier model gone/model is not available"]);
	});
});

describe("target models menu", () => {
	const ENTER = "\r";
	const DOWN = "\x1b[B";

	function menu(targets: typeof ALL_MODELS | string[]) {
		const saved: (typeof ALL_MODELS | string[])[] = [];
		const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
		const component = new TargetModelsMenu(theme, ["a/one", "b/two"], targets, (next) => (saved.push(next), true), () => undefined);
		return { component, saved };
	}

	it("unchecking a model while all are targeted keeps every other model", () => {
		const { component, saved } = menu(ALL_MODELS);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		assert.deepEqual(saved, [["b/two"]]);
	});

	it("toggles all models and single models", () => {
		const { component, saved } = menu(["a/one"]);
		component.handleInput(ENTER);
		component.handleInput(ENTER);
		component.handleInput(DOWN);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		assert.deepEqual(saved, [ALL_MODELS, [], ["b/two"]]);
	});

	it("filters rows by the typed query", () => {
		const { component, saved } = menu([]);
		for (const char of "two") component.handleInput(char);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		assert.deepEqual(saved, [["b/two"]]);
		assert.ok(component.render(80).some((line) => line.includes("[x] b/two")));
	});
});

describe("threshold input", () => {
	const ENTER = "\r";
	const BACKSPACE = "\x7f";
	const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;

	function input(threshold: number) {
		const saved: number[] = [];
		const component = new ThresholdInput(theme, threshold, (value) => saved.push(value), () => undefined);
		return { component, saved };
	}

	function retype(component: ThresholdInput, text: string) {
		for (let i = 0; i < 10; i++) component.handleInput(BACKSPACE);
		for (const char of text) component.handleInput(char);
		component.handleInput(ENTER);
	}

	it("parses numbers from 0 up to, but not including, 1", () => {
		assert.equal(parseThreshold(" 0.65 "), 0.65);
		assert.equal(parseThreshold("0"), 0);
		assert.equal(parseThreshold("1"), undefined);
		assert.equal(parseThreshold(""), undefined);
		assert.equal(parseThreshold("abc"), undefined);
	});

	it("saves a typed threshold", () => {
		const { component, saved } = input(0.6);
		retype(component, "0.65");
		assert.deepEqual(saved, [0.65]);
	});

	it("keeps an invalid threshold in the input with an error", () => {
		const { component, saved } = input(0.6);
		retype(component, "1.5");
		assert.deepEqual(saved, []);
		assert.ok(component.render(80).some((line) => line.includes("Enter a number from 0 up to, but not including, 1.")));
		component.handleInput(BACKSPACE);
		assert.ok(!component.render(80).some((line) => line.includes("Enter a number")));
	});
});
