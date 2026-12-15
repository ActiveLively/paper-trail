// Measures how long each summary feature takes and how many Claude tokens it uses,
// then writes the results to usage.md.
//
//   npm run benchmark            three runs of everything
//   RUNS=5 npm run benchmark     more runs
//   GROUPS=local npm run benchmark   only some groups: claude, local, network
//   OUT=other.md npm run benchmark   write somewhere other than usage.md
//
// The Claude group makes real calls, so it uses tokens. Text for the tests comes
// from a paper fetched at run time ("Attention Is All You Need" on arXiv).

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { aiStatus, aiUsage, brief, definition, concept, topics, summarize } from "../lib/ai.js";
import { extractive, extractiveStatus } from "../lib/extractive.js";
import { defineTerm, lookupConcept } from "../lib/concept.js";
import { resolveReference } from "../lib/refs.js";
import { fetchPaper } from "../lib/papers.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PAPER = "1706.03762";
const PAPER_TITLE = "Attention Is All You Need";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;

/** The paper's paragraphs as plain text (math as TeX). */
async function loadParagraphs() {
  const paper = await fetchPaper(PAPER);
  if (paper.kind !== "html") throw new Error("Expected the benchmark paper to open as HTML.");
  const article = paper.html.slice(paper.html.indexOf("<article"), paper.html.indexOf("</article>"));
  const body = article.slice(0, article.search(/<section[^>]+ltx_bibliography/) > 0 ? article.search(/<section[^>]+ltx_bibliography/) : undefined);
  return [...body.matchAll(/<p[\s>][\s\S]*?<\/p>/g)]
    .map(([p]) => p
      .replace(/<math[^>]*alttext="([^"]*)"[^>]*>[\s\S]*?<\/math>/g, " $$$1$$ ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#\d+;/g, " ")
      .replace(/\s+/g, " ").trim())
    .filter((p) => wordCount(p) >= 40);
}

function takeWords(paragraphs, target) {
  const out = [];
  let words = 0;
  for (const p of paragraphs) {
    if (words >= target) break;
    out.push(p);
    words += wordCount(p);
  }
  return out.join("\n");
}

const TERMS = ["autoregressive", "perplexity", "dropout", "beam search", "byte pair encoding", "label smoothing"];
const CITATIONS = [
  { citation: "Kaiming He, Xiangyu Zhang, Shaoqing Ren, and Jian Sun. Deep residual learning for image recognition. In CVPR, 2016.", titleGuess: "Deep residual learning for image recognition" },
  { citation: "Diederik Kingma and Jimmy Ba. Adam: A method for stochastic optimization. In ICLR, 2015.", titleGuess: "Adam: A method for stochastic optimization" },
  { citation: "Nitish Srivastava, Geoffrey Hinton, Alex Krizhevsky, Ilya Sutskever, and Ruslan Salakhutdinov. Dropout: a simple way to prevent neural networks from overfitting. JMLR, 2014.", titleGuess: "Dropout: a simple way to prevent neural networks from overfitting" },
  { citation: "Jimmy Lei Ba, Jamie Ryan Kiros, and Geoffrey E Hinton. Layer normalization. arXiv preprint arXiv:1607.06450, 2016.", titleGuess: "Layer normalization" },
];

/** @returns the list of benchmarks; each `run(i)` performs the feature once. */
function buildBenchmarks(paragraphs) {
  const short = takeWords(paragraphs.slice(4), 150);
  const long = takeWords(paragraphs.slice(4), 900);
  const whole = paragraphs.join("\n");
  const context = paragraphs.find((p) => /auto-regressive/.test(p)) || paragraphs[5];
  const about = paragraphs[0];
  const term = (i) => ({ concept: TERMS[i % TERMS.length], context, paperTitle: PAPER_TITLE, about });

  return [
    // ---- Claude
    { group: "claude", name: "Reference card: nickname + summary", run: async (i) => {
      const ref = await resolveReference(CITATIONS[i % CITATIONS.length]);
      const started = Date.now();
      await brief(ref);
      return { ms: Date.now() - started };
    } },
    { group: "claude", name: "Define a highlighted term", run: (i) => definition(term(i)) },
    { group: "claude", name: "Explain a concept + suggest papers", run: (i) => concept(term(i)) },
    { group: "claude", name: "Citation map: topics for one section (4 paragraphs)", run: () => topics({ paperTitle: PAPER_TITLE, section: "1 Introduction", paragraphs: paragraphs.slice(1, 5) }) },
    { group: "claude", name: `Summarize a highlight (${wordCount(short)} words)`, run: () => summarize({ text: short, paperTitle: PAPER_TITLE }, () => {}) },
    { group: "claude", name: `Summarize a highlight (${wordCount(long)} words)`, run: () => summarize({ text: long, paperTitle: PAPER_TITLE }, () => {}) },

    // ---- no AI, on this machine
    { group: "local", name: `Key sentences, LexRank (${wordCount(long)} words)`, run: () => extractive(long) },
    { group: "local", name: `Key sentences, LexRank (whole paper, ${wordCount(whole).toLocaleString("en-US")} words)`, run: () => extractive(whole) },

    // ---- no AI, public web services
    { group: "network", name: "Reference lookup (arXiv, Crossref, Semantic Scholar)", run: (i) => resolveReference(CITATIONS[i % CITATIONS.length]) },
    // A lookup that comes back empty (for example when Wikipedia is rate-limiting) is a failure, not a fast success.
    { group: "network", name: "Define a term (Wiktionary / Wikipedia)", pause: 2500, run: async (i) => {
      const found = await defineTerm({ ...term(i), useClaude: false });
      if (!found.text) throw new Error(found.error || `no entry found for "${term(i).concept}"`);
    } },
    { group: "network", name: "Explain a concept + related papers (Wikipedia + literature search)", pause: 2500, run: async (i) => {
      const events = [];
      await lookupConcept({ ...term(i + 3), useClaude: false }, (e) => events.push(e), { resolve: resolveReference });
      const limited = events.find((e) => e.limited);
      if (limited) throw new Error(limited.error);
      if (!events.find((e) => e.type === "papers")?.papers.length) throw new Error(`no related papers found for "${term(i + 3).concept}"`);
    } },
  ];
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Run the benchmarks.
 * @param {{runs?: number, groups?: string[], log?: (line: string) => void}} [options]
 * @returns {Promise<{results: object[], backend: object, runs: number}>}
 */
export async function runBenchmarks({ runs = 3, groups = ["claude", "local", "network"], log = () => {} } = {}) {
  const backend = aiStatus();
  const hasExtractive = (await extractiveStatus()).available;
  const benchmarks = buildBenchmarks(await loadParagraphs()).filter((b) => groups.includes(b.group));
  const results = [];

  for (const bench of benchmarks) {
    if (bench.group === "claude" && !backend.backend) {
      results.push({ ...bench, skipped: "Claude is not available" });
      continue;
    }
    if (bench.group === "local" && !hasExtractive) {
      results.push({ ...bench, skipped: "run `npm run setup:extractive` first" });
      continue;
    }
    const times = [];
    const calls = [];
    let error = null;
    for (let i = 0; i < runs; i++) {
      const started = Date.now();
      try {
        const outcome = await bench.run(i);
        times.push(outcome?.ms ?? Date.now() - started);
        if (bench.group === "claude") calls.push(aiUsage().last);
      } catch (err) {
        error = err.message;
        break;
      }
      if (bench.pause) await sleep(bench.pause);
    }
    const result = { group: bench.group, name: bench.name, runs: times.length, error };
    if (times.length) Object.assign(result, { avgMs: mean(times), minMs: Math.min(...times), maxMs: Math.max(...times) });
    if (calls.length) {
      Object.assign(result, {
        model: calls[0].model,
        inputTokens: Math.round(mean(calls.map((c) => c.inputTokens))),
        outputTokens: Math.round(mean(calls.map((c) => c.outputTokens))),
        costUsd: calls.every((c) => c.costUsd != null) ? mean(calls.map((c) => c.costUsd)) : null,
      });
    }
    results.push(result);
    log(`${bench.name}: ${times.length ? `${(result.avgMs / 1000).toFixed(2)} s avg` : `failed (${error})`}`);
  }
  return { results, backend, runs };
}

// ---------------------------------------------------------------- report

const seconds = (ms) => (ms < 1000 ? `${(ms / 1000).toFixed(2)} s` : `${(ms / 1000).toFixed(1)} s`);
const dollars = (usd) => (usd == null ? "n/a" : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`);
const short = (name) => name.replace(/\s*\(.*$/, "").replace(/:.*$/, "").replace(/"/g, "'");

function chart(title, unit, rows, value) {
  const max = Math.max(...rows.map(value));
  return [
    "```mermaid",
    "xychart-beta horizontal",
    `    title "${title}"`,
    `    x-axis [${rows.map((r, i) => `"${i + 1}. ${short(r.name)}"`).join(", ")}]`,
    `    y-axis "${unit}" 0 --> ${Math.ceil(max * 1.1 * 10) / 10}`,
    `    bar [${rows.map((r) => Number(value(r).toFixed(2))).join(", ")}]`,
    "```",
  ].join("\n");
}

export function renderReport({ results, backend, runs }) {
  const ok = results.filter((r) => r.runs);
  const claude = ok.filter((r) => r.group === "claude");
  const free = ok.filter((r) => r.group !== "claude");
  const failed = results.filter((r) => !r.runs);
  const lines = [];

  lines.push("# Usage and speed of the summary features", "");
  lines.push(`Measured on ${new Date().toISOString().slice(0, 10)} with \`npm run benchmark\`: ${runs} runs of each feature, on text from *${PAPER_TITLE}*.`);
  lines.push(`Claude backend during the run: ${backend.backend ? backend.label : "none"}.`, "");
  lines.push("Re-run the command to refresh this file; times vary with the network and with load on Claude.", "");

  if (claude.length) {
    lines.push("## Features that use Claude", "");
    lines.push("| # | Feature | Model | Avg time | Fastest – slowest | Tokens in | Tokens out | List-price cost per call |");
    lines.push("|---|---|---|---|---|---|---|---|");
    claude.forEach((r, i) => lines.push(`| ${i + 1} | ${r.name} | ${r.model || "n/a"} | ${seconds(r.avgMs)} | ${seconds(r.minMs)} – ${seconds(r.maxMs)} | ${r.inputTokens.toLocaleString("en-US")} | ${r.outputTokens.toLocaleString("en-US")} | ${dollars(r.costUsd)} |`));
    lines.push("");
    lines.push("- **Tokens in** counts everything Claude read for the call: the instructions, the text you selected, and (through Claude Code) about 600 tokens of fixed overhead.");
    lines.push("- **List-price cost** is what the call would cost at Claude API prices, as reported by Claude. Through a Claude subscription nothing is billed per call; the tokens count against your plan's usage limits instead.");
    lines.push("- Reference cards and definitions are saved after the first time, so hovering the same citation again uses no tokens. Highlight summaries are not saved.", "");
    lines.push(chart("Claude tokens per call (input + output)", "tokens", claude, (r) => r.inputTokens + r.outputTokens), "");
  }

  if (free.length) {
    lines.push("## Features that use no AI", "");
    lines.push("| # | Feature | Runs on | Avg time | Fastest – slowest | Claude tokens |");
    lines.push("|---|---|---|---|---|---|");
    free.forEach((r, i) => lines.push(`| ${claude.length + i + 1} | ${r.name} | ${r.group === "local" ? "this computer (Python)" : "public web services"} | ${seconds(r.avgMs)} | ${seconds(r.minMs)} – ${seconds(r.maxMs)} | 0 |`));
    lines.push("");
  }

  if (ok.length) lines.push("## Time per call, all features", "", chart("Average time per call (seconds)", "seconds", ok, (r) => r.avgMs / 1000), "");

  if (failed.length) {
    lines.push("## Not measured", "");
    for (const r of failed) lines.push(`- ${r.name}: ${r.skipped || r.error}`);
    lines.push("");
  }
  return lines.join("\n");
}

// Run from the command line: measure everything and write usage.md.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runs = Number(process.env.RUNS) || 3;
  const groups = process.env.GROUPS ? process.env.GROUPS.split(",").map((g) => g.trim()) : undefined;
  console.log(`Running each feature ${runs} times. The Claude group uses tokens.`);
  const report = await runBenchmarks({ runs, groups, log: (line) => console.log(`  ${line}`) });
  const file = process.env.OUT ? path.resolve(process.env.OUT) : path.join(root, "usage.md");
  await fs.writeFile(file, renderReport(report));
  console.log(`Wrote ${path.relative(process.cwd(), file)}`);
}
