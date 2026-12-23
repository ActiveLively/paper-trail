// Floating UI that sits above the papers: the hover card for links, the
// "Summarize" button that follows a text selection, and the summary card.
// Everything is positioned in viewport coordinates inside #overlay.

import { h, clamp, truncate, aiName, PENS, penOf } from "./util.js";
import { chatView, stopChat } from "./chat.js";
import { streamSummary, extractSummary, defineTerm, streamConcept, recordHistory, lookupAuthor, trackAuthor, removeHistory } from "./api.js";
import { renderRich, splitLeadEquation } from "./math.js";

const overlay = document.getElementById("overlay");
const MARGIN = 8;
const SHOW_DELAY = 230;
const HIDE_DELAY = 280;

/**
 * Put `el` next to `rect`: below it when there is room, otherwise above,
 * and cap its height to the space on that side so it never needs to jump.
 */
function placeNear(el, rect, gap = 6) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const below = vh - rect.bottom - gap - MARGIN;
  const above = rect.top - gap - MARGIN;
  // Decide the side once, allowing for content that is still loading, and stick with it.
  el.dataset.side ||= below >= Math.max(el.scrollHeight, 340) || below >= above ? "below" : "above";
  const goBelow = el.dataset.side === "below";
  el.style.left = `${clamp(rect.left, MARGIN, Math.max(MARGIN, vw - el.offsetWidth - MARGIN))}px`;
  el.style.maxHeight = `${Math.max(160, Math.min(560, goBelow ? below : above))}px`;
  if (goBelow) {
    el.style.top = `${rect.bottom + gap}px`;
    el.style.bottom = "auto";
  } else {
    el.style.top = "auto";
    el.style.bottom = `${vh - rect.top + gap}px`;
  }
}

function makeCard(extraClass = "") {
  const kickerText = h("span", { class: "grow" });
  const closeBtn = h("button", { class: "card-close", "aria-label": "Close", title: "Close (Esc)" }, "×");
  const kicker = h("div", { class: "card-kicker" }, kickerText, closeBtn);
  const body = h("div", { class: "card-body" });
  const scroll = h("div", { class: "card-scroll" }, kicker, body);
  const actions = h("div", { class: "card-actions" });
  const el = h("div", { class: `card ${extraClass}`, role: "dialog" }, scroll, actions);
  return { el, kickerText, closeBtn, body, actions };
}

// ---------------------------------------------------------------- hover card

let current = null; // { key, el, pinned, rectFn, api }
let showTimer = 0;
let hideTimer = 0;

function closeCurrent() {
  clearTimeout(hideTimer);
  if (!current) return;
  current.api.alive = false;
  current.el.remove();
  current = null;
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (current && !current.pinned) closeCurrent();
  }, HIDE_DELAY);
}

function open(key, rectFn, build, pinned) {
  closeCurrent();
  const parts = makeCard(pinned ? "pinned" : "");
  const api = {
    alive: true,
    body: parts.body,
    actions: parts.actions,
    setKicker: (text) => (parts.kickerText.textContent = text),
    /** Call after content changes size. */
    reflow: () => api.alive && placeNear(parts.el, rectFn()),
    close: () => current?.api === api && closeCurrent(),
  };
  current = { key, el: parts.el, pinned, rectFn, api };
  parts.closeBtn.addEventListener("click", closeCurrent);
  parts.el.addEventListener("mouseenter", () => clearTimeout(hideTimer));
  parts.el.addEventListener("mouseleave", () => current?.el === parts.el && !current.pinned && scheduleHide());
  overlay.append(parts.el);
  build(api);
  api.reflow();
}

export const hoverCard = {
  /** Pointer entered a link. `build(card)` fills the card in. */
  enter(key, rectFn, build) {
    if (current?.pinned) return;
    if (current?.key === key) return clearTimeout(hideTimer);
    clearTimeout(showTimer);
    showTimer = setTimeout(() => open(key, rectFn, build, false), SHOW_DELAY);
  },
  leave(key) {
    clearTimeout(showTimer);
    if (current?.key === key && !current.pinned) scheduleHide();
  },
  /** Clicking a link keeps its card open until dismissed. */
  pin(key, rectFn, build) {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    if (current?.key === key) {
      current.pinned = true;
      current.el.classList.add("pinned");
      return;
    }
    open(key, rectFn, build, true);
  },
  /** A view scrolled: transient cards no longer point at anything. */
  scrolled() {
    clearTimeout(showTimer);
    if (current && !current.pinned) closeCurrent();
  },
  close: closeCurrent,
  get isPinned() {
    return Boolean(current?.pinned);
  },
};

// ---------------------------------------------------------------- selection → summary

// The notes sidebar plugs in here (see notes.js): results can be kept there, and
// highlight actions can run there instead of opening a card.
let sidebar = null;
export function connectSidebar(api) {
  sidebar = api;
}

/**
 * A card's "Send to sidebar" button. It works at any moment: pressed before the result
 * has arrived, the note appears in the sidebar as loading and fills in as the card's
 * request (which carries on after the card closes) delivers.
 * @param {object} start  what is known from the start: kind, title, quote, paper, anchor
 */
function sidebarHandoff(start) {
  const data = { ...start };
  let note = null; // the sidebar's handle on the note, once sent
  let finished = false;
  const button = h("button", {
    class: "btn",
    hidden: !sidebar,
    title: "Move this to the notes sidebar, where you can highlight it to dig further. Works while it is still loading.",
    onclick: () => {
      if (finished) sidebar.add({ ...data });
      else note = sidebar.adopt({ ...data });
      closeSummary({ keepRunning: !finished });
    },
  }, "Send to sidebar");
  return {
    button,
    /** Was it sent while still loading? Then results go to the sidebar, not the (closed) card. */
    get sent() {
      return Boolean(note);
    },
    update(fields) {
      Object.assign(data, fields);
      note?.update(fields);
    },
    finish(fields = {}) {
      Object.assign(data, fields);
      finished = true;
      note?.finish(fields);
    },
  };
}

/**
 * What can be done with a highlighted piece of text.
 * @returns {{kind: "term" | "passage" | "math", name: string} | null} null when nothing is offered
 */
export function classifySelection(text, mode) {
  // A few words are a term to define or look up; anything longer is a passage to summarize.
  const isTerm = text.length <= 80 && text.split(/\s+/).length <= 8 && /\p{L}{2}/u.test(text) && !/[.!?]\s/.test(text);
  const looksMath = mode === "claude" && /\$[^$]+\$|\\[a-zA-Z]{2,}|[=≤≥≈∝∑∏∫∂∇√∈]/u.test(text);
  if (!isTerm && !looksMath && text.length < 20) return null;
  // Two to four capitalised words with nothing else in them read as a person's name.
  const cleaned = isTerm ? text.replace(/[\d*†‡§¶,;]+/g, " ").replace(/\s+/g, " ").trim() : "";
  const isName = /^(\p{Lu}[\p{L}'’.-]*\s+){1,3}\p{Lu}[\p{L}'’-]+$/u.test(cleaned) && cleaned.length <= 40;
  // With summaries off, the only thing offered is an author's profile, which uses no AI.
  if (mode === "off" && !isName) return null;
  // A short selection that is mathematics is an equation to explain, not a term to look up.
  // (Only Claude can explain one; without it the selection is treated as before.)
  const isMath = mode === "claude" && text.length <= 300 && /\$[^$]+\$|\\[a-zA-Z]{2,}|[=≤≥≈∝∑∏∫∂∇√∈]|[α-ωΑ-Ω]/u.test(text) && !/[.!?]\s+\p{Lu}/u.test(text);
  if (isMath && !isName) return { kind: "math", name: "" };
  return { kind: isTerm ? "term" : "passage", name: isName ? cleaned : "" };
}

let selButton = null;
let selRectFn = null;
let selKeys = {}; // shortcut letter -> action, for the buttons currently showing
let summary = null; // { el, abort }

function hideSelectionButton() {
  selButton?.remove();
  selButton = null;
  selRectFn = null;
  selKeys = {};
  menuOpen = false;
}

// ---------------------------------------------------------------- the highlighter

let menuOpen = false; // the bar showing is a clicked highlight's menu, not a selection's actions
const PEN_KEY = "papertrail.pen";
const currentPen = () => penOf(localStorage.getItem(PEN_KEY));

/** One dot per pen colour. `onPick` gets the pen's id. */
export function penDots(onPick, { current = "", verb = "Highlight in" } = {}) {
  return h("span", { class: "sel-pens", role: "group", "aria-label": "Highlighter colour" }, PENS.map((pen) => h("button", {
    class: `sel-pen ${pen.id === current ? "current" : ""}`,
    style: `--pen: ${pen.chip}`,
    title: `${verb} ${pen.label.toLowerCase()}`,
    "aria-label": `${verb} ${pen.label.toLowerCase()}`,
    onclick: (e) => {
      e.stopPropagation();
      onPick(pen.id);
    },
  })));
}

/** The highlighter in the selection bar: a button for the pen last used, and a dot per colour. */
function highlightControls(sel) {
  const mark = (penId) => {
    localStorage.setItem(PEN_KEY, penId);
    hideSelectionButton();
    sidebar.highlight(sel, penId);
    // Drop the selection, so the new highlight shows in its own colour.
    sel.clear?.();
  };
  const pen = currentPen();
  const button = h("button", { class: "sel-action", title: `Highlight this in ${pen.label.toLowerCase()}. It stays on the paper and is listed in your notes (press H)` },
    h("kbd", { "aria-hidden": "true", style: `background: ${pen.chip}` }, "H"), "Highlight");
  button.addEventListener("click", () => mark(currentPen().id));
  selKeys.h = () => mark(currentPen().id);
  return [button, penDots(mark)];
}

function placeSelectionButton() {
  if (!selButton || !selRectFn) return;
  const rect = selRectFn();
  if (!rect || (rect.width === 0 && rect.height === 0)) return hideSelectionButton();
  const top = rect.bottom + 6 + selButton.offsetHeight > window.innerHeight - MARGIN ? rect.top - selButton.offsetHeight - 6 : rect.bottom + 6;
  selButton.style.left = `${clamp(rect.right - selButton.offsetWidth, MARGIN, window.innerWidth - selButton.offsetWidth - MARGIN)}px`;
  selButton.style.top = `${clamp(top, MARGIN, window.innerHeight - selButton.offsetHeight - MARGIN)}px`;
}

/** Turn the model's plain text ("- " bullets, blank-line paragraphs) into HTML. */
export function renderSummary(text, streaming) {
  const blocks = [];
  let list = null;
  for (const line of text.split("\n")) {
    const bullet = line.match(/^\s*[-•*]\s+(.*)$/);
    if (bullet) {
      if (!list) blocks.push((list = { items: [] }));
      list.items.push(bullet[1]);
    } else if (line.trim()) {
      list = null;
      blocks.push({ text: line.trim() });
    } else {
      list = null;
    }
  }
  // renderRich escapes the text and typesets any LaTeX in it.
  let html = blocks.map((b) => (b.items ? `<ul>${b.items.map((i) => `<li>${renderRich(i)}</li>`).join("")}</ul>` : `<p>${renderRich(b.text)}</p>`)).join("");
  if (streaming) html += '<span class="caret"></span>';
  return html;
}

function closeSummary({ keepRunning = false } = {}) {
  if (!summary) return;
  // A result sent to the sidebar while still loading keeps its request going.
  if (!keepRunning) summary.abort.abort();
  summary.el.remove();
  summary = null;
}

/**
 * A highlighted equation that is not LaTeX yet (text copied out of a PDF, where fractions,
 * subscripts and big brackets are flattened) is rewritten in LaTeX by the AI before it is explained.
 */
export const needsLatex = (sel) => sel.kind === "math" && !/\$[^$]+\$/.test(sel.text);

function openSummary(rect, { text, kind, paperTitle, mode, paper, anchor, context, task = "summarize" }) {
  closeSummary();
  const explaining = task === "explain";
  const isExtractive = mode === "extractive" && !explaining;
  const parts = makeCard("summary-card pinned");
  parts.kickerText.textContent = explaining ? "Explanation of your selection" : isExtractive ? "Key sentences from your selection" : "Summary of your selection";
  // A short selection with a formula in it is quoted whole: cutting through a formula leaves it unreadable.
  const quote = h("div", { class: "summary-quote", html: renderRich(text.length <= 600 && text.includes("$") ? text : truncate(text, 220)) });
  const waiting = () => h("div", { class: "skeleton" }, h("i"), h("i"), h("i"));
  const out = h("div", { class: "summary-text" }, waiting());
  const note = h("div", { class: "card-note" });
  parts.body.append(quote, out, note);
  const copyBtn = h("button", { class: "btn", disabled: true }, "Copy");
  const againBtn = h("button", { class: "btn", disabled: true }, "Redo");
  parts.actions.append(copyBtn);
  // The extractive method is deterministic: running it again gives the same sentences.
  if (!isExtractive) parts.actions.append(againBtn);
  overlay.append(parts.el);
  placeNear(parts.el, rect);

  const abort = new AbortController();
  summary = { el: parts.el, abort };
  parts.closeBtn.addEventListener("click", () => closeSummary());

  const handoff = sidebarHandoff({ kind: explaining ? "walkthrough" : "summary", title: truncate(text, 70), quote: text, paper, anchor });
  parts.actions.append(handoff.button);

  let finalText = "";
  // An explanation of an equation opens with the equation in LaTeX. Show that, typeset,
  // where the highlighted text was quoted, and the explanation itself below it.
  let latex = "";
  const show = (soFar, streaming) => {
    const { equation, rest } = explaining ? splitLeadEquation(soFar, { partial: streaming }) : { equation: "", rest: soFar };
    if (equation && equation !== latex) {
      latex = equation;
      quote.classList.add("equation");
      quote.title = `As highlighted: ${truncate(text, 300)}`;
      quote.innerHTML = renderRich(equation);
    }
    if (streaming && !rest.trim()) out.replaceChildren(waiting());
    else out.innerHTML = renderSummary(rest, streaming);
  };
  const runClaude = async () => {
    finalText = await streamSummary({ text, paperTitle, task, context, equation: explaining && needsLatex({ kind, text }) }, (soFar) => {
      const shown = soFar.replace(/\n\n\[error\][\s\S]*$/, "");
      show(shown, true);
      handoff.update({ text: shown });
    }, abort.signal);
    show(finalText, false);
    note.textContent = `Written by ${aiName()}.`;
    // The history keeps the readable form of the equation when there is one.
    recordHistory({ type: "highlight", ...paper, quote: explaining ? `Explained: ${latex || text}` : text, summary: latex ? splitLeadEquation(finalText).rest.trim() : finalText, method: "claude" });
  };
  const runExtractive = async () => {
    const result = await extractSummary({ text }, abort.signal);
    out.innerHTML = renderSummary(result.text, false);
    finalText = result.text;
    note.textContent = result.sourceLine;
    if (result.method !== "none") recordHistory({ type: "highlight", ...paper, quote: text, summary: result.text, method: "lexrank" });
  };
  const run = async () => {
    copyBtn.disabled = againBtn.disabled = true;
    note.textContent = "";
    try {
      await (isExtractive ? runExtractive() : runClaude());
      copyBtn.disabled = false;
      handoff.finish({ text: finalText, sourceLine: note.textContent, error: "" });
    } catch (err) {
      if (abort.signal.aborted) return;
      out.innerHTML = err.partial ? renderSummary(err.partial, false) : "";
      out.append(h("p", { class: "summary-error" }, err.message));
      // Sent to the sidebar while loading: the failure shows there. Otherwise there is nothing worth keeping.
      if (handoff.sent) handoff.finish({ text: err.partial || "", error: err.message });
    }
    againBtn.disabled = false;
    if (summary?.el === parts.el) placeNear(parts.el, rect);
  };
  copyBtn.addEventListener("click", async () => {
    await navigator.clipboard.writeText(finalText.trim());
    copyBtn.textContent = "Copied";
    setTimeout(() => (copyBtn.textContent = "Copy"), 1400);
  });
  againBtn.addEventListener("click", () => {
    out.replaceChildren(waiting());
    run();
  });
  run();
}

const waitingLines = () => h("div", { class: "skeleton" }, h("i"), h("i"), h("i"));

/** Open a card in the summary slot (one at a time) and return its parts. */
function openSlotCard(rect, kicker) {
  closeSummary();
  const parts = makeCard("summary-card pinned");
  parts.kickerText.textContent = kicker;
  overlay.append(parts.el);
  const abort = new AbortController();
  summary = { el: parts.el, abort };
  parts.closeBtn.addEventListener("click", () => closeSummary());
  const reflow = () => summary?.el === parts.el && placeNear(parts.el, rect);
  return { ...parts, abort, reflow, alive: () => summary?.el === parts.el };
}

const SOURCE_NOTE = {
  get claude() {
    return `Written by ${aiName()} for this passage.`;
  },
  wiktionary: "From Wiktionary",
  wikipedia: "From Wikipedia",
};

/** "From Wikipedia: Article ↗" for looked-up text; plain text otherwise. */
function sourceNote(result) {
  if (result.source === "claude") return SOURCE_NOTE.claude;
  if (!result.url) return SOURCE_NOTE[result.source] || "";
  return [`${SOURCE_NOTE[result.source]}: `, h("a", { href: result.url, target: "_blank", rel: "noopener" }, `${result.title} ↗`), ". No AI was used."];
}

/** The source of a looked-up text, in the shape a note stores. */
export function sourceFields(result) {
  if (result.source === "claude") return { sourceLine: SOURCE_NOTE.claude, sourceLabel: "", sourceUrl: "" };
  return { sourceLine: `${SOURCE_NOTE[result.source] || ""}${result.url ? ":" : "."}`, sourceLabel: result.url ? result.title || "" : "", sourceUrl: result.url || "" };
}

function openDefinition(rect, { text, context, about, paperTitle, mode, paper, anchor }) {
  const card = openSlotCard(rect, "Definition");
  const out = h("div", { class: "summary-text" }, waitingLines());
  const note = h("div", { class: "card-note" });
  card.body.append(h("h3", { class: "card-title" }, text), out, note);
  const handoff = sidebarHandoff({ kind: "define", title: text, paper, anchor });
  card.actions.append(handoff.button);
  card.reflow();

  defineTerm({ concept: text, context, about, paperTitle, mode }, card.abort.signal)
    .then((result) => {
      if (!result.text) {
        const message = result.error || "No dictionary or encyclopedia entry was found for this term.";
        out.replaceChildren(h("p", { class: "summary-error" }, message));
        handoff.finish({ error: message });
        return;
      }
      out.innerHTML = renderSummary(result.text, false);
      note.replaceChildren(...[sourceNote(result)].flat());
      recordHistory({ type: "highlight", ...paper, quote: `Definition: ${text}`, summary: result.text, method: result.source === "claude" ? "claude" : "wikipedia" });
      handoff.finish({ text: result.text, ...sourceFields(result) });
    })
    .catch((err) => {
      if (card.abort.signal.aborted) return;
      out.replaceChildren(h("p", { class: "summary-error" }, err.message));
      handoff.finish({ error: err.message });
    })
    .finally(card.reflow);
}

export function relatedRow(p, openBeside) {
  const target = p.openUrl || p.webUrl;
  const meta = [
    p.authors?.length ? `${p.authors.slice(0, 2).join(", ")}${p.authors.length > 2 ? ", et al." : ""}` : null,
    p.year,
    p.citationCount ? `${p.citationCount.toLocaleString()} citations` : null,
  ].filter(Boolean).join(" · ");
  const scholar = `https://scholar.google.com/scholar?q=${encodeURIComponent(p.title)}`;
  return h("div", { class: `rel-row ${p.verified ? "" : "unverified"}` },
    target && p.verified
      ? h("button", { class: "rel-title", title: "Open beside the paper you're reading", onclick: () => openBeside(target, { title: p.title }) }, p.title)
      : h("span", { class: "rel-title" }, p.title),
    meta && h("div", { class: "rel-meta" }, meta),
    p.why && h("div", { class: "rel-why" }, p.why),
    !p.verified && h("div", { class: "rel-meta" }, "Couldn't confirm this paper online. ", h("a", { href: scholar, target: "_blank", rel: "noopener" }, "Search Scholar ↗")),
  );
}

function openConcept(rect, { text, context, about, paperTitle, mode, paper, anchor, openBeside }) {
  const card = openSlotCard(rect, "Concept");
  const explain = h("div", { class: "summary-text" }, waitingLines());
  const explainNote = h("div", { class: "card-note" });
  const list = h("div", { class: "rel-list" }, waitingLines());
  const listNote = h("div", { class: "card-note" });
  card.body.append(h("h3", { class: "card-title" }, text), explain, explainNote, h("h4", { class: "card-subhead" }, "Related papers"), list, listNote);
  const handoff = sidebarHandoff({ kind: "explain", title: text, paper, anchor, text: "", papers: [], papersLine: "" });
  card.actions.append(handoff.button);
  card.reflow();

  const onEvent = (event) => {
    // Once sent to the sidebar the card is gone, but its results are still wanted.
    if (!card.alive() && !handoff.sent) return;
    if (event.type === "explanation") {
      if (event.text) {
        handoff.update({ text: event.text, ...sourceFields(event) });
        explain.innerHTML = renderSummary(event.text, false);
        explainNote.replaceChildren(...[sourceNote(event)].flat());
        recordHistory({ type: "highlight", ...paper, quote: `Concept: ${text}`, summary: event.text, method: event.source === "claude" ? "claude" : "wikipedia" });
      } else {
        const message = event.error || "No Wikipedia article matched this term.";
        explain.replaceChildren(h("p", { class: "summary-error" }, message));
        handoff.update({ error: message });
      }
    } else if (event.type === "papers") {
      list.replaceChildren(...(event.papers.length ? event.papers.map((p) => relatedRow(p, openBeside)) : [h("p", { class: "summary-error" }, "No related papers were found.")]));
      listNote.textContent = !event.papers.length ? ""
        : event.source === "claude" ? `Suggested by ${aiName()}, then checked against arXiv and Crossref.`
        : "Top matches from a literature search, most cited first. No AI was used.";
      handoff.update({ papers: event.papers, papersLine: !event.papers.length ? "No related papers were found." : listNote.textContent });
    } else if (event.type === "error") {
      list.replaceChildren(h("p", { class: "summary-error" }, event.error));
      handoff.update({ error: event.error });
    }
    card.reflow();
  };

  streamConcept({ concept: text, context, about, paperTitle, mode }, onEvent, card.abort.signal)
    .then(() => handoff.finish())
    .catch((err) => {
      if (card.abort.signal.aborted) return;
      explain.replaceChildren(h("p", { class: "summary-error" }, err.message));
      list.replaceChildren();
      card.reflow();
      handoff.finish({ error: err.message });
    });
}

const PLACE_KIND = { education: "school", company: "company", government: "government lab", facility: "research facility", nonprofit: "nonprofit", healthcare: "hospital" };
const placeLine = (p) => [p.name, PLACE_KIND[p.type], p.years].filter(Boolean).join(" · ");

/** How an author profile was arrived at, and how far to trust it. */
export function authorSourceLine(profile) {
  const parts = [];
  if (profile.byNameOnly) {
    const n = profile.namesakes;
    parts.push(`Matched by name only${n ? `, and ${n} other ${n === 1 ? "record shares" : "records share"} it` : ""}; this may be a different person.`);
  } else {
    parts.push("Matched to this paper's author list.");
  }
  if (profile.mixed) {
    parts.push(`OpenAlex files several people under this record, so only the ${profile.mixed.used} of ${profile.mixed.total} papers that connect to ${profile.byNameOnly ? "its best-known work" : "this paper's co-authors"} were used; newer work may be missing.`);
  } else if (profile.fromPapers) {
    parts.push("Places are counted from the affiliations on their papers (via OpenAlex); one seen on a single paper is left out.");
  } else {
    parts.push("Places are as OpenAlex lists them, which can lag or be wrong.");
  }
  return parts.join(" ");
}

/** The body of an author profile; also used for the track list in History. */
export function authorDetails(profile) {
  const stats = [
    profile.stats?.works ? `${profile.stats.works.toLocaleString()} papers` : null,
    profile.stats?.citations ? `${profile.stats.citations.toLocaleString()} citations` : null,
    profile.stats?.hIndex ? `h-index ${profile.stats.hIndex}` : null,
  ].filter(Boolean).join(" · ");
  const now = profile.current;
  // Places come from papers, so they stop when the papers do.
  const stale = Boolean(now?.asOf) && now.asOf < new Date().getFullYear() - 2;
  return [
    h("dl", { class: "author-facts" },
      profile.onPaper ? [h("dt", { title: "The affiliation recorded for them on the paper you are reading" }, "On this paper"), h("dd", {}, placeLine(profile.onPaper))] : null,
      h("dt", {}, stale ? "Last seen at" : "Now at"),
      h("dd", {},
        now ? placeLine(now) : "Not on record",
        (profile.also || []).map((p) => h("div", { class: "author-aside", title: "Also named on their recent papers" }, `also ${placeLine(p)}`)),
        stale && !profile.maybe ? h("div", { class: "author-aside" }, `No papers on record since ${now.asOf}, so they may have moved.`) : null,
      ),
      profile.maybe ? [
        h("dt", { title: "Named on a single newer paper: a move, or a mistake in the record" }, "Possibly now"),
        h("dd", {}, `${placeLine(profile.maybe)} · one paper`),
      ] : null,
      profile.previous?.length ? [h("dt", {}, "Before"), h("dd", {}, profile.previous.map((p) => h("div", {}, placeLine(p))))] : null,
      profile.topics?.length ? [h("dt", {}, "Works on"), h("dd", { class: "author-topics" }, profile.topics.map((t) => h("span", { class: "topic" }, t)))] : null,
    ),
    stats && h("div", { class: "card-meta" }, profile.mixed ? `${stats} (of the papers used)` : stats),
    h("div", { class: "author-links" }, (profile.links || []).map((l) =>
      h("a", { class: `btn ${l.search ? "quiet" : ""}`, href: l.url, target: "_blank", rel: "noopener", title: l.search ? "Opens a search; no profile link is on record" : l.url }, `${l.label} ↗`))),
  ];
}

function openAuthor(rect, { name, paperTitle, paper, paperDoi, anchor }) {
  const card = openSlotCard(rect, "Author");
  const title = h("h3", { class: "card-title" }, name);
  const body = h("div", {}, waitingLines());
  const note = h("div", { class: "card-note" });
  const others = h("div", { class: "author-others" });
  const buttons = h("span", { class: "author-buttons" });
  card.body.append(title, body, note, others);
  const handoff = sidebarHandoff({ kind: "author", title: name, paper, anchor });
  card.actions.append(handoff.button, buttons);
  card.reflow();

  let asked = 0;
  /** Look the name up; `authorId` picks one particular record among the people who share it. */
  const load = (authorId) => {
    const turn = ++asked;
    if (authorId) {
      body.replaceChildren(...[waitingLines()].flat());
      others.replaceChildren();
      buttons.replaceChildren();
      card.reflow();
    }
    const current = () => turn === asked && (card.alive() || handoff.sent);
    lookupAuthor({ name, paperTitle, arxivId: paper?.arxivId || "", doi: paperDoi || "", ...(authorId ? { authorId } : {}) })
      .then((profile) => {
        if (!current()) return;
        if (!profile.found) {
          const message = `No author record was found for “${name}”.`;
          body.replaceChildren(h("p", { class: "summary-error" }, message));
          handoff.finish({ error: message });
          return;
        }
        title.textContent = profile.name;
        body.replaceChildren(...authorDetails(profile).flat().filter(Boolean));
        note.classList.toggle("warn", Boolean(profile.byNameOnly || profile.mixed));
        note.textContent = authorSourceLine(profile);

        // A name alone is a guess: show who else it could be.
        others.replaceChildren(...(profile.byNameOnly && profile.others?.length ? [
          h("div", { class: "author-others-title" }, "Not them? Others with this name:"),
          ...profile.others.map((o) => h("button", { class: "author-other", title: "Show this person instead", onclick: () => load(o.id) },
            h("b", {}, o.name),
            h("span", {}, [o.place, o.topic, o.works ? `${o.works.toLocaleString()} papers` : null].filter(Boolean).join(" · ") || "No details on record"))),
        ] : []));

        let tracked = profile.tracked;
        const trackBtn = h("button", { class: "btn primary" });
        const paint = () => {
          trackBtn.textContent = tracked ? "Tracked ✓" : "Track author";
          trackBtn.title = tracked ? "Click to stop tracking" : "Add to your track list (History → Authors)";
          trackBtn.classList.toggle("primary", !tracked);
        };
        trackBtn.addEventListener("click", async () => {
          trackBtn.disabled = true;
          try {
            if (tracked) await removeHistory("author", profile.id);
            else await trackAuthor({ ...profile, seenIn: paperTitle });
            tracked = !tracked;
            profile.tracked = tracked;
            document.dispatchEvent(new CustomEvent("papertrail:history-changed"));
          } finally {
            trackBtn.disabled = false;
            paint();
          }
        });
        paint();
        handoff.finish({ title: profile.name, profile, sourceLine: note.textContent, error: "" });
        buttons.replaceChildren(
          trackBtn,
          h("button", { class: "btn", onclick: () => {
            closeSummary();
            document.dispatchEvent(new CustomEvent("papertrail:search", { detail: profile.name }));
          } }, "Find their papers"),
        );
      })
      .catch((err) => {
        if (turn !== asked) return;
        if (card.alive()) body.replaceChildren(h("p", { class: "summary-error" }, err.message));
        if (!card.abort.signal.aborted) handoff.finish({ error: err.message });
      })
      .finally(() => turn === asked && card.reflow());
  };
  load();
}

/** A chat about the highlighted text, in a floating card that can be sent to the sidebar. */
function openChat(rect, { text, context, around, paperTitle, paper, anchor }) {
  const card = openSlotCard(rect, `Chat with ${aiName()} about your selection`);
  const chat = { kind: "chat", title: truncate(text, 70), quote: text, context: around || context || "", paperTitle, paper, anchor, messages: [] };
  const scroller = card.el.querySelector(".card-scroll");
  const view = chatView(chat, {
    renderText: renderSummary,
    onResize: () => {
      card.reflow();
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    },
  });
  card.body.append(view.el);
  let moved = false;
  card.actions.append(h("button", {
    class: "btn",
    hidden: !sidebar,
    title: "Move this chat to the notes sidebar, where it is kept and can be continued later. Works while an answer is still being written.",
    onclick: () => {
      moved = true;
      sidebar.add(chat);
      closeSummary({ keepRunning: true });
    },
  }, "Send to sidebar"));
  // Closing the card without sending it anywhere ends the chat.
  card.abort.signal.addEventListener("abort", () => !moved && stopChat(chat));
  card.reflow();
  view.focus();
}

/** Explain a passage or an equation: the same card as a summary, asked to unpack instead of shorten. */
// An explanation is given the wider surroundings of the highlight, so it can say what each symbol means.
const openExplanation = (rect, sel) => openSummary(rect, { ...sel, context: sel.around || sel.context, task: "explain" });

export const selection = {
  /**
   * A view reports its current selection (or null when it is cleared).
   * A "term" (a few words) can be defined or looked up; a "passage" can be summarized.
   * @param {{text: string, kind: "term" | "passage", rectFn: () => DOMRect, paperTitle: string, mode: "claude" | "extractive", paper: object, context?: string, about?: string, openBeside: Function} | null} sel
   */
  update(sel) {
    hideSelectionButton();
    if (!sel) return;
    selRectFn = sel.rectFn;
    // Each action has a one-letter shortcut, shown on its button, that works while the buttons are up.
    const action = (label, title, run, key, kind) => {
      // The shortcut letter leads the label, as a small keycap.
      const button = h("button", { class: "sel-action", title: `${title} (press ${key.toUpperCase()})` }, h("kbd", { "aria-hidden": "true" }, key.toUpperCase()), label);
      const fire = () => {
        const rect = sel.rectFn();
        hideSelectionButton();
        // A follow-up on a note, or "open new results in the sidebar", goes to the sidebar.
        if (sidebar && (sel.parentNote || sidebar.capturesNew())) sidebar.run(kind, sel);
        else run(rect, sel);
      };
      button.addEventListener("click", fire);
      selKeys[key] = fire;
      return button;
    };
    const noAi = sel.mode === "extractive";
    const termActions = () => [
      action("Define", noAi ? "Look this term up in Wiktionary (no AI)" : "Define this term as the paper uses it", openDefinition, "d", "define"),
      action("Explain + related papers", noAi ? "Wikipedia's explanation and a literature search for this term (no AI)" : "Explain this concept and list papers about it", openConcept, "e", "explain"),
      ...(noAi ? [] : [chatAction()]),
    ];
    const explainAction = (title) => action("Explain", title, openExplanation, "e", "walkthrough");
    const chatAction = () => action("Ask", `Ask ${aiName()} about the highlighted text, in a chat that keeps it as context`, openChat, "c", "chat");
    const authorAction = () => action("Author", "Who this is: where they work, what they work on, and links (no AI)", openAuthor, "a", "author");
    // A name in the paper's author list is a person; elsewhere a name-like phrase could be either.
    // Text in a paper can always be highlighted; the other actions depend on what was selected.
    const canMark = Boolean(sidebar && sel.anchor && !sel.parentNote);
    const actions = sel.kind === "mark" ? []
      : sel.name
      ? (sel.inAuthors || sel.mode === "off" ? [authorAction()] : [authorAction(), ...termActions()])
      : sel.kind === "term" ? termActions()
      // An equation: there is nothing to shorten, so the offer is to explain it.
      : sel.kind === "math" ? [explainAction("Explain this equation: what each symbol stands for, what each term does, and why it is built this way"), chatAction()]
      : noAi ? [action("Key sentences", "Pick out the key sentences of the highlighted text (no AI)", openSummary, "s", "summary")]
      : [
          action("Summarize", "Shorten it: the main point of the highlighted text in a few lines, plus any contributions it states", openSummary, "s", "summary"),
          explainAction("Unpack it: what the highlighted text means, step by step, with its jargon, symbols and skipped steps spelled out (usually longer than the text)"),
          chatAction(),
        ];
    if (canMark) actions.push(...highlightControls(sel));
    if (!actions.length) return;
    selButton = h("div", { class: "sel-actions" }, actions);
    // Keep the selection alive while a button is pressed.
    selButton.addEventListener("mousedown", (e) => e.preventDefault());
    overlay.append(selButton);
    placeSelectionButton();
  },
  reposition: placeSelectionButton,
  closeSummary,
  /**
   * A small bar of controls beside a place in the paper that is not a selection
   * (a highlight that was clicked). It closes on Escape or a press anywhere else.
   */
  menu(rectFn, nodes) {
    hideSelectionButton();
    selRectFn = rectFn;
    selButton = h("div", { class: "sel-actions" }, nodes);
    menuOpen = true;
    overlay.append(selButton);
    placeSelectionButton();
  },
  closeMenu() {
    if (menuOpen) hideSelectionButton();
  },
  /**
   * A key was pressed while text is highlighted: D define, S summarize, A author, E explain, C chat.
   * @returns {boolean} whether the key ran an action
   */
  press(key) {
    const run = selButton && selKeys[key];
    if (!run) return false;
    run();
    return true;
  },
};

/** Run a highlight shortcut for a key event, unless it is a real shortcut or typing. */
export function highlightShortcut(e) {
  if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return false;
  if (e.target?.closest?.("input, textarea, select, [contenteditable]")) return false;
  if (!selection.press(e.key.toLowerCase())) return false;
  e.preventDefault();
  return true;
}

// ---------------------------------------------------------------- global dismissal

/** Called for a pointer press anywhere outside the cards (including inside papers). */
export function pressedOutside() {
  clearTimeout(showTimer);
  closeCurrent();
}

export function escapePressed() {
  if (current) closeCurrent();
  else if (summary) closeSummary();
  else hideSelectionButton();
}

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest?.(".card, .sel-actions")) pressedOutside();
  if (menuOpen && !e.target.closest?.(".sel-actions")) hideSelectionButton();
});
document.addEventListener("keydown", (e) => (e.key === "Escape" ? escapePressed() : highlightShortcut(e)));
window.addEventListener("resize", () => {
  current?.api.reflow();
  placeSelectionButton();
});
