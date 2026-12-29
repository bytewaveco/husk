import { execute, wasm, type Request, type Result } from "./core.ts";
export type { Request, Result, Failure, Json } from "./core.ts";
export function run(request: Request): Promise<Result> {
  return execute(request, wasm("husk/worker-ts", "typescript"));
}
export { run as runTypeScript };
