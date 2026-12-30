import type { Json } from "./core.ts";

/**
 * Result of bounded JSON validation and encoding.
 */
export type EncodeJsonResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "size" | "depth" | "type"; readonly message: string };

/**
 * Checks whether an unknown value is strictly valid JSON data (no `NaN`,
 * `Infinity`, functions, symbols, or non-finite numbers) whose container nesting
 * depth does not exceed `maxDepth`.
 *
 * Container depth counts every enclosing array or object: primitives have depth
 * `0`, `[]` and `{}` have depth `1`, and `[[]]` has depth `2`.
 *
 * @param value - Candidate value to inspect.
 * @param maxDepth - Maximum allowed object/array nesting depth (default `64`).
 * @param depth - Current enclosing container depth (internal).
 * @returns `true` if `value` is valid bounded JSON.
 */
export function isJson(value: unknown, maxDepth = 64, depth = 0): value is Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (depth + 1 > maxDepth) return false;
  return Object.values(value).every((item) => isJson(item, maxDepth, depth + 1));
}

/**
 * Validates and serializes a JSON value while enforcing byte-length and
 * container nesting limits incrementally, before building the final string.
 *
 * Container depth counts every enclosing array or object: primitives have depth
 * `0`, `[]` and `{}` have depth `1`, and `[[]]` has depth `2`.
 * Walking the graph without invoking getter accessors prevents a small object
 * graph with shared references or traps from expanding past `maxBytes`.
 *
 * @param input - Value to validate and serialize.
 * @param maxBytes - Maximum UTF-8 byte length of the serialized JSON (default `65536`).
 * @param maxDepth - Maximum allowed object/array nesting depth (default `64`).
 * @param label - Human-readable label used in actionable error messages (default `"Input"`).
 * @returns The serialized JSON text or a structured validation failure with an actionable message.
 */
export function encodeJson(
  input: unknown,
  maxBytes = 65_536,
  maxDepth = 64,
  label = "Input",
): EncodeJsonResult {
  let remaining = maxBytes;
  const parts: string[] = [];
  let failure: { reason: "size" | "depth" | "type"; message: string } | undefined;

  function fail(reason: "size" | "depth" | "type", message: string): false {
    if (!failure) failure = { reason, message };
    return false;
  }

  function emit(token: string): boolean {
    remaining -= Buffer.byteLength(token);
    if (remaining < 0) {
      return fail(
        "size",
        `${label} JSON payload exceeds maximum size of ${maxBytes} bytes. Reduce the payload size or increase the corresponding byte limit.`,
      );
    }
    parts.push(token);
    return true;
  }

  function visit(value: unknown, depth: number): boolean {
    if (remaining <= 0) {
      return fail(
        "size",
        `${label} JSON payload exceeds maximum size of ${maxBytes} bytes. Reduce the payload size or increase the corresponding byte limit.`,
      );
    }
    if (typeof value === "string") {
      if (value.length > remaining) {
        return fail(
          "size",
          `${label} JSON payload exceeds maximum size of ${maxBytes} bytes. Reduce the payload size or increase the corresponding byte limit.`,
        );
      }
      return emit(JSON.stringify(value));
    }
    if (value === null || typeof value === "boolean") return emit(String(value));
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        return fail(
          "type",
          `${label} contains a non-finite number (${String(value)}). JSON only supports finite numbers.`,
        );
      }
      return emit(String(value));
    }
    if (typeof value !== "object") {
      return fail(
        "type",
        `${label} contains an unsupported value of type "${typeof value}". Only plain JSON values (null, boolean, finite number, string, array, plain object) are allowed.`,
      );
    }
    if (depth + 1 > maxDepth) {
      return fail(
        "depth",
        `${label} JSON nesting depth exceeds maxJsonDepth limit (${maxDepth}). Flatten the structure or increase limits.maxJsonDepth.`,
      );
    }
    const array = Array.isArray(value);
    if (array && value.length > remaining) {
      return fail(
        "size",
        `${label} JSON payload exceeds maximum size of ${maxBytes} bytes. Reduce the payload size or increase the corresponding byte limit.`,
      );
    }
    if (
      !array &&
      Object.getPrototypeOf(value) !== null &&
      Object.getPrototypeOf(value) !== Object.prototype
    ) {
      return fail(
        "type",
        `${label} contains a non-plain object instance. Convert class instances, Dates, Maps, or Sets to plain JSON values.`,
      );
    }
    if (!emit(array ? "[" : "{")) return false;
    let n = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (n && !emit(",")) return false;
      if (array) {
        if (key !== String(n)) {
          return fail("type", `${label} contains a sparse array or non-index array property.`);
        }
      } else {
        if (key.length > remaining) {
          return fail(
            "size",
            `${label} JSON payload exceeds maximum size of ${maxBytes} bytes. Reduce the payload size or increase the corresponding byte limit.`,
          );
        }
        if (!emit(JSON.stringify(key)) || !emit(":")) return false;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) {
        return fail(
          "type",
          `${label} contains an accessor property ("${key}"). Pass plain data properties only.`,
        );
      }
      if (!visit(descriptor.value, depth + 1)) return false;
      n++;
    }
    if (array && n !== value.length) {
      return fail("type", `${label} contains a sparse array with missing elements.`);
    }
    return emit(array ? "]" : "}");
  }

  if (visit(input, 0)) return { ok: true, text: parts.join("") };
  return {
    ok: false,
    reason: failure?.reason ?? "type",
    message: failure?.message ?? `${label} must be valid JSON data.`,
  };
}

/**
 * Convenience wrapper around {@link encodeJson} returning the encoded JSON
 * string on success or `undefined` on validation failure.
 *
 * @param input - Value to validate and serialize.
 * @param maxBytes - Maximum UTF-8 byte length (default `65536`).
 * @param maxDepth - Maximum JSON nesting depth (default `64`).
 * @returns Serialized JSON text or `undefined`.
 */
export function encodeInput(
  input: unknown,
  maxBytes = 65_536,
  maxDepth = 64,
): string | undefined {
  const encoded = encodeJson(input, maxBytes, maxDepth);
  return encoded.ok ? encoded.text : undefined;
}
