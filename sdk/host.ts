import type { Json } from "./core.ts";
export type Capability = (input: Json, signal: AbortSignal) => Promise<Json>;
export function capability<I, O extends Json>(spec: {
  parse: (value: Json) => I;
  run: (input: I, signal: AbortSignal) => O | Promise<O>;
  result: (value: unknown) => O;
}): Capability {
  return async (value, signal) => {
    const parsed = spec.parse(value);
    signal.throwIfAborted();
    return spec.result(await spec.run(parsed, signal));
  };
}
