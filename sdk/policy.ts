/**
 * Pure policy functions verified by Pudding formal laws.
 *
 * These guards encode the core admission, terminal-state, and concurrency
 * invariants shared across every Husk runtime.
 */

/** Maximum wall-clock timeout accepted by the policy (15 minutes). */
export const MAX_TIMEOUT_MS = 900_000;

/** Maximum JSON result size accepted by the policy (8 MiB). */
export const MAX_RESULT_BYTES = 8_388_608;

/** Maximum per-runtime concurrency ceiling accepted by the policy. */
export const MAX_CONCURRENCY = 64;

/**
 * Checks whether a safe-integer timeout and result byte limit fall within the
 * hard policy bounds.
 *
 * @param timeout - Requested wall-clock timeout in milliseconds.
 * @param output - Requested maximum JSON result size in bytes.
 * @returns `true` when both values are strictly positive and within hard ceilings.
 */
export function permits(timeout: number, output: number): boolean {
  return timeout >= 1 && timeout <= MAX_TIMEOUT_MS && output >= 1 && output <= MAX_RESULT_BYTES;
}

/**
 * Checks whether a safe-integer value lies within an inclusive `[min, max]` range.
 *
 * @param value - Candidate integer value.
 * @param min - Inclusive minimum bound.
 * @param max - Inclusive maximum bound.
 * @returns `true` when `min <= value <= max`.
 */
export function withinBounds(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

/** Lifecycle phases for a single worker execution. */
export type Phase = "running" | "cancelled" | "timeout" | "overflow" | "closed";

/**
 * Transitions an execution phase to a terminal event. Once a terminal phase is
 * recorded, later events are ignored so the first terminal cause is preserved.
 *
 * @param current - Current execution phase.
 * @param event - Candidate terminal event.
 * @returns The irrevocable resulting phase.
 */
export function settle(current: Phase, event: Exclude<Phase, "running">): Phase {
  return current === "running" ? event : current;
}

/**
 * Checks whether another execution may start under the configured concurrency cap.
 *
 * @param active - Number of currently active executions on the runtime.
 * @param maxConcurrency - Configured concurrency ceiling (defaults to `8`).
 * @returns `true` when `active` is non-negative and strictly below `maxConcurrency`.
 */
export function canStart(active: number, maxConcurrency = 8): boolean {
  return (
    active >= 0 && maxConcurrency >= 1 && maxConcurrency <= MAX_CONCURRENCY && active < maxConcurrency
  );
}
