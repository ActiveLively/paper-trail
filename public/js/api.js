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

const papers = new Map();
export const getPaper = (url) => memo(papers, url, () => fetch(`/api/paper?url=${encodeURIComponent(url)}`).then(json));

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

/** Key sentences of `text`, picked without AI: {sentences, total, method}. */
export const extractSummary = ({ text }, signal) => post("/api/extract", { text }, signal).then(json);

/** Stream a summary of `text`; onText receives the full text so far. */
export async function streamSummary({ text, paperTitle }, onText, signal) {
  const res = await post("/api/summarize", { text, paperTitle }, signal);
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
