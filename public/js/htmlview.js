// A paper rendered from HTML (arXiv's HTML edition, ar5iv, or any web page).
//
// The page is parsed and cleaned here, then shown in an iframe so its styles
// can't collide with the app's. Scripts never run: they are removed, and the
// iframe carries a Content-Security-Policy that blocks them anyway.

import { h, squish, truncate, clipStart, clipEnd, composeAround } from "./util.js";
import { guessTitle, stripLabel } from "./citation.js";

const CSP = "default-src 'none'; img-src * data: blob:; media-src *; style-src * 'unsafe-inline'; font-src * data:";

const READER_CSS = `
  html { scroll-padding-top: 18px; }
  body { box-sizing: border-box !important; width: auto !important; margin: 0 auto !important;
         padding: 26px clamp(16px, 5vw, 40px) 120px !important; max-width: 54rem !important; min-width: 0 !important;
         background: #fff !important; color: #1b1b1b; overflow-wrap: break-word; }
  table { max-width: 100%; }
  figure, .ltx_table, pre { overflow-x: auto; }
  .ltx_contact { white-space: normal !important; overflow-wrap: anywhere; }
  img, svg, video { max-width: 100%; height: auto; }
  a { cursor: pointer; border-radius: 3px; }
  a:hover { background: #fdf0c4; }
  ::selection { background: #fbdf85; }
  .pt-flash { animation: pt-flash 1.8s ease-out; }
  @keyframes pt-flash { 0%, 35% { background: #fbe69b; box-shadow: 0 0 0 5px #fbe69b; } 100% { background: transparent; box-shadow: 0 0 0 5px transparent; } }
  /* arXiv / ar5iv page chrome that survives cleaning */
  .ltx_page_main, .ltx_page_content { display: block !important; margin: 0 !important; padding: 0 !important; max-width: none !important; width: auto !important; }
  .ltx_document { margin: 0 !important; padding: 0 !important; max-width: none !important; }
  .ltx_role_affiliationtext, .ltx_dates { font-size: 0.85em; }
`;

const absolutize = (value, base) => {
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
};

/**
 * Clean a fetched page and build the document the iframe will show.
 * @returns {{srcdoc: string, head: string, title: string}}
 */
export function prepareHtml(paper) {
  const doc = new DOMParser().parseFromString(paper.html, "text/html");
  const base = doc.querySelector("base[href]") ? absolutize(doc.querySelector("base[href]").getAttribute("href"), paper.url) : paper.url;

  // The title heading can carry footnote marks and their text; read it without them.
  const heading = doc.querySelector(".ltx_title_document")?.cloneNode(true);
  heading?.querySelectorAll(".ltx_note, sup").forEach((n) => n.remove());
  const title = squish(
    heading?.textContent ||
    doc.querySelector('meta[name="citation_title"]')?.getAttribute("content") ||
    doc.querySelector('meta[property="og:title"]')?.getAttribute("content") ||
    doc.title ||
    doc.querySelector("h1")?.textContent,
  );

  doc.querySelectorAll("script, noscript, iframe, frame, object, embed, base, form, dialog, template, button, input, select, textarea, meta, link:not([rel~='stylesheet'])").forEach((n) => n.remove());

  // arXiv and ar5iv wrap the paper in site navigation; keep just the paper.
  const article = doc.querySelector("article.ltx_document") || doc.querySelector(".ltx_page_main");
  if (article) {
    doc.body.replaceChildren(article);
    doc.body.removeAttribute("class");
    article.querySelectorAll(".ltx_page_footer, .ltx_page_logo, .ltx_page_navbar, nav.ltx_TOC").forEach((n) => n.remove());
  } else {
    // Other sites: if one <article>/<main> holds most of the page's text, show
    // only that and leave the site's menus and sidebars behind.
    const total = doc.body.textContent.length;
    const main = [...doc.querySelectorAll("article, main, [role='main']")].sort((a, b) => b.textContent.length - a.textContent.length)[0];
    if (main && main.textContent.length >= total * 0.5) {
      doc.body.replaceChildren(main);
      doc.body.removeAttribute("class");
    }
  }

  for (const el of doc.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on") || name === "target" || name === "ping") el.removeAttribute(attr.name);
      else if (/^(javascript|vbscript|data:text\/html)/i.test(value) && ["href", "src", "xlink:href", "action", "formaction"].includes(name)) el.removeAttribute(attr.name);
      else if ((name === "href" || name === "xlink:href") && !value.startsWith("#")) el.setAttribute(attr.name, absolutize(value, base));
      else if (name === "src" || name === "poster") el.setAttribute(attr.name, absolutize(value, base));
      else if (name === "srcset") {
        el.setAttribute("srcset", value.split(",").map((part) => {
          const [url, ...rest] = part.trim().split(/\s+/);
          return [absolutize(url, base), ...rest].join(" ");
        }).join(", "));
      }
    }
    // Lazy-loaded images never load without the site's scripts.
    if (el.tagName === "IMG" && !el.getAttribute("src")) {
      const lazy = el.getAttribute("data-src") || el.getAttribute("data-original") || el.getAttribute("data-lazy-src");
      if (lazy) el.setAttribute("src", absolutize(lazy, base));
    }
  }

  const styles = [...doc.querySelectorAll("link[rel~='stylesheet'], style")].map((n) => n.outerHTML).join("\n");
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">${styles}<style>${READER_CSS}</style>`;
  const bodyAttrs = doc.body.className ? ` class="${doc.body.className.replace(/"/g, "")}"` : "";
  const srcdoc = `<!doctype html><html lang="en"><head>${head}</head><body${bodyAttrs}>${doc.body.innerHTML}</body></html>`;
  return { srcdoc, head, title };
}

// ---------------------------------------------------------------- reading links

const BIB_ENTRY = [
  ".ltx_bibitem", "[role='doc-biblioentry']", ".csl-entry", ".c-article-references__item", ".references li", ".reference",
  "li[id^='bib' i]", "li[id^='ref' i]", "li[id^='cite' i]", "li[id^='CR' i]", "li[id*='-ref-' i]",
  "div[id^='bib' i]", "div[id^='ref-' i]", "p[id^='ref-' i]",
].join(", ");

function bibEntryFor(target) {
  const entry = target.closest(BIB_ENTRY);
  if (!entry) return null;
  const length = squish(entry.textContent).length;
  return length >= 15 && length <= 2500 ? entry : null;
}

/** The text around a link, for telling Claude why the paper is being cited. */
function contextAround(a) {
  const block = a.closest("p, li, td, figcaption, div");
  if (!block) return "";
  const range = a.ownerDocument.createRange();
  range.setStart(block, 0);
  range.setEndBefore(a);
  const before = squish(range.toString()).slice(-260);
  range.setStartAfter(a);
  range.setEnd(block, block.childNodes.length);
  const after = squish(range.toString()).slice(0, 140);
  return `${before} [THIS CITATION] ${after}`;
}

const INTERNAL_KINDS = [
  ["figure.ltx_table, .ltx_table", "Table"],
  ["figure, .ltx_figure, .figure", "Figure"],
  [".ltx_equation, .ltx_equationgroup, .ltx_eqn_row, .ltx_eqn_table, .equation", "Equation"],
  [".ltx_note, .footnote, [role='doc-footnote']", "Footnote"],
  [".ltx_theorem, .ltx_proof", "Statement"],
  [".ltx_float, .ltx_listing", "Listing"],
  ["section, .ltx_section, .ltx_subsection, .ltx_appendix, .ltx_paragraph", "Section"],
];

/** Text of a selection with math as TeX and block breaks preserved. */
function selectionText(range) {
  const frag = range.cloneContents();
  frag.querySelectorAll("math").forEach((m) => m.replaceWith(` $${m.getAttribute("alttext") || m.textContent}$ `));
  frag.querySelectorAll("annotation, annotation-xml, .ltx_tag_note, style").forEach((n) => n.remove());
  frag.querySelectorAll("p, div, li, tr, h1, h2, h3, h4, h5, h6, figcaption, br, section").forEach((n) => n.append("\n"));
  return frag.textContent.replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

/** The furthest node on one side of `from` that is needed to cover `want` characters of text. */
function reach(from, side, want) {
  const body = from.ownerDocument.body;
  let edge = null;
  let got = 0;
  for (let node = from; node && node !== body && got < want; node = node.parentNode) {
    for (let sib = node[side]; sib && got < want; sib = sib[side]) {
      got += sib.textContent.length;
      edge = sib;
    }
  }
  return edge;
}

/** The text just before and just after a selection, math as TeX. */
function textAround(range, beforeMax = 1600, afterMax = 1200) {
  const doc = range.startContainer.ownerDocument;
  const { startContainer, startOffset, endContainer, endOffset } = range;
  // MathML carries its TeX twice (drawn and as an annotation), so ask for more than is kept.
  const first = reach(startContainer, "previousSibling", beforeMax * 2);
  const last = reach(endContainer, "nextSibling", afterMax * 2);
  const before = doc.createRange();
  if (first) before.setStartBefore(first);
  else before.setStart(startContainer, 0);
  before.setEnd(startContainer, startOffset);
  const after = doc.createRange();
  after.setStart(endContainer, endOffset);
  if (last) after.setEndAfter(last);
  else after.setEnd(endContainer, endContainer.nodeType === 3 ? endContainer.length : endContainer.childNodes.length);
  return { before: clipStart(selectionText(before), beforeMax), after: clipEnd(selectionText(after), afterMax) };
}

/** TeX with spacing and styling removed, so two spellings of one symbol compare equal. */
const bareTex = (tex) => String(tex || "").replace(/\\(displaystyle|textstyle|scriptstyle|left|right|[,;:! ])/g, "").replace(/\s+/g, "");

const GREEK = /^\\(alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega|ell)$/;

/** Whether `symbol` appears in a formula as a symbol of its own (not as part of a longer name). */
function formulaUses(formula, symbol) {
  for (let i = formula.indexOf(symbol); i >= 0; i = formula.indexOf(symbol, i + 1)) {
    const prev = formula[i - 1] || "";
    const next = formula[i + symbol.length] || "";
    if (/^[A-Za-z]/.test(symbol) && /[A-Za-z\\]/.test(prev)) continue; // inside a word or a command
    if (/[A-Za-z]$/.test(symbol) && /[A-Za-z]/.test(next)) continue;
    if (next === "_") continue; // x_i is a different variable from x
    return true;
  }
  return false;
}

/** Sentences of a block of text; abbreviations such as "i.e." and "Fig." do not end one. */
function sentencesOf(text) {
  const out = [];
  for (const piece of text.split(/(?<=[.!?])\s+(?=[\p{Lu}$\\(\[])/u)) {
    if (out.length && /\b(e\.g|i\.e|Fig|Figs|Eq|Eqs|Sec|Tab|et al|resp|cf|vs|w\.r\.t)\.$/.test(out[out.length - 1])) out[out.length - 1] += ` ${piece}`;
    else out.push(piece);
  }
  return out;
}

const DEFINING = /\b(where|denot(e|es|ed|ing)|let|is the|are the|be the|is a|are a|represents?|defined? (as|by|to)|refers? to|stands? for|dimension(s|ality)?|number of|we (use|write|call|set)|called|namely|given by|corresponds? to|size)\b/i;

/**
 * Sentences from elsewhere in the paper that mention the symbols of the selected math,
 * preferring the one that defines each symbol ("where $d_k$ is the dimension of ...").
 * Papers usually define a variable once, often sections before the equation that uses it.
 * @param shown  text the AI is already given; sentences inside it are not repeated
 */
function symbolMentions(range, shown) {
  const doc = range.startContainer.ownerDocument;
  const common = range.commonAncestorContainer;
  const within = (common.nodeType === 1 ? common : common.parentElement)?.closest("math");
  const all = [...doc.querySelectorAll("math")];
  const selected = within ? [within] : all.filter((m) => range.intersectsNode(m));
  const formula = selected.map((m) => bareTex(m.getAttribute("alttext"))).join(" ");
  if (!formula) return [];

  // Short formulas elsewhere in the paper that name a symbol of the selected one, in reading order:
  // the symbol on its own, or being given a value or a type ("d = 512", "\bar\alpha_t := ...", "x \in R^n").
  const ASSIGN = /=|:=|\\(coloneqq|coloneq|triangleq|doteq|equiv|leftarrow|gets|in|sim|subset|subseteq)(?![A-Za-z])/;
  const NOT_PROSE = ".ltx_bibliography, .ltx_bibitem, [role='doc-bibliography'], .ltx_tabular, figure.ltx_table, table:not(.ltx_equation):not(.ltx_equationgroup):not(.ltx_eqn_table)";
  const chosen = new Set(selected);
  const mentions = new Map();
  for (const m of all) {
    if (chosen.has(m)) continue;
    const tex = bareTex(m.getAttribute("alttext"));
    if (!tex || tex.length > 160) continue;
    let cut = tex.search(ASSIGN);
    // An "=" inside braces (the i=1 of a sum) is not the formula being given a value.
    if (cut > 0 && tex.slice(0, cut).split("{").length !== tex.slice(0, cut).split("}").length) cut = -1;
    if (cut < 0 && tex.length > 90) continue;
    const symbol = cut > 0 ? tex.slice(0, cut) : tex;
    if (symbol.length > 40 || !/[A-Za-z]/.test(symbol)) continue;
    if (/^\\[A-Za-z]+$/.test(symbol) && !GREEK.test(symbol)) continue; // an operator such as \times
    let places = mentions.get(symbol);
    if (!places) {
      if (mentions.size >= 16 || !formulaUses(formula, symbol) || m.closest(NOT_PROSE)) continue;
      mentions.set(symbol, (places = []));
    } else if (m.closest(NOT_PROSE)) {
      continue;
    }
    if (cut > 0 || places.length < 8) places.push({ m, tex, assigned: cut > 0 });
  }

  const blockText = new Map();
  const textOf = (block) => {
    if (!blockText.has(block)) {
      const r = doc.createRange();
      r.selectNodeContents(block);
      blockText.set(block, selectionText(r));
    }
    return blockText.get(block);
  };
  const already = bareTex(shown);
  const picked = [];
  for (const places of mentions.values()) {
    // Best first: the symbol being assigned, then a sentence worded as a definition, then its first use.
    let best = null;
    for (const { m, tex, assigned } of places) {
      const block = m.closest("p, li, figcaption, td, dd, blockquote, div");
      if (!block) continue;
      const sentence = sentencesOf(textOf(block)).find((line) => bareTex(line).includes(`$${tex}$`));
      if (!sentence || sentence.length < 12 || sentence.length > 700) continue; // too long to be a sentence
      const rank = assigned ? 2 : DEFINING.test(sentence) ? 1 : 0;
      if (!best || rank > best.rank) best = { sentence, rank };
      if (rank === 2) break;
    }
    if (!best || already.includes(bareTex(best.sentence)) || picked.includes(best.sentence)) continue;
    picked.push(best.sentence);
    if (picked.length >= 8) break;
  }
  return picked.map((s) => truncate(s.replace(/\s*\n\s*/g, " "), 320));
}

export class HtmlView {
  /**
   * @param prepared from prepareHtml()
   * @param hooks    interaction callbacks from the app
   */
  constructor(prepared, hooks) {
    this.prepared = prepared;
    this.hooks = hooks;
    this.frame = h("iframe", { title: prepared.title || "Paper" });
    this.el = h("div", { class: "view" }, this.frame);
    this.ready = new Promise((resolve) => {
      this.frame.addEventListener("load", () => {
        this.#attach();
        // Highlights asked for before the page finished loading.
        if (this.noteHighlights) this.setHighlights(this.noteHighlights);
        resolve();
      }, { once: true });
    });
    this.frame.srcdoc = prepared.srcdoc;
  }

  get doc() { return this.frame.contentDocument; }
  get win() { return this.frame.contentWindow; }

  /** Convert a rectangle inside the iframe to app-window coordinates. */
  #toTop(rect) {
    const f = this.frame.getBoundingClientRect();
    return new DOMRect(rect.left + f.left, rect.top + f.top, rect.width, rect.height);
  }

  /** The part of a (possibly line-wrapped) link under the pointer. */
  #rectFn(a, x, y) {
    const pick = () => {
      const rects = [...a.getClientRects()];
      return rects.find((r) => x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) || rects[0] || a.getBoundingClientRect();
    };
    // Remember which fragment was hit, then track it as the page moves.
    const index = Math.max(0, [...a.getClientRects()].indexOf(pick()));
    return () => this.#toTop(a.getClientRects()[index] || a.getBoundingClientRect());
  }

  #attach() {
    const doc = this.doc;
    const linkOf = (e) => e.target.closest?.("a[href]");
    let hovered = null;

    doc.addEventListener("mouseover", (e) => {
      const a = linkOf(e);
      if (!a || a === hovered || e.buttons) return; // e.buttons: a selection is being dragged
      hovered = a;
      this.hooks.linkEnter(this, a, this.#rectFn(a, e.clientX, e.clientY), () => this.#describe(a));
    });
    doc.addEventListener("mouseout", (e) => {
      if (!hovered || hovered.contains(e.relatedTarget)) return;
      this.hooks.linkLeave(this, hovered);
      hovered = null;
    });
    doc.addEventListener("click", (e) => {
      const a = linkOf(e);
      if (!a) {
        // A click (not the end of a drag-select) on a tinted passage opens that highlight's menu.
        const hit = this.win.getSelection()?.isCollapsed ? this.#passageAt(e.clientX, e.clientY) : null;
        if (hit) this.hooks.passageClicked(this, hit.id, () => this.#toTop(hit.range.getClientRects()[hit.index] || hit.range.getBoundingClientRect()));
        return;
      }
      e.preventDefault();
      this.hooks.linkClick(this, a, this.#rectFn(a, e.clientX, e.clientY), () => this.#describe(a));
    });
    doc.addEventListener("pointerdown", (e) => {
      if (!linkOf(e)) this.hooks.pressed(this);
    });
    doc.addEventListener("keydown", (e) => (e.key === "Escape" ? this.hooks.escape() : this.hooks.key(e)));
    this.win.addEventListener("scroll", () => this.hooks.scrolled(this), { passive: true });
    // A file dragged over the paper would otherwise replace it. Pass it to the app instead.
    const carriesFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    doc.addEventListener("dragover", (e) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      this.hooks.fileDrag(true);
    });
    doc.addEventListener("dragleave", (e) => carriesFiles(e) && !e.relatedTarget && this.hooks.fileDrag(false));
    doc.addEventListener("drop", (e) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      this.hooks.fileDrag(false);
      this.hooks.filesDropped([...e.dataTransfer.files]);
    });
    // A trackpad pinch (and Ctrl/Cmd + scroll) arrives as a wheel event with a modifier.
    // Zoom this paper instead of letting the browser zoom the whole app.
    doc.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      this.hooks.zoomBy(this, Math.exp(-e.deltaY * 0.01), { x: e.clientX, y: e.clientY });
    }, { passive: false });

    const reportSelection = () => {
      const sel = this.win.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return this.hooks.selection(this, null);
      const range = sel.getRangeAt(0);
      const text = selectionText(range);
      if (text.length < 2) return this.hooks.selection(this, null);
      const block = (range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement)?.closest("p, li, td, figcaption, div");
      // For explaining the selection: the text on either side, and where its symbols are defined.
      const near = textAround(range);
      this.hooks.selection(this, {
        text,
        // For looking up a highlighted term: where it appears, and what the paper is about.
        context: squish(block?.textContent).slice(0, 500),
        around: composeAround({ ...near, elsewhere: text.length <= 3000 ? symbolMentions(range, `${near.before} ${text} ${near.after}`) : [] }),
        about: squish(doc.querySelector(".ltx_abstract, #abstract, .abstract, [class*='abstract' i]")?.textContent).slice(0, 600),
        // Where the selection is, so a note made from it can highlight the passage later.
        anchor: { kind: "html", start: this.#locate(range.startContainer, range.startOffset), end: this.#locate(range.endContainer, range.endOffset) },
        // Selected inside the paper's list of authors, so a name here is certainly a person.
        inAuthors: Boolean((range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement)?.closest(".ltx_authors, .ltx_creator, .ltx_personname, .authors, .author, [class*='author' i]")),
        rectFn: () => {
          const rects = sel.rangeCount ? sel.getRangeAt(0).getClientRects() : [];
          const last = rects[rects.length - 1];
          return last ? this.#toTop(last) : null;
        },
        clear: () => sel.removeAllRanges(),
      });
    };
    doc.addEventListener("mouseup", () => setTimeout(reportSelection, 0));
    doc.addEventListener("keyup", (e) => e.shiftKey && reportSelection());
    doc.addEventListener("selectionchange", () => {
      if (this.win.getSelection()?.isCollapsed) this.hooks.selection(this, null);
    });
  }

  #targetOf(a) {
    const raw = a.getAttribute("href") || "";
    if (!raw.startsWith("#") || raw.length < 2) return null;
    let id = raw.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch { /* keep as written */ }
    return this.doc.getElementById(id) || this.doc.querySelector(`a[name="${CSS.escape(id)}"]`);
  }

  /** Work out what a link points at. Returns null for links that go nowhere. */
  #describe(a) {
    const raw = a.getAttribute("href") || "";
    const text = squish(a.textContent);

    if (raw.startsWith("#")) {
      const target = this.#targetOf(a);
      if (!target) return null;
      const entry = bibEntryFor(target);
      if (entry) return this.#describeCitation(a, entry, text);
      return this.#describeInternal(a, target, text);
    }
    if (/^https?:\/\//i.test(raw)) return { type: "external", url: a.href, text };
    return null;
  }

  #describeCitation(a, entry, text) {
    const clone = entry.cloneNode(true);
    clone.querySelectorAll("style, link, .mw-cite-backlink, .c-article-references__links, .ref-links, sup, annotation").forEach((n) => n.remove());
    const tag = squish(clone.querySelector(".ltx_tag_bibitem, .ltx_tag, .label")?.textContent);
    clone.querySelectorAll(".ltx_tag").forEach((n) => n.remove());
    const citation = stripLabel(clone.textContent);
    const blocks = [...clone.querySelectorAll(".ltx_bibblock")].map((b) => squish(b.textContent)).filter(Boolean);
    const urls = [...entry.querySelectorAll("a[href^='http']")]
      .map((link) => link.href)
      .filter((u) => !/scholar\.google|google\.com\/scholar|scholar_lookup|\/servlet\/linkout|pubmed\.ncbi|worldcat/i.test(u));
    return {
      type: "citation",
      label: tag || (/^\d+$/.test(text) ? `[${text}]` : text),
      citation,
      titleGuess: guessTitle(citation, blocks),
      urls,
      context: contextAround(a),
      jump: () => this.jumpTo(entry),
      locator: entry.id || null,
    };
  }

  #describeInternal(a, target, text) {
    let kind = "In this paper";
    let subject = target;
    for (const [selector, name] of INTERNAL_KINDS) {
      const match = target.closest(selector);
      // Only climb to a container that this anchor actually labels.
      if (match && (match === target || match.id === target.id || !match.id || target.id.startsWith(match.id))) {
        kind = name;
        subject = match;
        break;
      }
    }

    let label = "";
    let html;
    if (kind === "Section") {
      const heading = subject.querySelector("h1, h2, h3, h4, h5, h6, .ltx_title");
      label = squish(heading?.textContent);
      // A heading plus the first couple of paragraphs is enough to preview a section.
      const paras = [...subject.querySelectorAll("p, .ltx_para")].filter((p) => !p.querySelector("p")).slice(0, 2);
      html = paras.map((p) => p.outerHTML).join("");
    } else if (kind === "Equation") {
      const row = subject.closest("table") && subject.tagName !== "TABLE" ? subject.closest("table") : subject;
      html = row.outerHTML;
    } else {
      html = subject.outerHTML;
    }
    if (!label) label = kind === "In this paper" ? text : "";
    if (!squish(subject.textContent) && !subject.querySelector("img, svg, math")) return null;

    return {
      type: "internal",
      kind,
      label,
      preview: { head: this.prepared.head, html },
      jump: () => this.jumpTo(target),
      locator: target.id || null,
    };
  }

  // ------------------------------------------------------------ note highlights

  /** The tinted passage under a point of the page, if any: its note, its range, and which line of it. */
  #passageAt(x, y) {
    for (const [id, range] of this.noteRanges || []) {
      const index = [...range.getClientRects()].findIndex((r) => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1);
      if (index >= 0) return { id, range, index };
    }
    return null;
  }

  /**
   * A position in the text, as something that can be found again after a reload:
   * the nearest enclosing element that has an id, and how many characters into its text.
   */
  #locate(node, offset) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    const host = el?.closest("[id]") || this.doc.body;
    const range = this.doc.createRange();
    range.selectNodeContents(host);
    range.setEnd(node, offset);
    return { id: host === this.doc.body ? "" : host.id, at: range.toString().length };
  }

  #resolve(point) {
    const host = point?.id ? this.doc.getElementById(point.id) : this.doc.body;
    if (!host) return null;
    const walker = this.doc.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    let left = point.at;
    let last = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (left <= node.data.length) return { node, offset: left };
      left -= node.data.length;
      last = node;
    }
    return last ? { node: last, offset: last.data.length } : null;
  }

  /**
   * Colour the passages that notes were made from.
   * @param {{id: string, color: string, anchor: object}[]} list
   */
  setHighlights(list) {
    this.noteHighlights = list;
    const win = this.win;
    const doc = this.doc;
    if (!doc?.body || !win?.CSS?.highlights) return;
    for (const name of [...win.CSS.highlights.keys()]) if (name.startsWith("pt-note-")) win.CSS.highlights.delete(name);
    this.noteRanges = new Map();
    let css = "";
    const painted = new Map(); // one coat of colour per passage, however many notes it has
    list.forEach((item, i) => {
      const where = JSON.stringify(item.anchor);
      if (painted.has(where)) return this.noteRanges.set(item.id, painted.get(where));
      const start = this.#resolve(item.anchor.start);
      const end = this.#resolve(item.anchor.end);
      if (!start || !end) return;
      const range = doc.createRange();
      try {
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
      } catch {
        return;
      }
      if (range.collapsed) return;
      // The browser paints these without changing the page, so the paper's own markup is untouched.
      win.CSS.highlights.set(`pt-note-${i}`, new win.Highlight(range));
      css += `::highlight(pt-note-${i}) { background-color: ${item.color}; }\n`;
      this.noteRanges.set(item.id, range);
      painted.set(where, range);
    });
    let style = doc.getElementById("pt-note-highlights");
    if (!style) {
      style = doc.createElement("style");
      style.id = "pt-note-highlights";
      doc.head.append(style);
    }
    style.textContent = `${css}::highlight(pt-note-focus) { background-color: rgb(255 196 0 / 0.38); text-decoration: underline 2px #b7791f; }`;
  }

  /** Scroll to a note's passage and flash it. @returns {boolean} whether the passage was found */
  revealHighlight(id) {
    const range = this.noteRanges?.get(id);
    if (!range) return false;
    const rect = range.getBoundingClientRect();
    this.win.scrollBy(0, rect.top - this.win.innerHeight * 0.3);
    const focus = new this.win.Highlight(range);
    focus.priority = 10;
    this.win.CSS.highlights.set("pt-note-focus", focus);
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => this.win?.CSS.highlights.delete("pt-note-focus"), 1800);
    return true;
  }

  // ------------------------------------------------------------ citation map

  /**
   * How the paper uses its references: sections, the paragraphs in each that cite
   * other work, and the papers each paragraph cites. Read from the page structure.
   */
  citationMap() {
    const doc = this.doc;
    const headings = [...doc.querySelectorAll("h1, h2, .ltx_title_abstract, .ltx_title_section, .ltx_title_appendix")]
      .filter((hd) => !hd.matches(".ltx_title_document, .ltx_title_bibliography") && !hd.closest(".ltx_bibliography, .ltx_authors, nav"));
    // The section a paragraph belongs to is the last heading before it.
    const headingBefore = (el) => {
      let found = null;
      for (const hd of headings) {
        if (hd.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) found = hd;
        else break;
      }
      return found;
    };

    const sections = new Map(); // heading (or null) -> section
    const topics = new Map(); // paragraph element -> topic
    const allEntries = new Set();
    let totalCitations = 0;

    for (const a of doc.querySelectorAll("a[href^='#']")) {
      if (a.closest(BIB_ENTRY) || a.closest(".ltx_bibliography, .references, nav")) continue;
      const target = this.#targetOf(a);
      const entry = target && bibEntryFor(target);
      if (!entry) continue;
      const block = a.closest("p") || a.closest("li, figcaption, td, div");
      if (!block) continue;

      let topic = topics.get(block);
      if (!topic) {
        const heading = headingBefore(block);
        let section = sections.get(heading);
        if (!section) {
          section = { title: heading ? squish(heading.textContent) : "Before the first section", heading, topics: [], entries: new Set() };
          sections.set(heading, section);
        }
        topic = { el: block, links: [], cites: new Map(), section };
        topics.set(block, topic);
        section.topics.push(topic);
      }
      topic.links.push(a);
      totalCitations++;
      allEntries.add(entry);
      topic.section.entries.add(entry);
      if (!topic.cites.has(entry)) topic.cites.set(entry, { a, info: this.#describeCitation(a, entry, squish(a.textContent)) });
    }

    // Readable paragraph text, with a marker at each citation so its sentence can be found.
    const mark = (i) => `\u0001${i}\u0001`;
    const unmark = (s) => s.replace(/\u0001\d+\u0001/g, "");
    const sentenceSplit = /(?<=[.!?])\s+(?=[\u0001\p{Lu}(\[“"])/u;
    for (const topic of topics.values()) {
      const clone = topic.el.cloneNode(true);
      const originals = [...topic.el.querySelectorAll("a")];
      [...clone.querySelectorAll("a")].forEach((link, i) => {
        const at = topic.links.indexOf(originals[i]);
        if (at >= 0) link.before(mark(at));
      });
      clone.querySelectorAll("math").forEach((m) => m.replaceWith(` $${m.getAttribute("alttext") || ""}$ `));
      clone.querySelectorAll("annotation, annotation-xml, style, .ltx_note").forEach((n) => n.remove());
      const marked = squish(clone.textContent);
      const sentences = marked.split(sentenceSplit);
      const noMath = (s) => s.replace(/\$[^$]*\$/g, "…");

      topic.text = unmark(marked);
      topic.label = noMath(unmark(sentences[0] || marked));
      topic.cites = [...topic.cites.values()].map(({ a, info }) => {
        const sentence = sentences.find((s) => s.includes(mark(topic.links.indexOf(a)))) || "";
        return { info, sentence: truncate(noMath(unmark(sentence)), 260) };
      });
      delete topic.links;
      delete topic.section;
    }

    return {
      sections: [...sections.values()].map((s) => ({ title: s.title, heading: s.heading, topics: s.topics, papers: s.entries.size })),
      totalCitations,
      totalPapers: allEntries.size,
    };
  }

  // ------------------------------------------------------------ scrolling

  get scrollTop() { return this.win?.scrollY || 0; }
  set scrollTop(y) { this.win?.scrollTo(0, y); }

  /** Scroll to an element (or element id), flash it, and offer a way back. */
  jumpTo(target, { remember = true } = {}) {
    const el = typeof target === "string" ? this.doc.getElementById(target) : target;
    if (!el) return;
    const from = this.scrollTop;
    el.scrollIntoView({ block: "start", behavior: "auto" });
    this.win.scrollBy(0, -12);
    el.classList.remove("pt-flash");
    void el.offsetWidth;
    el.classList.add("pt-flash");
    if (remember && Math.abs(this.scrollTop - from) > 200) this.hooks.jumped(this, from);
  }

  /**
   * Magnify or shrink the paper inside this view only, the way zooming a page
   * does: the layout is frozen at its 100% width, so every line breaks where it
   * did before. Zoomed in, the page becomes wider than the pane and scrolls sideways.
   *
   * @param {number} z
   * @param {{x: number, y: number}} [anchor] the point (in this view) to zoom around:
   *   whatever is under it stays under it. Defaults to the middle of the view.
   */
  setZoom(z, anchor) {
    const doc = this.doc;
    if (!doc?.body) return;
    const root = doc.documentElement;
    const body = doc.body;
    const at = anchor || { x: this.win.innerWidth / 2, y: this.win.innerHeight / 2 };

    // Note what is under the anchor, and where within it, before anything moves.
    const target = doc.elementFromPoint(at.x, at.y) || body;
    const before = target.getBoundingClientRect();
    const fx = before.width ? (at.x - before.left) / before.width : 0;
    const fy = before.height ? (at.y - before.top) / before.height : 0;

    if (!root.style.zoom) this.widthAtFull = body.getBoundingClientRect().width;
    root.style.zoom = z === 1 ? "" : String(z);
    if (z !== 1 && this.widthAtFull) {
      body.style.setProperty("width", `${this.widthAtFull}px`, "important");
      body.style.setProperty("max-width", "none", "important");
    } else {
      body.style.removeProperty("width");
      body.style.removeProperty("max-width");
    }

    // Scroll so the same spot of the same element is back under the anchor.
    const after = target.getBoundingClientRect();
    this.win.scrollBy(after.left + fx * after.width - at.x, after.top + fy * after.height - at.y);
  }

  /** Scroll to a locator taken from a link in this document (an element id). */
  goTo(id) {
    this.jumpTo(id, { remember: false });
  }

  destroy() {
    this.el.remove();
  }
}
