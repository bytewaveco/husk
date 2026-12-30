import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCPython, runPython, runTypeScript } from "@bytewaveco/husk";
import { filesystem } from "@bytewaveco/husk/vfs";

test("launcher enforces OS policy and its own deadline without a JS timer", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "husk-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "native"));
  const guard = join(dir, "check");
  const fixture = join(dir, "fixture");
  writeFileSync(fixture, "private");
  copyFileSync("bin/husk-broker", guard);
  execFileSync("clang", ["-Wall", "-Werror", "test/guard.c", "-o", join(dir, "native/check")]);
  const result = spawnSync(guard, [fixture], { env: { HUSK_MARKER: "test" }, timeout: 3000 });
  assert.equal(result.status, 0, result.stderr?.toString() || JSON.stringify(result.signal));
  assert.equal(readFileSync(fixture, "utf8"), "private");
  const timed = spawnSync(guard, [], { env: { HUSK_WALL_MS: "150" }, timeout: 2500 });
  assert.equal(timed.signal, "SIGALRM");
  assert.equal(spawnSync(guard, [], { env: { HUSK_WALL_MS: "900001" } }).status, 5);
});
test("CPython has the packaged standard library", async () => {
  assert.deepEqual(
    await runCPython({
      code: [
        "import sys, statistics, logging.config, http.server, unittest, unittest.mock, unittest.async_case, wave, xmlrpc.client, xmlrpc.server, concurrent.futures",
        "assert statistics.median(input) == 5",
        "return [list(sys.version_info[:3]), statistics.median(input)]",
      ].join("\n"),
      input: [3, 5, 7],
    }),
    { ok: true, value: [[3, 15, 3], 5] },
  );
});
test("Monty is selected by the package independently of environment overrides", async () => {
  const prev = process.env.MONTY_BIN;
  try {
    process.env.MONTY_BIN = process.execPath;
    assert.deepEqual(await runPython({ code: "return 3" }), { ok: true, value: 3 });
  } finally {
    if (prev === undefined) delete process.env.MONTY_BIN;
    else process.env.MONTY_BIN = prev;
  }
});
test("concurrent runs keep the same output path private", async () => {
  const fs = filesystem({ outputs: ["/output/id"] });
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      runTypeScript({
        code: 'fs.writeText("/output/id",input);return fs.readText("/output/id")',
        input: String(i),
        filesystem: fs,
      }),
    ),
  );
  for (const [i, result] of results.entries())
    assert.deepEqual(result, { ok: true, value: String(i), files: { "/output/id": String(i) } });
});
