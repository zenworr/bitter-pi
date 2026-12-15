import { Type } from "typebox";
import { toReportedUsage } from "./usage.js";
// Deliberately separate from renderer details and RPC: no session paths,
// internal state or fabricated stats on a saved result.
const string = Type.Optional(Type.String());
const number = Type.Optional(Type.Number());
const boolean = Type.Optional(Type.Boolean());
const tokens = { input: Type.Number(), output: Type.Number(), cacheRead: Type.Number(), cacheWrite: Type.Number() };
export const controlSchema = Type.Object({
    status: Type.String(), id: string, type: string, handle: string, alias: string, description: string,
    model: string, thinking: string, inheritContext: boolean, maxMinutes: number, maxTurns: number,
    result: string, error: string, partial: boolean, stopReason: string, modelStopReason: string, limit: string, settling: boolean,
    saved: boolean, parked: boolean, alreadyRead: boolean, outputFile: string,
    timedOut: Type.Optional(Type.Boolean({ description: "Wait expired; the agent is still pending." })),
    startedAt: number, completedAt: number, toolUses: number,
    usage: Type.Optional(Type.Object({ ...tokens, totalTokens: Type.Number(), cost: Type.Object({ ...tokens, total: Type.Number() }) })),
    nextRun: string,
});
export function controlData(record, includeResult = true) {
    const { id, type, status, description, startedAt, handle, alias, completedAt, limit, error, result, outputFile } = record;
    const data = { id, type, status, description, startedAt };
    if (handle)
        data.handle = handle;
    if (alias)
        data.alias = alias;
    if (completedAt !== undefined)
        data.completedAt = completedAt;
    if (limit)
        data.limit = limit;
    if (outputFile)
        data.outputFile = outputFile;
    if (includeResult && result !== undefined)
        data.result = result;
    if (includeResult && error !== undefined)
        data.error = error;
    if (record.stopReason)
        data.stopReason = record.stopReason;
    else if (status === "stopped")
        data.stopReason = record.stoppedByCaller ? "caller" : "user";
    if (record.partial || status === "aborted" || status === "stopped" || status === "error")
        data.partial = true;
    if (record.modelStopReason) {
        data.modelStopReason = record.modelStopReason;
        data.stopReason ??= record.modelStopReason;
    }
    if ("toolUses" in record) {
        if (record.resultConsumed)
            data.alreadyRead = true;
        data.toolUses = record.toolUses;
        const usage = toReportedUsage(record.lifetimeUsage);
        if (usage)
            data.usage = usage;
        const invocation = record.invocation;
        if (invocation?.modelId)
            data.model = invocation.modelId;
        if (invocation?.thinking)
            data.thinking = invocation.thinking;
        if (invocation?.inheritContext !== undefined)
            data.inheritContext = invocation.inheritContext;
        if (invocation?.maxMinutes)
            data.maxMinutes = invocation.maxMinutes;
        if (invocation?.maxTurns)
            data.maxTurns = invocation.maxTurns;
    }
    else {
        data.saved = true;
    }
    return data;
}
