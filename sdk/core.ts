import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { canStart, permits, settle, type Phase } from "./policy.ts";
import { isJson, encodeInput } from "./json.ts";
import type { Capability } from "./host.ts";
import type { Filesystem, Files } from "./vfs.ts";
import { Denied, startBroker, type Dispatch } from "./broker.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Request {
  code: string;
  input?: Json;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  filesystem?: Filesystem;
  host?: Readonly<Record<string, Capability>>;
  maxHostCalls?: number;
}
export type Failure =
  | "busy"
  | "invalid"
  | "cancelled"
  | "timeout"
  | "overflow"
  | "fuel"
  | "guest"
  | "runtime"
  | "syntax"
  | "denied";
export type Result = { ok: true; value: Json; files?: Files } | { ok: false; error: Failure };
export type Stage = { ok: true; data: string } | { ok: false; error: Failure };
export interface Context {
  code: string;
  input: string;
  limit: number;
  signal: AbortSignal;
  deadline: number;
  files: boolean;
  dispatch: Dispatch | undefined;
}
export type Runner = (context: Context) => Promise<Stage>;
const statuses: Record<number, Failure> = {
  1: "invalid",
  2: "guest",
  3: "overflow",
  4: "fuel",
  5: "runtime",
  6: "syntax",
};

// Large frames must be flat text transfers. Bound the amount of structure
// before JSON.parse allocates objects in the trusted Node process.
function checkFrame(buffer: Buffer) {
  let quoted = false;
  let depth = 0;
  let tokens = 0;
  for (let i = 1; i < buffer.length; i++) {
    const c = buffer[i];
    if (quoted && c === 92) {
      i++;
      continue;
    }
    if (c === 34) quoted = !quoted;
    if (quoted) continue;
    if (c === 91 || c === 123) {
      if (++depth > 65) throw new Denied();
    } else if (c === 93 || c === 125) depth--;
    else if (c === 44 && ++tokens > 32770) throw new Denied();
    if (buffer.length > 400000 && (depth > 1 || tokens > 2)) throw new Denied();
  }
}

async function serve(pipe: Duplex, dispatch: Dispatch, files: boolean) {
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of pipe) {
    const part: Buffer = chunk;
    if ((size += part.length) > (files ? 26214400 : 400000)) throw new Denied();
    chunks.push(part);
    const end = part.indexOf(10);
    if (end === -1) continue;
    const buffer = Buffer.concat(chunks, size);
    if (end !== part.length - 1 || buffer[0] !== 64) throw new Denied();
    checkFrame(buffer);
    const frame: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(1, -1)),
    );
    chunks = [];
    size = 0;
    if (!Array.isArray(frame) || frame.length !== 3) throw new Denied();
    const response = await dispatch(frame[0], frame[1], frame[2]);
    if (!pipe.destroyed) pipe.write(JSON.stringify(response) + "\n");
  }
  if (size) throw new Denied();
}

export function wasm(worker: string, language: string): Runner {
  return ({ code, input, limit, signal, dispatch, files, deadline }) =>
    new Promise((resolve) => {
      signal.throwIfAborted();
      const child = spawn(fileURLToPath(import.meta.resolve(worker)), [], {
        env: { HUSK_WALL_MS: String(Math.max(1, Math.ceil(deadline - performance.now()))) },
        cwd: "/",
        stdio: ["pipe", "pipe", "ignore", dispatch ? "pipe" : "ignore"],
      });
      if (!child.stdin || !child.stdout) {
        child.kill();
        return resolve({ ok: false, error: "runtime" });
      }
      let phase: Phase = "running";
      let failed: Failure | undefined;
      const kill = () => {
        child.kill("SIGKILL");
      };
      const cancel = () => {
        phase = settle(phase, "cancelled");
        kill();
      };
      signal.addEventListener("abort", cancel, { once: true });
      const fail = () => {
        failed = "runtime";
        kill();
      };
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      let serving: Promise<void> | undefined;
      const pipe = child.stdio[3];
      if (dispatch) {
        if (!(pipe instanceof Duplex)) fail();
        else
          serving = serve(pipe, dispatch, files).catch(() => {
            failed = "denied";
            kill();
          });
      }
      let size = 0;
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > limit) {
          phase = settle(phase, "overflow");
          kill();
          return;
        }
        chunks.push(chunk);
      });
      child.once("close", async (status, termination) => {
        // Settle the final dispatch before exporting files or ending the request.
        await serving;
        signal.removeEventListener("abort", cancel);
        if (termination === "SIGALRM") phase = settle(phase, "timeout");
        phase = settle(phase, "closed");
        if (phase !== "closed" && phase !== "running") return resolve({ ok: false, error: phase });
        if (status !== 0 || failed)
          return resolve({ ok: false, error: failed ?? statuses[status ?? -1] ?? "runtime" });
        try {
          resolve({
            ok: true,
            data: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
          });
        } catch {
          resolve({ ok: false, error: "guest" });
        }
      });
      child.stdin.end(
        JSON.stringify({ language, files, rpc: !!dispatch, source: code, input, output: limit }),
      );
    });
}

let active = 0;
export async function execute(request: Request, runner: Runner): Promise<Result> {
  if (!request || typeof request !== "object" || "language" in request)
    return { ok: false, error: "invalid" };
  const { signal, timeoutMs = 2000, maxOutputBytes: limit = 65536, code, input = null } = request;
  const invalid = { ok: false, error: "invalid" } as const;
  if (
    (signal !== undefined && !(signal instanceof AbortSignal)) ||
    !Number.isSafeInteger(timeoutMs) ||
    !Number.isSafeInteger(limit) ||
    !permits(timeoutMs, limit) ||
    typeof code !== "string" ||
    !code ||
    Buffer.byteLength(code) > 65536
  )
    return invalid;
  if (signal?.aborted) return { ok: false, error: "cancelled" };
  if (!canStart(active)) return { ok: false, error: "busy" };
  active++;
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const cancel = () => controller.abort("cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  const files = !!request.filesystem;
  let broker: ReturnType<typeof startBroker> | undefined;
  async function perform(): Promise<Result> {
    const payload = encodeInput(input);
    if (payload === undefined) return invalid;
    if (request.host || request.filesystem) {
      broker = startBroker(request, controller.signal, deadline);
      await broker.initialize();
    }
    controller.signal.throwIfAborted();
    const result = await runner({
      code,
      input: payload,
      signal: controller.signal,
      limit,
      deadline,
      files,
      dispatch: broker?.dispatch,
    });
    if (!result.ok) return result;
    if (Buffer.byteLength(result.data) > limit) return { ok: false, error: "overflow" };
    let value: unknown;
    try {
      value = JSON.parse(result.data);
    } catch {
      return { ok: false, error: "guest" };
    }
    if (!isJson(value)) return { ok: false, error: "guest" };
    if (files && broker) return { ok: true, value, files: await broker.finish() };
    return { ok: true, value };
  }
  try {
    const result = await perform().catch((err: unknown): Result => ({
      ok: false,
      error: err instanceof Denied ? "denied" : "runtime",
    }));
    if (controller.signal.reason === "cancelled") return { ok: false, error: "cancelled" };
    if (controller.signal.aborted || performance.now() >= deadline)
      return { ok: false, error: "timeout" };
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    controller.abort();
    await broker?.close();
    active--;
  }
}
