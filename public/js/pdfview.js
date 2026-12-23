// A paper rendered from a PDF with pdf.js.
//
// PDFs made with LaTeX carry link annotations for citations, figures and
// sections. Each one points at a "destination" (a page and a position); to
// describe a link we read the text that sits at its destination.

import { h, squish, truncate, clipStart, clipEnd, composeAround } from "./util.js";
import { guessTitle, stripLabel } from "./citation.js";

const VENDOR = "/vendor/pdfjs";

let libsPromise;
function loadLibs() {
  libsPromise ??= (async () => {
    const pdfjsLib = await import(`${VENDOR}/build/pdf.mjs`);
    pdfjsLib.GlobalWorkerOptions.workerSrc = `${VENDOR}/build/pdf.worker.mjs`;
    globalThis.pdfjsLib = pdfjsLib; // the viewer module reads it from here
    const viewer = await import(`${VENDOR}/web/pdf_viewer.mjs`);
    return { pdfjsLib, viewer };
  })();
  return libsPromise;
}

// ---------------------------------------------------------------- document index

// hyperref names its destinations after what they label.
const NAME_KINDS = [
  [/^cite\./i, "citation"],
  [/^(sub)*section\*?\.|^chapter|^appendix|^part\.|^paragraph/i, "Section"],
  [/^(sub)?figure/i, "Figure"],
  [/^(sub)?table/i, "Table"],
  [/^equation|^AMS\./i, "Equation"],
  [/^H?footnote/i, "Footnote"],
  [/^(theorem|lemma|proposition|corollary|definition|remark|assumption|claim|example|thm|lem|prop|cor|defn?)\b/i, "Statement"],
  [/^algorithm|^ALC@|^lst(listing|number)/i, "Algorithm"],
  [/^page\./i, "Page"],
  [/^item\./i, "List item"],
];

const kindFromName = (name) => NAME_KINDS.find(([re]) => re.test(name))?.[1] || null;

function looksLikeReference(text) {
  const head = text.slice(0, 320);
  if (/^\s*(\[[^\]]{1,24}\]|\d{1,3}\.\s)/.test(head) && /\b(19|20)\d{2}\b/.test(head)) return true;
  return /\b(19|20)\d{2}\b/.test(head) && /^[\p{Lu}][\p{L}'’-]+(,| [\p{Lu}]\.| and | et al)/u.test(head);
}

class PdfIndex {
  constructor(pdf) {
    this.pdf = pdf;
    this.textCache = new Map();
    this.annotCache = new Map();
    this.destsPromise = null;
  }

  /** Text runs of a page in reading order, in PDF coordinates. */
  items(pageIndex) {
    if (!this.textCache.has(pageIndex)) {
      this.textCache.set(pageIndex, (async () => {
        const page = await this.pdf.getPage(pageIndex + 1);
        const content = await page.getTextContent();
        return content.items
          .filter((i) => typeof i.str === "string" && (i.str.trim() || i.hasEOL))
          .map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5], h: i.height || Math.abs(i.transform[3]) || 10, eol: Boolean(i.hasEOL) }));
      })());
    }
    return this.textCache.get(pageIndex);
  }

  annotations(pageNumber) {
    if (!this.annotCache.has(pageNumber)) {
      this.annotCache.set(pageNumber, (async () => {
        const page = await this.pdf.getPage(pageNumber);
        return new Map((await page.getAnnotations()).map((a) => [a.id, a]));
      })());
    }
    return this.annotCache.get(pageNumber);
  }

  static position(explicit) {
    const [, fit, ...args] = explicit;
    switch (fit?.name) {
      case "XYZ": return { x: args[0] ?? null, y: args[1] ?? null };
      case "FitH": case "FitBH": return { x: null, y: args[0] ?? null };
      case "FitV": case "FitBV": return { x: args[0] ?? null, y: null };
      case "FitR": return { x: args[0] ?? null, y: args[3] ?? null };
      default: return { x: null, y: null };
    }
  }

  /** Destination -> {pageIndex, x, y, ref}. */
  async resolve(dest) {
    const explicit = typeof dest === "string" ? await this.pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit[0] == null) return null;
    const ref = explicit[0];
    const pageIndex = typeof ref === "object" ? await this.pdf.getPageIndex(ref) : Number(ref);
    return { pageIndex, ref, ...PdfIndex.position(explicit) };
  }

  /** Positions of the other citation targets on the same page: where neighbouring entries start. */
  async neighbours(loc, name) {
    if (!name || typeof loc.ref !== "object") return [];
    this.destsPromise ??= this.pdf.getDestinations().catch(() => ({}));
    const all = (await this.destsPromise) || {};
    const prefix = name.slice(0, name.indexOf(".") + 1);
    const out = [];
    for (const [other, explicit] of Object.entries(all)) {
      if (other === name || !other.startsWith(prefix) || !Array.isArray(explicit)) continue;
      const ref = explicit[0];
      if (typeof ref !== "object" || ref?.num !== loc.ref.num || ref?.gen !== loc.ref.gen) continue;
      out.push(PdfIndex.position(explicit));
    }
    return out;
  }

  /** Index of the text run that starts at a destination. */
  static startIndex(items, { x, y }) {
    if (y == null) return 0;
    // Destinations sit at the top-left of what they label: the text starts just
    // below and just right of them. Look there first, so a line at the same
    // height in the other column isn't mistaken for it; then anywhere to the right.
    for (const near of [true, false]) {
      let best = -1;
      let bestScore = Infinity;
      for (let i = 0; i < items.length; i++) {
        const dy = y - items[i].y;
        if (dy < -3 || (near && dy > 40)) continue;
        const dx = x == null ? items[i].x : items[i].x - x;
        if (x != null && (dx < -8 || (near && dx > 45))) continue;
        const score = dy + 0.02 * dx;
        if (score < bestScore) {
          bestScore = score;
          best = i;
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  /** The text that begins at a destination. */
  async textAt(loc, { cap, stops = [] }) {
    const items = await this.items(loc.pageIndex);
    const start = PdfIndex.startIndex(items, loc);
    if (start < 0) return "";
    const stopAt = new Set(stops.map((s) => PdfIndex.startIndex(items, s)).filter((i) => i > start));

    let text = "";
    let prev = null;
    let lineGap = null;
    for (let i = start; i < items.length; i++) {
      const item = items[i];
      if (stopAt.has(i) || text.length > cap) break;
      if (prev) {
        const newLine = prev.eol || Math.abs(item.y - prev.y) > prev.h * 0.6;
        if (newLine) {
          const gap = prev.y - item.y;
          // Without known neighbours, fall back on layout: a new "[12]" label or a paragraph-sized gap ends the entry.
          if (!stopAt.size && i > start + 1) {
            if (/^\s*\[\d{1,3}\]/.test(item.str)) break;
            if (lineGap && gap > lineGap * 1.75) break;
          }
          if (gap > 0 && gap < 40) lineGap = lineGap ? Math.min(lineGap, gap) : gap;
          if (/[\p{L}]-$/u.test(text) && /^[\p{Ll}]/u.test(item.str)) text = text.slice(0, -1);
          else text += " ";
        }
      }
      text += item.str;
      prev = item;
    }
    return squish(text);
  }
}

/** Title from the PDF's metadata, or failing that the largest text on page one. */
async function findTitle(pdf, index) {
  try {
    const title = squish((await pdf.getMetadata())?.info?.Title);
    if (title.length >= 8 && !/\.(dvi|tex|docx?|pdf|indd)$|^microsoft word|^untitled|^paper\s*\d*$/i.test(title)) return title;
  } catch { /* fall through */ }
  // arXiv stamps its ID down the margin in large type; that is not the title.
  const items = (await index.items(0)).filter((i) => i.str.trim().length > 1 && !/^arXiv:\d/i.test(i.str.trim()));
  if (!items.length) return "";
  const biggest = Math.max(...items.map((i) => i.h));
  const title = squish(items.filter((i) => i.h >= biggest * 0.93).map((i) => i.str).join(" "));
  return title.length >= 6 && title.length <= 260 ? title : "";
}

/** Load a PDF once per pane; split views share the result. */
export async function loadPdf(paper) {
  const { pdfjsLib } = await loadLibs();
  const task = pdfjsLib.getDocument({
    url: paper.pdf,
    cMapUrl: `${VENDOR}/cmaps/`,
    standardFontDataUrl: `${VENDOR}/standard_fonts/`,
    wasmUrl: `${VENDOR}/wasm/`,
    iccUrl: `${VENDOR}/iccs/`,
  });
  const pdf = await task.promise;
  const index = new PdfIndex(pdf);
  return { pdf, index, title: await findTitle(pdf, index), destroy: () => task.destroy() };
}

// ---------------------------------------------------------------- view

export class PdfView {
  /**
   * @param loaded from loadPdf()
   * @param hooks  interaction callbacks from the app
   */
  constructor(loaded, hooks) {
    this.pdf = loaded.pdf;
    this.index = loaded.index;
    this.hooks = hooks;
    this.viewerEl = h("div", { class: "pdfViewer" });
    this.scroller = h("div", { class: "pdf-scroller", tabindex: "0" }, this.viewerEl);
    this.pageBadge = h("div", { class: "page-badge", "aria-live": "off" });
    this.el = h("div", { class: "view pdf" }, this.scroller, this.pageBadge);
    this.ready = new Promise((resolve) => (this.resolveReady = resolve));
    this.cleanup = [];
    this.zoom = 1;
  }

  /** Call once this.el is in the page: pdf.js needs to measure its container. */
  async start() {
    const { viewer: V } = await loadLibs();
    this.eventBus = new V.EventBus();
    this.linkService = new V.PDFLinkService({ eventBus: this.eventBus });
    this.viewer = new V.PDFViewer({
      container: this.scroller,
      viewer: this.viewerEl,
      eventBus: this.eventBus,
      linkService: this.linkService,
      textLayerMode: 1,
    });
    this.linkService.setViewer(this.viewer);
    const showPage = (n) => (this.pageBadge.textContent = `Page ${n} of ${this.pdf.numPages}`);
    this.eventBus.on("pagesinit", () => {
      this.#applyScale();
      showPage(1);
      this.resolveReady();
    });
    this.eventBus.on("pagechanging", (e) => showPage(e.pageNumber));
    // Pages draw their text as you reach them; colour note passages on each as it appears.
    this.eventBus.on("textlayerrendered", () => this.#applyHighlights());
    this.viewer.setDocument(this.pdf);
    this.linkService.setDocument(this.pdf, null);

    // Keep pages fitted to the pane as it is resized.
    let width = this.scroller.clientWidth;
    let timer = 0;
    const observer = new ResizeObserver(() => {
      if (Math.abs(this.scroller.clientWidth - width) < 4) return;
      width = this.scroller.clientWidth;
      clearTimeout(timer);
      timer = setTimeout(() => {
        // The pane changed width: work out "fits the width" afresh.
        this.baseScale = 0;
        this.#applyScale();
      }, 120);
    });
    observer.observe(this.scroller);
    this.cleanup.push(() => observer.disconnect());

    this.#attach();
    return this.ready;
  }

  #attach() {
    const root = this.scroller;
    const linkOf = (e) => e.target.closest?.(".annotationLayer a");
    const rectFn = (a) => () => a.getBoundingClientRect();
    let hovered = null;

    root.addEventListener("mouseover", (e) => {
      const a = linkOf(e);
      if (!a || a === hovered || e.buttons) return; // e.buttons: a selection is being dragged
      hovered = a;
      this.hooks.linkEnter(this, a, rectFn(a), () => this.#describe(a));
    });
    root.addEventListener("mouseout", (e) => {
      if (!hovered || hovered.contains(e.relatedTarget)) return;
      this.hooks.linkLeave(this, hovered);
      hovered = null;
    });
    // Capture phase, so pdf.js's own navigation on the link doesn't run first.
    root.addEventListener("click", (e) => {
      const a = linkOf(e);
      if (!a) return;
      e.preventDefault();
      e.stopPropagation();
      this.hooks.linkClick(this, a, rectFn(a), () => this.#describe(a));
    }, true);
    root.addEventListener("pointerdown", (e) => {
      if (!linkOf(e)) this.hooks.pressed(this);
    });
    // A click (not the end of a drag-select) on a tinted passage opens that highlight's menu.
    root.addEventListener("click", (e) => {
      if (linkOf(e) || !document.getSelection()?.isCollapsed) return;
      const hit = this.#passageAt(e.clientX, e.clientY);
      if (hit) this.hooks.passageClicked(this, hit.id, () => (hit.range.startContainer.isConnected && hit.range.getClientRects()[hit.index]) || null);
    });
    root.addEventListener("scroll", () => this.hooks.scrolled(this), { passive: true });
    // A trackpad pinch (and Ctrl/Cmd + scroll) arrives as a wheel event with a modifier.
    root.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      this.hooks.zoomBy(this, Math.exp(-e.deltaY * 0.01), { x: e.clientX, y: e.clientY });
    }, { passive: false });

    const reportSelection = () => {
      const sel = document.getSelection();
      const inside = sel && sel.rangeCount && !sel.isCollapsed && root.contains(sel.anchorNode);
      if (!inside) return this.hooks.selection(this, null);
      // Text-layer lines end in hard breaks; rejoin hyphenated words and lines.
      const text = sel.toString().replace(/([\p{L}])-\n(?=[\p{Ll}])/gu, "$1").replace(/\s*\n\s*/g, " ").trim();
      if (text.length < 2) return this.hooks.selection(this, null);
      const near = this.#textAround(sel.getRangeAt(0));
      this.hooks.selection(this, {
        text,
        // For looking up a highlighted term: where it appears.
        context: squish(`${near.before.slice(-300)} ${text} ${near.after.slice(0, 200)}`).slice(0, 600),
        // For explaining the selection: the text on either side says what its symbols mean.
        around: composeAround(near),
        // Where the selection is, so a note made from it can highlight the passage later.
        anchor: this.#anchorOf(sel.getRangeAt(0)),
        rectFn: () => {
          const rects = sel.rangeCount ? sel.getRangeAt(0).getClientRects() : [];
          return rects[rects.length - 1] || null;
        },
        clear: () => sel.removeAllRanges(),
      });
    };
    root.addEventListener("mouseup", () => setTimeout(reportSelection, 0));
    const onSelectionChange = () => {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed) this.hooks.selection(this, null);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    this.cleanup.push(() => document.removeEventListener("selectionchange", onSelectionChange));
  }

  async #describe(a) {
    const section = a.closest("section[data-annotation-id]");
    const pageNumber = Number(a.closest(".page")?.dataset.pageNumber);
    const annot = section && pageNumber ? (await this.index.annotations(pageNumber)).get(section.dataset.annotationId) : null;

    const href = a.getAttribute("href") || "";
    const url = annot?.url || annot?.unsafeUrl || (/^https?:\/\//i.test(href) ? href : null);
    if (url) return { type: "external", url, text: "" };

    const dest = annot?.dest;
    if (!dest) return null;
    const loc = await this.index.resolve(dest);
    if (!loc) return null;

    const name = typeof dest === "string" ? dest : "";
    let kind = kindFromName(name);
    const jump = () => {
      const from = this.scrollTop;
      this.goTo(dest);
      setTimeout(() => Math.abs(this.scrollTop - from) > 200 && this.hooks.jumped(this, from), 60);
    };

    if (kind === "Page") return { type: "internal", kind: "Page", label: `Page ${loc.pageIndex + 1}`, jump, locator: dest };

    const stops = kind === "citation" ? await this.index.neighbours(loc, name) : [];
    const raw = await this.index.textAt(loc, { cap: 900, stops });
    if (!kind) kind = looksLikeReference(raw) ? "citation" : "In this paper";

    if (kind === "citation") {
      const tag = raw.match(/^\[([^\]]{1,24})\]/)?.[0] || (raw.match(/^(\d{1,3})\.\s/) ? `[${raw.match(/^(\d{1,3})\./)[1]}]` : "");
      const citation = stripLabel(raw);
      return {
        type: "citation",
        label: tag,
        citation,
        titleGuess: guessTitle(citation),
        urls: citation.match(/https?:\/\/[^\s<>"]+/g)?.map((u) => u.replace(/[.,;)\]]+$/, "")) || [],
        context: "",
        jump,
        locator: dest,
      };
    }
    // Text inside a figure comes before its caption; start the preview at the caption.
    const caption = kind === "Figure" || kind === "Table" ? raw.search(/\b(Figure|Fig\.|Table)\s*\d+\s*[:.]/) : -1;
    return { type: "internal", kind, label: "", text: truncate(caption > 0 ? raw.slice(caption) : raw, 420), jump, locator: dest };
  }

  get scrollTop() { return this.scroller.scrollTop; }
  set scrollTop(y) { this.scroller.scrollTop = y; }

  // ------------------------------------------------------------ note highlights

  /** The tinted passage under a point of the window, if any: its note, its range, and which line of it. */
  #passageAt(x, y) {
    for (const [id, range] of this.noteRanges || []) {
      if (!range.startContainer.isConnected) continue; // that page's text is not on screen
      const index = [...range.getClientRects()].findIndex((r) => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1);
      if (index >= 0) return { id, range, index };
    }
    return null;
  }

  #textLayer(pageNumber) {
    return this.viewerEl.querySelector(`.page[data-page-number="${pageNumber}"] .textLayer`);
  }

  /** A selection as page numbers and character offsets into each page's text. */
  /**
   * The text just before and just after a selection, from the page's text layer and,
   * when the selection is near the top or bottom of its page, the neighbouring page.
   */
  #textAround(range, beforeMax = 1600, afterMax = 1200) {
    const layerOf = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest(".textLayer");
    const startLayer = layerOf(range.startContainer);
    const endLayer = layerOf(range.endContainer);
    if (!startLayer || !endLayer) return { before: "", after: "" };
    // Lines of the text layer are separated by <br>, which carries no text of its own.
    const read = (r) => {
      const frag = r.cloneContents();
      frag.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
      return frag.textContent.replace(/([\p{L}])-\n(?=[\p{Ll}])/gu, "$1").replace(/\s+/g, " ").trim();
    };
    const whole = (layer) => {
      if (!layer?.childNodes.length) return ""; // that page's text is not on screen
      const r = document.createRange();
      r.selectNodeContents(layer);
      return read(r);
    };
    const pageOf = (layer) => Number(layer.closest(".page")?.dataset.pageNumber);

    const r = document.createRange();
    r.selectNodeContents(startLayer);
    r.setEnd(range.startContainer, range.startOffset);
    let before = read(r);
    if (before.length < beforeMax) before = `${whole(this.#textLayer(pageOf(startLayer) - 1))} ${before}`;
    r.selectNodeContents(endLayer);
    r.setStart(range.endContainer, range.endOffset);
    let after = read(r);
    if (after.length < afterMax) after = `${after} ${whole(this.#textLayer(pageOf(endLayer) + 1))}`;
    return { before: clipStart(before, beforeMax), after: clipEnd(after, afterMax) };
  }

  #anchorOf(range) {
    const point = (node, offset) => {
      const layer = (node.nodeType === 1 ? node : node.parentElement)?.closest(".textLayer");
      if (!layer) return null;
      const before = document.createRange();
      before.selectNodeContents(layer);
      before.setEnd(node, offset);
      return { page: Number(layer.closest(".page").dataset.pageNumber), at: before.toString().length };
    };
    const start = point(range.startContainer, range.startOffset);
    const end = point(range.endContainer, range.endOffset);
    return start && end ? { kind: "pdf", page: start.page, start: start.at, endPage: end.page, end: end.at } : null;
  }

  #resolve(pageNumber, at) {
    const layer = this.#textLayer(pageNumber);
    if (!layer) return null;
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    let left = at;
    let last = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (left <= node.data.length) return { node, offset: left };
      left -= node.data.length;
      last = node;
    }
    // A page whose text has not been drawn yet has no text nodes.
    return last ? { node: last, offset: last.data.length } : null;
  }

  /**
   * Colour the passages that notes were made from.
   * @param {{id: string, color: string, anchor: object}[]} list
   */
  setHighlights(list) {
    this.noteHighlights = list;
    this.#applyHighlights();
  }

  #applyHighlights() {
    if (!globalThis.CSS?.highlights) return;
    this.highlightKey ??= `pt-pdf${Math.random().toString(36).slice(2, 8)}`;
    for (const name of [...CSS.highlights.keys()]) if (name.startsWith(`${this.highlightKey}-`)) CSS.highlights.delete(name);
    this.noteRanges = new Map();
    let css = "";
    const painted = new Map(); // one coat of colour per passage, however many notes it has
    (this.noteHighlights || []).forEach((item, i) => {
      const a = item.anchor;
      const where = JSON.stringify(a);
      if (painted.has(where)) return this.noteRanges.set(item.id, painted.get(where));
      const start = this.#resolve(a.page, a.start);
      const end = this.#resolve(a.endPage || a.page, a.end);
      if (!start || !end) return; // that page's text isn't drawn yet; it will be when you scroll there
      const range = document.createRange();
      try {
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
      } catch {
        return;
      }
      if (range.collapsed) return;
      CSS.highlights.set(`${this.highlightKey}-${i}`, new Highlight(range));
      css += `::highlight(${this.highlightKey}-${i}) { background-color: ${item.color}; }\n`;
      this.noteRanges.set(item.id, range);
      painted.set(where, range);
    });
    if (!this.highlightStyle) {
      this.highlightStyle = document.createElement("style");
      document.head.append(this.highlightStyle);
      this.cleanup.push(() => {
        this.highlightStyle.remove();
        for (const name of [...CSS.highlights.keys()]) if (name.startsWith(`${this.highlightKey}-`)) CSS.highlights.delete(name);
      });
    }
    this.highlightStyle.textContent = `${css}::highlight(${this.highlightKey}-focus) { background-color: rgb(255 196 0 / 0.38); }`;
  }

  /** Scroll to a note's passage and flash it. @returns {Promise<boolean>} whether the passage was found */
  async revealHighlight(id) {
    const item = (this.noteHighlights || []).find((h) => h.id === id);
    if (!item) return false;
    // Pages far from view are cleared to save memory, which leaves a passage's position
    // pointing at text that is no longer on screen. Only a position with visible text counts.
    const live = () => {
      const r = this.noteRanges?.get(id);
      return r && r.startContainer.isConnected && r.getClientRects().length ? r : null;
    };
    if (!live()) {
      // Go to its page and wait for the text to be drawn.
      this.viewer?.scrollPageIntoView({ pageNumber: item.anchor.page });
      for (let tries = 0; tries < 40 && !live(); tries++) {
        await new Promise((r) => setTimeout(r, 100));
        this.#applyHighlights();
      }
    }
    const range = live();
    if (!range) return false;
    const rect = range.getBoundingClientRect();
    const box = this.scroller.getBoundingClientRect();
    this.scroller.scrollTop += rect.top - box.top - box.height * 0.3;
    const focus = new Highlight(range);
    focus.priority = 10;
    CSS.highlights.set(`${this.highlightKey}-focus`, focus);
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => CSS.highlights.delete(`${this.highlightKey}-focus`), 1800);
    return true;
  }

  /**
   * Pages are sized relative to "fits the pane's width" (100%).
   * @param {{x: number, y: number}} [anchor] window point to zoom around; the middle of the view by default
   */
  #applyScale(anchor) {
    if (!this.viewer) return;

    const box = this.scroller.getBoundingClientRect();
    const at = anchor || { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    // Note which page is under the anchor, and where on it, before anything resizes.
    // (This comes first so that re-fitting after the pane changes width keeps your place too.)
    const page = document.elementFromPoint(at.x, at.y)?.closest?.(".page") || this.viewerEl.querySelector(".page");
    const before = page?.getBoundingClientRect();
    const fx = before?.width ? (at.x - before.left) / before.width : 0;
    const fy = before?.height ? (at.y - before.top) / before.height : 0;

    if (!this.baseScale) {
      this.viewer.currentScaleValue = "page-width";
      this.baseScale = this.viewer.currentScale;
    }
    const wanted = this.baseScale * this.zoom;
    if (Math.abs(this.viewer.currentScale - wanted) > 1e-4) this.viewer.currentScale = wanted;

    // Scroll so the same spot on the same page is back under the anchor.
    if (page && before) {
      const after = page.getBoundingClientRect();
      this.scroller.scrollLeft += after.left + fx * after.width - at.x;
      this.scroller.scrollTop += after.top + fy * after.height - at.y;
    }
  }

  setZoom(z, anchor) {
    this.zoom = z;
    this.#applyScale(anchor);
  }

  /** Scroll to a destination taken from a link in this document. */
  goTo(dest) {
    this.linkService?.goToDestination(dest);
  }

  destroy() {
    for (const fn of this.cleanup) fn();
    this.viewer?.setDocument(null);
    this.el.remove();
  }
}
