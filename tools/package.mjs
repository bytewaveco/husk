import { execFileSync } from "node:child_process";
import { cpSync, copyFileSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";

const { name, version, engines, type, sideEffects, dependencies } = JSON.parse(
  readFileSync("package.json", "utf8"),
);
const targets = ["typescript", "javascript", "python", "cpython"];
const requested = process.argv.slice(2);
if (requested.some((lang) => !targets.includes(lang))) throw Error("Invalid SDK target");
execFileSync("node_modules/.bin/tsrs", ["-p", "tsconfig.build.json"], { stdio: "inherit" });

for (const target of requested.length ? requested : [...targets, "all"]) {
  const dir = "dist/" + target;
  const languages = target === "all" ? targets : [target];
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir + "/bin", { recursive: true });
  mkdirSync(dir + "/sdk");
  cpSync("notices", dir + "/notices", { recursive: true });
  const exports = { ".": "./sdk/" + (target === "all" ? "index" : target) + ".js" };
  Object.assign(exports, {
    "./core": "./sdk/public.js",
    "./vfs": "./sdk/vfs.js",
    "./host": "./sdk/host.js",
    "./worker-broker": "./bin/husk-broker",
  });
  mkdirSync(dir + "/bin/native");
  function workerFiles(name) {
    for (const prefix of ["bin/", "bin/native/"])
      copyFileSync(prefix + name, dir + "/" + prefix + name);
  }
  workerFiles("husk-broker");
  if (languages.includes("cpython")) {
    cpSync("bin/stdlib", dir + "/bin/stdlib", { recursive: true });
    copyFileSync("bin/cpython-LICENSE", dir + "/bin/cpython-LICENSE");
  }
  if (languages.includes("python")) {
    exports["./worker-monty"] = "./bin/husk-monty";
    workerFiles("husk-monty");
    copyFileSync("bin/monty-LICENSE", dir + "/bin/monty-LICENSE");
  }
  for (const language of languages) {
    exports["./" + language] = "./sdk/" + language + ".js";
    if (language === "python") continue;
    const native = language === "cpython" ? "py" : language === "typescript" ? "ts" : "js";
    if (native === "js" && target === "all") {
      exports["./worker-js"] = "./bin/husk-ts";
      continue;
    }
    const worker = "bin/husk-" + native;
    exports["./worker-" + native] = "./" + worker;
    workerFiles("husk-" + native);
  }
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
    ...(target === "all" ? ["index"] : []),
  ]) {
    copyFileSync(".runtime/sdk/" + file + ".js", dir + "/sdk/" + file + ".js");
    const declaration = readFileSync(".runtime/sdk/" + file + ".d.ts", "utf8").replaceAll(
      '.ts"',
      '.js"',
    );
    writeFileSync(dir + "/sdk/" + file + ".d.ts", declaration);
  }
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
