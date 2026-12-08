import { readFileSync } from "node:fs";

type Json = Record<string, any>;
type Out = Json & { kind: "started" | "update" | "result" | "seat" };

const claudeKind = (name: string): string =>
	({ Read: "read", Write: "edit", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Bash: "execute", Grep: "search", Glob: "search", WebFetch: "fetch", WebSearch: "fetch" })[name] ?? "other";

const text = (t: string) => ({ type: "text", text: t });

function claude(o: Json): Out[] | "ignored" {
	switch (o.type) {
		case "system":
			if (o.subtype === "init") return [{ kind: "started", vendor: "claude-code", session_id: o.session_id, model: o.model, cli_version: o.claude_code_version }];
			if (o.subtype === "hook_started" || o.subtype === "hook_response") return "ignored";
			break;
		case "assistant":
			return o.message.content.map((b: Json): Out => {
				if (b.type === "text") return { kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId: o.message.id, content: text(b.text) } };
				if (b.type === "thinking") return { kind: "update", update: { sessionUpdate: "agent_thought_chunk", messageId: o.message.id, content: text(b.thinking) } };
				if (b.type === "tool_use") {
					const path = b.input?.file_path ?? b.input?.path;
					return {
						kind: "update",
						update: {
							sessionUpdate: "tool_call",
							toolCallId: b.id,
							title: b.input?.description ?? b.input?.command ?? path ?? b.name,
							name: b.name,
							kind: claudeKind(b.name),
							status: "in_progress",
							rawInput: b.input,
							...(path ? { locations: [{ path }] } : {}),
						},
					};
				}
				throw new Error(`claude assistant block not mapped: ${b.type}`);
			});
		case "user":
			return o.message.content.map((b: Json): Out => {
				if (b.type !== "tool_result") throw new Error(`claude user block not mapped: ${b.type}`);
				return { kind: "update", update: { sessionUpdate: "tool_call_update", toolCallId: b.tool_use_id, status: b.is_error ? "failed" : "completed", rawOutput: b.content } };
			});
		case "rate_limit_event": {
			const r = o.rate_limit_info;
			return [{ kind: "seat", vendor: "claude-code", status: r.status, windows: Object.entries(r.unifiedWindows ?? {}).map(([window, w]: [string, any]) => ({ window, utilization: w.utilization, resets_at: w.resetsAt })) }];
		}
		case "result":
			return [{
				kind: "result",
				stop_reason: o.subtype === "error_max_turns" ? "max_turn_requests" : (o.stop_reason ?? "end_turn"),
				is_error: o.is_error,
				turns: o.num_turns,
				cost_usd: o.total_cost_usd,
				usage: { input_tokens: o.usage.input_tokens, output_tokens: o.usage.output_tokens, cache_read_tokens: o.usage.cache_read_input_tokens, cache_write_tokens: o.usage.cache_creation_input_tokens },
			}];
	}
	throw new Error(`claude event not mapped: ${o.type}/${o.subtype}`);
}

function codex(o: Json): Out[] | "ignored" {
	const item = o.item as Json | undefined;
	switch (o.type) {
		case "thread.started":
			return [{ kind: "started", vendor: "codex", session_id: o.thread_id }];
		case "turn.started":
			return "ignored";
		case "item.started":
		case "item.completed": {
			const done = o.type === "item.completed";
			if (item!.type === "agent_message") return done ? [{ kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId: item!.id, content: text(item!.text) } }] : "ignored";
			if (item!.type === "reasoning") return done ? [{ kind: "update", update: { sessionUpdate: "agent_thought_chunk", messageId: item!.id, content: text(item!.text) } }] : "ignored";
			if (item!.type === "command_execution")
				return [done
					? { kind: "update", update: { sessionUpdate: "tool_call_update", toolCallId: item!.id, status: item!.exit_code === 0 ? "completed" : "failed", rawOutput: { output: item!.aggregated_output, exit_code: item!.exit_code } } }
					: { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: item!.id, title: item!.command, kind: "execute", status: "in_progress", rawInput: { command: item!.command } } }];
			if (item!.type === "file_change") {
				const locations = item!.changes.map((c: Json) => ({ path: c.path }));
				return [done
					? { kind: "update", update: { sessionUpdate: "tool_call_update", toolCallId: item!.id, status: item!.status === "completed" ? "completed" : "failed", locations } }
					: { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: item!.id, title: locations.map((l: Json) => l.path).join(", "), kind: "edit", status: "in_progress", locations, rawInput: { changes: item!.changes } } }];
			}
			if (item!.type === "todo_list")
				return [{ kind: "update", update: { sessionUpdate: "plan", entries: item!.items.map((t: Json) => ({ content: t.text, priority: "medium", status: t.completed ? "completed" : "pending" })) } }];
			break;
		}
		case "turn.completed":
			return [{ kind: "result", stop_reason: "end_turn", is_error: false, usage: { input_tokens: o.usage.input_tokens, output_tokens: o.usage.output_tokens, cache_read_tokens: o.usage.cached_input_tokens, cache_write_tokens: o.usage.cache_write_input_tokens } }];
		case "turn.failed":
		case "error":
			return [{ kind: "result", stop_reason: "end_turn", is_error: true, error: o.error?.message ?? o.message }];
	}
	throw new Error(`codex event not mapped: ${o.type}/${item?.type}`);
}

const [vendor, file] = process.argv.slice(2);
const mapper = vendor === "claude-code" ? claude : vendor === "codex" ? codex : null;
if (!mapper) throw new Error(`unknown vendor ${vendor}`);
let seq = 0;
let ignored = 0;
for (const line of readFileSync(file!, "utf8").split("\n")) {
	if (!line.trim()) continue;
	const r = mapper(JSON.parse(line));
	if (r === "ignored") { ignored++; continue; }
	for (const e of r) console.log(JSON.stringify({ v: 1, seq: ++seq, ...e }));
}
console.error(`${vendor}: ${seq} events, ${ignored} ignored`);
