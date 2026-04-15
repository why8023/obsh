import { existsSync, readdirSync, statSync, type Stats } from "fs";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { dirname, isAbsolute, relative, resolve } from "path";
import { env as processEnv } from "process";
import { FileSystemAdapter, Menu, Notice, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import type { ObshPluginContext } from "./types";
import {
	type PythonScriptExecutionMode,
	type PythonScriptConfig,
	type PythonScriptLastRunRecord,
	type PythonScriptRunnerSettings,
} from "./python-script-runner-types";

interface PythonScriptTemplateContext {
	target: string;
	file: string;
	folder: string;
	vault: string;
	name: string;
	path: string;
}

type FileSystemAdapterWithReconcile = FileSystemAdapter & {
	reconcileFolderCreation?: (realpath: string, normalizedPath: string) => Promise<void>;
	reconcileFileCreation?: (realpath: string, normalizedPath: string, stat: Stats) => Promise<void>;
};

const TEMPLATE_PLACEHOLDER_PATTERN = /\$\{(target|file|folder|vault|name|path)\}/g;
const RUNNING_NOTICE_UPDATE_INTERVAL_MS = 250;
const RUNNING_NOTICE_LOG_TAIL_LINES = 12;
const RUNNING_NOTICE_LOG_TAIL_CHARS = 3000;
const SUCCESS_NOTICE_DURATION_MS = 2000;

export class PythonScriptRunner {
	private plugin: ObshPluginContext | null = null;
	private runningChild: ChildProcessWithoutNullStreams | null = null;
	private taskProgressNotice: Notice | null = null;
	private readonly registeredCommandIds = new Set<string>();

	private get settings(): PythonScriptRunnerSettings | null {
		return this.plugin?.settings ?? null;
	}

	isReady(): boolean {
		return this.plugin !== null;
	}

	isRunning(): boolean {
		return this.runningChild !== null;
	}

	onload(plugin: ObshPluginContext): void {
		this.plugin = plugin;
		this.syncCommands();
		this.plugin.registerEvent(
			this.plugin.app.workspace.on("file-menu", (menu, file) => {
				this.addFileMenu(menu, file);
			})
		);
	}

	onunload(): void {
		if (this.runningChild) {
			const lastRun = this.settings?.lastRun;
			if (lastRun?.status === "running" && this.settings) {
				this.settings.lastRun = {
					...lastRun,
					status: "error",
					endedAt: Date.now(),
					errorMessage: "Script run stopped because the plugin unloaded.",
				};
				this.showCompletionNotice(this.settings.lastRun);
				void this.plugin?.saveSettings();
			}

			this.runningChild.kill();
			this.runningChild = null;
		}

		this.unregisterCommands();
		this.plugin = null;
	}

	onSettingsChanged(): void {
		this.syncCommands();
	}

	async runScriptForActiveFile(scriptId: string): Promise<PythonScriptLastRunRecord | null> {
		if (!this.plugin) {
			new Notice("The script runner is not ready.");
			return null;
		}

		const activeFile = this.plugin.app.workspace.getActiveFile();
		if (!(activeFile instanceof TFile)) {
			const scriptName = this.getConfiguredScriptName(scriptId) ?? "Unknown script";
			const record = await this.failBeforeSpawn(
				scriptId,
				scriptName,
				"Open a file in Obsidian before running the script."
			);
			new Notice(record.errorMessage ?? "Open a file in Obsidian before running the script.");
			return record;
		}

		return this.runScriptForTarget(scriptId, activeFile);
	}

	async runScriptForTarget(
		scriptId: string,
		target: TFile | TFolder
	): Promise<PythonScriptLastRunRecord | null> {
		if (!this.plugin || !this.settings) {
			new Notice("The script runner is not ready.");
			return null;
		}

		if (this.runningChild) {
			new Notice("Another script is already running.");
			return this.settings.lastRun ?? null;
		}

		const script = this.settings.scripts.find((item) => item.id === scriptId);
		if (!script) {
			const record = await this.failBeforeSpawn(scriptId, "Unknown script", "Script configuration was not found.");
			new Notice(record.errorMessage ?? "Script configuration was not found.");
			return record;
		}

		const scriptName = getScriptDisplayName(script);
		if (!script.enabled) {
			const record = await this.failBeforeSpawn(scriptId, scriptName, "Enable this script before running it.");
			new Notice(record.errorMessage ?? "Enable this script before running it.");
			return record;
		}

		const uvPath = this.settings.uvPath.trim();
		if (!uvPath) {
			const record = await this.failBeforeSpawn(scriptId, scriptName, "Set a UV executable path before running scripts.");
			new Notice(record.errorMessage ?? "Set a UV executable path before running scripts.");
			return record;
		}

		try {
			const templateContext = this.createTemplateContext(target);
			const scriptPath = script.scriptPath.trim();
			const resolvedScriptPath = resolveConfiguredScriptPath(scriptPath, templateContext.vault);
			const executionMode: PythonScriptExecutionMode = script.useIsolatedScript
				? "standalone-script"
				: "project";
			const projectPath = resolveConfiguredDirectoryPath(script.projectPath, templateContext.vault);
			const defaultWorkingDirectory =
				executionMode === "project" ? projectPath : dirname(resolvedScriptPath);
			const workingDirectory =
				resolveConfiguredDirectoryPath(script.workingDirectory?.trim() ?? "", templateContext.vault) ||
				defaultWorkingDirectory;

			const validationError = validateScriptConfig(
				executionMode,
				projectPath,
				workingDirectory,
				resolvedScriptPath,
				script.timeoutMs
			);
			if (validationError) {
				const record = await this.failBeforeSpawn(scriptId, scriptName, validationError);
				new Notice(record.errorMessage ?? validationError);
				return record;
			}

			if (!existsSync(resolvedScriptPath) || !statSync(resolvedScriptPath).isFile()) {
				const record = await this.failBeforeSpawn(
					scriptId,
					scriptName,
					`Script file was not found: ${resolvedScriptPath}`
				);
				new Notice(record.errorMessage ?? "Script file was not found.");
				return record;
			}

			const resolvedArgs = resolveTemplateArgs(script.argsTemplate, templateContext);
			const timeoutMs = resolveTimeout(script.timeoutMs, this.settings.defaultTimeoutMs);
			const args =
				executionMode === "standalone-script"
					? ["run", "--no-project", "--script", resolvedScriptPath, ...resolvedArgs]
					: ["run", "--project", projectPath, "python", resolvedScriptPath, ...resolvedArgs];
			const startedAt = Date.now();
			const runningRecord: PythonScriptLastRunRecord = {
				scriptId,
				scriptName,
				status: "running",
				startedAt,
				resolvedCommand: formatCommand(uvPath, args),
			};

			await this.persistLastRun(runningRecord);
			this.showRunningNotice(scriptName);

			return await new Promise<PythonScriptLastRunRecord>((resolveRun) => {
				let settled = false;
				let stdout = "";
				let stderr = "";
				let timedOut = false;
				let noticeUpdateTimer: number | null = null;

				const updateRunningNotice = () => {
					noticeUpdateTimer = null;
					if (!settled) {
						this.updateRunningNotice(scriptName, stdout, stderr);
					}
				};

				const scheduleNoticeUpdate = () => {
					if (noticeUpdateTimer !== null) {
						return;
					}

					noticeUpdateTimer = window.setTimeout(
						updateRunningNotice,
						RUNNING_NOTICE_UPDATE_INTERVAL_MS
					);
				};

				const finalize = async (
					record: Omit<PythonScriptLastRunRecord, "scriptId" | "scriptName"> &
						Pick<PythonScriptLastRunRecord, "resolvedCommand">
				) => {
					if (settled) {
						return;
					}

					settled = true;
					if (timer !== null) {
						window.clearTimeout(timer);
					}
					if (noticeUpdateTimer !== null) {
						window.clearTimeout(noticeUpdateTimer);
					}
					this.runningChild = null;

					const finalRecord: PythonScriptLastRunRecord = {
						scriptId,
						scriptName,
						stdout,
						stderr,
						...record,
					};

					await this.persistLastRun(finalRecord);
					await this.refreshVaultFolder(target);
					this.showCompletionNotice(finalRecord);
					resolveRun(finalRecord);
				};

				let timer: number | null = null;
				let child: ChildProcessWithoutNullStreams;

				try {
					child = spawn(uvPath, args, {
						cwd: workingDirectory,
						env: {
							...processEnv,
							PYTHONIOENCODING: "utf-8",
							PYTHONUTF8: "1",
							PYTHONUNBUFFERED: "1",
						},
						shell: false,
						windowsHide: true,
					});
				} catch (error) {
					void finalize({
						status: "spawn_error",
						startedAt,
						endedAt: Date.now(),
						errorMessage: toErrorMessage(error),
						resolvedCommand: runningRecord.resolvedCommand,
					});
					return;
				}

				this.runningChild = child;
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");

				child.stdout.on("data", (chunk: string) => {
					stdout += chunk;
					scheduleNoticeUpdate();
				});

				child.stderr.on("data", (chunk: string) => {
					stderr += chunk;
					scheduleNoticeUpdate();
				});

				child.once("error", (error) => {
					void finalize({
						status: "spawn_error",
						startedAt,
						endedAt: Date.now(),
						errorMessage: toErrorMessage(error),
						resolvedCommand: runningRecord.resolvedCommand,
					});
				});

				child.once("close", (exitCode, signal) => {
					const endedAt = Date.now();
					void finalize({
						status: timedOut ? "timeout" : exitCode === 0 ? "success" : "error",
						startedAt,
						endedAt,
						exitCode,
						signal,
						errorMessage: timedOut ? `Process exceeded ${timeoutMs} ms and was terminated.` : undefined,
						resolvedCommand: runningRecord.resolvedCommand,
					});
				});

				timer = window.setTimeout(() => {
					timedOut = true;
					child.kill();
				}, timeoutMs);
			});
		} catch (error) {
			const message = toErrorMessage(error);
			const record = await this.failBeforeSpawn(scriptId, scriptName, message);
			new Notice(message);
			return record;
		}
	}

	private async persistLastRun(record: PythonScriptLastRunRecord): Promise<void> {
		if (!this.settings || !this.plugin) {
			return;
		}

		this.settings.lastRun = record;
		await this.plugin.saveSettings();
	}

	private addFileMenu(menu: Menu, target: TAbstractFile): void {
		if (!this.plugin || !this.settings || !(target instanceof TFile || target instanceof TFolder)) {
			return;
		}

		const scripts = this.settings.scripts.filter((script) => script.enabled);
		if (scripts.length === 0) {
			return;
		}

		menu.addItem((item) => {
			item.setTitle("Python scripts").setIcon("play").setSection("action");

			const submenu = createAttachedSubmenu(item);
			if (submenu) {
				this.addScriptMenuItems(submenu, target, scripts);
				return;
			}

			item.onClick((event) => {
				const submenu = this.createScriptMenu(target, scripts);
				showMenuNearEvent(submenu, event);
			});
		});
	}

	private createScriptMenu(target: TFile | TFolder, scripts: PythonScriptConfig[]): Menu {
		const submenu = new Menu();
		this.addScriptMenuItems(submenu, target, scripts);
		return submenu;
	}

	private addScriptMenuItems(submenu: Menu, target: TFile | TFolder, scripts: PythonScriptConfig[]): void {
		for (const script of scripts) {
			submenu.addItem((item) =>
				item
					.setTitle(getScriptDisplayName(script))
					.setIcon("play")
					.setDisabled(!this.canRunScriptForTarget(script.id, target))
					.onClick(() => {
						void this.runScriptForTarget(script.id, target);
					})
			);
		}
	}

	private async failBeforeSpawn(
		scriptId: string,
		scriptName: string,
		errorMessage: string
	): Promise<PythonScriptLastRunRecord> {
		const record: PythonScriptLastRunRecord = {
			scriptId,
			scriptName,
			status: "spawn_error",
			startedAt: Date.now(),
			endedAt: Date.now(),
			errorMessage,
		};

		await this.persistLastRun(record);
		return record;
	}

	private createTemplateContext(target: TFile | TFolder): PythonScriptTemplateContext {
		if (!this.plugin) {
			throw new Error("Python script runner is not ready.");
		}

		const adapter = this.plugin.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			throw new Error("Python script runner only works with local desktop vaults.");
		}

		const vaultPath = adapter.getBasePath();
		const absoluteTargetPath = resolve(vaultPath, target.path);
		const folderPath = target instanceof TFile ? dirname(absoluteTargetPath) : absoluteTargetPath;

		return {
			target: absoluteTargetPath,
			file: absoluteTargetPath,
			folder: folderPath,
			vault: vaultPath,
			name: target instanceof TFile ? target.basename : target.name,
			path: target.path,
		};
	}

	private showCompletionNotice(record: PythonScriptLastRunRecord): void {
		if (record.status === "success") {
			this.taskProgressNotice?.hide();
			const successNotice = new Notice(
				createTaskNoticeFragment(`${record.scriptName} finished successfully.`, record.stdout, record.stderr),
				SUCCESS_NOTICE_DURATION_MS
			);
			this.taskProgressNotice = successNotice;
			scrollTaskNoticeLogToEnd(successNotice);
			window.setTimeout(() => {
				if (this.taskProgressNotice === successNotice) {
					this.taskProgressNotice = null;
				}
			}, SUCCESS_NOTICE_DURATION_MS);
			return;
		}

		const failureMessage = getCompletionNoticeMessage(record);
		if (!failureMessage) {
			return;
		}

		this.taskProgressNotice?.hide();
		this.taskProgressNotice = new Notice(createTaskNoticeFragment(failureMessage, record.stdout, record.stderr), 0);
		scrollTaskNoticeLogToEnd(this.taskProgressNotice);
	}

	private showRunningNotice(scriptName: string): void {
		this.taskProgressNotice?.hide();
		this.taskProgressNotice = new Notice(createTaskNoticeFragment(`Running ${scriptName}...`), 0);
		scrollTaskNoticeLogToEnd(this.taskProgressNotice);
	}

	private updateRunningNotice(scriptName: string, stdout: string, stderr: string): void {
		if (!this.taskProgressNotice) {
			this.taskProgressNotice = new Notice(
				createTaskNoticeFragment(`Running ${scriptName}...`, stdout, stderr),
				0
			);
			scrollTaskNoticeLogToEnd(this.taskProgressNotice);
			return;
		}

		this.taskProgressNotice.setMessage(createTaskNoticeFragment(`Running ${scriptName}...`, stdout, stderr));
		scrollTaskNoticeLogToEnd(this.taskProgressNotice);
	}

	private async refreshVaultFolder(target: TFile | TFolder): Promise<void> {
		if (!this.plugin) {
			return;
		}

		const adapter = this.plugin.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			return;
		}

		const adapterWithReconcile = adapter as FileSystemAdapterWithReconcile;
		if (
			typeof adapterWithReconcile.reconcileFolderCreation !== "function" &&
			typeof adapterWithReconcile.reconcileFileCreation !== "function"
		) {
			return;
		}

		const folderPath = target instanceof TFile ? target.parent?.path ?? "/" : target.path;
		const folderRealPath = getVaultFolderRealPath(adapter.getBasePath(), folderPath);
		try {
			await reconcileVaultFolderContents(
				adapterWithReconcile,
				adapter.getBasePath(),
				folderRealPath,
				normalizeVaultPath(folderPath)
			);
		} catch {
			// File watcher events can still update the tree if this internal refresh hook is unavailable.
		}
	}

	private syncCommands(): void {
		if (!this.plugin) {
			return;
		}

		const desiredScripts = this.settings?.scripts ?? [];
		const desiredCommandIds = new Set(desiredScripts.map((script) => getScriptCommandId(script.id)));

		for (const commandId of Array.from(this.registeredCommandIds)) {
			if (!desiredCommandIds.has(commandId)) {
				this.plugin.removeCommand(commandId);
				this.registeredCommandIds.delete(commandId);
			}
		}

		for (const script of desiredScripts) {
			const commandId = getScriptCommandId(script.id);

			if (this.registeredCommandIds.has(commandId)) {
				this.plugin.removeCommand(commandId);
				this.registeredCommandIds.delete(commandId);
			}

			this.plugin.addCommand({
				id: commandId,
				name: getScriptCommandName(script),
				checkCallback: (checking) => this.handleCommandExecution(script.id, checking),
			});
			this.registeredCommandIds.add(commandId);
		}
	}

	private unregisterCommands(): void {
		if (!this.plugin) {
			this.registeredCommandIds.clear();
			return;
		}

		for (const commandId of this.registeredCommandIds) {
			this.plugin.removeCommand(commandId);
		}

		this.registeredCommandIds.clear();
	}

	private handleCommandExecution(scriptId: string, checking: boolean): boolean {
		if (!this.plugin) {
			return false;
		}

		const activeFile = this.plugin.app.workspace.getActiveFile();
		if (!(activeFile instanceof TFile)) {
			return false;
		}

		if (!this.canRunScriptForTarget(scriptId, activeFile)) {
			return false;
		}

		if (!checking) {
			void this.runScriptForTarget(scriptId, activeFile);
		}

		return true;
	}

	private canRunScriptForTarget(scriptId: string, _target: TFile | TFolder): boolean {
		if (!this.plugin || !this.settings || this.runningChild) {
			return false;
		}

		const script = this.settings.scripts.find((item) => item.id === scriptId);
		if (!script?.enabled) {
			return false;
		}

		return true;
	}

	private getConfiguredScriptName(scriptId: string): string | null {
		const script = this.settings?.scripts.find((item) => item.id === scriptId);
		return script ? getScriptDisplayName(script) : null;
	}
}

function getCompletionNoticeMessage(record: PythonScriptLastRunRecord): string | null {
	switch (record.status) {
		case "timeout":
			return `${record.scriptName} timed out.`;
		case "spawn_error":
			return record.errorMessage ?? `${record.scriptName} could not be started.`;
		case "error":
			return record.exitCode === undefined || record.exitCode === null
				? `${record.scriptName} failed.`
				: `${record.scriptName} failed with exit code ${record.exitCode}.`;
		default:
			return null;
	}
}

function createTaskNoticeFragment(title: string, stdout = "", stderr = ""): DocumentFragment {
	const fragment = document.createDocumentFragment();
	const containerEl = document.createElement("div");
	containerEl.className = "obsh-task-notice";

	const titleEl = document.createElement("div");
	titleEl.className = "obsh-task-notice-title";
	titleEl.textContent = title;
	containerEl.append(titleEl);

	const logText = formatTaskNoticeLog(stdout, stderr);
	if (logText) {
		const logEl = document.createElement("pre");
		logEl.className = "obsh-task-notice-log";
		logEl.textContent = logText;
		containerEl.append(logEl);
	}

	fragment.append(containerEl);
	return fragment;
}

function scrollTaskNoticeLogToEnd(notice: Notice): void {
	window.requestAnimationFrame(() => {
		const logEl = notice.messageEl.querySelector<HTMLPreElement>(".obsh-task-notice-log");
		if (!logEl) {
			return;
		}

		logEl.scrollTop = logEl.scrollHeight;
	});
}

function formatTaskNoticeLog(stdout: string, stderr: string): string {
	const stdoutPreview = getTaskNoticeLogPreview(stdout);
	const stderrPreview = getTaskNoticeLogPreview(stderr);
	const sections: string[] = [];

	if (stdoutPreview) {
		sections.push(`stdout\n${stdoutPreview}`);
	}
	if (stderrPreview) {
		sections.push(`stderr\n${stderrPreview}`);
	}

	return sections.join("\n\n");
}

function getTaskNoticeLogPreview(value: string): string {
	const normalizedValue = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
	if (!normalizedValue) {
		return "";
	}

	const lines = normalizedValue.split("\n");
	const tailLines = lines.slice(-RUNNING_NOTICE_LOG_TAIL_LINES);
	let preview = tailLines.join("\n");

	if (preview.length > RUNNING_NOTICE_LOG_TAIL_CHARS) {
		preview = preview.slice(-RUNNING_NOTICE_LOG_TAIL_CHARS);
	}

	const isTruncated = lines.length > tailLines.length || normalizedValue.length > preview.length;
	return isTruncated ? `...\n${preview}` : preview;
}

function getVaultFolderRealPath(vaultPath: string, folderPath: string): string {
	if (!folderPath || folderPath === "/") {
		return vaultPath;
	}

	return resolve(vaultPath, folderPath);
}

async function reconcileVaultFolderContents(
	adapter: FileSystemAdapterWithReconcile,
	vaultPath: string,
	folderRealPath: string,
	folderPath: string
): Promise<void> {
	if (!existsSync(folderRealPath) || !statSync(folderRealPath).isDirectory()) {
		return;
	}

	if (folderPath && typeof adapter.reconcileFolderCreation === "function") {
		await adapter.reconcileFolderCreation(folderPath, folderPath);
	}

	for (const entry of readdirSync(folderRealPath, { withFileTypes: true })) {
		if (shouldSkipVaultRefreshEntry(entry.name)) {
			continue;
		}

		const entryRealPath = resolve(folderRealPath, entry.name);
		const entryPath = getVaultPathFromRealPath(vaultPath, entryRealPath);

		if (entry.isDirectory()) {
			await reconcileVaultFolderContents(adapter, vaultPath, entryRealPath, entryPath);
			continue;
		}

		if (!entry.isFile() || typeof adapter.reconcileFileCreation !== "function") {
			continue;
		}

		await adapter.reconcileFileCreation(entryPath, entryPath, statSync(entryRealPath));
	}
}

function getVaultPathFromRealPath(vaultPath: string, realPath: string): string {
	return normalizeVaultPath(relative(vaultPath, realPath));
}

function normalizeVaultPath(path: string): string {
	const normalizedPath = normalizePath(path);
	return normalizedPath === "/" ? "" : normalizedPath.replace(/^\/+/, "");
}

function shouldSkipVaultRefreshEntry(name: string): boolean {
	return name.startsWith(".");
}

function getScriptDisplayName(script: PythonScriptConfig): string {
	return script.name.trim() || "Unnamed Python script";
}

function getScriptCommandId(scriptId: string): string {
	return `run-script-${scriptId}`;
}

function getScriptCommandName(script: PythonScriptConfig): string {
	return `Run Python script: ${getScriptDisplayName(script)}`;
}

function resolveConfiguredDirectoryPath(value: string, vaultPath: string): string {
	const trimmedValue = value.trim();
	if (!trimmedValue) {
		return "";
	}

	return isAbsolute(trimmedValue) ? trimmedValue : resolve(vaultPath, trimmedValue);
}

function resolveConfiguredScriptPath(value: string, vaultPath: string): string {
	if (!value) {
		return "";
	}

	return isAbsolute(value) ? value : resolve(vaultPath, value);
}

function validateScriptConfig(
	executionMode: PythonScriptExecutionMode,
	projectPath: string,
	workingDirectory: string,
	resolvedScriptPath: string,
	timeoutMs: number | undefined
): string | null {
	if (executionMode === "project") {
		if (!projectPath) {
			return "Project path is required when standalone script mode is disabled.";
		}

		if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
			return `Project path does not exist: ${projectPath}`;
		}
	}

	if (!workingDirectory) {
		return "Working directory is required.";
	}

	if (!existsSync(workingDirectory) || !statSync(workingDirectory).isDirectory()) {
		return `Working directory does not exist: ${workingDirectory}`;
	}

	if (!resolvedScriptPath) {
		return "Script path is required.";
	}

	if (resolveTimeout(timeoutMs, 1) <= 0) {
		return "Timeout must be greater than 0 milliseconds.";
	}

	return null;
}

function resolveTimeout(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveTemplateArgs(template: string, context: PythonScriptTemplateContext): string[] {
	const trimmedTemplate = template.trim();
	if (!trimmedTemplate) {
		return [];
	}

	return tokenizeTemplate(trimmedTemplate).map((part) =>
		part.replace(TEMPLATE_PLACEHOLDER_PATTERN, (_, key: keyof PythonScriptTemplateContext) => context[key])
	);
}

function tokenizeTemplate(template: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let escaped = false;

	const pushCurrentToken = () => {
		if (current.length > 0) {
			tokens.push(current);
			current = "";
		}
	};

	for (const character of template) {
		if (escaped) {
			current += character;
			escaped = false;
			continue;
		}

		if (character === "\\") {
			escaped = true;
			continue;
		}

		if (quote) {
			if (character === quote) {
				quote = null;
			} else {
				current += character;
			}
			continue;
		}

		if (character === "'" || character === "\"") {
			quote = character;
			continue;
		}

		if (/\s/.test(character)) {
			pushCurrentToken();
			continue;
		}

		current += character;
	}

	if (escaped) {
		current += "\\";
	}

	if (quote) {
		throw new Error("Arguments template contains an unterminated quote.");
	}

	pushCurrentToken();
	return tokens;
}

function formatCommand(command: string, args: string[]): string {
	return [command, ...args].map(quoteCommandPart).join(" ");
}

function quoteCommandPart(value: string): string {
	if (!value) {
		return "\"\"";
	}

	if (!/[\s"]/u.test(value)) {
		return value;
	}

	return `"${value.replace(/(["\\])/g, "\\$1")}"`;
}

function toErrorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}

	return String(error);
}

function showMenuNearEvent(menu: Menu, event: MouseEvent | KeyboardEvent): void {
	if (event instanceof MouseEvent) {
		menu.showAtPosition({
			x: event.clientX + 8,
			y: event.clientY - 4,
		});
		return;
	}

	const target = event.target;
	if (target instanceof HTMLElement) {
		const rect = target.getBoundingClientRect();
		menu.showAtPosition({
			x: rect.right,
			y: rect.top,
		});
		return;
	}

	menu.showAtPosition({ x: 0, y: 0 });
}

type MenuItemWithSubmenu = {
	setSubmenu?: () => unknown;
};

function createAttachedSubmenu(item: object): Menu | null {
	const itemWithSubmenu = item as MenuItemWithSubmenu;
	if (typeof itemWithSubmenu.setSubmenu !== "function") {
		return null;
	}

	const submenu = itemWithSubmenu.setSubmenu();
	return submenu instanceof Menu ? submenu : null;
}
