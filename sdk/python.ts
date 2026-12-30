import {
  buildRuntime,
  defaultPool,
  formatWorkerFailure,
  resolveWorker,
  type Request,
  type Result,
  type Runner,
  type Runtime,
  type RuntimeOptions,
} from "./core.ts";
import { Denied } from "./broker.ts";
import { maxLimits, type RuntimeLimits } from "./limits.ts";
export type {
  Request,
  Result,
  SuccessResult,
  ErrorResult,
  Failure,
  Json,
  Runtime,
  RuntimeOptions,
  RuntimeLanguage,
} from "./core.ts";
export {
  defaultLimits,
  maxLimits,
  minLimits,
  limits,
  type RuntimeLimits,
  type RuntimeLimitOverrides,
  type RequestLimitOverrides,
} from "./limits.ts";

type MontyModule = typeof import("@pydantic/monty");
type MontyPool = Awaited<ReturnType<MontyModule["Monty"]["create"]>>;

/**
 * Conversion rate mapping unified `maxFuel` instructions to Monty's per-feed
 * compute duration limit (`2_000_000_000` default fuel -> `0.25` seconds).
 */
const FUEL_PER_SECOND = 8_000_000_000;

/** Matches Monty's own engine-enforced duration limit message format. */
const MONTY_DURATION_RE =
  /^(?:feed|turn) time limit exceeded: \d+(?:\.\d+)?(?:ns|µs|us|ms|s) > \d+(?:\.\d+)?(?:ns|µs|us|ms|s)$/;

/** Matches Monty's own engine-enforced memory limit message format with byte counts. */
const MONTY_MEMORY_RE = /^memory limit exceeded: (\d+) bytes > (\d+) bytes$/;

let montyModule: Promise<MontyModule> | undefined;

function loadMonty(): Promise<MontyModule> {
  return (montyModule ??= import("@pydantic/monty"));
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function createMontyRunner(runtimeLimits: Readonly<RuntimeLimits>): {
  runner: Runner;
  close: () => Promise<void>;
} {
  let poolPromise: Promise<MontyPool> | undefined;
  let closed = false;
  const poolTimeoutSecs = Math.ceil(maxLimits.timeoutMs / 1000);

  function getPool(mod: MontyModule): Promise<MontyPool> {
    if (closed) {
      return Promise.reject(new Error("Runtime is closed."));
    }
    if (!poolPromise) {
      // maxCheckoutsPerWorker: 1 guarantees a fresh disposable subprocess per
      // request while avoiding repeated NativePool/runtime creation overhead.
      const created = mod.Monty.create({
        binaryPath: resolveWorker("@bytewaveco/husk/worker-monty"),
        minProcesses: 0,
        maxProcesses: runtimeLimits.maxConcurrency,
        maxCheckoutsPerWorker: 1,
        checkoutTimeout: poolTimeoutSecs,
        requestTimeout: poolTimeoutSecs,
      }).then(
        async (pool) => {
          if (closed) {
            await pool.close().catch(() => {});
            throw new Error("Runtime is closed.");
          }
          return pool;
        },
        (err: unknown) => {
          if (poolPromise === created) poolPromise = undefined;
          throw err;
        },
      );
      poolPromise = created;
    }
    return poolPromise;
  }

  // No guest state or subprocess survives a request. Manual suspensions give
  // host() and host_all() synchronous Python semantics while still running
  // async application handlers (and host_all batches in parallel).
  const runner: Runner = async ({ code, input, signal, deadline, dispatch, limits }) => {
    const mod = await loadMonty();
    const {
      MontyComplete,
      FunctionSnapshot,
      MontyCrashedError,
      MontyDisconnectError,
      MontySyntaxError,
      MontyRuntimeError,
    } = mod;
    signal.throwIfAborted();
    const remainingSecs = Math.max(0.001, (deadline - performance.now()) / 1000);
    const fuelSecs = limits.maxFuel / FUEL_PER_SECOND;
    const pool = await raceAbort(getPool(mod), signal);
    signal.throwIfAborted();
    const maxSuspensions = limits.maxFileOperations + limits.maxHostCalls + 64;
    const checkoutPromise = pool.checkout({
      limits: {
        maxFeedDurationSecs: Math.min(fuelSecs, remainingSecs),
        maxMemory: limits.maxMemoryBytes,
        maxSuspensions,
        maxTotalSleepSecs: 0,
      },
      osPolicy: { sleep: "zero" },
    });
    // Ensure a late checkout is closed if aborted while waiting for a worker.
    let session: Awaited<typeof checkoutPromise>;
    try {
      session = await raceAbort(checkoutPromise, signal);
    } catch (err) {
      void checkoutPromise
        .then((late) => {
          const latePid = late.workerPid;
          if (latePid) {
            try {
              process.kill(latePid, "SIGKILL");
            } catch {}
          }
          return late.close();
        })
        .catch(() => {});
      throw err;
    }

    // Capture the subprocess PID before starting a turn (workerPid becomes
    // undefined while a turn is in flight) so wall deadlines and cancellation
    // can immediately terminate active Monty computation.
    const workerPid = session.workerPid;
    let closing: Promise<void> | undefined;
    const killWorker = () => {
      if (workerPid) {
        try {
          process.kill(workerPid, "SIGKILL");
        } catch {}
      }
    };
    const closeSession = () => (closing ??= session.close().catch(() => {}));
    const onAbort = () => {
      killWorker();
      void closeSession();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      signal.throwIfAborted();
      const header = dispatch
        ? "import json; host_all = lambda calls: __husk_host_all(list(calls))"
        : "import json";
      const program =
        header +
        "\ndef __husk(input):\n    " +
        code.replaceAll("\n", "\n    ") +
        "\njson.dumps(__husk(json.loads(_input)), ensure_ascii=False, separators=(',',':'))";
      let output = 0;
      const unavailable = () => {
        throw new Denied("Host bridge is not configured for this execution.");
      };
      let state = await raceAbort(
        session.feedStart(program, {
          inputs: { _input: input },
          externalLookup: dispatch
            ? {
                host: unavailable,
                __husk_host_all: unavailable,
                read_text: unavailable,
                write_text: unavailable,
              }
            : {},
          printCallback: (_stream, text) => {
            output += Buffer.byteLength(text);
            if (output > limits.maxResultBytes) throw Error("overflow");
          },
        }),
        signal,
      );
      while (!(state instanceof MontyComplete)) {
        signal.throwIfAborted();
        if (state instanceof FunctionSnapshot && dispatch) {
          const name = state.functionName;
          const [key, value] = state.args;
          if (!state.isOsFunction && name === "host") {
            state = await raceAbort(state.resume(await dispatch("host", key, value ?? null)), signal);
            continue;
          }
          if (!state.isOsFunction && name === "__husk_host_all") {
            state = await raceAbort(state.resume(await dispatch("hostBatch", "", key)), signal);
            continue;
          }
          if (name === (state.isOsFunction ? "Path.read_text" : "read_text")) {
            state = await raceAbort(state.resume(await dispatch("read", key, "")), signal);
            continue;
          }
          if (name === (state.isOsFunction ? "Path.write_text" : "write_text")) {
            if (typeof value !== "string") {
              throw new Denied(`File write to "${String(key)}" requires a UTF-8 string value.`);
            }
            await dispatch("write", key, value);
            let length = 0;
            for (const _char of value) length++;
            state = await raceAbort(state.resume(length), signal);
            continue;
          }
        }
        state = await raceAbort(state.resumeAuto(), signal);
      }
      if (output > limits.maxResultBytes) {
        return {
          ok: false,
          error: "overflow",
          message: formatWorkerFailure("overflow", limits),
        };
      }
      if (output) {
        return {
          ok: false,
          error: "guest",
          message:
            "Guest code wrote to stdout via print(); return a JSON-serializable value instead of printing.",
        };
      }
      if (typeof state.output !== "string") {
        return {
          ok: false,
          error: "guest",
          message: "Guest code failed to produce a valid JSON return value.",
        };
      }
      return { ok: true, data: state.output };
    } catch (error) {
      if (error instanceof Denied) throw error;
      if (signal.aborted) {
        const kind = signal.reason === "timeout" || performance.now() >= deadline ? "timeout" : "cancelled";
        return { ok: false, error: kind, message: formatWorkerFailure(kind, limits) };
      }
      if (error instanceof MontyCrashedError) {
        const kind = error.timedOut ? "timeout" : "runtime";
        return {
          ok: false,
          error: kind,
          message: formatWorkerFailure(kind, limits, error.exitStatus ?? error.message),
        };
      }
      if (error instanceof MontyDisconnectError) {
        return {
          ok: false,
          error: "runtime",
          message: formatWorkerFailure("runtime", limits, error.message),
        };
      }
      if (error instanceof Error && error.message === "overflow") {
        return {
          ok: false,
          error: "overflow",
          message: formatWorkerFailure("overflow", limits),
        };
      }
      if (error instanceof MontySyntaxError) {
        return {
          ok: false,
          error: "syntax",
          message: formatWorkerFailure("syntax", limits, error.display("traceback")),
        };
      }
      if (error instanceof MontyRuntimeError) {
        const { typeName, message: innerMsg } = error.exception;
        const frames = error.traceback();
        // Engine-enforced Monty duration limits produce an empty Python traceback,
        // whereas any guest-raised TimeoutError has at least one Python frame.
        if (typeName === "TimeoutError" && frames.length === 0 && MONTY_DURATION_RE.test(innerMsg)) {
          const kind = performance.now() >= deadline ? "timeout" : "fuel";
          return { ok: false, error: kind, message: formatWorkerFailure(kind, limits) };
        }
        if (typeName === "MemoryError") {
          const match = MONTY_MEMORY_RE.exec(innerMsg);
          const top = frames.at(-1);
          const beforeSpan =
            top?.sourceLine && top.column >= 1 ? top.sourceLine.slice(0, top.column - 1) : "";
          const raisedDirectly = /\braise\s+$/.test(beforeSpan);
          if (
            match &&
            !raisedDirectly &&
            Number(match[2]) === limits.maxMemoryBytes &&
            Number(match[1]) > limits.maxMemoryBytes
          ) {
            return {
              ok: false,
              error: "memory",
              message: formatWorkerFailure("memory", limits, error.display("type-msg")),
            };
          }
        }
        return {
          ok: false,
          error: "guest",
          message: formatWorkerFailure("guest", limits, error.display("traceback")),
        };
      }
      return {
        ok: false,
        error: "runtime",
        message: formatWorkerFailure("runtime", limits),
      };
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) killWorker();
      await closeSession();
    }
  };

  return {
    runner,
    async close() {
      closed = true;
      const current = poolPromise;
      poolPromise = undefined;
      if (!current) return;
      const pool = await current.catch(() => undefined);
      await pool?.close().catch(() => {});
    },
  };
}

const defaultRuntime = buildRuntime("python", createMontyRunner, undefined, defaultPool);

/**
 * Creates a configured Python runtime backed by the Monty interpreter.
 *
 * Unspecified limits inherit from {@link defaultLimits}, which are identical across
 * all Husk runtimes. Per-request `request.limits` overrides take precedence over
 * the runtime defaults.
 *
 * Call `runtime.close()` when discarding a custom Python runtime instance to
 * release its underlying Monty worker pool.
 *
 * @param options - Optional default resource limits for this runtime instance.
 * @returns A configured {@link Runtime} instance.
 * @throws {RangeError} If any configured limit is unknown or outside allowed bounds.
 */
export function createRuntime(options?: RuntimeOptions): Runtime {
  return buildRuntime("python", createMontyRunner, options);
}

/**
 * Executes a Python function body in an isolated disposable Monty worker using
 * {@link defaultLimits} (with optional per-request overrides on `request.limits`).
 *
 * Host capabilities can be called sequentially (`host(name, value)`) or in
 * parallel (`host_all([(name, value), ...])`).
 *
 * @param request - Execution request with code, optional input, limits, filesystem, and host grants.
 * @returns Structured {@link Result}; never throws.
 */
export function run(request: Request): Promise<Result> {
  return defaultRuntime.run(request);
}

export { run as runPython, createRuntime as createPythonRuntime };
