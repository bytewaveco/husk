// Single-job container. Only the operator chooses the runner. No host grants.
const allowed = new Set(["typescript", "javascript", "python", "cpython"]);
const invalid = { ok: false, error: "invalid" };
async function job() {
  const lang = process.argv[2];
  if (!lang || !allowed.has(lang)) return invalid;
  const [{ run }, chunks] = await Promise.all([
    import("@bytewaveco/husk/" + lang),
    (async () => {
      const parts = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        if ((bytes += chunk.length) > 26_214_400) throw Error("too large");
        parts.push(chunk);
      }
      return parts;
    })(),
  ]);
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
    const { filesystem } = await import("@bytewaveco/husk/vfs");
    request.filesystem = filesystem(request.filesystem);
  }
  return run(request);
}
const result = await job().catch(() => invalid);
process.stdout.write(JSON.stringify(result) + "\n");
if (!result.ok) process.exitCode = 1;
