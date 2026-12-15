import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
// Compare the same JSON representation that is passed to explicit jq filters.
export function changed(value, baseline) {
  const json = JSON.stringify(value);
  if (json === baseline) return "";
  if (
    json.length === baseline.length &&
    (json[0] === "{" || json[0] === "[") &&
    isDeepStrictEqual(JSON.parse(json), JSON.parse(baseline))
  )
    return "";
  return json;
}

export function sampleValue(r, isError = false) {
  if (!isError && r.structuredContent !== undefined) return r.structuredContent;
  const text = r.content
    ?.filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return isError
    ? text || (r.structuredContent ?? "Tool returned an error")
    : (text ?? "");
}
export function project(filter, value, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./project.mjs", import.meta.url), {
      workerData: { filter, value },
      execArgv: [],
    });
    const abort = () => worker.postMessage(null);
    signal.addEventListener("abort", abort, { once: true });
    let reply, err;
    worker.on("message", (m) => {
      reply = m;
    });
    worker.once("error", (e) => {
      err = e;
    });
    worker.once("exit", () => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted || err || !reply || reply.error)
        reject(
          signal.reason ??
            err ??
            Error(reply?.error ?? "projection interrupted"),
        );
      else resolve(reply.hit);
    });
  });
}
