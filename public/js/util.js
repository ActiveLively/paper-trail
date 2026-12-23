// Small DOM and text helpers shared by the UI modules.

/** h("div", {class: "x", onclick: fn}, child, "text") */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "html") el.innerHTML = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child);
  }
  return el;
}

export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

export const squish = (s) => (s || "").replace(/\s+/g, " ").trim();

export function truncate(s, max) {
  s = squish(s);
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

export function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const ICONS = {
  split: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M3.5 12h17"/>',
  duplicate: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M12 3.5v17"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.500v-11A1.5 1.5 0 0 1 5.500 6H10"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  folder: '<path d="M3.5 7.500A1.500 1.500 0 0 1 5 6h4l2 2.200h8a1.500 1.500 0 0 1 1.500 1.500v7.800A1.500 1.500 0 0 1 19 19H5a1.500 1.500 0 0 1-1.500-1.500z"/><path d="M12 11.500v4M10 13.500h4"/>',
  map: '<path d="M4 6h16M8 12h12M12 18h8"/><circle cx="4" cy="12" r="0.6"/><circle cx="8" cy="18" r="0.6"/>',
  spark: '<path d="M12 2l2.2 6.300L20.500 10.500l-6.300 2.200L12 19l-2.200-6.300L3.500 10.500l6.300-2.200z" stroke="none"/>',
};

export function icon(name) {
  const span = document.createElement("span");
  span.style.display = "contents";
  span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
  return span.firstChild;
}

/** Drag helper: calls onMove(dx, dy) until the pointer is released. */
export function drag(event, { axis, onMove, onEnd }) {
  event.preventDefault();
  const startX = event.clientX;
  const startY = event.clientY;
  document.body.classList.add("dragging", axis === "x" ? "dragging-col" : "dragging-row");
  const move = (e) => onMove(e.clientX - startX, e.clientY - startY);
  const up = () => {
    document.body.classList.remove("dragging", "dragging-col", "dragging-row");
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    onEnd?.();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/**
 * The colour of a note and of its highlight in the paper. Each new note steps the hue
 * by the golden angle, so consecutive notes are far apart on the colour wheel and a
 * long list still avoids near-identical neighbours.
 * @param {number} tone  the note's running number
 * @param {"mark" | "solid"} use  translucent for text highlights, solid for the sidebar
 */
export function noteColor(tone, use = "mark") {
  const hue = Math.round(((Number(tone) || 0) * 137.508) % 360);
  // Alternate lightness as well, so two notes that land on similar hues still differ.
  const light = (Number(tone) || 0) % 2 ? 58 : 68;
  // A light wash, so the text stays easy to read through it (lines in a PDF overlap a little, which doubles it there).
  return use === "solid" ? `hsl(${hue} 72% ${light - 14}%)` : `hsl(${hue} 90% ${light - 6}% / 0.2)`;
}

// What the interface calls the AI in use: "Claude", or "ChatGPT" when OpenAI is the provider.
let currentAi = "Claude";
export const aiName = () => currentAi;
export const setAiName = (name) => {
  currentAi = name || "Claude";
};

/** The last `max` characters of a text, without leaving half a word or half a formula at the cut. */
export function clipStart(text, max) {
  text = String(text ?? "").trim();
  if (text.length <= max) return text;
  let cut = text.slice(-max).replace(/^\S*\s+/, "");
  if ((cut.match(/\$/g) || []).length % 2) cut = cut.slice(cut.indexOf("$") + 1).trimStart();
  return `… ${cut}`;
}

/** The first `max` characters of a text, without leaving half a word or half a formula at the cut. */
export function clipEnd(text, max) {
  text = String(text ?? "").trim();
  if (text.length <= max) return text;
  let cut = text.slice(0, max).replace(/\s+\S*$/, "");
  if ((cut.match(/\$/g) || []).length % 2) cut = cut.slice(0, cut.lastIndexOf("$")).trimEnd();
  return `${cut} …`;
}

/**
 * What surrounds a highlight, written out for the AI: the text before it, the text
 * after it, and sentences from elsewhere in the paper that mention its symbols.
 * This is what lets an explanation say what each variable of an equation means.
 */
export function composeAround({ before = "", after = "", elsewhere = [] }) {
  const parts = [];
  if (before) parts.push(`Text before the highlight:\n${before}`);
  if (after) parts.push(`Text after the highlight:\n${after}`);
  if (elsewhere.length) parts.push(`Elsewhere in the paper, sentences that mention the same symbols:\n${elsewhere.map((line) => `- ${line}`).join("\n")}`);
  return parts.join("\n\n");
}

/**
 * Highlighter pens. `mark` is the tint painted over the paper's text (`markPdf` is lighter,
 * because neighbouring lines of a PDF overlap and double it), `chip` the colour of the
 * pen's button, `solid` the stripe on the highlight's note.
 */
export const PENS = [
  { id: "yellow", label: "Yellow", mark: "rgb(255 214 10 / 0.42)", markPdf: "rgb(255 214 10 / 0.3)", chip: "#ffd60a", solid: "#d9a400" },
  { id: "green", label: "Green", mark: "rgb(74 222 128 / 0.4)", markPdf: "rgb(74 222 128 / 0.28)", chip: "#6ee7a0", solid: "#2f9e58" },
  { id: "blue", label: "Blue", mark: "rgb(96 165 250 / 0.38)", markPdf: "rgb(96 165 250 / 0.27)", chip: "#93c5fd", solid: "#3b7fd9" },
  { id: "pink", label: "Pink", mark: "rgb(244 114 182 / 0.36)", markPdf: "rgb(244 114 182 / 0.26)", chip: "#f9a8d4", solid: "#d6468f" },
];
export const penOf = (id) => PENS.find((pen) => pen.id === id) || PENS[0];

/** The colour of a note's passage in the paper: its pen for a highlight, otherwise one worked out from its number. */
export function passageColor(note, use = "mark") {
  if (note?.kind === "highlight") return penOf(note.color)[use] || penOf(note.color).mark;
  return noteColor(note?.tone, use === "solid" ? "solid" : "mark");
}
