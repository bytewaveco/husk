// Test the actual archives, outside the checkout, with no shared node_modules.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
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
function expectedNative(languages) {
  const files = ["husk-broker"];
  if (languages.includes("python")) files.push("husk-monty");
  if (languages.some((l) => l !== "python")) files.push("husk-wasm");
  if (languages.includes("javascript") || languages.includes("typescript")) files.push("js.cwasm");
  if (languages.includes("typescript")) files.push("strip.cwasm");
  if (languages.includes("cpython")) files.push("py.cwasm");
  return files.sort();
}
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
    const path = join(dir, "node_modules/@bytewaveco/husk");
    const languages = target === "all" ? Object.keys(cases) : [target];
    assert.deepEqual(
      readdirSync(join(path, "bin", "native")).sort(),
      expectedNative(languages),
    );
    const modules = readdirSync(join(path, "sdk"));
    for (const key of Object.keys(cases))
      assert.equal(modules.includes(key + ".js"), languages.includes(key));
    for (const lang of languages) {
      const [fn, code, worker] = cases[lang];
      const program = `import { ${fn} } from "@bytewaveco/husk";\nimport {run} from "@bytewaveco/husk/${lang}";\nimport assert from "node:assert/strict";\nassert.equal(run,${fn});\nassert.deepEqual(await run({code:${JSON.stringify(code)},input:6}),{ok:true,value:7});`;
      const script =
        worker === "ts" || worker === "js"
          ? 'return host("test",fs.readText("/input/name"))'
          : 'return host("test",read_text("/input/name"))';
      writeFileSync(
        join(dir, "consumer.mjs"),
        program +
          `
      import {filesystem} from "@bytewaveco/husk/vfs"
      import {capability} from "@bytewaveco/husk/host"
      import {limits, defaultLimits, maxLimits} from "@bytewaveco/husk/core"
      import {createRuntime} from "@bytewaveco/husk/${lang}"
      assert.equal(limits.maxHostCalls,256)
      assert.equal(defaultLimits.maxMemoryBytes,67108864)
      assert.equal(maxLimits.maxFuel,100000000000)
      const rt = createRuntime({limits:{timeoutMs:3000}})
      assert.equal(rt.limits.timeoutMs,3000)
      assert.equal(rt.limits.maxMemoryBytes,defaultLimits.maxMemoryBytes)
      await rt.close()
      const result=await run({code:${JSON.stringify(script)},filesystem:filesystem({files:{"/input/name":"test"},outputs:[]}),host:{test:capability({parse:v=>v,run:v=>v+"!",result:v=>v})}})
      assert.deepEqual(result,{ok:true,value:"test!",files:{}})
      `,
      );
      execFileSync(process.execPath, ["consumer.mjs"], { cwd: dir, timeout: 5000 });
      writeFileSync(
        join(dir, "consumer.mts"),
        `import { ${fn}, type Result, type Runtime } from "@bytewaveco/husk";import {run, createRuntime, defaultLimits} from "@bytewaveco/husk/${lang}"; const rt: Runtime = createRuntime({ limits: { timeoutMs: defaultLimits.timeoutMs } }); const result:Result=await rt.run({code:"return 1"}); await rt.close(); void ${fn}; void run; void result;`,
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
            contents: `import { ${fn} } from "@bytewaveco/husk";const result=await ${fn}({code:${JSON.stringify(code)},input:6});if(result.value!==7)throw Error(JSON.stringify(result))`,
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
          assert.equal(js.includes("@bytewaveco/husk/worker-" + id), worker === id);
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
        `import {run} from "@bytewaveco/husk/${languages[0]}";const result=await run({code:"return 1", filesystem:{files:[],outputs:[],maxFiles:1,maxBytes:10,maxOps:2}});if(result.error!=="runtime")throw Error(JSON.stringify(result))`,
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

  // Verify the cross-platform JS wrapper + native platform package layout.
  if (!selected.length) {
    const nativeName = "husk-" + process.platform + "-" + process.arch;
    const nativePkgName = "@bytewaveco/" + nativeName;
    const dir = join(directory, "platform-split");
    mkdirSync(dir);
    const wrapperPack = JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], {
        cwd: resolve("dist/platform/husk"),
        encoding: "utf8",
      }),
    )[0];
    const nativePack = JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], {
        cwd: resolve("dist/platform", nativeName),
        encoding: "utf8",
      }),
    )[0];
    const wrapperArchive = join(dir, wrapperPack.filename);
    const nativeArchive = join(dir, nativePack.filename);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: {
          "@bytewaveco/husk": "file:" + wrapperArchive,
          [nativePkgName]: "file:" + nativeArchive,
        },
      }),
    );
    execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: dir,
    });
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";
import { runTypeScript, runJavaScript, runPython, runCPython } from "@bytewaveco/husk";
import { filesystem } from "@bytewaveco/husk/vfs";
for (const [fn, code] of [
  [runTypeScript, "const x: number = input; return x + 1"],
  [runJavaScript, "return input + 1"],
  [runPython, "return input + 1"],
  [runCPython, "return input + 1"],
]) {
  assert.deepEqual(await fn({ code, input: 6, filesystem: filesystem({ outputs: [] }) }), { ok: true, value: 7, files: {} });
}`,
      ],
      { cwd: dir, timeout: 10000 },
    );
    // Move the platform package to where only husk itself can resolve it, as
    // pnpm lays it out. Bundled code must still find it from the application.
    const nested = join(dir, "node_modules/@bytewaveco/husk/node_modules", nativePkgName);
    mkdirSync(dirname(nested), { recursive: true });
    renameSync(join(dir, "node_modules", nativePkgName), nested);
    const nestedProgram = `import { runJavaScript } from "@bytewaveco/husk"; const r = await runJavaScript({ code: "return input", input: 7 }); if (r.value !== 7) throw Error(JSON.stringify(r));`;
    execFileSync(process.execPath, ["--input-type=module", "-e", nestedProgram], {
      cwd: dir,
      timeout: 5000,
    });
    const expectRuntimeError = (env) =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { runJavaScript } from "@bytewaveco/husk"; const r = await runJavaScript({ code: "return 1" }); if (r.error !== "runtime") throw Error(JSON.stringify(r));`,
        ],
        { cwd: dir, timeout: 5000, env: { ...process.env, ...env } },
      );
    // Without the platform package, a copy in a global folder must not be used.
    const elsewhere = join(dir, "global");
    mkdirSync(join(elsewhere, "@bytewaveco"), { recursive: true });
    renameSync(nested, join(elsewhere, nativePkgName));
    expectRuntimeError({ NODE_PATH: elsewhere });
    renameSync(join(elsewhere, nativePkgName), nested);
    if (bundler) {
      bundler.buildSync({
        absWorkingDir: dir,
        stdin: { contents: nestedProgram, resolveDir: dir },
        bundle: true,
        format: "esm",
        platform: "node",
        external: ["@pydantic/monty"],
        outfile: "build/server/bundle.mjs",
      });
      execFileSync(process.execPath, ["build/server/bundle.mjs"], { cwd: dir, timeout: 5000 });
    }
    // Verify version mismatch between wrapper and platform package fails closed
    // even when all worker exports remain intact.
    const setVersion = (path, version) => {
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...manifest, version }, null, 2));
    };
    setVersion(join(nested, "package.json"), "0.0.0-mismatch");
    expectRuntimeError();
    // The code's own version counts, not that of the wrapper installed beside it.
    setVersion(join(dir, "node_modules/@bytewaveco/husk/package.json"), "0.0.0-mismatch");
    expectRuntimeError();
    renameSync(wrapperArchive, resolve("dist", "husk-sdk.tgz"));
    renameSync(nativeArchive, resolve("dist", nativeName + ".tgz"));
    console.log(
      "platform-split passed",
      "sdk packed",
      wrapperPack.size,
      "native packed",
      nativePack.size,
    );
  }
} finally {
  rmSync(directory, { force: true, recursive: true });
}
