import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";

const { name, version, engines, type, sideEffects, devDependencies } = JSON.parse(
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
  const exports = { ".": "./sdk/" + (target === "all" ? "index" : target) + ".js" };
  Object.assign(exports, {
    "./core": "./sdk/public.js",
    "./vfs": "./sdk/vfs.js",
    "./host": "./sdk/host.js",
    "./worker-broker": "./bin/husk-broker",
  });
  copyFileSync("bin/husk-broker", dir + "/bin/husk-broker");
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
    copyFileSync(worker, dir + "/" + worker);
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
          ? { dependencies: { "@pydantic/monty": devDependencies["@pydantic/monty"] } }
          : {}),
        os: ["darwin"],
        cpu: ["arm64"],
        exports,
      },
      null,
      2,
    ) + "\n",
  );
  copyFileSync("README.md", dir + "/README.md");
  console.log("Built", dir);
}
