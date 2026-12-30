import { execute, resolveWorker, type Request, type Result, type Runner } from "./core.ts";
import { Denied } from "./broker.ts";
export type { Request, Result, Failure, Json } from "./core.ts";

type MontyModule = typeof import("@pydantic/monty");
type MontyPool = Awaited<ReturnType<MontyModule["Monty"]["create"]>>;

let montyModule: Promise<MontyModule> | undefined;
let sharedPool: Promise<MontyPool> | undefined;

function loadMonty(): Promise<MontyModule> {
  return (montyModule ??= import("@pydantic/monty"));
}

function getPool(mod: MontyModule): Promise<MontyPool> {
  if (!sharedPool) {
    // maxCheckoutsPerWorker: 1 guarantees a fresh disposable subprocess per
    // request while avoiding repeated NativePool/runtime creation overhead.
    sharedPool = mod.Monty.create({
      binaryPath: resolveWorker("husk/worker-monty"),
      minProcesses: 0,
      maxProcesses: 8,
      maxCheckoutsPerWorker: 1,
      requestTimeout: 5,
    }).catch((err: unknown) => {
      sharedPool = undefined;
      throw err;
    });
  }
  return sharedPool;
}

// No guest state or subprocess survives a request. Use manual suspensions so
// host() has synchronous Python semantics even for async application handlers.
const monty: Runner = async ({ code, input, signal, deadline, dispatch, limit }) => {
  const mod = await loadMonty();
  const { MontyComplete, FunctionSnapshot, MontyCrashedError, MontyDisconnectError } = mod;
  signal.throwIfAborted();
  const seconds = Math.max(0.001, (deadline - performance.now()) / 1000);
  const pool = await getPool(mod);
  signal.throwIfAborted();
  const session = await pool.checkout({
    limits: {
      maxFeedDurationSecs: Math.min(0.25, seconds),
      maxMemory: 16000000,
      maxSuspensions: 1100,
      maxTotalSleepSecs: 0,
    },
    osPolicy: { sleep: "zero" },
  });
  let closed = false;
  const closeSession = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return session.close().catch(() => {});
  };
  const onAbort = () => {
    void closeSession();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const program =
      "import json\ndef __husk(input):\n    " +
      code.replaceAll("\n", "\n    ") +
      "\njson.dumps(__husk(json.loads(_input)), separators=(',',':'))";
    let output = 0;
    const unavailable = () => {
      throw new Denied();
    };
    let state = await session.feedStart(program, {
      inputs: { _input: input },
      externalLookup: dispatch
        ? { host: unavailable, read_text: unavailable, write_text: unavailable }
        : {},
      printCallback: (_stream, text) => {
        output += Buffer.byteLength(text);
        if (output > limit) throw Error("overflow");
      },
    });
    while (!(state instanceof MontyComplete)) {
      signal.throwIfAborted();
      if (state instanceof FunctionSnapshot && dispatch) {
        const name = state.functionName;
        const [key, value] = state.args;
        if (!state.isOsFunction && name === "host") {
          state = await state.resume(await dispatch("host", key, value ?? null));
          continue;
        }
        if (name === (state.isOsFunction ? "Path.read_text" : "read_text")) {
          state = await state.resume(await dispatch("read", key, ""));
          continue;
        }
        if (name === (state.isOsFunction ? "Path.write_text" : "write_text")) {
          if (typeof value !== "string") throw new Denied();
          await dispatch("write", key, value);
          let length = 0;
          for (const _char of value) length++;
          state = await state.resume(length);
          continue;
        }
      }
      state = await state.resumeAuto();
    }
    if (output > limit) return { ok: false, error: "overflow" };
    if (output || typeof state.output !== "string") return { ok: false, error: "guest" };
    return { ok: true, data: state.output };
  } catch (error) {
    if (error instanceof Denied) throw error;
    if (error instanceof MontyCrashedError)
      return { ok: false, error: error.timedOut ? "timeout" : "runtime" };
    if (error instanceof MontyDisconnectError) return { ok: false, error: "runtime" };
    if (error instanceof Error && error.message === "overflow")
      return { ok: false, error: "overflow" };
    if (error instanceof Error && "typeName" in error && error.typeName === "TimeoutError")
      return { ok: false, error: "fuel" };
    return { ok: false, error: "guest" };
  } finally {
    signal.removeEventListener("abort", onAbort);
    await closeSession();
  }
};
export function run(request: Request): Promise<Result> {
  return execute(request, monty);
}
export { run as runPython };
