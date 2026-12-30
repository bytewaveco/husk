import type { Json } from "./core.ts";

/**
 * Host capability handler invoked when guest code calls `host(name, value)` or
 * parallel batch calls (`Promise.all([host(...)])` / `host.all(...)` in JS/TS,
 * `host_all(...)` in Python).
 *
 * Handlers run in the trusted Node host process with the execution's abort
 * signal and must treat `input` as untrusted guest data.
 *
 * @param input - JSON value supplied by the guest.
 * @param signal - Abort signal triggered on timeout, cancellation, or sibling batch failure.
 * @returns A JSON-serializable response returned to the guest.
 */
export type Capability = (input: Json, signal: AbortSignal) => Promise<Json>;

/**
 * Specification for defining a validated {@link Capability} via {@link capability}.
 *
 * @typeParam I - Parsed and validated input type passed to `run`.
 * @typeParam O - Validated JSON-serializable output type returned to the guest.
 */
export interface CapabilitySpec<I, O extends Json> {
  /** Validates and narrows the untrusted JSON input from the guest. */
  parse: (value: Json) => I;
  /** Executes the host action using the validated input and cancellation signal. */
  run: (input: I, signal: AbortSignal) => O | Promise<O>;
  /** Validates the host output before returning it across the guest boundary. */
  result: (value: unknown) => O;
}

/**
 * Explicit opt-in error class for host capabilities that intentionally expose a
 * safe, caller-facing diagnostic message in `Result.message`.
 *
 * Ordinary exceptions thrown inside `parse`, `run`, or `result` are never
 * forwarded verbatim so private application internals cannot leak through
 * `Result.message`. Throw `PublicCapabilityError` when you want a specific
 * guidance message surfaced to the caller or agent.
 *
 * @example
 * ```ts
 * import { capability, PublicCapabilityError } from "@bytewaveco/husk/host"
 *
 * const upper = capability({
 *   parse: (v) => {
 *     if (typeof v !== "string") throw new PublicCapabilityError("Expected a text string")
 *     return v
 *   },
 *   run: (text) => text.toUpperCase(),
 *   result: (v) => String(v),
 * })
 * ```
 */
export class PublicCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicCapabilityError";
  }
}

/**
 * Internal error wrapping which capability phase (`parse`, `run`, or `result`)
 * failed, carrying a public message only if the handler explicitly threw
 * {@link PublicCapabilityError}.
 * @internal
 */
export class CapabilityError extends Error {
  readonly phase: "parse" | "run" | "result";
  readonly publicMessage: string | undefined;

  constructor(phase: "parse" | "run" | "result", cause: unknown) {
    const publicMessage =
      cause instanceof PublicCapabilityError && cause.message.trim()
        ? cause.message
        : undefined;
    super(publicMessage ?? `Capability ${phase} failed`);
    this.name = "CapabilityError";
    this.phase = phase;
    this.publicMessage = publicMessage;
  }
}

/**
 * Creates a validated host {@link Capability} that checks untrusted guest input,
 * respects cancellation, executes the application handler, and validates the
 * response before sending it back to the guest.
 *
 * By default, arbitrary exceptions thrown by `parse`, `run`, or `result` report
 * only the capability name and failing phase without disclosing private error
 * details. Throw {@link PublicCapabilityError} to surface a curated diagnostic.
 *
 * @typeParam I - Validated input type produced by `spec.parse`.
 * @typeParam O - Validated JSON output type produced by `spec.result`.
 * @param spec - Input parser, execution handler, and result validator.
 * @returns A {@link Capability} ready to register under `request.host`.
 */
export function capability<I, O extends Json>(spec: CapabilitySpec<I, O>): Capability {
  return async (value, signal) => {
    let parsed: I;
    try {
      parsed = spec.parse(value);
    } catch (error) {
      throw new CapabilityError("parse", error);
    }
    signal.throwIfAborted();
    let raw: O;
    try {
      raw = await spec.run(parsed, signal);
    } catch (error) {
      throw new CapabilityError("run", error);
    }
    try {
      return spec.result(raw);
    } catch (error) {
      throw new CapabilityError("result", error);
    }
  };
}
