import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
const image = process.argv[2] ?? "husk:review";
function check(lang, request, want) {
  const { stdout, stderr, status } = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--read-only",
      "--network=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--memory=512m",
      "--memory-swap=512m",
      "--pids-limit=64",
      "--cpus=1",
      image,
      lang,
    ],
    { encoding: "utf8", input: JSON.stringify(request), timeout: 15000 },
  );
  assert.equal(status, want.ok ? 0 : 1, lang + " " + stderr + " " + stdout);
  const parsed = JSON.parse(stdout);
  if (want.ok) {
    assert.deepEqual(parsed, want);
  } else {
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, want.error);
    assert.equal(typeof parsed.message, "string");
    assert.ok(parsed.message.length > 0);
  }
  console.log(lang, want.ok ? "passed" : want.error);
}
for (const lang of ["typescript", "javascript", "python", "cpython"]) {
  const py = lang.endsWith("python");
  check(
    lang,
    {
      input: 6,
      code: py
        ? 'write_text("/output/x",read_text("/input/x"))\nreturn input+1'
        : (lang === "typescript" ? "const n:number=input;" : "const n=input;") +
          'fs.writeText("/output/x",fs.readText("/input/x"));return n+1',
      filesystem: { files: { "/input/x": "ok" }, outputs: ["/output/x"] },
    },
    { ok: true, value: 7, files: { "/output/x": "ok" } },
  );
}
check("typescript", { code: "return 1", host: {} }, { ok: false, error: "invalid" });
check(
  "javascript",
  { code: 'fs.writeText("/output/x","no");return null', filesystem: { outputs: [] } },
  { ok: false, error: "denied" },
);
check("python", { code: "while True: pass", timeoutMs: 10 }, { ok: false, error: "timeout" });

// Keep stdin open deliberately. The image deadline must cover request framing,
// before the Node SDK has even received a complete request.
const { spawn } = await import("node:child_process");
const idle = spawn(
  "docker",
  [
    "run",
    "--rm",
    "-i",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=512m",
    "--memory-swap=512m",
    "--cpus=1",
    "--pids-limit=64",
    image,
    "typescript",
  ],
  { timeout: 20000 },
);
const start = performance.now();
const status = await new Promise((resolve, reject) => {
  idle.once("error", reject);
  idle.once("close", resolve);
});
assert.ok(status === 124 || status === 137);
assert.ok(performance.now() - start >= 9900);
console.log("container deadline enforced");
