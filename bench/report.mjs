import { readFileSync, writeFileSync } from "node:fs";
const { metadata: m, raw } = JSON.parse(readFileSync("bench/results.json", "utf8"));
const languages = { typescript: "TypeScript", python: "Python (Monty)", javascript: "JavaScript" };
const options = { husk: "Husk", warm: "PlanE pool", fresh: "PlanE fresh" };
const colors = ["--chart-2", "--chart-1", "--chart-4"];
function panel(q) {
  return Object.entries(languages)
    .map(([k, name]) => {
      const values = Object.keys(options).map(
        (key) => raw[k][key].toSorted((a, b) => a - b)[Math.ceil(q * m.count) - 1],
      );
      const max = Math.max(...values);
      return `<section><header><strong>${name}</strong><span>${(values[1] / values[0]).toFixed(1)}× as fast as pool</span></header>
    ${Object.values(options)
      .map(
        (label, i) =>
          `<div class="row"><span>${label}</span><div class="track"><div style="width:${(100 * values[i]) / max}%;background:var(${colors[i]},${["#17997f", "#547cd0", "#988BBC"][i]})"></div></div><b>${values[i].toFixed(1)} ms</b></div>`,
      )
      .join("")}</section>`;
    })
    .join("");
}
writeFileSync(
  "bench/comparison.html",
  `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Husk and PlanE Agent OS execution times</title>
<style>
body{margin:0 auto;max-width:800px;font:14px/1.45 var(--font-sans,system-ui);color:var(--foreground,inherit);font-variant-numeric:tabular-nums}
header,.heading{display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap}
strong{font-size:15px}section{padding:13px 0;border-bottom:1px solid var(--border,#8884)}
header{margin-bottom:8px}header span,p{font-size:12px;color:var(--muted-foreground,#777)}
.row{display:grid;grid-template-columns:80px 1fr 80px;align-items:center;min-height:24px;gap:8px;font-size:13px}
.track{background:var(--secondary,#8882);border-radius:3px;overflow:hidden}
.track div{height:10px;border-radius:3px}b{text-align:right;font-weight:500}
button{font:inherit;font-size:12px;border:1px solid var(--border,#8885);color:inherit;background:transparent;padding:4px 10px;border-radius:6px;cursor:pointer}
button[aria-pressed=true]{background:var(--foreground,#333);color:var(--background,#fff)}
</style>
<div class="heading"><strong>Time to return a result</strong><div><button aria-pressed="true">Median</button> <button aria-pressed="false">P95</button></div></div>
<main>${panel(0.5)}</main><main hidden>${panel(0.95)}</main>
<p>${m.cpu} · Node ${m.node} · ${m.count} runs per row · lower is better. Each language uses its own scale. PlanE runs Agent OS ${m.agentos} with either a pooled handle or a fresh one. Each run sums 100 squares in a fresh environment without files or host calls. Monty supports a subset of Python. These timings emphasize startup and teardown.</p>
<script>
const buttons=document.querySelectorAll('button')
buttons.forEach((b,i)=>b.onclick=()=>{buttons.forEach((other,j)=>other.setAttribute('aria-pressed',i===j));document.querySelectorAll('main').forEach((p,j)=>p.hidden=i!==j)})
</script></html>`,
);
