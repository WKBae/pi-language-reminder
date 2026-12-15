/** The extension's settings file, <agent-dir>/pi-language-reminder.json. */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const ENABLED_KEY = "enabled";
export const CLASSIFIER_MODEL_KEY = "classifier_model";
export const THRESHOLD_KEY = "threshold";
export const REMINDER_PROMPT_KEY = "reminder_prompt";
export const TARGET_MODELS_KEY = "target_models";

/** `target_models` value that applies the reminder to every model. */
export const ALL_MODELS = "all";

export const DEFAULT_CLASSIFIER_MODEL = "typesafe/jev-latest";

export const DEFAULT_THRESHOLD = 0.6;

/** A probability the reminder threshold can take: from 0 up to, but not including, 1. */
export function isThreshold(value: unknown): value is number {
	return typeof value === "number" && value >= 0 && value < 1;
}

/** The threshold typed as text, or undefined when it is not a valid threshold. */
export function parseThreshold(text: string): number | undefined {
	const value = text.trim() === "" ? Number.NaN : Number(text);
	return isThreshold(value) ? value : undefined;
}

/** A `provider/id` model reference: a provider without slashes, then an id
 *  that may hold more slashes. */
export function isModelRef(value: unknown): value is string {
	return typeof value === "string" && /^[^/\s]+\/\S+$/.test(value);
}

export const DEFAULT_REMINDER_PROMPT =
	"When you reply to the user, write the reply in {language}, even if tool output, code, or your own notes are in another language.";

/** The settings as written in the file. Every key is optional; an absent key
 *  takes its default. */
export interface SettingsFile {
	enabled?: boolean;
	classifier_model?: string;
	threshold?: number;
	reminder_prompt?: string;
	target_models?: typeof ALL_MODELS | string[];
}

export type SettingKey = keyof SettingsFile;

export interface Settings {
	enabled: boolean;
	/** `provider/id` of the classifier model. */
	classifierModel: string;
	/** The reminder is added when the reply probability is above this value. */
	threshold: number;
	reminderPrompt: string;
	/** `provider/id` of each model that gets reminders, or `all`. */
	targetModels: typeof ALL_MODELS | string[];
}

export interface SettingsRead {
	settings: Settings;
	/** The parsed file a save edits in place; `{}` when missing or unusable. */
	source: Record<string, unknown>;
	error?: string;
}

const KNOWN_KEYS: readonly string[] = [ENABLED_KEY, CLASSIFIER_MODEL_KEY, THRESHOLD_KEY, REMINDER_PROMPT_KEY, TARGET_MODELS_KEY];

export function settingsPath(): string {
	return path.join(getAgentDir(), "pi-language-reminder.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Parse the settings file text. A mistyped value is reported and its key takes
 *  the default, so the rest of the file still applies. */
export function parseSettings(raw: string | undefined): SettingsRead {
	const settings: Settings = { enabled: true, classifierModel: DEFAULT_CLASSIFIER_MODEL, threshold: DEFAULT_THRESHOLD, reminderPrompt: DEFAULT_REMINDER_PROMPT, targetModels: ALL_MODELS };
	if (raw === undefined) return { settings, source: {} };
	let source: unknown;
	try {
		source = JSON.parse(raw);
	} catch (err) {
		return { settings, source: {}, error: `invalid JSON (${err instanceof Error ? err.message : String(err)})` };
	}
	if (!isPlainObject(source)) return { settings, source: {}, error: "expected a JSON object" };
	const errors: string[] = [];
	const enabled = source[ENABLED_KEY];
	if (typeof enabled === "boolean") settings.enabled = enabled;
	else if (enabled !== undefined) errors.push(`expected true or false for ${ENABLED_KEY}`);
	const classifier = source[CLASSIFIER_MODEL_KEY];
	if (isModelRef(classifier)) settings.classifierModel = classifier;
	else if (classifier !== undefined) errors.push(`expected "provider/id" for ${CLASSIFIER_MODEL_KEY}`);
	const threshold = source[THRESHOLD_KEY];
	if (isThreshold(threshold)) settings.threshold = threshold;
	else if (threshold !== undefined) errors.push(`expected a number from 0 up to 1 for ${THRESHOLD_KEY}`);
	const prompt = source[REMINDER_PROMPT_KEY];
	if (typeof prompt === "string" && prompt.trim() !== "") settings.reminderPrompt = prompt;
	else if (prompt !== undefined) errors.push(`expected a non-empty string for ${REMINDER_PROMPT_KEY}`);
	const targets = source[TARGET_MODELS_KEY];
	if (targets === ALL_MODELS) settings.targetModels = ALL_MODELS;
	else if (Array.isArray(targets) && targets.every(isModelRef)) settings.targetModels = targets;
	else if (targets !== undefined) errors.push(`expected "${ALL_MODELS}" or an array of "provider/id" strings for ${TARGET_MODELS_KEY}`);
	const unknown = Object.keys(source).filter((key) => !KNOWN_KEYS.includes(key));
	if (unknown.length) errors.push(`unknown keys ${unknown.join(", ")}`);
	return { settings, source, ...(errors.length ? { error: errors.join("; ") } : {}) };
}

/** Read the settings file. A missing file means every key takes its default. */
export function readSettings(): SettingsRead {
	let raw: string | undefined;
	try {
		raw = settingsDeps.readFile(settingsPath());
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
			const read = parseSettings(undefined);
			return { ...read, error: err instanceof Error ? err.message : String(err) };
		}
	}
	return parseSettings(raw);
}

/** Set one key in the settings file, or remove it when `value` is undefined. The
 *  file is read again first so keys saved by another Pi process are kept, and the
 *  new content replaces it through a temp file so a reader never sees a partial
 *  file. */
export function saveSetting<K extends SettingKey>(key: K, value: SettingsFile[K] | undefined): void {
	const latest = readSettings();
	if (latest.error) throw new Error(latest.error);
	const document = { ...latest.source };
	if (value === undefined) delete document[key];
	else document[key] = value;
	settingsDeps.writeFile(settingsPath(), `${JSON.stringify(document, null, 2)}\n`);
}

/** File access, replaced in tests. */
export const settingsDeps = {
	readFile: (file: string): string => fs.readFileSync(file, "utf8"),
	writeFile: (file: string, data: string): void => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const temp = `${file}.${crypto.randomUUID()}.tmp`;
		try {
			fs.writeFileSync(temp, data, { flag: "wx" });
			fs.renameSync(temp, file);
		} finally {
			fs.rmSync(temp, { force: true });
		}
	},
};
