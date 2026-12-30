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
const guardFlags = [
  ...(mac ? ["-mmacosx-version-min=15.0"] : []),
  "-Os",
  "-Wall",
  "-Wextra",
  "-Werror",
];
const wasmFeatures = [
  "-W",
  "gc-support=n",
  "-W",
  "gc=n",
  "-W",
  "function-references=n",
  "-W",
  "exceptions=n",
  "-W",
  "legacy-exceptions=n",
  "-W",
  "component-model=n",
  "-W",
  "component-model-async=n",
  "-W",
  "concurrency-support=n",
  "-W",
  "threads=n",
  "-W",
  "shared-memory=n",
];
const aotTarget = mac
  ? "aarch64-apple-darwin"
  : arch === "aarch64"
    ? "aarch64-unknown-linux-gnu"
    : "x86_64-unknown-linux-gnu";
const aot = [
  "compile",
  "--target",
  aotTarget,
  "-W",
  "fuel=1",
  ...wasmFeatures,
  "-O",
  "memory-reservation=268435456",
  "-O",
  "memory-reservation-for-growth=0",
  "-O",
  "memory-guard-size=65536",
  "-D",
  "address-map=n",
  "-C",
  "native-unwind-info=n",
];
const run = (cmd, args, cwd = ".", env = process.env) =>
  execFileSync(cmd, args, { cwd, env, stdio: "inherit" });

const bloodHelp = execFileSync("blood", ["build", "--help"], { encoding: "utf8" });
const bloodSupportsOpt = bloodHelp.includes("--opt") && bloodHelp.includes("--lto");
function buildBlood(cwd, out, opt) {
  const args = ["build", ...(bloodSupportsOpt ? ["--opt", opt, "--lto", "full"] : []), "-o", out];
  const env =
    !mac && arch === "aarch64" && !process.env.BLOOD_CPU
      ? { ...process.env, BLOOD_CPU: "generic" }
      : process.env;
  run("blood", args, cwd, env);
  run("strip", ["-x", out]);
  if (mac) {
    run("codesign", ["-s", "-", "-f", out]);
    run("codesign", ["--verify", out]);
  }
}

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

run("clang", [...guardFlags, "isolation/guard.c", "-o", ".runtime/guard"]);
run("strip", ["-x", ".runtime/guard"]);
if (mac) {
  run("codesign", ["-s", "-", "-f", ".runtime/guard"]);
  run("codesign", ["--verify", ".runtime/guard"]);
}
function wrap(name) {
  const path = "bin/husk-" + name;
  rmSync(path, { force: true });
  copyFileSync(".runtime/guard", path);
}

buildBlood("broker", resolve("bin/native/husk-broker"), "z");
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

if (engines.includes("ts") && !process.env.HUSK_STRIP_WASM) {
  run("cargo", ["build", "--locked", "--release", "--target", "wasm32-wasip1"], "strip");
}

if (engines.length && !process.env.HUSK_WASMTIME_LIB) {
  const cargoEnv = mac ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: "15.0" } : process.env;
  run("cargo", ["build", "--locked", "--release"], "engine/runtime", cargoEnv);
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
  const name = url.split("/").pop();
  const file = ".runtime/" + name;
  const cached = process.env.HUSK_CACHE_DIR ? resolve(process.env.HUSK_CACHE_DIR, name) : null;
  if (!existsSync(file) && cached && existsSync(cached)) copyFileSync(cached, file);
  if (!existsSync(file)) {
    const tmp = file + "." + process.pid;
    try {
      run("curl", ["-fsSL", "--retry", "2", url, "-o", tmp]);
      if (createHash("sha256").update(readFileSync(tmp)).digest("hex") !== digest)
        throw Error("Bad download " + url);
      renameSync(tmp, file);
      if (cached) {
        mkdirSync(process.env.HUSK_CACHE_DIR, { recursive: true });
        copyFileSync(file, cached);
      }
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
  if (file.endsWith(".xz")) {
    const extracted = file.replace(/\.tar\.xz$/, "");
    if (!existsSync(extracted)) run("tar", ["xf", file, "-C", ".runtime"]);
  }
}

const api = ".runtime/" + wt + "-c-api";
const wasmtimeBin = ".runtime/" + wt + "/wasmtime";

// Non-WASI, interactive, debugger, and asset-heavy stdlib entries omitted from CPython WASI.
const stdlibPrune = [
  "profiling",
  "pydoc_data",
  "_pyrepl",
  "ctypes",
  "multiprocessing",
  "wsgiref",
  "dbm",
  "sqlite3",
  "__phello__",
  "turtle.py",
  "pdb.py",
  "doctest.py",
  "cProfile.py",
  "profile.py",
  "pstats.py",
  "trace.py",
  "tracemalloc.py",
  "bdb.py",
  "cmd.py",
  "rlcompleter.py",
  "webbrowser.py",
  "antigravity.py",
  "this.py",
  "ftplib.py",
  "poplib.py",
  "imaplib.py",
  "smtplib.py",
  "pty.py",
  "tty.py",
  "tabnanny.py",
  "modulefinder.py",
  "pyclbr.py",
  "zipapp.py",
  "mailbox.py",
  "netrc.py",
  "getpass.py",
  "__hello__.py",
  "_aix_support.py",
  "_android_support.py",
  "_apple_support.py",
  "_ios_support.py",
  "_osx_support.py",
  "tomllib/mypy.ini",
];

if (engines.length) {
  const libWasmtime =
    process.env.HUSK_WASMTIME_LIB ?? "engine/runtime/target/release/libwasmtime.a";
  copyFileSync(libWasmtime, "engine/vendor/libwasmtime.a");

  if (engines.includes("ts")) {
    run(wasmtimeBin, [
      ...aot,
      process.env.HUSK_STRIP_WASM ?? "strip/target/wasm32-wasip1/release/husk-strip.wasm",
      "-o",
      ".runtime/strip.cwasm",
    ]);
    copyFileSync(".runtime/strip.cwasm", "bin/native/strip.cwasm");
  }
  if (engines.includes("js") || engines.includes("ts")) {
    run(wasmtimeBin, [...aot, ".runtime/qjs-wasi.wasm", "-o", ".runtime/js.cwasm"]);
    copyFileSync(".runtime/js.cwasm", "bin/native/js.cwasm");
  }
  if (engines.includes("py")) {
    run(wasmtimeBin, [...aot, ".runtime/python315/python.wasm", "-o", ".runtime/py.cwasm"]);
    copyFileSync(".runtime/py.cwasm", "bin/native/py.cwasm");
    for (const rel of stdlibPrune) {
      rmSync("bin/stdlib/python3.15/" + rel, { recursive: true, force: true });
    }
    // Precompile stdlib to legacy .pyc (optimize=0 preserves assert in user code)
    // and remove .py sources so CPython never parses stdlib source at runtime.
    // Pass -B so compileall's own imports do not emit redundant __pycache__ files.
    run(wasmtimeBin, [
      "run",
      "--allow-precompiled",
      "-W",
      "fuel=100000000000",
      ...wasmFeatures,
      "-O",
      "memory-reservation=268435456",
      "-O",
      "memory-reservation-for-growth=0",
      "-O",
      "memory-guard-size=65536",
      "-C",
      "native-unwind-info=n",
      "--dir",
      resolve("bin/stdlib") + "::/lib",
      ".runtime/py.cwasm",
      "-I",
      "-B",
      "-S",
      "-c",
      'import compileall, pathlib, sys; ok = compileall.compile_dir("/lib/python3.15", quiet=1, legacy=True, optimize=0); sys.exit(0 if ok else 1)',
    ]);
    run(wasmtimeBin, [
      "run",
      "--allow-precompiled",
      "-W",
      "fuel=100000000000",
      ...wasmFeatures,
      "-O",
      "memory-reservation=268435456",
      "-O",
      "memory-reservation-for-growth=0",
      "-O",
      "memory-guard-size=65536",
      "-C",
      "native-unwind-info=n",
      "--dir",
      resolve("bin/stdlib") + "::/lib",
      ".runtime/py.cwasm",
      "-I",
      "-B",
      "-S",
      "-c",
      'import pathlib, shutil; [p.unlink() for p in pathlib.Path("/lib/python3.15").rglob("*.py")]; [shutil.rmtree(p) for p in pathlib.Path("/lib/python3.15").rglob("__pycache__")]',
    ]);
  }

  const dir = mkdtempSync(".runtime/build-");
  try {
    const temp = resolve(dir, "husk-wasm");
    run("clang", [
      ...flags,
      "-I" + api + "/include",
      "-c",
      "engine/adapter.c",
      "-o",
      dir + "/adapter.o",
    ]);
    run("ar", ["rcs", dir + "/libhusk_adapter.a", dir + "/adapter.o"]);
    renameSync(dir + "/libhusk_adapter.a", "engine/vendor/libhusk_adapter.a");
    buildBlood("engine", temp, "s");
    renameSync(temp, "bin/native/husk-wasm");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }

  for (const name of engines) {
    wrap(name);
    const input = JSON.stringify({
      files: false,
      rpc: false,
      language: name === "py" ? "python" : name === "ts" ? "typescript" : "javascript",
      source: name === "ts" ? "const n:number=input; return n+1" : "return input + 1",
      input: "6",
      output: 1,
      fuel: 2_000_000_000,
      memory: 67_108_864,
    });
    if (execFileSync("bin/husk-" + name, { input, encoding: "utf8", timeout: 5000 }) !== "7")
      throw Error("Worker failed smoke test");
  }
}

run(process.execPath, ["tools/package.mjs", ...selected]);
