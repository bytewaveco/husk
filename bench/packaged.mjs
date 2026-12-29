import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
const input = Array.from({ length: 100 }, (_, i) => i + 1);
const python = "return sum(n*n for n in input)";
const programs = {
  typescript: "return input.reduce((s:number,n:number)=>s+n*n,0)",
  javascript: "return input.reduce((s,n)=>s+n*n,0)",
  python,
  cpython: python,
};
const variants = await Promise.all(
  Object.entries(programs).map(async ([name, code]) => ({
    name,
    code,
    run: (await import("../dist/" + name + "/sdk/" + name + ".js")).run,
    samples: [],
  })),
);
for (let i = 0; i < 33; i++) {
  for (let j = 0; j < variants.length; j++) {
    const { code, run, samples } = variants[(i + j) % variants.length];
    const start = performance.now();
    const result = await run({ code, input });
    const ms = performance.now() - start;
    assert.deepEqual(result, { ok: true, value: 338350 });
    if (i >= 3) samples.push(ms);
  }
}
const results = {
  date: new Date().toISOString(),
  node: process.version,
  cpu: cpus()[0].model,
  units: "milliseconds",
};
for (const { name, samples } of variants) {
  const sorted = samples.toSorted((a, b) => a - b);
  results[name] = { median: sorted[14], p95: sorted[28], samples };
  console.log(name, sorted[14], sorted[28]);
}
writeFileSync("bench/packaged-ms.json", JSON.stringify(results, null, 2) + "\n");
