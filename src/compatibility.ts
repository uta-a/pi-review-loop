import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Optional compatibility probe only: never import, configure or disable another extension.
export function hasDuplicateCommand(pi: ExtensionAPI) {
	const names = pi.getCommands().map(command => command.name);
	return ["review-loop", "review-loop-config"].some(name => names.filter(n => n === name || n.startsWith(name + ":")).length > 1);
}

export const duplicateWarning = "Duplicate /review-loop commands detected. Disable the older bundled copy and reload Pi.";

interface LegacyConfig { alwaysActive?: boolean; enabled?: boolean }

export function checkCompatibility(pi: ExtensionAPI, ctx: ExtensionContext) {
	if (hasDuplicateCommand(pi)) throw new Error(duplicateWarning);
	if (!pi.getCommands().some(c => c.source === "extension" && /^orchestrator(?::\d+)?$/.test(c.name))) return;
	const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === "pi-orchestrator-state");
	const session = entry?.type === "custom" ? entry.data as { modeOverride?: string; override?: LegacyConfig } | undefined : undefined;
	if (session?.modeOverride === "off") return;
	let file: LegacyConfig = {};
	const path = process.env.PI_ORCHESTRATOR_CONFIG_PATH || join(homedir(), ".pi", "agent", "pi-orchestrator.json");
	try { file = JSON.parse(readFileSync(path, "utf8")) ?? {}; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot verify the other extension's configuration. Check /orchestrator status or use /orchestrator off.");
	}
	const settings = (pi.getSettings() as { orchestrator?: LegacyConfig }).orchestrator;
	const active = (config?: LegacyConfig) => config?.alwaysActive ?? config?.enabled;
	if (session?.modeOverride === "on" || (active(session?.override) ?? active(file) ?? active(settings))) {
		throw new Error("Orchestrator mode may block direct edits. Run /orchestrator off before /review-loop.");
	}
}
