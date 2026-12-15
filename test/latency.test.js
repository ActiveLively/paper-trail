// Speed checks for the summary features: each one, averaged over a few runs,
// must come in under a generous budget.
//
//   npm test                         only the no-AI summarizer on this computer
//   RUN_NETWORK_TESTS=1 npm test     also the lookups that call public web services
//   RUN_CLAUDE_TESTS=1 npm test      also the Claude features (uses tokens)

import test from "node:test";
import assert from "node:assert/strict";

import { runBenchmarks } from "../scripts/benchmark.js";

// Average seconds allowed per call.
const BUDGET = { local: 5, network: 20, claude: 45 };

const groups = ["local"];
if (process.env.RUN_NETWORK_TESTS) groups.push("network");
if (process.env.RUN_CLAUDE_TESTS) groups.push("claude");

const { results } = await runBenchmarks({ runs: 3, groups });

for (const result of results) {
  test(`${result.name} averages under ${BUDGET[result.group]} s`, { skip: result.skipped }, () => {
    assert.equal(result.error, null, `failed: ${result.error}`);
    assert.ok(result.avgMs < BUDGET[result.group] * 1000, `averaged ${(result.avgMs / 1000).toFixed(1)} s over ${result.runs} runs`);
  });
}
