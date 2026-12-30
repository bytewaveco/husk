import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canStart, permits, settle, type Phase } from "./policy.ts";
import { encodeJson, isJson } from "./json.ts";
import {
  defaultLimits,
  maxLimits,
  resolveLimits,
  type RequestLimitOverrides,
  type RuntimeLimitOverrides,
  type RuntimeLimits,
} from "./limits.ts";
import { version } from "./version.ts";
import type { Capability } from "./host.ts";
import type { Filesystem, Files } from "./vfs.ts";
import {
  Denied,
  startBroker,
  truncateDetail,
  type BrokerSession,
  type Dispatch,
  type DispatchRaw,
} from "./broker.ts";

/** Any valid JSON value accepted as guest input, host payload, or execution return value. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Supported Husk runtime engine identifiers. */
export type RuntimeLanguage = "typescript" | "javascript" | "python" | "cpython";

/**
 * Execution request passed to `run()` or `runtime.run()` across every Husk runtime.
 *
 * Every runtime (`typescript`, `javascript`, `python`, `cpython`) accepts this
 * exact same request shape and enforces the exact same defaults.
 */
export interface Request {
  /**
   * Function body source code to execute.
   *
   * Receives `input` (and `fs`/`host` in JS/TS or `read_text`/`write_text`/`host`/`host_all`
   * in Python when configured) and returns a JSON-serializable value via `return`.
   */
  readonly code: string;
  /** Optional JSON value passed as `input` to guest code (defaults to `null`). */
  readonly input?: Json | undefined;
  /**
   * Per-request resource limit overrides merged on top of the runtime's default limits.
   *
   * Supports overriding `timeoutMs`, `maxFuel`, `maxMemoryBytes`, `maxSourceBytes`,
   * `maxInputBytes`, `maxResultBytes`, `maxHostCalls`, `maxHostConcurrency`,
   * `maxHostPayloadBytes`, `maxHostGrants`, `maxJsonDepth`, `maxFileBytes`,
   * `maxFiles`, `maxFileOperations`, and `maxPathBytes`.
   */
  readonly limits?: RequestLimitOverrides | undefined;
  /**
   * Shorthand override for `limits.timeoutMs` (wall-clock timeout in milliseconds).
   * Cannot be combined with `limits.timeoutMs`.
   */
  readonly timeoutMs?: number | undefined;
  /**
   * Shorthand override for `limits.maxResultBytes` (maximum JSON result size in bytes).
   * Cannot be combined with `limits.maxResultBytes`.
   */
  readonly maxOutputBytes?: number | undefined;
  /**
   * Shorthand override for `limits.maxHostCalls` (maximum host function calls).
   * Cannot be combined with `limits.maxHostCalls`.
   */
  readonly maxHostCalls?: number | undefined;
  /** Optional `AbortSignal` to cancel execution and notify in-flight host handlers. */
  readonly signal?: AbortSignal | undefined;
  /** Optional virtual text filesystem created via `filesystem()`. */
  readonly filesystem?: Filesystem | undefined;
  /** Optional map of named host capabilities created via `capability()`. */
  readonly host?: Readonly<Record<string, Capability>> | undefined;
}

/**
 * Machine-readable failure classification returned on `{ ok: false }` results.
 *
 * - `"busy"`: Runtime concurrency ceiling reached; retry shortly or raise `maxConcurrency`.
 * - `"invalid"`: Request structure, source/input size, or limit overrides failed validation.
 * - `"cancelled"`: Caller cancelled execution via `request.signal`.
 * - `"timeout"`: Execution exceeded its wall-clock `timeoutMs` deadline.
 * - `"overflow"`: Serialized JSON result exceeded `maxResultBytes`.
 * - `"fuel"`: Execution exhausted its `maxFuel` instruction/compute budget.
 * - `"memory"`: Execution exhausted its `maxMemoryBytes` memory ceiling.
 * - `"syntax"`: Guest source code failed parsing or TypeScript stripping.
 * - `"guest"`: Guest code threw an unhandled runtime exception or produced invalid JSON output.
 * - `"denied"`: Host capability or virtual filesystem policy denied an operation.
 * - `"runtime"`: Worker binary, broker process, or sandbox initialization failed.
 */
export type Failure =
  | "busy"
  | "invalid"
  | "cancelled"
  | "timeout"
  | "overflow"
  | "fuel"
  | "memory"
  | "guest"
  | "runtime"
  | "syntax"
  | "denied";

/** Successful execution result containing the returned JSON value and optional exported files. */
export interface SuccessResult {
  readonly ok: true;
  /** JSON value returned by the guest function body. */
  readonly value: Json;
  /** Exported approved `/output/...` files when `request.filesystem` was provided. */
  readonly files?: Files;
}

/** Failed execution result containing a machine-readable failure code and an actionable message. */
export interface ErrorResult {
  readonly ok: false;
  /** Machine-readable failure category. */
  readonly error: Failure;
  /** Actionable human- and agent-readable explanation describing what failed and how to fix it. */
  readonly message: string;
}

/** Discriminated union returned by every Husk runtime execution. */
export type Result = SuccessResult | ErrorResult;

/** Options accepted by `createRuntime()` on every Husk runtime module. */
export interface RuntimeOptions {
  /**
   * Default resource limits applied to every execution on this runtime instance.
   * Unspecified fields inherit from {@link defaultLimits}.
   */
  readonly limits?: RuntimeLimitOverrides | undefined;
}

/**
 * A configured Husk runtime instance bound to a single execution engine with
 * immutable resolved default limits and its own concurrency budget.
 *
 * Every runtime (`typescript`, `javascript`, `python`, `cpython`) implements
 * this exact same interface.
 */
export interface Runtime {
  /** Execution engine backing this runtime. */
  readonly language: RuntimeLanguage;
  /** Resolved default resource limits applied to executions on this runtime. */
  readonly limits: Readonly<RuntimeLimits>;
  /**
   * Executes a guest function body with optional per-request limit overrides,
   * virtual filesystem, and host capabilities. Never rejects; all failures are
   * returned as structured {@link ErrorResult} objects with actionable messages.
   */
  run(request: Request): Promise<Result>;
  /**
   * Releases any pooled resources owned by this runtime instance and prevents
   * subsequent executions. Safe to call more than once.
   */
  close(): Promise<void>;
}

/** Internal stage outcome returned by an underlying worker runner. @internal */
export type Stage =
  | { readonly ok: true; readonly data: string }
  | { readonly ok: false; readonly error: Failure; readonly message: string };

/** Internal validated execution context passed to a language runner. @internal */
export interface Context {
  readonly code: string;
  readonly input: string;
  readonly limits: Readonly<RuntimeLimits>;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly files: boolean;
  readonly dispatch: Dispatch | undefined;
  readonly dispatchRaw: DispatchRaw | undefined;
}

/** Internal low-level runner function implemented by each engine. @internal */
export type Runner = (context: Context) => Promise<Stage>;

/** Internal shared concurrency counter so default module-level runners share one slot pool. @internal */
export interface ConcurrencyPool {
  active: number;
}

const defaultPool: ConcurrencyPool = { active: 0 };

const statuses: Record<number, Failure> = {
  1: "invalid",
  2: "guest",
  3: "overflow",
  4: "fuel",
  5: "runtime",
  6: "syntax",
  7: "memory",
};
const utf8 = new TextDecoder("utf-8", { fatal: true });
const workerPaths = new Map<string, string>();
const packageName = "@bytewaveco/husk";
const platformPkg = packageName + "-" + process.platform + "-" + process.arch;

// The workers a package provides, if it is the same release as this code. A
// bundled copy of this code can outlive the version it was built from.
function workersOf(manifest: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("version" in parsed) ||
    !("exports" in parsed) ||
    !parsed.exports ||
    typeof parsed.exports !== "object" ||
    (version !== "source" && parsed.version !== version)
  ) {
    throw Error(
      `Mismatched worker package version in "${manifest}" (expected ${version}). Reinstall matching ${packageName} packages.`,
    );
  }
  return { ...parsed.exports };
}

/**
 * Resolves the absolute filesystem path for a Husk native worker executable,
 * verifying that the installed package or platform optional dependency matches
 * the running SDK version.
 *
 * @param specifier - Package export specifier such as `"@bytewaveco/husk/worker-ts"`.
 * @returns Absolute path to the guarded worker binary.
 * @throws {Error} If the worker binary cannot be located or the package version mismatches.
 */
export function resolveWorker(specifier: string): string {
  const cached = workerPaths.get(specifier);
  if (cached) return cached;
  const subpath = "." + specifier.slice(packageName.length);
  // Resolve from the installed package, because a bundler may have moved this module.
  let manifest = fileURLToPath(import.meta.resolve(packageName + "/package.json"));
  let worker = workersOf(manifest)[subpath];
  if (worker === undefined) {
    // The workers are in the platform package. Unlike require.resolve, this
    // searches node_modules directories only, never NODE_PATH or global folders.
    const native = findPackageJSON(platformPkg, pathToFileURL(manifest));
    if (!native) {
      throw Error(
        `Missing platform worker package "${platformPkg}". Install ${packageName} with optional dependencies enabled.`,
      );
    }
    manifest = realpathSync(native);
    worker = workersOf(manifest)[subpath];
  }
  if (typeof worker !== "string") {
    throw Error(`Missing worker export "${specifier}" in "${manifest}".`);
  }
  const resolved = join(dirname(manifest), worker);
  workerPaths.set(specifier, resolved);
  return resolved;
}

/**
 * Formats an actionable default message for a worker failure, incorporating any
 * captured guest/strip diagnostic detail when present.
 */
export function formatWorkerFailure(
  error: Failure,
  limits: Readonly<RuntimeLimits>,
  detail?: string,
): string {
  const clean = detail ? truncateDetail(detail) : "";
  switch (error) {
    case "timeout":
      return `Execution exceeded wall-clock timeout of ${limits.timeoutMs} ms. Optimize the code, reduce blocking host latency, or increase limits.timeoutMs (up to ${maxLimits.timeoutMs} ms).`;
    case "cancelled":
      return "Execution was cancelled via AbortSignal.";
    case "overflow":
      return `Execution result exceeded maxResultBytes limit (${limits.maxResultBytes} bytes). Return a smaller JSON value or increase limits.maxResultBytes (up to ${maxLimits.maxResultBytes} bytes).`;
    case "fuel":
      return `Execution exceeded instruction fuel budget (${limits.maxFuel}). Simplify loops/computation or increase limits.maxFuel (up to ${maxLimits.maxFuel}).`;
    case "memory":
      return clean
        ? `Execution exceeded memory limit of ${limits.maxMemoryBytes} bytes (${clean}). Reduce allocations or increase limits.maxMemoryBytes (up to ${maxLimits.maxMemoryBytes} bytes).`
        : `Execution exceeded memory limit of ${limits.maxMemoryBytes} bytes. Reduce allocations or increase limits.maxMemoryBytes (up to ${maxLimits.maxMemoryBytes} bytes).`;
    case "syntax":
      return clean
        ? `Syntax error: ${clean}`
        : "Guest source code failed to parse. Check syntax and return statements.";
    case "guest":
      return clean
        ? `Guest error: ${clean}`
        : "Guest code failed during execution without returning a valid JSON value.";
    case "denied":
      return clean || "Operation denied by sandbox policy.";
    case "invalid":
      return clean || "Execution request failed validation.";
    case "busy":
      return clean || `Runtime concurrency limit reached (${limits.maxConcurrency} active executions).`;
    case "runtime":
      return clean
        ? `Runtime worker failed: ${clean}`
        : "Runtime worker failed unexpectedly. Ensure the worker binary is installed and permitted to execute.";
  }
}

// Bound structure depth and token count before JSON.parse allocates objects in
// the trusted Node process. Flat file transfers can be large (depth 1, 2 commas);
// host batches may contain up to maxHostCalls nested JSON payloads.
function checkFrame(
  buffer: Buffer,
  maxDepth: number,
  maxTokens: number,
  maxStructuredBytes: number,
) {
  let quoted = false;
  let depth = 0;
  let tokens = 0;
  const depthCap = maxDepth + 5;
  for (let i = 1; i < buffer.length; i++) {
    const c = buffer[i];
    if (quoted && c === 92) {
      i++;
      continue;
    }
    if (c === 34) quoted = !quoted;
    if (quoted) continue;
    if (c === 91 || c === 123) {
      if (++depth > depthCap) {
        throw new Denied(
          `RPC message nesting depth exceeds maxJsonDepth limit (${maxDepth}). Flatten host call payloads or increase limits.maxJsonDepth.`,
        );
      }
    } else if (c === 93 || c === 125) {
      depth--;
    } else if (c === 44 && ++tokens > maxTokens) {
      throw new Denied("RPC message contains too many JSON elements.");
    }
    if (buffer.length > maxStructuredBytes && (depth > 1 || tokens > 2)) {
      throw new Denied(
        `Structured RPC message (${buffer.length} bytes) exceeds maximum allowed payload size (${maxStructuredBytes} bytes).`,
      );
    }
  }
}

async function serve(
  pipe: Duplex,
  dispatchRaw: DispatchRaw,
  files: boolean,
  limits: Readonly<RuntimeLimits>,
) {
  // Account for JSON escaping overhead (up to 6x for control characters) on host
  // payloads and file writes, while keeping hard aggregate transport ceilings.
  const maxStructuredBytes = Math.min(
    33_554_432,
    Math.max(
      400_000,
      limits.maxHostPayloadBytes * 6 + 65_536,
      Math.max(1, limits.maxHostCalls) * limits.maxHostPayloadBytes + 65_536,
    ),
  );
  const maxFrameBytes = Math.min(
    419_430_400,
    Math.max(
      maxStructuredBytes,
      files ? limits.maxFileBytes * 6 + limits.maxPathBytes * 2 + 65_536 : 400_000,
    ),
  );
  // A compact JSON array `[1,1,...]` has at most 1 comma per 2 bytes.
  const maxTokens = Math.max(32_770, Math.ceil(maxStructuredBytes / 2) + 64);
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of pipe) {
    const part: Buffer = chunk;
    if ((size += part.length) > maxFrameBytes) {
      throw new Denied(`RPC frame exceeded maximum size (${maxFrameBytes} bytes).`);
    }
    chunks.push(part);
    const end = part.indexOf(10);
    if (end === -1) continue;
    const buffer = chunks.length === 1 ? part : Buffer.concat(chunks, size);
    if (end !== part.length - 1 || buffer[0] !== 64) {
      throw new Denied("Malformed RPC frame received from guest worker.");
    }
    checkFrame(buffer, limits.maxJsonDepth, maxTokens, maxStructuredBytes);
    const frame: unknown = JSON.parse(utf8.decode(buffer.subarray(1, -1)));
    chunks = [];
    size = 0;
    if (!Array.isArray(frame) || frame.length !== 3) {
      throw new Denied("Malformed RPC frame tuple received from guest worker.");
    }
    const response = await dispatchRaw(frame[0], frame[1], frame[2]);
    if (!pipe.destroyed) pipe.write(response + "\n");
  }
  if (size) throw new Denied("Truncated RPC frame received from guest worker.");
}

/**
 * Creates a low-level Wasmtime worker {@link Runner} backed by a guarded
 * `husk-wasm` binary for `typescript`, `javascript`, or `cpython`.
 *
 * @param worker - Worker export specifier (e.g. `"@bytewaveco/husk/worker-ts"`).
 * @param language - Wire language tag accepted by `engine/main.blood`.
 * @returns A {@link Runner} executing one request per disposable worker process.
 * @internal
 */
export function wasm(worker: string, language: string): Runner {
  return ({ code, input, limits, signal, dispatchRaw, files, deadline }) =>
    new Promise((resolve) => {
      signal.throwIfAborted();
      let binary: string;
      try {
        binary = resolveWorker(worker);
      } catch (err) {
        const detail = err instanceof Error ? err.message : "Worker binary could not be resolved.";
        return resolve({
          ok: false,
          error: "runtime",
          message: formatWorkerFailure("runtime", limits, detail),
        });
      }
      const child = spawn(binary, [], {
        env: { HUSK_WALL_MS: String(Math.max(1, Math.ceil(deadline - performance.now()))) },
        cwd: "/",
        stdio: ["pipe", "pipe", "pipe", dispatchRaw ? "pipe" : "ignore"],
      });
      if (!child.stdin || !child.stdout || !child.stderr) {
        child.kill();
        return resolve({
          ok: false,
          error: "runtime",
          message: formatWorkerFailure("runtime", limits, "Worker stdio pipes failed to initialize."),
        });
      }
      let phase: Phase = "running";
      let failed: { error: Failure; message: string } | undefined;
      const kill = () => {
        child.kill("SIGKILL");
      };
      const cancel = () => {
        phase = settle(phase, "cancelled");
        kill();
      };
      signal.addEventListener("abort", cancel, { once: true });
      const fail = (err?: unknown) => {
        if (!failed) {
          const detail = err instanceof Error ? err.message : undefined;
          failed = {
            error: "runtime",
            message: formatWorkerFailure("runtime", limits, detail),
          };
        }
        kill();
      };
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      child.stderr.on("error", () => {});
      let serving: Promise<void> | undefined;
      const pipe = child.stdio[3];
      if (dispatchRaw) {
        if (!(pipe instanceof Duplex)) fail(Error("Worker RPC pipe is unavailable."));
        else
          serving = serve(pipe, dispatchRaw, files, limits).catch((err: unknown) => {
            if (!failed) {
              failed = {
                error: "denied",
                message:
                  err instanceof Denied && err.message
                    ? err.message
                    : "Operation denied by sandbox policy.",
              };
            }
            kill();
          });
      }
      let size = 0;
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > limits.maxResultBytes) {
          phase = settle(phase, "overflow");
          kill();
          return;
        }
        chunks.push(chunk);
      });
      let errSize = 0;
      const errChunks: Buffer[] = [];
      const MAX_STDERR_BYTES = 8_192;
      child.stderr.on("data", (chunk: Buffer) => {
        if (errSize >= MAX_STDERR_BYTES) return;
        const take = Math.min(chunk.length, MAX_STDERR_BYTES - errSize);
        errChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        errSize += take;
      });
      child.once("close", async (status, termination) => {
        // Settle the final dispatch before exporting files or ending the request.
        await serving;
        signal.removeEventListener("abort", cancel);
        if (termination === "SIGALRM") phase = settle(phase, "timeout");
        phase = settle(phase, "closed");
        const stderrText = errSize
          ? new TextDecoder("utf-8", { fatal: false }).decode(
              errChunks.length === 1 && errChunks[0]
                ? errChunks[0]
                : Buffer.concat(errChunks, errSize),
            )
          : "";
        if (phase !== "closed" && phase !== "running") {
          return resolve({
            ok: false,
            error: phase,
            message: formatWorkerFailure(phase, limits, stderrText),
          });
        }
        if (failed) return resolve({ ok: false, error: failed.error, message: failed.message });
        if (status !== 0) {
          const code = statuses[status ?? -1] ?? "runtime";
          return resolve({
            ok: false,
            error: code,
            message: formatWorkerFailure(
              code,
              limits,
              stderrText || (code === "runtime" ? `Worker exited with status ${String(status)}.` : ""),
            ),
          });
        }
        try {
          resolve({
            ok: true,
            data: utf8.decode(
              chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, size),
            ),
          });
        } catch {
          resolve({
            ok: false,
            error: "guest",
            message: "Guest code produced invalid UTF-8 output. Return a valid JSON value.",
          });
        }
      });
      child.stdin.end(
        JSON.stringify({
          language,
          files,
          rpc: !!dispatchRaw,
          source: code,
          input,
          output: limits.maxResultBytes,
          fuel: limits.maxFuel,
          memory: limits.maxMemoryBytes,
        }),
      );
    });
}

function invalidResult(message: string): ErrorResult {
  return { ok: false, error: "invalid", message };
}

function mergeRequestLimits(
  base: Readonly<RuntimeLimits>,
  request: Request,
  fs: Filesystem | undefined,
): { ok: true; limits: Readonly<RuntimeLimits> } | { ok: false; message: string } {
  const rawLimits: unknown = request.limits;
  if (rawLimits !== undefined) {
    if (rawLimits === null || typeof rawLimits !== "object" || Array.isArray(rawLimits)) {
      return {
        ok: false,
        message: 'Invalid "limits": expected a plain object of numeric limit overrides.',
      };
    }
  }
  const overrides: Record<string, unknown> = rawLimits
    ? { ...(rawLimits as Record<string, unknown>) }
    : {};

  if (request.timeoutMs !== undefined) {
    if (overrides.timeoutMs !== undefined) {
      return {
        ok: false,
        message: 'Specify either "timeoutMs" or "limits.timeoutMs", not both.',
      };
    }
    overrides.timeoutMs = request.timeoutMs;
  }
  if (request.maxOutputBytes !== undefined) {
    if (overrides.maxResultBytes !== undefined) {
      return {
        ok: false,
        message: 'Specify either "maxOutputBytes" or "limits.maxResultBytes", not both.',
      };
    }
    overrides.maxResultBytes = request.maxOutputBytes;
  }
  if (request.maxHostCalls !== undefined) {
    if (overrides.maxHostCalls !== undefined) {
      return {
        ok: false,
        message: 'Specify either "maxHostCalls" or "limits.maxHostCalls", not both.',
      };
    }
    overrides.maxHostCalls = request.maxHostCalls;
  }

  const resolved = resolveLimits(
    base,
    Object.keys(overrides).length ? (overrides as RuntimeLimitOverrides) : undefined,
  );
  if (!resolved.ok) return resolved;

  if (
    overrides.maxConcurrency !== undefined &&
    resolved.limits.maxConcurrency > base.maxConcurrency
  ) {
    return {
      ok: false,
      message: `Per-request limits.maxConcurrency (${resolved.limits.maxConcurrency}) cannot exceed this runtime's configured ceiling (${base.maxConcurrency}). Pass limits.maxConcurrency to createRuntime() to raise concurrency.`,
    };
  }

  // Merge explicit per-filesystem quota overrides once so the broker, Wasm
  // transport framing, and Monty suspension limits all enforce identical bounds.
  if (fs && typeof fs === "object") {
    const fsOverrides: Record<string, unknown> = {};
    if (fs.maxFiles !== undefined) fsOverrides.maxFiles = fs.maxFiles;
    if (fs.maxBytes !== undefined) fsOverrides.maxFileBytes = fs.maxBytes;
    if (fs.maxOps !== undefined) fsOverrides.maxFileOperations = fs.maxOps;
    if (fs.maxPathBytes !== undefined) fsOverrides.maxPathBytes = fs.maxPathBytes;
    if (Object.keys(fsOverrides).length) {
      return resolveLimits(resolved.limits, fsOverrides as RuntimeLimitOverrides);
    }
  }

  return resolved;
}

/**
 * Validates and executes a single {@link Request} against a {@link Runner} using
 * the given baseline {@link RuntimeLimits} and {@link ConcurrencyPool}.
 *
 * @param request - Caller execution request.
 * @param runner - Underlying engine runner (`wasm` or `monty`).
 * @param baseLimits - Runtime default limits (defaults to {@link defaultLimits}).
 * @param pool - Concurrency slot pool tracking active executions.
 * @returns Structured {@link Result}; never throws.
 * @internal
 */
export async function execute(
  request: Request,
  runner: Runner,
  baseLimits: Readonly<RuntimeLimits> = defaultLimits,
  pool: ConcurrencyPool = defaultPool,
): Promise<Result> {
  let effective: Readonly<RuntimeLimits>;
  let signal: AbortSignal | undefined;
  let code: string;
  let input: unknown;
  let fs: Filesystem | undefined;
  let host: Readonly<Record<string, Capability>> | undefined;
  try {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return invalidResult("Request must be a plain object with a non-empty code string.");
    }
    if ("language" in request) {
      return invalidResult(
        `Request must not include a "language" field; import the language-specific runner instead (e.g. "${packageName}/typescript", "${packageName}/javascript", "${packageName}/python", or "${packageName}/cpython").`,
      );
    }
    fs = request.filesystem;
    host = request.host;
    const resolved = mergeRequestLimits(baseLimits, request, fs);
    if (!resolved.ok) return invalidResult(resolved.message);
    effective = resolved.limits;

    signal = request.signal;
    const rawCode: unknown = request.code;
    input = request.input ?? null;
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      return invalidResult('"signal" must be an AbortSignal instance.');
    }
    if (!permits(effective.timeoutMs, effective.maxResultBytes)) {
      return invalidResult(
        `Invalid execution limits: timeoutMs must be between 1 and ${maxLimits.timeoutMs} and maxResultBytes between 1 and ${maxLimits.maxResultBytes}.`,
      );
    }
    if (typeof rawCode !== "string" || !rawCode) {
      return invalidResult('"code" must be a non-empty string containing a function body.');
    }
    code = rawCode;
    const codeBytes = Buffer.byteLength(code);
    if (codeBytes > effective.maxSourceBytes) {
      return invalidResult(
        `Source code size (${codeBytes} bytes) exceeds maxSourceBytes limit (${effective.maxSourceBytes} bytes). Reduce the source size or increase limits.maxSourceBytes (up to ${maxLimits.maxSourceBytes} bytes).`,
      );
    }
    if (signal?.aborted) {
      return {
        ok: false,
        error: "cancelled",
        message: formatWorkerFailure("cancelled", effective),
      };
    }
    if (!canStart(pool.active, effective.maxConcurrency)) {
      return {
        ok: false,
        error: "busy",
        message: `Runtime concurrency limit reached (${pool.active}/${effective.maxConcurrency} active executions). Retry shortly or increase limits.maxConcurrency via createRuntime() (up to ${maxLimits.maxConcurrency}).`,
      };
    }
  } catch {
    return invalidResult("Request validation failed: invalid or unreadable request property.");
  }

  pool.active++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let cancel: (() => void) | undefined;
  let broker: BrokerSession | undefined;
  try {
    const deadline = performance.now() + effective.timeoutMs;
    controller = new AbortController();
    const activeController = controller;
    cancel = () => activeController.abort("cancelled");
    signal?.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(() => activeController.abort("timeout"), effective.timeoutMs);
    const files = !!fs;
    let brokerError: unknown;

    async function perform(): Promise<Result> {
      const encodedInput = encodeJson(
        input,
        effective.maxInputBytes,
        effective.maxJsonDepth,
        "Input",
      );
      if (!encodedInput.ok) return invalidResult(encodedInput.message);

      let brokerReady: Promise<void> | undefined;
      let dispatch: Dispatch | undefined;
      let dispatchRaw: DispatchRaw | undefined;
      if (host || fs) {
        broker = startBroker(fs, host, effective, activeController.signal, deadline);
        const activeBroker = broker;
        // Overlap broker process initialization with worker startup.
        brokerReady = activeBroker.initialize().catch((err: unknown) => {
          brokerError = err;
          if (!activeController.signal.aborted) activeController.abort("broker");
          throw err;
        });
        // Prevent unhandled rejection if worker exits before first RPC.
        brokerReady.catch(() => {});
        dispatch = async (op, name, data) => {
          await brokerReady;
          return activeBroker.dispatch(op, name, data);
        };
        dispatchRaw = async (op, name, data) => {
          await brokerReady;
          return activeBroker.dispatchRaw(op, name, data);
        };
      }
      activeController.signal.throwIfAborted();
      const result = await runner({
        code,
        input: encodedInput.text,
        signal: activeController.signal,
        limits: effective,
        deadline,
        files,
        dispatch,
        dispatchRaw,
      });
      if (brokerReady) await brokerReady;
      if (!result.ok) return result;
      const outputBytes = Buffer.byteLength(result.data);
      if (outputBytes > effective.maxResultBytes) {
        return {
          ok: false,
          error: "overflow",
          message: `Execution result (${outputBytes} bytes) exceeded maxResultBytes limit (${effective.maxResultBytes} bytes). Return a smaller JSON value or increase limits.maxResultBytes (up to ${maxLimits.maxResultBytes} bytes).`,
        };
      }
      if (result.data === "undefined" || result.data === "") {
        return {
          ok: false,
          error: "guest",
          message:
            "Guest code returned undefined (or had no return statement). Return a JSON-serializable value (null, boolean, finite number, string, array, or plain object).",
        };
      }
      let value: unknown;
      try {
        value = JSON.parse(result.data);
      } catch {
        return {
          ok: false,
          error: "guest",
          message:
            "Guest code produced invalid JSON output. Avoid writing directly to stdout with print()/console.log() and return a JSON-serializable value instead.",
        };
      }
      if (!isJson(value, effective.maxJsonDepth)) {
        return {
          ok: false,
          error: "guest",
          message: `Guest return value is not valid bounded JSON (must contain only finite numbers and nesting depth <= ${effective.maxJsonDepth}).`,
        };
      }
      if (files && broker) return { ok: true, value, files: await broker.finish() };
      return { ok: true, value };
    }

    const result = await perform().catch((err: unknown): Result => {
      if (err instanceof Denied) {
        return { ok: false, error: "denied", message: err.message };
      }
      return {
        ok: false,
        error: "runtime",
        message: formatWorkerFailure("runtime", effective),
      };
    });
    if (activeController.signal.reason === "cancelled") {
      return {
        ok: false,
        error: "cancelled",
        message: formatWorkerFailure("cancelled", effective),
      };
    }
    if (activeController.signal.reason === "timeout" || performance.now() >= deadline) {
      return {
        ok: false,
        error: "timeout",
        message: formatWorkerFailure("timeout", effective),
      };
    }
    if (brokerError !== undefined) {
      if (brokerError instanceof Denied) {
        return { ok: false, error: "denied", message: brokerError.message };
      }
      return {
        ok: false,
        error: "runtime",
        message: formatWorkerFailure("runtime", effective),
      };
    }
    return result;
  } finally {
    try {
      if (timer !== undefined) clearTimeout(timer);
      if (cancel) {
        try {
          signal?.removeEventListener("abort", cancel);
        } catch {}
      }
      try {
        controller?.abort();
      } catch {}
      try {
        await broker?.close();
      } catch {}
    } finally {
      pool.active--;
    }
  }
}

/**
 * Constructs a configured {@link Runtime} instance for any Husk engine with
 * validated default limits, isolated concurrency accounting, and lifecycle cleanup.
 *
 * @param language - Engine identifier (`"typescript"`, `"javascript"`, `"python"`, or `"cpython"`).
 * @param runnerFactory - Factory receiving resolved runtime limits and returning the runner and optional close hook.
 * @param options - Optional runtime configuration overrides.
 * @param sharedPool - Optional shared concurrency pool (used for module-level default runners).
 * @returns A frozen {@link Runtime} instance.
 * @throws {RangeError} If any limit in `options.limits` is unknown or out of bounds.
 * @internal
 */
export function buildRuntime(
  language: RuntimeLanguage,
  runnerFactory: (limits: Readonly<RuntimeLimits>) => {
    runner: Runner;
    close?: () => Promise<void>;
  },
  options?: RuntimeOptions,
  sharedPool?: ConcurrencyPool,
): Runtime {
  if (
    options !== undefined &&
    (options === null || typeof options !== "object" || Array.isArray(options))
  ) {
    throw new TypeError(
      "Runtime options must be a plain object (e.g. { limits: { timeoutMs: 5000 } }).",
    );
  }
  const resolved = resolveLimits(defaultLimits, options?.limits);
  if (!resolved.ok) {
    throw new RangeError(resolved.message);
  }
  const runtimeLimits = resolved.limits;
  const pool: ConcurrencyPool = sharedPool ?? { active: 0 };
  const { runner, close: closeRunner } = runnerFactory(runtimeLimits);
  let closed = false;

  const runtime: Runtime = {
    language,
    limits: runtimeLimits,
    run(request: Request): Promise<Result> {
      if (closed) {
        return Promise.resolve({
          ok: false,
          error: "runtime",
          message: `Runtime "${language}" has been closed. Create a new runtime instance to run additional requests.`,
        });
      }
      return execute(request, runner, runtimeLimits, pool);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await closeRunner?.();
    },
  };
  return Object.freeze(runtime);
}

/** Shared default concurrency pool used by top-level `run*` exports. @internal */
export { defaultPool };
