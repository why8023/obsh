import { App, PluginSettingTab, Setting } from "obsidian";
import type ObshPlugin from "./main";
import { PythonScriptRunner } from "./python-script-runner";
import { renderPythonScriptRunnerSettings } from "./python-script-runner-settings";
import {
	PYTHON_SCRIPT_RUNNER_DEFAULT_ARGS_TEMPLATE,
	PYTHON_SCRIPT_RUNNER_DEFAULTS,
	createPythonScriptRunnerSettings,
	type PythonScriptExecutionMode,
	type PythonScriptConfig,
	type PythonScriptLastRunRecord,
	type PythonScriptRunStatus,
	type PythonScriptRunnerSettings,
} from "./python-script-runner-types";
import { getSettingsLocalization } from "./settings-localization";

export type ObshPluginSettings = PythonScriptRunnerSettings;

export const DEFAULT_SETTINGS: ObshPluginSettings = createPythonScriptRunnerSettings();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function normalizePositiveNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function normalizeOptionalPositiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function normalizePythonScriptRunStatus(value: unknown): PythonScriptRunStatus {
	switch (value) {
		case "idle":
		case "running":
		case "success":
		case "error":
		case "timeout":
		case "spawn_error":
			return value;
		default:
			return "idle";
	}
}

function normalizePythonScriptExecutionMode(value: unknown): PythonScriptExecutionMode | undefined {
	switch (value) {
		case "standalone-script":
		case "project":
			return value;
		default:
			return undefined;
	}
}

function normalizePythonScriptConfig(value: unknown): PythonScriptConfig | null {
	if (!isRecord(value)) {
		return null;
	}

	const id = normalizeString(value.id).trim();
	if (!id) {
		return null;
	}

	const normalizedProjectPath = normalizeString(value.projectPath);
	const normalizedExecutionMode = normalizePythonScriptExecutionMode(value.executionMode);
	const useIsolatedScript =
		typeof value.useIsolatedScript === "boolean"
			? value.useIsolatedScript
			: normalizedExecutionMode !== undefined
				? normalizedExecutionMode === "standalone-script"
				: normalizedProjectPath.trim().length === 0;

	return {
		id,
		name: normalizeString(value.name),
		enabled: typeof value.enabled === "boolean" ? value.enabled : true,
		useIsolatedScript,
		projectPath: normalizedProjectPath,
		scriptPath: normalizeString(value.scriptPath),
		workingDirectory: normalizeString(value.workingDirectory),
		argsTemplate: normalizeString(value.argsTemplate, PYTHON_SCRIPT_RUNNER_DEFAULT_ARGS_TEMPLATE),
		timeoutMs: normalizeOptionalPositiveNumber(value.timeoutMs),
	};
}

function normalizePythonScriptConfigs(value: unknown): PythonScriptConfig[] {
	if (!Array.isArray(value)) {
		return [];
	}

	return value
		.map((item) => normalizePythonScriptConfig(item))
		.filter((item): item is PythonScriptConfig => item !== null);
}

function normalizePythonScriptLastRunRecord(value: unknown): PythonScriptLastRunRecord | undefined {
	if (!isRecord(value)) {
		return undefined;
	}

	const scriptId = normalizeString(value.scriptId).trim();
	const scriptName = normalizeString(value.scriptName).trim();
	if (!scriptId || !scriptName) {
		return undefined;
	}

	return {
		scriptId,
		scriptName,
		status: normalizePythonScriptRunStatus(value.status),
		startedAt:
			typeof value.startedAt === "number" && Number.isFinite(value.startedAt) ? value.startedAt : undefined,
		endedAt: typeof value.endedAt === "number" && Number.isFinite(value.endedAt) ? value.endedAt : undefined,
		exitCode:
			typeof value.exitCode === "number" && Number.isFinite(value.exitCode)
				? value.exitCode
				: value.exitCode === null
					? null
					: undefined,
		signal: typeof value.signal === "string" ? value.signal : value.signal === null ? null : undefined,
		stdout: typeof value.stdout === "string" ? value.stdout : undefined,
		stderr: typeof value.stderr === "string" ? value.stderr : undefined,
		errorMessage: typeof value.errorMessage === "string" ? value.errorMessage : undefined,
		resolvedCommand: typeof value.resolvedCommand === "string" ? value.resolvedCommand : undefined,
	};
}

export function normalizeSettings(data: unknown): ObshPluginSettings {
	const rawSettings = isRecord(data) ? data : {};

	return {
		uvPath: normalizeString(rawSettings.uvPath, PYTHON_SCRIPT_RUNNER_DEFAULTS.uvPath),
		defaultTimeoutMs: normalizePositiveNumber(
			rawSettings.defaultTimeoutMs,
			PYTHON_SCRIPT_RUNNER_DEFAULTS.defaultTimeoutMs
		),
		scripts: normalizePythonScriptConfigs(rawSettings.scripts),
		lastRun: normalizePythonScriptLastRunRecord(rawSettings.lastRun),
	};
}

export class ObshSettingTab extends PluginSettingTab {
	private readonly pluginRef: ObshPlugin;
	private readonly runner: PythonScriptRunner;

	constructor(app: App, plugin: ObshPlugin, runner: PythonScriptRunner) {
		super(app, plugin);
		this.pluginRef = plugin;
		this.runner = runner;
	}

	display(): void {
		const { containerEl } = this;
		const strings = getSettingsLocalization();

		containerEl.empty();
		containerEl.addClass("obsh-settings-root");

		const headingEl = containerEl.createDiv({ cls: "obsh-settings-header" });
		new Setting(headingEl).setName(strings.pageTitle(this.pluginRef.manifest.name)).setHeading();
		headingEl.createEl("p", {
			cls: "obsh-settings-page-description",
			text: strings.pageDescription,
		});

		const panelEl = containerEl.createDiv({ cls: "obsh-settings-panel" });
		const panelBodyEl = panelEl.createDiv({ cls: "obsh-settings-panel-body" });

		renderPythonScriptRunnerSettings(panelBodyEl, {
			plugin: this.pluginRef,
			runner: this.runner,
			strings: strings.pythonScriptRunner,
			refresh: () => this.display(),
		});
	}
}
