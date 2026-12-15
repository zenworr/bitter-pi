"use strict";
const { truncateToWidth, stripTerminalSequences } = require("./host.cjs");
const { CHANGED } = require("./status.cjs");

/** @import { EventBus, ExtensionContext } from "@earendil-works/pi-coding-agent" */
/** @import { Activity, ReadPreview } from "./types.ts" */
/**
 * @typedef {object} Inspector
 * @property {(p: {includeFinished: true}) => {items: Activity[], warning?: string}} list
 * @property {(p: {id: string}) => ReadPreview} read
 * @property {(p: {id: string}) => void} cancel
 */

/** @param {string} text */
const safe = (text) => stripTerminalSequences(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");

/** @param {ExtensionContext} ctx @param {Inspector} c @param {EventBus} events @returns {Promise<void>} */
async function inspect(ctx, c, events) {
  return ctx.ui.custom((tui, theme, keys, done) => {
    /** @type {Activity[]} */
    let items = [];
    /** @type {string | undefined} */ let selected;
    /** @type {string | undefined} */ let warning;
    /** @type {string | undefined} */ let stamp;
    /** @type {string[]} */
    let body = [];
    /** @type {string[] | undefined} */
    let lines;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    let detail = false, confirm = false, follow = true, disposed = false;
    let scroll = 0, width = 0;

    function invalidate() {
      lines = undefined;
    }
    function paint() {
      invalidate();
      tui.requestRender();
    }
    function update() {
      if (disposed) return;
      ({ items, warning } = c.list({ includeFinished: true }));
      if (!items.some((x) => x.id === selected)) {
        selected = items[0]?.id;
        detail = confirm = false;
      }
      refresh();
      paint();
    }
    function refresh() {
      if (!detail || !selected || !follow) return;
      const v = c.read({ id: selected });
      const next = [v.cursor, v.state, v.evidence, v.reason].join("|");
      if (stamp === next) return;
      stamp = next;
      body = safe(v.output || v.evidence || "(no output)").split("\n");
      if (v.truncated && (v.outputFile || v.evidenceFile))
        body.unshift(`[Showing the latest part. Full output: ${v.outputFile ?? v.evidenceFile}]`);
      scroll = Math.max(0, body.length - 12);
      return true;
    }
    function retime() {
      clearInterval(timer);
      if (!detail || !selected || !items.some((x) => x.id === selected && x.kind === "job" && x.state !== "finished")) return;
      timer = setInterval(() => {
        try {
          if (refresh()) paint();
        } catch {
          update();
        }
      }, 250).unref();
    }
    function dispose() {
      disposed = true;
      clearInterval(timer);
      off();
    }
    const off = events.on(CHANGED, (s) => {
      if (s && typeof s === "object" && "sessionId" in s && s.sessionId === ctx.sessionManager.getSessionId()) {
        update();
        retime();
      }
    });
    update();
    return {
      dispose,
      invalidate,
      render(w) {
        if (lines && width === w) return lines;
        width = w;
        const i = items.findIndex((x) => x.id === selected), item = items[i], start = Math.max(0, i - 8);
        const rows = detail && item
          ? [`${item.kind} · ${item.state} · ${item.id}`, ...body.slice(scroll, scroll + 12)]
          : items.slice(start, start + 12).map((x) =>
              `${x.id === selected ? "›" : " "} ${x.kind} · ${x.state} · ${safe(x.label || x.id)}`);
        const help = confirm ? "Stop process group? y / n"
          : detail ? "↑↓ scroll · f follow · x stop · Esc back" : "↑↓ select · Enter inspect · Esc close";
        lines = [
          theme.fg("accent", "Background"),
          ...(warning ? [theme.fg("warning", warning)] : []),
          ...(rows.length ? rows : ["No activity on this branch"]),
          theme.fg("dim", help),
        ].map((t) => truncateToWidth(t, w));
        return lines;
      },
      handleInput(data) {
        if (confirm) {
          confirm = false;
          if (data === "y" && selected) c.cancel({ id: selected });
          paint();
          return;
        }
        if (keys.matches(data, "tui.select.cancel")) {
          if (!detail) {
            dispose();
            return done();
          }
          detail = false;
          retime();
          paint();
          return;
        }
        const delta = keys.matches(data, "tui.select.up") ? -1 : keys.matches(data, "tui.select.down") ? 1 : 0;
        if (detail) {
          if (delta) {
            follow = false;
            scroll = Math.max(0, Math.min(body.length - 1, scroll + delta));
          } else if (data === "f") {
            follow = true;
            refresh();
            scroll = Math.max(0, body.length - 12);
          } else if (data === "x" && selected) {
            if (items.find((x) => x.id === selected)?.kind === "job") confirm = true;
            else c.cancel({ id: selected });
          }
        } else if (delta) {
          const i = items.findIndex((x) => x.id === selected);
          selected = items[Math.max(0, Math.min(items.length - 1, i + delta))]?.id;
        } else if (selected && keys.matches(data, "tui.select.confirm")) {
          detail = follow = true;
          stamp = undefined;
          refresh();
          retime();
        }
        paint();
      },
    };
  });
}

exports.inspect = inspect;
