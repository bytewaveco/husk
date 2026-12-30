# Files and host functions

A request can reach nothing outside itself unless you grant it. This page covers the two things you can grant. [example.ts](../example.ts) uses both, and hands a file from TypeScript to Python.

If you grant neither `filesystem` nor `host`, Husk does not start the broker process at all.

## Files

Files are UTF-8 text held in memory for one request. A path is only a key: there are no host mounts, symlinks, directory listings or binary files, and code cannot import modules from them.

```ts
import { run } from "@bytewaveco/husk/typescript";
import { filesystem } from "@bytewaveco/husk/vfs";

const outputs = ["/output/report.txt"];
const result = await run({
  code: 'fs.writeText("/output/report.txt", fs.readText("/input/title.txt").toUpperCase())\nreturn null',
  filesystem: filesystem({ files: { "/input/title.txt": "café" }, outputs }),
});
```

| Path | Access |
| --- | --- |
| `/input/` | Read-only. You supply these in `files`. |
| `/tmp/` | Read and write. Discarded after the request. |
| `/output/` | Read and write, but only for the exact paths listed in `outputs`. Pass `[]` to allow none. |

Paths are at most 256 bytes. Dot segments, empty segments, backslashes and control characters are rejected.

| Language | Read | Write |
| --- | --- | --- |
| TypeScript, JavaScript | `fs.readText(path)` | `fs.writeText(path, text)` |
| Python, CPython | `read_text(path)` or `Path(path).read_text()` | `write_text(path, text)` or `Path(path).write_text(text)` |

These are the only file operations. They do not implement general POSIX I/O.

### Passing files to another request

A successful result has the output files that exist in `result.files`. A failed one has none. Nothing is kept between requests unless you pass it on.

```ts
if (result.ok && result.files) {
  const next = filesystem({ snapshot: result.files, outputs });
  // Use next as the filesystem of another request.
}
```

Each path in the snapshot must be listed in `outputs` again. Reusing the first `filesystem()` value starts from its original files.

### File limits

Set lower or higher limits with `filesystem({ limits: { maxFiles, maxBytes, maxOperations } })`. The [defaults and maximums](isolation.md#limits) are listed with the others. Files do not count towards `maxOutputBytes`, which limits only the JSON value. Replacing a file is charged for its current size. The byte limit does not promise that a file that large fits in the interpreter's memory, instruction budget or deadline.

## Host functions

A host function runs in your application, with your application's privileges. Code calls it by name with one JSON value: `await host(name, value)` in TypeScript and JavaScript, `host(name, value)` in Python.

```ts
import { capability } from "@bytewaveco/husk/host";

const upper = capability({
  parse: (value) => {
    if (typeof value !== "string") throw new TypeError("Expected text");
    return value;
  },
  run: async (text, signal) => {
    signal.throwIfAborted();
    return text.toUpperCase();
  },
  result: (value) => String(value),
});

await run({ code: 'return await host("upper", "hi")', host: { upper }, maxHostCalls: 1 });
```

- `parse` receives whatever the untrusted code sent. Check it as you would a request from the internet.
- `result` checks what goes back.
- Scope each function to the caller. Do not grant secrets, broad file access or unrestricted network access through one.
- Calls run one at a time. Arguments and results are each limited to 64 KiB of JSON.
- If a function throws, or the code calls one you did not grant, the request fails with `denied`. The code does not see your error. If the request has no grants at all, `host` does not exist, and calling it fails with `guest`.
- Use `signal` to stop work when the request is cancelled or times out. A timeout cannot undo effects that already happened, or stop a function that ignores the signal.
