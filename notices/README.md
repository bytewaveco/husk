# Third-party licenses

Husk is released under the [MIT License](../LICENSE). Its packages also contain the software below, under its own terms. Every published package includes this directory.

| Software | Used for | License |
| --- | --- | --- |
| [Blood 0.0.26](https://github.com/anomalyco/blood) | Runtime and standard library in the worker and broker | [MIT](Blood-LICENSE), with [its own third-party notices](THIRD-PARTY-NOTICES.md) and [Unicode data](UNICODE-LICENSE.txt) |
| [Wasmtime 52.0.1](https://github.com/bytecodealliance/wasmtime) | Running WebAssembly | [Apache-2.0 WITH LLVM-exception](Wasmtime-LICENSE) |
| [SWC](https://github.com/swc-project/swc) (`swc_fast_ts_strip` 23.0.2) | Stripping TypeScript types | [Apache-2.0](RUST-CRATES.md) |
| [Rust crates](RUST-CRATES.md) | Dependencies of SWC and Wasmtime | Listed one by one, with their texts |
| [Rust standard library](https://github.com/rust-lang/rust) | The TypeScript stripper and Wasmtime | [MIT](Rust-LICENSE) |
| [QuickJS-NG 0.19.0](https://github.com/quickjs-ng/quickjs) | JavaScript and TypeScript | [MIT](QuickJS-LICENSE) |
| [CPython 3.15.3](https://github.com/python/cpython), from [cpython-wasi-build](https://github.com/brettcannon/cpython-wasi-build) | `cpython` | PSF-2.0, in `bin/cpython-LICENSE`. Python lists [the software it incorporates](https://docs.python.org/3/license.html) |
| [Monty 1.7.0](https://github.com/pydantic/monty) | `python` | MIT, with parts of the Python standard library under PSF-2.0 and typeshed under Apache-2.0, in `bin/monty-LICENSE` |
| [wasi-libc](https://github.com/WebAssembly/wasi-libc) | C library in the WebAssembly builds of QuickJS-NG, CPython and SWC | [MIT, and the licenses of musl, cloudlibc and others](wasi-libc-LICENSE) |

Changes from upstream: Husk removes CPython standard library modules that do not work or are not useful in the sandbox, and ships the rest as compiled `.pyc` files. It compiles the WebAssembly builds to native code. It does not modify the source of any of these projects.

The files named under `bin/` are in the native packages. Monty is redistributed as Pydantic publishes it to npm, with the license file from that package.

`RUST-CRATES.md` is generated. After changing a `Cargo.lock`, run `node tools/notices.mjs`.
