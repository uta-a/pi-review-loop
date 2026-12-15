import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPatch } from "diff";
import ignore from "ignore";

const LIMIT = 96 * 1024;
const FILE_LIMIT = 100;
const MAX_ENTRIES = 10000;
const MAX_BYTES = 64 * 1024 * 1024;
const SKIP = new Set(["node_modules", "vendor", ".venv", "venv", "__pycache__", ".cache", ".next", "coverage", "dist", "build", "target", ".hg", ".svn"]);
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
export const excludedPath = (name: string) => /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.aws|\.ssh|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|id_rsa|id_ed25519)(?:\/|$)|\.(?:pem|key|p12|pfx)$/i.test(name);

export function inside(root: string, file: string) {
	const rel = relative(root, file);
	return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function text(data: Buffer) {
	if (data.includes(0)) throw new Error("Binary files need manual review.");
	try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); }
	catch { throw new Error("Non-UTF-8 files need manual review."); }
}

function finish(changes: object, clean: boolean, check = "", fingerprints: string[] = []) {
	const payload = JSON.stringify(changes);
	if (Buffer.byteLength(payload) > LIMIT) throw new Error("Diff exceeds 96 KiB. Split the change before review.");
	return { payload, clean, check, digest: hash(JSON.stringify([payload, fingerprints])) };
}

const statIfPresent = (path: string) => lstat(path).catch(error => {
	if (error.code !== "ENOENT") throw error;
	return undefined;
});

async function readRegular(root: string, path: string, size: number, signal?: AbortSignal) {
	const full = join(root, path);
	if (!inside(root, full) || await realpath(full) !== full) throw new Error("External files or symlinks cannot be reviewed.");
	const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size !== size) throw new Error("File changed while preparing the review.");
		const data = await file.readFile({ signal });
		if (data.length !== size) throw new Error("File changed while preparing the review.");
		return data;
	} finally { await file.close(); }
}

function gitFor(pi: ExtensionAPI, cwd: string, signal?: AbortSignal) {
	return async (args: string[], allowed = [0], maxBuffer = LIMIT + 1024) => {
		const result = await pi.exec("git", ["--no-pager", ...args], { cwd, signal, timeout: 10000, maxBuffer });
		if (result.killed || result.truncated || !allowed.includes(result.code)) {
			throw new Error(`Git ${args[0]} failed or exceeded the review limit. Check the repository and change size.`);
		}
		// Pi returns strings. A replacement character may already represent lost bytes.
		if (result.stdout.includes("\uFFFD")) throw new Error("Git returned ambiguous or non-UTF-8 data. Review manually.");
		return result;
	};
}

type Git = ReturnType<typeof gitFor>;
const names = (s: string) => s.split("\0").filter(Boolean);
const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--no-color"];
const submoduleError = "Submodule changes need manual review.";

async function gitSnapshot(git: Git, root: string, head: string, signal?: AbortSignal) {
	const raw = names((await git([...diffArgs, "--raw", "-z", head, "--"])).stdout);
	const tracked: string[] = [];
	for (let i = 0; i < raw.length; i += 2) {
		const modes = raw[i].match(/^:(\d{6}) (\d{6}) /);
		if (!modes || !raw[i + 1]) throw new Error("Incomplete Git change list.");
		if (modes[1] === "160000" || modes[2] === "160000") throw new Error(submoduleError);
		tracked.push(raw[i + 1]);
	}
	const added = names((await git(["ls-files", "--others", "--exclude-standard", "-z"])).stdout);
	if (tracked.length + added.length > FILE_LIMIT || [...tracked, ...added].some(excludedPath)) {
		throw new Error("Review stopped: sensitive filename or too many files.");
	}
	const diff = (await git([...diffArgs, "--submodule=short", head, "--"])).stdout;
	const check = await git([...diffArgs, "--check", head, "--"], [0, 2]);
	if (/^Binary files .* differ$|^GIT binary patch$|^Submodule .* |^[+-]Subproject commit [0-9a-f]{40}/m.test(diff)) {
		throw new Error("Binary or submodule changes need manual review.");
	}
	const untracked = [];
	let bytes = Buffer.byteLength(diff);
	for (const path of added) {
		const info = await lstat(join(root, path));
		bytes += info.size;
		if (!info.isFile() || bytes > LIMIT) throw new Error("Untracked files must be regular files within the 96 KiB review limit.");
		untracked.push({ path, content: text(await readRegular(root, path, info.size, signal)), executable: !!(info.mode & 0o111) });
	}
	return finish({ diff, untracked }, !diff && !added.length, check.code === 0 ? "" : check.stdout || check.stderr || "git diff --check failed.");
}

// Only an actual absence of a repository enables the filesystem fallback. A broken
// repository, unsafe ownership or a Git error must never silently broaden its scope.
async function source(pi: ExtensionAPI, root: string, signal?: AbortSignal) {
	let dir = root;
	for (;;) {
		const marker = await statIfPresent(join(dir, ".git"));
		// An unrelated ancestor can have an empty .git directory. Git itself
		// skips these. Never ignore a marker in the selected project itself.
		if (marker && (dir === root || !marker.isDirectory() || await statIfPresent(join(dir, ".git", "HEAD")))) break;
		if (await statIfPresent(join(dir, "HEAD")) && await statIfPresent(join(dir, "objects"))) throw new Error("Use a working directory, not a bare repository.");
		if (dirname(dir) === dir) {
			if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) throw new Error("Use a standard working tree for review.");
			return { mode: "local" as const };
		}
		dir = dirname(dir);
	}
	if (dir !== root) throw new Error("Start the review loop at the Git repository root.");
	const git = gitFor(pi, root, signal);
	const top = (await git(["rev-parse", "--show-toplevel"])).stdout.replace(/\r?\n$/, "");
	if (await realpath(top) !== root) throw new Error("Git working directory changed.");
	const result = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], [0, 1]);
	if (result.code === 0) return { mode: "git" as const, head: result.stdout.trim(), git };
	const ref = (await git(["symbolic-ref", "-q", "HEAD"])).stdout.trim();
	if (!ref.startsWith("refs/heads/") || (await git(["show-ref", "--verify", "--quiet", ref], [0, 1])).code !== 1) throw new Error("Cannot verify Git HEAD.");
	return { mode: "unborn" as const, head: ref, git };
}

interface LocalFile { fingerprint: string; content?: Buffer; executable?: boolean }
type Tree = Map<string, LocalFile>;

async function localTree(root: string, git?: Git, signal?: AbortSignal): Promise<Tree> {
	const files: Tree = new Map();
	let entries = 0, bytes = 0;
	function count() {
		signal?.throwIfAborted();
		if (++entries > MAX_ENTRIES) throw new Error("Local review exceeds 10,000 entries. Narrow the project directory.");
	}
	async function add(path: string) {
		const info = await lstat(join(root, path));
		if (!info.isFile() || info.nlink !== 1 || excludedPath(path)) {
			// Do not open sensitive files or links, but fail if they are changed.
			files.set(path, { fingerprint: `restricted:${info.ino}:${info.ctimeMs}:${info.size}:${info.mode}` });
			return;
		}
		bytes += info.size;
		if (bytes > MAX_BYTES) throw new Error("Local snapshot exceeds 64 MiB. Narrow the project directory or add ignore rules.");
		const content = await readRegular(root, path, info.size, signal);
		const executable = !!(info.mode & 0o111);
		files.set(path, { fingerprint: `${hash(content)}:${executable}`, content, executable });
	}
	if (git) {
		const staged = names((await git(["ls-files", "--stage", "-z"], [0], 2 ** 20)).stdout);
		if (staged.some(entry => entry.startsWith("160000 "))) throw new Error(submoduleError);
		const listed = names((await git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], [0], 2 ** 20)).stdout);
		for (const path of new Set(listed)) {
			count();
			if (path.endsWith("/")) throw new Error(submoduleError);
			if (await statIfPresent(join(root, path))) await add(path);
		}
	} else {
		if (root === dirname(root) || root === homedir()) throw new Error("Select a project directory, not the filesystem root or home directory.");
		type Rule = { prefix: string; matcher: ReturnType<typeof ignore> };
		async function walk(prefix: string, parents: Rule[]) {
			const directory = resolve(root, prefix);
			if (await realpath(directory) !== directory) throw new Error("Directory changed during snapshot.");
			const children = await readdir(directory, { withFileTypes: true });
			const rules = [...parents];
			const ruleFile = `${prefix}.gitignore`;
			if (children.some(child => child.name === ".gitignore" && child.isFile())) {
				const info = await lstat(join(root, ruleFile));
				if (info.size > LIMIT) throw new Error("Oversized .gitignore.");
				rules.push({ prefix, matcher: ignore().add(text(await readRegular(root, ruleFile, info.size, signal))) });
			}
			for (const child of children) {
				count();
				const path = prefix + child.name;
				if (child.isDirectory() && SKIP.has(child.name)) continue;
				if (rules.some(r => r.matcher.ignores(path.slice(r.prefix.length) + (child.isDirectory() ? "/" : "")))) continue;
				if (child.name === ".git") throw new Error("Nested Git repository detected. Select a single project directory.");
				if (child.isDirectory() && !excludedPath(path)) await walk(path + "/", rules);
				else await add(path);
			}
		}
		await walk("", []);
	}
	return files;
}

function localChanges(before: Tree, after: Tree) {
	const changes = [], fingerprints: string[] = [];
	let bytes = 0;
	for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const old = before.get(path), next = after.get(path);
		if (old?.fingerprint === next?.fingerprint) continue;
		if (old && /(^|\/)\.gitignore$/.test(path)) throw new Error("Existing ignore rules changed. Restart with a stable review scope.");
		if ((old && !old.content) || (next && !next.content)) throw new Error("Sensitive files, links or special files changed. Review manually.");
		if (changes.length >= FILE_LIMIT) throw new Error("More than 100 changed files. Split the task.");
		const patch = createPatch(path, old?.content ? text(old.content) : "", next?.content ? text(next.content) : "", "", "", { context: 3, timeout: 500 });
		if (patch === undefined || (bytes += Buffer.byteLength(patch)) > LIMIT) throw new Error("Local diff is too large or complex. Split the task.");
		changes.push({ path, action: !old ? "added" : !next ? "deleted" : "modified", patch, beforeExecutable: old?.executable, executable: next?.executable });
		fingerprints.push(next?.fingerprint ?? "deleted");
	}
	return finish({ changes }, !changes.length, "", fingerprints);
}

export async function startSnapshot(pi: ExtensionAPI, cwd: string, includeExisting: boolean) {
	const root = await realpath(cwd);
	const initial = await source(pi, root);
	let before: Tree | undefined;
	if (initial.mode === "git") {
		const first = await gitSnapshot(initial.git, root, initial.head);
		if (!first.clean && !includeExisting) throw new Error("The worktree already has changes. Use a clean tree or --include-existing.");
	} else {
		if (includeExisting) throw new Error("--include-existing requires a Git commit. Omit it to review only changes made during this run.");
		before = await localTree(root, initial.git);
	}
	return {
		mode: initial.mode,
		async capture(cwd: string, signal?: AbortSignal) {
			if (await realpath(cwd) !== root) throw new Error("Workspace changed during review.");
			const now = await source(pi, root, signal);
			if (now.mode !== initial.mode || now.head !== initial.head) throw new Error("Repository or HEAD changed during review. Restart the loop.");
			if (now.mode === "git") return gitSnapshot(now.git, root, now.head, signal);
			return localChanges(before!, await localTree(root, now.git, signal));
		},
	};
}
