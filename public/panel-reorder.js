/**
 * Rearrange the dashboard panels (UI only).
 *  - Each panel gets a grip handle at the left of its header. Drag it onto another panel; a bar shows
 *    where the panel will land (left/right of a half-width panel, above/below a full-width one).
 *  - Keyboard: focus a handle and press the arrow keys to move the panel one step earlier / later.
 *  - The order is remembered in localStorage. "Reset layout" (header) appears once the order was changed.
 * Panels are only moved in the DOM, so polling, charts and collapse state are untouched.
 */
const STORAGE_KEY = "gke-top-ui-panel-order";

const GRIP = `<svg class="icon-grip" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>`;

const grid = document.querySelector("main.grid");
const cards = () => [...grid.querySelectorAll(":scope > article.card[data-panel]")];
const ids = () => cards().map((c) => c.dataset.panel);

function loadOrder() {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveOrder() {
  try {
    if (sameOrder(ids(), defaultOrder)) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(ids()));
  } catch {
    /* storage unavailable: the order just won't persist */
  }
  syncResetButton();
}

const sameOrder = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

let defaultOrder = [];
let resetBtn = null;
let live = null;

function titleOf(card) {
  return card.querySelector(".panel-head h2")?.textContent?.trim().replace(/\s+/g, " ") || "panel";
}

function applyOrder(order) {
  const byId = new Map(cards().map((c) => [c.dataset.panel, c]));
  const placed = new Set();
  for (const id of order) {
    const card = byId.get(id);
    if (card && !placed.has(id)) {
      grid.append(card);
      placed.add(id);
    }
  }
  // Panels the saved order doesn't know about (e.g. added later) go last, in their default order.
  for (const [id, card] of byId) if (!placed.has(id)) grid.append(card);
}

function refreshCharts() {
  if (typeof Chart === "undefined") return;
  requestAnimationFrame(() => {
    for (const canvas of grid.querySelectorAll("canvas")) Chart.getChart(canvas)?.resize();
  });
}

function announce(card) {
  if (!live) return;
  const list = cards();
  live.textContent = `${titleOf(card)} moved to position ${list.indexOf(card) + 1} of ${list.length}`;
}

function syncResetButton() {
  if (resetBtn) resetBtn.hidden = sameOrder(ids(), defaultOrder);
}

function clearMarks() {
  for (const c of grid.querySelectorAll("[class*='drop-']")) {
    c.classList.remove("drop-before-x", "drop-after-x", "drop-before-y", "drop-after-y");
  }
}

/** Which edge of `card` the pointer is closest to, as a CSS class suffix and a before/after flag. */
function dropSpot(card, e) {
  const r = card.getBoundingClientRect();
  const fullWidth = r.width > grid.getBoundingClientRect().width * 0.75;
  if (fullWidth) return { before: e.clientY < r.top + r.height / 2, axis: "y" };
  return { before: e.clientX < r.left + r.width / 2, axis: "x" };
}

function init() {
  if (!grid) return;
  defaultOrder = ids();
  applyOrder(loadOrder());

  live = document.createElement("div");
  live.className = "sr-only";
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");
  document.body.append(live);

  // Reset button in the header, shown only when the order differs from the default.
  const actions = document.querySelector(".header-actions");
  if (actions) {
    resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "reset-layout-btn";
    resetBtn.textContent = "Reset layout";
    resetBtn.title = "Put the panels back in their original order";
    resetBtn.addEventListener("click", () => {
      applyOrder(defaultOrder);
      saveOrder();
      refreshCharts();
    });
    actions.prepend(resetBtn);
  }
  syncResetButton();

  let dragged = null;

  for (const card of cards()) {
    const head = card.querySelector(":scope > .panel-head");
    if (!head) continue;
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "panel-drag";
    handle.innerHTML = GRIP;
    handle.title = "Drag to rearrange (or use the arrow keys)";
    handle.setAttribute("aria-label", `Rearrange ${titleOf(card)}: drag, or use the arrow keys to move it`);
    head.prepend(handle);

    // The card is only draggable while the handle is held, so text selection elsewhere keeps working.
    handle.addEventListener("pointerdown", () => {
      card.draggable = true;
    });
    const release = () => {
      if (!dragged) card.draggable = false;
    };
    handle.addEventListener("pointerup", release);
    handle.addEventListener("pointercancel", release);

    card.addEventListener("dragstart", (e) => {
      if (!card.draggable || e.target !== card) return;
      dragged = card;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", card.dataset.panel);
      setTimeout(() => card.classList.add("panel-dragging"), 0);
    });
    card.addEventListener("dragend", () => {
      card.classList.remove("panel-dragging");
      card.draggable = false;
      dragged = null;
      clearMarks();
    });

    handle.addEventListener("keydown", (e) => {
      const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const list = cards();
      const i = list.indexOf(card);
      const target = list[i + step];
      if (!target) return;
      if (step < 0) grid.insertBefore(card, target);
      else grid.insertBefore(card, target.nextElementSibling);
      handle.focus();
      saveOrder();
      refreshCharts();
      announce(card);
    });
  }

  grid.addEventListener("dragover", (e) => {
    if (!dragged) return;
    const target = e.target.closest?.("article.card[data-panel]");
    clearMarks();
    if (!target || target === dragged || target.parentElement !== grid) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const { before, axis } = dropSpot(target, e);
    target.classList.add(`drop-${before ? "before" : "after"}-${axis}`);
  });

  grid.addEventListener("drop", (e) => {
    if (!dragged) return;
    const target = e.target.closest?.("article.card[data-panel]");
    if (!target || target === dragged || target.parentElement !== grid) return;
    e.preventDefault();
    const { before } = dropSpot(target, e);
    grid.insertBefore(dragged, before ? target : target.nextElementSibling);
    clearMarks();
    saveOrder();
    refreshCharts();
    announce(dragged);
  });
}

init();
