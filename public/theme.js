/**
 * Light / dark theme switch (UI only).
 * The saved choice is applied before first paint by the inline script in index.html;
 * this module wires the toggle, persists the choice and tells charts to re-color.
 */
const STORAGE_KEY = "gke-top-ui-theme";
const root = document.documentElement;

function currentTheme() {
  return root.dataset.theme === "light" ? "light" : "dark";
}

function syncToggle() {
  const btn = document.getElementById("theme-toggle");
  if (!btn) return;
  const light = currentTheme() === "light";
  btn.setAttribute("aria-checked", String(light));
  btn.title = light ? "Switch to dark mode" : "Switch to light mode";
}

function applyTheme(theme, { persist }) {
  const next = theme === "light" ? "light" : "dark";
  const changed = currentTheme() !== next;
  root.dataset.theme = next;
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* storage unavailable (private mode): the choice just won't persist */
    }
  }
  syncToggle();
  if (changed) document.dispatchEvent(new CustomEvent("theme:change", { detail: { theme: next } }));
}

syncToggle();

document.getElementById("theme-toggle")?.addEventListener("click", () => {
  applyTheme(currentTheme() === "light" ? "dark" : "light", { persist: true });
});

/* Keep several open tabs in step. */
window.addEventListener("storage", (e) => {
  if (e.key === STORAGE_KEY) applyTheme(e.newValue === "light" ? "light" : "dark", { persist: false });
});
