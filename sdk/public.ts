/**
 * Shared Husk core types and immutable limit configurations (`defaultLimits`,
 * `minLimits`, `maxLimits`, and `limits`).
 *
 * @module husk/core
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
