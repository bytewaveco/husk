import { spawn } from "node:child_process";
import { encodeJson, isJson } from "./json.ts";
import { resolveWorker, type Json } from "./core.ts";
import { CapabilityError, PublicCapabilityError, type Capability } from "./host.ts";
import { describeValue, maxLimits, type RuntimeLimits } from "./limits.ts";
import type { Files, Filesystem } from "./vfs.ts";

/** Maximum character length for error details embedded in denial messages. */
const MAX_DETAIL_CHARS = 2_048;

/**
 * Hard ceiling on aggregate encoded UTF-8 bytes accumulated across all
 * responses in a single parallel host batch before joining, preventing
 * worst-case `maxHostCalls * maxHostPayloadBytes` memory amplification.
 */
const MAX_BATCH_RESPONSE_BYTES = 33_554_432; // 32 MiB

/**
 * Truncates long diagnostic strings to a bounded character length.
 *
 * @param text - Raw diagnostic message.
 * @param maxChars - Maximum character length to retain.
 * @returns Sanitized, bounded text.
 */
export function truncateDetail(text: string, maxChars = MAX_DETAIL_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars - 14) + "... [truncated]";
}

/**
 * Internal error raised when a host capability or virtual filesystem policy
 * check denies a guest operation. Always carries an actionable message.
 */
export class Denied extends Error {
  constructor(message = "Operation denied by sandbox policy.") {
    super(message);
    this.name = "Denied";
  }
}

/**
 * Dispatches a parsed bridge RPC operation and returns its decoded JSON value.
 */
export type Dispatch = (op: unknown, name: unknown, data: unknown) => Promise<Json>;

/**
 * Dispatches a parsed bridge RPC operation and returns its pre-encoded JSON string.
 */
export type DispatchRaw = (op: unknown, name: unknown, data: unknown) => Promise<string>;

function bounded(n: number, min: number, max: number): boolean {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

function parseBrokerError(raw: string): string | undefined {
  if (!raw.startsWith('{"err":')) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      "err" in parsed &&
      typeof parsed.err === "string"
    ) {
      return parsed.err;
    }
  } catch {}
  return "denied";
}

function formatBrokerInitError(
  code: string,
  maxBytes: number,
  maxFiles: number,
  maxPathBytes: number,
): string {
  switch (code) {
    case "output_path":
      return `Invalid filesystem output path: every entry in filesystem.outputs must start with "/output/", contain no ".", "..", empty segments, backslashes, or control characters, and be at most ${maxPathBytes} bytes.`;
    case "file_path":
      return `Invalid initial filesystem path: every file path must be under "/input/" or listed in filesystem.outputs, contain valid segments, and be at most ${maxPathBytes} bytes.`;
    case "duplicate_file":
      return "Duplicate file path in filesystem configuration: each path may appear only once across files and snapshot.";
    case "max_bytes":
      return `Initial filesystem contents exceed maxFileBytes limit (${maxBytes} bytes). Reduce initial file sizes or increase limits.maxFileBytes (up to ${maxLimits.maxFileBytes}).`;
    case "limits":
      return `Filesystem configuration exceeds allowed limits (maxFiles=${maxFiles}, maxBytes=${maxBytes}, maxPathBytes=${maxPathBytes}).`;
    default:
      return "Broker rejected the execution policy configuration.";
  }
}

function formatBrokerOpError(
  code: string,
  op: string,
  name: string,
  cfg: {
    maxCalls: number;
    maxOps: number;
    maxBytes: number;
    maxFiles: number;
    maxPathBytes: number;
    grantNames: readonly string[];
  },
): string {
  switch (code) {
    case "ungranted": {
      const available = cfg.grantNames.length ? cfg.grantNames.join(", ") : "none";
      return `Host function "${name}" is not granted for this execution. Granted host functions: ${available}.`;
    }
    case "max_calls":
      return `Host call limit exceeded (${cfg.maxCalls} calls). Reduce host calls or increase limits.maxHostCalls (up to ${maxLimits.maxHostCalls}).`;
    case "max_ops":
      return `Filesystem operation limit exceeded (${cfg.maxOps} operations). Batch file access or increase limits.maxFileOperations (up to ${maxLimits.maxFileOperations}).`;
    case "invalid_path":
      return `Invalid virtual filesystem path "${name}": paths must start with "/input/", "/output/", or "/tmp/", contain no ".", "..", empty segments, backslashes, or control characters, and be at most ${cfg.maxPathBytes} bytes.`;
    case "not_found":
      return `File "${name}" does not exist in the virtual filesystem. Seed it under "/input/" or write it before reading.`;
    case "write_denied":
      return `Write to "${name}" was denied: "/input/" is read-only, and writes under "/output/" require listing the exact path in filesystem.outputs (use "/tmp/" for scratch files).`;
    case "max_bytes":
      return `Filesystem byte quota exceeded (${cfg.maxBytes} bytes) while writing "${name}". Write smaller files or increase limits.maxFileBytes (up to ${maxLimits.maxFileBytes}).`;
    case "max_files":
      return `Filesystem file limit exceeded (${cfg.maxFiles} files) while creating "${name}". Reuse existing files or increase limits.maxFiles (up to ${maxLimits.maxFiles}).`;
    default:
      return `Broker denied "${op}" operation for "${name}".`;
  }
}

/**
 * Active per-execution broker handle coordinating virtual filesystem state and
 * host capability accounting with the isolated Blood broker process.
 */
export interface BrokerSession {
  /** Dispatches a single RPC command or parallel `hostBatch` and returns decoded JSON. */
  readonly dispatch: Dispatch;
  /** Dispatches a single RPC command or parallel `hostBatch` and returns encoded JSON. */
  readonly dispatchRaw: DispatchRaw;
  /** Sends the execution policy to the broker process and awaits confirmation. */
  initialize(): Promise<void>;
  /** Exports all existing approved `/output/...` files after successful execution. */
  finish(): Promise<Files>;
  /** Terminates the broker subprocess and waits for it to exit. */
  close(): Promise<void>;
}

/**
 * Spawns and configures an isolated Blood broker process for a single execution
 * that uses virtual filesystem access and/or host capabilities.
 *
 * All broker pipe exchanges are serialized internally so parallel host calls
 * can safely share the broker's strict lockstep admission protocol while
 * executing application capability handlers concurrently up to
 * `limits.maxHostConcurrency`.
 *
 * @param request - Original execution request containing optional `filesystem` and `host` grants.
 * @param limits - Resolved, validated execution limits (including effective filesystem quotas).
 * @param signal - Execution abort signal triggered on timeout or caller cancellation.
 * @param deadline - Monotonic `performance.now()` timestamp for the execution deadline.
 * @returns A {@link BrokerSession} for dispatching file and host RPCs.
 * @throws {Denied} If host grants, filesystem options, or quotas violate configured limits.
 */
export function startBroker(
  fs: Filesystem | undefined,
  host: Readonly<Record<string, Capability>> | undefined,
  limits: Readonly<RuntimeLimits>,
  signal: AbortSignal,
  deadline: number,
): BrokerSession {
  let grantEntries: [string, Capability][];
  try {
    grantEntries = host ? Object.entries(host) : [];
  } catch {
    throw new Denied("Invalid host capability map: failed to read registered host capabilities.");
  }
  const grants = new Map(grantEntries);
  const grantNames = [...grants.keys()];
  const maxCalls = limits.maxHostCalls;
  const maxConcurrency = limits.maxHostConcurrency;
  const maxPayloadBytes = limits.maxHostPayloadBytes;
  const maxJsonDepth = limits.maxJsonDepth;
  const maxFiles = fs ? limits.maxFiles : 0;
  const maxBytes = fs ? limits.maxFileBytes : 0;
  const maxOps = fs ? limits.maxFileOperations : 0;
  const maxPathBytes = limits.maxPathBytes;
  const files = fs?.files ?? [];
  const outputs = [...(fs?.outputs ?? [])];

  if (grants.size > limits.maxHostGrants) {
    throw new Denied(
      `Host grant count (${grants.size}) exceeds maxHostGrants limit (${limits.maxHostGrants}). Register fewer capabilities or increase limits.maxHostGrants (up to ${maxLimits.maxHostGrants}).`,
    );
  }
  for (const [key, handler] of grants) {
    if (!/^[$A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key)) {
      throw new Denied(
        `Invalid host capability name "${key}": names must match /^[$A-Za-z_][A-Za-z0-9_.-]{0,63}$/.`,
      );
    }
    if (typeof handler !== "function") {
      throw new Denied(`Host capability "${key}" must be a function created with capability().`);
    }
  }
  if (fs) {
    if (!bounded(maxFiles, 0, maxLimits.maxFiles)) {
      throw new Denied(
        `Invalid filesystem maxFiles (${describeValue(maxFiles)}): expected a safe integer between 0 and ${maxLimits.maxFiles}.`,
      );
    }
    if (!bounded(maxBytes, 0, maxLimits.maxFileBytes)) {
      throw new Denied(
        `Invalid filesystem maxBytes (${describeValue(maxBytes)}): expected a safe integer between 0 and ${maxLimits.maxFileBytes}.`,
      );
    }
    if (!bounded(maxOps, 0, maxLimits.maxFileOperations)) {
      throw new Denied(
        `Invalid filesystem maxOperations (${describeValue(maxOps)}): expected a safe integer between 0 and ${maxLimits.maxFileOperations}.`,
      );
    }
    if (!bounded(maxPathBytes, 1, maxLimits.maxPathBytes)) {
      throw new Denied(
        `Invalid filesystem maxPathBytes (${describeValue(maxPathBytes)}): expected a safe integer between 1 and ${maxLimits.maxPathBytes}.`,
      );
    }
    if (files.length > maxFiles) {
      throw new Denied(
        `Initial filesystem file count (${files.length}) exceeds maxFiles limit (${maxFiles}). Reduce initial files or increase limits.maxFiles.`,
      );
    }
    if (outputs.length > maxLimits.maxFiles) {
      throw new Denied(
        `Filesystem outputs list length (${outputs.length}) exceeds maximum (${maxLimits.maxFiles}).`,
      );
    }
    for (const outputPath of outputs) {
      if (typeof outputPath !== "string" || Buffer.byteLength(outputPath) > maxPathBytes) {
        throw new Denied(
          `Invalid filesystem output path "${describeValue(outputPath)}": path must be a string of at most ${maxPathBytes} bytes.`,
        );
      }
    }
  }

  let initialBytes = 0;
  const initial = files.map(({ path, text }) => {
    if (typeof path !== "string" || Buffer.byteLength(path) > maxPathBytes) {
      throw new Denied(
        `Invalid initial file path "${describeValue(path)}": path must be a string of at most ${maxPathBytes} bytes.`,
      );
    }
    if (typeof text !== "string") {
      throw new Denied(`Initial file "${path}" content must be a UTF-8 string.`);
    }
    initialBytes += Buffer.byteLength(text);
    if (initialBytes > maxBytes) {
      throw new Denied(
        `Initial filesystem contents (${initialBytes} bytes) exceed maxFileBytes limit (${maxBytes} bytes). Reduce initial files or increase limits.maxFileBytes.`,
      );
    }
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
  // Account for worst-case 6x JSON escaping of control characters plus
  // escaped paths and per-entry JSON overhead in exported file snapshots.
  const maxBrokerLineBytes = Math.min(
    419_430_400,
    Math.max(26_214_400, maxBytes * 6 + maxFiles * (maxPathBytes * 2 + 64) + 65_536),
  );

  function check() {
    signal.throwIfAborted();
    if (performance.now() >= deadline) {
      throw new Denied(
        `Execution exceeded wall-clock timeout (${limits.timeoutMs} ms) during broker communication.`,
      );
    }
  }

  // Strict FIFO serialization for the lockstep broker stdio pipe so parallel
  // host calls never interleave admission checks on child.stdin/child.stdout.
  let pipeQueue: Promise<void> = Promise.resolve();
  function exchangeRaw(command: unknown): Promise<string> {
    const run = async (): Promise<string> => {
      check();
      child.stdin.write(JSON.stringify(command) + "\n");
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const item = await lines.next();
        if (item.done) {
          if (broken) throw Error("Broker worker process is unavailable.");
          throw new Denied("Broker terminated the session before answering the request.");
        }
        const chunk: Buffer = item.value;
        if ((size += chunk.length) > maxBrokerLineBytes) {
          throw new Denied(
            `Broker response frame exceeded maximum size (${maxBrokerLineBytes} bytes).`,
          );
        }
        chunks.push(chunk);
        if (chunk.at(-1) === 10) break;
      }
      check();
      return (chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, size))
        .subarray(0, -1)
        .toString("utf8");
    };
    const result = pipeQueue.then(run, run);
    pipeQueue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  const opCfg = { maxCalls, maxOps, maxBytes, maxFiles, maxPathBytes, grantNames };

  async function runHostEncoded(
    name: unknown,
    data: unknown,
    callSignal: AbortSignal,
  ): Promise<string> {
    if (typeof name !== "string" || !name || name.length > 256) {
      throw new Denied(
        "Invalid host function name: expected a non-empty string of at most 256 characters.",
      );
    }
    const argEncoded = encodeJson(data, maxPayloadBytes, maxJsonDepth, `Host call "${name}" argument`);
    if (!argEncoded.ok) {
      throw new Denied(argEncoded.message);
    }
    if (!isJson(data, maxJsonDepth)) {
      throw new Denied(`Host call "${name}" argument must be plain JSON data.`);
    }
    const handler = grants.get(name);
    if (!handler) {
      const available = grantNames.length ? grantNames.join(", ") : "none";
      throw new Denied(
        `Host function "${name}" is not granted for this execution. Granted host functions: ${available}.`,
      );
    }
    const admitted = await exchangeRaw({ op: "host", name, data: "" });
    const brokerErr = parseBrokerError(admitted);
    if (brokerErr) {
      throw new Denied(formatBrokerOpError(brokerErr, "host", name, opCfg));
    }
    if (admitted !== "true") {
      throw new Denied(`Broker denied host call "${name}".`);
    }
    check();
    const response = await new Promise<Json>((resolve, reject) => {
      if (callSignal.aborted) {
        reject(new Denied(`Host call "${name}" was aborted.`));
        return;
      }
      const abort = () => reject(new Denied(`Host call "${name}" was aborted.`));
      callSignal.addEventListener("abort", abort, { once: true });
      Promise.resolve()
        .then(() => {
          check();
          return handler(data, callSignal);
        })
        .then(resolve, (err: unknown) => {
          if (err instanceof Denied) {
            reject(err);
          } else if (err instanceof CapabilityError) {
            const detail = err.publicMessage ? `: ${truncateDetail(err.publicMessage)}` : "";
            if (err.phase === "parse") {
              reject(
                new Denied(
                  `Host capability "${name}" rejected invalid input${detail}. Check the expected argument format for "${name}".`,
                ),
              );
            } else if (err.phase === "result") {
              reject(
                new Denied(`Host capability "${name}" returned an invalid result${detail}.`),
              );
            } else {
              reject(
                new Denied(`Host capability "${name}" failed during execution${detail}.`),
              );
            }
          } else if (err instanceof PublicCapabilityError && err.message.trim()) {
            reject(
              new Denied(`Host capability "${name}" failed: ${truncateDetail(err.message)}`),
            );
          } else {
            reject(new Denied(`Host capability "${name}" failed during execution.`));
          }
        })
        .finally(() => callSignal.removeEventListener("abort", abort));
    });
    check();
    let respEncoded: ReturnType<typeof encodeJson>;
    try {
      respEncoded = encodeJson(
        response,
        maxPayloadBytes,
        maxJsonDepth,
        `Host call "${name}" response`,
      );
    } catch {
      throw new Denied(`Host capability "${name}" returned an unserializable result.`);
    }
    if (!respEncoded.ok) {
      throw new Denied(respEncoded.message);
    }
    return respEncoded.text;
  }

  async function runHostBatchEncoded(rawCalls: unknown): Promise<string> {
    if (!Array.isArray(rawCalls)) {
      throw new Denied("Parallel host call batch must be an array of [name, value] pairs.");
    }
    if (rawCalls.length === 0) return "[]";
    if (rawCalls.length > maxLimits.maxHostCalls) {
      throw new Denied(
        `Parallel host call batch size (${rawCalls.length}) exceeds maximum allowed host calls (${maxLimits.maxHostCalls}). Split the batch into smaller chunks.`,
      );
    }
    // Validate every entry (shape, function name, grant, and argument payload)
    // before invoking any handler so malformed batches have zero side effects.
    const calls: { name: string; data: Json }[] = new Array(rawCalls.length);
    for (let i = 0; i < rawCalls.length; i++) {
      const entry: unknown = rawCalls[i];
      if (!Array.isArray(entry) || entry.length < 1 || entry.length > 2) {
        throw new Denied(
          `Invalid host batch entry at index ${i}: expected [name] or [name, value].`,
        );
      }
      const name: unknown = entry[0];
      const data: unknown = entry.length > 1 ? entry[1] : null;
      if (typeof name !== "string" || !name || name.length > 256) {
        throw new Denied(
          `Invalid host function name at batch index ${i}: expected a non-empty string of at most 256 characters.`,
        );
      }
      if (!grants.has(name)) {
        const available = grantNames.length ? grantNames.join(", ") : "none";
        throw new Denied(
          `Host function "${name}" at batch index ${i} is not granted for this execution. Granted host functions: ${available}.`,
        );
      }
      const argEncoded = encodeJson(
        data,
        maxPayloadBytes,
        maxJsonDepth,
        `Host call "${name}" argument`,
      );
      if (!argEncoded.ok) {
        throw new Denied(argEncoded.message);
      }
      if (!isJson(data, maxJsonDepth)) {
        throw new Denied(`Host call "${name}" argument must be plain JSON data.`);
      }
      calls[i] = { name, data };
    }

    const batchAbort = new AbortController();
    const onParentAbort = () => batchAbort.abort(signal.reason);
    if (signal.aborted) batchAbort.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });

    const encodedResults: string[] = new Array(calls.length);
    const maxBatchResponseBytes = Math.min(
      MAX_BATCH_RESPONSE_BYTES,
      Math.max(maxPayloadBytes, maxCalls * maxPayloadBytes + calls.length + 2),
    );
    let totalResponseBytes = 2; // '[' and ']'
    let nextIndex = 0;
    let firstError: unknown;

    const workerCount = Math.min(calls.length, maxConcurrency);
    const worker = async () => {
      while (!firstError && !batchAbort.signal.aborted) {
        const idx = nextIndex++;
        if (idx >= calls.length) break;
        const call = calls[idx]!;
        try {
          const encoded = await runHostEncoded(call.name, call.data, batchAbort.signal);
          totalResponseBytes += Buffer.byteLength(encoded) + (idx > 0 ? 1 : 0);
          if (totalResponseBytes > maxBatchResponseBytes) {
            throw new Denied(
              `Aggregate parallel host batch response size (${totalResponseBytes} bytes) exceeded maximum (${maxBatchResponseBytes} bytes). Return smaller host responses or split the batch.`,
            );
          }
          encodedResults[idx] = encoded;
        } catch (err) {
          if (firstError === undefined) {
            firstError = err;
            batchAbort.abort("batch_error");
          }
          break;
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstError !== undefined) throw firstError;
      check();
      return "[" + encodedResults.join(",") + "]";
    } finally {
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  async function runFileOpRaw(op: "read" | "write", name: unknown, data: unknown): Promise<string> {
    if (!fs) {
      throw new Denied(
        `Filesystem operation "${op}" denied: no virtual filesystem was configured for this execution. Pass request.filesystem via filesystem().`,
      );
    }
    if (typeof name !== "string" || Buffer.byteLength(name) > maxPathBytes) {
      throw new Denied(
        `Invalid virtual filesystem path "${describeValue(name)}": path must be a string of at most ${maxPathBytes} bytes.`,
      );
    }
    if (typeof data !== "string") {
      throw new Denied(`Filesystem "${op}" payload for "${name}" must be a UTF-8 string.`);
    }
    if (op === "write" && Buffer.byteLength(data) > maxBytes) {
      throw new Denied(
        `File write to "${name}" (${Buffer.byteLength(data)} bytes) exceeds maxFileBytes limit (${maxBytes} bytes). Write a smaller file or increase limits.maxFileBytes.`,
      );
    }
    const raw = await exchangeRaw({ op, name, data });
    const brokerErr = parseBrokerError(raw);
    if (brokerErr) {
      throw new Denied(formatBrokerOpError(brokerErr, op, name, opCfg));
    }
    if (op === "write") {
      if (raw !== "true") throw new Denied(`File write to "${name}" failed.`);
      return raw;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      throw new Denied(`Broker returned malformed file contents for "${name}".`);
    }
    if (typeof decoded !== "string") {
      throw new Denied(`File read of "${name}" failed.`);
    }
    return raw;
  }

  const dispatchRaw: DispatchRaw = async (op, name, data) => {
    if (op === "read" || op === "write") return runFileOpRaw(op, name, data);
    if (op === "host") return runHostEncoded(name, data, signal);
    if (op === "hostBatch") return runHostBatchEncoded(data);
    throw new Denied(`Unsupported bridge operation "${describeValue(op)}".`);
  };

  const dispatch: Dispatch = async (op, name, data) => {
    return JSON.parse(await dispatchRaw(op, name, data)) as Json;
  };

  return {
    dispatch,
    dispatchRaw,
    async initialize() {
      const raw = await exchangeRaw({
        files: initial,
        outputs,
        maxFiles,
        maxBytes,
        maxOps,
        grants: grantNames,
        maxCalls,
        maxPathBytes,
      });
      const brokerErr = parseBrokerError(raw);
      if (brokerErr) {
        throw new Denied(formatBrokerInitError(brokerErr, maxBytes, maxFiles, maxPathBytes));
      }
      if (raw !== "true") {
        throw new Denied("Broker failed to initialize the execution policy.");
      }
    },
    async finish(): Promise<Files> {
      const raw = await exchangeRaw({ op: "finish", name: "", data: "" });
      const brokerErr = parseBrokerError(raw);
      if (brokerErr) {
        throw new Denied("Broker failed to finalize output file exports.");
      }
      const exported: unknown = JSON.parse(raw);
      if (!Array.isArray(exported)) {
        throw new Denied("Broker returned an invalid file export snapshot.");
      }
      return Object.freeze(
        Object.fromEntries(
          exported.map((file: unknown) => {
            if (
              !file ||
              typeof file !== "object" ||
              !("path" in file) ||
              !("text" in file) ||
              typeof file.path !== "string" ||
              typeof file.text !== "string" ||
              !outputs.includes(file.path)
            ) {
              throw new Denied("Broker returned an unapproved or malformed output file entry.");
            }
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
