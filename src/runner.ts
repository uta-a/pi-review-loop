import { randomUUID } from "node:crypto";
import type { Api, Message, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Effort } from "./settings.ts";

interface Request {
	model: Model<Api>;
	effort: Effort;
	systemPrompt: string;
	userPrompt: string;
	signal?: AbortSignal;
	// Without an explicit worker policy, this is a single, tool-free review.
	worker?: {
		maxTurns: number;
		maxToolCalls: number;
		authorizePath: (name: string, path: string) => Promise<string | undefined>;
	};
}

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function accumulate(total: Usage, delta: Usage) {
	for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
		total[key] += delta[key];
		total.cost[key] += delta.cost[key];
	}
	total.totalTokens += delta.totalTokens;
	total.cost.total += delta.cost.total;
}

export async function runSubagent(ctx: ExtensionToolContext, request: Request) {
	const { model, effort, signal, worker } = request;
	const tools = worker ? ctx.tools.filter(t => ["read", "edit", "write"].includes(t.name)) : [];
	const sessionId = `pi-review-loop-${randomUUID()}`;
	const messages: Message[] = [
		{ role: "system", content: request.systemPrompt, toolsAdded: tools, timestamp: Date.now() },
		{ role: "user", content: [{ type: "text", text: request.userPrompt }], timestamp: Date.now() },
	];
	const usage = emptyUsage();
	const mutated = new Set<string>();
	let toolCalls = 0;
	let blockedCalls = 0;
	let writeFailed = false;
	const finish = (status: "completed" | "failed" | "aborted", output: string) =>
		({ status, output, usage, mutatedFiles: [...mutated], blockedCalls });

	try {
		for (let turn = 0; turn < (worker?.maxTurns ?? 1); turn++) {
			signal?.throwIfAborted();
			const stream = ctx.modelRegistry.streamSimple(model, { messages }, {
				sessionId, signal, reasoning: model.reasoning && effort !== "off" ? effort : undefined,
			});
			for await (const _event of stream) signal?.throwIfAborted();
			const reply = await stream.result();
			accumulate(usage, reply.usage);
			signal?.throwIfAborted();
			const calls = reply.content.filter(part => part.type === "toolCall");
			if (!calls.length && reply.stopReason === "stop") {
				const text = reply.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim();
				if (!text || Buffer.byteLength(text) > 65536) return finish("failed", "Missing or oversized response.");
				if (blockedCalls || writeFailed) return finish("failed", `Worker had denied calls or failed writes. Verify its edits.\n${text}`);
				return finish("completed", text);
			}
			if (reply.stopReason === "aborted") return finish("aborted", "Cancelled.");
			if (!worker || reply.stopReason !== "toolUse" || !calls.length) return finish("failed", "Incomplete model response.");
			messages.push(reply);
			for (const call of calls) {
				signal?.throwIfAborted();
				if (++toolCalls > worker.maxToolCalls) return finish("failed", "Worker tool limit reached.");
				const { name, arguments: args } = call;
				const path = tools.some(t => t.name === name) && typeof args.path === "string"
					? await worker.authorizePath(name, args.path) : undefined;
				const result = { role: "toolResult" as const, toolCallId: call.id, toolName: name, timestamp: Date.now() };
				if (!path) {
					blockedCalls++;
					messages.push({ ...result, isError: true, content: [{ type: "text", text: "Tool or path outside worker scope." }] });
					continue;
				}
				// Use the exact checked absolute path, not the model's original spelling.
				const outcome = await ctx.executeTool(name, { ...args, path }, { signal });
				if (name !== "read") {
					if (outcome.isError) writeFailed = true;
					else mutated.add(path);
				}
				const content = outcome.result.content.map(part => part.type === "text" ? { ...part, text: part.text.slice(0, 32768) } : part);
				messages.push({ ...result, content, isError: outcome.isError });
			}
		}
		return finish("failed", "Worker turn limit reached.");
	} catch (error) {
		return finish(signal?.aborted ? "aborted" : "failed", error instanceof Error ? error.message : String(error));
	}
}
