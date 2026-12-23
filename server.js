// Paper Trail — local server. Serves the reader UI and does the three things a
// browser page can't: fetch papers from other sites, look references up, and
// talk to Claude.

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { fetchPaper, getPdfBytes, tryArxivHtml, saveUpload, UPLOAD_DIR, PaperError } from "./lib/papers.js";
import { resolveReference, findPapers, papersByAuthor, slimRef } from "./lib/refs.js";
import { aiStatus, aiUsage, brief, summarize, chat, concept, definition, topics, setProvider, NoAiError } from "./lib/ai.js";
import { lookupConcept, defineTerm } from "./lib/concept.js";
import { extractive, extractiveStatus, NoExtractiveError, MAX_EXTRACTIVE_CHARS } from "./lib/extractive.js";
import {
  getHistory, getState, recordSearch, recordSummary, recordHighlight, trackAuthor, projectAction, removeHistory,
  setSettings, recordReferences, hasReferences, getNotes, noteAction,
} from "./lib/history.js";
import { buildGraph, extractReferences } from "./lib/graph.js";
import { lookupAuthor } from "./lib/authors.js";
import { openInBrowser } from "./lib/open.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, "public");
const PDFJS_DIR = path.join(here, "node_modules", "pdfjs-dist");
const KATEX_DIR = path.join(here, "node_modules", "katex", "dist");
const CACHE_FILE = path.join(here, ".cache", "lookups.json");
const PORT = Number(process.env.PORT) || 4173;
const HOST = "127.0.0.1";
// Text around a highlight (before, after, and where its symbols are defined), for explanations and chat.
const MAX_CONTEXT_CHARS = 6000;
const MAX_SELECTION_CHARS = 400_000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".gif": "image/gif",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".icc": "application/octet-stream",
};

// ---------------------------------------------------------------- lookup cache (survives restarts)

let cache = {};
try {
  cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
} catch {
  cache = {};
}
let saveTimer = null;
function saveCacheSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fsp.mkdir(path.dirname(CACHE_FILE), { recursive: true });
      await fsp.writeFile(CACHE_FILE, JSON.stringify(cache));
    } catch (err) {
      console.warn("[cache] could not save:", err.message);
    }
  }, 1500);
}

const inFlight = new Map();
/** Run `work` once per key; remember successful results. */
async function cached(kind, payload, work, { keep = () => true } = {}) {
  const key = `${kind}:${crypto.createHash("sha1").update(JSON.stringify(payload)).digest("hex")}`;
  if (cache[key]) return cache[key];
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = (async () => {
    try {
      const value = await work();
      if (keep(value)) {
        cache[key] = value;
        saveCacheSoon();
      }
      return value;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, promise);
  return promise;
}

/** Read an opened paper's reference list (from its web edition) and remember the titles. */
async function noteReferences(paper) {
  let html = paper.kind === "html" ? paper.html : null;
  if (!html && paper.arxivId && !hasReferences(paper.arxivId)) html = (await tryArxivHtml(paper.arxivId))?.html;
  if (!html) return;
  const { title, refs } = extractReferences(html);
  recordReferences({ title, arxivId: paper.arxivId, url: paper.webUrl || paper.url, refs });
}

const searchCache = new Map();

/** What the page sends about a highlighted term. */
const termInput = (body) => ({
  concept: String(body.concept || "").replace(/\s+/g, " ").trim().slice(0, 120),
  context: String(body.context || "").replace(/\s+/g, " ").trim().slice(0, 600),
  paperTitle: String(body.paperTitle || "").slice(0, 400),
  about: String(body.about || "").replace(/\s+/g, " ").trim().slice(0, 700),
  useClaude: body.mode === "claude",
});

const resolveCached = (input) => cached("ref", input, () => resolveReference(input), { keep: (r) => r.found });

// ---------------------------------------------------------------- http helpers

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req, limit = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Request too large."), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw Object.assign(new Error("Invalid JSON."), { status: 400 });
  }
}

async function serveFile(res, root, relPath) {
  const file = path.normalize(path.join(root, relPath));
  if (file !== root && !file.startsWith(root + path.sep)) return sendJson(res, 403, { error: "Forbidden" });
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error("not a file");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": root === PUBLIC_DIR ? "no-cache" : "public, max-age=86400",
    });
    fs.createReadStream(file).pipe(res);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

// ---------------------------------------------------------------- routes

const routes = {
  "GET /api/status": async (req, res) => sendJson(res, 200, { ai: aiStatus(), extractive: await extractiveStatus(), usage: aiUsage() }),

  "GET /api/paper": async (req, res, url) => {
    try {
      const format = url.searchParams.get("format");
      const paper = await fetchPaper(url.searchParams.get("url"), { format: format === "pdf" || format === "html" ? format : undefined });
      sendJson(res, 200, paper);
      // After answering: note what this paper cites, so the paper web can link it to your other papers.
      noteReferences(paper).catch((err) => console.warn("[references]", err.message));
    } catch (err) {
      if (!(err instanceof PaperError)) console.error("[paper]", err);
      sendJson(res, 502, {
        error: err instanceof PaperError ? err.message : "Something went wrong while fetching that paper.",
        openUrl: err.openUrl || null,
        blocked: Boolean(err.blocked),
      });
    }
  },

  "GET /api/pdf": async (req, res, url) => {
    try {
      const buf = await getPdfBytes(url.searchParams.get("url"));
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": buf.length, "Cache-Control": "private, max-age=3600" });
      res.end(buf);
    } catch (err) {
      sendJson(res, 502, { error: err instanceof PaperError ? err.message : "Could not fetch that PDF." });
    }
  },

  // A PDF dropped into the app: keep a copy so it can be opened now and again later.
  "POST /api/upload": async (req, res) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 80 * 1024 * 1024) return sendJson(res, 413, { error: "That PDF is too large to open (over 80 MB)." });
      chunks.push(chunk);
    }
    let name = "document.pdf";
    try {
      name = decodeURIComponent(String(req.headers["x-filename"] || name));
    } catch { /* keep the default name */ }
    try {
      sendJson(res, 200, await saveUpload(Buffer.concat(chunks), name));
    } catch (err) {
      sendJson(res, 400, { error: err instanceof PaperError ? err.message : "That file couldn't be saved." });
    }
  },

  // Open a link in the reader's default browser (or the one named in PAPERTRAIL_BROWSER).
  "POST /api/open": async (req, res) => {
    const body = await readJson(req);
    try {
      await openInBrowser(body.url);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err.status || 502, { error: err.message });
    }
  },

  // A name typed into the search box -> matching papers.
  "GET /api/search": async (req, res, url) => {
    const q = String(url.searchParams.get("q") || "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (q.length < 3) return sendJson(res, 200, { papers: [] });
    // "deep" is sent when the reader submits the search rather than while they type.
    const deep = url.searchParams.get("deep") === "1";
    const key = `${deep ? "deep:" : ""}${q.toLowerCase()}`;
    if (!searchCache.has(key)) {
      const papers = (await findPapers(q, { deep })).map((paper) => ({ ...slimRef(paper), matchedAuthors: paper.matchedAuthors || [] }));
      // Remember recent searches for this run only; typing produces many near-duplicates.
      if (papers.length) searchCache.set(key, papers);
      if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
      return sendJson(res, 200, { papers });
    }
    sendJson(res, 200, { papers: searchCache.get(key) });
  },

  // Citation text / link -> paper metadata.
  "POST /api/ref": async (req, res) => {
    const body = await readJson(req);
    const input = {
      citation: String(body.citation || "").slice(0, 2000),
      titleGuess: String(body.titleGuess || "").slice(0, 400),
      urls: Array.isArray(body.urls) ? body.urls.slice(0, 6).map(String) : [],
    };
    sendJson(res, 200, await resolveCached(input));
  },

  // Paper metadata -> nickname + short summary.
  "POST /api/brief": async (req, res) => {
    const body = await readJson(req);
    const ref = {
      citation: String(body.citation || "").slice(0, 2000),
      context: String(body.context || "").slice(0, 600),
      title: String(body.title || "").slice(0, 400),
      authors: Array.isArray(body.authors) ? body.authors.slice(0, 8).map(String) : [],
      venue: body.venue ? String(body.venue).slice(0, 200) : "",
      year: body.year || "",
      abstract: String(body.abstract || "").slice(0, 6000),
      tldr: String(body.tldr || "").slice(0, 1000),
    };
    if (!ref.citation && !ref.title) return sendJson(res, 400, { error: "Nothing to summarize." });
    try {
      // The surrounding sentence varies per citation site; keep it out of the cache key.
      const { context, ...keyed } = ref;
      sendJson(res, 200, await cached("brief", keyed, () => brief(ref)));
    } catch (err) {
      if (err instanceof NoAiError) return sendJson(res, 503, { error: err.message, code: "no-ai" });
      console.error("[brief]", err.message);
      sendJson(res, 502, { error: err.message });
    }
  },

  // Highlighted concept -> explanation, then related papers (two JSON lines, as each is ready).
  "POST /api/concept": async (req, res) => {
    const input = termInput(await readJson(req));
    if (input.concept.length < 2) return sendJson(res, 400, { error: "Highlight a term to look up." });
    if (input.useClaude && !aiStatus().backend) return sendJson(res, 503, { error: new NoAiError().message, code: "no-ai" });

    res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    const emit = (event) => res.write(`${JSON.stringify(event)}\n`);
    // Claude's answer for a term is reused; the surrounding sentence varies, so it stays out of the key.
    const ask = (q) => cached("concept", { concept: q.concept.toLowerCase(), paperTitle: q.paperTitle }, () => concept(q));
    try {
      await lookupConcept(input, emit, { resolve: resolveCached, ask });
    } catch (err) {
      console.error("[concept]", err.message);
      emit({ type: "error", error: err.message });
    }
    res.end();
  },

  // Highlighted word or term -> a definition.
  "POST /api/define": async (req, res) => {
    const input = termInput(await readJson(req));
    if (input.concept.length < 2) return sendJson(res, 400, { error: "Highlight a word to define." });
    try {
      const ask = (q) => cached("define", { concept: q.concept.toLowerCase(), paperTitle: q.paperTitle, context: q.context }, () => definition(q));
      sendJson(res, 200, await defineTerm(input, { ask }));
    } catch (err) {
      if (err instanceof NoAiError) return sendJson(res, 503, { error: err.message, code: "no-ai" });
      console.error("[define]", err.message);
      sendJson(res, 502, { error: err.message });
    }
  },

  // Citing paragraphs of one section -> a short title and summary for each.
  "POST /api/topics": async (req, res) => {
    const body = await readJson(req);
    const input = {
      paperTitle: String(body.paperTitle || "").slice(0, 400),
      section: String(body.section || "").slice(0, 200),
      paragraphs: (Array.isArray(body.paragraphs) ? body.paragraphs : []).slice(0, 40).map((p) => String(p).replace(/\s+/g, " ").trim().slice(0, 1800)),
    };
    if (!input.paragraphs.length) return sendJson(res, 400, { error: "No paragraphs to describe." });
    try {
      sendJson(res, 200, { topics: await cached("topics", input, () => topics(input)) });
    } catch (err) {
      if (err instanceof NoAiError) return sendJson(res, 503, { error: err.message, code: "no-ai" });
      console.error("[topics]", err.message);
      sendJson(res, 502, { error: err.message });
    }
  },

  // A highlighted name -> who they are: affiliation, earlier institutions, topics, links.
  "POST /api/author": async (req, res) => {
    const body = await readJson(req);
    const input = {
      name: String(body.name || "").replace(/\s+/g, " ").trim().slice(0, 120),
      paperTitle: String(body.paperTitle || "").slice(0, 400),
      arxivId: String(body.arxivId || "").replace(/v\d+$/i, "").slice(0, 40),
      doi: String(body.doi || "").slice(0, 200),
    };
    // One particular record, picked from the list of people who share the name.
    if (/^A\d{1,15}$/.test(String(body.authorId || ""))) input.authorId = String(body.authorId);
    if (input.name.length < 3) return sendJson(res, 400, { error: "Highlight an author's name." });
    try {
      // "author3": profiles saved before places were counted from the author's own papers are not reused.
      const profile = await cached("author3", input, () => lookupAuthor(input), { keep: (p) => p.found });
      sendJson(res, 200, { ...profile, tracked: getHistory().authors.some((a) => a.id === profile.id) });
    } catch (err) {
      console.error("[author]", err.message);
      const busy = err.status === 429 || err.status === 403;
      sendJson(res, 502, { error: busy ? "The author database (OpenAlex) has reached today's free limit. Try again tomorrow, or set OPENALEX_API_KEY." : `Couldn't look this author up: ${err.message}` });
    }
  },

  // A tracked author's newest (or most cited) papers.
  "GET /api/author/papers": async (req, res, url) => {
    try {
      sendJson(res, 200, { papers: await papersByAuthor(url.searchParams.get("id"), { sort: url.searchParams.get("sort") === "cited" ? "cited" : "recent" }) });
    } catch (err) {
      console.error("[author papers]", err.message);
      sendJson(res, 502, { error: `Couldn't load their papers: ${err.message}` });
    }
  },

  // Reading history: recent searches and the index of summarized papers.
  "GET /api/history": async (req, res) => sendJson(res, 200, getHistory()),

  "POST /api/history": async (req, res) => {
    const body = await readJson(req);
    if (body.type === "search") recordSearch(body);
    else if (body.type === "summary") recordSummary(body);
    else if (body.type === "highlight") recordHighlight(body);
    else if (body.type === "author") {
      if (!trackAuthor(body.profile)) return sendJson(res, 400, { error: "That author can't be tracked." });
      return sendJson(res, 200, getHistory());
    } else return sendJson(res, 400, { error: "Unknown history entry." });
    sendJson(res, 200, { ok: true });
  },

  // The notes sidebar: read the whole tree; change it one step at a time.
  "GET /api/notes": async (req, res) => sendJson(res, 200, { notes: getNotes() }),
  "POST /api/notes": async (req, res) => {
    const ok = noteAction(await readJson(req));
    sendJson(res, ok ? 200 : 400, ok ? { ok: true } : { error: "That change to your notes couldn't be made." });
  },

  // The paper web: your papers and the links between them.
  "GET /api/graph": async (req, res) => sendJson(res, 200, buildGraph(getState())),

  // Settings you can change in the app (so far: how many papers the index keeps).
  "POST /api/settings": async (req, res) => {
    const error = setSettings(await readJson(req));
    if (!error) setProvider(getHistory().settings.provider);
    sendJson(res, error ? 400 : 200, error ? { error } : getHistory());
  },

  // A chat about a highlighted passage. The page sends the whole conversation each time.
  "POST /api/chat": async (req, res) => {
    const body = await readJson(req);
    const passage = String(body.passage || "").trim();
    if (!passage) return sendJson(res, 400, { error: "Highlight some text to chat about." });
    if (passage.length > MAX_SELECTION_CHARS) {
      return sendJson(res, 413, { error: `That selection is ${passage.length.toLocaleString()} characters; the limit is ${MAX_SELECTION_CHARS.toLocaleString()}. Highlight a smaller part.` });
    }
    // Keep the recent turns, starting with the reader and alternating from there.
    const messages = [];
    for (const m of (Array.isArray(body.messages) ? body.messages : []).slice(-30)) {
      const role = m?.role === "assistant" ? "assistant" : "user";
      const content = String(m?.text || "").trim().slice(0, 12000);
      if (!content || (!messages.length && role !== "user")) continue;
      if (messages.at(-1)?.role === role) messages.at(-1).content += `\n\n${content}`;
      else messages.push({ role, content });
    }
    if (messages.at(-1)?.role !== "user") return sendJson(res, 400, { error: "Type a question first." });
    if (!aiStatus().backend) return sendJson(res, 503, { error: new NoAiError().message, code: "no-ai" });

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    try {
      await chat({
        passage,
        messages,
        paperTitle: String(body.paperTitle || "").slice(0, 400),
        context: String(body.context || "").slice(0, MAX_CONTEXT_CHARS),
      }, (delta) => res.write(delta), abort.signal);
    } catch (err) {
      if (!abort.signal.aborted) {
        console.error("[chat]", err.message);
        res.write(`\n\n[error] ${err.message}`);
      }
    }
    res.end();
  },

  // Projects: create / rename / delete a folder, add / remove a paper. Answers with everything, updated.
  "POST /api/projects": async (req, res) => {
    const ok = projectAction(await readJson(req));
    sendJson(res, ok ? 200 : 400, ok ? getHistory() : { error: "That change to your projects couldn't be made." });
  },

  "DELETE /api/history": async (req, res, url) => {
    const ok = removeHistory(url.searchParams.get("what"), url.searchParams.get("id"));
    sendJson(res, ok ? 200 : 400, ok ? getHistory() : { error: "Nothing to remove." });
  },

  // Highlighted passage -> its key sentences, picked without AI.
  "POST /api/extract": async (req, res) => {
    const body = await readJson(req);
    const text = String(body.text || "").trim();
    if (text.length < 20) return sendJson(res, 400, { error: "Highlight a little more text to summarize." });
    if (text.length > MAX_EXTRACTIVE_CHARS) {
      return sendJson(res, 413, { error: `That selection is ${text.length.toLocaleString()} characters; the extractive summarizer's limit is ${MAX_EXTRACTIVE_CHARS.toLocaleString()}. Highlight a smaller part.` });
    }
    try {
      sendJson(res, 200, await extractive(text));
    } catch (err) {
      if (err instanceof NoExtractiveError) return sendJson(res, 503, { error: err.message, code: err.code });
      console.error("[extract]", err.message);
      sendJson(res, 502, { error: `The extractive summarizer failed: ${err.message}` });
    }
  },

  // Highlighted passage -> streamed summary (plain text chunks).
  "POST /api/summarize": async (req, res) => {
    const body = await readJson(req);
    const text = String(body.text || "").trim();
    // "explain" unpacks the passage instead of shortening it, and an equation can be very short.
    const task = body.task === "explain" ? "explain" : "summarize";
    if (text.length < (task === "explain" ? 2 : 20)) return sendJson(res, 400, { error: `Highlight a little more text to ${task}.` });
    if (text.length > MAX_SELECTION_CHARS) {
      return sendJson(res, 413, { error: `That selection is ${text.length.toLocaleString()} characters; the limit is ${MAX_SELECTION_CHARS.toLocaleString()}. Highlight a smaller part.` });
    }
    if (!aiStatus().backend) return sendJson(res, 503, { error: new NoAiError().message, code: "no-ai" });

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    try {
      await summarize({
        text,
        task,
        paperTitle: String(body.paperTitle || "").slice(0, 400),
        context: String(body.context || "").slice(0, MAX_CONTEXT_CHARS),
        // The highlight is an equation that is not LaTeX yet (copied out of a PDF): rewrite it first.
        equation: task === "explain" && body.equation === true,
      }, (delta) => res.write(delta), abort.signal);
    } catch (err) {
      if (!abort.signal.aborted) {
        console.error("[summarize]", err.message);
        res.write(`\n\n[error] ${err.message}`);
      }
    }
    res.end();
  },
};

const server = http.createServer(async (req, res) => {
  // Refuse requests that reach this port under another host name (DNS rebinding).
  const host = (req.headers.host || "").replace(/:\d+$/, "");
  if (host !== "localhost" && host !== "127.0.0.1") return sendJson(res, 403, { error: "Forbidden" });

  const url = new URL(req.url, `http://${req.headers.host}`);
  // Writes must come from this app's own pages.
  if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
    return sendJson(res, 403, { error: "Forbidden" });
  }

  const route = routes[`${req.method} ${url.pathname}`];
  try {
    if (route) return await route(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "Method not allowed" });
    if (url.pathname.startsWith("/vendor/pdfjs/")) {
      return await serveFile(res, PDFJS_DIR, decodeURIComponent(url.pathname.slice("/vendor/pdfjs/".length)));
    }
    if (url.pathname.startsWith("/api/local/")) {
      // Only a 40-character hash plus ".pdf": nothing else in that folder can be asked for.
      const name = url.pathname.slice("/api/local/".length);
      if (!/^[a-f0-9]{40}\.pdf$/.test(name)) return sendJson(res, 404, { error: "Not found" });
      return await serveFile(res, UPLOAD_DIR, name);
    }
    if (url.pathname.startsWith("/vendor/katex/")) {
      return await serveFile(res, KATEX_DIR, decodeURIComponent(url.pathname.slice("/vendor/katex/".length)));
    }
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    return await serveFile(res, PUBLIC_DIR, rel);
  } catch (err) {
    console.error("[server]", err);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.status ? err.message : "Internal error" });
    else res.end();
  }
});

// The reader's choice of AI provider, from Settings, survives restarts.
setProvider(getHistory().settings?.provider);

server.listen(PORT, HOST, async () => {
  const ai = aiStatus();
  console.log(`Paper Trail is running at http://localhost:${PORT}`);
  console.log(ai.backend ? `AI summaries: ${ai.label}` : `AI summaries: unavailable (${ai.label})`);
  const { available } = await extractiveStatus();
  console.log(available ? "Extractive summaries: ready (sumy LexRank, no AI)" : "Extractive summaries: not set up (run `npm run setup:extractive`)");
});
