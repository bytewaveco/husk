# Isolation

Husk has not had an independent security audit. This page says what it enforces, what it trusts and what is left to you. [REVIEW.md](../REVIEW.md) is a guide for reviewing the code.

## Limits

| Resource | Default | Maximum |
| --- | ---: | ---: |
| Source and encoded JSON input, each | 64 KiB | 64 KiB |
| JSON value returned | 64 KiB | 256 KiB |
| Wall time | 2 seconds | 5 seconds |
| Host calls | 16 | 64 |
| File contents combined | 4 MiB | 4 MiB |
| Files, including input and scratch | 128 | 256 |
| File reads and writes combined | 256 | 1,024 |

Set `timeoutMs`, `maxOutputBytes`, `maxHostCalls` and `signal` on the request, and the file limits [on the filesystem](files-and-host-functions.md#file-limits). `@bytewaveco/husk/core` exports the maximums as `limits`.

Each loaded copy of the SDK runs up to eight requests at once and returns `busy` beyond that.

| Runtime | Memory | Budget | With files granted |
| --- | ---: | ---: | ---: |
| QuickJS-NG (TypeScript, JavaScript) | 16 MiB | 100 million fuel | 1 billion fuel |
| SWC type stripping | 32 MiB | 300 million fuel | 300 million fuel |
| CPython | 64 MiB | 4 billion fuel | 6 billion fuel |
| Monty (Python) | 16 MB | 250 ms of running | 250 ms of running |

Monty has a time limit instead of fuel: 250 ms of running Python across the whole request, not counting time spent waiting for host functions. Running out of it is reported as `fuel`, like the others. A cancelled request ends when the code next makes a call, finishes or uses up that time.

## Layers

**WebAssembly.** TypeScript, JavaScript and CPython run in Wasmtime 52.0.1 from precompiled images at fixed paths. The worker contains no compiler and does not inherit the host environment. Only CPython sees a directory: its own standard library, read-only. Code in `engine/` admits requests and sets the budgets.

**Monty.** Python runs in a separate native process used once. It is not WebAssembly, so its isolation depends on Monty itself and on the launcher below. The package includes a fixed Monty executable, and `PATH` or `MONTY_BIN` cannot select another.

**The launcher.** `isolation/guard.c` starts every worker and the broker. It replaces the environment with a fixed one, disables core dumps, limits CPU time, file size and descriptors, and sets a kernel timer that works even if Node is stalled. The timer is the time the request has left, or 5.5 seconds for Monty. It then applies the operating system's sandbox. If any step fails, nothing runs.

- **Linux** needs [Landlock](https://docs.kernel.org/userspace-api/landlock.html) ABI 3 (kernel 6.2) or newer. The process can open only its own binary and images, the loader, a few system libraries, `/dev/null` and, for CPython, the standard library. A [seccomp allowlist](https://docs.kernel.org/userspace-api/seccomp_filter.html) blocks sockets and new processes. Each worker has a 512 MiB address space limit.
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
