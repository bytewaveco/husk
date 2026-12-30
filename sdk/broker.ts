import { spawn } from "node:child_process";
import { encodeInput, isJson } from "./json.ts";
import { resolveWorker, type Request, type Json } from "./core.ts";
import type { Files } from "./vfs.ts";

export class Denied extends Error {}
export type Dispatch = (op: unknown, name: unknown, data: unknown) => Promise<Json>;
export type DispatchRaw = (op: unknown, name: unknown, data: unknown) => Promise<string>;
function bounded(n: number, cap: number) {
  return Number.isSafeInteger(n) && n >= 0 && n <= cap;
}

export function startBroker(request: Request, signal: AbortSignal, deadline: number) {
  const fs = request.filesystem;
  const grants = new Map(Object.entries(request.host ?? {}));
  const maxCalls = request.maxHostCalls ?? 16;
  const files = fs?.files ?? [],
    outputs = [...(fs?.outputs ?? [])];
  if (
    grants.size > 64 ||
    !bounded(maxCalls, 64) ||
    files.length > 256 ||
    outputs.length > 256 ||
    [...grants].some(
      ([k, v]) => !/^[$A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(k) || typeof v !== "function",
    ) ||
    outputs.some((p) => typeof p !== "string" || p.length > 256) ||
    (fs &&
      (!bounded(fs.maxOps, 1024) || !bounded(fs.maxBytes, 4194304) || !bounded(fs.maxFiles, 256)))
  )
    throw new Denied();
  let bytes = 0;
  const initial = files.map(({ path, text }) => {
    if (
      typeof path !== "string" ||
      path.length > 256 ||
      typeof text !== "string" ||
      (bytes += Buffer.byteLength(text)) > 4194304
    )
      throw new Denied();
    return { path, text };
  });
  const child = spawn(resolveWorker("@bytewaveco/husk/worker-broker"), [], {
    env: { HUSK_WALL_MS: String(Math.max(1, Math.ceil(deadline - performance.now()))) },
    cwd: "/",
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const kill = () => {
    child.kill("SIGKILL");
  };
  let broken = false;
  child.on("error", () => {
    broken = true;
  });
  child.stdin.on("error", kill);
  child.stdout.on("error", kill);
  signal.addEventListener("abort", kill, { once: true });
  const lines = child.stdout.iterator();
  function check() {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new Denied();
  }
  async function exchangeRaw(command: unknown): Promise<string> {
    check();
    child.stdin.write(JSON.stringify(command) + "\n");
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const item = await lines.next();
      if (item.done) {
        if (broken) throw Error("broker unavailable");
        throw new Denied();
      }
      const chunk: Buffer = item.value;
      if ((size += chunk.length) > 26214400) throw new Denied();
      chunks.push(chunk);
      if (chunk.at(-1) === 10) break;
    }
    check();
    const raw = (chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, size))
      .subarray(0, -1)
      .toString("utf8");
    if (raw === "null") throw new Denied();
    return raw;
  }
  async function exchange(command: unknown): Promise<unknown> {
    return JSON.parse(await exchangeRaw(command));
  }
  async function runHostEncoded(name: string, data: unknown): Promise<string> {
    if (encodeInput(data) === undefined || !isJson(data)) throw new Denied();
    const handler = grants.get(name);
    if (!handler || (await exchangeRaw({ op: "host", name, data: "" })) !== "true")
      throw new Denied();
    check();
    const response = await new Promise<Json>((resolve, reject) => {
      const abort = () => reject(new Denied());
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve()
        .then(() => {
          check();
          return handler(data, signal);
        })
        .then(resolve, () => reject(new Denied()))
        .finally(() => signal.removeEventListener("abort", abort));
    });
    check();
    const encoded = encodeInput(response);
    if (encoded === undefined) throw new Denied();
    return encoded;
  }
  const dispatch: Dispatch = async (op, name, data) => {
    if (typeof name !== "string" || name.length > 256) throw new Denied();
    if (op === "read" || op === "write") {
      if (!fs || typeof data !== "string" || Buffer.byteLength(data) > 4194304) throw new Denied();
      const result = await exchange({ op, name, data });
      if (op === "write" ? result !== true : typeof result !== "string") throw new Denied();
      return result;
    }
    if (op !== "host") throw new Denied();
    return JSON.parse(await runHostEncoded(name, data));
  };
  const dispatchRaw: DispatchRaw = async (op, name, data) => {
    if (typeof name !== "string" || name.length > 256) throw new Denied();
    if (op === "read" || op === "write") {
      if (!fs || typeof data !== "string" || Buffer.byteLength(data) > 4194304) throw new Denied();
      const raw = await exchangeRaw({ op, name, data });
      if (op === "write") {
        if (raw !== "true") throw new Denied();
        return raw;
      }
      if (typeof JSON.parse(raw) !== "string") throw new Denied();
      return raw;
    }
    if (op !== "host") throw new Denied();
    return runHostEncoded(name, data);
  };
  return {
    dispatch,
    dispatchRaw,
    async initialize() {
      if (
        (await exchangeRaw({
          files: initial,
          outputs,
          maxFiles: fs?.maxFiles ?? 0,
          maxBytes: fs?.maxBytes ?? 0,
          maxOps: fs?.maxOps ?? 0,
          grants: [...grants.keys()],
          maxCalls,
        })) !== "true"
      )
        throw new Denied();
    },
    async finish(): Promise<Files> {
      const files = await exchange({ op: "finish", name: "", data: "" });
      if (!Array.isArray(files)) throw new Denied();
      return Object.freeze(
        Object.fromEntries(
          files.map((file) => {
            if (!file || typeof file.text !== "string" || !outputs.includes(file.path))
              throw new Denied();
            return [file.path, file.text];
          }),
        ),
      );
    },
    async close() {
      signal.removeEventListener("abort", kill);
      kill();
      await closed;
    },
  };
}
