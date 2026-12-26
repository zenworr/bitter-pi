"use strict";
/** @import { Theme, ToolRenderers } from '@earendil-works/pi-coding-agent' */
/** @import { Component } from '@earendil-works/pi-tui' */

// Distinguish unlabeled runs without treating arbitrary arguments as display text.
/** @param {unknown} id */
function shortId(id) {
  const match = typeof id === "string" && /^job_([0-9a-f]{6})[0-9a-f]{2}-/i.exec(id);
  return match ? "Job #" + match[1] : "";
}

/** @param {number} ms */
function elapsed(ms) {
  if (!Number.isFinite(ms)) return '—';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const tail = `${minutes % 60}m ${seconds % 60}s`;
  if (minutes < 60) return tail;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${tail}`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h ${minutes % 60}m`;
}

/** @param {typeof import('@earendil-works/pi-tui')} tui */
module.exports = function display(tui) {
  const { Text, stripTerminalSequences, truncateToWidth, visibleWidth } = tui;
  const maxRows = 8;
  /** @param {number | null} [usd] */
  const money = (usd) => usd == null || !Number.isFinite(usd) || usd < 0 ? '—' : usd > 0 && usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2);
  /** @param {number} n */
  function short(n) {
    if (n < 1000) return String(n);
    if (n < 999500) return Math.round(n / 1000) + 'k';
    return Math.round(n / 1e6) + 'M';
  }
  /** @param {string} text @param {number} width */
  function cell(text, width) {
    const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, '…');
    return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)));
  }

  /** @type {string[]} */ const blank = [];
  const hidden = { invalidate() {}, render: () => blank };

  // Pi retains rendered tools in scrollback. Reuse the same array on unchanged frames.
  /** @param {(width: number) => string[]} draw */
  function clipped(draw) {
    /** @type {number} */ let width;
    /** @type {string[] | undefined} */ let lines;
    return {
      invalidate() { lines = undefined; },
      render(/** @type {number} */ w) {
        if (lines && width === w) return lines;
        width = w;
        return lines = draw(w).map(line => truncateToWidth(line, w, '…'));
      },
    };
  }
  /** @param {string} line */
  const single = (line) => clipped(() => [line]);
  /** @param {unknown} s */
  const plain = (s) => typeof s === 'string' ? stripTerminalSequences(s.toWellFormed()).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu, ' ') : '';
  /** @param {unknown} s */
  const clean = (s) => plain(s).replace(/\s+/gu, ' ').trim();
  /** @param {unknown} n */
  const digits = (n) => typeof n === 'number' && Number.isFinite(n) ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : '—';

  /** @param {Theme} theme @param {boolean} expanded */
  const disclosure = (theme, expanded) => theme.fg('dim', expanded ? '▾ ' : '▸ ');

  // Pi handles individual clicks on tool results, but only global expansion on custom messages.
  // Pending mail can be replaced in place when Pi finalizes the message.
  /** @param {{ content: unknown }} message @param {boolean} expanded @param {(open: boolean) => Component} draw @returns {Component} */
  function notice(message, expanded, draw) {
    /** @type {unknown} */ let content;
    /** @type {Component | undefined} */ let card;
    return {
      handleMouse(event) {
        if (event.type !== 'click' || event.button !== 'left') return;
        expanded = !expanded;
        card = undefined;
        return { handled: true };
      },
      invalidate() { card?.invalidate(); },
      render(width) {
        if (!card || content !== message.content) {
          content = message.content;
          card = draw(expanded);
        }
        return card.render(width);
      },
    };
  }

  // Pi validation errors append all received arguments, including prompts.
  /** @param {string} text */
  const validation = text => /^(?:Validation failed for tool |Invalid arguments for tool )/.test(text);

  // The interactive renderer and replay both receive content, not structuredContent.
  // Never query a live session, follow a returned path, or reveal arguments on collapse.
  /** @param {string} title @param {(text: string, theme: Theme, expanded: boolean, args: Record<string, unknown>) => Component} draw @returns {ToolRenderers} */
  function card(title, draw) {
    return {
      renderShell: 'self',
      renderCall(_, theme, ctx) {
        return ctx.isPartial ? single(theme.fg('dim', '… ') + theme.fg('muted', title)) : hidden;
      },
      renderResult(result, { expanded, isPartial }, theme, ctx) {
        if (isPartial) return hidden;
        const first = result.content[0];
        const text = first?.type === 'text' ? first.text : '';
        if (!ctx.isError && text && text.length <= 16384) {
          try { return draw(text, theme, expanded, /** @type {Record<string, unknown>} */ (ctx.args ?? {})); }
          catch { /* Malformed tool result. */ }
        }
        const reason = ctx.isError && validation(text) ? 'Invalid tool input' : clean(text.slice(0, expanded ? 4096 : 180));
        const label = theme.fg(ctx.isError ? 'error' : 'dim', ctx.isError ? '✗ ' : '? ') + title;
        const body = label + (reason ? theme.fg('muted', ` · ${reason}`) : '');
        return expanded ? new Text(body, 0, 0) : single(body);
      },
    };
  }

  /** @param {string} title */
  function transcriptCard(title) {
    return card(title, (text, theme, expanded, args) => {
      const { path, count, freeSlots, slotLimit } = JSON.parse(text);
      if (!Number.isSafeInteger(count) || count < 0 || typeof path !== 'string') throw Error();
      const who = clean(args.id);
      const head = disclosure(theme, expanded) + theme.fg('success', '✓ ') + theme.fg('accent', title) + theme.fg('muted', ` · ${digits(count)} ${count === 1 ? 'row' : 'rows'}`);
      if (!expanded) return single(head);
      const target = who || plain(args.session);
      const slots = title === 'Processes' && Number.isSafeInteger(freeSlots) && Number.isSafeInteger(slotLimit) && freeSlots >= 0 && freeSlots <= slotLimit;
      return new Text([head, target && theme.fg('muted', target),
        slots && theme.fg('muted', `At export: ${digits(freeSlots)} of ${digits(slotLimit)} worker slots free`),
        theme.fg('muted', 'Temporary export · expires when this run ends'), theme.fg('dim', plain(path)),
      ].filter(Boolean).join('\n'), 0, 0);
    });
  }

  // Resolve remaps once per open view, not once per frame.
  /** @param {import('@earendil-works/pi-tui').KeybindingsManager} keys */
  function hints(keys) {
    /** @param {Parameters<typeof keys.getKeys>[0]} id @param {import('@earendil-works/pi-tui').KeyId} fallback @param {string} label */
    const key = (id, fallback, label) => {
      const bindings = keys?.getKeys?.(id);
      if (!bindings || bindings.includes(fallback)) return label;
      return clean(bindings[0]) || '—';
    };
    const enter = key('tui.select.confirm', 'enter', 'Enter');
    const esc = key('tui.select.cancel', 'escape', 'Esc');
    const up = key('tui.select.up', 'up', '↑'), down = key('tui.select.down', 'down', '↓');
    const left = key('tui.editor.cursorLeft', 'left', '←'), right = key('tui.editor.cursorRight', 'right', '→');
    const prev = key('tui.select.pageUp', 'pageUp', 'PgUp'), next = key('tui.select.pageDown', 'pageDown', 'PgDn');
    const map = new Map([['Enter', enter], ['↵', enter === 'Enter' ? '↵' : enter], ['Esc', esc],
      ['↑↓', up === '↑' && down === '↓' ? '↑↓' : up + '/' + down], ['←→', left === '←' && right === '→' ? '←→' : left + '/' + right],
      ['PgUp/Dn', prev === 'PgUp' && next === 'PgDn' ? 'PgUp/Dn' : prev + '/' + next]]);
    return (/** @type {string} */ text) => text.replace(/Enter|↵|Esc|↑↓|←→|PgUp\/Dn/g, s => map.get(s) ?? s);
  }
  return { maxRows, notice, disclosure, shortId, elapsed, short, cell, money, clipped, single, plain, clean, digits, card, transcriptCard, hints, validation };
};
module.exports.elapsed = elapsed;
module.exports.shortId = shortId;
