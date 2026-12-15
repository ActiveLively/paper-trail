// Floating UI that sits above the papers: the hover card for links, the
// "Summarize" button that follows a text selection, and the summary card.
// Everything is positioned in viewport coordinates inside #overlay.

import { h, clamp, truncate , aiName } from "./util.js";
import { chatView, stopChat } from "./chat.js";
import { streamSummary, extractSummary, defineTerm, streamConcept, recordHistory, lookupAuthor, trackAuthor, removeHistory } from "./api.js";
import { renderRich } from "./math.js";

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

function openSummary(rect, { text, paperTitle, mode, paper, anchor, context, task = "summarize" }) {
  closeSummary();
  const explaining = task === "explain";
  const isExtractive = mode === "extractive" && !explaining;
  const parts = makeCard("summary-card pinned");
  parts.kickerText.textContent = explaining ? "Explanation of your selection" : isExtractive ? "Key sentences from your selection" : "Summary of your selection";
  const quote = h("div", { class: "summary-quote", html: renderRich(truncate(text, 220)) });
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
  const runClaude = async () => {
    finalText = await streamSummary({ text, paperTitle, task, context }, (soFar) => {
      const shown = soFar.replace(/\n\n\[error\][\s\S]*$/, "");
      out.innerHTML = renderSummary(shown, true);
      handoff.update({ text: shown });
    }, abort.signal);
    out.innerHTML = renderSummary(finalText, false);
    note.textContent = `Written by ${aiName()}.`;
    recordHistory({ type: "highlight", ...paper, quote: explaining ? `Explained: ${text}` : text, summary: finalText, method: "claude" });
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

/** The body of an author profile; also used for the track list in History. */
export function authorDetails(profile) {
  const stats = [
    profile.stats?.works ? `${profile.stats.works.toLocaleString()} papers` : null,
    profile.stats?.citations ? `${profile.stats.citations.toLocaleString()} citations` : null,
    profile.stats?.hIndex ? `h-index ${profile.stats.hIndex}` : null,
  ].filter(Boolean).join(" · ");
  return [
    h("dl", { class: "author-facts" },
      h("dt", {}, "Now at"), h("dd", {}, profile.current ? placeLine(profile.current) : "Not on record"),
      profile.previous?.length ? [h("dt", {}, "Before"), h("dd", {}, profile.previous.map((p) => h("div", {}, placeLine(p))))] : null,
      profile.topics?.length ? [h("dt", {}, "Works on"), h("dd", { class: "author-topics" }, profile.topics.map((t) => h("span", { class: "topic" }, t)))] : null,
    ),
    stats && h("div", { class: "card-meta" }, stats),
    h("div", { class: "author-links" }, (profile.links || []).map((l) =>
      h("a", { class: `btn ${l.search ? "quiet" : ""}`, href: l.url, target: "_blank", rel: "noopener", title: l.search ? "Opens a search; no profile link is on record" : l.url }, `${l.label} ↗`))),
  ];
}

function openAuthor(rect, { name, paperTitle, paper, paperDoi, anchor }) {
  const card = openSlotCard(rect, "Author");
  const title = h("h3", { class: "card-title" }, name);
  const body = h("div", {}, waitingLines());
  const note = h("div", { class: "card-note" });
  card.body.append(title, body, note);
  const handoff = sidebarHandoff({ kind: "author", title: name, paper, anchor });
  card.actions.append(handoff.button);
  card.reflow();

  lookupAuthor({ name, paperTitle, arxivId: paper?.arxivId || "", doi: paperDoi || "" })
    .then((profile) => {
      if (!card.alive() && !handoff.sent) return;
      if (!profile.found) {
        const message = `No author record was found for “${name}”.`;
        body.replaceChildren(h("p", { class: "summary-error" }, message));
        handoff.finish({ error: message });
        return;
      }
      title.textContent = profile.name;
      body.replaceChildren(...authorDetails(profile).flat().filter(Boolean));
      note.classList.toggle("warn", profile.byNameOnly);
      note.textContent = profile.byNameOnly
        ? `Matched by name only${profile.namesakes ? `, and ${profile.namesakes} other ${profile.namesakes === 1 ? "author shares" : "authors share"} it` : ""}; this may be a different person. From OpenAlex.`
        : "Matched to this paper's author list. Affiliations are from OpenAlex, which infers them from papers and can lag.";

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
      handoff.finish({ title: profile.name, profile, sourceLine: note.textContent });
      card.actions.append(
        trackBtn,
        h("button", { class: "btn", onclick: () => {
          closeSummary();
          document.dispatchEvent(new CustomEvent("papertrail:search", { detail: profile.name }));
        } }, "Find their papers"),
      );
    })
    .catch((err) => {
      if (card.alive()) body.replaceChildren(h("p", { class: "summary-error" }, err.message));
      if (!card.abort.signal.aborted) handoff.finish({ error: err.message });
    })
    .finally(card.reflow);
}

/** A chat about the highlighted text, in a floating card that can be sent to the sidebar. */
function openChat(rect, { text, context, paperTitle, paper, anchor }) {
  const card = openSlotCard(rect, `Chat with ${aiName()} about your selection`);
  const chat = { kind: "chat", title: truncate(text, 70), quote: text, context: context || "", paperTitle, paper, anchor, messages: [] };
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
const openExplanation = (rect, sel) => openSummary(rect, { ...sel, task: "explain" });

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
    const actions = sel.name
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
    selButton = h("div", { class: "sel-actions" }, actions);
    // Keep the selection alive while a button is pressed.
    selButton.addEventListener("mousedown", (e) => e.preventDefault());
    overlay.append(selButton);
    placeSelectionButton();
  },
  reposition: placeSelectionButton,
  closeSummary,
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
});
document.addEventListener("keydown", (e) => (e.key === "Escape" ? escapePressed() : highlightShortcut(e)));
window.addEventListener("resize", () => {
  current?.api.reflow();
  placeSelectionButton();
});
