// Exercise PlanE's actual MCP executor with no host functions. No app server/HTTP.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { homedir, cpus } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { setTimeout as delay } from "node:timers/promises";
import { runTypeScript, runJavaScript, runPython } from "../sdk/index.ts";

const plane = process.env.PLANE_ROOT || join(homedir(), "Projects/bytewaveco/plane");
const fromPlane = createRequire(join(plane, "package.json"));
const esbuild = fromPlane("esbuild");
const version = JSON.parse(
  readFileSync(join(plane, "node_modules/@rivet-dev/agentos-core/package.json")),
).version;
assert.equal(version, "0.4.8");
const built = esbuild.buildSync({
  absWorkingDir: plane,
  entryPoints: ["src-sandbox/src/executor.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  write: false,
});
const mod = { exports: {} };
new Function("require", "module", "exports", built.outputFiles[0].text)(
  fromPlane,
  mod,
  mod.exports,
);
const { SingleUseSidecarPool, executeSandboxedCode } = mod.exports;
const input = Array.from({ length: 100 }, (_, i) => i + 1);
const runners = { typescript: runTypeScript, python: runPython, javascript: runJavaScript };
const tasks = {
  typescript: "return input.reduce((s: number, n: number) => s + n * n, 0)",
  python: "return sum(n * n for n in input)",
  javascript: "return input.reduce((s, n) => s + n * n, 0)",
};
const count = Number(process.env.ROUNDS || 30);
const raw = {},
  cleanup = {};
const sidecar = join(
  plane,
  "node_modules/.pnpm/@rivet-dev+agentos-runtime-sidecar-darwin-arm64@0.4.8/node_modules/@rivet-dev/agentos-runtime-sidecar-darwin-arm64/agentos-native-sidecar",
);
const metadata = {
  node: process.version,
  cpu: cpus()[0].model,
  agentos: version,
  plane: execFileSync("git", ["rev-parse", "HEAD"], { cwd: plane, encoding: "utf8" }).trim(),
  date: new Date().toISOString(),
  count,
  bytes: {
    javascript: statSync("bin/native/husk-wasm").size + statSync("bin/native/js.cwasm").size,
    cpython: statSync("bin/native/husk-wasm").size + statSync("bin/native/py.cwasm").size,
    typescript:
      statSync("bin/native/husk-wasm").size +
      statSync("bin/native/js.cwasm").size +
      statSync("bin/native/strip.cwasm").size,
    python: statSync("bin/native/husk-monty").size,
    launcher: statSync("bin/husk-ts").size,
    pythonEngine: "@pydantic/monty 1.7.0",
    agentos: statSync(sidecar).size,
  },
};
const variants = ["husk", "fresh", "warm"];
for (const [language, code] of Object.entries(tasks)) {
  raw[language] = { husk: [], fresh: [], warm: [] };
  cleanup[language] = { fresh: [], warm: [] };
  for (let i = -3; i < count; i++)
    for (let j = 0; j < 3; j++) {
      const variant = variants[(i + 3 + j) % 3];
      const pool =
        variant === "husk"
          ? null
          : new SingleUseSidecarPool({ warmPoolSize: variant === "warm" ? 1 : 0 });
      if (pool) {
        const release = pool.release.bind(pool);
        pool.release = async (...args) => {
          const before = performance.now();
          try {
            return await release(...args);
          } finally {
            if (i >= 0) cleanup[language][variant].push(performance.now() - before);
          }
        };
      }
      try {
        if (variant === "warm") {
          pool.warm();
          for (let k = 0; k < 100 && !pool.stats().idle; k++) await delay(2);
          assert.equal(pool.stats().idle, 1);
          await delay(60);
        }
        const start = performance.now();
        const result = pool
          ? await executeSandboxedCode(
              { profile: "mcp", language, code, input, hostCollection: "plane", hostFunctions: [] },
              async () => {
                throw Error("unavailable");
              },
              pool,
            )
          : await runners[language]({ code, input });
        const elapsed = performance.now() - start;
        assert.equal(result.value, 338350, JSON.stringify(result));
        if (i >= 0) raw[language][variant].push(elapsed);
      } finally {
        await pool?.close();
      }
    }
  console.log(language);
  for (const variant of variants) {
    const samples = raw[language][variant].toSorted((a, b) => a - b);
    console.log(
      variant,
      ...[0.5, 0.95].map((q) => samples[Math.ceil(samples.length * q) - 1].toFixed(2)),
    );
  }
}
writeFileSync("bench/results.json", JSON.stringify({ metadata, raw, cleanup }, null, 2) + "\n");
