# Isolation

Husk has not had an independent security audit. This page says what it enforces, what it trusts and what is left to you. [REVIEW.md](../REVIEW.md) is a guide for reviewing the code.

## Limits

Every runtime (`typescript`, `javascript`, `python`, and `cpython`) shares the exact same safe defaults (`defaultLimits`) and maximum ceilings (`maxLimits`) exported from `@bytewaveco/husk/core` and every language subpath:

| Limit | Default | Maximum |
| --- | ---: | ---: |
| `timeoutMs` (wall time) | 2,000 ms | 900,000 ms |
| `maxFuel` (instructions / compute) | 2,000,000,000 | 100,000,000,000 |
| `maxMemoryBytes` (guest memory) | 64 MiB | 256 MiB |
| `maxSourceBytes` (source code) | 64 KiB | 1 MiB |
| `maxInputBytes` (JSON input) | 64 KiB | 4 MiB |
| `maxResultBytes` (JSON return value) | 64 KiB | 8 MiB |
| `maxHostCalls` (total host calls) | 16 | 256 |
| `maxHostConcurrency` (parallel host calls) | 4 | 32 |
| `maxHostPayloadBytes` (host arg/response) | 64 KiB | 4 MiB |
| `maxHostGrants` (registered capabilities) | 64 | 256 |
| `maxJsonDepth` (JSON nesting depth) | 64 | 128 |
| `maxConcurrency` (concurrent runs per runtime) | 8 | 64 |
| `maxFileBytes` (VFS combined bytes) | 4 MiB | 64 MiB |
| `maxFiles` (VFS file count) | 128 | 1,024 |
| `maxFileOperations` (VFS reads + writes) | 256 | 4,096 |
| `maxPathBytes` (VFS path length) | 256 | 1,024 |

Override defaults per runtime instance with `createRuntime({ limits })` or per request with `run({ code, limits })` (top-level `timeoutMs`, `maxOutputBytes`, and `maxHostCalls` remain accepted as shorthand). Each custom runtime instance owns its own concurrency slot pool bounded by `limits.maxConcurrency`; the default top-level `run*` functions share the default pool of 8 slots and return `busy` beyond that.

Wasmtime runtimes (`typescript`, `javascript`, `cpython`) enforce `maxFuel` directly as WebAssembly instructions (including SWC TypeScript stripping) and enforce `maxMemoryBytes` via Wasmtime's store limiter (plus `--memory-limit` on QuickJS-NG). Monty maps `maxFuel` proportionally to its per-feed compute time limit (`2,000,000,000` fuel = 250 ms, paused during host waits), enforces `maxMemoryBytes` directly, and terminates the worker subprocess immediately with `SIGKILL` on wall-clock timeout or `AbortSignal` cancellation.

## Layers

**WebAssembly.** TypeScript, JavaScript and CPython run in Wasmtime 52.0.1 from precompiled images at fixed paths. The worker contains no compiler and does not inherit the host environment. Only CPython sees a directory: its own standard library, read-only. Code in `engine/` admits requests and sets the configured budgets.

**Monty.** Python runs in a separate native process used once. It is not WebAssembly, so its isolation depends on Monty itself and on the launcher below. The package includes a fixed Monty executable, and `PATH` or `MONTY_BIN` cannot select another.

**The launcher.** `isolation/guard.c` starts every worker and the broker. It replaces the environment with a fixed one, disables core dumps, limits CPU time, file size and descriptors, and sets a kernel timer that works even if Node is stalled. It then applies the operating system's sandbox. If any step fails, nothing runs.

- **Linux** needs [Landlock](https://docs.kernel.org/userspace-api/landlock.html) ABI 3 (kernel 6.2) or newer. The process can open only its own binary and images, the loader, a few system libraries, `/dev/null` and, for CPython, the standard library. A [seccomp allowlist](https://docs.kernel.org/userspace-api/seccomp_filter.html) blocks sockets and new processes. Each worker has a 1 GiB address space limit.
- **macOS** uses the deprecated `sandbox_init` interface. It has no address space or total memory limit. Use it for development.

**The broker.** `broker/main.blood` holds a request's files, checks grants and counts calls. Its only capability is standard input and output. The SDK relays messages to it and also checks each one itself.

## What Husk trusts

The installed packages, the runtime images inside them, the native Monty binding, the build tools and your host functions. CPython comes from [cpython-wasi-build 3.15.3](https://github.com/brettcannon/cpython-wasi-build/releases/tag/v3.15.3). The build pins every download by checksum, which shows it is the same file and not that the file is safe.

[Pudding](https://github.com/bytewaveco/pudding) proves laws about the SDK's admission and state policies, and replays model histories against the SDK. The proofs cover those models only, not the launcher, the native adapter or the interpreters.

## What is left to you

- Authenticate callers and limit how much each one can run at once.
- Treat results as untrusted input.
- Bound total memory, for example with one [container per job](containers.md). The limits above apply to each process.
- Keep host functions narrow. Husk cannot interrupt synchronous code in your Node process.

## Moving from an earlier version

Python used to run on CPython. `python` is now Monty, which supports fewer modules and language features, and there is no automatic fallback: import `@bytewaveco/husk/cpython` for code that needs CPython. Monty's wrapper also indents each line of the function body, which can change multi-line string literals.

## Bundlers

Keep `@bytewaveco/husk` installed at runtime even when you bundle it, because the native workers are found through it. It must be the version you bundled: any other fails with `runtime`.

If you import `python` or the package root, mark `@pydantic/monty` external and add it to your own dependencies, at the version Husk uses. Package managers with strict layouts, such as pnpm, do not let your bundle see it otherwise.
