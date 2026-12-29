import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  cpSync,
  writeFileSync,
  existsSync,
  readFileSync,
  copyFileSync,
  renameSync,
  rmSync,
  mkdtempSync,
} from "node:fs";
import { resolve } from "node:path";

import { createRequire } from "node:module";
const mac = process.platform === "darwin";
const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
if (
  !(
    (mac && process.arch === "arm64") ||
    (process.platform === "linux" && ["arm64", "x64"].includes(process.arch))
  )
)
  throw Error("Unsupported platform");
const flags = [...(mac ? ["-mmacosx-version-min=15.0"] : []), "-O2", "-Wall", "-Wextra", "-Werror"];
const aot = [
  "compile",
  "-W",
  "fuel=1",
  "-O",
  "memory-reservation=67108864",
  "-O",
  "memory-guard-size=65536",
];
const run = (cmd, args, cwd = ".") => execFileSync(cmd, args, { cwd, stdio: "inherit" });
for (const dir of [".runtime", "bin/native", "engine/vendor"]) mkdirSync(dir, { recursive: true });
const selected = process.argv.slice(2);
const languages = selected.length
  ? [...new Set(selected)]
  : ["typescript", "javascript", "python", "cpython"];
if (!languages.every((l) => ["javascript", "typescript", "python", "cpython"].includes(l)))
  throw Error("Expected typescript, javascript, python or cpython");
const engines = languages.flatMap((l) =>
  l === "python" ? [] : [l === "cpython" ? "py" : l === "typescript" ? "ts" : "js"],
);
run("clang", [...flags, "isolation/guard.c", "-o", ".runtime/guard"]);
function wrap(name) {
  const path = "bin/husk-" + name;
  rmSync(path, { force: true });
  copyFileSync(".runtime/guard", path);
}
run("blood", ["build", "-o", resolve("bin/native/husk-broker")], "broker");
wrap("broker");
if (languages.includes("python")) {
  const req = createRequire(import.meta.resolve("@pydantic/monty"));
  const cli = req.resolve(
    "@pydantic/monty-" + process.platform + "-" + process.arch + (mac ? "" : "-gnu") + "/monty",
  );
  copyFileSync(cli, "bin/native/husk-monty");
  copyFileSync(resolve(cli, "../LICENSE"), "bin/monty-LICENSE");
  wrap("monty");
}
if (engines.includes("ts")) {
  if (!process.env.HUSK_STRIP_WASM)
    run("cargo", ["build", "--locked", "--release", "--target", "wasm32-wasip1"], "strip");
}
const wt = "wasmtime-v52.0.1-" + arch + "-" + (mac ? "macos" : "linux");
const digests = mac
  ? [
      "3b4db97627b6f58737f9fda994a861a49a38044382eaf357625233361fa57ef3",
      "225fea0c00601820a3e6a61a6cc1ad7556c48c4aaab18058901470aaf2524fbf",
    ]
  : arch === "aarch64"
    ? [
        "58149ae79333e859908004dfeeac34648bf47b69a82e255a7971693365f829ca",
        "5d4362d027f65428c39c2b79fd1f59c757770efdff33dacd6e419c56efad6bc3",
      ]
    : [
        "d9ba28a44c5eef07c6ca9290264433087895a601aef48ba7ea37d92922fdca9b",
        "a700878350b2bd6ac51396504acb7c5ef89817dd8e72f9e8a7be5888396c65e2",
      ];
const base = "https://github.com/bytecodealliance/wasmtime/releases/download/v52.0.1/";
for (const [url, digest, engine] of [
  [base + wt + ".tar.xz", digests[0]],
  [base + wt + "-c-api.tar.xz", digests[1]],
  [
    "https://github.com/quickjs-ng/quickjs/releases/download/v0.19.0/qjs-wasi.wasm",
    "bfc10fe54bea5428cc25c90284eefa06e91f48ec57c4c5c2407f838da61d4f22",
    "js",
  ],
  [
    "https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.15.3/python-3.15.3-wasi_sdk-33.zip",
    "5c16423350e8ea3fc91d197ba17a3bff79e3ff17e4378c8e47f8f69be277ae09",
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
  if (file.endsWith(".zip")) {
    rmSync(".runtime/python315", { recursive: true, force: true });
    run("unzip", ["-q", file, "-d", ".runtime/python315"]);
    rmSync("bin/stdlib", { recursive: true, force: true });
    cpSync(".runtime/python315/lib", "bin/stdlib", { recursive: true });
    writeFileSync("bin/stdlib/python3.15/lib-dynload/keep", "");
    copyFileSync(".runtime/python315/LICENSE", "bin/cpython-LICENSE");
  }
  if (file.endsWith(".xz")) run("tar", ["xf", file, "-C", ".runtime"]);
}
const api = ".runtime/" + wt + "-c-api";
if (engines.length) copyFileSync(api + "/lib/libwasmtime.a", "engine/vendor/libwasmtime.a");
if (engines.includes("ts"))
  run(".runtime/" + wt + "/wasmtime", [
    ...aot,
    process.env.HUSK_STRIP_WASM ?? "strip/target/wasm32-wasip1/release/husk-strip.wasm",
    "-o",
    ".runtime/strip.cwasm",
  ]);
for (const name of engines) {
  const source = name === "py" ? "python315/python" : "qjs-wasi";
  run(".runtime/" + wt + "/wasmtime", [
    ...aot,
    ".runtime/" + source + ".wasm",
    "-o",
    ".runtime/" + (name === "ts" ? "js" : name) + ".cwasm",
  ]);
  const dir = mkdtempSync(".runtime/build-");
  try {
    const temp = resolve(dir, "husk");
    run("clang", [
      ...flags,
      "-I" + api + "/include",
      "-DHUSK_TYPESCRIPT=" + Number(name === "ts"),
      "-DHUSK_PYTHON=" + Number(name === "py"),

      "-c",
      "engine/adapter.c",
      "-o",
      dir + "/adapter.o",
    ]);
    run("ar", ["rcs", dir + "/libhusk_adapter.a", dir + "/adapter.o"]);
    renameSync(dir + "/libhusk_adapter.a", "engine/vendor/libhusk_adapter.a");
    run("blood", ["build", "-o", temp], "engine");
    run("strip", ["-x", temp]);
    if (mac) run("codesign", ["-s", "-", "-f", temp]);
    if (mac) run("codesign", ["--verify", temp]);
    renameSync(temp, "bin/native/husk-" + name);
    wrap(name);
    const input = JSON.stringify({
      files: false,
      rpc: false,
      language: name === "py" ? "python" : name === "ts" ? "typescript" : "javascript",
      source: name === "ts" ? "const n:number=input; return n+1" : "return input + 1",
      input: "6",
      output: 1,
    });
    if (execFileSync("bin/husk-" + name, { input, encoding: "utf8", timeout: 5000 }) !== "7")
      throw Error("Worker failed smoke test");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}
run(process.execPath, ["tools/package.mjs", ...selected]);
