import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import piLanguageReminder, { CHECK_ENTRY_TYPE, type CheckEntry, pastReminders, TargetModelsMenu, ThresholdInput } from "../extensions/pi-language-reminder.ts";
import {
	classifierState,
	detectLanguage,
	IMAGE_PLACEHOLDER,
	isTargetModel,
	messageKey,
	REPLY_QUESTION,
	reminderText,
	replyQuestion,
	triggerOf,
	UNDETECTED_LANGUAGE,
	USER_MESSAGE_QUESTION,
	userReminderText,
	WORK_STEP_QUESTION,
	withReminders,
} from "../src/reminder.ts";
import { ALL_MODELS, DEFAULT_CLASSIFIER_MODEL, DEFAULT_REMINDER_PROMPT, DEFAULT_THRESHOLD, isModelRef, parseSettings, parseThreshold, readSettings, saveSetting, settingsDeps } from "../src/settings.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-language-reminder-test-"));
const settingsFile = join(agentDir, "pi-language-reminder.json");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const realDeps = { ...settingsDeps };
/** Paths outside the temporary agent directory that the code tried to touch. */
const violations: string[] = [];
/** The settings file content, or undefined when the file does not exist. */
let fileText: string | undefined;

function guard(file: string): void {
	if (file === settingsFile) return;
	violations.push(file);
	throw new Error(`test isolation violation: ${file}`);
}

function readStub(file: string): string {
	guard(file);
	if (fileText === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
	return fileText;
}

before(() => {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	initTheme("dark");
	settingsDeps.readFile = readStub;
	settingsDeps.writeFile = (file, data) => {
		guard(file);
		fileText = data;
	};
});
after(() => {
	Object.assign(settingsDeps, realDeps);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
	assert.deepEqual(violations, [], "test isolation violation");
});
beforeEach(() => {
	fileText = undefined;
});

const user = (text: string, timestamp = 1) => ({ role: "user", content: text, timestamp });
const assistant = (text: string, calls: string[] = [], extra: Record<string, unknown> = {}) => ({
	role: "assistant",
	content: [...(text ? [{ type: "text", text }] : []), ...calls.map((name, i) => ({ type: "toolCall", id: `c${i}`, name, arguments: { path: "a.ts" } }))],
	timestamp: 2,
	...extra,
});
const toolResult = (output: string, isError = false, toolCallId = "c0") => ({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text: output }], isError, timestamp: 3 });
const system = { role: "system", content: "You are Pi.", timestamp: 0 };
const systemUpdate = { role: "system", content: "", sections: { date: "today" }, timestamp: 4 };
const notification = (text: string) => ({ role: "custom", customType: "background", content: text, display: true, timestamp: 5 });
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

	it("accepts only provider/id model references", () => {
		assert.equal(isModelRef("openrouter/typesafe/jev-1.13"), true);
		for (const ref of ["", "x", "/x", "x/", "a b/c", 1]) assert.equal(isModelRef(ref), false, String(ref));
		assert.match(parseSettings(JSON.stringify({ classifier_model: "/x" })).error ?? "", /classifier_model/);
		assert.match(parseSettings(JSON.stringify({ target_models: ["a/b", "x/"] })).error ?? "", /target_models/);
	});

	it("reports invalid JSON", () => {
		assert.match(parseSettings("{").error ?? "", /invalid JSON/);
	});

	it("reports a file it cannot read", () => {
		settingsDeps.readFile = (file) => {
			guard(file);
			throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
		};
		try {
			assert.match(readSettings().error ?? "", /permission denied/);
		} finally {
			settingsDeps.readFile = readStub;
		}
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

	it("writes through a temp file that it removes", () => {
		const dir = mkdtempSync(join(agentDir, "writer-"));
		const file = join(dir, "settings.json");
		realDeps.writeFile(file, "{}\n");
		realDeps.writeFile(file, '{"threshold":0.5}\n');
		assert.equal(realDeps.readFile(file), '{"threshold":0.5}\n');
		assert.deepEqual(readdirSync(dir), ["settings.json"]);
	});
});

describe("reminder", () => {
	it("checks requests that follow a user message, tool results, or a notification", () => {
		const key = (message: unknown) => messageKey(message);
		const result = toolResult("x");
		assert.deepEqual(triggerOf([system, user("hi"), assistant("", ["read"]), result]), { role: "toolResult", key: key(result), userTurn: false });
		assert.deepEqual(triggerOf([system, user("hi")]), { role: "user", key: key(user("hi")), userTurn: true });
		assert.deepEqual(triggerOf([system, user("hi"), assistant("Waiting."), notification("bg_1 completed")])?.role, "custom");
		assert.equal(triggerOf([system, user("hi"), assistant("done")]), undefined);
		assert.equal(triggerOf([]), undefined);
	});

	it("looks past trailing system messages and messages left out of the context", () => {
		const result = toolResult("x");
		assert.equal(triggerOf([system, user("hi"), assistant("", ["read"]), result, systemUpdate])?.key, messageKey(result));
		const hidden = { role: "bashExecution", command: "ls", output: "", excludeFromContext: true, timestamp: 9 };
		assert.equal(triggerOf([system, user("hi"), hidden])?.role, "user");
	});

	it("asks the user message question until the agent responds", () => {
		const withNotice = triggerOf([system, user("hi"), notification("context loaded")])!;
		assert.equal(withNotice.role, "custom");
		assert.equal(replyQuestion(withNotice), USER_MESSAGE_QUESTION);
		assert.equal(replyQuestion(triggerOf([system, user("hi"), assistant("", ["read"]), toolResult("x")])!), WORK_STEP_QUESTION);
	});

	it("keys tool results by call and notifications by type", () => {
		assert.notEqual(messageKey(toolResult("a", false, "c0")), messageKey(toolResult("a", false, "c1")));
		assert.notEqual(messageKey(notification("a")), messageKey({ ...notification("a"), customType: "other" }));
	});

	it("adds notifications as steps and each assistant step's reasoning", () => {
		const state = classifierState([system, user("고쳐줘"), reasoning("Run the tests, then report.", ["bash"]), toolResult("started bg_1"), assistant("Waiting."), notification("bg_1 completed")]);
		assert.equal(state.user_request, "고쳐줘");
		assert.deepEqual(state.steps_since_request[0], { role: "assistant", reasoning: "Run the tests, then report.", tool_calls: ['bash {"path":"a.ts"}'] });
		assert.deepEqual(state.steps_since_request.at(-1), { role: "notification", type: "background", content: "bg_1 completed" });
		const long = classifierState([system, user("고쳐줘"), reasoning(`${"a".repeat(500)}${"x".repeat(1500)}`, ["bash"]), toolResult("ok")]);
		assert.equal(long.steps_since_request[0]?.reasoning, "x".repeat(1500));
	});

	it("builds state from the latest user message and the steps after it", () => {
		const state = classifierState([system, user("old"), assistant("done"), user("새 요청"), assistant("Reading.", ["read"]), toolResult("x".repeat(5000), true)]);
		assert.equal(state.user_request, "새 요청");
		assert.equal(state.steps_since_request.length, 2);
		assert.deepEqual(state.steps_since_request[0], { role: "assistant", text: "Reading.", tool_calls: ['read {"path":"a.ts"}'] });
		const result = state.steps_since_request[1]!;
		assert.equal(result.role, "tool_result");
		assert.equal(result.is_error, true);
		assert.ok(String(result.output).length <= 310);
	});

	it("shows images as a placeholder", () => {
		const image = { type: "image", data: "", mimeType: "image/png" };
		const state = classifierState([system, user("old"), assistant("done"), { role: "user", content: [image], timestamp: 1 }, assistant("", ["read"]), { ...toolResult(""), content: [image] }]);
		assert.equal(state.user_request, IMAGE_PLACEHOLDER);
		assert.equal(state.steps_since_request[1]?.output, IMAGE_PLACEHOLDER);
	});

	it("leaves out assistant messages that ended in an error or were aborted", () => {
		const state = classifierState([system, user("hi"), assistant("partial", [], { stopReason: "error" }), assistant("", [], { stopReason: "aborted" }), notification("retry")]);
		assert.deepEqual(state.steps_since_request, [{ role: "notification", type: "background", content: "retry" }]);
	});

	it("lists at most ten tool calls of one step", () => {
		const calls = Array.from({ length: 12 }, (_, i) => `t${i}`);
		const state = classifierState([system, user("hi"), assistant("", calls)]);
		const listed = state.steps_since_request[0]?.tool_calls as string[];
		assert.equal(listed.length, 11);
		assert.equal(listed.at(-1), "… 2 more");
	});

	it("keeps the latest assistant step when many tool results follow it", () => {
		const calls = Array.from({ length: 14 }, (_, i) => `t${i}`);
		const results = calls.map((_, i) => toolResult(`r${i}`, false, `c${i}`));
		const state = classifierState([system, user("hi"), assistant("Reading all.", calls), ...results]);
		assert.equal(state.steps_since_request[0]?.role, "assistant");
		assert.equal(state.steps_since_request.length, 15);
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

	it("tells Japanese from Chinese by the share of kana", () => {
		assert.equal(detectLanguage([user("全テスト実行後結果報告")]), "Japanese");
		assert.equal(detectLanguage([user("設定ファイルの読込失敗時の処理を確認")]), "Japanese");
		assert.equal(detectLanguage([user("请把这个函数里的「データ」变量改名为结果")]), "Chinese");
	});

	it("leaves code, URLs, and paths out of language detection", () => {
		assert.equal(detectLanguage([user("확인 https://example.com/search?q=language+detection+rules+for+messages")]), "Korean");
		assert.equal(detectLanguage([user("고쳐 주세요 `const value = readSettingsFromDisk()` /Users/me/project/src/index.ts https://example.com/docs")]), "Korean");
		assert.equal(detectLanguage([user("확인\n```ts\nexport function parseSettingsFile(text: string) {}\n```")]), "Korean");
		assert.equal(detectLanguage([user(`${"```\n"}${"const value = 1;\n".repeat(300)}${"```\n"}이 코드를 고쳐 주세요`)]), "Korean");
		assert.equal(detectLanguage([user("이 코드를 고쳐 주세요\n```ts\nconst a = 1; const b = 2; const c = 3; const d = 4;")]), "Korean");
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

	it("places each reminder at its anchor", () => {
		const result = toolResult("ok");
		const base = [system, user("hi"), assistant("", ["read"]), result, systemUpdate];
		const placed = withReminders(base, new Map([
			[messageKey(user("hi")), { anchor: messageKey(user("hi")), role: "system" as const, prompt: "Use Korean." }],
			[messageKey(result), { anchor: messageKey(result), role: "user" as const, prompt: "Use Korean." }],
		]))!;
		assert.equal(placed.length, base.length + 1);
		assert.deepEqual(placed[2], { role: "system", content: "Use Korean.", timestamp: 1 });
		assert.deepEqual(placed[4], { ...result, content: [...result.content, { type: "text", text: userReminderText("Use Korean.") }] });
		assert.equal(placed.at(-1), systemUpdate);
		assert.equal(base[3], result);
		assert.deepEqual(withReminders([user("hi")], new Map([[messageKey(user("hi")), { anchor: "", role: "user" as const, prompt: "P" }]]))![0], {
			role: "user",
			content: [{ type: "text", text: "hi" }, { type: "text", text: userReminderText("P") }],
			timestamp: 1,
		});
		const frozen = Object.freeze({ ...result, content: Object.freeze([...result.content]) });
		const map = new Map([[messageKey(frozen), { anchor: messageKey(frozen), role: "user" as const, prompt: "P" }]]);
		assert.deepEqual(withReminders([frozen], map), withReminders([frozen], map));
		assert.equal(frozen.content.length, 1);
		assert.equal(withReminders(base, new Map()), undefined);
		assert.equal(withReminders(base, new Map([["gone", { anchor: "gone", role: "user" as const, prompt: "P" }]])), undefined);
	});
});

type Handler = (event: unknown, ctx: unknown) => Promise<{ messages: unknown[] } | undefined>;
type SessionEntry = { type: "custom"; customType: string; data: unknown };

/** The `context_with_system` handler, with the session branch it appends to
 *  and the usage it records. */
function loadExtension() {
	const handlers = new Map<string, Handler>();
	const entries: SessionEntry[] = [];
	const usage: unknown[] = [];
	piLanguageReminder({
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		registerCommand: () => undefined,
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		appendUsage: (record: unknown) => usage.push(record),
	} as never);
	return Object.assign(handlers.get("context_with_system")!, { entries, usage });
}

const CLASSIFIER = { api: "typesafe-system-one", provider: "openrouter", id: "typesafe/jev-1.13" };

function context(
	handler: ReturnType<typeof loadExtension>,
	options: { probability?: number; error?: string; midConvo?: boolean; model?: string; forcedPrompt?: string; auth?: boolean; usage?: unknown } = {},
) {
	const calls: { request: unknown; options: { signal?: AbortSignal } }[] = [];
	const notices: string[] = [];
	const [provider, id] = (options.model ?? "anthropic/claude").split("/");
	return {
		calls,
		notices,
		ctx: {
			hasUI: true,
			ui: { notify: (message: string) => notices.push(message) },
			model: { provider, id, compat: options.midConvo ? { supportsMidConvoSystemMessages: true } : undefined },
			signal: undefined as AbortSignal | undefined,
			sessionManager: { getBranch: () => handler.entries },
			getSystemPrompt: () => options.forcedPrompt ?? system.content,
			modelRegistry: {
				findOfType: (type: string, p: string, i: string) => (type === "classifier" && p === CLASSIFIER.provider && i === CLASSIFIER.id ? CLASSIFIER : undefined),
				hasConfiguredAuth: () => options.auth ?? true,
				classify: async (_model: unknown, request: unknown, requestOptions: { signal?: AbortSignal }): Promise<unknown> => {
					calls.push({ request, options: requestOptions });
					return options.error
						? { stopReason: "error", errorMessage: options.error, answers: {} }
						: { stopReason: "stop", answers: { [REPLY_QUESTION]: { type: "bool", probability: options.probability ?? 0.9 } }, ...(options.usage ? { usage: options.usage } : {}) };
				},
			},
		},
	};
}

const CONFIGURED = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13" });
const afterToolResult = toolResult("ok");
const afterTools = [system, user("고쳐줘"), assistant("", ["read"]), afterToolResult];
const checks = (handler: ReturnType<typeof loadExtension>) => handler.entries.map((entry) => entry.data as CheckEntry);

describe("context_with_system handler", () => {
	it("does nothing while disabled", async () => {
		fileText = JSON.stringify({ enabled: false, classifier_model: "openrouter/typesafe/jev-1.13" });
		const handler = loadExtension();
		const { ctx, calls } = context(handler);
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(calls.length, 0);
		assert.deepEqual(handler.entries, []);
	});

	it("turns off with a warning while the settings file has an error", async () => {
		fileText = JSON.stringify({ threshold: 2 });
		const handler = loadExtension();
		const { ctx, calls, notices } = context(handler);
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(calls.length, 0);
		assert.equal(notices.length, 1);
		assert.match(notices[0]!, /reminders are off until .*pi-language-reminder\.json is fixed: expected a number/);
	});

	it("adds the reminder to the tool result when the reply probability is above the threshold", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13", reminder_prompt: "Reply in Korean." });
		const handler = loadExtension();
		const { ctx, calls } = context(handler, { probability: 0.8 });
		const result = await handler({ messages: afterTools }, ctx);
		assert.deepEqual(checks(handler), [
			{ after: "toolResult", anchor: messageKey(afterToolResult), classifier_model: "openrouter/typesafe/jev-1.13", stop_reason: "stop", probability: 0.8, threshold: 0.6, reminder: "user", language: "Korean", prompt: "Reply in Korean." },
		]);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.options.signal instanceof AbortSignal, true);
		assert.equal((calls[0]!.request as { questions: Record<string, unknown> }).questions[REPLY_QUESTION], WORK_STEP_QUESTION);
		assert.equal(result?.messages.length, afterTools.length);
		assert.deepEqual(result?.messages.at(-1), { ...afterToolResult, content: [...afterToolResult.content, { type: "text", text: userReminderText("Reply in Korean.") }] });
	});

	it("keeps earlier reminders in place on later requests", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const first = await handler({ messages: [system, user("안녕")] }, context(handler, { probability: 0.8 }).ctx);
		const later = [system, user("안녕"), assistant("", ["read"]), toolResult("ok")];
		const { ctx } = context(handler, { probability: 0.1 });
		const second = await handler({ messages: later }, ctx);
		assert.deepEqual(second?.messages[1], first?.messages[1]);
		assert.equal(second?.messages.length, later.length);
		assert.equal(checks(handler).length, 2);
	});

	it("reuses the reminder when a request is sent again without checking", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const first = await handler({ messages: afterTools }, context(handler, { probability: 0.8 }).ctx);
		const { ctx, calls } = context(handler, { probability: 0.1 });
		assert.deepEqual(await handler({ messages: afterTools }, ctx), first);
		assert.equal(calls.length, 0);
	});

	it("keeps earlier reminders in place without checking when Pi runs without a UI", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const first = await handler({ messages: [system, user("안녕")] }, context(handler, { probability: 0.8 }).ctx);
		const later = [system, user("안녕"), assistant("", ["read"]), toolResult("ok")];
		const { ctx, calls } = context(handler, { probability: 0.8 });
		ctx.hasUI = false;
		const second = await handler({ messages: later }, ctx);
		assert.deepEqual(second?.messages[1], first?.messages[1]);
		assert.equal(second?.messages.length, later.length);
		assert.equal(calls.length, 0);
		assert.equal(checks(handler).length, 1);
	});

	it("leaves earlier reminders out while disabled", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		await handler({ messages: afterTools }, context(handler, { probability: 0.8 }).ctx);
		fileText = JSON.stringify({ enabled: false });
		assert.equal(await handler({ messages: afterTools }, context(handler).ctx), undefined);
	});

	it("checks the request that follows a user message", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const { ctx, calls } = context(handler, { probability: 0.8 });
		const messages = [system, user("안녕")];
		const result = await handler({ messages }, ctx);
		assert.deepEqual((calls[0]!.request as { state: unknown }).state, { user_request: "안녕", steps_since_request: [] });
		assert.equal((calls[0]!.request as { questions: Record<string, unknown> }).questions[REPLY_QUESTION], USER_MESSAGE_QUESTION);
		assert.deepEqual(result?.messages.at(-1), { role: "user", content: [{ type: "text", text: "안녕" }, { type: "text", text: userReminderText(reminderText(DEFAULT_REMINDER_PROMPT, "Korean")) }], timestamp: 1 });
	});

	it("checks the request that follows a notification", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const { ctx, calls } = context(handler, { probability: 0.8 });
		const messages = [system, user("고쳐줘"), assistant("Waiting."), notification("bg_1 completed")];
		const result = await handler({ messages }, ctx);
		assert.equal(calls.length, 1);
		assert.equal(checks(handler)[0]?.after, "custom");
		assert.equal((calls[0]!.request as { questions: Record<string, unknown> }).questions[REPLY_QUESTION], WORK_STEP_QUESTION);
		assert.equal(result?.messages.length, messages.length);
	});

	it("adds a system message for models that accept one mid conversation", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const messages = [...afterTools, systemUpdate];
		const { ctx } = context(handler, { midConvo: true });
		ctx.getSystemPrompt = () => getCurrentSystemPrompt(messages as never);
		const result = await handler({ messages }, ctx);
		assert.deepEqual(result?.messages.slice(-2), [{ role: "system", content: reminderText(DEFAULT_REMINDER_PROMPT, "Korean"), timestamp: afterToolResult.timestamp }, systemUpdate]);
		assert.equal(checks(handler)[0]?.reminder, "system");
	});

	it("places earlier system reminders as text parts on a model without mid conversation system messages", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const first = context(handler, { midConvo: true, probability: 0.8 });
		first.ctx.getSystemPrompt = () => getCurrentSystemPrompt([system] as never);
		await handler({ messages: [system, user("안녕")] }, first.ctx);
		assert.equal(checks(handler)[0]?.reminder, "system");
		const later = [system, user("안녕"), assistant("", ["read"]), toolResult("ok")];
		const result = await handler({ messages: later }, context(handler, { probability: 0.1 }).ctx);
		assert.equal(result?.messages.length, later.length);
		assert.deepEqual((result?.messages[1] as { content: unknown }).content, [{ type: "text", text: "안녕" }, { type: "text", text: userReminderText(reminderText(DEFAULT_REMINDER_PROMPT, "Korean")) }]);
	});

	it("adds a user reminder when the system prompt is replaced for the run", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const result = await handler({ messages: afterTools }, context(handler, { midConvo: true, forcedPrompt: "Forced." }).ctx);
		assert.equal(checks(handler)[0]?.reminder, "user");
		assert.equal(result?.messages.length, afterTools.length);
	});

	it("leaves the request alone at or below the threshold", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13", threshold: 0.7 });
		const handler = loadExtension();
		assert.equal(await handler({ messages: afterTools }, context(handler, { probability: 0.7 }).ctx), undefined);
		assert.deepEqual(checks(handler), [
			{ after: "toolResult", anchor: messageKey(afterToolResult), classifier_model: "openrouter/typesafe/jev-1.13", stop_reason: "stop", probability: 0.7, threshold: 0.7, reminder: null },
		]);
	});

	it("skips requests that follow an assistant message, and models outside the targets", async () => {
		fileText = JSON.stringify({ classifier_model: "openrouter/typesafe/jev-1.13", target_models: ["openai/gpt"] });
		const handler = loadExtension();
		const { ctx, calls } = context(handler);
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		const targeted = context(handler, { model: "openai/gpt" });
		assert.equal(await handler({ messages: [system, user("hi"), assistant("done")] }, targeted.ctx), undefined);
		assert.equal(calls.length + targeted.calls.length, 0);
	});

	it("records the classifier's usage", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		await handler({ messages: afterTools }, context(handler, { usage }).ctx);
		assert.deepEqual(handler.usage, [{ kind: "classifier", provider: CLASSIFIER.provider, model: CLASSIFIER.id, usage, note: "pi-language-reminder" }]);
	});

	it("reports a classifier error once and pauses checks after three in a row", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const { ctx, notices, calls } = context(handler, { error: "rate limited" });
		for (let i = 0; i < 4; i++) assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(calls.length, 3);
		assert.deepEqual(notices, ["pi-language-reminder: classifier failed: rate limited", "pi-language-reminder: checks paused for 5 minutes after 3 failures in a row"]);
		assert.deepEqual(checks(handler), Array(3).fill({ after: "toolResult", anchor: messageKey(afterToolResult), classifier_model: "openrouter/typesafe/jev-1.13", stop_reason: "error", error: "rate limited", threshold: 0.6, reminder: null }));
	});

	it("reports an error again after a successful check", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const failing = context(handler, { error: "rate limited" });
		await handler({ messages: afterTools }, failing.ctx);
		await handler({ messages: afterTools }, context(handler, { probability: 0.1 }).ctx);
		await handler({ messages: afterTools }, failing.ctx);
		assert.equal(failing.notices.length, 2);
	});

	it("gives up on a classifier that does not answer in time", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		fileText = CONFIGURED;
		const handler = loadExtension();
		const { ctx, notices } = context(handler);
		let signal: AbortSignal | undefined;
		ctx.modelRegistry.classify = (_model, _request, options) => {
			signal = options.signal;
			return new Promise(() => undefined);
		};
		const pending = handler({ messages: afterTools }, ctx);
		await Promise.resolve();
		t.mock.timers.tick(10_000);
		assert.equal(await pending, undefined);
		assert.equal(signal?.aborted, true);
		assert.deepEqual(notices, ["pi-language-reminder: classifier failed: timed out after 10s"]);
	});

	it("does not report an aborted classification", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const { ctx, notices } = context(handler);
		ctx.modelRegistry.classify = async () => ({ stopReason: "aborted", answers: {} });
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.deepEqual(notices, []);
	});

	it("writes warnings to stderr without a UI", async (t) => {
		fileText = "{";
		const handler = loadExtension();
		const { ctx, notices } = context(handler);
		ctx.hasUI = false;
		const written: string[] = [];
		t.mock.method(process.stderr, "write", (text: string) => (written.push(text), true));
		await handler({ messages: afterTools }, ctx);
		assert.deepEqual(notices, []);
		assert.equal(written.length, 1);
		assert.match(written[0]!, /^pi-language-reminder: reminders are off until .+ is fixed: /);
	});

	it("uses the default classifier model when none is set", async () => {
		const handler = loadExtension();
		const { ctx, notices } = context(handler);
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.deepEqual(notices, [`pi-language-reminder: classifier model ${DEFAULT_CLASSIFIER_MODEL} is not available`]);
	});

	it("reports a classifier model that is not available", async () => {
		fileText = JSON.stringify({ classifier_model: "gone/model" });
		const handler = loadExtension();
		const { ctx, notices, calls } = context(handler);
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(calls.length, 0);
		assert.deepEqual(notices, ["pi-language-reminder: classifier model gone/model is not available"]);
	});

	it("reports a classifier model without credentials and records nothing", async () => {
		fileText = CONFIGURED;
		const handler = loadExtension();
		const { ctx, notices, calls } = context(handler, { auth: false });
		assert.equal(await handler({ messages: afterTools }, ctx), undefined);
		assert.equal(calls.length, 0);
		assert.deepEqual(handler.entries, []);
		assert.deepEqual(notices, ["pi-language-reminder: classifier model openrouter/typesafe/jev-1.13 has no configured credentials"]);
	});

	it("reads past reminders from the session branch", () => {
		const entry = (data: Partial<CheckEntry>) => ({ type: "custom", customType: CHECK_ENTRY_TYPE, data });
		const reminders = pastReminders([
			entry({ anchor: "a", reminder: "user", prompt: "first" }),
			entry({ anchor: "a", reminder: "system", prompt: "second" }),
			entry({ anchor: "b", reminder: null }),
			entry({ reminder: "user", prompt: "no anchor" }),
			{ type: "custom", customType: "other", data: { anchor: "c", reminder: "user", prompt: "x" } },
		]);
		assert.deepEqual([...reminders.values()], [{ anchor: "a", role: "user", prompt: "first" }]);
	});
});

describe("settings command", () => {
	it("prints the settings and the file error without a UI", async (t) => {
		fileText = JSON.stringify({ threshold: 2 });
		let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
		piLanguageReminder({ on: () => undefined, registerCommand: (_name: string, options: typeof command) => (command = options) } as never);
		const written: string[] = [];
		t.mock.method(process.stderr, "write", (text: string) => (written.push(text), true));
		await command!.handler("", { hasUI: false, mode: "print" });
		assert.equal(written.length, 1);
		assert.match(written[0]!, /Error: expected a number from 0 up to 1 for threshold\nReminders are off until the file is fixed\./);
		assert.match(written[0]!, /Threshold: 0\.6/);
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

	it("keeps the selection on keys that leave the query unchanged", () => {
		const { component, saved } = menu([]);
		component.handleInput(DOWN);
		component.handleInput("\x1b[D");
		component.handleInput(ENTER);
		assert.deepEqual(saved, [["a/one"]]);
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
