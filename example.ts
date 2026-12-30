import { run as runTypeScript } from "@bytewaveco/husk/typescript";
import { run as runPython } from "@bytewaveco/husk/python";
import { filesystem } from "@bytewaveco/husk/vfs";
import { capability } from "@bytewaveco/husk/host";

function text(value: unknown) {
  if (typeof value !== "string") throw new TypeError("Expected text");
  return value;
}

const upper = capability({
  parse: text,
  run: async (value, signal) => {
    signal.throwIfAborted();
    return value.toUpperCase();
  },
  result: text,
});
const outputs = ["/output/report.txt"];
const first = await runTypeScript({
  filesystem: filesystem({ files: { "/input/title.txt": "café" }, outputs }),
  host: { upper },
  limits: { maxHostCalls: 1 },
  code: `const title: string = fs.readText("/input/title.txt")
       fs.writeText("/output/report.txt", await host("upper", title))
       return title.length`,
});
if (!first.ok) throw new Error(`${first.error}: ${first.message}`);
if (!first.files) throw new Error("Missing output snapshot");
console.log(first);
const next = await runPython({
  filesystem: filesystem({ snapshot: first.files, outputs }),
  code: 'from pathlib import Path\nreturn Path("/output/report.txt").read_text()',
});
if (!next.ok) throw new Error(`${next.error}: ${next.message}`);
console.log(next);
