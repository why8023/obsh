import type { Plugin } from "obsidian";
import type { ObshPluginSettings } from "./settings";

export interface ObshPluginContext extends Plugin {
	settings: ObshPluginSettings;
	saveSettings(): Promise<void>;
}
