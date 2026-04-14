import { Plugin } from "obsidian";
import { PythonScriptRunner } from "./python-script-runner";
import { DEFAULT_SETTINGS, ObshSettingTab, normalizeSettings, type ObshPluginSettings } from "./settings";
import type { ObshPluginContext } from "./types";

export default class ObshPlugin extends Plugin implements ObshPluginContext {
	settings: ObshPluginSettings = DEFAULT_SETTINGS;
	readonly runner = new PythonScriptRunner();

	async onload(): Promise<void> {
		await this.loadSettings();
		this.runner.onload(this);
		this.addSettingTab(new ObshSettingTab(this.app, this, this.runner));
	}

	onunload(): void {
		this.runner.onunload();
	}

	async loadSettings(): Promise<void> {
		const loadedData: unknown = await this.loadData();
		this.settings = normalizeSettings(loadedData);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}
