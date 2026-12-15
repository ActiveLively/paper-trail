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
