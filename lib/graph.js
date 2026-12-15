// The paper web: which of your papers relate to which.
//
// Nodes are the papers in your bank: the summaries index, recent searches,
// projects, and every paper you have opened. Links come from two things the app
// already knows, with no extra lookups:
//   cites   — a paper you opened lists another of your papers in its references,
//             or you hovered that citation while reading it
//   author  — two papers share an author

import { guessTitle } from "../public/js/citation.js";

const strip = (html) =>
  (html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();

export const titleKey = (title) => (title || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Read a paper's own title and the titles in its reference list from its HTML edition.
 * @returns {{title: string, refs: string[]}}
 */
export function extractReferences(html) {
  // The <title> tag is the plain title; ar5iv prefixes it with "[1706.03762] ".
  const title = strip(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]).replace(/^\[[^\]]+\]\s*/, "");
  const refs = [];
  for (const [, body] of html.matchAll(/<li[^>]*class="[^"]*ltx_bibitem[^"]*"[^>]*>([\s\S]*?)<\/li>/g)) {
    const withoutTag = body.replace(/<span[^>]*class="[^"]*ltx_tag[^"]*"[^>]*>[\s\S]*?<\/span>/, " ");
    // LaTeXML splits an entry into blocks: authors / title / venue.
    const blocks = withoutTag.split(/<span[^>]*class="[^"]*ltx_bibblock[^"]*"[^>]*>/).slice(1).map(strip).filter(Boolean);
    const guess = guessTitle(strip(withoutTag), blocks);
    if (guess) refs.push(guess);
  }
  return { title, refs };
}

const personKey = (name) => {
  const words = (name || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().match(/[a-z]+/g) || [];
  // Full names only: "J. Smith" would tie together everyone called Smith.
  return words.length >= 2 && words[0].length > 1 ? `${words[0]} ${words.at(-1)}` : null;
};

/**
 * @param {object} state  the history state (papers, searches, projects, refs)
 * @returns {{nodes: object[], edges: object[], projects: object[]}}
 */
export function buildGraph(state) {
  const nodes = new Map();
  const node = (title, fields = {}) => {
    const id = titleKey(title);
    if (!id) return null;
    let n = nodes.get(id);
    if (!n) {
      n = { id, title, nickname: "", authors: [], year: null, url: "", summary: "", projects: [], opened: false };
      nodes.set(id, n);
    }
    for (const [key, value] of Object.entries(fields)) {
      if (value == null || value === "" || (Array.isArray(value) && !value.length)) continue;
      if (key === "opened") n.opened = n.opened || value;
      else if (!n[key] || (Array.isArray(n[key]) && !n[key].length)) n[key] = value;
    }
    return n;
  };

  for (const p of state.papers || []) {
    node(p.title, { nickname: p.nickname, authors: p.authors, year: p.year, url: p.openUrl || p.webUrl, summary: (p.summary || "").slice(0, 400), arxivId: p.arxivId });
  }
  for (const s of state.searches || []) node(s.title, { url: s.url, opened: true });
  for (const r of state.refs || []) node(r.title, { url: r.url, arxivId: r.arxivId, opened: true });
  for (const project of state.projects || []) {
    for (const p of project.papers || []) {
      const n = node(p.title, { nickname: p.nickname, authors: p.authors, year: p.year, url: p.url, arxivId: p.arxivId });
      if (n && !n.projects.includes(project.id)) n.projects.push(project.id);
    }
  }

  const edges = new Map();
  const link = (source, target, kind) => {
    if (!source || !target || source === target || !nodes.has(source) || !nodes.has(target)) return;
    // One link per pair; a citation outranks a shared author.
    const pair = [source, target].sort().join("\u0000");
    const existing = edges.get(pair);
    if (existing && (existing.kind === "cites" || kind === "author")) return;
    edges.set(pair, { source, target, kind });
  };

  // A paper you opened cites every one of your papers found in its reference list.
  for (const r of state.refs || []) {
    const from = titleKey(r.title);
    for (const key of r.refKeys || []) link(from, key, "cites");
  }
  // A citation you hovered: the paper you were reading cites the one on the card.
  for (const p of state.papers || []) {
    for (const citing of p.citedIn || []) link(titleKey(citing), titleKey(p.title), "cites");
  }
  // Shared authors. Skip names attached to a great many papers, which would tie everything together.
  const byPerson = new Map();
  for (const n of nodes.values()) {
    for (const name of n.authors || []) {
      const key = personKey(name);
      if (key) byPerson.set(key, [...(byPerson.get(key) || []), n.id]);
    }
  }
  for (const ids of byPerson.values()) {
    const unique = [...new Set(ids)];
    if (unique.length < 2 || unique.length > 8) continue;
    for (let i = 0; i < unique.length; i++) for (let j = i + 1; j < unique.length; j++) link(unique[i], unique[j], "author");
  }

  return {
    nodes: [...nodes.values()].map((n) => ({ ...n, authors: (n.authors || []).slice(0, 4) })),
    edges: [...edges.values()],
    projects: (state.projects || []).map((p) => ({ id: p.id, name: p.name })),
  };
}
