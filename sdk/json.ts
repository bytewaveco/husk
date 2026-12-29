import type { Json } from "./core.ts";
// JSON.parse can produce Infinity for a numeric exponent. Limit nesting before
// passing results to application code that may recursively traverse them.
export function isJson(value: unknown, depth = 0): value is Json {
  if (depth > 64) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  return Object.values(value).every((item) => isJson(item, depth + 1));
}

// Account for the wire size while walking data, before serializing. A small
// object graph with repeated references can expand far beyond the byte limit.
export function encodeInput(input: unknown): string | undefined {
  let remaining = 65536;
  const parts: string[] = [];
  function emit(token: string): boolean {
    remaining -= Buffer.byteLength(token);
    if (remaining < 0) return false;
    parts.push(token);
    return true;
  }
  function visit(value: unknown, depth: number): boolean {
    if (depth > 64 || remaining <= 0) return false;
    if (typeof value === "string") return value.length <= remaining && emit(JSON.stringify(value));
    if (value === null || typeof value === "boolean") return emit(String(value));
    if (typeof value === "number") return Number.isFinite(value) && emit(String(value));
    if (typeof value !== "object") return false;
    const array = Array.isArray(value);
    if (array && value.length > remaining) return false;
    if (
      !array &&
      Object.getPrototypeOf(value) !== null &&
      Object.getPrototypeOf(value) !== Object.prototype
    )
      return false;
    if (!emit(array ? "[" : "{")) return false;
    let n = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (n && !emit(",")) return false;
      if (array) {
        if (key !== String(n)) return false;
      } else if (key.length > remaining || !emit(JSON.stringify(key)) || !emit(":")) return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || !visit(descriptor.value, depth + 1))
        return false;
      n++;
    }
    return (!array || n === value.length) && emit(array ? "]" : "}");
  }
  return visit(input, 0) ? parts.join("") : undefined;
}
