import { domain, expect, law, type Integer } from "@bytewaveco/pudding";
import { canStart, permits, settle, type Phase } from "../sdk/policy.ts";

type Budget = { ms: Integer<-1000000, 1000000>; bytes: Integer<-1000000, 1000000> };
law(
  "admitted requests have positive bounded time and output",
  domain<Budget>(),
  ({ ms, bytes }) => {
    if (permits(ms, bytes)) {
      expect(ms).toBeGreaterThan(0);
      expect(bytes).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(5000);
      expect(bytes).toBeLessThanOrEqual(262144);
    }
  },
);
law(
  "legal budgets are accepted",
  domain<{ ms: Integer<1, 5000>; bytes: Integer<1, 262144> }>(),
  ({ ms, bytes }) => {
    expect(permits(ms, bytes)).toBe(true);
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

law("a new execution fits exactly when a slot remains", domain<Integer<0, 1000000>>(), (active) => {
  expect(canStart(active)).toBe(active + 1 <= 8);
});
