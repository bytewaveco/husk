import {
  buildRuntime,
  defaultPool,
  wasm,
  type Request,
  type Result,
  type Runtime,
  type RuntimeOptions,
} from "./core.ts";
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

const runner = wasm("@bytewaveco/husk/worker-js", "javascript");
const defaultRuntime = buildRuntime("javascript", () => ({ runner }), undefined, defaultPool);

/**
 * Creates a configured JavaScript runtime backed by QuickJS-NG in Wasmtime.
 *
 * Unspecified limits inherit from {@link defaultLimits}, which are identical across
 * all Husk runtimes. Per-request `request.limits` overrides take precedence over
 * the runtime defaults.
 *
 * @param options - Optional default resource limits for this runtime instance.
 * @returns A configured {@link Runtime} instance.
 * @throws {RangeError} If any configured limit is unknown or outside allowed bounds.
 */
export function createRuntime(options?: RuntimeOptions): Runtime {
  return buildRuntime("javascript", () => ({ runner }), options);
}

/**
 * Executes a JavaScript function body in an isolated disposable worker using
 * {@link defaultLimits} (with optional per-request overrides on `request.limits`).
 *
 * Host capabilities can be called sequentially (`await host(name, value)`) or
 * in parallel (`await Promise.all([host(...), host(...)])` / `await host.all(...)`).
 *
 * @param request - Execution request with code, optional input, limits, filesystem, and host grants.
 * @returns Structured {@link Result}; never throws.
 */
export function run(request: Request): Promise<Result> {
  return defaultRuntime.run(request);
}

export { run as runJavaScript, createRuntime as createJavaScriptRuntime };
