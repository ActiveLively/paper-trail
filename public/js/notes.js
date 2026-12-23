// The notes sidebar: a strip beside the papers that keeps definitions,
// explanations, summaries and author profiles.
//
// Anything in a note can be highlighted (or double-clicked) to define, explain or
// summarize it in turn. The new result is filed under the note it came from, so a
// line of questioning reads as a thread:
//
//   Attention Is All You Need                      <- notes are grouped by paper
//     Explain  self-attention
//       Define  intra-attention                    <- a follow-up on that note
//         Explain  reading comprehension           <- and a follow-up on that
//
// Threads collapse, and a collapsed note says how many follow-ups it holds.

import { h, truncate, drag, clamp, aiName, penOf, passageColor } from "./util.js";
import { chatView, watchChat, chatBusy } from "./chat.js";
import {
  defineTerm, streamConcept, streamSummary, extractSummary, lookupAuthor,
  recordHistory, trackAuthor, getNotes, noteAction,
} from "./api.js";
import { renderSummary, authorDetails, authorSourceLine, relatedRow, sourceFields, selection, classifySelection, connectSidebar, penDots, needsLatex } from "./cards.js";
import { renderRich, splitLeadEquation } from "./math.js";

// "explain" is a concept with related papers; "walkthrough" is a passage or equation explained.
const KIND_LABEL = { define: "Define", explain: "Explain", walkthrough: "Explain", summary: "Summary", author: "Author", chat: "Chat", highlight: "Highlight" };
const ALL_KEY = "papertrail.notes.all";

function timeAgo(at) {
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days} day${days === 1 ? "" : "s"} ago` : new Date(at).toLocaleDateString();
}
const isPassageKind = (kind) => kind === "summary" || kind === "walkthrough";
const CAPTURE_KEY = "papertrail.notes.capture";
const WIDTH_KEY = "papertrail.notes.width";
const OPEN_KEY = "papertrail.notes.open";

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `n${Date.now()}${Math.random().toString(16).slice(2)}`);

/**
 * @param {object} app
 * @param {() => string} app.getMode
 * @param {(url: string, opts?: object) => void} app.openPaper
 * @param {() => void} app.onChange        the notes changed (the paper highlights need redrawing)
 * @param {(note: object) => void} app.onReveal   a note was clicked: show its passage in the paper
 * @param {() => ((paper: object) => boolean) | null} app.getScope  which papers' notes belong on screen now
 *   (the paper being read and any it was opened from or led to); null when no paper is open
 */
export function initNotes({ getMode, openPaper, onChange = () => {}, onReveal = () => {}, getScope = () => null }) {
  const root = document.getElementById("notes");
  const list = document.getElementById("notes-list");
  const button = document.getElementById("notes-btn");
  const capture = document.getElementById("notes-capture");
  const showAll = document.getElementById("notes-all");
  const countEl = button.querySelector(".count");

  /** Top-level notes; each note's follow-ups are in its `children`. */
  let tree = [];
  const elements = new Map(); // note id -> its <article>

  // ------------------------------------------------------------ tree helpers

  const walk = (notes, visit, parent = null) => {
    for (const note of notes) {
      visit(note, parent);
      walk(note.children || [], visit, note);
    }
  };
  const find = (id) => {
    let found = null;
    walk(tree, (note, parent) => {
      if (note.id === id) found = { note, parent };
    });
    return found;
  };
  const countAll = (notes) => {
    let n = 0;
    walk(notes, () => n++);
    return n;
  };
  /** The top-level note a follow-up ultimately descends from (it holds the paper). */
  const rootOf = (id) => {
    let current = find(id);
    while (current?.parent) current = find(current.parent.id);
    return current?.note || null;
  };

  /**
   * Tell the server about one change. Each change is sent on its own (rather than
   * the whole tree), so another open window's notes are never overwritten.
   */
  // Changes go out one after another, so they arrive in order and a re-read can wait for them.
  let sending = Promise.resolve();
  const send = (body) => (sending = sending.then(() => noteAction(body)).catch((err) => console.warn("A change to your notes was not saved:", err.message)));
  /** Save a finished note for the first time: under its parent if it is a follow-up. */
  const saveNew = (note) => send({ action: "add", parentId: find(note.id)?.parent?.id || null, note: { ...note, status: undefined, children: [] } });

  // ------------------------------------------------------------ rendering

  /** A highlight: the marked text in its pen colour, the pens to change it, and a comment. */
  function highlightBody(note) {
    const comment = h("textarea", { class: "note-comment", rows: "1", placeholder: "Add a comment…", "aria-label": "Comment on this highlight" });
    comment.value = note.text || "";
    const fit = () => {
      comment.style.height = "auto";
      comment.style.height = `${comment.scrollHeight + 2}px`;
    };
    comment.addEventListener("input", fit);
    comment.addEventListener("change", () => {
      note.text = comment.value.trim();
      send({ action: "update", note: { ...note, status: undefined, children: [] } });
    });
    requestAnimationFrame(fit);
    return [
      h("div", { class: "summary-quote note-mark", style: `--pen: ${penOf(note.color).mark}`, html: renderRich(truncate(note.quote, 600)) }),
      penDots((penId) => recolor(note, penId), { current: penOf(note.color).id, verb: "Change to" }),
      comment,
    ];
  }

  function noteBody(note) {
    if (note.kind === "highlight") return highlightBody(note);
    if (note.kind === "chat") return [chatView(note, { renderText: renderSummary }).el];
    if (note.status === "loading" && !note.text && !note.profile) {
      return [h("div", { class: "skeleton" }, h("i"), h("i"), h("i"))];
    }
    const parts = [];
    // An explained equation opens with the equation in LaTeX: show that, typeset, in place of the text as it was highlighted.
    const loading = note.status === "loading";
    const { equation, rest } = note.kind === "walkthrough" ? splitLeadEquation(note.text, { partial: loading }) : { equation: "", rest: note.text || "" };
    if (equation) parts.push(h("div", { class: "summary-quote equation", title: `As highlighted: ${truncate(note.quote, 300)}`, html: renderRich(equation) }));
    else if (note.quote) parts.push(h("div", { class: "summary-quote", html: renderRich(truncate(note.quote, 200)) }));
    if (rest.trim()) parts.push(h("div", { class: "summary-text note-text", html: renderSummary(rest, loading) }));
    else if (loading) parts.push(h("div", { class: "skeleton" }, h("i"), h("i"), h("i")));
    if (note.profile) parts.push(...authorDetails(note.profile).flat().filter(Boolean));
    if (note.error) parts.push(h("p", { class: "summary-error" }, note.error));
    if (note.sourceLine || note.sourceLabel) {
      parts.push(h("div", { class: "card-note" }, note.sourceLine, note.sourceUrl && [" ", h("a", { href: note.sourceUrl, target: "_blank", rel: "noopener" }, `${note.sourceLabel || "source"} ↗`)]));
    }
    if (note.kind === "explain" && (note.papers?.length || note.status === "loading")) {
      parts.push(
        h("div", { class: "card-subhead" }, "Related papers"),
        note.papers?.length
          ? h("div", { class: "rel-list" }, note.papers.map((p) => relatedRow(p, (url, opts) => openPaper(url, opts))))
          : h("div", { class: "skeleton" }, h("i"), h("i")),
      );
      if (note.papersLine) parts.push(h("div", { class: "card-note" }, note.papersLine));
    }
    if (note.kind === "author" && note.profile) {
      const track = h("button", { class: "btn", onclick: async () => {
        track.disabled = true;
        await trackAuthor({ ...note.profile, seenIn: note.paper?.title || "" }).catch(() => {});
        document.dispatchEvent(new CustomEvent("papertrail:history-changed"));
        track.textContent = "Tracked ✓";
      } }, "Track author");
      parts.push(h("div", { class: "hist-actions" }, track));
    }
    return parts;
  }

  function renderNote(note) {
    const followUps = countAll(note.children || []);
    const toggle = h("button", { class: "note-toggle", "aria-expanded": String(!note.collapsed), title: note.collapsed ? "Expand" : "Collapse", "aria-label": note.collapsed ? "Expand this note" : "Collapse this note" });
    const head = h("header", { class: "note-head" },
      toggle,
      h("span", { class: `note-kind kind-${note.kind}` }, KIND_LABEL[note.kind] || "Note"),
      h("span", { class: "note-title", title: note.title }, note.title || "Untitled"),
      note.collapsed && followUps ? h("span", { class: "note-count", title: `${followUps} follow-up${followUps === 1 ? "" : "s"} inside` }, `+${followUps}`) : null,
      h("button", { class: "note-x", title: "Copy this note's text", "aria-label": "Copy this note's text", onclick: (e) => {
        e.stopPropagation();
        const said = (note.messages || []).map((m) => `${m.role === "user" ? "Q" : "A"}: ${m.text}`);
        navigator.clipboard.writeText([note.kind === "chat" || note.kind === "highlight" ? note.quote : note.title, note.text, ...said].filter(Boolean).join("\n\n"));
        e.currentTarget.textContent = "✓";
      } }, "⧉"),
      h("button", { class: "note-x", title: followUps ? `Remove this note and its ${followUps} follow-up${followUps === 1 ? "" : "s"}` : "Remove this note", "aria-label": "Remove this note", onclick: (e) => {
        e.stopPropagation();
        remove(note.id);
      } }, "×"),
    );
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      note.collapsed = !note.collapsed;
      refresh(note);
      send({ action: "collapse", id: note.id, collapsed: note.collapsed });
    });
    // Clicking a note shows the passage it came from. A follow-up shares the passage of the note it hangs under.
    const reveal = (e) => {
      if (e.target.closest("button, a, input, textarea, form") || !document.getSelection()?.isCollapsed) return;
      e.stopPropagation();
      const origin = rootOf(note.id);
      if (origin) onReveal(origin);
    };
    head.addEventListener("click", reveal);

    const body = note.collapsed ? null : h("div", { class: "note-body" }, noteBody(note));
    body?.addEventListener("click", reveal);
    const el = h("article", {
      class: `note ${note.collapsed ? "collapsed" : ""} ${note.anchor ? "anchored" : ""}`,
      "data-id": note.id,
      // A note's colour matches its highlight in the paper; follow-ups inherit it.
      style: note.anchor ? `--note-color: ${passageColor(note, "solid")}` : null,
      title: note.anchor ? "Click to show where this came from in the paper" : null,
    },
      head,
      body,
      note.collapsed || !note.children?.length ? null : h("div", { class: "note-children" }, note.children.map(renderNote)),
    );
    elements.set(note.id, el);
    return el;
  }

  /** Redraw one note (and its follow-ups) in place. */
  function refresh(note) {
    const old = elements.get(note.id);
    if (!old?.isConnected) return render();
    walk([note], (n) => elements.delete(n.id));
    old.replaceWith(renderNote(note));
  }

  function render() {
    elements.clear();
    onChange();
    // Notes belong to the paper being read (and papers opened from it, which share its
    // notes). The rest are kept, one tick away under "All papers".
    const scope = showAll.checked ? null : getScope();
    const shown = scope ? tree.filter((n) => scope(n.paper)) : tree;
    const elsewhere = countAll(tree) - countAll(shown);
    countEl.textContent = countAll(shown) ? String(countAll(shown)) : "";
    showAll.parentElement.title = elsewhere
      ? `${elsewhere} more ${elsewhere === 1 ? "note" : "notes"} on other papers. Tick to see every paper's notes and pick one up again.`
      : "Tick to see every paper's notes, not only this paper's.";
    if (!shown.length) {
      list.replaceChildren(h("p", { class: "notes-empty" },
        tree.length
          ? ["No notes on this paper yet. ", h("button", { class: "link-btn", onclick: () => showAll.click() }, `Show the ${elsewhere} on other papers`), "."]
          : ["Nothing kept yet. "],
        " Select text in a paper and press ", h("b", {}, "H"), " to highlight it, or choose ", h("b", {}, "Send to sidebar"), " on the card (even while it is still loading), or tick ", h("b", {}, "Open new results here"), " above. Highlight anything in a note to dig further; follow-ups are filed under the note they came from."));
      return;
    }
    // Group top-level notes by the paper they came from, most recently used paper first.
    const groups = new Map();
    for (const note of shown) {
      const key = note.paper?.title || "Other notes";
      groups.set(key, [...(groups.get(key) || []), note]);
    }
    const newest = (notes) => {
      let at = 0;
      walk(notes, (n) => (at = Math.max(at, n.at || 0)));
      return at;
    };
    const ordered = [...groups.entries()].sort((a, b) => newest(b[1]) - newest(a[1]));
    const open = getScope();
    list.replaceChildren(...ordered.map(([title, notes]) => {
      const url = notes.find((n) => n.paper?.url)?.paper.url;
      // Reopen the paper in the view its notes were made in, so their highlights line up.
      const format = notes.find((n) => n.anchor)?.anchor.kind;
      const isOpen = Boolean(open && notes.some((n) => open(n.paper)));
      return h("section", { class: "notes-group" },
        h("div", { class: "notes-group-head" },
          url ? h("button", { class: "notes-paper", title: "Open this paper", onclick: () => openPaper(url, { title, format }) }, title) : h("span", { class: "notes-paper" }, title),
          h("span", { class: "notes-when", title: "Last note on this paper" }, timeAgo(newest(notes))),
          url && !isOpen ? h("button", { class: "btn quiet notes-resume", title: "Open this paper and carry on with these notes", onclick: () => openPaper(url, { title, format }) }, "Resume") : null,
          h("span", { class: "map-count" }, String(countAll(notes))),
        ),
        notes.map(renderNote),
      );
    }));
  }

  // ------------------------------------------------------------ changing the tree

  /** Read the notes again from the server (another window may have added some). */
  async function reload() {
    let busy = false;
    walk(tree, (n) => (busy ||= n.status === "loading" || (n.kind === "chat" && chatBusy(n))));
    if (busy) return;
    try {
      // A change still on its way (a note or highlight made a moment ago) must be saved before the
      // notes are read back, or the copy that comes back would be missing it. The pause lets a save
      // that is started right after this call join the queue first.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await sending;
      const { notes } = await getNotes();
      tree = Array.isArray(notes) ? notes : [];
      walk(tree, trackChat);
      render();
    } catch { /* keep what is on screen */ }
  }

  function show() {
    const wasHidden = root.hidden;
    root.hidden = false;
    button.setAttribute("aria-pressed", "true");
    localStorage.setItem(OPEN_KEY, "1");
    // Resolves once the notes on screen are the ones that will stay (opening the strip reads them again).
    return wasHidden ? reload() : Promise.resolve();
  }
  function hide() {
    root.hidden = true;
    button.setAttribute("aria-pressed", "false");
    localStorage.setItem(OPEN_KEY, "0");
  }

  function reveal(note) {
    // Open every note above it, so the new one is visible.
    let up = find(note.id)?.parent;
    while (up) {
      up.collapsed = false;
      up = find(up.id)?.parent;
    }
    const settled = show();
    render();
    elements.get(note.id)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    elements.get(note.id)?.classList.add("fresh");
    return settled;
  }

  /** File a note: under `parentId` when it is a follow-up, otherwise at the top. */
  // A chat is saved again each time a reply finishes, whether or not its note is on screen.
  const trackedChats = new WeakSet();
  function trackChat(note) {
    if (note.kind !== "chat" || trackedChats.has(note)) return;
    trackedChats.add(note);
    note.messages ||= [];
    watchChat(note, (done) => {
      if (done && find(note.id)) send({ action: "update", note: { ...note, status: undefined, children: [] } });
    });
  }

  function attach(note, parentId) {
    trackChat(note);
    const parent = parentId && find(parentId)?.note;
    if (parent) {
      note.paper = rootOf(parentId)?.paper || note.paper;
      note.anchor = null;
      (parent.children ||= []).push(note);
    } else {
      // A running number that fixes this note's colour for good.
      note.tone = 1 + Math.max(0, ...tree.map((n) => Number(n.tone) || 0));
      tree.unshift(note);
    }
    reveal(note);
    return note;
  }

  const paperOf = (paper) => ({ title: paper?.title || "", arxivId: paper?.arxivId || "", url: paper?.url || paper?.openUrl || paper?.webUrl || "" });

  /** Keep a finished result (from a card) as a top-level note. */
  function add(data) {
    const note = attach({ id: uid(), children: [], at: Date.now(), collapsed: false, ...data, paper: paperOf(data.paper) });
    saveNew(note);
    return note;
  }

  /**
   * Take over a result that a card is still fetching: the note shows as loading and
   * fills in as the card's request delivers.
   * @returns {{update: (fields: object) => void, finish: (fields?: object) => void}}
   */
  function adopt(data) {
    const note = attach({ id: uid(), children: [], at: Date.now(), collapsed: false, ...data, status: "loading", paper: paperOf(data.paper) });
    let lastPaint = 0;
    return {
      update(fields) {
        Object.assign(note, fields);
        // Streamed text arrives in many small pieces; redraw a few times a second.
        if (Date.now() - lastPaint < 150) return;
        lastPaint = Date.now();
        refresh(note);
      },
      finish(fields = {}) {
        if (note.status === "done") return;
        Object.assign(note, fields, { status: "done" });
        refresh(note);
        // If it was removed while loading, there is nothing to save.
        if (find(note.id)) saveNew(note);
      },
    };
  }

  // ------------------------------------------------------------ highlights

  /** Mark the selected text in a pen colour. It is kept as a note, without opening the sidebar. */
  function highlight(sel, penId) {
    if (!sel?.anchor) return null;
    const note = {
      id: uid(), kind: "highlight", children: [], at: Date.now(), collapsed: false,
      title: truncate(sel.text, 70), quote: sel.text, text: "", color: penOf(penId).id,
      paper: paperOf(sel.paper), anchor: sel.anchor,
      tone: 1 + Math.max(0, ...tree.map((n) => Number(n.tone) || 0)),
    };
    tree.unshift(note);
    render();
    if (!root.hidden) {
      elements.get(note.id)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      elements.get(note.id)?.classList.add("fresh");
    }
    saveNew(note);
    return note;
  }

  function recolor(note, penId) {
    note.color = penOf(penId).id;
    localStorage.setItem("papertrail.pen", note.color);
    render();
    send({ action: "update", note: { ...note, status: undefined, children: [] } });
  }

  /**
   * A tinted passage in the paper was clicked. A highlight gets a small menu right
   * there (change colour, comment, remove); any other note is shown in the sidebar.
   */
  function passageClicked(id, rectFn) {
    const note = find(id)?.note;
    if (!note) return;
    if (note.kind !== "highlight") return reveal(note);
    selection.menu(rectFn, [
      penDots((penId) => {
        selection.closeMenu();
        recolor(note, penId);
      }, { current: penOf(note.color).id, verb: "Change to" }),
      h("button", { class: "sel-action", title: "Write a comment on this highlight, in the notes sidebar", onclick: () => {
        selection.closeMenu();
        reveal(note).then(() => {
          const el = elements.get(note.id);
          el?.scrollIntoView({ block: "nearest" });
          el?.querySelector(".note-comment")?.focus();
        });
      } }, note.text ? "Edit comment" : "Comment"),
      h("button", { class: "sel-action", title: "Remove this highlight", onclick: () => {
        selection.closeMenu();
        remove(note.id);
      } }, "Remove"),
    ]);
  }

  function remove(id) {
    const found = find(id);
    if (!found) return;
    const siblings = found.parent ? found.parent.children : tree;
    siblings.splice(siblings.indexOf(found.note), 1);
    render();
    send({ action: "remove", id });
  }

  /**
   * Generate a result straight into the sidebar.
   * @param {"define" | "explain" | "summary" | "author"} kind
   * @param {object} sel  the highlight (see cards.js); `sel.parentNote` makes it a follow-up
   */
  /** Start a chat about the selection here in the sidebar. */
  function startChat(sel) {
    const note = attach({
      id: uid(), kind: "chat", children: [], at: Date.now(), collapsed: false,
      title: truncate(sel.text, 70), quote: sel.text, context: sel.around || sel.context || "", messages: [],
      paper: paperOf(sel.paper), anchor: sel.anchor || null,
    }, sel.parentNote);
    saveNew(note);
    elements.get(note.id)?.querySelector(".chat-input")?.focus();
  }

  async function run(kind, sel) {
    if (kind === "chat") return startChat(sel);
    const term = kind === "author" ? sel.name || sel.text : sel.text;
    const note = attach({
      id: uid(), kind, children: [], at: Date.now(), collapsed: false, status: "loading",
      title: isPassageKind(kind) ? truncate(sel.text, 70) : term,
      quote: isPassageKind(kind) ? sel.text : "",
      paper: paperOf(sel.paper),
      anchor: sel.anchor || null,
    }, sel.parentNote);
    const paint = () => refresh(note);
    const ask = { concept: term, context: sel.context || "", about: sel.about || "", paperTitle: sel.paperTitle || "", mode: sel.mode };
    const historyEntry = (label, text, source) => !sel.parentNote && recordHistory({ type: "highlight", ...sel.paper, quote: `${label}: ${term}`, summary: text, method: source === "claude" ? "claude" : "wikipedia" });

    try {
      if (kind === "define") {
        const result = await defineTerm(ask);
        if (result.text) {
          Object.assign(note, { text: result.text, ...sourceFields(result) });
          historyEntry("Definition", result.text, result.source);
        } else {
          note.error = result.error || "No dictionary or encyclopedia entry was found for this term.";
        }
      } else if (kind === "explain") {
        await streamConcept(ask, (event) => {
          if (event.type === "explanation") {
            if (event.text) {
              Object.assign(note, { text: event.text, ...sourceFields(event) });
              historyEntry("Concept", event.text, event.source);
            } else {
              note.error = event.error || "No Wikipedia article matched this term.";
            }
          } else if (event.type === "papers") {
            note.papers = event.papers;
            note.papersLine = !event.papers.length ? "No related papers were found."
              : event.source === "claude" ? `Suggested by ${aiName()}, then checked against arXiv and Crossref.`
              : "Top matches from a literature search, most cited first. No AI was used.";
            note.status = "done";
          } else if (event.type === "error") {
            note.error = event.error;
          }
          paint();
        });
      } else if (isPassageKind(kind)) {
        if (kind === "summary" && sel.mode === "extractive") {
          const result = await extractSummary({ text: sel.text });
          note.text = result.text;
          note.sourceLine = result.sourceLine;
        } else {
          let lastPaint = 0;
          const passage = { text: sel.text, paperTitle: sel.paperTitle || "", task: kind === "walkthrough" ? "explain" : "summarize", context: (kind === "walkthrough" && sel.around) || sel.context || "", equation: kind === "walkthrough" && needsLatex(sel) };
          note.text = await streamSummary(passage, (soFar) => {
            note.text = soFar.replace(/\n\n\[error\][\s\S]*$/, "");
            // Streaming arrives in many small pieces; redraw a few times a second.
            if (Date.now() - lastPaint > 150) {
              lastPaint = Date.now();
              paint();
            }
          });
          note.sourceLine = `Written by ${aiName()}.`;
        }
      } else if (kind === "author") {
        const profile = await lookupAuthor({ name: term, paperTitle: sel.parentNote ? "" : sel.paperTitle || "", arxivId: sel.parentNote ? "" : sel.paper?.arxivId || "", doi: "" });
        if (profile.found) {
          note.title = profile.name;
          note.profile = profile;
          note.sourceLine = authorSourceLine(profile);
        } else {
          note.error = `No author record was found for “${term}”.`;
        }
      }
    } catch (err) {
      note.error = err.message;
    }
    note.status = "done";
    paint();
    // Saved once, when finished. (If it was removed while loading, there is nothing to save.)
    if (find(note.id)) saveNew(note);
  }

  // ------------------------------------------------------------ digging further inside a note

  function reportSelection() {
    const sel = document.getSelection();
    const anchor = sel && !sel.isCollapsed && sel.rangeCount ? sel.anchorNode : null;
    const host = (anchor?.nodeType === 1 ? anchor : anchor?.parentElement)?.closest?.(".note-body");
    if (!host || !root.contains(host) || !host.contains(sel.focusNode)) return;
    const text = sel.toString().replace(/\s+/g, " ").trim();
    const mode = getMode();
    const found = text.length >= 2 ? classifySelection(text, mode) : null;
    if (!found) return selection.update(null);
    const noteId = host.closest(".note").dataset.id;
    const note = find(noteId)?.note;
    const paper = rootOf(noteId)?.paper || {};
    selection.update({
      text,
      kind: found.kind,
      name: found.name,
      mode,
      rectFn: () => {
        const rects = sel.rangeCount ? sel.getRangeAt(0).getClientRects() : [];
        return rects[rects.length - 1] || null;
      },
      // What makes this a follow-up: the result is filed under this note.
      parentNote: noteId,
      context: truncate(note?.text || [...(note?.messages || [])].reverse().find((m) => m.role === "assistant")?.text || "", 500),
      about: "",
      paperTitle: paper.title || "",
      paper: { title: paper.title, arxivId: paper.arxivId, openUrl: paper.url, webUrl: paper.url },
      openBeside: (url, opts) => openPaper(url, opts),
    });
  }
  // A drag-select or a double-click both end in mouseup with a selection in place.
  list.addEventListener("mouseup", () => setTimeout(reportSelection, 0));

  // ------------------------------------------------------------ controls

  button.addEventListener("click", () => (root.hidden ? show() : hide()));
  document.getElementById("notes-close").addEventListener("click", hide);
  capture.checked = localStorage.getItem(CAPTURE_KEY) === "1";
  capture.addEventListener("change", () => localStorage.setItem(CAPTURE_KEY, capture.checked ? "1" : "0"));
  showAll.checked = localStorage.getItem(ALL_KEY) === "1";
  showAll.addEventListener("change", () => {
    localStorage.setItem(ALL_KEY, showAll.checked ? "1" : "0");
    render();
  });

  document.getElementById("notes-collapse").addEventListener("click", (e) => {
    // Collapse everything if anything is open; otherwise open everything.
    let anyOpen = false;
    walk(tree, (n) => (anyOpen ||= !n.collapsed));
    walk(tree, (n) => (n.collapsed = anyOpen));
    e.currentTarget.textContent = anyOpen ? "Expand all" : "Collapse all";
    render();
    send({ action: "collapseAll", collapsed: anyOpen });
  });

  const clear = document.getElementById("notes-clear");
  let armed = 0;
  clear.addEventListener("click", () => {
    if (!armed) {
      clear.textContent = "Click again to clear";
      clear.classList.add("danger");
      armed = setTimeout(() => {
        armed = 0;
        clear.textContent = "Clear";
        clear.classList.remove("danger");
      }, 3000);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    clear.textContent = "Clear";
    clear.classList.remove("danger");
    tree = [];
    render();
    send({ action: "clear" });
  });

  // Drag the strip's left edge to resize it.
  const setWidth = (px) => (root.style.width = `${clamp(px, 260, Math.max(260, window.innerWidth - 360))}px`);
  setWidth(Number(localStorage.getItem(WIDTH_KEY)) || 360);
  document.getElementById("notes-resizer").addEventListener("pointerdown", (e) => {
    const start = root.getBoundingClientRect().width;
    drag(e, { axis: "x", onMove: (dx) => setWidth(start - dx), onEnd: () => localStorage.setItem(WIDTH_KEY, String(Math.round(root.getBoundingClientRect().width))) });
  });

  connectSidebar({ add, adopt, run, highlight, capturesNew: () => capture.checked });

  getNotes()
    .then(({ notes }) => {
      tree = Array.isArray(notes) ? notes : [];
      walk(tree, trackChat);
      render();
      if (localStorage.getItem(OPEN_KEY) === "1" && tree.length) show();
    })
    .catch(() => render());

  return {
    add, run, show, hide, highlight, passageClicked,
    roots: () => tree,
    /** The paper in front changed: show its notes. */
    rescope: () => render(),
    get hidden() {
      return root.hidden;
    },
  };
}
