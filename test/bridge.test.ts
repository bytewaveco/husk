import { test } from "node:test";
import assert from "node:assert/strict";
import { runJavaScript, runTypeScript, runPython, runCPython } from "@bytewaveco/husk";
import { filesystem } from "@bytewaveco/husk/vfs";
import { capability } from "@bytewaveco/husk/host";
import type { Request, Json } from "@bytewaveco/husk/core";
import { assertImplementation } from "@bytewaveco/pudding/model";

const asText = (v: unknown) => {
  if (typeof v !== "string") throw Error("private validation detail");
  return v;
};
const uppercase = capability({
  parse: asText,
  run: async (s, signal) => {
    signal.throwIfAborted();
    return s.toUpperCase();
  },
  result: asText,
});
const config = filesystem({ files: { "/input/n": "café 雪" }, outputs: ["/output/n"] });
const runtimes = [
  ["JS", runJavaScript, false],
  ["TS", runTypeScript, false],
  ["Monty", runPython, true],
  ["CPython", runCPython, true],
] as const;
for (const [name, run, py] of runtimes) {
  test(
    name + " reads input, writes temp, calls async host and exports only approved files",
    async () => {
      const code = py
        ? `from pathlib import Path
p=Path("/tmp/n")
p.write_text(Path("/input/n").read_text())
Path("/output/n").write_text(host("upper",p.read_text()))
return 4`
        : `
fs.writeText("/tmp/n",fs.readText("/input/n"))
fs.writeText("/output/n",await host("upper",fs.readText("/tmp/n")))
return 4`;
      const result = await run({ code, filesystem: config, host: { upper: uppercase } });
      assert.deepEqual(result, { ok: true, value: 4, files: { "/output/n": "CAFÉ 雪" } });
      assert.ok(result.ok && result.files);
      const next = filesystem({ snapshot: result.files, outputs: ["/output/n"] });
      const read = py ? 'return read_text("/output/n")' : 'return fs.readText("/output/n")';
      assert.deepEqual(await run({ filesystem: next, code: read }), {
        ok: true,
        value: "CAFÉ 雪",
        files: result.files,
      });
      assert.deepEqual(await run({ filesystem: config, code: read }), {
        ok: false,
        error: "denied",
      });
    },
  );
  test(name + " denies writes outside policy, quota overages, and ungranted calls", async () => {
    const write = py ? "write_text" : "fs.writeText";
    for (const path of ["/input/n", "/output/o", "/tmp/../n", "/work/n"]) {
      assert.deepEqual(await run({ filesystem: config, code: `return ${write}("${path}","x")` }), {
        ok: false,
        error: "denied",
      });
    }
    const fs = filesystem({ outputs: ["/output/n"], limits: { maxBytes: 2 } });
    assert.deepEqual(await run({ filesystem: fs, code: `return ${write}("/output/n","雪")` }), {
      ok: false,
      error: "denied",
    });
    assert.deepEqual(await run({ host: { upper: uppercase }, code: 'return host("other",1)' }), {
      ok: false,
      error: "denied",
    });
    assert.deepEqual(await run({ host: { upper: uppercase }, code: 'return host("upper",1)' }), {
      ok: false,
      error: "denied",
    });
  });
  test(name + " stops dispatch at the granted count", async () => {
    let calls = 0;
    const fn = capability({
      parse: asText,
      run: (s) => {
        calls++;
        return s;
      },
      result: asText,
    });
    const result = await run({
      host: { fn },
      maxHostCalls: 1,
      code: 'host("fn","a")\nreturn host("fn","b")',
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, { ok: false, error: "denied" });
  });
  test(name + " cancels a pending host operation without returning partial exports", async () => {
    const c = new AbortController();
    let notified = false;
    const wait = capability({
      parse: asText,
      run: (_, signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => {
            notified = true;
            resolve("late");
          });
          c.abort();
        }),
      result: asText,
    });
    const result = await run({
      signal: c.signal,
      host: { wait },
      filesystem: config,
      code: 'return host("wait","go")',
    });
    assert.equal(notified, true);
    assert.deepEqual(result, { ok: false, error: "cancelled" });
  });
}

test("file limits apply to current bytes and entries, with separate operation accounting", async () => {
  const run = (maxOperations: number, extra = "") =>
    runJavaScript({
      filesystem: filesystem({
        outputs: ["/output/n"],
        limits: { maxFiles: 1, maxBytes: 3, maxOperations },
      }),
      code: `fs.writeText("/output/n","abc");fs.writeText("/output/n","雪");${extra}return fs.readText("/output/n")`,
    });
  assert.deepEqual(await run(3), { ok: true, value: "雪", files: { "/output/n": "雪" } });
  assert.deepEqual(await run(2), { ok: false, error: "denied" });
  assert.deepEqual(await run(4, 'fs.writeText("/tmp/x","")'), { ok: false, error: "denied" });
});
for (const [name, run, py] of runtimes)
  test(name + " large file round trip", async () => {
    const text = "a".repeat(990000);
    const fs = filesystem({ files: { "/input/n": text }, outputs: ["/output/n"] });
    const r = await run({
      filesystem: fs,
      code: py
        ? 'write_text("/output/n",read_text("/input/n"))\nreturn True'
        : 'fs.writeText("/output/n",fs.readText("/input/n"));return true',
    });
    assert.ok(r.ok, JSON.stringify(r.ok ? null : r));
    assert.ok(r.files?.["/output/n"] === text);
  });
test("host result validation and deadlines fail closed", async () => {
  const invalid = capability({
    parse: (v: Json) => v,
    run: () => 1,
    result: () => {
      throw Error("private");
    },
  });
  assert.deepEqual(await runJavaScript({ host: { invalid }, code: 'return host("invalid",1)' }), {
    ok: false,
    error: "denied",
  });
  const pending: Request = {
    timeoutMs: 100,
    code: 'return host("never",null)',
    host: { never: () => new Promise(() => {}) },
  };
  assert.deepEqual(await runJavaScript(pending), { ok: false, error: "timeout" });
  const badFs = filesystem({
    files: { "/input/a": "1" },
    outputs: ["/output/a", "/output/a/../b"],
  });
  assert.deepEqual(await runJavaScript({ filesystem: badFs, code: "return 1" }), {
    ok: false,
    error: "denied",
  });
});
test("Pudding replays writes and snapshots across independent requests", async (t) => {
  type State = "empty" | "saved";
  const report = await assertImplementation<State, { saved: Readonly<Record<string, string>> }>(
    {
      init: () => "empty",
      actions: { save: () => "saved", discard: () => "empty", fail: (s) => s },
      reachable: { saved: (s) => s === "saved", empty: (s) => s === "empty" },
    },
    {
      create: () => ({ saved: {} }),
      async execute(instance, { action }) {
        const fs = filesystem({ outputs: ["/output/n"], snapshot: instance.saved });
        const code =
          action === "save"
            ? 'fs.writeText("/output/n","saved");return true'
            : action === "fail"
              ? 'fs.writeText("/output/n","partial");throw Error()'
              : "return null";
        const result = await runJavaScript({ filesystem: fs, code });
        if (action === "fail") {
          assert.equal(result.ok, false);
          return;
        }
        assert.ok(result.ok && result.files);
        instance.saved = action === "discard" ? {} : result.files;
      },
      observe: (instance) => (instance.saved["/output/n"] === "saved" ? "saved" : "empty"),
    },
    { strict: true },
  );
  t.diagnostic(JSON.stringify(report.coverage));
});
