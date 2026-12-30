import { execute, wasm, type Request, type Result } from "./core.ts";
export type { Request, Result, Failure, Json } from "./core.ts";
const runner = wasm("@bytewaveco/husk/worker-ts", "typescript");
export function run(request: Request): Promise<Result> {
  return execute(request, runner);
}
export { run as runTypeScript };
