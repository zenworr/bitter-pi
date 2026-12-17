"""End-to-end checks against a real Pi process in RPC mode with the packaged extension.

A scripted provider (provider.ts) runs offline without credentials. Each scenario starts a fresh Pi.
Run: python3 test/jobs/rpc-e2e/run.py   (PI_CLI=/path/to/pi to use an installed Pi)
"""
import json, os, signal, subprocess, sys, tempfile, threading, time
from pathlib import Path

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parent))
from pi_fixture import jobs_cli


class Pi:
    def __init__(self, scenario, main=(), extra_env=None):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.work = self.dir / "work"
        self.work.mkdir()
        self.agent = self.dir / "agent"
        self.agent.mkdir()
        cmd, env = jobs_cli(self.dir)
        self.script(main)
        (self.agent / "settings.json").write_text(json.dumps({"defaultTools": ["+codemode"], "compaction": {"enabled": False, "keepRecentTokens": 1}}))
        env.update(E2E_DIR=str(self.dir), **(extra_env or {}))
        self.proc = subprocess.Popen(
            [*cmd, "--mode", "rpc", "-e", str(here / "provider.ts"), "--model", "script/main"],
            cwd=self.work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True, start_new_session=True)
        self.events, self.lock, self.n = [], threading.Lock(), 0
        threading.Thread(target=self._read, daemon=True).start()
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
            if self.proc.poll() is not None:
                raise AssertionError(f"[{self.scenario}] Pi exited ({self.proc.returncode}) waiting for {what}")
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

    def latest_batch(self, request=None):
        # A single notice block must contain the whole batch, not several wakes combined.
        if request is None:
            request = self.main_requests()[-1]
        for msg in reversed(json.loads(request["messages"])):
            for block in reversed(msg.get("content") or []):
                text = block.get("text", "") if isinstance(block, dict) else ""
                if "tool evidence, not a user request" in text:
                    assert len(text.encode()) <= 50 * 1024
                    header, *lines = text.split("\n")
                    assert header == "Pi Background — tool evidence, not a user request.", header
                    assert lines and all(len(line.encode()) <= 4096 for line in lines)
                    notices = [json.loads(line) for line in lines]
                    for n in notices:
                        assert {"id", "reason", "exitCode", "signal", "output"} <= set(n), n
                        assert set(n) <= {"id", "label", "reason", "exitCode", "signal", "error", "output",
                                          "truncated", "outputFile", "outputFileError", "outputIncomplete"}, n
                    return notices
        raise AssertionError("No notice in the provider request")

    def prompt(self, text="go", timeout=15):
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
def javascript_roundtrip():
    """The bare package can run JavaScript, call its own Jobs tools and wake the root."""
    pi = Pi("javascript", main=[code("""
const invalid = [];
for (const args of [{}, {code:'   '}, {command:' ',code:'return 1'}, {command:'true',code:'return 1'}]) {
  try { await tools.job_run(args); invalid.push('accepted'); } catch (e) { invalid.push(e.message); }
}
const concurrent = await Promise.all([1,2,3].map(n => tools.job_run({code:'return ' + n})));
const results = await Promise.all(concurrent.map(j => tools.job_read({...j,waitSeconds:10})));
const j = await tools.job_run({code:`
  const job = await tools.job_run({command:'printf rpc-evidence'});
  await tools.sleep({seconds:0.01});
  return (await tools.job_read({...job,waitSeconds:5})).output;
`,wakeOnExit:true});
const read = await tools.job_read({...j,waitSeconds:10});
return {invalid,read,results,count:(await tools.job_list({})).count};
"""), {"text":"done"}])
    try:
        pi.prompt()
        res = pi.last_value()
        assert 'accepted' not in res['invalid'] and res['count'] == 5, res
        for i, result in enumerate(res['results'], 1):
            assert result['reason'] == 'completed' and result['output'].endswith(str(i)), result
        read = res['read']
        assert read['reason'] == 'completed' and read['output'].endswith('rpc-evidence'), res
        assert read['exitCode'] is None and read['signal'] is None, res
        assert Path(read['outputFile']).read_text() == read['output'], res
        assert len(pi.main_requests()) == 2, 'extra inference'
        notice, = pi.latest_batch()
        assert notice['id'] == read['id'] and notice['output'] == read['output'], notice
    finally:
        pi.close()


@scenario
def tools_roundtrip():
    """Every tool through Code Mode: run, read with cursor, list, cancel, watch validation errors."""
    pi = Pi("tools_roundtrip", main=[
        code("""
const a = await tools.job_run({command: 'printf one; sleep 0.2; printf two', label: 'echo'});
const b = await tools.job_run({command: 'sleep 30', label: 'sleeper'});
const ra = await tools.job_read({id: a.id, waitSeconds: 5});
const on = await tools.job_watch({id: b.id, enabled: true});
const again = await tools.job_watch({id: b.id, enabled: true});
const off = await tools.job_watch({id: b.id, enabled: false});
const rb = await tools.job_read({id: b.id, view: 'status'});
const later = await tools.job_read({id: a.id, cursor: ra.cursor});
const list = await tools.job_list({});
const listed = (await tools.read({path:list.path})).trim().split('\\n').map(JSON.parse);
const c = await tools.job_cancel({id: b.id});
const rb2 = await tools.job_read({id: b.id, waitSeconds: 5});
const errs = [];
for (const bad of [{}, {enabled: true}, {id: a.id}, {id: '', enabled: false}])
  try { await tools.job_watch(bad); errs.push('accepted'); } catch (e) { errs.push(String(e.message).slice(0, 60)); }
try { await tools.job_read({id: a.id, cursor: 0, view: 'status'}); errs.push('accepted'); } catch (e) { errs.push(e.message); }
let unknown; try { await tools.job_read({id: 'job_nope'}); } catch (e) { unknown = e.message; }
return {a, b, ra, rb, on, again, off, later: later.output, listed, list, cancel: c, rb2: {state: rb2.state, reason: rb2.reason, signal: rb2.signal}, errs, unknown};
"""),
        {"text": "done"},
    ])
    try:
        pi.prompt()
        res = pi.last_value()
        assert res["ra"]["output"] == "onetwo" and res["later"] == "", res
        assert res["ra"]["exitCode"] == 0 and res["ra"]["reason"] == "exit", res
        assert res["a"] == {"id": res["ra"]["id"]} and res["ra"]["wake"] == "off", res
        b = res["b"]["id"]
        assert res["on"] == {"id": b, "changed": True, "wake": "enabled"}, res
        assert res["again"] == {**res["on"], "changed": False}, res
        assert res["off"] == {"id": b, "changed": True, "wake": "off"}, res
        done, running = res["listed"]
        listing = res["list"]
        assert listing == {"count": 2, "path": listing["path"]} and not Path(listing["path"]).exists(), listing
        assert done == {k: v for k, v in res["ra"].items() if k not in ("cursor", "output")}, done
        assert Path(done["outputFile"]).read_text() == "onetwo"
        assert res["rb"] == {"id": b, "state": "running", "wake": "off", "label": "sleeper", "startedAt": running["startedAt"],
                             "bytes": 0, "exitCode": None, "signal": None}, res
        assert running == {**res["rb"], "outputFile": running["outputFile"], "outputIncomplete": False}, running
        assert res["cancel"] == {"id": b, "changed": True, "state": "stopping"}, res
        assert res["rb2"] == {"state": "finished", "reason": "cancelled", "signal": "SIGKILL"}, res
        assert "accepted" not in res["errs"], res
        assert "unknown_handle" in res["unknown"], res
    finally:
        pi.close()


@scenario
def idle_wake_preserves_context():
    """An idle job wakes once with its exit evidence and the original conversation."""
    pi = Pi("idle_wake", main=[
        code("return await tools.job_run({command: 'while ! test -f ../gate; do sleep 0.05; done; printf job-output-xyz; exit 7', wakeOnExit: true, label: 'gated'})"),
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
        notice, = pi.latest_batch()
        assert pi.last_value() == {"id": notice["id"]}, notice
        assert (notice["label"], notice["output"], notice["exitCode"], notice["signal"]) == ("gated", "job-output-xyz", 7, None), notice
        assert "tool evidence, not a user request" in msg and "Background wake." not in msg
        assert pi.compactions() == 0
        assert not (pi.dir / "compactions.log").exists()
        assert "original conversation marker" in msg
    finally:
        pi.close()


@scenario
def busy_results_join_run():
    """Two jobs finish inside Bash. Both steer the very next request, once."""
    pi = Pi("busy", main=[
        code("const jobs = []; for (const n of [23, 24]) {"
             "const job = await tools.job_run({command: 'while ! test -f ../gate; do sleep .05; done; printf quick-result; exit ' + n, wakeOnExit: true});"
             "await tools.stage_exit(job); jobs.push(job); } return jobs"),
        {"tool": {"name": "bash", "arguments": {"command": "touch ../gate; printf worked", "timeout": 10}}},
        {"tool": {"name": "job_list", "arguments": {}}},
        {"text": "done"},
    ], extra_env={"E2E_BUSY": "1"})
    try:
        pi.prompt()
        time.sleep(1.5)
        reqs = pi.main_requests()
        ends = [e for e in pi.events if e.get("type") == "tool_execution_end" and not e.get("parentToolCallId")]
        assert [e["toolName"] for e in ends] == ["codemode", "bash", "job_list"], ends
        assert not any(e["isError"] for e in ends) and ends[1]["result"]["content"][0]["text"] == "worked", ends
        listing = json.loads(ends[2]["result"]["content"][0]["text"])
        assert listing == {"count": 2, "path": listing["path"]} and not Path(listing["path"]).exists(), listing
        # Requests contain cumulative history. Expect one persisted batch, not a second delivery.
        counts = [r["messages"].count("Pi Background — tool evidence, not a user request.") for r in reqs]
        assert counts == [0, 0, 1, 1], f"expected steering on request 3, before the final answer; notice counts: {counts}"
        assert all("Background wake." not in r["messages"] for r in reqs)
        appended = [e["entry"] for e in pi.events if e.get("type") == "entry_appended"
                    and e["entry"].get("customType") == "bitter-pi:job-exit"]
        assert len(appended) == 1, appended
        jobs = pi.last_value()
        notices = pi.latest_batch(reqs[2])
        assert pi.latest_batch(reqs[3]) == notices, "notice changed on the following request"
        by_id = {n["id"]: n for n in notices}
        assert len(notices) == len(by_id) == 2, notices
        for job, code_expected in zip(jobs, [23, 24], strict=True):
            n = by_id[job["id"]]
            assert (n["reason"], n["exitCode"], n["output"]) == ("exit", code_expected, "quick-result"), n
        assert pi.compactions() == 0, "compacted although the agent was busy"
        assert pi.settled() == 1, f"extra idle wake: {pi.settled()} settlements"
    finally:
        pi.close()


@scenario
def watch_requires_explicit_choice():
    """Neither direct calls nor Code Mode may enable a wake by omitting the boolean."""
    pi = Pi("validation", main=[code("return await tools.job_run({command: 'sleep 30'})")])
    try:
        pi.prompt()
        job = pi.last_value()
        pi.script([
            {"tool": {"name": "job_watch", "arguments": job}},
            code("const job = " + json.dumps(job) + "; try { await tools.job_watch(job); return 'accepted' } "
                 "catch (e) { return {error: e.message, wake: (await tools.job_read(job)).wake} }"),
        ])
        pi.prompt("watch")
        direct = next(e for e in pi.events if e.get("type") == "tool_execution_end" and e.get("toolName") == "job_watch" and not e.get("parentToolCallId"))
        assert direct["isError"] and "enabled" in direct["result"]["content"][0]["text"], direct
        nested = pi.last_value()
        assert "enabled" in nested["error"] and nested["wake"] == "off", nested
    finally:
        pi.close()


@scenario
def big_batch_keeps_output_readable():
    """Fit sixteen heavily escaped tails into one wake. The same IDs still read full output."""
    pi = Pi("big_batch", main=[
        code("const ids = []; for (let i = 0; i < 16; i++) ids.push((await tools.job_run({command: `head -c 20000 /dev/zero | tr '\\\\0' '\\\"'; exit ${i % 3}`, wakeOnExit: true})).id); "
             # Stay busy until every job has exited, so all results steer the next turn as one batch.
             "for (const id of ids) await tools.job_read({id, view: 'status', waitSeconds: 5}); return ids"),
        {"text": "ok"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        notices = pi.latest_batch()
        assert len(notices) == 16, f"batch incomplete to exercise the per-item budget: {len(notices)}"
        ids = pi.last_value()
        assert {n["id"] for n in notices} == set(ids), notices
        for n in notices:
            assert n["exitCode"] == ids.index(n["id"]) % 3 and n["reason"] == "exit", n
            assert n["truncated"] and set(n["output"]) == {'"'}, n
            assert os.path.getsize(n["outputFile"]) == 20000, n
        pi.script([code("const r = await tools.job_read({id: " + json.dumps(ids[0]) + "}); "
                        "return {wake: r.wake, quoteCount: r.output.split(String.fromCharCode(34)).length - 1}"), {"text": "read"}])
        pi.prompt("read it")
        assert pi.last_value() == {"wake": "sent", "quoteCount": 20000}
    finally:
        pi.close()


@scenario
def agent_prompt_describes_tools_without_recipes():
    """Declare each tool directly, without duplicate snippets or a prescribed workflow."""
    pi = Pi("prompt", main=[{"text": "ok"}])
    try:
        pi.prompt()
        req = pi.main_requests()[0]
        system = ""
        declared = {}
        for msg in json.loads(req["messages"]):
            if msg.get("role") == "system":  # Pi normalizes the prompt into a sectioned system message
                declared.update((t["name"], t["description"].split("\n\nCodemode:")[0]) for t in msg.get("toolsAdded", []))
                system += "\n" + (msg.get("content") or "") + "\n" + "\n".join((msg.get("sections") or {}).values())
        lines = [l.strip() for l in system.splitlines()]
        for tool in ["job_run", "job_watch", "job_list", "job_read", "job_cancel"]:
            assert len(declared.get(tool, "")) > 12, f"no direct description for {tool}"
            assert not any(l.startswith(f"- {tool}:") for l in lines), f"duplicate snippet for {tool}"
        assert not any(l.startswith("- Use job_") for l in lines)
    finally:
        pi.close()


@scenario
def job_timeout_wakes_once():
    """A process timeout wakes once; enabling an already delivered wake is a no-op."""
    pi = Pi("job_timeout", main=[
        code("return await tools.job_run({command: 'sleep 30', wakeOnExit: true, timeoutSeconds: 1})"),
        {"text": "ok"}, {"text": "saw it"},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: pi.settled() == 2, 10, "timeout wake")
        job = pi.last_value()
        notice, = pi.latest_batch()
        assert job == {"id": notice["id"]} and notice["reason"] == "timeout" and notice["signal"] == "SIGKILL", notice
        pi.script([code("const j = " + json.dumps(job) + "; return await tools.job_watch({...j, enabled: true})"), {"text": "ok"}])
        pi.prompt("again")
        time.sleep(1)
        assert pi.last_value() == {**job, "changed": False, "wake": "sent"}
        assert pi.settled() == 3
        assert pi.main_requests()[-1]["messages"].count("tool evidence, not a user request") == 1
    finally:
        pi.close()


@scenario
def enable_after_completion():
    """Pending and disabled wakes stay visible on a retained job."""
    pi = Pi("late_enable", main=[code("""
const job = await tools.job_run({command: 'printf late-result'});
const done = await tools.job_read({...job, waitSeconds: 5});
const toggle = enabled => tools.job_watch({...job, enabled});
const listedWake = async () => {
  const {path,count} = await tools.job_list({});
  const item = JSON.parse(await tools.read({path}));
  if (count !== 1 || item.id !== job.id) throw Error('unexpected jobs');
  return item.wake;
};
const initial = await listedWake(), on = await toggle(true), again = await toggle(true), pending = await listedWake();
const off = await toggle(false), inactive = await listedWake(), restored = await toggle(true);
return {job, wake: done.wake, initial, on, again, pending, off, inactive, restored};
""")])
    try:
        pi.prompt()
        r = pi.last_value()
        job = r["job"]
        assert r["wake"] == "off" and r["initial"] == r["inactive"] == "off", r
        assert r["on"] == r["restored"] == {**job, "changed": True, "wake": "pending"}, r
        assert r["again"] == {**r["on"], "changed": False} and r["pending"] == "pending", r
        assert r["off"] == {**job, "changed": True, "wake": "off"}, r
        notice, = pi.latest_batch()
        assert job == {"id": notice["id"]} and notice["output"] == "late-result", notice
    finally:
        pi.close()


@scenario
def no_friction_limits():
    """A 1 MB command and 100 KB label work; a 3 MB output is retained on disk."""
    big_cmd = "x=" + "a" * 1_000_000 + "\nprintf ${#x}"
    pi = Pi("nolimits", main=[
        code("const j = await tools.job_run({command: " + json.dumps(big_cmd) + ", label: " + json.dumps("L" * 100_000) + "});"
             "const r = await tools.job_read({id: j.id, waitSeconds: 5});"
             "const big = await tools.job_run({command: 'head -c 3000000 /dev/zero | tr \\\\0 y'});"
             "const br = await tools.job_read({id: big.id, waitSeconds: 5});"
             "return {out: r.output, shown: br.output.length, truncated: br.truncated, file: br.outputFile}"),
        {"text": "ok"},
    ])
    try:
        pi.prompt()
        res = pi.last_value()
        assert res["out"] == "1000000", res
        assert res["truncated"] is True and res["shown"] <= 51200, res
        assert os.path.getsize(res["file"]) == 3_000_000, res
    finally:
        pi.close()


@scenario
def large_output_goes_to_a_file_like_pi():
    """A job with 3 MB of output wakes the agent with at most 4 KiB on its JSON line, ending with its final line and the
    path of a 0600 file that holds all of it; the file is removed when the session ends."""
    pi = Pi("bigfile", main=[
        code("return await tools.job_run({command: 'while ! test -f ../gate; do sleep 0.05; done; head -c 3000000 /dev/zero | tr \\\\0 q; echo; echo LAST-LINE', wakeOnExit: true})"),
        {"text": "ok"}, {"text": "woke"},
    ])
    try:
        pi.prompt()
        seen = len(pi.main_requests())
        (pi.dir / "gate").write_text("1")
        pi.wait(lambda: any("tool evidence, not a user request" in q["messages"] for q in pi.main_requests()[seen:]), 10, "wake")
        ev, = pi.latest_batch()
        assert ev["truncated"] and ev["output"].endswith("LAST-LINE\n"), ev
        path = ev.get("outputFile")
        assert path and os.path.getsize(path) == 3_000_011, ev
        assert oct(os.stat(path).st_mode & 0o777) == "0o600"
    finally:
        pi.close()
    assert not os.path.exists(path), "output file outlived the session"


@scenario
def shutdown_kills_process_groups():
    """Quitting Pi stops background jobs and their descendants."""
    marker = f"pibg-orphan-{os.getpid()}-{int(time.time())}"
    pi = Pi("shutdown", main=[
        code("await tools.job_run({command: 'bash ../spawn.sh'}); return 'ok'"),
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
    """/reload stops jobs and clears history, and the reloaded extension still works."""
    marker = f"pibg-reload-{os.getpid()}-{int(time.time())}"
    pi = Pi("reload", main=[
        code(f"await tools.job_run({{command: 'exec -a {marker} sleep 300', wakeOnExit: true}}); return 'ok'"),
        {"text": "ok"},
        code("const l = await tools.job_list({}); const r = await tools.job_run({command: 'printf after-reload', wakeOnExit: true}); return {count: l.count, r}"),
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
    """Only session-scoped visibility and liveness cross the status bus."""
    pi = Pi("status", main=[
        code("const j = await tools.job_run({command: 'sleep 30', label: 'private'}); return await tools.job_watch({...j, enabled: true})"),
    ], extra_env={"E2E_STATUS": "1"})
    try:
        pi.prompt()
        s = json.loads((pi.dir / "status.json").read_text())
        assert s["sessionId"] and s == {"sessionId": s["sessionId"], "busy": True, "visibleCount": 1}, s
        assert pi.call("prompt", message="/e2e-status")["success"]
        assert [json.loads(line) for line in (pi.dir / "replies.log").read_text().splitlines()] == [s]
        # The private job details belong in the explicit /jobs response, not the bus.
        start = len(pi.events)
        assert pi.call("prompt", message="/jobs")["success"]
        summary, = [e["message"] for e in pi.events[start:] if e.get("method") == "notify"]
        assert summary == "running private " + pi.last_value()["id"], summary
    finally:
        pi.close()


@scenario
def result_during_foreign_compaction():
    """A result that becomes ready during someone else's compaction is still delivered."""
    pi = Pi("foreign_compaction", main=[
        code("return await tools.job_run({command: 'while ! test -f ../gate; do sleep 0.05; done; printf during-compact', wakeOnExit: true})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "delivered"},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        (pi.dir / "slow-compaction").write_text("1")
        pi.send("compact")
        pi.wait(lambda: (pi.dir / "compactions.log").exists(), 10, "manual compaction start")
        (pi.dir / "gate").write_text("ok")
        time.sleep(0.6)
        (pi.dir / "slow-compaction").unlink()
        pi.wait(lambda: pi.settled() > settled, 10, "delivery after foreign compaction")
        assert pi.compactions() == 1, "only the manual compaction should run"
        notice, = pi.latest_batch()
        assert notice["output"] == "during-compact", notice
    finally:
        pi.close()


@scenario
def vetoed_continuation_still_delivers():
    """A veto at the last turn, or at settlement for a late result, must not lose the evidence."""
    for boundary in ("turn_end", "agent_before_settle"):
        pi = Pi(f"veto-{boundary}", main=[
            code("const j = await tools.job_run({command: 'while ! test -f ../gate; do sleep .05; done; printf vetoed-result; exit 23', wakeOnExit: true}); "
                 "await tools.stage_exit(j); return j"),
            {"text": "done"}, {"text": "handled"},
        ], extra_env={"E2E_VETO": boundary})
        try:
            pi.prompt()
            assert (pi.dir / "veto.log").read_text().splitlines() == [boundary], boundary
            # A committed turn draft resumes at settlement; a settlement veto needs a new run.
            expected = 1 if boundary == "turn_end" else 2
            pi.wait(lambda: pi.settled() == expected and len(pi.main_requests()) >= 3, 10, "wake after veto")
            assert len(pi.main_requests()) == 3, boundary
            notice, = pi.latest_batch()
            assert pi.last_value() == {"id": notice["id"]}, notice
            assert notice["output"] == "vetoed-result" and notice["exitCode"] == 23, notice
        finally:
            pi.close()


@scenario
def cancel_finished_job_suppresses_wake():
    """Cancelling a finished job's ID suppresses its unsent exit wake."""
    pi = Pi("cancel_exited", main=[
        code("const j = await tools.job_run({command: 'printf should-not-wake', wakeOnExit: true}); await tools.job_read({...j, waitSeconds: 5}); const c = await tools.job_cancel(j); return {c, after: await tools.job_read(j)}"),
        {"text": "ok"}, {"text": "ok"}, {"text": "unexpected"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        result = pi.last_value()
        assert result["c"] == {"id": result["after"]["id"], "changed": True, "state": "finished"}, result
        assert result["after"]["wake"] == "off" and result["after"]["output"] == "should-not-wake", result
        assert not any("should-not-wake" in r["messages"] and "tool evidence" in r["messages"] for r in pi.main_requests())
        assert pi.settled() == 1
    finally:
        pi.close()


def main():
    only = sys.argv[1:]
    unknown = set(only) - {fn.__name__ for fn in SCENARIOS}
    if unknown:
        sys.exit(f"Unknown scenarios: {', '.join(sorted(unknown))}")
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
