// Test the actual archives, outside the checkout, with no shared node_modules.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const directory = mkdtempSync(join(tmpdir(), "husk-test-"));
const bundler = process.env.ESBUILD_ROOT
  ? createRequire(resolve(process.env.ESBUILD_ROOT, "package.json"))("esbuild")
  : null;
const cases = {
  typescript: ["runTypeScript", "const n: number = input; return n + 1", "ts"],
  javascript: ["runJavaScript", "return input + 1", "js"],
  python: ["runPython", "return input + 1", null],
  cpython: ["runCPython", "return input + 1", "py"],
};
try {
  const selected = process.argv.slice(2);
  for (const target of selected.length ? selected : [...Object.keys(cases), "all"]) {
    if (target !== "all" && !Object.hasOwn(cases, target)) throw Error("Unknown package");
    const dir = join(directory, target);
    mkdirSync(dir);
    const pack = JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], {
        cwd: resolve("dist", target),
        encoding: "utf8",
      }),
    )[0];
    const archive = join(dir, pack.filename);
    writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
    execFileSync(
      "npm",
      ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", archive],
      { cwd: dir },
    );
    const path = join(dir, "node_modules/husk");
    const languages = target === "all" ? Object.keys(cases) : [target];
    assert.deepEqual(
      readdirSync(join(path, "bin", "native")).sort(),
      [
        "husk-broker",
        ...(languages.includes("python") ? ["husk-monty"] : []),
        ...languages
          .map((l) => cases[l][2])
          .filter((n) => n && !(n === "js" && target === "all"))
          .map((n) => "husk-" + n),
      ].sort(),
    );
    const modules = readdirSync(join(path, "sdk"));
    for (const key of Object.keys(cases))
      assert.equal(modules.includes(key + ".js"), languages.includes(key));
    for (const lang of languages) {
      const [fn, code, worker] = cases[lang];
      const program = `import { ${fn} } from "husk";\nimport {run} from "husk/${lang}";\nimport assert from "node:assert/strict";\nassert.equal(run,${fn});\nassert.deepEqual(await run({code:${JSON.stringify(code)},input:6}),{ok:true,value:7});`;
      const script =
        worker === "ts" || worker === "js"
          ? 'return host("test",fs.readText("/input/name"))'
          : 'return host("test",read_text("/input/name"))';
      writeFileSync(
        join(dir, "consumer.mjs"),
        program +
          `
      import {filesystem} from "husk/vfs"
      import {capability} from "husk/host"
      import {limits} from "husk/core"
      assert.equal(limits.hostCalls,64)
      const result=await run({code:${JSON.stringify(script)},filesystem:filesystem({files:{"/input/name":"test"},outputs:[]}),host:{test:capability({parse:v=>v,run:v=>v+"!",result:v=>v})}})
      assert.deepEqual(result,{ok:true,value:"test!",files:{}})
      `,
      );
      execFileSync(process.execPath, ["consumer.mjs"], { cwd: dir, timeout: 5000 });
      writeFileSync(
        join(dir, "consumer.mts"),
        `import { ${fn}, type Result } from "husk";import {run} from "husk/${lang}"; const result:Result=await run({code:"return 1"});void ${fn};void result;`,
      );
      execFileSync(
        resolve("node_modules/.bin/tsrs"),
        ["--strict", "--noEmit", "--module", "nodenext", "--target", "es2024", "consumer.mts"],
        { cwd: dir, stdio: "inherit" },
      );
      if (bundler) {
        const bundle = bundler.buildSync({
          absWorkingDir: dir,
          stdin: {
            contents: `import { ${fn} } from "husk";const result=await ${fn}({code:${JSON.stringify(code)},input:6});if(result.value!==7)throw Error(JSON.stringify(result))`,
            resolveDir: dir,
          },
          bundle: true,
          format: "esm",
          platform: "node",
          external: ["@pydantic/monty"],
          write: false,
          treeShaking: true,
        });
        const js = bundle.outputFiles[0].text;
        assert.equal(js.includes("@pydantic/monty"), lang === "python");
        for (const id of ["ts", "js", "py"])
          assert.equal(js.includes("husk/worker-" + id), worker === id);
        writeFileSync(join(dir, "bundle.mjs"), js);
        execFileSync(process.execPath, ["bundle.mjs"], { cwd: dir, timeout: 5000 });
      }
    }
    for (const filename of readdirSync(join(path, "bin")))
      renameSync(join(path, "bin", filename), join(dir, filename));
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {run} from "husk/${languages[0]}";const result=await run({code:"return 1", filesystem:{files:[],outputs:[],maxFiles:1,maxBytes:10,maxOps:2}});if(result.error!=="runtime")throw Error(JSON.stringify(result))`,
      ],
      { cwd: dir, timeout: 5000 },
    );
    renameSync(archive, resolve("dist", "husk-" + target + ".tgz"));
    console.log(
      target,
      "passed",
      bundler ? "including tree shaking" : "",
      "packed",
      pack.size,
      "unpacked",
      pack.unpackedSize,
    );
  }
} finally {
  rmSync(directory, { force: true, recursive: true });
}
