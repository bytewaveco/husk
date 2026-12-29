import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  existsSync,
  readFileSync,
  copyFileSync,
  renameSync,
  rmSync,
  mkdtempSync,
} from "node:fs";
import { resolve } from "node:path";

if (process.platform !== "darwin" || process.arch !== "arm64")
  throw Error("Prototype target is Apple Silicon");
const run = (cmd, args, cwd = ".") => execFileSync(cmd, args, { cwd, stdio: "inherit" });
for (const dir of [".runtime", "bin", "engine/vendor"]) mkdirSync(dir, { recursive: true });
const selected = process.argv.slice(2);
const languages = selected.length
  ? [...new Set(selected)]
  : ["typescript", "javascript", "python", "cpython"];
if (!languages.every((l) => ["javascript", "typescript", "python", "cpython"].includes(l)))
  throw Error("Expected typescript, javascript, python or cpython");
const engines = languages.flatMap((l) =>
  l === "python" ? [] : [l === "cpython" ? "py" : l === "typescript" ? "ts" : "js"],
);
run("blood", ["build", "-o", resolve("bin/husk-broker")], "broker");
if (engines.includes("ts")) {
  run("cargo", ["build", "--locked", "--release", "--target", "wasm32-wasip1"], "strip");
}
const wt = "wasmtime-v52.0.1-aarch64-macos";
const base = "https://github.com/bytecodealliance/wasmtime/releases/download/v52.0.1/";
for (const [url, digest, engine] of [
  [base + wt + ".tar.xz", "3b4db97627b6f58737f9fda994a861a49a38044382eaf357625233361fa57ef3"],
  [base + wt + "-c-api.tar.xz", "225fea0c00601820a3e6a61a6cc1ad7556c48c4aaab18058901470aaf2524fbf"],
  [
    "https://github.com/quickjs-ng/quickjs/releases/download/v0.19.0/qjs-wasi.wasm",
    "bfc10fe54bea5428cc25c90284eefa06e91f48ec57c4c5c2407f838da61d4f22",
    "js",
  ],
  [
    "https://github.com/vmware-archive/webassembly-language-runtimes/releases/download/python/3.12.0%2B20231211-040d5a6/python-3.12.0.wasm",
    "e5dc5a398b07b54ea8fdb503bf68fb583d533f10ec3f930963e02b9505f7a763",
    "py",
  ],
]) {
  if (
    !engines.length ||
    (engine && !engines.includes(engine) && !(engine === "js" && engines.includes("ts")))
  )
    continue;
  const file = ".runtime/" + url.split("/").pop();
  if (!existsSync(file)) {
    const tmp = file + "." + process.pid;
    try {
      run("curl", ["-fsSL", "--retry", "2", url, "-o", tmp]);
      if (createHash("sha256").update(readFileSync(tmp)).digest("hex") !== digest)
        throw Error("Bad download " + url);
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== digest)
    throw Error("Bad digest " + file);
  if (file.endsWith(".xz")) run("tar", ["xf", file, "-C", ".runtime"]);
}
const api = ".runtime/" + wt + "-c-api";
if (engines.length) copyFileSync(api + "/lib/libwasmtime.a", "engine/vendor/libwasmtime.a");
if (engines.includes("ts"))
  run(".runtime/" + wt + "/wasmtime", [
    "compile",
    "-W",
    "fuel=1",
    "strip/target/wasm32-wasip1/release/husk-strip.wasm",
    "-o",
    ".runtime/strip.cwasm",
  ]);
for (const name of engines) {
  const source = name === "py" ? "python-3.12.0" : "qjs-wasi";
  run(".runtime/" + wt + "/wasmtime", [
    "compile",
    "-W",
    "fuel=1",
    ".runtime/" + source + ".wasm",
    "-o",
    ".runtime/" + (name === "ts" ? "js" : name) + ".cwasm",
  ]);
  const dir = mkdtempSync(".runtime/build-");
  try {
    const temp = resolve(dir, "husk");
    run("clang", [
      "-mmacosx-version-min=15.0",
      "-I" + api + "/include",
      "-DHUSK_TYPESCRIPT=" + Number(name === "ts"),
      "-DHUSK_PYTHON=" + Number(name === "py"),
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-c",
      "engine/adapter.c",
      "-o",
      dir + "/adapter.o",
    ]);
    run("ar", ["rcs", dir + "/libhusk_adapter.a", dir + "/adapter.o"]);
    renameSync(dir + "/libhusk_adapter.a", "engine/vendor/libhusk_adapter.a");
    run("blood", ["build", "-o", temp], "engine");
    run("strip", ["-x", temp]);
    run("codesign", ["-s", "-", "-f", temp]);
    run("codesign", ["--verify", temp]);
    const input = JSON.stringify({
      files: false,
      rpc: false,
      language: name === "py" ? "python" : name === "ts" ? "typescript" : "javascript",
      source: name === "ts" ? "const n:number=input; return n+1" : "return input + 1",
      input: "6",
      output: 1,
    });
    if (execFileSync(temp, { input, encoding: "utf8", timeout: 5000 }) !== "7")
      throw Error("Worker failed smoke test");
    renameSync(temp, "bin/husk-" + name);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}
run(process.execPath, ["tools/package.mjs", ...selected]);
