// Paper Trail — panes, and the wiring between paper views and floating cards.
//
// The workspace is a row of panes. Each pane shows one paper in one view, or in
// two stacked views of the same paper when split. Opening a reference adds a
// pane to the right of the one it was opened from, so a chain of references
// reads left to right.

import { h, icon, drag, clamp, truncate, hostOf, passageColor, aiName, setAiName } from "./util.js";
import { getStatus, getPaper, recordHistory, openExternal, uploadPdf } from "./api.js";
import { initHistory } from "./history.js";
import { renderCitationMap } from "./citemap.js";
import { initSearch } from "./search.js";
import { openProjectMenu, closeProjectMenu } from "./projects.js";
import { initGraph } from "./graph.js";
import { initNotes } from "./notes.js";
import { hoverCard, selection, pressedOutside, escapePressed, highlightShortcut, classifySelection } from "./cards.js";
import { buildCitationCard, buildInternalCard, buildExternalCard } from "./linkcards.js";
import { prepareHtml, HtmlView } from "./htmlview.js";
import { loadPdf, PdfView } from "./pdfview.js";

const workspace = document.getElementById("workspace");
const welcome = document.getElementById("welcome");
const form = document.getElementById("open-form");
const input = document.getElementById("open-input");
const modeEl = document.getElementById("mode");

const panes = [];
let notes = null; // the notes sidebar, once it is set up (see the bottom of this file)
let activePane = null; // the paper last clicked in or opened: its notes are the ones shown

function setActive(pane) {
  if (!pane || activePane === pane) return;
  activePane = pane;
  notes?.rescope();
}

// Which edition to open when a paper has both: "pdf" (pages) or "html" (web text).
const FORMAT_KEY = "papertrail.format";

// Who writes summaries: "claude", "extractive" (no AI), or "off".
const MODE_KEY = "papertrail.summaries";
let status = { ai: { backend: null, label: "" }, extractive: { available: false } };
let mode = "off";

// ---------------------------------------------------------------- view → cards wiring

async function fillCard(card, view, describe) {
  card.body.append(h("div", { class: "skeleton" }, h("i"), h("i"), h("i")));
  let info = null;
  try {
    info = await describe();
  } catch (err) {
    console.error("Could not read link target", err);
  }
  if (!card.alive) return;
  if (!info) return card.close();
  card.body.replaceChildren();

  const env = { app, pane: view.pane, aiOn: mode === "claude" };
  if (info.type === "citation") buildCitationCard(card, info, env);
  else if (info.type === "internal") buildInternalCard(card, { ...info, peek: info.locator ? () => view.pane.peek(info.locator) : null });
  else buildExternalCard(card, info, env);
  card.reflow();
}

let selectionOwner = null;

/** Callbacks every view uses to report what the reader is doing. */
const hooks = {
  linkEnter(view, key, rectFn, describe) {
    hoverCard.enter(key, rectFn, (card) => fillCard(card, view, describe));
  },
  linkLeave(view, key) {
    hoverCard.leave(key);
  },
  async linkClick(view, key, rectFn, describe) {
    const info = await describe();
    if (!info) return;
    // Links within the paper just go there; everything else pins its card.
    if (info.type === "internal") {
      hoverCard.close();
      return info.jump();
    }
    hoverCard.pin(key, rectFn, (card) => fillCard(card, view, () => info));
  },
  selection(view, sel) {
    // Text that is too short for the other actions, or selected with summaries off, can still be highlighted.
    const found = sel && (classifySelection(sel.text, mode) || (sel.anchor ? { kind: "mark", name: "" } : null));
    if (!found) sel = null;
    if (!sel && selectionOwner !== view) return;
    selectionOwner = sel ? view : null;
    const paper = view.pane.paper;
    selection.update(sel && {
      ...sel,
      mode,
      kind: found.kind,
      name: found.name,
      paperDoi: paper?.doi || "",
      openBeside: (url, opts) => app.openPaper(url, { after: view.pane, via: `“${truncate(sel.text, 30)}”`, ...opts }),
      paperTitle: view.pane.title,
      // Identifies the paper in the history's index.
      paper: { title: view.pane.title, arxivId: paper?.arxivId, openUrl: paper?.webUrl || paper?.url, webUrl: paper?.webUrl || paper?.url },
    });
  },
  scrolled() {
    hoverCard.scrolled();
    selection.reposition();
  },
  zoomBy(view, factor, point) {
    view.pane.pinchZoom(factor, view, point);
  },
  /** A tinted passage (a highlight, or the passage of a note) was clicked. */
  passageClicked(view, id, rectFn) {
    notes?.passageClicked(id, rectFn);
  },
  pressed(view) {
    selection.closeMenu();
    pressedOutside();
    closeProjectMenu();
    setActive(view?.pane);
  },
  escape: escapePressed,
  key: highlightShortcut,
  fileDrag: (over) => showDropHint(over),
  filesDropped: (files) => openLocalPdfs(files),
  jumped(view, from) {
    view.pane.offerBack(view, from);
  },
};

// ---------------------------------------------------------------- notes <-> paper highlights

/** Is this pane showing the paper a note was made in? */
function showsPaper(pane, paper) {
  const arxivId = (pane.paper?.arxivId || "").replace(/v\d+$/i, "");
  return Boolean(
    (paper?.arxivId && arxivId && paper.arxivId === arxivId) ||
    (paper?.url && [pane.paper?.webUrl, pane.paper?.url, pane.url].includes(paper.url)) ||
    (paper?.title && paper.title === pane.title));
}

/**
 * Which papers' notes belong on screen: the paper being read plus its trail, meaning the
 * papers it was opened from and the ones opened from it. A paper opened on its own
 * (from the search box) has its own notes.
 * @returns {((paper: object) => boolean) | null} null when no paper is open
 */
function noteScope() {
  const pane = panes.includes(activePane) ? activePane : panes.at(-1);
  if (!pane) return null;
  let first = pane;
  while (first.parent && panes.includes(first.parent)) first = first.parent;
  const trail = panes.filter((p) => {
    for (let q = p; q; q = q.parent) if (q === first) return true;
    return false;
  });
  return (paper) => trail.some((p) => showsPaper(p, paper));
}

/** A paper with notes from an earlier visit was opened: say so, with a way to bring them up. */
function announceNotes(pane) {
  if (!notes?.hidden || pane.announced) return;
  pane.announced = true;
  const count = notes.roots().filter((n) => showsPaper(pane, n.paper)).length;
  if (!count) return;
  toast([
    `You have ${count} ${count === 1 ? "note" : "notes"} on this paper from before. `,
    h("button", { class: "btn", onclick: (e) => {
      notes.show();
      e.currentTarget.closest(".toast")?.remove();
    } }, "Show notes"),
  ]);
}

/** Colour, in every open paper, the passages its notes were made from. */
function syncHighlights() {
  const roots = notes ? notes.roots() : [];
  for (const pane of panes) {
    if (!pane.paper) continue;
    const list = roots
      // A position recorded in the PDF means nothing in the web text, and the other way round.
      .filter((n) => n.anchor?.kind === pane.paper.kind && showsPaper(pane, n.paper))
      // A passage gets one coat of colour. Where a highlight and a note share one, the pen wins.
      .sort((a, b) => (b.kind === "highlight") - (a.kind === "highlight"))
      .map((n) => ({ id: n.id, anchor: n.anchor, color: passageColor(n, pane.paper.kind === "pdf" ? "markPdf" : "mark") }));
    for (const view of pane.views) view.setHighlights?.(list);
  }
}

/** A note was clicked: bring up its paper and flash the passage it came from. */
async function revealNote(note) {
  if (!note.anchor) return toast("This note has no recorded place in a paper, so there is nothing to highlight.");
  let pane = panes.find((p) => p.paper?.kind === note.anchor.kind && showsPaper(p, note.paper));
  if (!pane) {
    const other = panes.find((p) => p.paper && showsPaper(p, note.paper));
    if (other) {
      return toast(`This note was made in the ${note.anchor.kind === "pdf" ? "PDF pages" : "web text"} view. Switch this paper to that view to see its highlight.`);
    }
    if (!note.paper?.url) return toast("The paper this note came from isn't open, and its link wasn't saved.");
    // Not open: open it the way the note saw it, then carry on once it has loaded.
    pane = app.openPaper(note.paper.url, { title: note.paper.title, format: note.anchor.kind });
    await pane.loading;
    if (!pane.paper) return;
  }
  syncHighlights();
  pane.focus();
  const found = await pane.views[0].revealHighlight?.(note.id);
  if (!found) toast("Couldn't find that passage in the paper as it is now.");
}

// ---------------------------------------------------------------- PDFs from this computer

const dropHint = document.getElementById("drop-hint");
function showDropHint(show) {
  dropHint.hidden = !show;
}

/** Open PDFs chosen with the + button or dropped into the window. */
async function openLocalPdfs(files) {
  for (const file of files) {
    if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
      toast(`“${truncate(file.name, 60)}” isn't a PDF, so it wasn't opened.`);
      continue;
    }
    try {
      const { url, name } = await uploadPdf(file);
      app.openPaper(url, { title: name.replace(/\.pdf$/i, "") });
    } catch (err) {
      toast(`Couldn't open “${truncate(file.name, 60)}”: ${err.message}`);
    }
  }
}

const carriesFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
// The hint covers the window while a file is over it, so the drop always lands here
// rather than inside a paper.
window.addEventListener("dragenter", (e) => carriesFiles(e) && showDropHint(true));
window.addEventListener("dragover", (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  showDropHint(true);
});
window.addEventListener("dragleave", (e) => {
  if (carriesFiles(e) && !e.relatedTarget) showDropHint(false);
});
window.addEventListener("drop", (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  showDropHint(false);
  openLocalPdfs([...e.dataTransfer.files]);
});

const pdfInput = document.getElementById("pdf-file");
document.getElementById("add-pdf").addEventListener("click", () => pdfInput.click());
pdfInput.addEventListener("change", () => {
  openLocalPdfs([...pdfInput.files]);
  pdfInput.value = "";
});

/** A short message at the bottom of the window that goes away by itself. */
function toast(message) {
  const el = h("div", { class: "toast", role: "status" }, [message].flat());
  document.getElementById("overlay").append(el);
  setTimeout(() => el.remove(), 8000);
}

// ---------------------------------------------------------------- panes

class Pane {
  constructor({ url, via, parent, title, nickname }) {
    this.url = url;
    this.parent = parent || null;
    this.fromSearch = !parent; // opened from the search box rather than from another paper
    this.title = title || "";
    this.nickname = nickname || null;
    this.views = [];

    this.titleEl = h("div", { class: "pane-title" }, this.title || truncate(url, 80));
    this.chipSlot = h("span", { style: "display:contents" });
    this.splitBtn = h("button", { class: "icon-btn", title: "Split view: see two parts of this paper at once", "aria-label": "Split view", "aria-pressed": "false", onclick: () => this.toggleSplit() }, icon("split"));
    this.originalLink = h("a", { class: "icon-btn", title: "Open the original in your browser", "aria-label": "Open the original in your browser", target: "_blank", rel: "noopener", href: /^https?:/i.test(url) ? url : "#" }, icon("external"));
    this.zoom = 1;
    this.zoomLabel = h("button", { class: "zoom-label", title: "Reset zoom to 100%", onclick: () => this.setZoom(1) }, "100%");
    const zoomGroup = h("div", { class: "zoom", role: "group", "aria-label": "Zoom" },
      h("button", { class: "icon-btn", title: "Zoom out: see more of the paper (or pinch on the trackpad)", "aria-label": "Zoom out", onclick: () => this.setZoom(this.zoom - 0.1) }, "−"),
      this.zoomLabel,
      h("button", { class: "icon-btn", title: "Zoom in", "aria-label": "Zoom in", onclick: () => this.setZoom(this.zoom + 0.1) }, "+"),
    );
    this.mapBtn = h("button", { class: "icon-btn", title: "Citation map: this paper's sections, their topics, and the papers each one cites", "aria-label": "Citation map", "aria-pressed": "false", onclick: () => this.toggleMap() }, icon("map"));
    this.formatBtn = h("button", { class: "text-btn", hidden: true, onclick: () => this.switchFormat() }, "PDF pages");
    this.projectBtn = h("button", { class: "icon-btn", "data-project-menu": true, title: "Add this paper to a project", "aria-label": "Add this paper to a project", onclick: () => {
      if (!this.paper) return;
      openProjectMenu(this.projectBtn.getBoundingClientRect(), {
        title: this.title,
        url: this.paper.webUrl || this.paper.url,
        webUrl: this.paper.webUrl || this.paper.url,
        arxivId: this.paper.arxivId || "",
        nickname: this.nickname || "",
      });
    } }, icon("folder"));
    const tools = h("div", { class: "pane-tools" },
      this.formatBtn,
      zoomGroup,
      this.projectBtn,
      this.mapBtn,
      this.splitBtn,
      h("button", { class: "icon-btn", title: "Open a second copy of this paper alongside", "aria-label": "Open a second copy alongside", onclick: () => app.openPaper(this.url, { after: this, via: "copy", title: this.title, nickname: this.nickname }) }, icon("duplicate")),
      this.originalLink,
      h("button", { class: "icon-btn", title: "Close this paper", "aria-label": "Close this paper", onclick: () => this.close() }, icon("close")),
    );

    const titles = h("div", { class: "pane-titles" });
    if (this.parent && via) {
      const parentBtn = h("button", { title: "Show that paper", onclick: () => this.parent.focus() }, truncate(this.parent.title || "previous paper", 60));
      titles.append(h("div", { class: "pane-trail" }, via === "copy" ? "second copy of " : `via ${via} in `, parentBtn));
    }
    titles.append(h("div", { class: "pane-title-row" }, this.titleEl, this.chipSlot));

    this.bodyEl = h("div", { class: "pane-body" });
    this.mapEl = h("aside", { class: "pane-map", "aria-label": "Citation map", hidden: true });
    this.el = h("section", { class: "pane" }, h("header", { class: "pane-head" }, titles, tools), h("div", { class: "pane-main" }, this.mapEl, this.bodyEl));
    this.resizer = h("div", { class: "pane-resizer", title: "Drag to resize" });
    this.resizer.addEventListener("pointerdown", (e) => {
      const left = this.resizer.previousElementSibling;
      if (!left) return;
      const start = left.getBoundingClientRect().width;
      this.resizer.classList.add("active");
      drag(e, {
        axis: "x",
        onMove: (dx) => (left.style.flex = `0 0 ${Math.max(320, start + dx)}px`),
        onEnd: () => this.resizer.classList.remove("active"),
      });
    });
    this.renderChip();
  }

  renderChip() {
    this.chipSlot.replaceChildren(this.nickname ? h("span", { class: "chip", title: "What this paper is commonly called" }, this.nickname) : "");
  }

  /** Pinch gestures fire many times a second: gather them and apply once per frame. */
  pinchZoom(factor, view, point) {
    this.pendingZoom = clamp((this.pendingZoom ?? this.zoom) * factor, 0.3, 3);
    // Zoom around the cursor, in the view the gesture is happening in.
    this.pendingAnchor = point ? { view, ...point } : null;
    if (this.zoomTimer) return;
    this.zoomTimer = setTimeout(() => {
      this.zoomTimer = 0;
      const z = this.pendingZoom;
      this.pendingZoom = null;
      this.setZoom(z, { step: 0.01, anchor: this.pendingAnchor });
    }, 16);
  }

  /** Zoom this pane's paper (both views when split) without touching the rest of the app. */
  setZoom(z, { step = 0.1, anchor = null } = {}) {
    this.zoom = Math.round(clamp(z, 0.3, 3) / step) * step;
    this.zoom = Math.round(this.zoom * 100) / 100;
    this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    hoverCard.close();
    // The view under the cursor zooms around it; any other view zooms around its own middle.
    for (const view of this.views) view.setZoom(this.zoom, anchor?.view === view ? { x: anchor.x, y: anchor.y } : undefined);
    selection.reposition();
  }

  setTitle(title) {
    if (!title) return;
    this.title = title;
    this.titleEl.textContent = title;
    this.titleEl.title = title;
  }

  /** The "PDF pages" / "Web text" switch, shown when the paper comes in both editions. */
  renderFormatButton(asked) {
    const both = this.paper.formats?.length > 1;
    this.formatBtn.hidden = !both;
    if (both) {
      const toPdf = this.paper.kind === "html";
      this.formatBtn.textContent = toPdf ? "PDF pages" : "Web text";
      this.formatBtn.title = toPdf
        ? "Show this paper as its PDF, page by page. Your choice is remembered for other papers."
        : "Show this paper as a web page: one continuous column, with the citation map. Your choice is remembered for other papers.";
    } else if (asked === "html" && this.paper.kind === "pdf" && this.paper.arxivId) {
      toast("This paper has no web edition on arXiv, so it is shown as a PDF.");
    }
  }

  /** Reload this pane with the paper's other edition. */
  async switchFormat() {
    if (!this.paper || this.switching) return;
    this.switching = true;
    const next = this.paper.kind === "html" ? "pdf" : "html";
    localStorage.setItem(FORMAT_KEY, next);
    hoverCard.close();
    selection.update(null);
    for (const view of this.views) view.destroy();
    this.views = [];
    this.handle?.remove();
    this.loaded?.destroy();
    this.loaded = null;
    this.prepared = null;
    this.mapBuilt = false;
    this.mapEl.hidden = true;
    this.mapEl.replaceChildren();
    this.mapBtn.setAttribute("aria-pressed", "false");
    this.splitBtn.setAttribute("aria-pressed", "false");
    this.format = next;
    try {
      await this.load();
    } finally {
      this.switching = false;
    }
  }

  /** A line under the header, e.g. when a different copy of the paper is being shown. */
  showNotice(text, publisherUrl) {
    this.noticeEl?.remove();
    this.noticeEl = h("div", { class: "pane-notice" },
      h("span", {}, text),
      publisherUrl && h("a", { href: publisherUrl, target: "_blank", rel: "noopener" }, "Publisher's page ↗"),
      h("button", { class: "card-close", title: "Dismiss", "aria-label": "Dismiss this note", onclick: () => this.noticeEl.remove() }, "×"),
    );
    this.el.querySelector(".pane-head").after(this.noticeEl);
  }

  showState(...children) {
    this.clearState();
    this.stateEl = h("div", { class: "pane-state" }, ...children);
    this.bodyEl.append(this.stateEl);
  }

  clearState() {
    this.stateEl?.remove();
    this.stateEl = null;
  }

  async load() {
    this.showState(h("div", { class: "spinner" }), h("div", { class: "msg" }, "Fetching the paper…"));
    try {
      // The reader's last choice of edition (PDF pages or web text) applies to new papers too.
      const asked = this.format || localStorage.getItem(FORMAT_KEY) || undefined;
      this.paper = await getPaper(this.url, asked);
      if (!panes.includes(this)) return;
      // A PDF from this computer has no page on the web to open.
      this.originalLink.hidden = Boolean(this.paper.local);
      if (!this.paper.local) this.originalLink.href = this.paper.webUrl || this.paper.url;
      this.renderFormatButton(asked);
      if (this.paper.kind === "html") {
        this.prepared = prepareHtml(this.paper);
        this.setTitle(this.prepared.title || this.title || hostOf(this.paper.url));
      } else {
        this.loaded = await loadPdf(this.paper);
        // A title already read from the paper's web edition beats one guessed from PDF type sizes.
        this.setTitle((this.format && this.title) || this.loaded.title || this.paper.title || this.title || hostOf(this.paper.url));
      }
      await this.addView();
      this.clearState();
      syncHighlights();
      notes?.rescope();
      announceNotes(this);
      if (this.paper.notice) this.showNotice(this.paper.notice, this.paper.publisherUrl);
      if (this.fromSearch && !this.recorded) {
        this.recorded = true;
        recordHistory({ type: "search", query: this.url, url: this.paper.webUrl || this.paper.url, title: this.title, kind: this.paper.kind });
      }
    } catch (err) {
      console.error(err);
      if (!panes.includes(this)) return;
      const openUrl = err.openUrl || (/^https?:/i.test(this.url) ? this.url : null);
      // A site that only admits people in a browser: hand the page to the reader's browser.
      if (err.blocked && openUrl && !this.triedBrowser) {
        this.triedBrowser = true;
        if (await openExternal(openUrl)) {
          toast(`${hostOf(openUrl)} can't be shown inside the app, so it opened in your browser instead.`);
          return this.close();
        }
      }
      this.showState(
        h("div", { class: "msg" }, h("b", {}, "Couldn't open this paper here"), err.message || "Something went wrong."),
        h("div", { style: "display:flex;gap:8px" },
          h("button", { class: "btn", onclick: () => this.load() }, "Try again"),
          openUrl && h("a", { class: "btn primary", href: openUrl, target: "_blank", rel: "noopener" }, "Open in browser ↗"),
        ),
      );
    }
  }

  async addView() {
    const view = this.paper.kind === "html" ? new HtmlView(this.prepared, hooks) : new PdfView(this.loaded, hooks);
    view.pane = this;
    if (this.views.length) {
      const first = this.views[0];
      this.handle = h("div", { class: "split-handle", title: "Drag to resize" });
      this.handle.addEventListener("pointerdown", (e) => {
        const start = first.el.getBoundingClientRect().height;
        const total = this.bodyEl.getBoundingClientRect().height;
        this.handle.classList.add("active");
        drag(e, {
          axis: "y",
          onMove: (_, dy) => (first.el.style.flex = `0 0 ${Math.min(total - 100, Math.max(80, start + dy))}px`),
          onEnd: () => this.handle.classList.remove("active"),
        });
      });
      this.bodyEl.append(this.handle);
    }
    this.bodyEl.append(view.el);
    this.views.push(view);
    await (view.start ? view.start() : view.ready);
    if (this.zoom !== 1) view.setZoom(this.zoom);
    return view;
  }

  get isSplit() {
    return this.views.length > 1;
  }

  /** Show or hide the citation map beside the paper. */
  toggleMap() {
    if (!this.paper) return;
    const show = this.mapEl.hidden;
    this.mapEl.hidden = !show;
    this.mapBtn.setAttribute("aria-pressed", String(show));
    hoverCard.close();
    if (!show || this.mapBuilt) return;
    this.mapBuilt = true;
    const view = this.views[0];
    const close = () => this.toggleMap();
    if (!view.citationMap) {
      // PDFs have no paragraph or section structure to read.
      this.mapEl.replaceChildren(
        h("header", { class: "map-head" },
          h("div", { class: "map-title" }, "Citation map"),
          h("button", { class: "icon-btn", title: "Close", "aria-label": "Close the citation map", onclick: close }, "×")),
        h("p", { class: "map-empty" }, "The citation map needs a paper's HTML edition, and this one opened as a PDF. If it is on arXiv, open its arXiv link instead."),
      );
      return;
    }
    renderCitationMap(this.mapEl, {
      map: view.citationMap(),
      paperTitle: this.title,
      getMode: () => mode,
      onJump: (el) => view.jumpTo(el),
      onClose: close,
      cards: {
        enter: (key, rectFn, info) => hoverCard.enter(key, rectFn, (card) => fillCard(card, view, () => info)),
        leave: (key) => hoverCard.leave(key),
        pin: (key, rectFn, info) => hoverCard.pin(key, rectFn, (card) => fillCard(card, view, () => info)),
      },
    });
  }

  async toggleSplit() {
    if (!this.paper || this.splitting) return;
    hoverCard.close();
    if (this.isSplit) {
      this.views.pop().destroy();
      this.handle?.remove();
      this.views[0].el.style.flex = "";
      this.splitBtn.setAttribute("aria-pressed", "false");
      return;
    }
    this.splitting = true;
    this.splitBtn.setAttribute("aria-pressed", "true");
    try {
      const view = await this.addView();
      view.scrollTop = this.views[0].scrollTop;
      syncHighlights();
      return view;
    } finally {
      this.splitting = false;
    }
  }

  /** Show a location of this paper in the second view, keeping the first where it is. */
  async peek(locator) {
    const second = this.isSplit ? this.views[1] : await this.toggleSplit();
    second?.goTo(locator);
  }

  offerBack(view, from) {
    view.backPill?.remove();
    const pill = h("button", { class: "btn back-pill", onclick: () => {
      view.scrollTop = from;
      pill.remove();
    } }, "← Back to where you were");
    view.backPill = pill;
    view.el.append(pill);
    setTimeout(() => pill.remove(), 25000);
  }

  focus() {
    this.el.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    this.el.classList.remove("flash");
    void this.el.offsetWidth;
    this.el.classList.add("flash");
  }

  close() {
    hoverCard.close();
    selection.update(null);
    for (const view of this.views) view.destroy();
    this.loaded?.destroy();
    this.el.remove();
    this.resizer.remove();
    panes.splice(panes.indexOf(this), 1);
    for (const pane of panes) if (pane.parent === this) pane.parent = this.parent;
    if (activePane === this) activePane = null;
    setActive(this.parent && panes.includes(this.parent) ? this.parent : panes.at(-1));
    notes?.rescope();
    // Let the remaining panes share the space again.
    for (const pane of panes) pane.el.style.flex = "";
    if (!panes.length) {
      welcome.hidden = false;
      history.replaceState(null, "", location.pathname);
      historyPanel.refresh();
    }
  }
}

// ---------------------------------------------------------------- app

const app = {
  /**
   * Open a paper in a new pane.
   * @param {string} url   link, arXiv ID or DOI
   * @param {{after?: Pane, via?: string, title?: string, nickname?: string}} [opts]
   */
  openPaper(url, opts = {}) {
    url = url.trim();
    if (!url) return null;
    welcome.hidden = true;
    const after = opts.after && panes.includes(opts.after) ? opts.after : null;
    const pane = new Pane({ url, via: opts.via, parent: after, title: opts.title, nickname: opts.nickname });
    if (opts.format) pane.format = opts.format;
    pane.el.addEventListener("pointerdown", () => setActive(pane));
    setActive(pane);
    if (after) {
      // Directly right of the paper it came from.
      after.el.after(pane.resizer, pane.el);
      panes.splice(panes.indexOf(after) + 1, 0, pane);
    } else {
      workspace.append(pane.resizer, pane.el);
      panes.push(pane);
    }
    if (panes.length === 1) history.replaceState(null, "", `?url=${encodeURIComponent(url)}`);
    pane.loading = pane.load();
    requestAnimationFrame(() => pane.el.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" }));
    return pane;
  },
};

const historyPanel = initHistory(app);
initGraph(app);
notes = initNotes({
  getMode: () => mode,
  openPaper: (url, opts) => app.openPaper(url, opts),
  onChange: () => syncHighlights(),
  onReveal: (note) => revealNote(note),
  getScope: noteScope,
});

// Every link that leaves the app ("Browser ↗", an author's homepage, the original paper…)
// opens in the reader's default browser rather than in a tab next to the app.
document.addEventListener("click", (e) => {
  const link = e.target.closest?.('a[target="_blank"]');
  if (!link || !/^https?:\/\//i.test(link.href) || e.defaultPrevented) return;
  e.preventDefault();
  openExternal(link.href);
});

initSearch({ form, input, list: document.getElementById("suggest"), openPaper: (url, opts) => app.openPaper(url, opts) });

for (const button of document.querySelectorAll(".example")) {
  button.addEventListener("click", () => app.openPaper(button.dataset.url));
}

const modeAvailable = (m) => m === "off" || (m === "claude" ? Boolean(status.ai.backend) : status.extractive.available);

/** What the server's AI calls have added up to since it started. */
function usageLine() {
  const t = status.usage?.totals;
  if (!t?.calls) return " None used since the server started.";
  return ` Since the server started: ${t.calls} ${t.calls === 1 ? "call" : "calls"}, ${t.inputTokens.toLocaleString()} tokens in, ${t.outputTokens.toLocaleString()} out.`;
}

function renderMode() {
  const tips = {
    claude: status.ai.backend
      ? `${aiName()} writes nicknames and summaries (${status.ai.label}). Uses ${aiName()} tokens. Change the AI in Settings.${usageLine()}`
      : `Unavailable: ${status.ai.label || "checking…"}.`,
    extractive: status.extractive.available
      ? "No AI, no tokens. Cards show the paper's abstract; highlighting text picks out its key sentences, word for word."
      : "Not set up. Run `npm run setup:extractive` in the project folder, then reload.",
    off: "No summaries. Cards show the paper's abstract and selected text can only be highlighted (or, for a name, looked up as an author).",
  };
  for (const button of modeEl.querySelectorAll("button")) {
    const m = button.dataset.mode;
    // The first choice is named after the AI in use: Claude, or ChatGPT.
    if (m === "claude") button.textContent = aiName();
    button.disabled = !modeAvailable(m);
    button.setAttribute("aria-checked", String(m === mode));
    button.title = tips[m];
  }
}

function setMode(next, { save = true } = {}) {
  if (!modeAvailable(next)) return;
  mode = next;
  if (save) localStorage.setItem(MODE_KEY, next);
  // Anything on screen was built for the previous mode.
  hoverCard.close();
  selectionOwner = null;
  selection.update(null);
  renderMode();
}

// Refresh the usage figures in the tooltip whenever the pointer arrives.
const refreshStatus = () => getStatus().then((result) => {
  status = result;
  setAiName(result.ai?.name);
  renderMode();
}).catch(() => {});
modeEl.addEventListener("mouseenter", refreshStatus);
// The AI provider was changed in Settings.
document.addEventListener("papertrail:provider-changed", refreshStatus);

modeEl.addEventListener("click", (e) => {
  const button = e.target.closest("button[data-mode]");
  if (button) setMode(button.dataset.mode);
});

getStatus()
  .then((result) => {
    status = result;
    setAiName(result.ai?.name);
    // Keep the reader's last choice when it still works; otherwise the best mode on offer.
    const saved = localStorage.getItem(MODE_KEY);
    setMode(saved && modeAvailable(saved) ? saved : ["claude", "extractive", "off"].find(modeAvailable), { save: false });
  })
  .catch(() => {
    modeEl.title = "The Paper Trail server isn't responding.";
    renderMode();
  });

const initial = new URLSearchParams(location.search).get("url");
if (initial) app.openPaper(initial);
else input.focus();
