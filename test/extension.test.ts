import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { it } from "node:test";
import { loadConfig } from "../src/settings.ts";
import { createHarness, makeModel } from "./helpers.ts";

it("registers only review-loop commands and tools, and leaves ordinary sessions alone", async () => {
	const h = createHarness();
	assert.deepEqual([...h.commands.keys()].sort(), ["review-loop", "review-loop-config"]);
	assert.deepEqual([...h.tools.keys()].sort(), ["review_loop_check", "review_loop_parallel_workers"]);
	assert.equal(h.events.get("tool_call")!({ toolName: "write" }, h.ctx), undefined);
	assert.ok(!h.events.has("model_select"));
	assert.equal(h.events.get("before_agent_start")!({ systemPrompt: "normal" }, h.ctx), undefined);
	assert.equal(await h.events.get("agent_before_settle")!({ entries: [], outcome: "completed" }, h.ctx), undefined);
	await h.command("review-loop-config", "status");
	assert.equal(h.streamCalls.length, 0);
	assert.equal(h.userPrompts.length, 0);
	assert.equal(existsSync(h.configFile), false);
});

it("persists only the independent reviewer settings and preserves worker limits", async t => {
	const h = createHarness({ settings: { reviewLoop: { reviewerModel: "test/main" }, unrelated: { maxFixes: 5 } }, selectAnswers: ["test/deepseek-v4.1-flash", "low"] });
	t.after(() => rmSync(h.configFile, { force: true }));
	writeFileSync(h.configFile, JSON.stringify({ maxWorkers: 0 }));
	await h.command("review-loop-config", "");
	const cfg = loadConfig(h.pi);
	assert.equal(cfg.reviewerModel, "test/deepseek-v4.1-flash");
	assert.equal(cfg.reviewerEffort, "low");
	assert.equal(cfg.maxWorkers, 0);
	assert.equal(cfg.maxFixes, 2);
	await h.command("review-loop-config", "unknown/model high");
	assert.deepEqual(loadConfig(h.pi), cfg);
	await h.command("review-loop-config", "auto high");
	assert.equal(loadConfig(h.pi).reviewerModel, undefined);
	assert.equal(h.userPrompts.length, 0);
});

it("does not use a virtual model for direct implementation", async () => {
	const virtual = { ...makeModel("virtual"), api: "pi-virtual" } as unknown as ReturnType<typeof makeModel>;
	const h = createHarness({ available: [virtual, makeModel("deepseek-v4.1-flash")] });
	await h.command("review-loop", "task");
	assert.match(h.notices[0], /physical coding model/);
	assert.equal(h.userPrompts.length, 0);
});
