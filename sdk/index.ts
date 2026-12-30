/**
 * Root entry point exporting all four Husk runtimes (`run*` and `create*Runtime`),
 * shared limit configurations, and core TypeScript types.
 *
 * Import from a language subpath (`husk/typescript`, `husk/javascript`,
 * `husk/python`, `husk/cpython`) for single-language usage and tree shaking.
 *
 * @module husk
 */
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
export { runTypeScript, createTypeScriptRuntime } from "./typescript.ts";
export { runJavaScript, createJavaScriptRuntime } from "./javascript.ts";
export { runPython, createPythonRuntime } from "./python.ts";
export { runCPython, createCPythonRuntime } from "./cpython.ts";
