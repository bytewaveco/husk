# Contributing

[README.md](README.md) describes Husk from the outside. This file covers building, testing, benchmarking and releasing it.

## Developing

You need Node 24, [Blood 0.0.30](https://github.com/anomalyco/blood/releases/tag/v0.0.30), Rust 1.99.1 with the `wasm32-wasip1` target, CMake, Clang, curl, unzip and tar. Use Apple Clang 17+ on Apple Silicon, Clang 18+ on Linux arm64 and Clang 16+ on Linux x64. To build for Linux without any of these, [use the Dockerfile](docs/containers.md).

```sh
npm ci --ignore-scripts
rustup target add wasm32-wasip1
npm run build
```

The first build downloads pinned runtimes and compiles Wasmtime, which takes a few minutes. To build one language, name it: `npm run build -- python`. Python alone needs neither Rust nor Wasmtime.

```sh
npm run check                 # types
npm test
npm run laws -- --no-cache    # proofs, with Pudding
(cd engine && blood check && blood test && blood lint --dead)
(cd broker && blood check && blood test && blood lint --dead)
npm run test:packages         # installs the built packages in clean directories
node example.ts
```

`test:packages` installs offline, so `@pydantic/monty` must be in the npm cache. Set `ESBUILD_ROOT` to a project that has esbuild installed to check bundling as well. After a full build, `node bench/soak.mjs` checks 200 results with eight running at once.

CI (`.github/workflows/ci.yml`) runs all of this on Apple Silicon macOS and, through the Dockerfile, on Linux arm64 and x64.

## Where things are

- [sdk/](sdk): the TypeScript SDK. `core.ts` runs a request, `broker.ts` relays files and host calls.
- [engine/](engine): the Blood worker that runs WebAssembly, its C adapter and the runtime-only Wasmtime build.
- [broker/](broker): the Blood process that holds files and checks grants.
- [isolation/](isolation): the launcher and the operating system sandboxes.
- [strip/](strip): the SWC type stripper, compiled to WebAssembly.
- [tools/](tools): building, packaging, checking and publishing.
- [test/](test): tests, and the laws in `policy.law.ts`.
- [notices/](notices): licenses shipped in every package. After changing a `Cargo.lock`, run `node tools/notices.mjs`. CI checks that it is up to date.

## Packages

`npm run build` writes two kinds of package to `dist/`.

- **Published.** `@bytewaveco/husk` is the SDK, about 50 kB. It lists `@bytewaveco/husk-darwin-arm64`, `-linux-arm64` and `-linux-x64` as optional dependencies, about 32 MB each, and npm installs the one that matches. The SDK refuses native workers of any other version.
- **Private archives.** `husk-<language>.tgz` and `husk-all.tgz` hold the SDK and the workers together for one platform. The container image uses these, and one language takes less disk space. To export the Linux packages, run `docker build --target packages --output type=local,dest=dist/linux .`

## Benchmarks

`node bench/packaged.mjs` times each language after a full build and writes `bench/packaged-ms.json`, which the README quotes.

`npm run bench` compares Husk with PlanE's Agent OS executor. It needs a PlanE checkout with its dependencies installed, at `$PLANE_ROOT` or `~/Projects/bytewaveco/plane`, and only reads it. The results go to `bench/results.json` and `bench/comparison.html`. Both sum 100 squares in a new environment for every run, so the numbers mostly show startup and teardown. They say nothing about sustained work, throughput, memory or relative security. The recorded comparison ran alongside a Docker build.

## Releasing

`release.yml` in `.github/workflows` is started by hand. It runs CI, then publishes the packages CI built, so nothing is uploaded unless every platform passes.

1. Set the version, as `1.2.3` or `1.2.3-rc.4`, with `npm version <version> --no-git-tag-version`, commit and merge.
2. Run Release with `dry-run` ticked to go through everything except the upload.
3. Run Release.

The packages are published under the dist-tag in `publishConfig`, which is `rc` for now. `latest` is moved to them as well while every release is a candidate. The tag must match the version: `rc` for `1.2.3-rc.4`, and no `tag` for `1.2.3`.

If a run fails partway through uploading, choose **Re-run failed jobs** on it. That uses the same build, skips what is already up and repairs the tags. A new run builds again, so it refuses to finish a release that another build started. Use a new version instead.

It needs an `NPM_TOKEN` secret that may publish to the `@bytewaveco` scope. Packages get npm provenance only when this repository is public, because npm rejects it from private ones.
