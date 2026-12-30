// Single-job container. Only the operator chooses the runner. No host grants.
const allowed = new Set(["typescript", "javascript", "python", "cpython"]);
const allowedKeys = new Set(["code", "input", "limits", "timeoutMs", "maxOutputBytes", "filesystem"]);
const invalid = (message) => ({ ok: false, error: "invalid", message });

async function job() {
  const lang = process.argv[2];
  if (!lang || !allowed.has(lang)) {
    return invalid(
      `Unsupported runtime "${String(lang ?? "")}". Pass one of: typescript, javascript, python, cpython.`,
    );
  }
  const [{ run }, chunks] = await Promise.all([
    import("@bytewaveco/husk/" + lang),
    (async () => {
      const parts = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        if ((bytes += chunk.length) > 26_214_400) {
          throw Error("Container request envelope exceeded 25 MiB limit.");
        }
        parts.push(chunk);
      }
      return parts;
    })(),
  ]);
  let request;
  try {
    request = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return invalid("Container stdin must contain valid UTF-8 JSON.");
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return invalid("Container request must be a JSON object.");
  }
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) {
      return invalid(
        `Request field "${key}" is not permitted in single-job container mode (allowed fields: ${[...allowedKeys].join(", ")}).`,
      );
    }
  }
  if (request.filesystem !== undefined) {
    if (!Array.isArray(request.filesystem?.outputs)) {
      return invalid('Request "filesystem.outputs" must be an array of "/output/..." paths.');
    }
    const { filesystem } = await import("@bytewaveco/husk/vfs");
    request.filesystem = filesystem(request.filesystem);
  }
  return run(request);
}

const result = await job().catch((err) =>
  invalid(err instanceof Error && err.message ? err.message : "Invalid container request."),
);
process.stdout.write(JSON.stringify(result) + "\n");
if (!result.ok) process.exitCode = 1;
