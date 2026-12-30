import { strict as assert } from "node:assert";
import { runJavaScript, runTypeScript, runPython, runCPython } from "@bytewaveco/husk";
import { filesystem } from "@bytewaveco/husk/vfs";
import { capability } from "@bytewaveco/husk/host";
const runs = [runJavaScript, runTypeScript, runPython, runCPython];
const text = (v) => {
  assert.equal(typeof v, "string");
  return v;
};
for (let i = 0; i < 25; i++) {
  await Promise.all(
    Array.from({ length: 8 }, async (_, j) => {
      const id = i + "/" + j;
      const code =
        j % 4 > 1
          ? 'write_text("/output/x",host("id",input))\nreturn read_text("/output/x")'
          : 'fs.writeText("/output/x",await host("id",input));return fs.readText("/output/x")';
      const r = await runs[j % 4]({
        input: id,
        code,
        host: { id: capability({ parse: text, run: async (s) => s, result: text }) },
        filesystem: filesystem({ outputs: ["/output/x"] }),
      });
      assert.deepEqual(r, { ok: true, value: id, files: { "/output/x": id } });
    }),
  );
}
console.log("200 verified runs across all four engines in batches of 8");
