# Husk 0.3.0-rc.1 review guide

This is a local release candidate. The review covers the SDK, private npm builds and a one-job Linux container. No PlanE code, deployment, publication or Bash support is included.

## Review the change

The 0.2 prototype is commit `8034433`. The branch `review/runtime-isolation` preserves the release candidate at `c7bde0e`. Inspect the source change separately from generated benchmark data.

```sh
git diff 8034433..c7bde0e -- engine broker isolation sdk tools test Dockerfile .dockerignore package.json package-lock.json
git diff --check 8034433..c7bde0e
```

The source archive includes the full tree, including the unchanged Blood broker and SWC transform. The adjacent Git bundle includes both branches and can be cloned offline.

## Trust and execution

1. The caller chooses the engine, deadline, inputs, file permissions and capability handlers. The container interface admits one JSON job, forbids handlers, runs as node, and puts an independent 10-second limit around the whole process. Use the runtime flags in the README.
2. The trusted Node SDK starts guarded executables. Review `isolation/guard.c` and `isolation/linux.h` first. The launcher resolves the worker relative to its own location, installs limits and OS policy, then replaces itself with the worker. Missing enforcement is fatal. Files under bin/native are implementation details and must never be invoked as the SDK entry point.
3. Review `engine/main.blood` and `engine/adapter.c` for Wasm admission, memory, instruction budgets and output handling. The embedded AOT images come from trusted builds. CPython has a read-only standard library. Monty uses its own guarded subprocess and a native client binding in Node. Its Python subset and limits differ from CPython.
4. Review `sdk/core.ts`, `sdk/broker.ts`, `sdk/python.ts` and `broker/main.blood` together. A guest can supply arbitrary messages. The SDK checks frame shape, JSON and grants. The Blood process owns per-request text files and quota counters. Only successful requests return an approved snapshot. Host effects can persist across failures.
5. Review the Dockerfile, build script and package checks for artifact selection, download hashes, platform restrictions and missing-worker behavior. The Docker runtime uses locked production dependencies. Only the package test cache uses separate registry resolution.

## Evidence

- Apple Silicon macOS and Linux arm64 Docker builds passed tsrs, 52 Node tests, three Blood tests and Blood check and lint. Pudding proved four laws through eight theorems and 80 finite cases. Two model tests replayed 21 histories with 40 steps.
- Five archives per platform installed in clean directories. Consumer type checks and real execution passed. The macOS runs also checked esbuild tree shaking. To repeat the concurrency check, run `node bench/soak.mjs` after a full build or copy the script into a fresh combined-package consumer. It checks 200 isolated results with eight simultaneous runs, including host calls and file writes.
- The OS policy fixture checks a test-owned file, environment clearing, kernel timer and resource limits. Linux additionally checks address space and socket denial. The container checks cover all four runners, denied grants, unauthorized writes, job timeout and incomplete input.
- The benchmark compares a small JSON calculation through the SDK and PlanE's local Agent OS executor. It includes process launch and teardown, excludes Docker startup, and overlapped build activity. Use the raw samples for directional assessment only.

## Before deployment

Have a second reviewer assess the native launcher, policy and trusted subprocess bindings. Verify the production kernel, CPU and runtime flags on the deployment host. Linux x86-64 is unverified. Keep macOS for development. Review third-party provenance and redistribution requirements before publishing. The SDK trusts its own installation and application handlers. Treat output as untrusted, bound aggregate tenant capacity outside the SDK and keep authentication and authorization in the calling service. No production deployment or independent security audit has taken place.
