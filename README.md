<div align="center">

<img src="assets/header.svg" alt="Husk" width="360">

**Run untrusted TypeScript, JavaScript and Python from Node, in a sandboxed process that lasts for one request.**

[Get started](#get-started) · [Languages](#languages) · [Files and host functions](docs/files-and-host-functions.md) · [Isolation](docs/isolation.md) · [Containers](docs/containers.md)

</div>

<br>

> [!NOTE]
> **Release candidate.** Husk has not had an independent security audit. Get one before you run code from several tenants, and read [what is and is not isolated](docs/isolation.md). macOS is supported for development only.

Give Husk a function body and a JSON input. It returns a JSON value or a structured failure with an actionable message. The code gets no network, environment, host files or npm packages. It can reach only the text files and functions you grant for that request.

## Get started

Use Node 24.12 or newer on Linux (arm64 or x64, glibc) or Apple Silicon macOS.

```sh
npm install @bytewaveco/husk@rc
```

```ts
import { run, createRuntime } from "@bytewaveco/husk/typescript";

const result = await run({
  code: "return input.filter((n: number) => n > 5)",
  input: [1, 6, 7],
  limits: { timeoutMs: 1_000, maxResultBytes: 4_096 },
});

if (result.ok) console.log(result.value); // [6, 7]
else console.error(result.error, result.message);

// Or configure a runtime with custom default limits:
const runtime = createRuntime({
  limits: {
    timeoutMs: 10_000,
    maxFuel: 10_000_000_000,
    maxMemoryBytes: 128 * 1024 * 1024,
    maxHostConcurrency: 8,
  },
});
```

Code that never finishes is stopped, and your process carries on.

```ts
await run({ code: "while (true) {}" });
// { ok: false, error: "fuel", message: "Execution exceeded instruction fuel budget (2000000000)..." }
```

## Languages

| Import | Runs on | Median |
| --- | --- | ---: |
| `@bytewaveco/husk/typescript` | QuickJS-NG, after SWC strips the types | 14.6 ms |
| `@bytewaveco/husk/javascript` | QuickJS-NG | 13.3 ms |
| `@bytewaveco/husk/python` | [Monty](https://github.com/pydantic/monty), a subset of Python | 12.3 ms |
| `@bytewaveco/husk/cpython` | CPython 3.15 with most of its standard library | 52.3 ms |

Each time is a whole `run` call that sums 100 squares, including starting and discarding the process. It is the median of 30 runs on an Apple M6 with Node 24.22 ([samples](bench/packaged-ms.json)).

Every language import exports the exact same interface (`run`, `createRuntime`, its named runner/factory, `defaultLimits`, `minLimits`, `maxLimits`, and `limits`) with identical safe defaults. The package root exports all four as `runTypeScript`, `runJavaScript`, `runPython`, `runCPython` and `createTypeScriptRuntime`, `createJavaScriptRuntime`, `createPythonRuntime`, `createCPythonRuntime`. TypeScript is stripped, not type-checked.

## Files and host functions

Grant a request the files it can read, the paths it can write and the functions it can call — sequentially or in parallel.

```ts
import { run } from "@bytewaveco/husk/python";
import { capability } from "@bytewaveco/husk/host";
import { filesystem } from "@bytewaveco/husk/vfs";

const prices: Record<string, number> = { tea: 3, cake: 5 };

const result = await run({
  code: `items = read_text("/input/order.txt").split()
total = sum(host_all([("price", item) for item in items]))
write_text("/output/receipt.txt", f"Total: {total}")
return total`,
  filesystem: filesystem({
    files: { "/input/order.txt": "tea cake tea" },
    outputs: ["/output/receipt.txt"],
  }),
  host: {
    price: capability({
      parse: (value) => String(value),
      run: (item) => prices[item] ?? 0,
      result: (value) => Number(value),
    }),
  },
});
// { ok: true, value: 11, files: { "/output/receipt.txt": "Total: 11" } }
```

[Files and host functions guide](docs/files-and-host-functions.md) · [A TypeScript to Python handoff](example.ts)

## How it works

<p align="center">
  <img src="assets/how-it-works.svg" alt="How Husk runs one request" width="820">
</p>

## What you get

- **[Two layers of isolation](docs/isolation.md).** TypeScript, JavaScript and CPython run in WebAssembly with configurable memory and instruction budgets. On Linux, every native process also runs under Landlock and a seccomp allowlist. If the sandbox cannot be set up, nothing runs.
- **[Consistent limits on everything](docs/isolation.md#limits).** Timeout, fuel, memory, source/input/result sizes, parallel host calls, JSON depth, runtime concurrency, and file quotas all share the exact same safe defaults across every runtime and can be overridden per runtime or per request.
- **Actionable errors you can switch on.** Every failed request returns `{ ok: false, error, message }` with one of eleven failure codes (`busy`, `invalid`, `cancelled`, `timeout`, `overflow`, `fuel`, `memory`, `syntax`, `guest`, `denied`, `runtime`) and a clear diagnostic message. Failed requests never return files.
- **[A container for single jobs](docs/containers.md).** Send a JSON request to stdin and read the result from stdout.

## Built on

Husk includes [QuickJS-NG](https://github.com/quickjs-ng/quickjs), [Monty](https://github.com/pydantic/monty), [CPython](https://github.com/python/cpython), [SWC](https://github.com/swc-project/swc), [Wasmtime](https://github.com/bytecodealliance/wasmtime) and [Blood](https://github.com/anomalyco/blood). Their licenses, and those of the Rust crates they bring in, are in [notices/](notices/README.md) and in every package.

---

[Contributing](CONTRIBUTING.md) · [Review guide](REVIEW.md) · [Third-party licenses](notices/README.md) · [MIT](LICENSE) © 2026 Bytewave
