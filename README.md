# Husk

Husk runs one JavaScript, TypeScript or Python function body at a time per disposable worker. The caller supplies JSON and can grant access to text files and named host functions. The release candidate supports Apple Silicon development and a Linux arm64 container for isolated jobs. Complete an independent review before multi-tenant rollout.

## Run a Linux job

Build on a native Linux arm64 Docker daemon with Landlock (kernel 5.13+ / ABI 1 or newer). Docker Desktop on Apple Silicon works. The build compiles the TypeScript transform, runtime-only Wasmtime static library, Blood executables and launcher, then runs the SDK, proof and package checks. No host toolchain is required beyond Docker. Pass `--build-arg TARGET=javascript` (or `typescript`, `python`, `cpython`, default `all`) to build a single-language runtime image.

```sh
docker build -t husk:review .
printf '%s' '{"code":"return input.map((x: number) => x * x)","input":[2,3]}' | \
  docker run --rm -i --network=none --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --pids-limit=64 --cpus=1 \
    --memory=512m --memory-swap=512m husk:review typescript
node tools/test-container.mjs
```

Use one container per job. Choose `typescript`, `javascript`, `python` or `cpython` as the final argument. Send one JSON request on stdin and close it. The container returns one JSON result and exits with zero on success. Resource termination can end a job without a response. The interface accepts `code`, `input`, `timeoutMs`, `maxOutputBytes` and optional `filesystem` options. It rejects host functions. It has a 25 MiB input envelope and a separate 10-second process deadline.

Use the launch flags above every time. The operator supplies the cgroup limits, read-only root and network namespace. Keep the image immutable and free of secrets, host mounts and Docker sockets. BuildKit can export Linux npm archives with `docker build --target packages --output type=local,dest=dist/linux-arm64 .`. Use the native container filesystem for executables. A shared macOS bind mount failed Linux execution under Landlock during testing.

## Install the SDK

Install one private tarball. The combined build supports all four entry points.

```sh
npm install ./dist/husk-all.tgz
```

```ts
import { run } from "husk/typescript"

const result = await run({
  code: "return input.filter((n: number) => n > 5)",
  input: [1, 6, 7],
  timeoutMs: 1000,
  maxOutputBytes: 4096,
})
if (result.ok) console.log(result.value)
else console.error(result.error)
```

Use a function body with a return statement. The input defaults to null. Return a JSON value and avoid printing. Each language subpath exports `run` and its named runner. Each archive exports the included named runners from `husk`. Requests with a `language` field are rejected.

| Import | Root export | Single-language archive | Execution |
| --- | --- | --- | --- |
| husk/typescript | runTypeScript | husk-typescript.tgz | SWC strips erasable types, then QuickJS-NG runs JavaScript |
| husk/javascript | runJavaScript | husk-javascript.tgz | QuickJS-NG without a TypeScript pass |
| husk/python | runPython | husk-python.tgz | Monty Python subset |
| husk/cpython | runCPython | husk-cpython.tgz | CPython 3.15.3 WASI compatibility build |

**Migration**. Existing code that depends on the previous Python interpreter should switch to `husk/cpython`. Monty has limited modules and language features. Its function wrapper indents each line, which can affect multiline literals. There is no automatic fallback. TypeScript is stripped without type checking. Neither JS entry point provides Node modules or npm package loading.

Use a single-language archive to exclude the other engines from disk. ESM tree shaking removes unused SDK imports. Keep the installed package available at runtime for worker resolution through `import.meta.resolve`. The combined build shares the TypeScript worker with JavaScript and skips SWC for JavaScript requests. Only the Monty and combined builds require the runtime npm dependency `@pydantic/monty` 1.7.0. Their tarball sizes exclude that dependency and its native components. When bundling, mark Monty external.

## Files and host calls

Run `node example.ts` in a full build for a TypeScript to Python handoff. The SDK exposes request and result types plus the maximum limits through `husk/core`.

```ts
import { run } from "husk/typescript"
import { capability } from "husk/host"
import { filesystem } from "husk/vfs"

function text(v: unknown) {
  if (typeof v !== "string") throw new TypeError("Expected text")
  return v
}

const outputs = ["/output/report.txt"]
const result = await run({
  filesystem: filesystem({ files: { "/input/title.txt": "café" }, outputs }),
  host: {
    upper: capability({
      parse: text,
      run: async (value, signal) => {
        signal.throwIfAborted()
        return value.toUpperCase()
      },
      result: text,
    }),
  },
  maxHostCalls: 1,
  code: `const title: string = fs.readText("/input/title.txt")
         fs.writeText("/output/report.txt", await host("upper", title))
         return title.length`,
})
if (result.ok && result.files) {
  const next = filesystem({ snapshot: result.files, outputs })
  // Pass next as the filesystem of another run.
}
```

- `/input/` holds read-only UTF-8 text. `/tmp/` lasts for one request. Writes under `/output/` require an exact path in `outputs`. Use an empty output list for scratch work.
- The Blood broker treats paths as keys. No host mounts, symlinks, directory enumeration, binary files or module loading. It rejects dot segments, empty segments, backslashes, control characters and paths over 256 bytes.
- Success returns the approved files that exist, including unchanged snapshot entries. Failures discard files. Passing a snapshot to a later request requires granting each included output again. Reusing the original configuration starts from its original data.
- Python supports `read_text(path)`, `write_text(path, text)`, and the corresponding basic `pathlib.Path` text methods. JavaScript and TypeScript use `fs.readText` and `fs.writeText`. These APIs do not implement general POSIX I/O.
- All runtimes use `host(name, value)`. Calls are serial and wait for the application handler. Treat guest inputs as untrusted. Scope each handler to the caller and validate both directions. Handler exceptions and policy denials return a generic error. Use the provided signal for cancellation. A timeout cannot roll back external effects or stop application code that ignores the signal.
- Omit both `host` and `filesystem` to avoid starting the broker. Files are never implicitly persisted.

## Limits and isolation

| Resource | Default | Maximum |
| --- | ---: | ---: |
| Source and encoded JSON input, each | 64 KiB | 64 KiB |
| JSON value returned | 64 KiB | 256 KiB |
| Wall time | 2 seconds | 5 seconds |
| Host calls with grants | 16 | 64 |
| File contents combined | 4 MiB | 4 MiB |
| Files including input and scratch | 128 | 256 |
| File reads and writes combined | 256 | 1,024 |

Set `timeoutMs`, `maxOutputBytes`, `signal` and `maxHostCalls` on the request. Set `limits: { maxFiles, maxBytes, maxOperations }` inside `filesystem()`. Replacing a file charges its current size. File exports are separate from the JSON value limit. The storage quota does not guarantee that a transfer fits the guest heap, codec overhead, fuel or deadline. Host arguments and responses each use the 64 KiB JSON input limit. The SDK admits up to eight concurrent requests per loaded module and returns `busy` beyond that.

- `engine/main.blood` admits Wasm requests, prepares the program and sets execution limits. `engine/adapter.c` maps trusted precompiled Wasmtime 52.0.1 images from fixed installation paths via `wasmtime_module_deserialize_file` against a runtime-only `libwasmtime.a` (no JIT compilers or component runtime linked), reusing a single engine across TypeScript strip and execution without inheriting the host environment. Only CPython sees a preopened directory, its pruned and precompiled (`.pyc`) read-only standard library at `/lib`. The VFS stays separate. File and host requests use a private pipe. The SDK and broker validate requests independently of guest wrappers.
- QuickJS-NG 0.19.0 gets 16 MiB of linear memory and 100 million fuel. CPython gets 64 MiB and 4 billion fuel. Enabling files raises those budgets to 1 billion and 6 billion respectively to cover text codecs. The TypeScript transform in `strip/` runs in its own Wasm store with 32 MiB and 300 million fuel.
- `sdk/python.ts` uses a single-checkout native Monty process with a 16,000,000-byte interpreter budget and a 250 ms feed limit. Monty reports time exhaustion through the common `fuel` error. Cancellation is checked at suspension points. Its isolation model differs from Wasmtime.
- `broker/main.blood` has only the Stdio capability. It owns per-run files, checks grants and counts calls. The trusted application runs handlers in Node. Do not grant secrets, broad filesystem access or unrestricted network access through handlers.

- `isolation/guard.c` replaces the child environment, disables core dumps and applies CPU, file size and descriptor limits before execution. A kernel timer bounds each Wasm worker and broker independently of the Node event loop. Monty uses a 5.5-second launcher backstop alongside its shorter interpreter and SDK limits. Each Python archive includes a fixed Monty executable where applicable so runtime PATH or MONTY_BIN overrides cannot select another worker.
- Linux requires [Landlock](https://docs.kernel.org/userspace-api/landlock.html) (ABI 1+ / kernel 5.13+) and a [seccomp allowlist](https://docs.kernel.org/userspace-api/seccomp_filter.html). The launcher restricts file access to the shared worker binary, its exact `.cwasm` image(s), loader, selected system libraries (probing multiarch and `/lib64`/`/usr/lib` paths), `/dev/null` and optional Python library. Socket creation and separate child process creation are excluded. A 512 MiB address space ceiling applies per native worker. The [container memory limit](https://docs.docker.com/engine/containers/resource_constraints/) covers the job as a whole, including Node.
- macOS uses the deprecated sandbox_init interface and platform dyld rules for local development. It lacks the Linux address-space and aggregate memory limits. Initialization failures stop execution. The Linux x86-64 build path requires native verification before use.

Host callbacks run with application privileges. The SDK cannot preempt synchronous Node code. The calling service must authenticate requests, enforce per-tenant concurrency and validate outputs before using them. Runtime images, package contents, the native Monty binding and build tools remain trusted. The CPython build is pinned to [cpython-wasi-build 3.15.3](https://github.com/brettcannon/cpython-wasi-build/releases/tag/v3.15.3). Checksums establish file identity, with provenance review still required.

## Native build and verification

The Linux container build also works independently of these local tools. Native development was tested on Apple Silicon macOS with Node 24.22.1, Blood 0.0.26, Xcode command line tools, CMake and Rust 1.99.1. TypeScript needs the wasm32-wasip1 target. Use the configured npm registry for Pudding. Local builds also need curl, unzip and tar. The first build downloads pinned runtime artifacts and locked Rust dependencies. Full builds also emit a cross-platform JS wrapper (`dist/husk-sdk.tgz`) and platform native package (`dist/husk-<platform>-<arch>.tgz`) for `optionalDependencies` registry installs.

```sh
npm ci --ignore-scripts
mise x rust@1.99.1 -- rustup target add wasm32-wasip1
mise x rust@1.99.1 -- npm run build
npm run check
npm test
npm run laws -- --no-cache
(cd engine && blood check && blood test && blood lint --dead)
(cd broker && blood check && blood test && blood lint --dead)
ESBUILD_ROOT=~/Projects/bytewaveco/plane npm run test:packages
node example.ts
node bench/packaged.mjs
```

With Rust on PATH, use Cargo directly through `npm run build`. For a single target, pass its name to both the build and package checks, for example `npm run build -- python` and `npm run test:packages -- python`. Monty-only builds skip Rust and Wasmtime. Package checks write the private archives in `dist/`, install them offline from a populated npm cache and compile consumer declarations with tsrs. Set ESBUILD_ROOT to any project with esbuild installed to include bundle tests.

Pudding checks the admission and terminal-state policies and replays SDK and file snapshot histories. Those proofs cover the declared models only. The native adapter and interpreters remain unaudited.

## Comparison

Run `npm run bench` with an installed PlanE checkout at `$PLANE_ROOT` (defaults to `~/Projects/bytewaveco/plane`). Uses that checkout's esbuild and Agent OS 0.4.8. The harness only reads the checkout. It bundles the local MCP executor and calls it in process without the HTTP layer. Set ROUNDS to change the sample count.

Each script computes the sum of squares of integers 1 through 100 from JSON input. The harness checks every result against 338350. It rotates variant order, discards three warmups per variant, and records serial wall times through worker disposal. The pool case requests one idle PlanE handle before timing. In this Agent OS version creating a handle is lazy. It does not establish an already running interpreter. The fresh case skips that preparation. Every variant uses a new execution environment. The benchmark counts TypeScript stripping and child launch for Husk. It excludes pool setup and final pool shutdown, app network, host functions and module loading. The two executors provide different features and budgets.

`bench/results.json` contains raw milliseconds, including a separate measurement of PlanE pool release within total latency. `bench/comparison.html` shows nearest-rank median and p95. File sizes count the local native binaries and one launcher separately. They exclude libraries and npm dependencies. The recorded comparison overlapped a Docker build, so allow for host contention. This short workload emphasizes startup and teardown. It does not measure sustained computation, throughput under contention, peak RSS or relative security.

Run `node bench/packaged.mjs` after a full build for separate timings of all four single-language distributions in `bench/packaged-ms.json`.
