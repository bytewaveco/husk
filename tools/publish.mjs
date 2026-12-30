// Publish the archives CI built: the native packages first, then the SDK that
// depends on them. Rerunning after a partial failure skips what is already up.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const dryRun = process.argv.includes("--dry-run");
const { name, version, publishConfig } = JSON.parse(readFileSync("package.json", "utf8"));
// Pass these explicitly: npm does not report publishConfig's tag for an archive.
const options = ["--access", publishConfig.access, "--tag", publishConfig.tag ?? "latest"];
const npm = (args, stdio = "inherit") => execFileSync("npm", args, { encoding: "utf8", stdio });

// Check every archive before uploading any: npm never frees a version once used.
const packages = ["darwin-arm64", "linux-arm64", "linux-x64", "sdk"].map((suffix) => {
  const archive = "dist/husk-" + suffix + ".tgz";
  const manifest = JSON.parse(
    execFileSync("tar", ["-xzOf", archive, "package/package.json"], { encoding: "utf8" }),
  );
  const id = suffix === "sdk" ? name : name + "-" + suffix;
  if (manifest.name !== id || manifest.version !== version)
    throw Error(`${archive} holds ${manifest.name}@${manifest.version}, not ${id}@${version}`);
  return { id, archive };
});

function published(id) {
  try {
    // npm prints a bare string instead of an array for a single version.
    return [JSON.parse(npm(["view", id, "versions", "--json"], "pipe"))].flat().includes(version);
  } catch (error) {
    if (String(error.stdout).includes("E404")) return false;
    throw error;
  }
}

if (!dryRun && published(name)) throw Error(`${name}@${version} is already published`);
for (const { id, archive } of packages) {
  if (dryRun) npm(["publish", "./" + archive, ...options, "--dry-run"]);
  else {
    if (!published(id)) npm(["publish", "./" + archive, ...options]);
    // Until there is a stable release, `latest` follows the newest candidate, so
    // that a plain `npm install` does not get an older one.
    npm(["dist-tag", "add", id + "@" + version, "latest"]);
  }
}
