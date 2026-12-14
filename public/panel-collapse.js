/**
 * Minimize / expand for every dashboard panel (UI only).
 * Adds a chevron button next to each panel's "enlarge" button. A collapsed panel keeps its header
 * (title, "last updated" line, buttons) and hides its content; polling keeps running underneath.
 * The collapsed set is remembered in localStorage.
 */
const STORAGE_KEY = "gke-top-ui-collapsed-panels";
const COLLAPSED_CLASS = "panel-collapsed";

const CHEVRON = `<svg class="icon-chevron" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>`;

function loadCollapsed() {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed(set) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    /* storage unavailable: the state just won't persist */
  }
}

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

function init() {
  const collapsed = loadCollapsed();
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

    setCollapsed(card, btn, collapsed.has(id));
    btn.addEventListener("click", () => {
      const next = !card.classList.contains(COLLAPSED_CLASS);
      setCollapsed(card, btn, next);
      if (next) collapsed.add(id);
      else collapsed.delete(id);
      saveCollapsed(collapsed);
    });
  }
}

init();
