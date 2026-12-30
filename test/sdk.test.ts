import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runCPython, runJavaScript, runTypeScript, runPython } from "@bytewaveco/husk";
import { run as runTS } from "@bytewaveco/husk/typescript";
import { run as runPy } from "@bytewaveco/husk/python";
import { run as runJS } from "@bytewaveco/husk/javascript";
import { assertImplementation } from "@bytewaveco/pudding/model";

const js = { code: "return input" } as const;
const runners = { cpython: runCPython, python: runPy, typescript: runTS, javascript: runJS };
for (const language of ["python", "cpython", "typescript", "javascript"] as const) {
  const run = runners[language];
  const py = language === "python" || language === "cpython";
  test(language + " round trips JSON as data", async () => {
    const input = { quote: '"\\\n😀\0雪', other: [null, true, 123.5], nested: { n: 42 } };
    assert.deepEqual(await run({ code: "return input", input }), {
      ok: true,
      value: input,
    });
  });
  test(language + " limits fuel and output", async () => {
    const code = py ? "while True: pass" : "for(;;){}";
    assert.deepEqual(await run({ code }), { ok: false, error: "fuel" });
    assert.deepEqual(await run({ code: "return 123", maxOutputBytes: 2 }), {
      ok: false,
      error: "overflow",
    });
    assert.deepEqual(await run({ code: "return 123", maxOutputBytes: 3 }), {
      ok: true,
      value: 123,
    });
  });
  test(language + " permits small allocations and stops oversized requests", async () => {
    const code =
      language === "python"
        ? 'return len("x"*input)'
        : language === "cpython"
          ? "return len(bytearray(input))"
          : "return new ArrayBuffer(input).byteLength";
    assert.deepEqual(await run({ code, input: 1048576 }), { ok: true, value: 1048576 });
    // QuickJS spends its fuel handling the denied growth. CPython exits with a guest error.
    assert.deepEqual(await run({ code, input: 100000000 }), {
      ok: false,
      error: py ? "guest" : "fuel",
    });
  });
}
test("erasable types and promises work", async () => {
  const code =
    "type Item = {n:number}; const item: Item = await Promise.resolve(input); return item.n";
  assert.deepEqual(await runTypeScript({ input: { n: 14 }, code }), {
    ok: true,
    value: 14,
  });
  assert.deepEqual(await runTypeScript({ code: "const x: =" }), {
    ok: false,
    error: "syntax",
  });
});
test("no Node globals or inherited Python environment", async () => {
  assert.deepEqual(
    await runJavaScript({ ...js, code: "return [typeof process, typeof require, typeof fetch]" }),
    { ok: true, value: ["undefined", "undefined", "undefined"] },
  );
  assert.deepEqual(await runCPython({ code: "import os\nreturn dict(os.environ)" }), {
    ok: true,
    value: {},
  });
});
test("private globals disappear between launches", async () => {
  assert.deepEqual(await runJavaScript({ ...js, code: "globalThis.x = 1; return x" }), {
    ok: true,
    value: 1,
  });
  assert.deepEqual(await runJavaScript({ ...js, code: "return typeof x" }), {
    ok: true,
    value: "undefined",
  });
});
test("watchdog and abort events stop requests", async () => {
  assert.deepEqual(await runPython({ code: "return 1", timeoutMs: 1 }), {
    ok: false,
    error: "timeout",
  });
  const controller = new AbortController();
  const running = runPython({ code: "while True: pass", signal: controller.signal });
  controller.abort();
  assert.deepEqual(await running, { ok: false, error: "cancelled" });
  // Cancel an actively executing Monty batch mid-flight and immediately admit replacement work.
  const active = new AbortController();
  const batch = Array.from({ length: 8 }, () =>
    runPython({ code: "while True: pass", signal: active.signal }),
  );
  setTimeout(() => active.abort(), 15);
  for (const res of await Promise.all(batch))
    assert.deepEqual(res, { ok: false, error: "cancelled" });
  for (const res of await Promise.all(
    Array.from({ length: 8 }, (_, i) => runPython({ code: "return input", input: i })),
  ))
    assert.equal(res.ok, true);
  assert.deepEqual(await runJavaScript({ ...js, signal: controller.signal }), {
    ok: false,
    error: "cancelled",
  });
});
test("malformed output fails and follow-up request succeeds", async () => {
  assert.deepEqual(await runJavaScript({ ...js, code: 'print("extra");return 1' }), {
    ok: false,
    error: "guest",
  });
  assert.deepEqual(await runJavaScript({ ...js, input: 2 }), { ok: true, value: 2 });
});
test("source and payload caps use bytes", async () => {
  for (const request of [
    { ...js, input: "雪".repeat(22000) },
    { ...js, code: " ".repeat(65537) },
    { ...js, timeoutMs: NaN },
    { ...js, input: Infinity },
    { ...js, maxOutputBytes: 0.5 },
  ]) {
    assert.deepEqual(await runJavaScript(request), { ok: false, error: "invalid" });
  }
});
test("worker independently refuses invalid frames", () => {
  for (const input of [
    "{",
    JSON.stringify({
      files: false,
      rpc: false,
      language: "python",
      source: "pass",
      input: "null",
      output: 262145,
    }),
  ]) {
    const child = spawnSync("./bin/husk-py", { input, timeout: 2000 });
    assert.equal(child.status, 1);
    assert.equal(child.stdout.length, 0);
  }
});
test("Pudding replays success, overflow, invalid and cancellation histories against the SDK", async (t) => {
  type State = "new" | "ok" | "overflow" | "invalid" | "cancelled";
  const report = await assertImplementation<State, { last: State }>(
    {
      init: () => "new",
      actions: {
        valid: () => "ok",
        small: () => "overflow",
        zero: () => "invalid",
        abort: () => "cancelled",
      },
      reachable: {
        success: (s) => s === "ok",
        rejected: (s) => s === "invalid",
        overflow: (s) => s === "overflow",
        cancelled: (s) => s === "cancelled",
      },
    },
    {
      create: () => ({ last: "new" }),
      async execute(impl, { action }) {
        const result = await runJavaScript({
          ...js,
          input: 12,
          maxOutputBytes: action === "small" ? 1 : action === "zero" ? 0 : 2,
          ...(action === "abort" ? { signal: AbortSignal.abort() } : {}),
        });
        if (result.ok) {
          assert.equal(result.value, 12);
          impl.last = "ok";
        } else {
          const { error } = result;
          if (error !== "overflow" && error !== "invalid" && error !== "cancelled")
            throw Error(error);
          impl.last = error;
        }
      },
      observe: (impl) => impl.last,
    },
    { strict: true },
  );
  t.diagnostic(JSON.stringify(report.coverage));
});

test("root runners and subpaths agree and reject ambiguous requests", async () => {
  assert.equal(runJS, runJavaScript);
  assert.equal(runTS, runTypeScript);
  assert.equal(runPy, runPython);
  const oldRequest = { ...js, language: "javascript" };
  assert.deepEqual(await runPython(oldRequest), { ok: false, error: "invalid" });
});

test("a saturated SDK rejects excess work and releases slots on cancellation", async () => {
  const controller = new AbortController();
  const jobs = Array.from({ length: 8 }, () => runTypeScript({ ...js, signal: controller.signal }));
  try {
    assert.deepEqual(await runPython(js), { ok: false, error: "busy" });
  } finally {
    controller.abort();
  }
  for (const result of await Promise.all(jobs))
    assert.deepEqual(result, { ok: false, error: "cancelled" });
  assert.deepEqual(await runJavaScript(js), { ok: true, value: null });
});

test("native workers reject requests for the opposite language", () => {
  for (const [worker, language] of [
    ["js", "python"],
    ["py", "javascript"],
  ]) {
    const input = JSON.stringify({
      files: false,
      rpc: false,
      language,
      source: "return 7",
      input: "null",
      output: 10,
    });
    const child = spawnSync("./bin/husk-" + worker, { input, timeout: 2000 });
    assert.equal(child.status, 1);
    assert.equal(child.stdout.length, 0);
  }
});

test("input is bounded before serialization, without running accessors", async () => {
  let calls = 0;
  const accessor = {
    get data() {
      calls++;
      return 42;
    },
  };
  let many: import("@bytewaveco/husk").Json = "leaf";
  for (let i = 0; i < 30; i++) many = [many, many];
  for (const input of [accessor, many, new Array<number>(10000000), [1, NaN]]) {
    assert.deepEqual(await runJS({ ...js, input }), { ok: false, error: "invalid" });
  }
  assert.equal(calls, 0);
  assert.deepEqual(await runPy({ ...js, input: { name: "A", rows: [1, 2] } }), {
    ok: true,
    value: { name: "A", rows: [1, 2] },
  });
});
test("UTF-8 output counts bytes, excluding the line terminator", async () => {
  assert.deepEqual(await runJS({ ...js, input: "雪", maxOutputBytes: 5 }), {
    ok: true,
    value: "雪",
  });
  assert.deepEqual(await runJS({ ...js, input: "雪", maxOutputBytes: 4 }), {
    ok: false,
    error: "overflow",
  });
});
