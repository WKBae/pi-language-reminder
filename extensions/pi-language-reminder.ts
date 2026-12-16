import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getSelectListTheme,
	getSettingsListTheme,
	keyText,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Editor,
	fuzzyFilter,
	getKeybindings,
	Input,
	type SelectItem,
	SelectList,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { type Api, getCurrentSystemPrompt, type Model } from "@earendil-works/pi-ai";
import {
	type CheckedRole,
	classifierState,
	detectLanguage,
	isTargetModel,
	type Reminder,
	REPLY_QUESTION,
	reminderText,
	replyQuestion,
	triggerOf,
	withReminders,
} from "../src/reminder.ts";
import {
	ALL_MODELS,
	CLASSIFIER_MODEL_KEY,
	DEFAULT_CLASSIFIER_MODEL,
	DEFAULT_REMINDER_PROMPT,
	ENABLED_KEY,
	DEFAULT_THRESHOLD,
	parseThreshold,
	readSettings,
	REMINDER_PROMPT_KEY,
	type Settings,
	saveSetting,
	settingsPath,
	TARGET_MODELS_KEY,
	THRESHOLD_KEY,
} from "../src/settings.ts";

const SETTINGS_COMMAND = "language-reminder:settings";
/** The request waits for the classifier, so a slow one is given up on. */
const CLASSIFIER_TIMEOUT_MS = 10_000;
/** Failed checks in a row after which checks pause. */
const FAILURES_BEFORE_PAUSE = 3;
const PAUSE_MS = 5 * 60_000;

/** `customType` of the session entry recorded for each classifier check. */
export const CHECK_ENTRY_TYPE = "language-reminder";

export interface CheckEntry {
	after: CheckedRole;
	/** Key of the message the request followed; see `messageKey`. */
	anchor: string;
	classifier_model: string;
	stop_reason: "stop" | "error" | "aborted";
	error?: string;
	probability?: number;
	threshold: number;
	/** Role of the reminder message, or null when none was added. */
	reminder: "system" | "user" | null;
	/** Language detected from the user's messages when a reminder was added. */
	language?: string;
	prompt?: string;
}

/** Reminders recorded on the session branch, by anchor. The first one recorded
 *  for an anchor wins, so a request sent again gets the same reminder. */
export function pastReminders(entries: readonly unknown[]): Map<string, Reminder> {
	const reminders = new Map<string, Reminder>();
	for (const entry of entries as readonly { type?: unknown; customType?: unknown; data?: Partial<CheckEntry> }[]) {
		if (entry?.type !== "custom" || entry.customType !== CHECK_ENTRY_TYPE) continue;
		const { anchor, reminder, prompt } = entry.data ?? {};
		if (typeof anchor !== "string" || (reminder !== "system" && reminder !== "user") || typeof prompt !== "string") continue;
		if (!reminders.has(anchor)) reminders.set(anchor, { anchor, role: reminder, prompt });
	}
	return reminders;
}

function supportsMidConversationSystem(model: ExtensionContext["model"]): boolean {
	return (model?.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages === true;
}

function splitModelRef(ref: string): { provider: string; id: string } {
	const slash = ref.indexOf("/");
	return { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

type ClassifyResult = Awaited<ReturnType<ExtensionContext["modelRegistry"]["classify"]>>;

/** Classify with one deadline for the whole call, including authentication. */
async function classifyWithin(
	ctx: ExtensionContext,
	classifier: Parameters<ExtensionContext["modelRegistry"]["classify"]>[0],
	input: Parameters<ExtensionContext["modelRegistry"]["classify"]>[1],
): Promise<ClassifyResult> {
	const controller = new AbortController();
	const abort = () => controller.abort();
	ctx.signal?.addEventListener("abort", abort, { once: true });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<ClassifyResult>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve({ api: classifier.api, provider: classifier.provider, model: classifier.id, answers: {}, stopReason: "error", errorMessage: `timed out after ${CLASSIFIER_TIMEOUT_MS / 1000}s`, timestamp: Date.now() });
		}, CLASSIFIER_TIMEOUT_MS);
	});
	try {
		return await Promise.race([ctx.modelRegistry.classify(classifier, input, { signal: controller.signal, maxRetries: 0 }), timeout]);
	} finally {
		clearTimeout(timer);
		ctx.signal?.removeEventListener("abort", abort);
	}
}

export default function piLanguageReminder(pi: ExtensionAPI) {
	/** Warnings already shown; cleared when a check succeeds. */
	const reported = new Set<string>();
	const reportOnce = (ctx: ExtensionContext, message: string) => {
		if (reported.has(message)) return;
		reported.add(message);
		const text = `pi-language-reminder: ${message}`;
		if (ctx.hasUI) ctx.ui.notify(text, "warning");
		else process.stderr.write(`${text}\n`);
	};
	let failures = 0;
	let pausedUntil = 0;

	pi.on("context_with_system", async (event, ctx) => {
		const read = readSettings();
		if (read.error) {
			reportOnce(ctx, `reminders are off until ${settingsPath()} is fixed: ${read.error}`);
			return;
		}
		const { enabled, classifierModel, threshold, reminderPrompt, targetModels } = read.settings;
		if (!enabled || !isTargetModel(targetModels, ctx.model)) return;
		const reminders = pastReminders(ctx.sessionManager.getBranch());
		const systemRole = supportsMidConversationSystem(ctx.model) && ctx.getSystemPrompt() === getCurrentSystemPrompt(event.messages);
		const apply = () => {
			const placed = systemRole ? reminders : new Map([...reminders].map(([anchor, reminder]) => [anchor, { ...reminder, role: "user" as const }]));
			const messages = withReminders(event.messages, placed);
			return messages ? { messages } : undefined;
		};
		const trigger = triggerOf(event.messages);
		if (!ctx.hasUI || !trigger || reminders.has(trigger.key) || Date.now() < pausedUntil) return apply();
		const ref = splitModelRef(classifierModel);
		const classifier = ctx.modelRegistry.findOfType("classifier", ref.provider, ref.id);
		if (!classifier) {
			reportOnce(ctx, `classifier model ${classifierModel} is not available`);
			return apply();
		}
		if (!ctx.modelRegistry.hasConfiguredAuth(classifier as unknown as Model<Api>)) {
			reportOnce(ctx, `classifier model ${classifierModel} has no configured credentials`);
			return apply();
		}
		const result = await classifyWithin(ctx, classifier, { state: classifierState(event.messages), questions: { [REPLY_QUESTION]: replyQuestion(trigger) } });
		if (result.usage) pi.appendUsage({ kind: "classifier", provider: classifier.provider, model: classifier.id, usage: result.usage, note: "pi-language-reminder" });
		if (result.stopReason === "error") {
			reportOnce(ctx, `classifier failed: ${result.errorMessage ?? "unknown error"}`);
			if (++failures >= FAILURES_BEFORE_PAUSE) {
				failures = 0;
				pausedUntil = Date.now() + PAUSE_MS;
				reportOnce(ctx, `checks paused for ${PAUSE_MS / 60_000} minutes after ${FAILURES_BEFORE_PAUSE} failures in a row`);
			}
		} else if (result.stopReason === "stop") {
			failures = 0;
			reported.clear();
		}
		const answer = result.answers[REPLY_QUESTION];
		const probability = result.stopReason === "stop" && answer?.type === "bool" ? answer.probability : undefined;
		const reminded = probability !== undefined && probability > threshold;
		const language = reminded ? detectLanguage(event.messages) : undefined;
		const role = systemRole ? "system" : "user";
		const prompt = reminded ? reminderText(reminderPrompt, language) : undefined;
		const record: CheckEntry = {
			after: trigger.role,
			anchor: trigger.key,
			classifier_model: classifierModel,
			stop_reason: result.stopReason,
			...(result.errorMessage ? { error: result.errorMessage } : {}),
			...(probability !== undefined ? { probability } : {}),
			threshold,
			reminder: reminded ? role : null,
			...(language ? { language } : {}),
			...(prompt !== undefined ? { prompt } : {}),
		};
		pi.appendEntry(CHECK_ENTRY_TYPE, record);
		if (prompt !== undefined) reminders.set(trigger.key, { anchor: trigger.key, role, prompt });
		return apply();
	});

	pi.registerCommand(SETTINGS_COMMAND, {
		description: "Show or change pi-language-reminder settings",
		getArgumentCompletions: (prefix) => ("show".startsWith(prefix.trim()) ? [{ value: "show", label: "show", description: "Print the effective settings" }] : null),
		handler: async (args, ctx) => {
			if (args.trim() === "show" || !ctx.hasUI || ctx.mode !== "tui") {
				const read = readSettings();
				report(ctx, summary(read.settings, read.error), read.error ? "warning" : "info");
				return;
			}
			await openSettingsPanel(ctx);
		},
	});
}

function report(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else process.stderr.write(`${message}\n`);
}

function targetsLabel(targets: Settings["targetModels"]): string {
	if (targets === ALL_MODELS) return "All models";
	if (targets.length === 0) return "None";
	return targets.length === 1 ? targets[0]! : `${targets.length} models`;
}

function onOff(value: boolean): string {
	return value ? "on" : "off";
}

function promptLabel(prompt: string): string {
	return prompt.replace(/\s+/g, " ").trim();
}

function summary(settings: Settings, error: string | undefined): string {
	return [
		`pi-language-reminder settings (${settingsPath()})`,
		...(error ? [`Error: ${error}`, "Reminders are off until the file is fixed."] : []),
		`Enabled: ${onOff(settings.enabled)}`,
		`Classifier model: ${settings.classifierModel}`,
		`Threshold: ${settings.threshold}`,
		`Target models: ${settings.targetModels === ALL_MODELS ? ALL_MODELS : settings.targetModels.join(", ") || "none"}`,
		`Reminder prompt: ${settings.reminderPrompt}`,
	].join("\n");
}

async function openSettingsPanel(ctx: ExtensionCommandContext): Promise<void> {
	const classifierRefs = (await ctx.modelRegistry.getAvailableOfType("classifier")).map((model) => `${model.provider}/${model.id}`);
	const chatRefs = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`);
	const read = readSettings();
	const settings = read.settings;
	const fileError = read.error ? `Fix ${settingsPath()} first: ${read.error}` : undefined;

	const save = (key: Parameters<typeof saveSetting>[0], value: Parameters<typeof saveSetting>[1]): boolean => {
		try {
			saveSetting(key, value);
			return true;
		} catch (err) {
			ctx.ui.notify(`Could not save ${settingsPath()}: ${err instanceof Error ? err.message : String(err)}`, "error");
			return false;
		}
	};

	await ctx.ui.custom<undefined>((tui, theme, _kb, done) => {
		const rows: SettingItem[] = fileError
			? [{ id: "error", label: "Settings file", currentValue: "invalid", description: fileError }]
			: [
					{
						id: ENABLED_KEY,
						label: "Enabled",
						currentValue: onOff(settings.enabled),
						description: "Off turns reminders and classifier checks off.",
						values: ["on", "off"],
					},
					{
						id: CLASSIFIER_MODEL_KEY,
						label: "Classifier model",
						currentValue: settings.classifierModel,
						description: `Judges whether the next response is the reply to the user. Default ${DEFAULT_CLASSIFIER_MODEL}.`,
						submenu: (current, close) =>
							choiceSubmenu(
								theme,
								"Classifier model",
								"Runs after every user message, tool result, and notification on the target models.",
								[...new Set([...classifierRefs, settings.classifierModel])].map((ref) => ({ value: ref, label: ref })),
								current,
								close,
							),
					},
					{
						id: THRESHOLD_KEY,
						label: "Threshold",
						currentValue: String(settings.threshold),
						description: `The reminder is added when the reply probability is above this value. Default ${DEFAULT_THRESHOLD}.`,
						submenu: (_current, close) =>
							new ThresholdInput(theme, settings.threshold, (value) => {
								if (value === settings.threshold) return close();
								if (save(THRESHOLD_KEY, value)) settings.threshold = value;
								close(String(settings.threshold));
							}, () => close()),
					},
					{
						id: TARGET_MODELS_KEY,
						label: "Target models",
						currentValue: targetsLabel(settings.targetModels),
						description: "Models whose requests get the reminder.",
						submenu: (_current, close) =>
							new TargetModelsMenu(theme, chatRefs, settings.targetModels, (targets) => {
								if (!save(TARGET_MODELS_KEY, targets)) return false;
								settings.targetModels = targets;
								return true;
							}, () => close(targetsLabel(settings.targetModels))),
					},
					{
						id: REMINDER_PROMPT_KEY,
						label: "Reminder prompt",
						currentValue: promptLabel(settings.reminderPrompt),
						description: "Text added to the request when a reply to the user is likely. {language} becomes the language detected from your messages. Saving an empty prompt restores the default.",
						submenu: (_current, close) =>
							new PromptEditor(tui, theme, settings.reminderPrompt, (text) => {
								const value = text.trim() || DEFAULT_REMINDER_PROMPT;
								if (value === settings.reminderPrompt) return close();
								if (save(REMINDER_PROMPT_KEY, value === DEFAULT_REMINDER_PROMPT ? undefined : value)) settings.reminderPrompt = value;
								close(promptLabel(settings.reminderPrompt));
							}, () => close()),
					},
				];

		const list = new SettingsList(
			rows,
			10,
			getSettingsListTheme(),
			(id, value) => {
				if (id === ENABLED_KEY) {
					if (save(ENABLED_KEY, value === "on")) settings.enabled = value === "on";
					else list.updateValue(id, onOff(settings.enabled));
				} else if (id === CLASSIFIER_MODEL_KEY) {
					if (save(CLASSIFIER_MODEL_KEY, value)) settings.classifierModel = value;
					else list.updateValue(id, settings.classifierModel);
				}
			},
			() => done(undefined),
			{ enableSearch: true },
		);

		const container = new Container();
		container.addChild(new DynamicBorder((line: string) => theme.fg("border", line)));
		container.addChild(new Text(theme.bold(theme.fg("accent", "Language reminder settings")), 1, 0));
		container.addChild(new Text(theme.fg("muted", "Changes save immediately; closing the panel keeps them."), 1, 0));
		container.addChild(new Spacer(1));
		container.addChild(list);
		container.addChild(new DynamicBorder((line: string) => theme.fg("border", line)));
		return {
			render: (width: number) => container.render(width).map((line) => truncateToWidth(line, width)),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
}

function keyHints(theme: Theme, hints: [Parameters<typeof keyText>[0], string][]): string {
	return theme.fg("dim", `  ${hints.map(([binding, description]) => `${keyText(binding)} ${description}`).join(" · ")}`);
}

function choiceSubmenu(theme: Theme, title: string, description: string, options: SelectItem[], current: string, done: (value?: string) => void): Component {
	const list = new SelectList(options, Math.min(options.length, 10), getSelectListTheme());
	list.setSelectedIndex(Math.max(0, options.findIndex((option) => option.value === current)));
	list.onSelect = (item) => done(item.value === current ? undefined : item.value);
	list.onCancel = () => done();
	const container = new Container();
	container.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", description), 1, 0));
	container.addChild(new Spacer(1));
	container.addChild(list);
	container.addChild(new Text(keyHints(theme, [["tui.select.confirm", "to select"], ["tui.select.cancel", "to go back"]]), 0, 0));
	return {
		render: (width) => container.render(width),
		invalidate: () => container.invalidate(),
		handleInput: (data) => list.handleInput(data),
	};
}

/** A checklist of chat models with an "All models" row. Each toggle saves at
 *  once; `onChange` returns false when the save failed. */
export class TargetModelsMenu implements Component {
	private readonly search = new Input();
	private readonly theme: Theme;
	private readonly refs: string[];
	private targets: Settings["targetModels"];
	private readonly onChange: (targets: Settings["targetModels"]) => boolean;
	private readonly onClose: () => void;
	private selectedIndex = 0;

	constructor(theme: Theme, available: string[], targets: Settings["targetModels"], onChange: (targets: Settings["targetModels"]) => boolean, onClose: () => void) {
		this.theme = theme;
		this.targets = targets;
		this.onChange = onChange;
		this.onClose = onClose;
		this.refs = [...new Set([...available, ...(targets === ALL_MODELS ? [] : targets)])].sort();
		this.search.focused = true;
	}

	private rows(): string[] {
		const query = this.search.getValue().trim();
		return [ALL_MODELS, ...(query ? fuzzyFilter(this.refs, query, (ref) => ref) : this.refs)];
	}

	private isChecked(row: string): boolean {
		if (this.targets === ALL_MODELS) return true;
		return row !== ALL_MODELS && this.targets.includes(row);
	}

	private toggle(row: string): void {
		let next: Settings["targetModels"];
		if (row === ALL_MODELS) next = this.targets === ALL_MODELS ? [] : ALL_MODELS;
		else if (this.targets === ALL_MODELS) next = this.refs.filter((ref) => ref !== row);
		else next = this.targets.includes(row) ? this.targets.filter((ref) => ref !== row) : [...this.targets, row].sort();
		if (this.onChange(next)) this.targets = next;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const rows = this.rows();
		if (kb.matches(data, "tui.select.cancel")) this.onClose();
		else if (kb.matches(data, "tui.select.up")) this.selectedIndex = this.selectedIndex === 0 ? rows.length - 1 : this.selectedIndex - 1;
		else if (kb.matches(data, "tui.select.down")) this.selectedIndex = this.selectedIndex === rows.length - 1 ? 0 : this.selectedIndex + 1;
		else if (kb.matches(data, "tui.select.confirm")) {
			const row = rows[this.selectedIndex];
			if (row) this.toggle(row);
		} else {
			const query = this.search.getValue();
			this.search.handleInput(data);
			if (this.search.getValue() !== query) this.selectedIndex = 0;
		}
	}

	invalidate(): void {
		this.search.invalidate();
	}

	render(width: number): string[] {
		const rows = this.rows();
		this.selectedIndex = Math.min(this.selectedIndex, rows.length - 1);
		const maxVisible = 10;
		const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), rows.length - maxVisible));
		const lines = [truncateToWidth(` ${this.theme.bold(this.theme.fg("accent", "Target models"))}`, width), "", ...this.search.render(width), ""];
		for (const [offset, row] of rows.slice(start, start + maxVisible).entries()) {
			const selected = start + offset === this.selectedIndex;
			const label = `${this.isChecked(row) ? "[x]" : "[ ]"} ${row === ALL_MODELS ? "All models" : row}`;
			lines.push(truncateToWidth(`${selected ? this.theme.fg("accent", "→ ") : "  "}${selected ? this.theme.fg("accent", label) : label}`, width));
		}
		if (rows.length > maxVisible) lines.push(this.theme.fg("dim", `  (${this.selectedIndex + 1}/${rows.length})`));
		lines.push("", truncateToWidth(keyHints(this.theme, [["tui.select.confirm", "to toggle"], ["tui.select.cancel", "to go back"]]), width));
		return lines;
	}
}

/** A single-line input for the threshold. Enter saves a valid value; an
 *  invalid one stays in the input with an error line. */
export class ThresholdInput implements Component {
	private readonly input = new Input();
	private readonly theme: Theme;
	private readonly onCancel: () => void;
	private invalid = false;

	constructor(theme: Theme, threshold: number, onSubmit: (value: number) => void, onCancel: () => void) {
		this.theme = theme;
		this.onCancel = onCancel;
		this.input.setValue(String(threshold));
		this.input.focused = true;
		this.input.onSubmit = (text) => {
			const value = parseThreshold(text);
			this.invalid = value === undefined;
			if (value !== undefined) onSubmit(value);
		};
	}

	handleInput(data: string): void {
		if (getKeybindings().matches(data, "tui.select.cancel")) this.onCancel();
		else {
			this.invalid = false;
			this.input.handleInput(data);
		}
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): string[] {
		return [
			truncateToWidth(` ${this.theme.bold(this.theme.fg("accent", "Threshold"))}`, width),
			"",
			...this.input.render(width),
			...(this.invalid ? [truncateToWidth(this.theme.fg("error", "  Enter a number from 0 up to, but not including, 1."), width)] : []),
			"",
			truncateToWidth(keyHints(this.theme, [["tui.input.submit", "to save"], ["tui.select.cancel", "to cancel"]]), width),
		];
	}
}

/** A multi-line editor for the reminder prompt. */
class PromptEditor implements Component {
	private readonly editor: Editor;
	private readonly theme: Theme;
	private readonly onCancel: () => void;

	constructor(tui: TUI, theme: Theme, prompt: string, onSubmit: (text: string) => void, onCancel: () => void) {
		this.theme = theme;
		this.onCancel = onCancel;
		this.editor = new Editor(tui, { borderColor: (text) => theme.fg("border", text), selectList: getSelectListTheme() });
		this.editor.setText(prompt);
		this.editor.focused = true;
		this.editor.onSubmit = onSubmit;
	}

	handleInput(data: string): void {
		if (getKeybindings().matches(data, "tui.select.cancel")) this.onCancel();
		else this.editor.handleInput(data);
	}

	invalidate(): void {
		this.editor.invalidate();
	}

	render(width: number): string[] {
		return [
			truncateToWidth(` ${this.theme.bold(this.theme.fg("accent", "Reminder prompt"))}`, width),
			"",
			...this.editor.render(width),
			truncateToWidth(keyHints(this.theme, [["tui.input.submit", "to save"], ["tui.input.newLine", "for a new line"], ["tui.select.cancel", "to cancel"]]), width),
		];
	}
}
