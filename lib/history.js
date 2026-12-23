// Reading history, kept in data/history.json:
//   searches — papers opened from the search box, most recent first
//   papers   — an index of the last papers (250 unless changed in Settings) a summary was shown or made for,
//              each with its card summary and any highlight summaries made in it
//   authors  — the authors you chose to track, with the profile shown when you added them
//   projects — named folders of papers you grouped together
//   refs     — for each paper you opened, the titles in its reference list (for the paper web)
//   settings — limits you can change in the app
//   notes    — the notes sidebar: kept results and the follow-ups nested under them

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FILE = path.join(root, "data", "history.json");

const MAX_SEARCHES = 50;
const DEFAULT_MAX_PAPERS = 250;
const PAPER_LIMITS = [10, 5000]; // smallest and largest index size the setting accepts
const MAX_REFS = 400;
const MAX_NOTES = 2000; // across the whole tree, highlights included
const MAX_NOTE_DEPTH = 10;
const MAX_HIGHLIGHTS = 20;
const MAX_AUTHORS = 200;
const MAX_PROJECTS = 100;
const MAX_PROJECT_PAPERS = 500;

// A written summary replaces an abstract, never the other way round.
const SOURCE_RANK = { "claude-abstract": 3, "claude-memory": 2, tldr: 1, abstract: 1 };

let state = { searches: [], papers: [], authors: [], projects: [], refs: [], notes: [], settings: { maxPapers: DEFAULT_MAX_PAPERS, provider: "auto" } };
try {
  const saved = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const list = (value) => (Array.isArray(value) ? value : []);
  state = {
    searches: list(saved.searches), papers: list(saved.papers), authors: list(saved.authors), projects: list(saved.projects), refs: list(saved.refs),
    notes: list(saved.notes),
    settings: {
      maxPapers: Number(saved.settings?.maxPapers) || DEFAULT_MAX_PAPERS,
      provider: ["claude", "openai"].includes(saved.settings?.provider) ? saved.settings.provider : "auto",
    },
  };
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
/** A link that opens a paper: a web address, or a PDF kept from this computer ("local:<hash>"). */
const paperLink = (value) => httpUrl(value) || (/^local:[a-f0-9]{40}$/.test(str(value, 60)) ? str(value, 60) : "");
const arxiv = (value) => str(value, 40).replace(/v\d+$/i, "");
const titleKey = (title) => str(title, 400).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Everything the History panel shows. Reference lists and notes are bulky and are fetched separately. */
export function getHistory() {
  const { refs, notes, ...rest } = state;
  return rest;
}

export const getNotes = () => state.notes;

/** Where in the paper a note's passage is: element ids and offsets (web text) or pages and offsets (PDF). */
function cleanAnchor(a) {
  const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);
  if (a?.kind === "html" && a.start && a.end) {
    const point = (p) => ({ id: str(p.id, 200), at: int(p.at) });
    return { kind: "html", start: point(a.start), end: point(a.end) };
  }
  if (a?.kind === "pdf") return { kind: "pdf", page: int(a.page) || 1, start: int(a.start), endPage: int(a.endPage) || int(a.page) || 1, end: int(a.end) };
  return null;
}

/** One note of the sidebar, checked field by field; follow-ups are its `children`. */
function cleanNote(input, depth, budget) {
  if (!input || typeof input !== "object" || budget.left <= 0 || depth > MAX_NOTE_DEPTH) return null;
  budget.left--;
  const kind = ["define", "explain", "walkthrough", "summary", "author", "chat", "highlight"].includes(input.kind) ? input.kind : "summary";
  const note = {
    id: str(input.id, 60) || crypto.randomUUID(),
    kind,
    title: str(input.title, 240),
    quote: text(input.quote, 4000),
    // A highlight's pen. Its comment, if any, is the note's text.
    color: ["yellow", "green", "blue", "pink"].includes(input.color) ? input.color : "",
    text: text(input.text, 12000),
    // A chat keeps the text around its passage (sent with every question) and its messages.
    context: text(input.context, 6000),
    messages: (Array.isArray(input.messages) ? input.messages : []).slice(-60)
      .map((m) => ({ role: m?.role === "assistant" ? "assistant" : "user", text: text(m?.text, 12000), error: str(m?.error, 300) }))
      .filter((m) => m.text || m.error),
    sourceLine: str(input.sourceLine, 300),
    sourceLabel: str(input.sourceLabel, 200),
    sourceUrl: httpUrl(input.sourceUrl),
    papersLine: str(input.papersLine, 300),
    error: str(input.error, 300),
    collapsed: Boolean(input.collapsed),
    at: Number(input.at) || Date.now(),
    tone: Number.isFinite(Number(input.tone)) ? Math.max(0, Math.round(Number(input.tone))) : 0,
    anchor: cleanAnchor(input.anchor),
    paper: { title: str(input.paper?.title, 400), arxivId: arxiv(input.paper?.arxivId), url: paperLink(input.paper?.url) },
    papers: (Array.isArray(input.papers) ? input.papers : []).slice(0, 8).map((p) => ({
      title: str(p?.title, 400),
      authors: Array.isArray(p?.authors) ? p.authors.slice(0, 4).map((a) => str(a, 80)).filter(Boolean) : [],
      year: Number(p?.year) || null,
      citationCount: Number(p?.citationCount) || null,
      openUrl: httpUrl(p?.openUrl),
      webUrl: httpUrl(p?.webUrl),
      why: str(p?.why, 240),
      verified: p?.verified !== false,
    })).filter((p) => p.title),
    profile: input.profile ? shapeAuthor(input.profile) : null,
    children: [],
  };
  note.children = (Array.isArray(input.children) ? input.children : []).map((c) => cleanNote(c, depth + 1, budget)).filter(Boolean);
  return note;
}

function findNote(id, notes = state.notes, parent = null) {
  for (const note of notes) {
    if (note.id === id) return { note, siblings: notes, parent };
    const deeper = findNote(id, note.children, note);
    if (deeper) return deeper;
  }
  return null;
}

const countNotes = (notes) => notes.reduce((n, note) => n + 1 + countNotes(note.children), 0);

/**
 * Change the notes one step at a time, so two open windows can't overwrite each other:
 * add a note (under `parentId` for a follow-up), update one, remove one with its
 * follow-ups, collapse or expand, or clear everything.
 * @returns {boolean} whether the change was made
 */
export function noteAction(body) {
  const action = body?.action;
  if (action === "add") {
    if (countNotes(state.notes) >= MAX_NOTES) return false;
    const note = cleanNote({ ...body.note, children: [] }, 0, { left: 1 });
    if (!note || findNote(note.id)) return false;
    const parent = body.parentId ? findNote(String(body.parentId))?.note : null;
    if (body.parentId && !parent) return false;
    if (parent) parent.children.push(note);
    else state.notes.unshift(note);
  } else if (action === "update") {
    const found = findNote(String(body.note?.id || ""));
    const fresh = found && cleanNote({ ...body.note, children: [] }, 0, { left: 1 });
    if (!fresh) return false;
    Object.assign(found.note, fresh, { children: found.note.children });
  } else if (action === "remove") {
    const found = findNote(String(body.id || ""));
    if (!found) return false;
    found.siblings.splice(found.siblings.indexOf(found.note), 1);
  } else if (action === "collapse") {
    const found = findNote(String(body.id || ""));
    if (!found) return false;
    found.note.collapsed = Boolean(body.collapsed);
  } else if (action === "collapseAll") {
    const each = (notes) => notes.forEach((n) => {
      n.collapsed = Boolean(body.collapsed);
      each(n.children);
    });
    each(state.notes);
  } else if (action === "clear") {
    state.notes = [];
  } else {
    return false;
  }
  saveSoon();
  return true;
}

/** The full state, including reference lists, for building the paper web. */
export const getState = () => state;

const maxPapers = () => Math.min(PAPER_LIMITS[1], Math.max(PAPER_LIMITS[0], Math.round(Number(state.settings.maxPapers)) || DEFAULT_MAX_PAPERS));

/**
 * Change a setting. Only `maxPapers` exists so far: how many papers the summaries index keeps.
 * @returns {string | null} an error message, or null when saved
 */
export function setSettings(input) {
  // Each setting is optional: only the ones sent are changed.
  if (input?.provider !== undefined) {
    if (!["auto", "claude", "openai"].includes(input.provider)) return "Choose Auto, Claude or ChatGPT.";
    state.settings.provider = input.provider;
  }
  if (input?.maxPapers !== undefined) {
    const wanted = Number(input.maxPapers);
    if (!Number.isInteger(wanted) || wanted < PAPER_LIMITS[0] || wanted > PAPER_LIMITS[1]) {
      return `Choose a whole number from ${PAPER_LIMITS[0]} to ${PAPER_LIMITS[1].toLocaleString("en-US")}.`;
    }
    state.settings.maxPapers = wanted;
    // The index is newest first, so a smaller limit drops the papers seen longest ago.
    state.papers = state.papers.slice(0, wanted);
  }
  saveSoon();
  return null;
}

/** Remember the reference list of a paper that was opened: `refs` are the cited titles. */
export function recordReferences(input) {
  const title = str(input.title, 400);
  const key = titleKey(title);
  const refKeys = [...new Set((Array.isArray(input.refs) ? input.refs : []).map(titleKey).filter(Boolean))].slice(0, 400);
  if (!key || !refKeys.length) return;
  const entry = { key, title, arxivId: arxiv(input.arxivId), url: httpUrl(input.url), refKeys, at: Date.now() };
  state.refs = [entry, ...state.refs.filter((r) => r.key !== key)].slice(0, MAX_REFS);
  saveSoon();
}

/** Has this paper's reference list been read already? */
export const hasReferences = (arxivId) => Boolean(arxivId) && state.refs.some((r) => r.arxivId === arxiv(arxivId));

export function recordSearch(input) {
  const url = paperLink(input.url);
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
  state.papers = [paper, ...state.papers.filter((p) => p !== paper)].slice(0, maxPapers());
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

/** An author profile, checked field by field. Null when it has no usable id or name. */
function shapeAuthor(profile) {
  const id = str(profile?.id, 40);
  const name = str(profile?.name, 120);
  if (!/^A\d+$/.test(id) || !name) return null;
  const place = (p) => (p && str(p.name, 200) ? { name: str(p.name, 200), type: str(p.type, 40), years: str(p.years, 20) } : null);
  return {
    id,
    name,
    onPaper: place(profile.onPaper),
    current: place(profile.current) && { ...place(profile.current), asOf: Number(profile.current.asOf) || null },
    also: (Array.isArray(profile.also) ? profile.also : []).slice(0, 3).map(place).filter(Boolean),
    maybe: place(profile.maybe),
    previous: (Array.isArray(profile.previous) ? profile.previous : []).slice(0, 5).map(place).filter(Boolean),
    topics: (Array.isArray(profile.topics) ? profile.topics : []).slice(0, 6).map((t) => str(t, 100)).filter(Boolean),
    stats: {
      works: Number(profile.stats?.works) || null,
      citations: Number(profile.stats?.citations) || null,
      hIndex: Number(profile.stats?.hIndex) || null,
    },
    links: (Array.isArray(profile.links) ? profile.links : []).slice(0, 10)
      .map((l) => ({ kind: str(l?.kind, 20), label: str(l?.label, 80), url: httpUrl(l?.url), search: Boolean(l?.search) }))
      .filter((l) => l.url),
    byNameOnly: Boolean(profile.byNameOnly),
    mixed: profile.mixed ? { used: Number(profile.mixed.used) || 0, total: Number(profile.mixed.total) || 0 } : null,
  };
}

/** Add an author to the track list (or refresh their saved profile). */
export function trackAuthor(profile) {
  const shaped = shapeAuthor(profile);
  if (!shaped) return false;
  const entry = {
    ...shaped,
    seenIn: str(profile.seenIn, 400),
    addedAt: state.authors.find((a) => a.id === shaped.id)?.addedAt || Date.now(),
  };
  state.authors = [entry, ...state.authors.filter((a) => a.id !== shaped.id)].slice(0, MAX_AUTHORS);
  saveSoon();
  return true;
}

/** What makes two entries the same paper: its arXiv ID, else its DOI, else its title, else its link. */
function paperKey(paper) {
  if (paper.arxivId) return `arxiv:${paper.arxivId}`;
  if (paper.doi) return `doi:${paper.doi.toLowerCase()}`;
  const key = titleKey(paper.title);
  return key ? `title:${key}` : `url:${paper.url}`;
}

/**
 * Change the projects: create, rename or delete one, or add / remove a paper.
 * @param {{action: string, id?: string, name?: string, paper?: object, paperId?: string}} body
 * @returns {boolean} whether anything was done
 */
export function projectAction(body) {
  const project = state.projects.find((p) => p.id === body.id);
  const name = str(body.name, 80);

  if (body.action === "create") {
    if (!name || state.projects.length >= MAX_PROJECTS) return false;
    state.projects = [{ id: crypto.randomUUID(), name, createdAt: Date.now(), updatedAt: Date.now(), papers: [] }, ...state.projects];
    if (body.paper) projectAction({ action: "add", id: state.projects[0].id, paper: body.paper });
  } else if (body.action === "rename") {
    if (!project || !name) return false;
    project.name = name;
  } else if (body.action === "delete") {
    if (!project) return false;
    state.projects = state.projects.filter((p) => p !== project);
  } else if (body.action === "add") {
    const input = body.paper || {};
    const paper = {
      id: crypto.randomUUID(),
      title: str(input.title, 400),
      url: paperLink(input.url) || httpUrl(input.webUrl),
      webUrl: httpUrl(input.webUrl),
      arxivId: arxiv(input.arxivId),
      doi: str(input.doi, 200),
      authors: Array.isArray(input.authors) ? input.authors.slice(0, 8).map((a) => str(a, 80)).filter(Boolean) : [],
      year: Number(input.year) || null,
      nickname: str(input.nickname, 80),
      addedAt: Date.now(),
    };
    if (!project || !paper.url || !(paper.title || paper.arxivId || paper.doi)) return false;
    paper.key = paperKey(paper);
    if (project.papers.some((p) => p.key === paper.key)) return true;
    project.papers = [paper, ...project.papers].slice(0, MAX_PROJECT_PAPERS);
    project.updatedAt = Date.now();
  } else if (body.action === "remove") {
    if (!project) return false;
    project.papers = project.papers.filter((p) => p.id !== body.paperId && p.key !== body.paperKey);
    project.updatedAt = Date.now();
  } else {
    return false;
  }
  saveSoon();
  return true;
}

/** @param {"searches"|"papers"|"authors"|"search"|"paper"|"author"} what  @param {string} [id] */
export function removeHistory(what, id) {
  if (what === "searches") state.searches = [];
  else if (what === "papers") state.papers = [];
  else if (what === "search") state.searches = state.searches.filter((s) => s.id !== id);
  else if (what === "paper") state.papers = state.papers.filter((p) => p.id !== id);
  else if (what === "authors") state.authors = [];
  else if (what === "author") state.authors = state.authors.filter((a) => a.id !== id);
  else return false;
  saveSoon();
  return true;
}
