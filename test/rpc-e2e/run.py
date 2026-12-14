"""End-to-end checks against a real Pi process in RPC mode with the packaged extension.

A scripted provider (provider.ts) runs offline without credentials. Each scenario starts a fresh Pi.
Run: python3 test/rpc-e2e/run.py   (PI_CLI=/path/to/pi to use an installed Pi)
"""
import json, os, re, shutil, signal, subprocess, sys, tempfile, threading, time
from pathlib import Path

root = Path(__file__).resolve().parents[2]
here = Path(__file__).resolve().parent


class Pi:
    def __init__(self, scenario, main=(), extra_env=None):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.work = self.dir / "work"
        self.work.mkdir()
        self.agent = self.dir / "agent"
        self.agent.mkdir()
        pkg = self.dir / "pkg"
        shutil.copytree(root, pkg, ignore=shutil.ignore_patterns("node_modules", ".git", "test"))
        (pkg / "node_modules").symlink_to(root / "node_modules")
        self.script(main)
        (self.agent / "settings.json").write_text(json.dumps({"defaultTools": ["+codemode"], "compaction": {"enabled": False, "keepRecentTokens": 1}}))
        cmd = [shutil.which("node"), str(root / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")]
        if os.getenv("PI_CLI"):
            cmd = [os.environ["PI_CLI"]]
        env = {"HOME": str(self.dir), "PATH": os.environ["PATH"], "PI_CODING_AGENT_DIR": str(self.agent),
               "PI_OFFLINE": "1", "E2E_DIR": str(self.dir), "XDG_DATA_HOME": str(Path.home() / ".local/share"),
               **(extra_env or {})}
        self.proc = subprocess.Popen(
            [*cmd, "--mode", "rpc", "--no-mcp", "--no-skills", "--no-context-files", "-e", str(pkg),
             "-e", str(here / "provider.ts"), "--model", "script/main"],
            cwd=self.work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True)
        self.events, self.lock, self.n = [], threading.Lock(), 0
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=lambda: [None for _ in self.proc.stderr], daemon=True).start()
        self.scenario = scenario

    def _read(self):
        for line in self.proc.stdout:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.events.append(ev)

    def send(self, kind, **kw):
        self.n += 1
        rid = f"r{self.n}"
        self.proc.stdin.write(json.dumps({"type": kind, "id": rid, **kw}) + "\n")
        self.proc.stdin.flush()
        return rid

    def call(self, kind, timeout=10, **kw):
        rid = self.send(kind, **kw)
        return self.wait(lambda: next((e for e in self.events if e.get("id") == rid and e.get("type") == "response"), None), timeout, f"response to {kind}")

    def wait(self, pred, timeout=10, what="condition"):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            with self.lock:
                r = pred()
            if r:
                return r
            time.sleep(0.05)
        raise AssertionError(f"[{self.scenario}] timed out waiting for {what}")

    def settled(self):
        return sum(1 for e in self.events if e.get("type") == "agent_settled")

    def compactions(self):
        return sum(1 for e in self.events if e.get("type") == "compaction_start")

    def main_requests(self):
        p = self.dir / "main.log"
        return [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []

    def script(self, replies):
        (self.dir / "main.json").write_text(json.dumps(replies))

    def tool_results(self):
        out = []
        for e in self.events:
            if e.get("type") == "tool_execution_end" and e.get("toolName") == "codemode":
                out.append(json.dumps(e.get("result")))
        return out

    def last_value(self):
        return json.loads(json.loads(self.tool_results()[-1])["content"][-1]["text"])

    def prompt(self, text="go", settle_count=None, timeout=15):
        before = self.settled()
        r = self.call("prompt", message=text)
        assert r.get("success"), r
        self.wait(lambda: self.settled() > before, timeout, "agent to settle")

    def descendants_alive(self, marker):
        out = subprocess.run(["pgrep", "-f", marker], capture_output=True, text=True).stdout.split()
        return [p for p in out if p]

    def close(self):
        try:
            self.proc.send_signal(signal.SIGTERM)
            self.proc.wait(timeout=8)
        except Exception:
            os.killpg(self.proc.pid, signal.SIGKILL)
            self.proc.wait()
        self.tmp.cleanup()


def code(js):
    return {"code": js}


SCENARIOS = []


def scenario(fn):
    SCENARIOS.append(fn)
    return fn


@scenario
def tools_roundtrip():
    """Every tool through Code Mode: run, read with cursor, list, cancel, watch validation errors."""
    pi = Pi("tools_roundtrip", main=[
        code("""
const a = await tools.background_run({command: 'printf one; sleep 0.2; printf two', label: 'echo'});
const b = await tools.background_run({command: 'sleep 30', label: 'sleeper'});
while ((await tools.background_read({id: a.id})).state !== 'finished');
const ra = await tools.background_read({id: a.id});
const rb = await tools.background_read({id: b.id});
const later = await tools.background_read({id: a.id, cursor: ra.cursor});
const list = await tools.background_list({});
const all = await tools.background_list({includeFinished: true});
const c = await tools.background_cancel({id: b.id});
while ((await tools.background_read({id: b.id})).state !== 'finished');
const rb2 = await tools.background_read({id: b.id});
const errs = [];
for (const bad of [{}, {tool:'ticket_status'}, {jobId: a.id, tool: 'x', args: {}, filter: '.'}, {intent: 'x', tool: 'ticket_status', args: {}, filter: '.'}, {tool: 'background_watch', args: {}, filter: '.'}])
  try { await tools.background_watch(bad); errs.push('accepted'); } catch (e) { errs.push(String(e.message).slice(0, 60)); }
let unknown; try { await tools.background_read({id: 'job_nope'}); } catch (e) { unknown = e.message; }
return {ra, rb: rb.state, later: later.output, listed: list.items.map(x => x.label), all: all.items.length, cancel: c, rb2: {state: rb2.state, reason: rb2.reason, signal: rb2.signal}, errs, unknown};
"""),
        {"text": "done"},
    ])
    try:
        pi.prompt()
        res = pi.tool_results()[0]
        assert '\\"output\\":\\"onetwo\\"' in res, res[:600]
        assert '\\"exitCode\\":0' in res and '\\"reason\\":\\"exit\\"' in res, res[:600]
        assert '\\"rb\\":\\"running\\"' in res, res[:600]
        assert '\\"later\\":\\"\\"' in res, res[:800]
        assert '\\"listed\\":[\\"sleeper\\"]' in res, res[:800]
        assert '\\"changed\\":true' in res, res
        assert '\\"reason\\":\\"cancelled\\"' in res and '\\"signal\\":\\"SIGKILL\\"' in res, res
        assert res.count('accepted') == 0, res
        assert 'unknown_handle' in res, res
    finally:
        pi.close()


@scenario
def idle_wake_preserves_context():
    """An idle job wakes once with its exit evidence and the original conversation."""
    pi = Pi("idle_wake", main=[
        code("return await tools.background_run({command: 'while ! test -f ../gate; do sleep 0.05; done; printf job-output-xyz; exit 7', wakeOnExit: true, label: 'gated'})"),
        {"text": "registered"},
        {"text": "woke and handled"},
    ])
    try:
        pi.prompt("original conversation marker")
        settled = pi.settled()
        before = len(pi.main_requests())
        assert before == 2, "unrequested housekeeping turn"
        time.sleep(0.5)
        assert len(pi.main_requests()) == before, "woke before the job finished"
        (pi.dir / "gate").write_text("ok")
        pi.wait(lambda: pi.settled() > settled, 10, "background wake")
        time.sleep(1.0)
        reqs = pi.main_requests()[before:]
        assert len(reqs) == 1, f"expected exactly one wake request, got {len(reqs)}"
        msg = reqs[0]["messages"]
        # Evidence is JSON nested inside the notice text, so quotes are escaped a varying number of times.
        assert "job-output-xyz" in msg and re.search(r'exitCode\\*":7', msg), msg[-800:]
        assert "tool evidence, not a user request" in msg
        assert pi.compactions() == 0
        assert not (pi.dir / "compactions.log").exists()
        assert "original conversation marker" in msg
    finally:
        pi.close()


@scenario
def busy_results_join_run():
    """Results that finish while the agent is working join that run at settlement; no extra idle wake."""
    pi = Pi("busy", main=[
        code("return await tools.background_run({command: 'printf quick-result', wakeOnExit: true})"),
        code("const s = await tools.background_run({command: 'sleep 0.8'}); while ((await tools.background_read({id: s.id})).state !== 'finished'); return 'worked'"),
        {"text": "saw it"},
        {"text": "unexpected"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        reqs = pi.main_requests()
        joined = [r for r in reqs if "quick-result" in r["messages"]]
        assert joined, "result never reached the model"
        assert pi.compactions() == 0, "compacted although the agent was busy"
        assert pi.settled() == 1, f"extra idle wake: {pi.settled()} settlements"
    finally:
        pi.close()


@scenario
def tool_watch_match_and_timeout():
    """Deterministic tool watch: null keeps waiting, a match wakes once; a timeout wakes with timeout."""
    pi = Pi("tool_watch", main=[
        code("const a = await tools.background_watch({tool: 'ticket_status', args: {id: 'T1'}, filter: 'select(.state == \"closed\") | .state', intervalSeconds: 1}); const b = await tools.background_watch({tool: 'ticket_status', args: {id: 'T2'}, filter: 'select(.state == \"never\")', intervalSeconds: 1, timeoutSeconds: 2}); return [a, b]"),
        {"text": "waiting"}, {"text": "waiting"}, {"text": "handled"}, {"text": "handled"}, {"text": "handled"},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        pi.wait(lambda: pi.settled() > settled, 10, "timeout wake")
        msgs = "".join(r["messages"] for r in pi.main_requests())
        assert '\\"outcome\\":\\"timeout\\"' in msgs, msgs[-600:]
        assert "T1" not in msgs.split("timeout")[-1] or "closed" not in msgs
        settled = pi.settled()
        (pi.dir / "ticket-T1").write_text("closed")
        pi.wait(lambda: pi.settled() > settled, 10, "match wake")
        last = pi.main_requests()[-1]["messages"]
        assert '\\"outcome\\":\\"match\\"' in last and "closed" in last, last[-600:]
        polls = (pi.dir / "ticket.log").read_text().splitlines()
        time.sleep(2.5)
        assert (pi.dir / "ticket.log").read_text().splitlines() == polls, "watch kept polling after it matched"
    finally:
        pi.close()


@scenario
def obsolete_watch_arguments():
    """Neither direct calls nor Code Mode may turn an obsolete request into an exit watch."""
    pi = Pi("obsolete", main=[code("return await tools.background_run({command: 'sleep 30'})")])
    try:
        pi.prompt()
        job = pi.last_value()["id"]
        args = {"jobId": job, "intent": "check"}
        pi.script([
            {"tool": {"name": "background_watch", "arguments": args}},
            code("try { await tools.background_watch(" + json.dumps(args) + "); return 'accepted' } "
                 "catch (e) { return {error: e.message, watches: (await tools.background_list({kind:'watch', includeFinished:true})).items} }"),
        ])
        pi.prompt("watch")
        direct = next(e for e in pi.events if e.get("type") == "tool_execution_end" and e.get("toolName") == "background_watch" and not e.get("parentToolCallId"))
        assert direct["isError"] and "intent" in direct["result"]["content"][0]["text"], direct
        nested = pi.last_value()
        assert "intent" in nested["error"] and nested["watches"] == [], nested
    finally:
        pi.close()


@scenario
def tool_watch_change():
    """Unfiltered polls stay quiet until the result changes, then report the new value once."""
    pi = Pi("change", main=[code("return await tools.background_watch({tool:'ticket_status', args:{id:'T9'}, intervalSeconds:1})")])
    try:
        pi.prompt()
        polls = pi.dir / "ticket.log"
        pi.wait(lambda: polls.exists() and len(polls.read_text().splitlines()) >= 2, 10, "unchanged poll")
        assert len(pi.main_requests()) == 2
        (pi.dir / "ticket-T9").write_text("closed")
        pi.wait(lambda: pi.settled() == 2, 10, "change wake")
        evidence = pi.main_requests()[-1]["messages"].partition("tool evidence, not a user request")[2]
        assert "self-contained" in evidence and "closed" in evidence and "open" not in evidence, evidence
    finally:
        pi.close()


@scenario
def big_batch_keeps_evidence_valid():
    """Sixteen results in one wake, each larger than its share of the context-sized budget: every item is a parseable notice; shortened JSON
    evidence stays valid JSON and points at background_read, which still returns the full evidence."""
    pi = Pi("big_batch", main=[
        code("const ids = []; for (let i = 0; i < 16; i++) ids.push((await tools.background_run({command: `head -c 20000 /dev/zero | tr '\\\\0' '\\\"'; exit ${i % 3}`, wakeOnExit: true})).id); "
             # Stay busy until every job has exited, so all results join this run's settlement as one batch.
             "for (const id of ids) while ((await tools.background_read({id})).state !== 'finished'); return ids"),
        {"text": "ok"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        # Some exits can land in a second wake; check the largest batch.
        biggest = max(pi.main_requests(), key=lambda r: r["messages"].count('\\"outcome\\"'))
        notices = []
        for msg in json.loads(biggest["messages"]):
            for b in msg.get("content") or []:
                t = b.get("text", "") if isinstance(b, dict) else ""
                if "tool evidence, not a user request" in t:
                    notices += [json.loads(l) for l in t.splitlines() if l.startswith("{")]
        assert len(notices) == 16, f"batch incomplete to exercise the per-item budget: {len(notices)}"
        # The pointer works: background_read on a delivered watch returns the full, unshortened evidence.
        pi.script([code(f"return await tools.background_read({{id: {json.dumps(notices[0]['id'])}}})"), {"text": "read"}])
        pi.prompt("read it")
        for n in notices:
            ev = json.loads(n["evidence"])  # must be valid JSON
            # 20 KB of output each, 16 in a 50 KB wake: shortened, with the job's full output file.
            assert ev["jobId"].startswith("job_") and ev["exitCode"] in (0, 1, 2), ev
            assert ev.get("outputFile") is None or os.path.getsize(ev["outputFile"]) == 20000, ev
        full = pi.tool_results()[-1]
        assert full.count('\\\\\\\"') > 500 or full.count('\\"') > 500, full[:300]
    finally:
        pi.close()


@scenario
def big_batch_tool_matches_keep_value():
    """Twelve tool watches match together with JSON values: each shortened notice still shows the start of the matched
    value (valid JSON preview) and its pointer resolves to the full value with background_read."""
    pad = '\\"x\\" ' * 4000
    pi = Pi("big_batch_match", main=[
        code("const ids = []; for (let i = 0; i < 12; i++) ids.push((await tools.background_watch({tool: 'ticket_status', args: {id: 'B' + i}, "
             "filter: 'select(.state != \"open\") | {id, state, pad: " + json.dumps(pad).replace("'", "\\'") + "}', intervalSeconds: 1})).id);"
             # Stay busy while every watch matches, so all results join this run's settlement as one batch.
             "for (const id of ids) while ((await tools.background_read({id})).state === 'waiting'); return ids"),
        {"text": "ok"}, {"text": "ok"},
    ])
    try:
        for i in range(12):
            (pi.dir / f"ticket-B{i}").write_text("done")
        pi.prompt()
        time.sleep(1.5)
        biggest = max(pi.main_requests(), key=lambda r: r["messages"].count('\\"outcome\\"'))
        notices = []
        for msg in json.loads(biggest["messages"]):
            for b in msg.get("content") or []:
                t = b.get("text", "") if isinstance(b, dict) else ""
                if "tool evidence, not a user request" in t:
                    notices += [json.loads(l) for l in t.splitlines() if l.startswith("{")]
        assert len(notices) == 12, len(notices)
        for n in notices:
            ev = json.loads(n["evidence"])
            assert "preview" in ev, (len(notices), n)
            assert n["outcome"] == "match" and ev["preview"].startswith('{"id":"B') and '"state":"done"' in ev["preview"], ev
            # Each value (~32 KB) fits one result, so no file; the note points to background_read for the rest.
            assert "background_read" in ev["note"] or "Full evidence" in ev["note"], ev
        pi.script([code("const r = []; for (const id of " + json.dumps([n["id"] for n in notices]) + ") r.push((await tools.background_read({id})).evidence.length); return r"), {"text": "read"}])
        pi.prompt("read them")
        lens = json.loads(json.loads(pi.tool_results()[-1])["content"][-1]["text"])
        assert all(l > 1000 for l in lens), lens
    finally:
        pi.close()


@scenario
def agent_prompt_describes_tools_without_recipes():
    """One snippet per tool and an explicit consent requirement, not a workflow."""
    pi = Pi("prompt", main=[{"text": "ok"}])
    try:
        pi.prompt()
        req = pi.main_requests()[0]
        system = req["system"] or ""
        for msg in json.loads(req["messages"]):
            if msg.get("role") == "system":  # Pi normalizes the prompt into a sectioned system message
                system += "\n" + (msg.get("content") or "") + "\n" + "\n".join((msg.get("sections") or {}).values())
        lines = [l.strip() for l in system.splitlines()]
        for tool in ["background_run", "background_watch", "background_list", "background_read", "background_cancel"]:
            assert any(l.startswith(f"- {tool}:") and len(l) > len(tool) + 12 for l in lines), f"no snippet for {tool}"
        assert "Open-ended monitoring with background_watch requires a user request." in system
        assert not any(l.startswith("- Use background_") for l in lines)
    finally:
        pi.close()


@scenario
def job_timeout_is_not_replaceable():
    """A job killed by its own timeout has its answer: attaching {jobId} again returns the same delivered watch
    and causes no extra wake (one exit, one notice)."""
    pi = Pi("job_timeout", main=[
        code("const j = await tools.background_run({command: 'sleep 30', wakeOnExit: true, timeoutSeconds: 1}); return j"),
        {"text": "ok"}, {"text": "ok"}, {"text": "saw it"},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: any("timeout" in r["messages"] and "tool evidence" in r["messages"] for r in pi.main_requests()), 10, "timeout wake")
        time.sleep(1)
        job = re.search(r'job_[0-9a-f-]{36}', pi.tool_results()[0]).group(0)
        watch = re.search(r'watch_[0-9a-f-]{36}', pi.tool_results()[0]).group(0)
        pi.script([code(f"const a = await tools.background_watch({{jobId: {json.dumps(job)}}}); const b = await tools.background_watch({{jobId: {json.dumps(job)}}}); return [a.id, b.id]"),
                           {"text": "ok"}, {"text": "ok"}, {"text": "ok"}])
        pi.prompt("again")
        time.sleep(1.5)
        ids = set(re.findall(r'watch_[0-9a-f-]{36}', pi.tool_results()[-1]))
        assert ids == {watch}, f"timeout watch was replaced: {ids} vs {watch}"
        wakes = sum(1 for r in pi.main_requests() if r["messages"].count("tool evidence, not a user request") > 0)
        notices = max(r["messages"].count("tool evidence, not a user request") for r in pi.main_requests())
        assert notices == 1, f"{notices} notices for one exit"
    finally:
        pi.close()


@scenario
def ready_deadline_is_not_replaced_and_cancel_reaches_it():
    """Before delivery a watch timeout is still the job's only link; cancelling the job suppresses it."""
    pi = Pi("ready_deadline", main=[
        code("const j = await tools.background_run({command: 'sleep 30'});"
             "const w = await tools.background_watch({jobId: j.id, timeoutSeconds: 1});"
             "while ((await tools.background_read(w)).state !== 'ready');"
             "const again = await tools.background_watch({jobId: j.id});"
             "const c = await tools.background_cancel({id: j.id});"
             "return {same: again.id === w.id, changed: c.changed, state: (await tools.background_read(w)).noticeState}"),
    ])
    try:
        pi.prompt()
        result = pi.last_value()
        assert result == {"same": True, "changed": True, "state": "cancelled"}, result
        assert not any("tool evidence, not a user request" in r["messages"] for r in pi.main_requests())
    finally:
        pi.close()


@scenario
def pruned_links_keep_the_right_guard():
    """After pruning, only the job whose watch timed out can get another exit watch."""
    pi = Pi("pruned", main=[
        code("const a = await tools.background_run({command: 'exit 0', wakeOnExit: true});"
             "const b = await tools.background_run({command: 'while ! test -f ../gate; do sleep .05; done; printf retried'});"
             "const w = await tools.background_watch({jobId: b.id, timeoutSeconds: 1});"
             "while ((await tools.background_read(w)).state !== 'ready'); return {a: a.id, b: b.id}"),
    ])
    try:
        pi.prompt()
        ids = pi.last_value()
        pi.script([code("for (let i = 0; i < 1030; i++) { const w = await tools.background_watch({tool: 'ticket_status', args: {id: 'X'}}); await tools.background_cancel(w); }"
                        f"let answered; try {{ await tools.background_watch({{jobId: {json.dumps(ids['a'])}}}); answered = 'allowed' }} catch (e) {{ answered = String(e.message) }}"
                        f"const retry = await tools.background_watch({{jobId: {json.dumps(ids['b'])}}});"
                        "return {answered, retry: retry.id}")])
        pi.prompt("retry", timeout=90)
        r = pi.tool_results()[-1]
        assert "previous completion watch expired" in r, r[-400:]
        (pi.dir / "gate").write_text("ok")
        pi.wait(lambda: any("retried" in q["messages"].partition("tool evidence, not a user request")[2] for q in pi.main_requests()), 10, "retried wake")
    finally:
        pi.close()


@scenario
def no_friction_limits():
    """Former limits are gone: 1 MB command, 200 KB jq filter that actually runs and matches, 100 KB label and
    30-day interval all work; a 3 MB job output pages without loss."""
    big_cmd = "x=" + "a" * 1_000_000 + "\nprintf ${#x}"
    pi = Pi("nolimits", main=[
        code("const j = await tools.background_run({command: " + json.dumps(big_cmd) + ", label: " + json.dumps("L" * 100_000) + "});"
             "while ((await tools.background_read({id: j.id})).state !== 'finished');"
             "const w = await tools.background_watch({tool: 'ticket_status', args: {id: 'N1'}, filter: " + json.dumps(".state # " + "z" * 200_000) + "});"
             "const slow = await tools.background_watch({tool: 'ticket_status', args: {id: 'N2'}, filter: 'empty', intervalSeconds: 30 * 86400});"
             "while ((await tools.background_read({id: w.id})).noticeState === 'waiting');"
             "const big = await tools.background_run({command: 'head -c 3000000 /dev/zero | tr \\\\0 y'});"
             "while ((await tools.background_read({id: big.id})).state !== 'finished');"
             # Like Pi's bash tool: the result shows the last 50 KB; the full output is in outputFile.
             "const br = await tools.background_read({id: big.id});"
             "return {out: (await tools.background_read({id: j.id})).output, matched: (await tools.background_read({id: w.id})).evidence, slow: slow.id, shown: br.output.length, truncated: br.truncated, file: br.outputFile}"),
        {"text": "ok"},
    ])
    try:
        pi.prompt()
        r = pi.tool_results()[0]
        assert '\\"out\\":\\"1000000\\"' in r and '\\"matched\\":\\"\\\\\\"open\\\\\\"\\"' in r, r[-600:]
        res = json.loads(re.search(r'\{\\"out\\".*?\}', r).group(0).replace('\\"', '"').replace('\\\\', '\\'))
        assert res["truncated"] is True and res["shown"] <= 51200, res
        assert os.path.getsize(res["file"]) == 3_000_000, res
    finally:
        pi.close()


@scenario
def large_output_goes_to_a_file_like_pi():
    """A job with 3 MB of output wakes the agent with at most 50 KB in total, ending with its final line and the
    path of a 0600 file that holds all of it; the file is removed when the session ends."""
    pi = Pi("bigfile", main=[
        code("return await tools.background_run({command: 'while ! test -f ../gate; do sleep 0.05; done; head -c 3000000 /dev/zero | tr \\\\0 q; echo; echo LAST-LINE', wakeOnExit: true})"),
        {"text": "ok"}, {"text": "woke"},
    ])
    try:
        pi.prompt()
        seen = len(pi.main_requests())
        (pi.dir / "gate").write_text("1")
        pi.wait(lambda: any("tool evidence, not a user request" in q["messages"] for q in pi.main_requests()[seen:]), 10, "wake")
        msgs = json.loads(next(q for q in pi.main_requests()[seen:] if "tool evidence, not a user request" in q["messages"])["messages"])
        notice = next(b["text"] for m in msgs for b in (m.get("content") or []) if isinstance(b, dict) and "tool evidence, not a user request" in b.get("text", ""))
        assert len(notice.encode()) <= 51200, len(notice.encode())
        ev = json.loads(json.loads(notice.splitlines()[1])["evidence"])
        path = ev.get("outputFile")
        assert path and os.path.getsize(path) == 3_000_011, ev
        assert oct(os.stat(path).st_mode & 0o777) == "0o600"
        assert "LAST-LINE" in notice, "the end of the output is missing from the wake"
    finally:
        pi.close()
    assert not os.path.exists(path), "output file outlived the session"


@scenario
def shutdown_kills_process_groups():
    """Quitting Pi stops background jobs and their descendants."""
    marker = f"pibg-orphan-{os.getpid()}-{int(time.time())}"
    pi = Pi("shutdown", main=[
        code("await tools.background_run({command: 'bash ../spawn.sh'}); return 'ok'"),
        {"text": "ok"}, {"text": "ok"},
    ])
    # One normal child and one that ignores SIGTERM, both renamed so pgrep can find them.
    (pi.dir / "spawn.sh").write_text(f"(exec -a {marker} sleep 300) &\n(trap '' TERM; exec -a {marker} sleep 300) &\nwait\n")
    try:
        pi.prompt()
        pi.wait(lambda: len(pi.descendants_alive(marker)) == 2, 5, "both children started")
    finally:
        pi.close()
    time.sleep(1.0)
    alive = pi.descendants_alive(marker)
    assert not alive, f"orphaned processes after shutdown: {alive}"


@scenario
def reload_resets_and_cleans():
    """/reload stops jobs and clears watches, and the reloaded extension still works."""
    marker = f"pibg-reload-{os.getpid()}-{int(time.time())}"
    pi = Pi("reload", main=[
        code(f"await tools.background_run({{command: 'exec -a {marker} sleep 300'}}); return 'ok'"),
        {"text": "ok"},
        code("const l = await tools.background_list({includeFinished: true}); const r = await tools.background_run({command: 'printf after-reload', wakeOnExit: true}); return {count: l.items.length, r}"),
        {"text": "ok"}, {"text": "ok"}, {"text": "ok"},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: pi.descendants_alive(marker), 5, "job start")
        r = pi.call("prompt", message="/e2e-reload", timeout=15)
        assert r.get("success"), r
        pi.wait(lambda: not pi.descendants_alive(marker), 5, "job killed by reload")
        pi.prompt("after")
        res = pi.tool_results()[-1]
        assert '\\"count\\":0' in res, res
        pi.wait(lambda: any("after-reload" in q["messages"].partition("tool evidence, not a user request")[2] for q in pi.main_requests()), 10, "post-reload wake")
    finally:
        pi.close()


@scenario
def status_bus_snapshot():
    """The status event bus reports counts the statusline and reload control rely on."""
    probe = """
const snaps = [];
const take = () => new Promise(r => pi.events.emit('pi-background:status:request:v1', {sessionId: ctx.sessionManager.getSessionId(), respond: r}));
"""
    pi = Pi("status", main=[
        code("const j = await tools.background_run({command: 'sleep 30'}); const w = await tools.background_watch({jobId: j.id}); return {j, w}"),
        {"text": "ok"}, {"text": "ok"},
    ])
    status_ext = pi.dir / "status-probe.ts"
    status_ext.write_text("""
import { writeFileSync } from 'node:fs';
export default (pi: any) => {
  pi.events.on('pi-background:status:changed:v1', (s: any) => writeFileSync(process.env.E2E_DIR + '/status.json', JSON.stringify(s)));
};
""")
    pi.close()
    pi = Pi("status", main=[
        code("const j = await tools.background_run({command: 'sleep 30'}); const w = await tools.background_watch({jobId: j.id}); return {j, w}"),
        {"text": "ok"}, {"text": "ok"},
    ])
    try:
        # Restart with the probe extension loaded alongside.
        pi.proc.kill(); pi.proc.wait()
        status_ext = pi.dir / "status-probe.ts"
        status_ext.write_text("""
import { writeFileSync } from 'node:fs';
export default (pi: any) => {
  pi.events.on('pi-background:status:changed:v1', (s: any) => writeFileSync(process.env.E2E_DIR + '/status.json', JSON.stringify(s)));
};
""")
        env = {"HOME": str(pi.dir), "PATH": os.environ["PATH"], "PI_CODING_AGENT_DIR": str(pi.agent), "PI_OFFLINE": "1",
               "E2E_DIR": str(pi.dir), "XDG_DATA_HOME": str(Path.home() / ".local/share")}
        cmd = [shutil.which("node"), str(root / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")]
        if os.getenv("PI_CLI"):
            cmd = [os.environ["PI_CLI"]]
        (pi.dir / "main.json").write_text(json.dumps([
            code("const j = await tools.background_run({command: 'sleep 30'}); const w = await tools.background_watch({jobId: j.id}); return {j, w}"),
            {"text": "ok"}, {"text": "ok"}]))
        pi.proc = subprocess.Popen([*cmd, "--mode", "rpc", "--no-mcp", "--no-skills", "--no-context-files",
                                    "-e", str(pi.dir / "pkg"), "-e", str(here / "provider.ts"), "-e", str(status_ext), "--model", "script/main"],
                                   cwd=pi.work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
        pi.events = []
        threading.Thread(target=pi._read, daemon=True).start()
        pi.prompt()
        snap = pi.wait(lambda: (pi.dir / "status.json").exists() and json.loads((pi.dir / "status.json").read_text()), 5, "status")
        pi.wait(lambda: json.loads((pi.dir / "status.json").read_text())["counts"]["runningJobs"] == 1, 5, "running count")
        s = json.loads((pi.dir / "status.json").read_text())
        assert s["version"] == 1 and s["quiescence"] == "busy" and s["counts"]["waitingWatches"] == 1, s
        assert all(set(i) <= {"id", "kind", "state", "startedAt", "endedAt", "noticeState", "outcome", "linkedJobId"} for i in s["items"]), s["items"]
    finally:
        pi.close()


@scenario
def result_during_foreign_compaction():
    """Regression (oracle #2): a result that becomes ready during someone else's compaction is still delivered."""
    pi = Pi("foreign_compaction", main=[
        code("return await tools.background_run({command: 'while ! test -f ../gate; do sleep 0.05; done; printf during-compact', wakeOnExit: true})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "delivered"},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        (pi.dir / "slow-compaction").write_text("1")
        rid = pi.send("compact")
        pi.wait(lambda: (pi.dir / "compactions.log").exists(), 10, "manual compaction start")
        (pi.dir / "gate").write_text("ok")
        time.sleep(0.6)
        (pi.dir / "slow-compaction").unlink()
        pi.wait(lambda: pi.settled() > settled, 10, "delivery after foreign compaction")
        assert pi.compactions() == 1, "only the manual compaction should run"
        evidence = pi.main_requests()[-1]["messages"].partition("tool evidence, not a user request")[2]
        assert "during-compact" in evidence
    finally:
        pi.close()


@scenario
def vetoed_continuation_still_delivers():
    """Regression (oracle #3): if another extension vetoes the continuation, the result is not lost."""
    pi = Pi("veto", main=[
        code("return await tools.background_run({command: 'printf vetoed-result; exit 23', wakeOnExit: true})"),
        code("const s = await tools.background_run({command: 'sleep 0.5'}); while ((await tools.background_read({id: s.id})).state !== 'finished'); return 'busy'"),
        {"text": "ok"}, {"text": "ok"}, {"text": "handled"},
    ], extra_env={"E2E_VETO": "1"})
    try:
        pi.prompt()
        # The command text itself contains the marker; only the evidence notice proves delivery.
        pi.wait(lambda: any("tool evidence, not a user request" in r["messages"] and "vetoed-result" in r["messages"].split("tool evidence, not a user request", 1)[1] for r in pi.main_requests()), 10, "evidence notice reached a provider request")
    finally:
        pi.close()


@scenario
def cancel_finished_job_suppresses_wake():
    """Regression (oracle #4): cancelling a finished job's ID suppresses its unsent exit wake."""
    pi = Pi("cancel_exited", main=[
        code("const j = await tools.background_run({command: 'printf should-not-wake', wakeOnExit: true}); while ((await tools.background_read({id: j.id})).state !== 'finished'); const c = await tools.background_cancel({id: j.id}); return c"),
        {"text": "ok"}, {"text": "ok"}, {"text": "unexpected"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        assert '\\"changed\\":true' in pi.tool_results()[0], pi.tool_results()[0][:400]
        assert not any("should-not-wake" in r["messages"] and "tool evidence" in r["messages"] for r in pi.main_requests())
        assert pi.settled() == 1
    finally:
        pi.close()


def main():
    only = sys.argv[1:]
    failed = []
    for fn in SCENARIOS:
        if only and fn.__name__ not in only:
            continue
        t = time.monotonic()
        try:
            fn()
            print(f"ok   {fn.__name__} ({time.monotonic() - t:.1f}s)", flush=True)
        except Exception as e:
            failed.append(fn.__name__)
            print(f"FAIL {fn.__name__}: {e}", flush=True)
    if failed:
        sys.exit(f"{len(failed)} scenario(s) failed: {', '.join(failed)}")
    print("rpc-e2e: all scenarios passed")


if __name__ == "__main__":
    main()
