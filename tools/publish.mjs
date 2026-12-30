// Publish the archives CI built: the native packages first, then the SDK that
// depends on them. Rerunning the same archives finishes a partial release.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const dryRun = process.argv.includes("--dry-run");
const { name, version, publishConfig } = JSON.parse(readFileSync("package.json", "utf8"));
const parts = /^\d+\.\d+\.\d+(?:-([a-z]+)\.\d+)?$/.exec(version);
if (!parts) throw Error(version + " must look like 1.2.3 or 1.2.3-rc.4");
const label = parts[1];
const tag = publishConfig.tag ?? "latest";
if (tag !== (label ?? "latest"))
  throw Error(`${version} cannot be published as ${tag}. Set publishConfig.tag to match.`);
// Pass these explicitly: npm does not report publishConfig's tag for an archive.
const options = ["--access", publishConfig.access, "--tag", tag];
const npm = (...args) => execFileSync("npm", args, { stdio: "inherit" });

function view(spec, field) {
  try {
    const text = execFileSync("npm", ["view", spec, field, "--json"], { encoding: "utf8" });
    return text.trim() ? JSON.parse(text) : undefined;
  } catch (error) {
    if (String(error.stdout).includes('"E404"')) return undefined;
    throw error;
  }
}

// Whether version a is older than b. A prerelease is older than its release.
function older(a, b) {
  const [[coreA, preA = "~"], [coreB, preB = "~"]] = [a, b].map((v) => v.split(/-(.*)/s));
  const compare = (x, y) => x.localeCompare(y, "en", { numeric: true });
  if (coreA !== coreB) return compare(coreA, coreB) < 0;
  if (preA === "~" || preB === "~") return preA !== "~" && preB === "~";
  return compare(preA, preB) < 0;
}

// Check every archive before uploading any: npm never frees a version once used.
const packages = ["darwin-arm64", "linux-arm64", "linux-x64", "sdk"].map((suffix) => {
  const archive = "./dist/husk-" + suffix + ".tgz";
  const manifest = JSON.parse(
    execFileSync("tar", ["-xzOf", archive, "package/package.json"], { encoding: "utf8" }),
  );
  const id = suffix === "sdk" ? name : name + "-" + suffix;
  if (manifest.name !== id || manifest.version !== version)
    throw Error(`${archive} holds ${manifest.name}@${manifest.version}, not ${id}@${version}`);
  return { id, archive };
});

if (dryRun) {
  for (const { archive } of packages) npm("publish", archive, ...options, "--dry-run");
  process.exit();
}

// Until there is a stable release, `latest` follows the newest candidate, so
// that a plain `npm install` does not get an older one.
let follow = true;
for (const item of packages) {
  const integrity = view(item.id + "@" + version, "dist.integrity");
  const built = "sha512-" + createHash("sha512").update(readFileSync(item.archive)).digest("base64");
  if (integrity && integrity !== built)
    throw Error(`${item.id}@${version} is already published from another build. Use a new version.`);
  item.published = Boolean(integrity);
  const tags = view(item.id, "dist-tags") ?? {};
  for (const current of [tags[tag], tags.latest])
    if (current && older(version, current))
      throw Error(`${version} is older than ${item.id}@${current}`);
  if (label && tags.latest && !tags.latest.includes("-")) follow = false;
}

for (const { id, archive, published } of packages) {
  if (published) npm("dist-tag", "add", id + "@" + version, tag);
  else npm("publish", archive, ...options);
  if (follow && tag !== "latest") npm("dist-tag", "add", id + "@" + version, "latest");
}
