import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { parseLoopArguments } from "../src/review-loop.ts";
import { createHarness, makeModel, textReply } from "./helpers.ts";

const pass = () => textReply(JSON.stringify({ verdict: "PASS", summary: "OK", findings: [], requiredChanges: [] }));
const check = (h: ReturnType<typeof createHarness>) => h.callTool("review_loop_check", { verification: "tests passed", checks: "passed" });
function project(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "loop-workspace-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args], { cwd, stdio: "pipe" });
	const write = (path: string, data: string | Buffer) => writeFileSync(join(cwd, path), data);
	return { cwd, git, write };
}

it("answers the screenshot question without requiring a model pair, Git, or even an accessible folder", async () => {
	const h = createHarness({ cwd: "/not/a/project", available: [makeModel("main")] });
	const goal = "実装の流れはどうなってるか教えて";
	await h.command("review-loop", goal);
	assert.deepEqual(h.userPrompts, [goal]);
	assert.equal(h.gitCalls.length, 0);
	assert.match(h.notices[0], /Read-only/);
	assert.deepEqual(h.streamCalls, []);
	const gate = (toolName: string) => h.events.get("tool_call")!({ toolName }, h.ctx) as { block: boolean } | undefined;
	assert.equal(gate("read"), undefined);
	for (const name of ["edit", "write", "bash", "review_loop_parallel_workers"]) assert.equal(gate(name)?.block, true);
	await h.settle();
	assert.equal(gate("write"), undefined);
	assert.equal(h.reports.length, 0);
	assert.equal(parseLoopArguments("--ask inspect this").ask, true);
	assert.equal(parseLoopArguments("--implement この処理を説明して").ask, false);
	assert.equal(parseLoopArguments("バグを修正して、結果を教えて").ask, false);
	assert.throws(() => parseLoopArguments("--ask --rounds 1 explain"));
});

for (const mode of ["local", "unborn"]) {
	it(`${mode}: sends only changes since start, including deletions and additions`, async t => {
		const { cwd, git, write } = project(t);
		mkdirSync(join(cwd, "src"));
		write("src/edit", "old line\n");
		write("delete", "removed line\n");
		write("untouched", "unrelated private text");
		write(".gitignore", "ignored\n");
		write(".env", "do not disclose");
		if (mode === "unborn") { git("init", "-q"); git("add", "src/edit"); }
		const h = createHarness({ cwd, onStream: pass });
		await h.command("review-loop", "work");
		assert.deepEqual(h.userPrompts, ["work"], h.notices.join(" "));
		write("src/edit", "new line\n");
		write("added", "added line\n");
		write("ignored", "ignored content");
		rmSync(join(cwd, "delete"));
		const result = await check(h);
		assert.equal(result.details.state, "passed", result.content[0].text);
		const message = JSON.stringify(h.streamCalls[0].messages);
		for (const line of ["-old line", "+new line", "-removed line", "+added line", "not applicable"]) assert.ok(message.includes(line), line);
		assert.doesNotMatch(message, /unrelated private text|do not disclose|ignored content/);
		const report = await h.settle();
		assert.match(report.content, /^PASS:.*local changes/);
		assert.doesNotMatch(report.content, /git diff --check/);
		if (mode === "local") assert.equal(h.gitCalls.length, 0);
	});
}

it("detects an unreviewed local edit after a continuation, even with the same file size", async t => {
	const { cwd, write } = project(t);
	const h = createHarness({ cwd, onStream: pass });
	await h.command("review-loop", "work");
	write("a", "first");
	assert.equal((await check(h)).details.state, "passed");
	await h.events.get("agent_before_settle")!({ outcome: "completed", continue: false }, h.ctx);
	assert.equal(h.reports.length, 0);
	write("a", "other");
	assert.match((await h.settle()).content, /^UNRESOLVED/);
});

it("never reports PASS on error or cancellation", async t => {
	for (const outcome of ["error", "aborted"]) {
		const { cwd, write } = project(t);
		const h = createHarness({ cwd, onStream: pass });
		await h.command("review-loop", "task");
		write("file", "ok");
		assert.equal((await check(h)).details.state, "passed");
		assert.match((await h.settle(outcome)).content, /^UNRESOLVED/);
	}
});

it("rejects invalid UTF-8 without contacting the reviewer in local and Git projects", async t => {
	for (const gitMode of [true, false]) {
		const { cwd, git, write } = project(t);
		if (gitMode) { git("init", "-q"); git("commit", "--allow-empty", "-qm", "base"); }
		const h = createHarness({ cwd, onStream: pass });
		await h.command("review-loop", "task");
		write("file.txt", Buffer.from([0x80]));
		const result = await check(h);
		assert.match(result.content[0].text, /UTF-8/);
		assert.equal(result.details.state, "blocked");
		assert.equal(h.streamCalls.length, 0);
	}
});

it("refuses both dirty and moved submodules despite ignoreSubmodules=all", async t => {
	const child = project(t);
	child.git("init", "-q"); child.write("file", "base"); child.git("add", "file"); child.git("commit", "-qm", "base");
	const { cwd, git, write } = project(t);
	git("init", "-q");
	git("-c", "protocol.file.allow=always", "submodule", "add", "-q", child.cwd, "sub");
	git("commit", "-qam", "base");
	git("config", "diff.ignoreSubmodules", "all");
	git("config", "submodule.sub.ignore", "all");
	const h = createHarness({ cwd, onStream: pass });
	await h.command("review-loop", "work");
	write("sub/file", "edited");
	write("ordinary", "other");
	assert.match((await check(h)).content[0].text, /submodule/i);
	await h.settle();
	git("-C", "sub", "commit", "-qam", "change");
	await h.command("review-loop", "--include-existing work");
	assert.match(h.notices.at(-1)!, /submodule/i);
	assert.equal(h.streamCalls.length, 0);
});

it("does not fall back on Git failure or repository changes", async t => {
	const { cwd, git, write } = project(t);
	const h = createHarness({ cwd, onStream: pass });
	await h.command("review-loop", "task");
	git("init", "-q"); write("fresh", "content");
	assert.match((await check(h)).content[0].text, /Repository or HEAD/);
	await h.settle();
	write(".git/HEAD", "broken");
	await h.command("review-loop", "again");
	assert.match(h.notices.at(-1)!, /Git .*failed/);
	assert.deepEqual(h.userPrompts, ["task"]);
});

it("detects duplicate commands and honors explicit session off over legacy settings", async t => {
	const { cwd } = project(t);
	const duplicate = createHarness({ cwd, commandNames: ["review-loop:1", "review-loop:2"] });
	await duplicate.events.get("session_start")!({}, duplicate.ctx);
	await duplicate.command("review-loop", "task");
	assert.match(duplicate.notices[0], /Duplicate/);
	assert.equal(duplicate.userPrompts.length, 0);
	const previous = process.env.PI_ORCHESTRATOR_CONFIG_PATH;
	process.env.PI_ORCHESTRATOR_CONFIG_PATH = join(cwd, "absent.json");
	t.after(() => { if (previous === undefined) delete process.env.PI_ORCHESTRATOR_CONFIG_PATH; else process.env.PI_ORCHESTRATOR_CONFIG_PATH = previous; });
	for (const modeOverride of ["on", "off", undefined]) {
		const h = createHarness({ cwd, commandNames: ["review-loop", "orchestrator"], settings: { orchestrator: { alwaysActive: modeOverride !== "on" } },
			branch: [{ type: "custom", customType: "pi-orchestrator-state", data: { modeOverride } }] });
		await h.command("review-loop", "work");
		if (modeOverride === "off") assert.equal(h.userPrompts.length, 1);
		else { assert.equal(h.userPrompts.length, 0); assert.match(h.notices[0], /orchestrator off/); }
	}
});
