import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = typeof efforts[number];
export interface ReviewLoopConfig {
	reviewerModel?: string;
	reviewerEffort: Effort;
	maxFixes: number;
	workerEffort: Effort;
	maxWorkers: number;
	maxWorkerTurns: number;
	maxWorkerToolCalls: number;
}

export function physicalModelsOnly(models: readonly Model<Api>[]) {
	return models.filter(model => (model.api as string) !== "pi-virtual" && !/embed/i.test(model.id));
}

function configPath() {
	return process.env.PI_REVIEW_LOOP_CONFIG_PATH || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "pi-review-loop.json");
}

function readConfigFile(): Record<string, unknown> {
	const path = configPath();
	if (!existsSync(path)) return {};
	const data = JSON.parse(readFileSync(path, "utf8"));
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`Invalid review loop config: ${path}`);
	return data;
}

export function loadConfig(pi: ExtensionAPI): ReviewLoopConfig {
	const settings = pi.getSettings() as { reviewLoop?: Record<string, unknown> };
	const raw = { ...settings.reviewLoop, ...readConfigFile() };
	const number = (value: unknown, fallback: number, max: number, min = 1) =>
		typeof value === "number" && Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
	const effort = (value: unknown, fallback: Effort) => efforts.find(e => e === value) ?? fallback;
	if (raw.reviewerModel != null && typeof raw.reviewerModel !== "string") throw new Error("Invalid reviewerModel in review loop config.");
	return {
		reviewerModel: typeof raw.reviewerModel === "string" ? raw.reviewerModel.trim() || undefined : undefined,
		reviewerEffort: effort(raw.reviewerEffort, "high"),
		maxFixes: number(raw.maxFixes, 2, 5, 0),
		workerEffort: effort(raw.workerEffort, "medium"),
		maxWorkers: number(raw.maxWorkers, 4, 4, 0),
		maxWorkerTurns: number(raw.maxWorkerTurns, 12, 12),
		maxWorkerToolCalls: number(raw.maxWorkerToolCalls, 30, 30),
	};
}

export function registerConfigCommand(pi: ExtensionAPI) {
	pi.registerCommand("review-loop-config", {
		description: "Select a reviewer and effort for pi-review-loop, or show status. Does not start a review.",
		async handler(args, ctx) {
			try {
				const cfg = loadConfig(pi);
				const current = cfg.reviewerModel ?? "auto";
				if (args.trim() === "status" || (!args.trim() && !ctx.hasUI)) {
					return ctx.ui.notify(`pi-review-loop: reviewer=${current}, effort=${cfg.reviewerEffort}, maxFixes=${cfg.maxFixes}, maxWorkers=${cfg.maxWorkers}`, "info");
				}
				const choices = ["auto", ...physicalModelsOnly(ctx.modelRegistry.getAvailable()).map(m => `${m.provider}/${m.id}`)];
				const parts = args.trim().split(/\s+/);
				const model = parts[0] || await ctx.ui.select(`Review model: ${current}`, choices);
				if (!model) return;
				const effort = parts[0] ? parts[1] ?? cfg.reviewerEffort : await ctx.ui.select(`Reviewer effort: ${cfg.reviewerEffort}`, [...efforts]);
				if (!effort) return;
				if (!choices.includes(model) || !efforts.some(e => e === effort) || parts.length > 2) {
					throw new Error("Usage: /review-loop-config <provider/model-id|auto> [effort]");
				}
				const path = configPath();
				const saved = { ...readConfigFile(), reviewerModel: model === "auto" ? null : model, reviewerEffort: effort };
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
				ctx.ui.notify(`pi-review-loop: reviewer=${model}, effort=${effort}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
