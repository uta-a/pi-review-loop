import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { parseLoopArguments, resolveLoopReviewer } from "../src/review-loop.ts";
import { createHarness, makeModel, textReply, toolCallReply } from "./helpers.ts";

const main = makeModel("gpt-6.3-astra", "main");
const ds = makeModel("deepseek-v4.1-flash", "ds");
const pass = JSON.stringify({ verdict: "PASS", summary: "No blocking findings", findings: [], requiredChanges: [] });
const fail = JSON.stringify({ verdict: "REJECT", summary: "Regression", findings: [{ severity: "high", issue: "Bad value", recommendation: "Use 2" }], requiredChanges: ["Use 2"] });
const tool = "review_loop_check";
const verification = { verification: "npm test succeeded", checks: "passed" };

function setup(t: { after: (fn: () => void) => void }) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-loop-test-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
	git("init", "-q");
	writeFileSync(join(cwd, "example"), "base\n");
	git("add", "example");
	git("-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-qm", "base");
	return { cwd, write: (name: string, value: string) => writeFileSync(join(cwd, name), value) };
}

it("parses bounds; resolves DS without silently using the main model", () => {
	assert.deepEqual(parseLoopArguments("--rounds 2 fix it", 0), { rounds: 2, goal: "fix it", includeExisting: false, ask: false });
	assert.throws(() => parseLoopArguments("--rounds 9 fix", 2));
	assert.equal(resolveLoopReviewer(undefined, main, [main, ds]), ds);
	assert.throws(() => resolveLoopReviewer("inherit", main, [main, ds]));
	assert.throws(() => resolveLoopReviewer(undefined, main, [main]));
});

it("keeps Main, calls DS on a tool-free diff, then passes only the final checked snapshot", async t => {
	const { cwd, write } = setup(t);
	const h = createHarness({ cwd, available: [main, ds], onStream: (_c, n) => textReply(n ? pass : fail) });
	const check = () => h.callTool(tool, verification);
	assert.equal((await check()).isError, true);
	await h.command("review-loop", "--rounds 2 improve example");
	assert.deepEqual(h.userPrompts, ["improve example"]);
	assert.equal(h.ctx.model?.id, main.id);
	write("example", "1\n");
	write("new.ts", "export const addition = 1;\n");
	assert.equal((await check()).details.state, "needs_fix");
	assert.equal((await check()).details.reviews, 1);
	write("example", "2\n");
	assert.equal((await check()).details.state, "passed");
	assert.equal(h.streamCalls.length, 2);
	assert.ok(h.streamCalls.every(c => c.model.id === ds.id && !JSON.stringify(c.messages).includes("PARENT SYSTEM PROMPT")));
	assert.ok(h.streamCalls.every(c => (c.messages[0] as any).toolsAdded.length === 0));
	assert.match(JSON.stringify(h.streamCalls[0].messages), /addition = 1/);
	const report = await h.settle();
	assert.match(report.content, /^PASS/);
	assert.equal(report.customType, "pi-review-loop");
	assert.deepEqual(h.usageRecords.map(r => r.kind), ["pi-review-loop:review", "pi-review-loop:review"]);
	assert.equal((await check()).isError, true);
});

it("fails closed on budget exhaustion, a malformed verdict, provider error, and failing tests", async t => {
	for (const [response, checks] of [
		[textReply(fail), "passed"],
		[textReply('{"verdict":"PASS"}'), "passed"],
		[{ ...textReply(pass), stopReason: "error" }, "passed"],
		[{ ...textReply(pass), stopReason: "length" }, "passed"],
		[toolCallReply("read", { path: "example" }), "passed"],
		[textReply(pass), "failed"],
	] as const) {
		const { cwd, write } = setup(t);
		const h = createHarness({ cwd, available: [main, ds], onStream: () => response });
		await h.command("review-loop", "--rounds 0 fix example");
		write("example", "new\n");
		assert.equal((await h.callTool(tool, { ...verification, checks })).details.state, "blocked");
		assert.equal(h.executedTools.length, 0);
		write("example", "changed again\n");
		assert.equal((await h.callTool(tool, verification)).isError, true);
		assert.equal(h.streamCalls.length, 1);
	}
});

it("re-reviews successful verification on unchanged code without bypassing limits or accepting skipped checks", async t => {
	const { cwd, write } = setup(t);
	const h = createHarness({ cwd, available: [main, ds], onStream: () => textReply(pass) });
	await h.command("review-loop", "--rounds 1 improve example");
	write("example", "new\n");
	assert.equal((await h.callTool(tool, { verification: "timeout", checks: "failed" })).details.state, "needs_fix");
	assert.equal((await h.callTool(tool, { verification: "skipped", checks: "not_run" })).details.state, "needs_fix");
	assert.equal(h.streamCalls.length, 1);
	assert.equal((await h.callTool(tool, verification)).details.state, "passed");
	assert.equal((await h.callTool(tool, verification)).details.reviews, 2);
	assert.equal(h.streamCalls.length, 2);
	assert.match(JSON.stringify(h.streamCalls[1].messages), /npm test succeeded/);
	assert.match((await h.settle()).content, /^PASS:.*reported passed by Main.*2\/2/);
});

it("detects an executable bit change to an untracked file after review", { skip: process.platform === "win32" }, async t => {
	const { cwd, write } = setup(t);
	const h = createHarness({ cwd, available: [main, ds], onStream: () => textReply(pass) });
	await h.command("review-loop", "add a script");
	write("run.sh", "#!/bin/sh\necho done\n");
	chmodSync(join(cwd, "run.sh"), 0o755);
	assert.equal((await h.callTool(tool, verification)).details.state, "passed");
	chmodSync(join(cwd, "run.sh"), 0o644);
	assert.match((await h.settle()).content, /^UNRESOLVED/);
});

it("does not pass a changed final diff or send a sensitive filename", async t => {
	const { cwd, write } = setup(t);
	const h = createHarness({ cwd, available: [main, ds], onStream: () => textReply(pass) });
	await h.command("review-loop", "fix example");
	write("example", "changed\n");
	assert.equal((await h.callTool(tool, verification)).details.state, "passed");
	await h.events.get("agent_before_settle")!({ outcome: "completed", entries: [], continue: true }, h.ctx);
	assert.equal(h.reports.length, 0);
	await h.events.get("agent_start")!({}, h.ctx);
	write("example", "changed after review\n");
	assert.match((await h.settle()).content, /^UNRESOLVED/);
	await h.command("review-loop", "fix again");
	assert.equal(h.userPrompts.length, 1);
	await h.command("review-loop", "--include-existing fix again");
	write(".env", "secret\n");
	assert.equal((await h.callTool(tool, verification)).isError, true);
	assert.equal(h.streamCalls.length, 1);
});

it("lets each worker use only its own assigned write target and records separate usage", async t => {
	const { cwd } = setup(t);
	const h = createHarness({ cwd, available: [main, ds], onStream: (call) => {
		if (call.messages.length > 2) return textReply("done");
		const file = call.model === main ? "a" : "b";
		return toolCallReply("write", { path: file, content: "hello" });
	} });
	await h.command("review-loop", "write a and b");
	const result = await h.callTool("review_loop_parallel_workers", { tasks: [
		{ instruction: "a", target_files: ["a"], model: "main/gpt-6.3-astra" },
		{ instruction: "b", target_files: ["b"], model: "ds/deepseek-v4.1-flash" },
	] });
	assert.equal(result.isError, false);
	assert.deepEqual(h.executedTools.map(t => String(t.args.path).split(/[\\/]/).at(-1)).sort(), ["a", "b"]);
	assert.deepEqual(h.usageRecords.map(r => r.kind), ["pi-review-loop:worker", "pi-review-loop:worker"]);
});

it("rejects overlapping worker scope and does not give workers shell access or unassigned writes", async t => {
	const { cwd } = setup(t);
	const worker = makeModel("gemini-4-neon", "custom");
	const h = createHarness({ cwd, available: [main, ds, worker], onStream: (_c, i) => i < 2 ? toolCallReply("write", { path: "unassigned" }) : textReply("done") });
	await h.command("review-loop", "optional workers");
	const pick = (file: string) => ({ instruction: "implement", model: "custom/gemini-4-neon", target_files: [file] });
	const call = (tasks: ReturnType<typeof pick>[]) => h.callTool("review_loop_parallel_workers", { tasks });
	assert.equal((await call([pick("a"), pick("a")])).isError, true);
	assert.equal(h.streamCalls.length, 0);
	const blocked = await call([pick("a"), pick("b")]);
	assert.equal(blocked.isError, true);
	assert.match(blocked.content[0].text, /"status":"failed"/);
	assert.match(blocked.content[0].text, /"blockedCalls":1/);
	assert.equal(h.executedTools.length, 0);
	assert.ok(h.streamCalls.every(c => !(c.messages[0] as any).toolsAdded.some((t: any) => t.name === "bash")));
	assert.equal((await call([pick("c"), pick("d")])).isError, true);
});
