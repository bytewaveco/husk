import { domain, expect, law, type Integer } from "@bytewaveco/pudding";
import {
  canStart,
  MAX_CONCURRENCY,
  MAX_RESULT_BYTES,
  MAX_TIMEOUT_MS,
  permits,
  settle,
  withinBounds,
  type Phase,
} from "../sdk/policy.ts";

type Budget = { ms: Integer<-1000000, 1000000>; bytes: Integer<-1000000, 9000000> };
law(
  "admitted requests have positive bounded time and output",
  domain<Budget>(),
  ({ ms, bytes }) => {
    if (permits(ms, bytes)) {
      expect(ms).toBeGreaterThan(0);
      expect(bytes).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
      expect(bytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    }
  },
);
law(
  "legal budgets are accepted",
  domain<{ ms: Integer<1, 900000>; bytes: Integer<1, 8388608> }>(),
  ({ ms, bytes }) => {
    expect(permits(ms, bytes)).toBe(true);
  },
);
law(
  "withinBounds holds exactly for inclusive intervals",
  domain<{ v: Integer<-100, 100>; min: Integer<0, 50>; max: Integer<50, 100> }>(),
  ({ v, min, max }) => {
    expect(withinBounds(v, min, max)).toBe(v >= min && v <= max);
  },
);
type End = "cancelled" | "timeout" | "overflow" | "closed";
law(
  "a terminal event is irrevocable",
  domain<{ initial: Phase; first: End; next: End }>(),
  ({ initial, first, next }) => {
    const final = settle(settle(initial, first), next);
    expect(final).toBe(initial === "running" ? first : initial);
  },
);
law(
  "a new execution fits exactly when a slot remains under configured concurrency",
  domain<{ active: Integer<0, 1000>; cap: Integer<1, 64> }>(),
  ({ active, cap }) => {
    expect(canStart(active, cap)).toBe(active + 1 <= cap);
    expect(cap).toBeLessThanOrEqual(MAX_CONCURRENCY);
  },
);
