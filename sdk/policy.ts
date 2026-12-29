// Inputs have already passed the SDK's safe-integer check.
export function permits(timeout: number, output: number): boolean {
  return timeout >= 1 && timeout <= 5000 && output >= 1 && output <= 262144;
}

export type Phase = "running" | "cancelled" | "timeout" | "overflow" | "closed";
export function settle(current: Phase, event: Exclude<Phase, "running">): Phase {
  return current === "running" ? event : current;
}

export function canStart(active: number): boolean {
  return active >= 0 && active < 8;
}
