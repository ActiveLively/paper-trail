// Reading history, kept in data/history.json:
//   searches — papers opened from the search box, most recent first
//   papers   — an index of the last ~100 papers a summary was shown or made for,
//              each with its card summary and any highlight summaries made in it

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FILE = path.join(root, "data", "history.json");

const MAX_SEARCHES = 50;
const MAX_PAPERS = 100;
const MAX_HIGHLIGHTS = 20;

// A written summary replaces an abstract, never the other way round.
const SOURCE_RANK = { "claude-abstract": 3, "claude-memory": 2, tldr: 1, abstract: 1 };

let state = { searches: [], papers: [] };
try {
  const saved = JSON.parse(fs.readFileSync(FILE, "utf8"));
  state = { searches: Array.isArray(saved.searches) ? saved.searches : [], papers: Array.isArray(saved.papers) ? saved.papers : [] };
} catch {
  // no history yet
}

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fsp.mkdir(path.dirname(FILE), { recursive: true });
      // Write beside the file and rename, so a crash can't leave half a file.
      await fsp.writeFile(`${FILE}.tmp`, JSON.stringify(state, null, 1));
      await fsp.rename(`${FILE}.tmp`, FILE);
    } catch (err) {
      console.warn("[history] could not save:", err.message);
    }
  }, 800);
}

const str = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const httpUrl = (value) => (/^https?:\/\//i.test(str(value, 2000)) ? str(value, 2000) : "");
const arxiv = (value) => str(value, 40).replace(/v\d+$/i, "");
const titleKey = (title) => str(title, 400).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function getHistory() {
  return state;
}

export function recordSearch(input) {
  const url = httpUrl(input.url);
  const query = str(input.query, 500);
  if (!url && !query) return;
  const entry = {
    id: crypto.randomUUID(),
    query,
    url: url || query,
    title: str(input.title, 400),
    kind: input.kind === "pdf" ? "pdf" : "html",
    at: Date.now(),
  };
  // One row per paper: opening it again moves it to the top.
  state.searches = [entry, ...state.searches.filter((s) => s.url !== entry.url)].slice(0, MAX_SEARCHES);
  saveSoon();
}

/** Find or create the index entry for a paper, and move it to the front. */
function touchPaper(input) {
  const arxivId = arxiv(input.arxivId);
  const doi = str(input.doi, 200);
  const title = str(input.title, 400);
  const key = titleKey(title);
  if (!arxivId && !doi && !key) return null;

  let paper = state.papers.find(
    (p) => (arxivId && p.arxivId === arxivId) || (doi && p.doi && p.doi.toLowerCase() === doi.toLowerCase()) || (key && titleKey(p.title) === key),
  );
  if (!paper) paper = { id: crypto.randomUUID(), title: "", highlights: [], firstSeen: Date.now() };

  const fresh = {
    title,
    arxivId,
    doi,
    authors: Array.isArray(input.authors) ? input.authors.slice(0, 8).map((a) => str(a, 80)).filter(Boolean) : [],
    year: Number(input.year) || null,
    venue: str(input.venue, 200),
    openUrl: httpUrl(input.openUrl),
    webUrl: httpUrl(input.webUrl),
  };
  for (const [field, value] of Object.entries(fresh)) {
    const empty = value == null || value === "" || (Array.isArray(value) && !value.length);
    if (!empty) paper[field] = value;
  }
  paper.lastSeen = Date.now();
  state.papers = [paper, ...state.papers.filter((p) => p !== paper)].slice(0, MAX_PAPERS);
  return paper;
}

/** The summary shown on a paper's card. */
export function recordSummary(input) {
  const summary = text(input.summary, 3000);
  const source = Object.hasOwn(SOURCE_RANK, input.source) ? input.source : null;
  if (!summary || !source) return;
  const paper = touchPaper(input);
  if (!paper) return;
  if (!paper.summary || SOURCE_RANK[source] >= SOURCE_RANK[paper.summarySource]) {
    paper.summary = summary;
    paper.summarySource = source;
    paper.summaryAt = Date.now();
  }
  const nickname = str(input.nickname, 80);
  if (nickname) paper.nickname = nickname;
  const citedIn = str(input.citedIn, 400);
  if (citedIn) paper.citedIn = [citedIn, ...(paper.citedIn || []).filter((c) => c !== citedIn)].slice(0, 3);
  saveSoon();
}

/** A summary made from text highlighted inside a paper. */
export function recordHighlight(input) {
  const summary = text(input.summary, 6000);
  if (!summary) return;
  const paper = touchPaper(input);
  if (!paper) return;
  paper.highlights = [
    { id: crypto.randomUUID(), quote: str(input.quote, 400), summary, method: ["lexrank", "wikipedia"].includes(input.method) ? input.method : "claude", at: Date.now() },
    ...(paper.highlights || []),
  ].slice(0, MAX_HIGHLIGHTS);
  saveSoon();
}

/** @param {"searches"|"papers"|"search"|"paper"} what  @param {string} [id] */
export function removeHistory(what, id) {
  if (what === "searches") state.searches = [];
  else if (what === "papers") state.papers = [];
  else if (what === "search") state.searches = state.searches.filter((s) => s.id !== id);
  else if (what === "paper") state.papers = state.papers.filter((p) => p.id !== id);
  else return false;
  saveSoon();
  return true;
}
