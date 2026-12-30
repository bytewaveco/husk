import { MAX_CONCURRENCY, MAX_RESULT_BYTES, MAX_TIMEOUT_MS, withinBounds } from "./policy.ts";

/**
 * Complete set of resource and safety limits enforced for a Husk runtime.
 *
 * Every runtime (`typescript`, `javascript`, `python`, and `cpython`) uses the
 * exact same {@link defaultLimits}, {@link minLimits}, and {@link maxLimits} so
 * callers get identical, predictable behavior across all execution environments.
 */
export interface RuntimeLimits {
  /** Maximum wall-clock execution duration in milliseconds. */
  readonly timeoutMs: number;
  /**
   * Maximum instruction / compute fuel budget per execution.
   *
   * Wasmtime runtimes (`typescript`, `javascript`, `cpython`) enforce this
   * directly as WebAssembly fuel instructions (including TypeScript stripping).
   * The Monty Python runtime maps it proportionally to its per-feed compute
   * duration budget (`2_000_000_000` fuel = 250 ms).
   */
  readonly maxFuel: number;
  /** Maximum guest memory allocation in bytes. */
  readonly maxMemoryBytes: number;
  /** Maximum UTF-8 byte length of the guest source code string. */
  readonly maxSourceBytes: number;
  /** Maximum UTF-8 byte length of the JSON-encoded request input payload. */
  readonly maxInputBytes: number;
  /** Maximum UTF-8 byte length of the JSON-encoded return value. */
  readonly maxResultBytes: number;
  /** Maximum total host capability calls permitted during a single execution. */
  readonly maxHostCalls: number;
  /** Maximum number of host capability calls allowed to execute in parallel. */
  readonly maxHostConcurrency: number;
  /** Maximum UTF-8 byte length of each host call argument or return JSON payload. */
  readonly maxHostPayloadBytes: number;
  /** Maximum number of distinct host capability grants per request. */
  readonly maxHostGrants: number;
  /** Maximum object/array nesting depth for JSON inputs, host payloads, and results. */
  readonly maxJsonDepth: number;
  /** Maximum number of concurrent executions allowed per runtime instance. */
  readonly maxConcurrency: number;
  /** Maximum combined UTF-8 byte size of all virtual filesystem files. */
  readonly maxFileBytes: number;
  /** Maximum number of files (input, temporary, and output) in the virtual filesystem. */
  readonly maxFiles: number;
  /** Maximum combined virtual filesystem read and write operations per execution. */
  readonly maxFileOperations: number;
  /** Maximum UTF-8 byte length of any virtual filesystem path. */
  readonly maxPathBytes: number;
}

/**
 * Partial override object accepted when configuring a runtime instance or a
 * single execution request. Omitted keys inherit from the runtime's defaults.
 */
export type RuntimeLimitOverrides = {
  readonly [K in keyof RuntimeLimits]?: RuntimeLimits[K] | undefined;
};

/**
 * Per-request limit overrides (every limit in {@link RuntimeLimits}).
 *
 * Note that `maxConcurrency` on a per-request override can only tighten the
 * runtime's configured concurrency ceiling; to raise concurrency above the
 * default, pass `limits.maxConcurrency` to `createRuntime()`.
 */
export type RequestLimitOverrides = RuntimeLimitOverrides;

/**
 * Minimum valid value for every field in {@link RuntimeLimits}.
 */
export const minLimits: Readonly<RuntimeLimits> = Object.freeze({
  timeoutMs: 1,
  maxFuel: 1,
  maxMemoryBytes: 1_048_576, // 1 MiB
  maxSourceBytes: 1,
  maxInputBytes: 1,
  maxResultBytes: 1,
  maxHostCalls: 0,
  maxHostConcurrency: 1,
  maxHostPayloadBytes: 1,
  maxHostGrants: 0,
  maxJsonDepth: 1,
  maxConcurrency: 1,
  maxFileBytes: 0,
  maxFiles: 0,
  maxFileOperations: 0,
  maxPathBytes: 1,
});

/**
 * Safe default limits shared identically by every Husk runtime.
 */
export const defaultLimits: Readonly<RuntimeLimits> = Object.freeze({
  timeoutMs: 2_000, // 2 seconds
  maxFuel: 2_000_000_000, // 2 billion instructions (~250ms compute)
  maxMemoryBytes: 67_108_864, // 64 MiB
  maxSourceBytes: 65_536, // 64 KiB
  maxInputBytes: 65_536, // 64 KiB
  maxResultBytes: 65_536, // 64 KiB
  maxHostCalls: 16,
  maxHostConcurrency: 4,
  maxHostPayloadBytes: 65_536, // 64 KiB
  maxHostGrants: 64,
  maxJsonDepth: 64,
  maxConcurrency: 8,
  maxFileBytes: 4_194_304, // 4 MiB
  maxFiles: 128,
  maxFileOperations: 256,
  maxPathBytes: 256,
});

/**
 * Hard maximum ceiling for every field in {@link RuntimeLimits}.
 *
 * Overrides exceeding these bounds are rejected by both the SDK and the
 * isolated worker/broker binaries.
 */
export const maxLimits: Readonly<RuntimeLimits> = Object.freeze({
  timeoutMs: MAX_TIMEOUT_MS, // 15 minutes
  maxFuel: 100_000_000_000, // 100 billion instructions
  maxMemoryBytes: 268_435_456, // 256 MiB
  maxSourceBytes: 1_048_576, // 1 MiB
  maxInputBytes: 4_194_304, // 4 MiB
  maxResultBytes: MAX_RESULT_BYTES, // 8 MiB
  maxHostCalls: 256,
  maxHostConcurrency: 32,
  maxHostPayloadBytes: 4_194_304, // 4 MiB
  maxHostGrants: 256,
  maxJsonDepth: 128,
  maxConcurrency: MAX_CONCURRENCY,
  maxFileBytes: 67_108_864, // 64 MiB
  maxFiles: 1_024,
  maxFileOperations: 4_096,
  maxPathBytes: 1_024,
});

/**
 * Alias for {@link maxLimits}, exposing the hard maximum limit ceilings.
 */
export const limits: Readonly<RuntimeLimits> = maxLimits;

/** Ordered list of all valid {@link RuntimeLimits} keys for strict validation. */
const limitKeys: readonly (keyof RuntimeLimits)[] = Object.freeze([
  "timeoutMs",
  "maxFuel",
  "maxMemoryBytes",
  "maxSourceBytes",
  "maxInputBytes",
  "maxResultBytes",
  "maxHostCalls",
  "maxHostConcurrency",
  "maxHostPayloadBytes",
  "maxHostGrants",
  "maxJsonDepth",
  "maxConcurrency",
  "maxFileBytes",
  "maxFiles",
  "maxFileOperations",
  "maxPathBytes",
]);

const limitKeySet = new Set<string>(limitKeys);

/**
 * Formats an untrusted value for diagnostic messages without invoking user-defined
 * `toString`/`valueOf` methods that could throw.
 */
export function describeValue(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "boolean":
    case "number":
      return String(value);
    case "bigint":
      return value.toString() + "n";
    case "string":
      return JSON.stringify(value.length > 64 ? value.slice(0, 64) + "..." : value);
    case "symbol":
      return "[Symbol]";
    case "function":
      return "[Function]";
    case "object":
    default:
      return Array.isArray(value) ? "[Array]" : "[Object]";
  }
}

/**
 * Result of resolving and validating a set of limit overrides.
 */
export type ResolvedLimitsResult =
  | { readonly ok: true; readonly limits: Readonly<RuntimeLimits> }
  | { readonly ok: false; readonly message: string };

/**
 * Validates and merges partial limit overrides onto a base {@link RuntimeLimits}
 * configuration, returning an actionable error message on any unknown key or
 * out-of-range value.
 *
 * @param base - Baseline limits (typically {@link defaultLimits} or a runtime's limits).
 * @param overrides - Optional caller-supplied overrides to merge on top of `base`.
 * @returns Either the frozen resolved limits or an actionable validation error.
 */
export function resolveLimits(
  base: Readonly<RuntimeLimits>,
  overrides?: RuntimeLimitOverrides | undefined,
): ResolvedLimitsResult {
  if (overrides === undefined) return { ok: true, limits: base };
  if (overrides === null || typeof overrides !== "object" || Array.isArray(overrides)) {
    return {
      ok: false,
      message: 'Invalid "limits": expected a plain object of numeric limit overrides.',
    };
  }
  const proto = Object.getPrototypeOf(overrides);
  if (proto !== null && proto !== Object.prototype) {
    return {
      ok: false,
      message: 'Invalid "limits": expected a plain object of numeric limit overrides.',
    };
  }
  for (const key of Object.keys(overrides)) {
    if (!limitKeySet.has(key)) {
      return {
        ok: false,
        message: `Unknown limit "${key}". Valid limit keys are: ${limitKeys.join(", ")}.`,
      };
    }
  }
  const merged: Record<keyof RuntimeLimits, number> = { ...base };
  for (const key of limitKeys) {
    const raw: unknown = overrides[key];
    if (raw === undefined) continue;
    const min = minLimits[key];
    const max = maxLimits[key];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || !withinBounds(raw, min, max)) {
      return {
        ok: false,
        message: `Invalid limit "${key}": got ${describeValue(raw)}. Expected a safe integer between ${min} and ${max}.`,
      };
    }
    merged[key] = raw;
  }
  return { ok: true, limits: Object.freeze(merged) };
}
