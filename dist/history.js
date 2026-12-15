import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { defineTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
// Capture before queueing. A later /tree or another turn cannot expand this grant.
export function captureHistory(manager) {
    return { manager, leaf: manager.getLeafEntry(), session: manager.getSessionId() };
}
// SessionManager.open can rewrite empty or legacy files. Load read-only, without
// blocking on the entire file or accepting a later run's branch as this one's.
async function readSaved({ file, leafId, parent }, signal) {
    try {
        const entries = [];
        // Decode per line so one wide character doesn't widen the whole chunk.
        const tail = [];
        for await (const chunk of createReadStream(file, { signal, highWaterMark: 256 * 1024 })) {
            let start = 0;
            for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
                if (tail.length) {
                    tail.push(chunk.subarray(start, end));
                    entries.push(JSON.parse(Buffer.concat(tail).toString()));
                    tail.length = 0;
                }
                else if (end > start)
                    entries.push(JSON.parse(chunk.toString("utf8", start, end)));
                start = end + 1;
            }
            if (start < chunk.length)
                tail.push(chunk.subarray(start));
        }
        if (tail.length)
            entries.push(JSON.parse(Buffer.concat(tail).toString()));
        const header = entries[0];
        if (header?.type === "session" && (!header.parentSession || header.parentSession === parent.getSessionFile()
            || header.parentSession === parent.getHeader()?.parentSession)) {
            const child = SessionManager.inMemory(parent.getCwd(), undefined, entries);
            if (child.getLeafId() === leafId)
                return captureHistory(child);
        }
    }
    catch {
        signal.throwIfAborted();
    }
    throw new Error("Subagent history unavailable.");
}
// Same public rows as history_file. Never serialize whole entries or provider blocks.
function* rows(entry) {
    const { id, timestamp } = entry;
    if (entry.type === "custom_message" && entry.display) {
        yield { id, timestamp, role: "custom", text: contentText(entry.content) };
    }
    if (entry.type !== "message")
        return;
    const m = entry.message;
    const role = m.role;
    if (role === "assistant") {
        for (const [i, block] of m.content.entries()) {
            const key = m.content.length === 1 ? id : `${id}:${i + 1}`;
            if (block.type === "text")
                yield { id: key, timestamp, role, text: block.text };
            if (block.type === "toolCall") {
                yield {
                    id: key, timestamp, role: "toolCall", tool: block.name, namespace: block.namespace,
                    callId: block.id, arguments: block.arguments,
                    argumentsError: "argumentsError" in block ? block.argumentsError : undefined,
                };
            }
        }
    }
    else if (role === "user") {
        yield { id, timestamp, role, text: contentText(m.content) };
    }
    else if (role === "toolResult") {
        yield { id, timestamp, role, tool: m.toolName, callId: m.toolCallId, error: m.isError, text: contentText(m.content) };
    }
    else if (role === "bashExecution" && !m.excludeFromContext) {
        yield { id, timestamp, role, command: m.command, text: m.output, exitCode: m.exitCode,
            cancelled: m.cancelled, truncated: m.truncated };
    }
}
const outputSchema = Type.Object({ path: Type.String(), count: Type.Integer() });
const format = "Read-only JSONL: messages, tool calls and results, including compacted history. Oldest first. Returns path and row count. Path expires at run end.";
const discard = (dir) => rm(dir, { recursive: true, force: true });
// One lifetime per consuming run, including nested Code Mode calls.
export function historyFiles() {
    let controller = new AbortController();
    const files = new Set();
    async function snapshot(source, signal, live) {
        const { manager, leaf, session } = "file" in source ? await readSaved(source, signal) : source;
        const valid = () => manager.getSessionId() === session && (!leaf || manager.getEntry(leaf.id) === leaf);
        if (!valid())
            throw new Error("History unavailable.");
        const branch = leaf ? manager.getBranch(leaf.id) : [];
        const edited = new Set();
        for (const entry of branch)
            if (entry.type === "context_edit")
                edited.add(entry.targetId);
        let count = 0;
        function* chunks() {
            // writeFile finishes each chunk before requesting the next.
            const buffer = Buffer.allocUnsafe(512 * 1024);
            let used = 0;
            for (const entry of branch) {
                if (edited.has(entry.id))
                    continue;
                for (const row of rows(entry)) {
                    const line = JSON.stringify(row);
                    count++;
                    // Reserve up to three UTF-8 bytes per UTF-16 code unit, plus the newline.
                    if (used + 3 * line.length + 1 > buffer.length) {
                        if (used)
                            yield buffer.subarray(0, used);
                        used = 0;
                        if (Buffer.byteLength(line) >= buffer.length) {
                            yield Buffer.from(line + "\n");
                            continue;
                        }
                    }
                    used += buffer.write(line, used);
                    buffer[used++] = 10;
                }
            }
            if (used)
                yield buffer.subarray(0, used);
        }
        const dir = await mkdtemp(join(tmpdir(), "pi-subagent-history-"));
        const path = join(dir, "history.jsonl");
        try {
            await writeFile(path, chunks(), { flag: "wx", mode: 0o400, signal });
            signal.throwIfAborted();
            if (!valid())
                throw new Error("History unavailable.");
            // Concurrent appends are fine, but not a branch switch or a new context edit.
            if (live) {
                let current = manager.getLeafEntry();
                while (current !== leaf) {
                    if (!current || current.type === "context_edit")
                        throw new Error("History changed. Retry.");
                    current = current.parentId ? manager.getEntry(current.parentId) : undefined;
                }
            }
            return { dir, path, count };
        }
        catch (error) {
            await discard(dir);
            throw error;
        }
    }
    async function result(anchor, signal, live = false) {
        const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        active.throwIfAborted();
        const file = snapshot(anchor, active, live);
        files.add(file);
        try {
            const { path, count } = await file;
            const structuredContent = { path, count };
            return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], details: {}, structuredContent };
        }
        catch (error) {
            files.delete(file);
            throw error;
        }
    }
    return {
        parentTool(anchor) {
            return defineTool({
                name: "parent_history_file", label: "Parent history",
                promptSnippet: "Parent branch history at delegation",
                description: `Parent branch at delegation. ${format}`,
                parameters: Type.Object({}), outputSchema,
                execute: (_call, _args, signal) => result(anchor, signal),
            });
        },
        subagentTool(resolve, nested = false) {
            const ref = nested ? "ID" : "ID or handle";
            return defineTool({
                name: "subagent_history_file", label: "Subagent history",
                promptSnippet: `Subagent transcript by ${ref}`,
                description: `A subagent’s own transcript by ${ref}. ${format}`,
                parameters: Type.Object({ agent_id: Type.String({ description: `Agent ${ref}` }) }), outputSchema,
                async execute(_call, { agent_id }, signal, _update, ctx) {
                    signal?.throwIfAborted();
                    const manager = resolve(agent_id, ctx);
                    if (!manager)
                        throw new Error("Subagent history unavailable.");
                    return result("getSessionId" in manager ? captureHistory(manager) : manager, signal, true);
                },
            });
        },
        async reset() {
            controller.abort();
            controller = new AbortController();
            const pending = Array.from(files, (file) => file.then(({ dir }) => discard(dir), () => { }));
            files.clear();
            await Promise.all(pending);
        },
    };
}
