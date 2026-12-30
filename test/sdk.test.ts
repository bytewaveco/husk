import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  runCPython,
  runJavaScript,
  runTypeScript,
  runPython,
  createCPythonRuntime,
  createJavaScriptRuntime,
  createTypeScriptRuntime,
  createPythonRuntime,
  defaultLimits,
  maxLimits,
  minLimits,
  type Request,
  type Result,
  type Failure,
  type Json,
} from "@bytewaveco/husk";
import * as tsMod from "@bytewaveco/husk/typescript";
import * as jsMod from "@bytewaveco/husk/javascript";
import * as pyMod from "@bytewaveco/husk/python";
import * as cpyMod from "@bytewaveco/husk/cpython";
import { assertImplementation } from "@bytewaveco/pudding/model";

const { run: runTS } = tsMod;
const { run: runJS } = jsMod;
const { run: runPy } = pyMod;

const js = { code: "return input" } as const;
const runners = { cpython: runCPython, python: runPy, typescript: runTS, javascript: runJS };
const factories = {
  cpython: createCPythonRuntime,
  python: createPythonRuntime,
  typescript: createTypeScriptRuntime,
  javascript: createJavaScriptRuntime,
};

function assertError(result: Result, expected: Failure, pattern?: RegExp): string {
  assert.equal(result.ok, false, `Expected failure "${expected}", got: ${JSON.stringify(result)}`);
  assert.equal(
    result.error,
    expected,
    `Expected error "${expected}", got "${result.error}" (${result.message})`,
  );
  assert.equal(typeof result.message, "string");
  assert.ok(result.message.trim().length > 0, `Expected non-empty actionable message for "${expected}"`);
  if (pattern) {
    assert.match(result.message, pattern);
  }
  return result.message;
}

test("all runtimes expose identical interfaces and identical safe default limits", async () => {
  for (const mod of [tsMod, jsMod, pyMod, cpyMod]) {
    assert.equal(typeof mod.run, "function");
    assert.equal(typeof mod.createRuntime, "function");
    assert.deepEqual(mod.defaultLimits, defaultLimits);
    assert.deepEqual(mod.maxLimits, maxLimits);
    assert.deepEqual(mod.minLimits, minLimits);
    assert.deepEqual(mod.limits, maxLimits);
  }

  for (const [language, create] of Object.entries(factories)) {
    const rt = create();
    assert.equal(rt.language, language);
    assert.deepEqual(rt.limits, defaultLimits);
    await rt.close();
    const afterClose = await rt.run({ code: "return 1" });
    assertError(afterClose, "runtime", /closed/i);
  }

  assert.throws(() => createJavaScriptRuntime({ limits: { timeoutMs: 0 } }), RangeError);
  assert.throws(
    () => createPythonRuntime({ limits: { maxMemoryBytes: maxLimits.maxMemoryBytes + 1 } }),
    RangeError,
  );
  assert.throws(
    () =>
      createTypeScriptRuntime({
        limits: { unknownLimit: 1 } as unknown as Record<string, number>,
      }),
    RangeError,
  );
});

for (const language of ["python", "cpython", "typescript", "javascript"] as const) {
  const run = runners[language];
  const create = factories[language];
  const py = language === "python" || language === "cpython";

  test(language + " round trips JSON as data", async () => {
    const input = { quote: '"\\\n😀\0雪', other: [null, true, 123.5], nested: { n: 42 } };
    assert.deepEqual(await run({ code: "return input", input }), {
      ok: true,
      value: input,
    });
  });

  test(language + " limits fuel and output with actionable messages", async () => {
    const code = py ? "while True: pass" : "for(;;){}";
    assertError(await run({ code }), "fuel", /fuel/i);
    // Tiny fuel budget (maxFuel: 1) consistently fails with "fuel" across all 4 runtimes.
    assertError(await run({ code: "return 1", limits: { maxFuel: 1 } }), "fuel", /fuel/i);
    assertError(await run({ code: "return 123", maxOutputBytes: 2 }), "overflow", /maxResultBytes/i);
    assertError(
      await run({ code: "return 123", limits: { maxResultBytes: 2 } }),
      "overflow",
      /maxResultBytes/i,
    );
    assert.deepEqual(await run({ code: "return 123", limits: { maxResultBytes: 3 } }), {
      ok: true,
      value: 123,
    });
    // Override maxResultBytes above default 64 KiB
    const big = "x".repeat(80_000);
    assertError(
      await run({ code: py ? 'return "x" * 80000' : 'return "x".repeat(80000)' }),
      "overflow",
      /maxResultBytes/i,
    );
    assert.deepEqual(
      await run({
        code: py ? 'return "x" * 80000' : 'return "x".repeat(80000)',
        limits: { maxResultBytes: 90_000 },
      }),
      { ok: true, value: big },
    );
  });

  test(language + " enforces configurable memory limits consistently", async () => {
    const code =
      language === "python"
        ? 'return len("x"*input)'
        : language === "cpython"
          ? "return len(bytearray(input))"
          : "return new ArrayBuffer(input).byteLength";
    assert.deepEqual(await run({ code, input: 1_048_576 }), { ok: true, value: 1_048_576 });
    // Default 64 MiB stops a 100 MB allocation with "memory" across every runtime.
    assertError(await run({ code, input: 100_000_000 }), "memory", /memory/i);
    // Raising maxMemoryBytes to 128 MiB permits an 80 MiB allocation.
    const rt = create({ limits: { maxMemoryBytes: 128 * 1024 * 1024 } });
    try {
      assert.deepEqual(await rt.run({ code, input: 80 * 1024 * 1024 }), {
        ok: true,
        value: 80 * 1024 * 1024,
      });
    } finally {
      await rt.close();
    }
  });

  test(language + " enforces configurable source size and input size", async () => {
    const padding = py
      ? "# " + "a".repeat(70_000) + "\nreturn 1"
      : "// " + "a".repeat(70_000) + "\nreturn 1";
    assertError(await run({ code: padding }), "invalid", /maxSourceBytes/i);
    assert.deepEqual(await run({ code: padding, limits: { maxSourceBytes: 80_000 } }), {
      ok: true,
      value: 1,
    });
    const bigInput = "a".repeat(70_000);
    assertError(
      await run({ code: py ? "return len(input)" : "return input.length", input: bigInput }),
      "invalid",
      /65536/,
    );
    assert.deepEqual(
      await run({
        code: py ? "return len(input)" : "return input.length",
        input: bigInput,
        limits: { maxInputBytes: 80_000 },
      }),
      { ok: true, value: 70_000 },
    );
  });

  test(language + " reports actionable syntax and guest runtime errors without misclassifying user exceptions", async () => {
    const syntaxCode = py ? "def (:" : "const x = ;";
    assertError(await run({ code: syntaxCode }), "syntax", /syntax|expected/i);

    const guestCode = py ? "return 1 / 0" : "return missingIdentifier + 1";
    assertError(
      await run({ code: guestCode }),
      "guest",
      py ? /ZeroDivisionError|division by zero/i : /ReferenceError|missingIdentifier/i,
    );

    // Ordinary exceptions whose text mentions MemoryError or SyntaxError must stay "guest".
    for (const text of [
      "MemoryError was in prior log",
      "SyntaxError: invalid template in source field",
    ]) {
      const literal = JSON.stringify(text);
      const code = py ? `raise ValueError(${literal})` : `throw new Error(${literal})`;
      const message = assertError(await run({ code }), "guest");
      assert.ok(message.includes(text), message);
    }

    if (!py) {
      assertError(await run({ code: 'return JSON.parse("{")' }), "guest", /SyntaxError|JSON/i);
      const rangeMsg = assertError(
        await run({ code: 'throw new RangeError("Array buffer allocation failed for data model")' }),
        "guest",
      );
      assert.ok(rangeMsg.includes("Array buffer allocation failed for data model"), rangeMsg);
      const internalMsg = assertError(
        await run({ code: 'throw new InternalError("out of memory")' }),
        "guest",
      );
      assert.ok(internalMsg.includes("out of memory"), internalMsg);
    } else {
      const memMsg = assertError(
        await run({
          code: 'if True: raise MemoryError("memory limit exceeded: 999999999 bytes > 67108864 bytes")',
        }),
        "guest",
      );
      assert.ok(memMsg.includes("memory limit exceeded"), memMsg);
      assertError(await run({ code: "raise MemoryError()" }), "guest", /MemoryError/i);
      const timeoutMsg = assertError(
        await run({
          code: 'if True: raise TimeoutError("feed time limit exceeded: 1ms > 1ms")',
        }),
        "guest",
      );
      assert.ok(timeoutMsg.includes("feed time limit exceeded: 1ms > 1ms"), timeoutMsg);
      // Real OOM occurring inside an argument to `raise ValueError(...)` must still classify as "memory".
      assertError(
        await run({ code: 'raise ValueError("x" * 100000000)' }),
        "memory",
        /memory/i,
      );
      if (language === "cpython") {
        // Guest sys.exit cannot spoof syntax or memory exit codes.
        assertError(await run({ code: "import sys\nsys.exit(6)" }), "guest", /sys\.exit/i);
        assertError(await run({ code: "import sys\nsys.exit(7)" }), "guest", /sys\.exit/i);
      }
    }
  });
}

test("erasable types and promises work", async () => {
  const code =
    "type Item = {n:number}; const item: Item = await Promise.resolve(input); return item.n";
  assert.deepEqual(await runTypeScript({ input: { n: 14 }, code }), {
    ok: true,
    value: 14,
  });
  assertError(await runTypeScript({ code: "const x: =" }), "syntax", /syntax|expected/i);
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

test("watchdog and abort events stop Monty promptly even under high fuel budgets", async () => {
  assertError(await runPython({ code: "return 1", timeoutMs: 1 }), "timeout", /timeout/i);
  const controller = new AbortController();
  const running = runPython({ code: "while True: pass", signal: controller.signal });
  controller.abort();
  assertError(await running, "cancelled", /cancelled/i);

  // Cancel an actively executing Monty loop with an 8B fuel budget (~1s compute)
  // after 90 ms; SIGKILL must stop it promptly rather than waiting for fuel.
  const highFuelAbort = new AbortController();
  const started = performance.now();
  setTimeout(() => highFuelAbort.abort(), 90);
  const cancelledHighFuel = await runPython({
    code: "while True: pass",
    limits: { maxFuel: 8_000_000_000, timeoutMs: 5_000 },
    signal: highFuelAbort.signal,
  });
  const elapsed = performance.now() - started;
  assertError(cancelledHighFuel, "cancelled", /cancelled/i);
  assert.ok(elapsed < 450, `Expected prompt Monty cancellation (<450ms), took ${Math.round(elapsed)}ms`);

  // Cancel an actively executing Monty batch mid-flight and immediately admit replacement work.
  const active = new AbortController();
  const batch = Array.from({ length: 8 }, () =>
    runPython({ code: "while True: pass", signal: active.signal }),
  );
  setTimeout(() => active.abort(), 15);
  for (const res of await Promise.all(batch)) assertError(res, "cancelled", /cancelled/i);
  for (const res of await Promise.all(
    Array.from({ length: 8 }, (_, i) => runPython({ code: "return input", input: i })),
  ))
    assert.equal(res.ok, true);
  assertError(await runJavaScript({ ...js, signal: controller.signal }), "cancelled", /cancelled/i);
});

test("malformed output fails with actionable message and follow-up request succeeds", async () => {
  assertError(
    await runJavaScript({ ...js, code: 'print("extra");return 1' }),
    "guest",
    /JSON|print/i,
  );
  assertError(await runJavaScript({ code: "const x = 1" }), "guest", /undefined|return/i);
  assert.deepEqual(await runJavaScript({ ...js, input: 2 }), { ok: true, value: 2 });
});

test("source, payload, depth, hostile objects, and conflicting limit options return actionable invalid messages without rejecting", async () => {
  const nonCoercible = Object.assign(Object.create(null), { toString: null, valueOf: null });
  const cases: readonly [Request, RegExp][] = [
    [{ ...js, input: "雪".repeat(22000) }, /65536/],
    [{ ...js, code: " ".repeat(65537) }, /maxSourceBytes/i],
    [{ ...js, timeoutMs: NaN }, /timeoutMs/i],
    [{ ...js, limits: { timeoutMs: nonCoercible as unknown as number } }, /timeoutMs.*\[Object\]/i],
    [{ ...js, input: Infinity }, /non-finite/i],
    [{ ...js, maxOutputBytes: 0.5 }, /maxResultBytes/i],
    [{ ...js, timeoutMs: 500, limits: { timeoutMs: 500 } }, /not both/i],
    [{ ...js, maxOutputBytes: 10, limits: { maxResultBytes: 10 } }, /not both/i],
    [{ ...js, maxHostCalls: 2, limits: { maxHostCalls: 2 } }, /not both/i],
    [{ ...js, limits: { maxConcurrency: 16 } }, /createRuntime/i],
    [{ ...js, input: [[]], limits: { maxJsonDepth: 1 } }, /maxJsonDepth/i],
    [{ ...js, input: { a: {} }, limits: { maxJsonDepth: 1 } }, /maxJsonDepth/i],
  ];
  for (const [request, pattern] of cases) {
    assertError(await runJavaScript(request), "invalid", pattern);
  }
  // Exact container depth boundaries: [] and {} are depth 1, [[]] is depth 2.
  assert.deepEqual(await runJavaScript({ ...js, input: [], limits: { maxJsonDepth: 1 } }), {
    ok: true,
    value: [],
  });
  assert.deepEqual(await runJavaScript({ ...js, input: {}, limits: { maxJsonDepth: 1 } }), {
    ok: true,
    value: {},
  });
  assert.deepEqual(await runJavaScript({ ...js, input: [[]], limits: { maxJsonDepth: 2 } }), {
    ok: true,
    value: [[]],
  });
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
      output: maxLimits.maxResultBytes + 1,
      fuel: defaultLimits.maxFuel,
      memory: defaultLimits.maxMemoryBytes,
    }),
    JSON.stringify({
      files: false,
      rpc: false,
      language: "python",
      source: "pass",
      input: "null",
      output: 10,
      fuel: 0,
      memory: defaultLimits.maxMemoryBytes,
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
          limits: { maxResultBytes: action === "small" ? 1 : action === "zero" ? 0 : 2 },
          ...(action === "abort" ? { signal: AbortSignal.abort() } : {}),
        });
        if (result.ok) {
          assert.equal(result.value, 12);
          impl.last = "ok";
        } else {
          const { error, message } = result;
          assert.ok(message.length > 0);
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
  assertError(await runPython(oldRequest), "invalid", /language/i);
});

test("a saturated SDK rejects excess work and custom runtimes enforce independent maxConcurrency", async () => {
  const controller = new AbortController();
  const jobs = Array.from({ length: 8 }, () => runTypeScript({ ...js, signal: controller.signal }));
  try {
    assertError(await runPython(js), "busy", /concurrency/i);
  } finally {
    controller.abort();
  }
  for (const result of await Promise.all(jobs)) assertError(result, "cancelled");
  assert.deepEqual(await runJavaScript(js), { ok: true, value: null });

  // Custom runtime with maxConcurrency: 2
  const rt = createJavaScriptRuntime({ limits: { maxConcurrency: 2 } });
  const c2 = new AbortController();
  const two = [
    rt.run({ ...js, signal: c2.signal }),
    rt.run({ ...js, signal: c2.signal }),
  ];
  try {
    assertError(await rt.run(js), "busy", /2\/2/);
  } finally {
    c2.abort();
  }
  await Promise.all(two);
  await rt.close();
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
      fuel: defaultLimits.maxFuel,
      memory: defaultLimits.maxMemoryBytes,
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
  let many: Json = "leaf";
  for (let i = 0; i < 30; i++) many = [many, many];
  for (const input of [accessor, many, new Array<number>(10000000), [1, NaN]]) {
    assertError(await runJS({ ...js, input }), "invalid");
  }
  assert.equal(calls, 0);
  assert.deepEqual(await runPy({ ...js, input: { name: "A", rows: [1, 2] } }), {
    ok: true,
    value: { name: "A", rows: [1, 2] },
  });
});

test("UTF-8 output counts bytes consistently and maxJsonDepth 128 works across all runtimes", async () => {
  let deep: Json = 1;
  for (let i = 0; i < 128; i++) deep = [deep];
  for (const run of [runJS, runTS, runPy, runCPython]) {
    assert.deepEqual(await run({ ...js, input: "雪", limits: { maxResultBytes: 5 } }), {
      ok: true,
      value: "雪",
    });
    assertError(
      await run({ ...js, input: "雪", limits: { maxResultBytes: 4 } }),
      "overflow",
      /maxResultBytes/i,
    );
    assert.deepEqual(await run({ code: "return 1", input: deep, limits: { maxJsonDepth: 128 } }), {
      ok: true,
      value: 1,
    });
  }
});

test("throwing request getters never leak concurrency slots or private error messages", async () => {
  const rt = createJavaScriptRuntime({ limits: { maxConcurrency: 1 } });
  try {
    let reads = 0;
    const hostileReq = {
      code: "return 1",
      get filesystem() {
        reads++;
        if (reads >= 2) throw new Error("private getter secret");
        return undefined;
      },
    } as unknown as Request;
    const r1 = await rt.run(hostileReq);
    assert.equal(r1.ok, true);
    assert.equal(reads, 1, "request.filesystem should be snapshotted once during validation");

    const alwaysThrows = {
      code: "return 1",
      get filesystem() {
        throw new Error("private getter secret");
      },
    } as unknown as Request;
    const r2 = await rt.run(alwaysThrows);
    const msg = assertError(r2, "invalid");
    assert.ok(!msg.includes("private getter secret"), msg);
    // Throwing removeEventListener on AbortSignal must not reject or leak the slot.
    const badSignal = new AbortController().signal;
    Object.defineProperty(badSignal, "removeEventListener", {
      get() {
        throw new Error("private signal cleanup error");
      },
    });
    const r3 = await rt.run({ code: "return 7", signal: badSignal });
    assert.deepEqual(r3, { ok: true, value: 7 });
    // Slot must remain free after cleanup error.
    assert.deepEqual(await rt.run({ code: "return 42" }), { ok: true, value: 42 });
  } finally {
    await rt.close();
  }
});
