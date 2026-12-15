// The paper map: a web of the papers in your bank and how they relate.
//
// An arrow from A to B means A cites B. A dashed line means the two papers
// share an author. Papers are coloured by project. Drag to pan, scroll or pinch
// to zoom, drag a paper to move it, click one for its details and connections.

import { h, clamp, truncate } from "./util.js";
import { getGraph } from "./api.js";
import { openProjectMenu } from "./projects.js";

const SVG = "http://www.w3.org/2000/svg";
const PALETTE = ["#2f6bd8", "#d2571b", "#1f9254", "#a63fc0", "#c08a12", "#1493a8", "#d13a5e", "#6b8e1f"];
const NEUTRAL = "#8d887c";

const svg = (tag, attrs = {}, ...children) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  el.append(...children.filter((c) => c != null));
  return el;
};

/**
 * Place nodes so linked papers sit together and everything is spread out
 * (Fruchterman–Reingold). Runs to completion in one go; a few hundred papers take milliseconds.
 */
function layout(nodes, edges, width, height) {
  const n = nodes.length;
  if (!n) return;
  const index = new Map(nodes.map((d, i) => [d.id, i]));
  // The distance linked papers settle at. Bounded, so a handful of papers stay a
  // readable cluster instead of being flung to the corners of a large window.
  const ideal = clamp(Math.sqrt((width * height) / n) * 0.6, 70, 130);
  nodes.forEach((d, i) => {
    // Start on a spiral: the same papers always come out in the same arrangement.
    const angle = i * 2.399963;
    const radius = ideal * 0.9 * Math.sqrt(i + 0.5);
    d.x = Math.cos(angle) * radius;
    d.y = Math.sin(angle) * radius;
  });
  const reach = (ideal * 2.6) ** 2;
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);
  const ROUNDS = 300;
  for (let round = 0; round < ROUNDS; round++) {
    dx.fill(0);
    dy.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let ex = nodes[i].x - nodes[j].x;
        let ey = nodes[i].y - nodes[j].y;
        const d2 = ex * ex + ey * ey || 0.01;
        // Papers only push each other apart at close range; distant groups are left alone,
        // so unrelated clusters sit near one another instead of at opposite ends.
        if (d2 > reach) continue;
        const push = (ideal * ideal) / d2;
        ex *= push;
        ey *= push;
        dx[i] += ex; dy[i] += ey;
        dx[j] -= ex; dy[j] -= ey;
      }
    }
    for (const e of edges) {
      const a = index.get(e.source);
      const b = index.get(e.target);
      const ex = nodes[a].x - nodes[b].x;
      const ey = nodes[a].y - nodes[b].y;
      const d = Math.sqrt(ex * ex + ey * ey) || 0.01;
      // Citations pull harder than a shared author.
      const pull = (d / ideal) * (e.kind === "cites" ? 1 : 0.45);
      dx[a] -= ex * pull; dy[a] -= ey * pull;
      dx[b] += ex * pull; dy[b] += ey * pull;
    }
    const heat = ideal * 0.9 * (1 - round / ROUNDS) + 0.4;
    for (let i = 0; i < n; i++) {
      // A pull to the middle keeps unconnected papers from drifting away.
      dx[i] -= nodes[i].x * 0.12;
      dy[i] -= nodes[i].y * 0.12;
      const len = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]) || 0.01;
      const step = Math.min(len, heat);
      nodes[i].x += (dx[i] / len) * step;
      nodes[i].y += (dy[i] / len) * step;
    }
  }
}

export function initGraph(app) {
  const root = document.getElementById("graph");
  const button = document.getElementById("map-btn");
  const canvas = document.getElementById("graph-svg");
  const side = document.getElementById("graph-side");
  const legend = document.getElementById("graph-legend");
  const empty = document.getElementById("graph-empty");
  const filter = document.getElementById("graph-filter");
  const showAuthors = document.getElementById("graph-authors");
  const showLonely = document.getElementById("graph-lonely");
  const count = document.getElementById("graph-count");

  let data = { nodes: [], edges: [], projects: [] };
  let view = { x: 0, y: 0, k: 1 };
  let shown = { nodes: [], edges: [] };
  let selected = null;
  let viewport = null;
  const els = new Map(); // node id -> {g, node}
  let lines = []; // {el, edge}

  const colorOf = (node) => {
    const at = data.projects.findIndex((p) => node.projects.includes(p.id));
    return at >= 0 ? PALETTE[at % PALETTE.length] : NEUTRAL;
  };
  const radiusOf = (node) => 6 + Math.min(12, 2.4 * Math.sqrt(node.degree || 0));
  const labelOf = (node) => node.nickname || truncate(node.title, 30);

  const applyView = () => viewport?.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);

  function fit() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!shown.nodes.length || !width) return;
    const xs = shown.nodes.map((d) => d.x);
    const ys = shown.nodes.map((d) => d.y);
    // Room on the right for the labels, which extend past their circles.
    const [x0, x1, y0, y1] = [Math.min(...xs) - 50, Math.max(...xs) + 210, Math.min(...ys) - 40, Math.max(...ys) + 50];
    view.k = clamp(Math.min(width / (x1 - x0), height / (y1 - y0)), 0.15, 1.35);
    view.x = width / 2 - ((x0 + x1) / 2) * view.k;
    view.y = height / 2 - ((y0 + y1) / 2) * view.k;
    applyView();
  }

  /** Line from the edge of one circle to the edge of the other, so arrowheads stay visible. */
  function placeLine({ el, edge }) {
    const a = els.get(edge.source).node;
    const b = els.get(edge.target).node;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const d = Math.sqrt(ex * ex + ey * ey) || 1;
    const ra = radiusOf(a);
    const rb = radiusOf(b) + (edge.kind === "cites" ? 5 : 0);
    el.setAttribute("x1", a.x + (ex / d) * ra);
    el.setAttribute("y1", a.y + (ey / d) * ra);
    el.setAttribute("x2", b.x - (ex / d) * rb);
    el.setAttribute("y2", b.y - (ey / d) * rb);
  }

  const neighbours = (id) => {
    const set = new Set([id]);
    for (const e of shown.edges) {
      if (e.source === id) set.add(e.target);
      if (e.target === id) set.add(e.source);
    }
    return set;
  };

  /** Fade everything that is not `id` or directly linked to it; null clears. */
  function focus(id) {
    const keep = id ? neighbours(id) : null;
    for (const [nodeId, { g }] of els) g.classList.toggle("faded", Boolean(keep) && !keep.has(nodeId));
    for (const { el, edge } of lines) el.classList.toggle("faded", Boolean(keep) && edge.source !== id && edge.target !== id);
    for (const [nodeId, { g }] of els) g.classList.toggle("selected", nodeId === selected);
  }

  function select(id, { center = false } = {}) {
    selected = id;
    focus(id);
    renderSide();
    if (center && id) {
      const { width, height } = canvas.getBoundingClientRect();
      const node = els.get(id).node;
      view.x = width / 2 - node.x * view.k;
      view.y = height / 2 - node.y * view.k;
      applyView();
    }
  }

  function renderSide() {
    const node = selected && els.get(selected)?.node;
    side.hidden = !node;
    if (!node) return;
    const linked = (test) => shown.edges.filter(test).map((e) => els.get(e.source === node.id ? e.target : e.source).node);
    const group = (label, list) => list.length && [
      h("div", { class: "card-subhead" }, `${label} (${list.length})`),
      h("div", { class: "rel-list" }, list.map((other) => h("button", { class: "rel-title", onclick: () => select(other.id, { center: true }) }, other.title))),
    ];
    const projects = data.projects.filter((p) => node.projects.includes(p.id)).map((p) => p.name);
    const saveBtn = h("button", { class: "btn", "data-project-menu": true }, "Project");
    saveBtn.addEventListener("click", () => openProjectMenu(saveBtn.getBoundingClientRect(), { title: node.title, url: node.url, webUrl: node.url, arxivId: node.arxivId || "", authors: node.authors, year: node.year, nickname: node.nickname }));
    side.replaceChildren(
      h("button", { class: "card-close graph-side-close", "aria-label": "Close details", onclick: () => select(null) }, "×"),
      h("h3", { class: "card-title" }, node.title),
      node.nickname && h("div", { class: "card-row" }, h("span", { class: "chip" }, h("small", {}, "known as"), node.nickname)),
      h("div", { class: "card-meta" }, [node.authors?.length ? `${node.authors.slice(0, 3).join(", ")}${node.authors.length > 3 ? ", et al." : ""}` : null, node.year, node.opened ? "opened" : null, projects.length ? `in ${projects.join(", ")}` : null].filter(Boolean).join(" · ")),
      node.summary && h("p", { class: "hist-summary" }, truncate(node.summary, 320)),
      h("div", { class: "hist-actions" },
        node.url && h("button", { class: "btn primary", onclick: () => {
          hide();
          app.openPaper(node.url, { title: node.title, nickname: node.nickname });
        } }, "Open"),
        node.url && saveBtn,
      ),
      ...[
        group("Cites", linked((e) => e.kind === "cites" && e.source === node.id)),
        group("Cited by", linked((e) => e.kind === "cites" && e.target === node.id)),
        group("Shares an author with", linked((e) => e.kind === "author" && (e.source === node.id || e.target === node.id))),
      ].flat().filter(Boolean),
    );
  }

  function draw() {
    // Which papers and links are on show.
    const project = filter.value;
    let nodes = data.nodes.filter((n) => project === "all" || n.projects.includes(project));
    const ids = new Set(nodes.map((n) => n.id));
    let edges = data.edges.filter((e) => ids.has(e.source) && ids.has(e.target) && (showAuthors.checked || e.kind === "cites"));
    const degree = new Map();
    for (const e of edges) {
      degree.set(e.source, (degree.get(e.source) || 0) + 1);
      degree.set(e.target, (degree.get(e.target) || 0) + 1);
    }
    nodes = nodes.map((n) => ({ ...n, degree: degree.get(n.id) || 0 }));
    const connected = nodes.filter((n) => n.degree).length;
    if (!showLonely.checked) nodes = nodes.filter((n) => n.degree);
    shown = { nodes, edges };
    if (selected && !nodes.some((n) => n.id === selected)) selected = null;

    count.textContent = data.nodes.length ? `${nodes.length} ${nodes.length === 1 ? "paper" : "papers"} · ${edges.length} ${edges.length === 1 ? "link" : "links"}` : "";
    empty.hidden = nodes.length > 0;
    if (!nodes.length) {
      empty.textContent = !data.nodes.length
        ? "No papers yet. Open papers, hover their citations, or add papers to a project, and they will appear here."
        : connected === 0 && !showLonely.checked
          ? "None of these papers are linked yet. Links appear when a paper you opened cites another paper in your bank, or two papers share an author. Tick “Unconnected papers” to see them all."
          : "No papers match this filter.";
    }

    const { width, height } = canvas.getBoundingClientRect();
    layout(nodes, edges, Math.max(width, 400), Math.max(height, 300));

    els.clear();
    viewport = svg("g", { class: "graph-viewport" });
    const lineEls = edges.map((edge) => ({ edge, el: svg("line", { class: `graph-edge ${edge.kind}`, "marker-end": edge.kind === "cites" ? "url(#graph-arrow)" : null }) }));
    const labelAll = nodes.length <= 45;
    const nodeEls = nodes.map((node) => {
      const g = svg("g", { class: `graph-node ${node.opened ? "opened" : ""}`, transform: `translate(${node.x},${node.y})`, tabindex: "0", role: "button", "aria-label": node.title },
        svg("title", {}, node.title),
        svg("circle", { r: radiusOf(node), fill: colorOf(node) }),
        labelAll || node.degree >= 1 ? svg("text", { x: radiusOf(node) + 4, y: 4 }, labelOf(node)) : null,
      );
      els.set(node.id, { g, node });
      return g;
    });
    lines = lineEls;
    viewport.append(...lineEls.map((l) => l.el), ...nodeEls);
    canvas.replaceChildren(
      svg("defs", {}, svg("marker", { id: "graph-arrow", viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" }, svg("path", { d: "M0 1 L9 5 L0 9 z", class: "graph-arrowhead" }))),
      viewport,
    );
    lines.forEach(placeLine);
    fit();
    focus(selected);
    renderSide();

    legend.replaceChildren(
      h("span", { class: "legend-item" }, h("i", { class: "legend-line cites" }), "A → B: A cites B"),
      showAuthors.checked && h("span", { class: "legend-item" }, h("i", { class: "legend-line author" }), "shared author"),
      h("span", { class: "legend-item" }, h("i", { class: "legend-dot ring" }), "opened by you"),
      ...data.projects.map((p, i) => h("span", { class: "legend-item" }, h("i", { class: "legend-dot", style: `background:${PALETTE[i % PALETTE.length]}` }), p.name)),
    );
  }

  // ------------------------------------------------------------ pointer: pan, zoom, drag, click

  let drag = null;
  canvas.addEventListener("pointerdown", (e) => {
    const g = e.target.closest?.(".graph-node");
    const id = g && [...els].find(([, v]) => v.g === g)?.[0];
    drag = { id, startX: e.clientX, startY: e.clientY, viewX: view.x, viewY: view.y, moved: false, node: id ? els.get(id).node : null };
    if (drag.node) Object.assign(drag, { nodeX: drag.node.x, nodeY: drag.node.y });
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const mx = e.clientX - drag.startX;
    const my = e.clientY - drag.startY;
    if (Math.abs(mx) + Math.abs(my) > 4) drag.moved = true;
    if (!drag.moved) return;
    if (drag.node) {
      drag.node.x = drag.nodeX + mx / view.k;
      drag.node.y = drag.nodeY + my / view.k;
      els.get(drag.id).g.setAttribute("transform", `translate(${drag.node.x},${drag.node.y})`);
      lines.filter((l) => l.edge.source === drag.id || l.edge.target === drag.id).forEach(placeLine);
    } else {
      view.x = drag.viewX + mx;
      view.y = drag.viewY + my;
      applyView();
    }
  });
  canvas.addEventListener("pointerup", () => {
    if (drag && !drag.moved) select(drag.id || null);
    drag = null;
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const k = clamp(view.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)), 0.12, 4);
    // Keep the point under the pointer where it is.
    view.x = px - ((px - view.x) / view.k) * k;
    view.y = py - ((py - view.y) / view.k) * k;
    view.k = k;
    applyView();
  }, { passive: false });
  canvas.addEventListener("mouseover", (e) => {
    const g = e.target.closest?.(".graph-node");
    if (g && !drag && !selected) focus([...els].find(([, v]) => v.g === g)?.[0]);
  });
  canvas.addEventListener("mouseout", (e) => {
    if (e.target.closest?.(".graph-node") && !selected) focus(null);
  });
  canvas.addEventListener("keydown", (e) => {
    const g = e.target.closest?.(".graph-node");
    if (g && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      select([...els].find(([, v]) => v.g === g)?.[0]);
    }
  });

  // ------------------------------------------------------------ open / close

  async function show() {
    root.hidden = false;
    button.setAttribute("aria-pressed", "true");
    try {
      data = await getGraph();
    } catch (err) {
      empty.hidden = false;
      empty.textContent = `Couldn't load your papers: ${err.message}`;
      return;
    }
    const before = filter.value || "all";
    filter.replaceChildren(h("option", { value: "all" }, "All papers"), ...data.projects.map((p) => h("option", { value: p.id }, `Project: ${p.name}`)));
    filter.value = [...filter.options].some((o) => o.value === before) ? before : "all";
    draw();
  }

  function hide() {
    root.hidden = true;
    button.setAttribute("aria-pressed", "false");
  }

  button.addEventListener("click", () => (root.hidden ? show() : hide()));
  document.getElementById("graph-close").addEventListener("click", hide);
  for (const control of [filter, showAuthors, showLonely]) control.addEventListener("change", draw);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !root.hidden && !document.querySelector("#overlay .card")) (selected ? select(null) : hide());
  });
  // A paper was filed in a project from the map's own panel: recolour.
  document.addEventListener("papertrail:history-changed", () => !root.hidden && show());

  return { show, hide };
}
