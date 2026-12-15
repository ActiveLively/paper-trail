// Extractive summaries: no AI, no tokens. A small Python script (python/extractive.py)
// ranks the sentences of a passage with sumy's LexRank and returns the top few verbatim.
//
// Python comes from, in order: PAPERTRAIL_PYTHON, the project's .venv, then python3 on PATH.
// The first one that can import sumy is used. `npm run setup:extractive` creates the .venv.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(root, "python", "extractive.py");
const TIMEOUT_MS = 30_000;

/** Longest selection the extractive mode accepts; ranking compares every pair of sentences. */
export const MAX_EXTRACTIVE_CHARS = 150_000;

function run(python, args, input, timeout = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: ["pipe", "pipe", "pipe"], timeout });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) return reject(new Error("The extractive summarizer took too long."));
      if (code !== 0) return reject(new Error(err.trim().split("\n").pop() || `python exited with code ${code}`));
      resolve(out);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

function candidates() {
  const list = [];
  if (process.env.PAPERTRAIL_PYTHON) list.push(process.env.PAPERTRAIL_PYTHON);
  const venv = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  if (fs.existsSync(venv)) list.push(venv);
  list.push("python3");
  return list;
}

let probe = { at: 0, python: null };
let probing = null;

/** Find a Python that has sumy. Re-checked while unavailable, so setup needs no restart. */
async function findPython() {
  if (probe.python || Date.now() - probe.at < 5000) return probe.python;
  probing ??= (async () => {
    let found = null;
    for (const python of candidates()) {
      try {
        await run(python, ["-c", "import sumy, numpy"], "", 15_000);
        found = python;
        break;
      } catch {
        // try the next one
      }
    }
    probe = { at: Date.now(), python: found };
    probing = null;
    return found;
  })();
  return probing;
}

export class NoExtractiveError extends Error {
  constructor() {
    super("The extractive summarizer isn't set up. Run `npm run setup:extractive` in the project folder.");
    this.code = "no-extractive";
  }
}

export async function extractiveStatus() {
  return { available: Boolean(await findPython()) };
}

/**
 * @param {string} text
 * @returns {Promise<{sentences: string[], total: number, method: string, contributions: string[]}>}
 */
export async function extractive(text) {
  const python = await findPython();
  if (!python) throw new NoExtractiveError();
  const out = await run(python, [SCRIPT], JSON.stringify({ text }));
  const result = JSON.parse(out);
  return {
    sentences: Array.isArray(result.sentences) ? result.sentences.map(String) : [],
    total: Number(result.total) || 0,
    method: String(result.method || ""),
    // Sentences that state what the paper contributes, word for word.
    contributions: Array.isArray(result.contributions) ? result.contributions.map(String) : [],
  };
}
