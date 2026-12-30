import { execFileSync } from "node:child_process";
import { cpSync, copyFileSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";

const { name, version, engines, type, sideEffects, dependencies } = JSON.parse(
  readFileSync("package.json", "utf8"),
);
const targets = ["typescript", "javascript", "python", "cpython"];
const requested = process.argv.slice(2);
if (requested.some((lang) => !targets.includes(lang))) throw Error("Invalid SDK target");
execFileSync("node_modules/.bin/tsrs", ["-p", "tsconfig.build.json"], { stdio: "inherit" });

const platformSuffix =
  process.platform + "-" + process.arch + (process.platform === "linux" ? "-gnu" : "");
const allPlatformPackages = [
  "husk-darwin-arm64",
  "husk-linux-arm64-gnu",
  "husk-linux-x64-gnu",
];

function copySdkFiles(dir, languages, includeIndex) {
  for (const file of [
    "core",
    "public",
    "broker",
    "json",
    "host",
    "vfs",
    "limits",
    "policy",
    ...languages,
    ...(includeIndex ? ["index"] : []),
  ]) {
    copyFileSync(".runtime/sdk/" + file + ".js", dir + "/sdk/" + file + ".js");
    const declaration = readFileSync(".runtime/sdk/" + file + ".d.ts", "utf8").replaceAll(
      '.ts"',
      '.js"',
    );
    writeFileSync(dir + "/sdk/" + file + ".d.ts", declaration);
  }
}

function copyNativeAssets(dir, languages, exports) {
  mkdirSync(dir + "/bin/native", { recursive: true });
  copyFileSync("bin/husk-broker", dir + "/bin/husk-broker");
  copyFileSync("bin/native/husk-broker", dir + "/bin/native/husk-broker");
  exports["./worker-broker"] = "./bin/husk-broker";

  const hasWasm = languages.some((l) => l !== "python");
  if (hasWasm) {
    copyFileSync("bin/native/husk-wasm", dir + "/bin/native/husk-wasm");
  }
  if (languages.includes("javascript") || languages.includes("typescript")) {
    copyFileSync("bin/native/js.cwasm", dir + "/bin/native/js.cwasm");
  }
  if (languages.includes("typescript")) {
    copyFileSync("bin/husk-ts", dir + "/bin/husk-ts");
    copyFileSync("bin/native/strip.cwasm", dir + "/bin/native/strip.cwasm");
    exports["./worker-ts"] = "./bin/husk-ts";
  }
  if (languages.includes("javascript")) {
    copyFileSync("bin/husk-js", dir + "/bin/husk-js");
    exports["./worker-js"] = "./bin/husk-js";
  }
  if (languages.includes("cpython")) {
    copyFileSync("bin/husk-py", dir + "/bin/husk-py");
    copyFileSync("bin/native/py.cwasm", dir + "/bin/native/py.cwasm");
    cpSync("bin/stdlib", dir + "/bin/stdlib", { recursive: true });
    copyFileSync("bin/cpython-LICENSE", dir + "/bin/cpython-LICENSE");
    exports["./worker-py"] = "./bin/husk-py";
  }
  if (languages.includes("python")) {
    copyFileSync("bin/husk-monty", dir + "/bin/husk-monty");
    copyFileSync("bin/native/husk-monty", dir + "/bin/native/husk-monty");
    copyFileSync("bin/monty-LICENSE", dir + "/bin/monty-LICENSE");
    exports["./worker-monty"] = "./bin/husk-monty";
  }
}

for (const target of requested.length ? requested : [...targets, "all"]) {
  const dir = "dist/" + target;
  const languages = target === "all" ? targets : [target];
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir + "/sdk", { recursive: true });
  cpSync("notices", dir + "/notices", { recursive: true });
  const exports = {
    ".": "./sdk/" + (target === "all" ? "index" : target) + ".js",
    "./core": "./sdk/public.js",
    "./vfs": "./sdk/vfs.js",
    "./host": "./sdk/host.js",
  };
  for (const language of languages) {
    exports["./" + language] = "./sdk/" + language + ".js";
  }
  copyNativeAssets(dir, languages, exports);
  copySdkFiles(dir, languages, target === "all");
  writeFileSync(
    dir + "/package.json",
    JSON.stringify(
      {
        name,
        version,
        private: true,
        type,
        sideEffects,
        engines,
        ...(languages.includes("python")
          ? { dependencies: { "@pydantic/monty": dependencies["@pydantic/monty"] } }
          : {}),
        os: [process.platform],
        cpu: [process.arch],
        ...(process.platform === "linux" ? { libc: ["glibc"] } : {}),
        exports,
      },
      null,
      2,
    ) + "\n",
  );
  copyFileSync("README.md", dir + "/README.md");
  console.log("Built", dir);
}

// Cross-platform registry layout: tiny platform-independent JS wrapper +
// platform-specific native package selected via optionalDependencies.
if (!requested.length) {
  const wrapperDir = "dist/platform/husk";
  const nativePkgName = "husk-" + platformSuffix;
  const nativeDir = "dist/platform/" + nativePkgName;
  rmSync("dist/platform", { recursive: true, force: true });
  mkdirSync(wrapperDir + "/sdk", { recursive: true });
  cpSync("notices", wrapperDir + "/notices", { recursive: true });
  copySdkFiles(wrapperDir, targets, true);
  const wrapperExports = {
    ".": "./sdk/index.js",
    "./core": "./sdk/public.js",
    "./vfs": "./sdk/vfs.js",
    "./host": "./sdk/host.js",
  };
  for (const language of targets) wrapperExports["./" + language] = "./sdk/" + language + ".js";
  writeFileSync(
    wrapperDir + "/package.json",
    JSON.stringify(
      {
        name,
        version,
        private: true,
        type,
        sideEffects,
        engines,
        dependencies: { "@pydantic/monty": dependencies["@pydantic/monty"] },
        optionalDependencies: Object.fromEntries(allPlatformPackages.map((p) => [p, version])),
        exports: wrapperExports,
      },
      null,
      2,
    ) + "\n",
  );
  copyFileSync("README.md", wrapperDir + "/README.md");

  const nativeExports = { "./package.json": "./package.json" };
  copyNativeAssets(nativeDir, targets, nativeExports);
  cpSync("notices", nativeDir + "/notices", { recursive: true });
  writeFileSync(
    nativeDir + "/package.json",
    JSON.stringify(
      {
        name: nativePkgName,
        version,
        private: true,
        type,
        os: [process.platform],
        cpu: [process.arch],
        ...(process.platform === "linux" ? { libc: ["glibc"] } : {}),
        exports: nativeExports,
      },
      null,
      2,
    ) + "\n",
  );
  console.log("Built", wrapperDir, "and", nativeDir);
}
