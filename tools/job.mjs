// Single-job container. Only the operator chooses the runner. No host grants.
import { runJavaScript, runTypeScript, runPython, runCPython } from "husk";
import { filesystem } from "husk/vfs";
const runners = new Map([
  ["typescript", runTypeScript],
  ["javascript", runJavaScript],
  ["python", runPython],
  ["cpython", runCPython],
]);
const invalid = { ok: false, error: "invalid" };
async function job() {
  const run = runners.get(process.argv[2]);
  if (!run) return invalid;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if ((bytes += chunk.length) > 26_214_400) return invalid;
    chunks.push(chunk);
  }
  const request = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).some(
      (key) => !["code", "input", "timeoutMs", "maxOutputBytes", "filesystem"].includes(key),
    )
  )
    return invalid;
  if (request.filesystem !== undefined) {
    if (!Array.isArray(request.filesystem?.outputs)) return invalid;
    request.filesystem = filesystem(request.filesystem);
  }
  return run(request);
}
const result = await job().catch(() => invalid);
process.stdout.write(JSON.stringify(result) + "\n");
if (!result.ok) process.exitCode = 1;
