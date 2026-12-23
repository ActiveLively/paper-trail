// Calls to the local server, with in-page caches so re-hovering is instant.

async function json(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Request failed (${res.status})`);
    Object.assign(err, body, { status: res.status });
    throw err;
  }
  return body;
}

const post = (path, body, signal) =>
  fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });

/** Cache a promise per key; forget it if it fails so a retry can succeed. */
function memo(cache, key, work) {
  if (!cache.has(key)) {
    const promise = work();
    cache.set(key, promise);
    promise.catch(() => cache.delete(key));
  }
  return cache.get(key);
}

export const getStatus = () => fetch("/api/status").then(json);

/**
 * Open a link in the reader's default browser. If the server can't do it,
 * fall back to an ordinary new tab so the link still goes somewhere.
 */
export async function openExternal(url) {
  try {
    await post("/api/open", { url }).then(json);
    return true;
  } catch (err) {
    console.warn("Could not hand the link to the default browser:", err.message);
    const tab = window.open(url, "_blank");
    if (tab) tab.opener = null;
    return Boolean(tab);
  }
}

const papers = new Map();
/** @param {"html"|"pdf"} [format] which edition of the paper to open, when it has both */
export const getPaper = (url, format) =>
  memo(papers, `${format || ""}|${url}`, () => fetch(`/api/paper?url=${encodeURIComponent(url)}${format ? `&format=${format}` : ""}`).then(json));

/** Papers matching a name. `deep` searches more sources; use it when the reader submits. */
export const searchPapers = (query, deep = false) => fetch(`/api/search?q=${encodeURIComponent(query)}${deep ? "&deep=1" : ""}`).then(json);

/** Hand a PDF from this computer to the app. Resolves to {url, name}; `url` opens it. */
export function uploadPdf(file) {
  return fetch("/api/upload", {
    method: "POST",
    headers: { "Content-Type": "application/pdf", "X-Filename": encodeURIComponent(file.name) },
    body: file,
  }).then(json);
}

const refs = new Map();
/** Citation text and/or links -> paper metadata. */
export function lookupRef({ citation = "", titleGuess = "", urls = [] }) {
  const key = JSON.stringify([citation, titleGuess, urls]);
  return memo(refs, key, () => post("/api/ref", { citation, titleGuess, urls }).then(json));
}

const briefs = new Map();
/** Paper metadata -> {title, nickname, summary, basis} from Claude. */
export function lookupBrief(ref, context = "") {
  const payload = {
    citation: ref.citation || "",
    title: ref.title || "",
    authors: ref.authors || [],
    venue: ref.venue || "",
    year: ref.year || "",
    abstract: ref.abstract || "",
    tldr: ref.tldr || "",
  };
  return memo(briefs, JSON.stringify(payload), () => post("/api/brief", { ...payload, context }).then(json));
}

/**
 * Key sentences of `text`, picked without AI: {sentences, total, method, contributions, text, sourceLine}.
 * `text` is the result laid out for display: the key sentences, then any sentences that state
 * the paper's contributions, all word for word.
 */
export async function extractSummary({ text }, signal) {
  const result = await post("/api/extract", { text }, signal).then(json);
  const bullets = (list) => list.map((s) => `- ${s}`).join("\n");
  const contributions = result.contributions || [];
  return {
    ...result,
    text: bullets(result.sentences) + (contributions.length ? `\n\n**Contributions, as the passage states them**\n${bullets(contributions)}` : ""),
    sourceLine: result.method === "none"
      ? "Your selection is too short to rank, so this is all of it. No AI was used."
      : `${result.sentences.length} of ${result.total} sentences, chosen by LexRank${contributions.length ? `, plus ${contributions.length} that state contributions` : ""}. Quoted word for word; no AI was used.`,
  };
}

/** Stream a summary of `text`; onText receives the full text so far. */
/**
 * Stream Claude's summary of a passage, or with `task: "explain"` its explanation of it.
 * `context` is the text around the selection (used for explanations).
 */
/** Read a streamed plain-text reply, calling `onText` with everything so far. */
async function readTextStream(res, onText) {
  if (!res.ok) await json(res);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let all = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    all += decoder.decode(value, { stream: true });
    onText(all);
  }
  const failure = all.match(/\n\n\[error\] (.+)$/s);
  if (failure) {
    const err = new Error(failure[1]);
    err.partial = all.slice(0, failure.index);
    throw err;
  }
  return all;
}

export async function streamSummary({ text, paperTitle, task, context, equation }, onText, signal) {
  return readTextStream(await post("/api/summarize", { text, paperTitle, task, context, equation }, signal), onText);
}

/**
 * Ask about a highlighted passage. `messages` is the whole chat so far, ending with
 * the new question: [{role: "user" | "assistant", text}].
 */
export async function streamChat({ passage, context, paperTitle, messages }, onText, signal) {
  return readTextStream(await post("/api/chat", { passage, context, paperTitle, messages }, signal), onText);
}

/** Define a highlighted term: {text, source, title?, url?}. */
export const defineTerm = (body, signal) => post("/api/define", body, signal).then(json);

/**
 * Explain a concept and list related papers. The server answers in two parts;
 * onEvent is called for each ({type: "explanation" | "papers" | "error", ...}).
 */
export async function streamConcept(body, onEvent, signal) {
  const res = await post("/api/concept", body, signal);
  if (!res.ok) await json(res);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
}

const topicCache = new Map();
/** Claude's title and one-line summary for each citing paragraph of a section. */
export function getTopics({ paperTitle, section, paragraphs }) {
  const body = { paperTitle, section, paragraphs };
  return memo(topicCache, JSON.stringify(body), () => post("/api/topics", body).then(json));
}

// ---------------------------------------------------------------- authors

const authors = new Map();
/** Who an author is: {found, id, name, current, previous, topics, stats, links, tracked, ...}. */
export function lookupAuthor(body) {
  return memo(authors, JSON.stringify(body), () => post("/api/author", body).then(json));
}

/** A tracked author's papers: sort is "recent" or "cited". */
export const authorPapers = (id, sort = "recent") => fetch(`/api/author/papers?id=${encodeURIComponent(id)}&sort=${sort}`).then(json);

/** Add an author to the track list; resolves to the updated history. */
export const trackAuthor = (profile) => post("/api/history", { type: "author", profile }).then(json);

// ---------------------------------------------------------------- projects

/**
 * Change the projects: {action: "create" | "rename" | "delete" | "add" | "remove", ...}.
 * Resolves to the updated history (which includes `projects`).
 */
export const projectAction = (body) => post("/api/projects", body).then(json);

/** The notes sidebar's saved tree. */
export const getNotes = () => fetch("/api/notes").then(json);
/** One change to the notes: {action: "add" | "update" | "remove" | "collapse" | "collapseAll" | "clear", ...}. */
export const noteAction = (body) => post("/api/notes", body).then(json);

/** Your papers and how they relate: {nodes, edges, projects}. */
export const getGraph = () => fetch("/api/graph").then(json);

/** Change settings, e.g. {maxPapers: 250}. Resolves to the updated history. */
export const saveSettings = (settings) => post("/api/settings", settings).then(json);

// ---------------------------------------------------------------- history

export const getHistory = () => fetch("/api/history").then(json);

/** Add to the history. Never throws: history must not get in the way of reading. */
export function recordHistory(entry) {
  post("/api/history", entry).catch(() => {});
}

/** Remove one entry ("search" / "paper" with an id) or a whole list ("searches" / "papers"). */
export function removeHistory(what, id) {
  const query = `what=${encodeURIComponent(what)}${id ? `&id=${encodeURIComponent(id)}` : ""}`;
  return fetch(`/api/history?${query}`, { method: "DELETE" }).then(json);
}
