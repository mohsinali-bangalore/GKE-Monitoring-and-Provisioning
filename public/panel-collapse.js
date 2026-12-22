/**
 * Minimize / expand for every dashboard panel (UI only).
 * Adds a chevron button next to each panel's "enlarge" button. A collapsed panel keeps its header
 * (title, "last updated" line, buttons) and hides its content; polling keeps running underneath.
 *
 * Which panels are minimized is part of the user's saved layout (see profile-menu.js), so it is not kept
 * in the browser any more. Other modules read / set it through the exports below and listen for the
 * "panel-layout-change" event on `document`.
 */
const COLLAPSED_CLASS = "panel-collapsed";
export const LAYOUT_CHANGE_EVENT = "panel-layout-change";

const CHEVRON = `<svg class="icon-chevron" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>`;

/** id -> { card, btn } */
const panels = new Map();

/** Charts measured while hidden have no size; re-measure once the panel is visible again. */
function resizeChartsIn(card) {
  if (typeof Chart === "undefined") return;
  requestAnimationFrame(() => {
    for (const canvas of card.querySelectorAll("canvas")) Chart.getChart(canvas)?.resize();
  });
}

function setCollapsed(card, btn, collapsed) {
  card.classList.toggle(COLLAPSED_CLASS, collapsed);
  const title = card.querySelector(".panel-head h2")?.textContent?.trim().replace(/\s+/g, " ") || "panel";
  btn.setAttribute("aria-expanded", String(!collapsed));
  const label = collapsed ? `Expand ${title}` : `Minimize ${title}`;
  btn.setAttribute("aria-label", label);
  btn.title = collapsed ? "Expand" : "Minimize";
  if (!collapsed) resizeChartsIn(card);
}

/** Ids of the panels that are currently minimized, sorted. */
export function getCollapsedPanels() {
  return [...panels].filter(([, p]) => p.card.classList.contains(COLLAPSED_CLASS)).map(([id]) => id).sort();
}

/** Minimize exactly the given panels and expand all others (unknown ids are ignored). */
export function setCollapsedPanels(ids) {
  const want = new Set(ids);
  for (const [id, { card, btn }] of panels) setCollapsed(card, btn, want.has(id));
}

function init() {
  for (const card of document.querySelectorAll("main.grid article.card[data-panel]")) {
    const id = card.dataset.panel;
    const enlarge = card.querySelector(".panel-head .panel-enlarge");
    if (!id || !enlarge) continue;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "panel-collapse";
    btn.innerHTML = CHEVRON;
    const body = card.querySelector(":scope > .panel-body");
    if (body?.id) btn.setAttribute("aria-controls", body.id);
    enlarge.before(btn);

    panels.set(id, { card, btn });
    setCollapsed(card, btn, false);
    btn.addEventListener("click", () => {
      setCollapsed(card, btn, !card.classList.contains(COLLAPSED_CLASS));
      document.dispatchEvent(new Event(LAYOUT_CHANGE_EVENT));
    });
  }

  // Earlier versions remembered this in the browser; the saved layout in the profile replaces it.
  try {
    localStorage.removeItem("gke-top-ui-collapsed-panels");
  } catch {
    /* storage unavailable */
  }
}

init();
