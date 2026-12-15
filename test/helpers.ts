import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { emptyUsage } from "../src/runner.ts";

export function makeModel(id: string, provider = "test"): Model<Api> {
	return { id, name: id, provider, reasoning: true, api: "anthropic-messages", maxTokens: 32768, contextWindow: 200000 } as Model<Api>;
}

export function textReply(text: string): AssistantMessage {
	return {
		role: "assistant", content: [{ type: "text", text }], api: "anthropic-messages", provider: "test", model: "test",
		usage: { ...emptyUsage(), input: 100, output: 20, totalTokens: 120 }, stopReason: "stop", timestamp: Date.now(),
	};
}

export function toolCallReply(name: string, args: Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"]): AssistantMessage {
	return { ...textReply(""), content: [{ type: "toolCall", id: randomUUID(), name, arguments: args }], stopReason: "toolUse" };
}

interface StreamCall {
	model: Model<Api>;
	messages: Message[];
	options: SimpleStreamOptions;
}

export function createHarness(options: {
	available?: Model<Api>[];
	cwd?: string;
	settings?: Record<string, unknown>;
	commandNames?: string[];
	branch?: unknown[];
	selectAnswers?: string[];
	onStream?: (call: StreamCall, index: number) => AssistantMessage;
} = {}) {
	const configFile = join(tmpdir(), `pi-review-loop-${randomUUID()}.json`);
	process.env.PI_REVIEW_LOOP_CONFIG_PATH = configFile;
	const events = new Map<string, (event: unknown, ctx: ExtensionToolContext) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
	const tools = new Map<string, any>();
	const usageRecords: Array<{ kind: string }> = [];
	const notices: string[] = [];
	const streamCalls: StreamCall[] = [];
	const userPrompts: string[] = [];
	const reports: { customType: string; content: string }[] = [];
	const gitCalls: string[][] = [];
	const executedTools: Array<{ name: string; args: Record<string, unknown> }> = [];
	const available = options.available ?? [makeModel("main"), makeModel("deepseek-v4.1-flash")];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: ExtensionToolContext) => unknown) => events.set(name, handler),
		registerTool: (def: any) => tools.set(def.name, def),
		registerCommand: (name: string, def: any) => commands.set(name, def),
		appendUsage: (record: { kind: string }) => usageRecords.push(record),
		getSettings: () => options.settings ?? {},
		getCommands: () => (options.commandNames ?? [...commands.keys()]).map(name => ({ name, source: "extension" })),
		sendUserMessage: (prompt: string) => userPrompts.push(prompt),
		sendMessage: (message: typeof reports[number]) => reports.push(message),
		exec: async (command: string, args: string[], opts: { cwd: string }) => {
			gitCalls.push(args);
			const res = spawnSync(command, args, { cwd: opts.cwd, encoding: "utf8" });
			return { code: res.status, stdout: res.stdout, stderr: res.stderr, killed: !!res.signal, truncated: false };
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true, cwd: options.cwd ?? process.cwd(), isIdle: () => true, model: available[0],
		sessionManager: { getBranch: () => options.branch ?? [] },
		tools: ["read", "grep", "edit", "write", "bash", "Agent"].map(name => ({ name, description: name, parameters: {} })),
		ui: { notify: (text: string) => notices.push(text), select: async () => options.selectAnswers?.shift() },
		modelRegistry: {
			getAvailable: () => available,
			streamSimple(model: Model<Api>, context: { messages: Message[] }, streamOptions: SimpleStreamOptions) {
				const record = { model, messages: structuredClone(context.messages), options: streamOptions };
				streamCalls.push(record);
				const reply = options.onStream?.(record, streamCalls.length - 1) ?? textReply("ok");
				return { async *[Symbol.asyncIterator]() {}, result: async () => reply };
			},
		},
		executeTool: async (name: string, args: Record<string, unknown>) => {
			executedTools.push({ name, args });
			return { isError: false, result: { content: [{ type: "text", text: "ok" }] } };
		},
	} as unknown as ExtensionToolContext & ExtensionCommandContext;
	extension(pi);
	return {
		pi, ctx, configFile, events, commands, tools, usageRecords, notices, streamCalls, userPrompts, executedTools, reports, gitCalls,
		async settle(outcome = "completed") {
			await events.get("agent_before_settle")!({ outcome, entries: [] }, ctx);
			await events.get("agent_settled")!({ aborted: outcome === "aborted" }, ctx);
			return reports.at(-1)!;
		},
		command: (name: string, args: string) => commands.get(name)!.handler(args, ctx),
		callTool: (name: string, params: Record<string, unknown>) => tools.get(name).execute("id", params, undefined, undefined, ctx),
	};
}
