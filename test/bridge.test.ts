import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  runJavaScript,
  runTypeScript,
  runPython,
  runCPython,
  createJavaScriptRuntime,
  createTypeScriptRuntime,
  createPythonRuntime,
  createCPythonRuntime,
  type Result,
  type Failure,
} from "@bytewaveco/husk";
import { filesystem } from "@bytewaveco/husk/vfs";
import { capability, PublicCapabilityError } from "@bytewaveco/husk/host";
import type { Request, Json } from "@bytewaveco/husk/core";
import { assertImplementation } from "@bytewaveco/pudding/model";

function assertError(result: Result, expected: Failure, pattern?: RegExp): string {
  assert.equal(result.ok, false, `Expected failure "${expected}", got: ${JSON.stringify(result)}`);
  assert.equal(
    result.error,
    expected,
    `Expected error "${expected}", got "${result.error}" (${result.message})`,
  );
  assert.equal(typeof result.message, "string");
  assert.ok(result.message.trim().length > 0);
  if (pattern) assert.match(result.message, pattern);
  return result.message;
}

const asText = (v: unknown) => {
  if (typeof v !== "string") throw Error("private validation detail");
  return v;
};
const asNumber = (v: unknown) => {
  if (typeof v !== "number") throw Error("private number detail");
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
  ["JS", runJavaScript, createJavaScriptRuntime, false],
  ["TS", runTypeScript, createTypeScriptRuntime, false],
  ["Monty", runPython, createPythonRuntime, true],
  ["CPython", runCPython, createCPythonRuntime, true],
] as const;

for (const [name, run, create, py] of runtimes) {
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
      assertError(await run({ filesystem: config, code: read }), "denied", /does not exist/i);
    },
  );

  test(name + " executes parallel host calls bounded by maxHostConcurrency", async () => {
    let inFlight = 0;
    let peak = 0;
    const slowDouble = capability({
      parse: asNumber,
      run: async (n, signal) => {
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        try {
          await delay(40, undefined, { signal });
          return n * 2;
        } finally {
          inFlight--;
        }
      },
      result: asNumber,
    });

    const parallelCode = py
      ? 'return host_all([("dbl", 1), ("dbl", 2), ("dbl", 3), ("dbl", 4), ("dbl", 5), ("dbl", 6)])'
      : 'return await Promise.all([1, 2, 3, 4, 5, 6].map((n) => host("dbl", n)))';
    const result = await run({
      host: { dbl: slowDouble },
      limits: { maxHostConcurrency: 3 },
      code: parallelCode,
    });
    assert.deepEqual(result, { ok: true, value: [2, 4, 6, 8, 10, 12] });
    assert.ok(peak >= 2, `Expected parallel execution (peak >= 2), got peak=${peak}`);
    assert.ok(peak <= 3, `Expected concurrency cap <= 3, got peak=${peak}`);

    const emptyCode = py ? "return host_all([])" : "return await host.all([])";
    assert.deepEqual(await run({ host: { dbl: slowDouble }, code: emptyCode }), {
      ok: true,
      value: [],
    });
    if (!py) {
      assert.deepEqual(
        await run({
          host: { dbl: slowDouble },
          code: 'return await host.all([["dbl", 7], ["dbl", 8]])',
        }),
        { ok: true, value: [14, 16] },
      );
      // Malformed batch must fail validation before scheduling any earlier calls.
      let sideEffects = 0;
      const track = capability({
        parse: (v: Json) => v,
        run: (v) => {
          sideEffects++;
          return v;
        },
        result: (v) => v as Json,
      });
      const caught = await run({
        host: { track },
        code: 'try { await host.all([["track", 1], "bad"]); return "ok"; } catch (e) { return "caught"; }',
      });
      assert.deepEqual(caught, { ok: true, value: "caught" });
      assert.equal(sideEffects, 0, "Malformed host.all batch must not invoke handlers");
      // Mutating a shared argument object between deferred host() calls must
      // preserve the value captured when each call was scheduled.
      const echo = capability({
        parse: (v: Json) => v,
        run: (v) => v,
        result: (v) => v as Json,
      });
      assert.deepEqual(
        await run({
          host: { echo },
          code: `const obj = { i: 0 };
const calls = [];
for (let i = 0; i < 3; i++) { obj.i = i; calls.push(host("echo", obj)); }
return (await Promise.all(calls)).map((r) => r.i);`,
        }),
        { ok: true, value: [0, 1, 2] },
      );
      // Snapshot preserves own "__proto__" JSON keys without prototype pollution.
      assert.deepEqual(
        await run({
          host: { echo },
          code: 'const v = await host("echo", JSON.parse(\'{"__proto__":{"a":1},"b":2}\')); return [Object.hasOwn(v, "__proto__"), v.b];',
        }),
        { ok: true, value: [true, 2] },
      );
      // Throwing getter inside second entry of host.all() must not invoke the first handler.
      let getterSideEffects = 0;
      const trackGetter = capability({
        parse: (v: Json) => v,
        run: (v) => {
          getterSideEffects++;
          return v;
        },
        result: (v) => v as Json,
      });
      assert.deepEqual(
        await run({
          host: { trackGetter },
          code: `const bad = { get x() { throw new Error("boom"); } };
const a = await host("trackGetter", bad).catch((e) => "single:" + e.message);
const b = await host.all([["trackGetter", 1], ["trackGetter", bad]]).catch((e) => "batch:" + e.message);
return [a, b];`,
        }),
        { ok: true, value: ["single:boom", "batch:boom"] },
      );
      assert.equal(getterSideEffects, 0, "Throwing getter in host/host.all must not invoke handlers");
    }

    // Batch with an invalid entry name must reject before invoking any handler.
    let sideEffects = 0;
    const track = capability({
      parse: (v: Json) => v,
      run: (v) => {
        sideEffects++;
        return v;
      },
      result: (v) => v as Json,
    });
    assertError(
      await run({
        host: { track },
        limits: { maxHostConcurrency: 1 },
        code: py
          ? 'return host_all([("track", 1), (42, 2)])'
          : 'return await host.all([["track", 1], [42, 2]])',
      }),
      "denied",
      /Invalid host function name/i,
    );
    assert.equal(sideEffects, 0, "Malformed batch must not invoke earlier handlers");
  });

  test(name + " denies writes outside policy, quota overages, and ungranted calls without leaking private handler details", async () => {
    const write = py ? "write_text" : "fs.writeText";
    assertError(
      await run({ filesystem: config, code: `return ${write}("/input/n","x")` }),
      "denied",
      /read-only|denied/i,
    );
    assertError(
      await run({ filesystem: config, code: `return ${write}("/output/o","x")` }),
      "denied",
      /outputs|denied/i,
    );
    for (const path of ["/tmp/../n", "/work/n"]) {
      assertError(
        await run({ filesystem: config, code: `return ${write}("${path}","x")` }),
        "denied",
        /invalid.*path/i,
      );
    }
    const fs = filesystem({ outputs: ["/output/n"], limits: { maxBytes: 2 } });
    assertError(
      await run({ filesystem: fs, code: `return ${write}("/output/n","雪")` }),
      "denied",
      /maxFileBytes|quota/i,
    );
    assertError(
      await run({ host: { upper: uppercase }, code: 'return host("other",1)' }),
      "denied",
      /not granted.*upper/i,
    );
    // Ordinary exceptions must NOT disclose private validation or runtime details.
    const privateParseMsg = assertError(
      await run({ host: { upper: uppercase }, code: 'return host("upper",1)' }),
      "denied",
      /upper.*rejected invalid input/i,
    );
    assert.ok(!privateParseMsg.includes("private validation detail"), privateParseMsg);

    const secretFail = capability({
      parse: (v: Json) => v,
      run: () => {
        throw new Error("internal secret token xyz");
      },
      result: (v) => v as Json,
    });
    const privateRunMsg = assertError(
      await run({ host: { secretFail }, code: 'return host("secretFail",1)' }),
      "denied",
      /secretFail.*failed during execution/i,
    );
    assert.ok(!privateRunMsg.includes("internal secret"), privateRunMsg);

    // Capability returning a Proxy/object whose enumeration throws must not leak private details.
    const badResultObj = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("private serialization detail");
        },
      },
    );
    const throwingResponse = async () => badResultObj as unknown as Json;
    const badRespMsg = assertError(
      await run({ host: { throwingResponse }, code: 'return host("throwingResponse", 1)' }),
      "denied",
      /unserializable result/i,
    );
    assert.ok(!badRespMsg.includes("private serialization detail"), badRespMsg);

    // Throwing host registry getter must not leak private details.
    const badHostMap = {
      get secret() {
        throw new Error("private host registry detail");
      },
    } as unknown as Record<string, typeof uppercase>;
    const badMapMsg = assertError(
      await run({ host: badHostMap, code: "return 1" }),
      "denied",
    );
    assert.ok(!badMapMsg.includes("private host registry detail"), badMapMsg);

    // Explicit PublicCapabilityError opt-in DOES surface curated guidance.
    const curated = capability({
      parse: (v: Json) => {
        if (typeof v !== "string") throw new PublicCapabilityError("Expected a text string");
        return v;
      },
      run: (s) => s,
      result: (v) => String(v),
    });
    assertError(
      await run({ host: { curated }, code: 'return host("curated",1)' }),
      "denied",
      /curated.*Expected a text string/i,
    );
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
      code: py
        ? 'host("fn","a")\nreturn host("fn","b")'
        : 'await host("fn","a")\nreturn await host("fn","b")',
    });
    assert.equal(calls, 1);
    assertError(result, "denied", /Host call limit exceeded/i);
  });

  test(name + " applies runtime and filesystem overrides consistently across broker, transport, and interpreter", async () => {
    const rt = create({
      limits: {
        maxFileBytes: 10,
        maxHostPayloadBytes: 100_000,
      },
    });
    try {
      const write = py ? "write_text" : "fs.writeText";
      assertError(
        await rt.run({
          filesystem: filesystem({ outputs: ["/output/a"] }),
          code: `return ${write}("/output/a","01234567890")`,
        }),
        "denied",
        /maxFileBytes|quota/i,
      );
      const echo = capability({ parse: asText, run: (s) => s, result: asText });
      const big = "z".repeat(80_000);
      assert.deepEqual(
        await rt.run({
          host: { echo },
          limits: { maxInputBytes: 100_000, maxResultBytes: 100_000 },
          input: big,
          code: py ? 'return host("echo", input)' : 'return await host("echo", input)',
        }),
        { ok: true, value: big },
      );
    } finally {
      await rt.close();
    }

    // Per-filesystem maxOperations above default 256 must apply consistently (including Monty suspensions).
    const highOpsFs = filesystem({
      files: { "/input/a": "ok" },
      outputs: [],
      limits: { maxOperations: 400 },
    });
    const opsCode = py
      ? 'for _ in range(350):\n    read_text("/input/a")\nreturn 350'
      : 'for (let i = 0; i < 350; i++) fs.readText("/input/a"); return 350';
    assert.deepEqual(await run({ filesystem: highOpsFs, code: opsCode }), {
      ok: true,
      value: 350,
      files: {},
    });
  });

  test(name + " handles dense JSON arrays, UTF-8 emojis, and control-char files within configured quotas", async () => {
    const echo = capability({ parse: (v: Json) => v, run: (v) => v, result: (v) => v as Json });
    // 240,001-byte compact JSON array (120,000 elements) under 250,000-byte payload limit
    const denseArray = Array.from({ length: 120_000 }, () => 1);
    assert.deepEqual(
      await run({
        host: { echo },
        limits: {
          maxInputBytes: 300_000,
          maxHostPayloadBytes: 250_000,
          maxResultBytes: 250_000,
          timeoutMs: 10_000,
          maxFuel: 10_000_000_000,
        },
        input: denseArray,
        code: py ? 'return len(host("echo", input))' : 'return (await host("echo", input)).length',
      }),
      { ok: true, value: 120_000 },
    );

    // 140,002-byte UTF-8 emoji string under 150,000-byte payload limit
    const emojis = "😀".repeat(35_000);
    assert.deepEqual(
      await run({
        host: { echo },
        limits: {
          maxInputBytes: 200_000,
          maxHostPayloadBytes: 150_000,
          maxResultBytes: 150_000,
          timeoutMs: 10_000,
          maxFuel: 10_000_000_000,
        },
        input: emojis,
        code: py ? 'return len(host("echo", input))' : 'return (await host("echo", input)).length',
      }),
      { ok: true, value: py ? 35_000 : 70_000 },
    );

    // 200,000-byte control-char file (6x JSON escaping expansion) under 250,000-byte file quota
    const ctrl = "\x01".repeat(200_000);
    const ctrlFs = filesystem({
      files: { "/input/ctrl": ctrl },
      outputs: ["/output/ctrl"],
      limits: { maxBytes: 450_000 },
    });
    const ctrlRes = await run({
      filesystem: ctrlFs,
      limits: { timeoutMs: 10_000, maxFuel: 10_000_000_000 },
      code: py
        ? 'write_text("/output/ctrl", read_text("/input/ctrl"))\nreturn True'
        : 'fs.writeText("/output/ctrl", fs.readText("/input/ctrl")); return true',
    });
    assert.ok(ctrlRes.ok, JSON.stringify(ctrlRes.ok ? null : ctrlRes));
    assert.equal(ctrlRes.files?.["/output/ctrl"], ctrl);
  });

  test(name + " reports guest errors cleanly even when host bridge is active", async () => {
    const code = py ? 'raise ValueError("bad value")' : 'throw new TypeError("bad value")';
    assertError(await run({ host: { upper: uppercase }, code }), "guest", /bad value/i);
    // Multiline messages starting with '@' or mentioning MemoryError/SyntaxError must stay "guest".
    for (const text of [
      "MemoryError was in prior log",
      "SyntaxError: invalid template in source field",
      "test failed\n@support",
    ]) {
      const literal = JSON.stringify(text);
      const errCode = py ? `raise ValueError(${literal})` : `throw new Error(${literal})`;
      const message = assertError(await run({ host: { upper: uppercase }, code: errCode }), "guest");
      assert.ok(message.includes(text), message);
    }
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
    assertError(result, "cancelled", /cancelled/i);
  });
}

test("Monty enforces wall-clock timeout promptly after host calls resume compute", async () => {
  const slow = capability({
    parse: (v: Json) => v,
    run: async (_v, signal) => {
      await delay(180, undefined, { signal });
      return "done";
    },
    result: asText,
  });
  let resumed = false;
  const markResumed = capability({
    parse: (v: Json) => v,
    run: () => {
      resumed = true;
      return "ok";
    },
    result: asText,
  });
  const started = performance.now();
  const result = await runPython({
    host: { slow, markResumed },
    limits: { timeoutMs: 350, maxFuel: 8_000_000_000 },
    code: 'host("slow", None)\nhost("markResumed", None)\nwhile True: pass',
  });
  const elapsed = performance.now() - started;
  assert.equal(resumed, true, "Expected guest code to resume after host call before timing out");
  assertError(result, "timeout", /timeout/i);
  assert.ok(elapsed < 480, `Expected Monty wall-clock timeout near 350ms, took ${Math.round(elapsed)}ms`);
});

test("broker response bound accounts for escaped exported paths and large NUL files", async () => {
  const files: { path: string; text: string }[] = [];
  const outputs: string[] = [];
  const nulPayload = "\0".repeat(5 * 1024 * 1024);
  for (let i = 0; i < 1024; i++) {
    const suffix = String(i).padStart(4, "0");
    const pad = "a".repeat(1024 - "/output/".length - suffix.length);
    const filePath = `/output/${pad}${suffix}`;
    files.push({ path: filePath, text: i === 0 ? nulPayload : "" });
    outputs.push(filePath);
  }
  const result = await runJavaScript({
    code: "return 1",
    limits: {
      timeoutMs: 15_000,
      maxFileBytes: 5_242_880,
      maxFiles: 1024,
      maxPathBytes: 1024,
    },
    filesystem: {
      files,
      outputs,
    },
  });
  assert.equal(result.ok, true, result.ok ? undefined : result.message);
  if (result.ok) {
    const firstPath = outputs[0];
    assert.ok(firstPath);
    assert.equal(result.value, 1);
    assert.equal(Object.keys(result.files ?? {}).length, 1024);
    assert.equal(result.files?.[firstPath]?.length, nulPayload.length);
  }
});

test("closing a Python runtime during its first run does not leak a Monty pool", async () => {
  const { Monty } = await import("@pydantic/monty");
  const originalCreate = Monty.create.bind(Monty);
  let created = 0;
  let closed = 0;
  let gate: Promise<void> | undefined;
  let onCreateStarted: (() => void) | undefined;
  Monty.create = (async (...args: Parameters<typeof Monty.create>) => {
    onCreateStarted?.();
    if (gate) await gate;
    const pool = await originalCreate(...args);
    created++;
    const originalClose = pool.close.bind(pool);
    pool.close = async () => {
      closed++;
      return originalClose();
    };
    return pool;
  }) as typeof Monty.create;
  try {
    // Window 1: close() called immediately while first run awaits loadMonty().
    const rt1 = createPythonRuntime();
    const firstRun1 = rt1.run({ code: "return 1" });
    await rt1.close();
    const first1 = await firstRun1;
    assert.equal(closed, created, "Every created Monty pool must be closed after rt1.close()");
    assertError(first1, "runtime");
    const after1 = await rt1.run({ code: "return 2" });
    assertError(after1, "runtime", /closed/i);

    // Window 2: close() called while Monty.create() is in flight.
    let releaseGate!: () => void;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const createStarted = new Promise<void>((resolve) => {
      onCreateStarted = resolve;
    });
    const rt2 = createPythonRuntime();
    const firstRun2 = rt2.run({ code: "return 1" });
    await createStarted;
    const closing2 = rt2.close();
    releaseGate();
    await closing2;
    assert.equal(created, 1, "Expected Monty.create() to have run in window 2");
    assert.equal(closed, 1, "In-flight Monty pool must be closed before rt2.close() resolves");
    const first2 = await firstRun2;
    assertError(first2, "runtime");
  } finally {
    Monty.create = originalCreate;
  }
});

test("CPython unterminated stderr does not interfere with subsequent host RPC frames", async () => {
  const echo = capability({ parse: (v: Json) => v, run: (v) => v, result: (v) => v as Json });
  assert.deepEqual(
    await runCPython({
      host: { echo },
      code: 'import sys\nsys.stderr.write("starting ")\nsys.stderr.flush()\nreturn host("echo", 42)',
    }),
    { ok: true, value: 42 },
  );
  // Dense 16-call batch of 30,000-element arrays must fit with compact JSON separators.
  const dense = Array.from({ length: 30_000 }, () => 1);
  assert.deepEqual(
    await runCPython({
      host: { echo },
      input: dense,
      limits: {
        maxInputBytes: 70_000,
        maxHostCalls: 16,
        maxHostPayloadBytes: 65_536,
        maxFuel: 10_000_000_000,
        timeoutMs: 10_000,
      },
      code: 'res = host_all([("echo", input) for _ in range(16)])\nreturn [len(res), len(res[0])]',
    }),
    { ok: true, value: [16, 30_000] },
  );
});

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
  assertError(await run(2), "denied", /operation limit/i);
  assertError(await run(4, 'fs.writeText("/tmp/x","");'), "denied", /file limit/i);
});

for (const [name, run, , py] of runtimes)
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

test("host result validation and deadlines fail closed without disclosing private errors", async () => {
  const invalid = capability({
    parse: (v: Json) => v,
    run: () => 1,
    result: () => {
      throw Error("private result detail");
    },
  });
  const msg = assertError(
    await runJavaScript({ host: { invalid }, code: 'return host("invalid",1)' }),
    "denied",
    /invalid.*returned an invalid result/i,
  );
  assert.ok(!msg.includes("private result detail"), msg);

  const pending: Request = {
    timeoutMs: 100,
    code: 'return host("never",null)',
    host: { never: () => new Promise(() => {}) },
  };
  assertError(await runJavaScript(pending), "timeout", /timeout/i);
  const badFs = filesystem({
    files: { "/input/a": "1" },
    outputs: ["/output/a", "/output/a/../b"],
  });
  assertError(
    await runJavaScript({ filesystem: badFs, code: "return 1" }),
    "denied",
    /Invalid filesystem output path/i,
  );
});

test("CPython preserves syntax classification after long comments and classifies startup OOM as memory", async () => {
  const echo = capability({ parse: (v: Json) => v, run: (v) => v, result: (v) => v as Json });
  assertError(
    await runCPython({ host: { echo }, code: "#" + "x".repeat(5000) + "\nreturn (" }),
    "syntax",
    /SyntaxError/i,
  );
  for (const [memoryMiB, inputMiB] of [
    [64, 2],
    [128, 4],
    [256, 4],
  ] as const) {
    const input = "x".repeat(inputMiB * 1_048_576 - 2);
    const result = await runCPython({
      code: "return len(input)",
      input,
      host: { echo },
      limits: {
        maxInputBytes: 4_194_304,
        maxMemoryBytes: memoryMiB * 1_048_576,
        maxFuel: 100_000_000_000,
        timeoutMs: 25_000,
      },
    });
    if (result.ok) {
      assert.equal(result.value, input.length);
    } else {
      assertError(result, "memory", /memory/i);
    }
  }
});

test("parallel host batch enforces aggregate response byte ceiling", async () => {
  const chunk = "a".repeat(4_000_000);
  const big = capability({
    parse: (v: Json) => v,
    run: () => chunk,
    result: asText,
  });
  // 9 x ~4 MB = ~36 MB > 32 MiB aggregate batch ceiling.
  assertError(
    await runJavaScript({
      host: { big },
      limits: { maxHostCalls: 16, maxHostConcurrency: 4, maxHostPayloadBytes: 4_194_304 },
      code: 'await Promise.all(Array.from({ length: 9 }, () => host("big", null))); return 1',
    }),
    "denied",
    /Aggregate parallel host batch response size/i,
  );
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
              ? 'fs.writeText("/output/n","partial");throw Error("forced failure")'
              : "return null";
        const result = await runJavaScript({ filesystem: fs, code });
        if (action === "fail") {
          assertError(result, "guest", /forced failure/i);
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
