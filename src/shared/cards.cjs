"use strict";
/** @import { ExtensionAPI, Theme, ToolRenderers } from '@earendil-works/pi-coding-agent' */

/**
 * @param {typeof import('@earendil-works/pi-tui')} tui
 * @param {Pick<import('./activity.ts').Display, 'clean' | 'elapsed' | 'plain' | 'single' | 'shortId' | 'notice' | 'disclosure'>} display
 */
module.exports = function cards(tui, display) {
  const { Container, Text, truncateToWidth, visibleWidth } = tui;
  const { clean, elapsed, plain, single, shortId } = display;

  const empty = { invalidate() {}, render: () => [] };
  /** @param {unknown} v */
  const label = (v) => (typeof v === 'string' ? clean(v.slice(0, 256)) : '');
  /** @param {unknown} v */
  const preview = (v) => (typeof v !== 'string' ? '' : v.length > 4096 ? plain(v.slice(0, 4096)) + '…' : plain(v));
  const colors = /** @type {const} */ ({ '?': 'warning', '✓': 'success', '↗': 'accent', '✗': 'error', '◷': 'warning', '○': 'muted', '↳': 'accent' });
  /** @typedef {keyof typeof colors} Icon */
  /** @typedef {Record<string, unknown>} Row */
  /** @param {Theme} theme @param {Icon} icon @param {string} text @param {boolean | null} [expanded] */
  const header = (theme, icon, text, expanded = false) => (expanded === null ? '' : display.disclosure(theme, expanded))
    + theme.fg(colors[icon], icon + ' ') + theme.fg('muted', text);

  // The same completion can arrive in a wait result or an automatic notification.
  /** @param {Row} r @returns {Icon} */
  function mark(r) {
    const state = r.reason ?? r.state;
    if (state === 'unknown') return '?';
    if (state === 'timeout' || state === 'aborted') return '◷';
    if (state === 'cancelled' || state === 'stopped') return '○';
    if (r.error || r.exitCode || r.signal || state === 'signal' || state === 'error' || String(state).endsWith('_error'))
      return '✗';
    return '✓';
  }
  /** @param {Row} r */
  function status(r) {
    if (r.state === 'stopping') return r.reason === 'timeout' ? 'timed out · stopping' : 'stopping';
    switch (r.reason || r.state) {
      case 'exit': return label(`exit ${r.exitCode}`);
      case 'unknown': return 'outcome unknown';
      case 'completed': return r.limit === 'time' ? 'completed after time warning' : 'completed';
      case 'draining': return 'finishing';
      case 'start_error': return 'failed to start';
      case 'script_error': return 'script failed';
      case 'cleanup_error': return 'cleanup failed';
      case 'signal': return 'ended by signal';
      case 'stopped':
      case 'cancelled': return r.stopReason === 'user' ? 'stopped by user' : r.stopReason === 'supervisor' ? 'stopped by supervisor' : 'stopped';
      case 'timeout': return 'timed out';
      case 'aborted': return r.limit === 'time' ? 'timed out' : 'aborted';
      default: return label(r.reason || r.state).replaceAll('_', ' ');
    }
  }
  /** @param {Row} r */
  function outcome(r) {
    return [
      label(r.name || r.label) || shortId(r.id) || label(r.kind || r.id),
      status(r),
      r.runningChildren && `${r.runningChildren} still running`,
      r.pendingMessages && `${r.pendingMessages} unread`,
      label(r.signal),
      r.settling && 'cleanup pending',
      r.outputFileError && 'output file error',
      r.outputIncomplete && 'output incomplete',
      r.truncated && (r.reason || r.kind === 'bash' || r.kind === 'javascript'
        ? 'Output shortened · see /jobs' : 'Answer omitted · see /agents'),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  /** @param {number} count */
  const errorCount = count => `${count} with errors`;

  // An error recording usage after success doesn't mean the task failed.
  /** @param {Theme} theme @param {string[]} parts @param {Row} r */
  function oneError(theme, parts, r) {
    const fallback = single(header(theme, '✗', parts.join(' · ')));
    const name = label(r.name || r.label);
    const state = r.reason ?? r.state;
    if (!name) return fallback;
    let what;
    if (state === 'exit' && typeof r.exitCode === 'number' && r.exitCode) what = `failed (${status(r)})`;
    else if (state === 'error') what = 'failed';
    else if (['start_error', 'script_error', 'cleanup_error', 'signal'].includes(String(state))) what = status(r);
    else return fallback;
    const lines = [header(theme, '✗', parts.with(parts.indexOf(errorCount(1)), `${name} ${what}`).join(' · '))];
    const needed = visibleWidth(lines[0]);
    return {
      invalidate: fallback.invalidate,
      render: (/** @type {number} */ width) => width >= needed ? lines : fallback.render(width),
    };
  }
  /** @param {Row} r */
  function details(r) {
    return [
      r.id && `ID: ${label(r.id)}`,
      r.invocation && `run ${r.invocation}`,
      r.notice === 'enabled' ? 'notice on completion' : r.notice && `notice ${label(r.notice)}`,
      r.bytes != null && `${r.bytes} B`,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  /** @param {Row} [r] */
  function earlier(r) {
    const answers = /** @type {string[] | undefined} */ (r?.earlierAnswers);
    return answers?.map((text, i) => `Earlier answer ${i + 1}: ${preview(text)}`).join('\n');
  }
  /** @param {Row} m @param {boolean} expanded @param {Theme} theme @param {string} [sender] @param {number} [index] */
  function message(m, expanded, theme, sender, index = 0) {
    const r = /** @type {Row | undefined} */ (m.completion);
    const from = label(m.from);
    const toggle = index ? null : expanded; // A batch opens as one card.
    const who = label(sender) || shortId(from) || from;
    const missed = /** @type {Row | undefined} */ (m.undelivered);
    const title = missed ? header(theme, '✗', `Message not delivered · ${who} ${missed.reason === 'stopped' ? 'stopped' : 'unavailable'}`, toggle)
      : r ? header(theme, mark(r), outcome(r), toggle) : header(theme, '↳', `From ${who}`, toggle);
    if (!expanded) return title;
    return [
      title,
      theme.fg('dim', details({ id: from, invocation: m.invocation })),
      typeof missed?.timestamp === 'number' && `Sent: ${new Date(missed.timestamp).toLocaleString()}`,
      plain(m.input ?? r?.result ?? r?.output),
      plain(r?.error),
      plain(r?.outputFileError),
      earlier(r),
    ]
      .filter(Boolean)
      .join('\n');
  }
  /** @typedef {{ content: string; names?: (string | undefined)[] }} Mail */
  /** @param {Mail} mail @param {boolean} expanded @param {Theme} theme */
  function mailCard({ content, names }, expanded, theme) {
    try {
      const rows = content.split('\n').map(line => JSON.parse(line));
      if (expanded) return new Text(rows.map((row, i) => message(row, true, theme, names?.[i], i)).join('\n\n'), 0, 0);
      if (rows.length === 1) {
        const [row] = rows;
        if (row.completion || row.undelivered) return single(message(row, false, theme));
        return single(header(theme, '↳', `From ${label(names?.[0]) || shortId(row.from) || label(row.from)}: ${label(row.input)}`));
      }
      const failures = rows.filter(row => mark(row.completion ?? {}) === '✗');
      const senders = names && [...new Set(names.map(label).filter(Boolean))].join(', ');
      const parts = [`${rows.length} messages`];
      const missed = rows.filter(row => row.undelivered).length;
      if (missed) parts.push(`${missed} not delivered`);
      if (failures.length) parts.push(errorCount(failures.length));
      if (senders) parts.push(senders);
      if (failures.length === 1) return oneError(theme, parts, failures[0].completion);
      return single(header(theme, failures.length || missed ? '✗' : '↳', parts.join(' · ')));
    } catch {
      return single(theme.fg('dim', label(content)));
    }
  }
  /** @param {ExtensionAPI} pi @param {string} type @param {(key?: string) => Mail} pending */
  function renderMail(pi, type, pending) {
    pi.registerMessageRenderer?.(type, (m, options, theme) => display.notice(m, options.expanded, expanded => {
      const data = /** @type {{ key?: string; names?: Mail['names'] } | undefined} */ (m.details);
      return mailCard(m.content ? { content: String(m.content), names: data?.names } : pending(data?.key), expanded, theme);
    }));
  }

  /** @param {Row} value @param {boolean} poll @param {boolean} expanded @param {Theme} theme @param {string} [sender] */
  function collected(value, poll, expanded, theme, sender) {
    if (value.message) return message(/** @type {Row} */ (value.message), expanded, theme, sender);
    if (value.event === 'closed') return header(theme, '○', value.pendingResume ? 'Sender needs to resume' : 'Sender unavailable', expanded);
    const rows = /** @type {Row[]} */ (value.results ?? []);
    const timeout = value.event === 'timeout';
    /** @type {string[]} */ const parts = timeout && !poll ? ['Wait timed out'] : [];
    /** @type {Icon} */ let icon = timeout && !poll ? '◷' : timeout || !rows.length ? '○' : '✓';
    /** @type {Row | undefined} */ let failure;
    if (rows.length === 1) {
      parts.push(outcome(rows[0]));
      if (!timeout) icon = mark(rows[0]);
    } else if (rows.length) {
      let done = 0,
        failed = 0,
        unknown = 0,
        stopped = 0;
      for (const r of rows) {
        // A bounded stop can have a final receipt while late cleanup is still running.
        if (r.settling && r.completedAt == null) continue;
        if (['starting', 'running', 'queued', 'stopping', 'draining'].includes(String(r.state))) continue;
        if (r.state === 'unknown') { unknown++; continue; }
        done++;
        const symbol = mark(r);
        if (symbol === '✗') { failed++; failure = failed === 1 ? r : undefined; }
        else if (symbol !== '✓') stopped++;
      }
      parts.push(`${done}/${rows.length} finished`);
      if (failed) {
        parts.push(errorCount(failed));
        icon = '✗';
      }
      if (unknown) {
        parts.push(`${unknown} unknown`);
        if (icon === '✓') icon = '?';
      }
      if (stopped) {
        parts.push(`${stopped} stopped`);
        if (icon === '✓') icon = '○';
      }
    } else if (value.count) parts.push(`${value.count} processes`);
    if (value.truncated) parts.push('summary only');
    if (failure && !expanded) return oneError(theme, parts, failure);
    const title = header(theme, icon, parts.join(' · ') || 'No message yet', expanded);
    if (!expanded) return title;
    // Reserve room for later outcomes before a verbose job takes the whole
    // preview. Logs end with diagnostics; agent answers start with the answer.
    let answers = '', room = 4096, needed = 0;
    /** @type {string[]} */ const lines = [];
    /** @type {{ index: number, log: boolean }[]} */ const previews = [];
    /** @param {unknown} value @param {boolean} [log] */
    function add(value, log = false) {
      if (!value || typeof value !== 'string') return;
      // Job output is already byte-capped. Strip codes before taking its tail;
      // an answer can be arbitrarily long, so only inspect its prefix.
      const cut = !log && value.length > 4096;
      let text = cut ? value.slice(0, 4096) : value;
      if (text.includes('\x1b')) {
        // Don't expose a cut hyperlink target or let an escape in one field
        // swallow later results when the joined preview is sanitized.
        text = tui.stripTerminalSequences(text);
        if (cut) text = text.replace(/\x1b(?:[\]P^_X][^]*|\[[0-?]*)?$/u, '');
        text = text.replaceAll('\x1b', ' ');
      }
      if (cut) text += '…';
      if (!text) return;
      room--; // newline
      needed += text.length;
      previews.push({ index: lines.length, log });
      lines.push(text);
    }
    for (const r of rows) {
      if (r.earlierAnswers) answers += '\n\n' + (rows.length > 1 ? details(r) + '\n' : '') + earlier(r);
      if (room < 0) continue;
      const head = [rows.length > 1 && '\n' + outcome(r), details(r), r.outputFile && 'Log: ' + preview(r.outputFile)]
        .filter(Boolean).join('\n');
      room -= head.length + 1;
      lines.push(head);
      add(r.error);
      add(r.outputFileError);
      add(r.result);
      add(r.output, true);
    }
    // Fit short bodies first so they leave their unused space to longer ones.
    if (needed > room) {
      previews.sort((a, b) => lines[a.index].length - lines[b.index].length);
      for (const [i, { index, log }] of previews.entries()) {
        const n = Math.max(1, Math.floor(room / (previews.length - i)));
        const text = lines[index];
        if (text.length > n) lines[index] = log ? '…' + text.slice(text.length - n + 1) : text.slice(0, n - 1) + '…';
        room -= lines[index].length;
      }
    }
    const body = lines.length ? '\n' + lines.join('\n') : '';
    return title + preview(body || (value.details ? '\n' + value.details : '')) + answers;
  }

  // A rejection can echo a multiline prompt before the validation marker.
  // Recognize it before taking a bounded preview of an ordinary diagnostic.
  /** @param {string} text */
  function failure(text) {
    if (/^(Validation failed for tool |Invalid arguments for tool )/.test(text)) return 'Invalid tool input';
    if (/^(Rejected\b|Failed:)/.test(text) || / failed validation$/m.test(text)) return '';
    return label(text.slice(0, 256).split(/[\r\n]/, 1)[0]);
  }

  // Clip the title first so the clock stays visible. Reuse unchanged Pi scrollback rows.
  /** @param {string} title @param {() => string} suffix */
  function timed(title, suffix) {
    /** @type {{ width: number; time: string; lines: string[] } | undefined} */ let cache;
    return {
      invalidate() { cache = undefined; },
      render(/** @type {number} */ width) {
        const time = suffix();
        if (cache?.width === width && cache.time === time) return cache.lines;
        const prefix = truncateToWidth(title, width - visibleWidth(time), '…');
        const lines = [prefix + truncateToWidth(time, width, '…')];
        cache = { width, time, lines };
        return lines;
      },
    };
  }

  // Pi scrollback and replay carry text, not structuredContent. Decode once per
  // result, and never repaint a long answer or a task prompt in a collapsed row.
  /**
   * @param {'agent_run' | 'job_run' | 'wait' | 'send' | 'stop'} name
   * @param {(id: string) => string | undefined} [resolve]
   * @returns {ToolRenderers}
   */
  function processCard(name, resolve) {
    const title = { agent_run: 'Agent', job_run: 'Job', wait: 'Wait', send: 'Send', stop: 'Stop' }[name];
    return {
      renderShell: 'self',
      renderCall(input, theme, ctx) {
        const args = /** @type {Row} */ (input ?? {});
        const expanded = ctx.expanded &&
          new Text(
            [
              theme.fg('toolTitle', name),
              ...Object.entries(args).map(([k, v]) => theme.fg('dim', label(k) + ': ') + preview(String(v))),
            ].join('\n'),
            0,
            0
          );
        if (name === 'wait' && ctx.isPartial && ctx.executionStarted) {
          // Pi repaints the component for its spinner. Resolve once, not on each frame or replay.
          const state = ctx.state;
          if (!state.waiting) {
            const ids = [args.completionOf ?? args.messageFrom].flat();
            const targets = ids.map(id => typeof id === 'string' && (label(resolve?.(id)) || shortId(id) || label(id)))
              .filter(Boolean).join(', ');
            state.waiting = !targets ? 'Waiting for a message or completion'
              : args.messageFrom ? `Waiting to hear from ${targets}`
              : ids.length === 1 ? `Waiting for ${targets} to finish`
              : `Waiting for ${args.mode === 'any' ? 'the first of' : 'all'} ${ids.length} · ${targets}`;
          }
          const prefix = theme.fg('dim', '… ') + state.waiting;
          const timeout = Number(args.timeout_ms);
          if (timeout > 0) state.deadline ??= Date.now() + timeout;
          const row = state.deadline
            ? timed(prefix, () => ` · ${elapsed(Math.ceil((state.deadline - Date.now()) / 1000) * 1000)} left`)
            : single(prefix);
          if (!expanded) return row;
          const stack = new Container();
          stack.addChild(row);
          stack.addChild(expanded);
          return stack;
        }
        if (expanded) return expanded;
        if (!ctx.isPartial) return empty;
        return single(theme.fg('dim', '… ') + (label(args.label ?? args.description) || title));
      },
      renderResult(result, { expanded, isPartial }, theme, ctx) {
        if (isPartial) return empty;
        const block = result.content[0];
        const text = block?.type === 'text' ? block.text : '';
        const args = /** @type {Row} */ (ctx.args ?? {});
        const state = ctx.state;
        // Pi keeps the same theme proxy when the palette changes.
        const palette = theme.colors;
        if (
          ctx.lastComponent &&
          state?.component === ctx.lastComponent &&
          state.text === text &&
          state.palette === palette &&
          state.expanded === expanded
        )
          return ctx.lastComponent;
        let summary, limit = '';
        if (!ctx.isError)
          try {
            const value = JSON.parse(text);
            const target = result.details?.name;
            if (name === 'wait') summary = collected(value, Number(args.timeout_ms) === 0, expanded, theme, target);
            else {
              const launch = name === 'agent_run' || name === 'job_run';
              const agent = name === 'agent_run';
              const who = agent && label(target ?? args.name);
              const role = agent && label(result.details?.profile ?? (args.resume ? '' : args.subagent_type));
              const task = agent ? label(args.description) : label(args.label) || shortId(value.id) || title;
              const queued = agent && value.state === 'queued';
              const note = name === 'agent_run' ? args.notify === false && 'no completion notice' : args.notify && 'notify when done';
              const ms = Number(args.timeoutSeconds) * 1000;
              if (launch && ms) limit = theme.fg('muted', ` · ${elapsed(ms)} limit`);
              const line = launch
                ? [who, role && (!who || role.toLowerCase() !== who.toLowerCase()) && role, queued && 'queued at launch',
                  task !== who && task !== role && task, note, args.stdin && 'input open', args.resume && `run ${value.invocation}`]
                  .filter(Boolean).join(' · ') || title
                : `${name === 'stop' ? 'Stop requested' : args.input === null ? 'Input closed' : value.pendingResume ? 'Queued until resume' : 'Sent'} · ${label(target) || shortId(value.id) || label(value.id)}`;
              summary = header(theme, launch ? '↗' : '✓', line, expanded) + (expanded ? limit + '\n' + details(value) : '');
              if (expanded && queued && Number.isSafeInteger(value.freeSlots) && Number.isSafeInteger(value.slotLimit))
                summary += `\nWorker slots free at launch: ${value.freeSlots} of ${value.slotLimit}`;
            }
          } catch {
            /* Older or malformed results remain readable on expansion. */
          }
        if (name === 'wait' && ctx.isError && text === 'Wait interrupted by user steering.')
          return single(header(theme, '○', 'Your input interrupted the wait', expanded));
        if (!summary) {
          const reason = ctx.isError && !expanded && failure(text);
          summary = header(theme, '✗', [title + ' failed', reason].filter(Boolean).join(' · '), expanded);
          if (expanded) summary += '\n' + preview(text);
        }
        const component = typeof summary !== 'string' ? summary : expanded ? new Text(summary, 0, 0)
          : limit ? timed(summary, () => limit) : single(summary);
        if (state) Object.assign(state, { component, text, palette, expanded });
        return component;
      },
    };
  }

  return { processCard, renderMail };
};
