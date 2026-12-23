/**
 * Profile menu (UI): each signed-in user can save how they like the dashboard to their own profile on the server,
 * and it is restored the next time they log in:
 *   - layout:   panel order, which panels are minimized and which panels are shown at all ("Filter panels")
 *   - settings: namespace, polling frequency and chart time range
 *
 * Changes made on the dashboard apply immediately but are only kept once the user chooses "Save to profile".
 * Until then the profile button shows a dot, and a reload goes back to the saved profile (or the defaults if
 * nothing was saved yet).
 *
 * Note: the namespace and polling frequency are server-wide (the server polls one namespace at one interval),
 * so restoring a profile switches those for the whole app, not just this browser tab.
 */
import {
  VIEW_SETTINGS_EVENT,
  appReady,
  applyViewSettings,
  getViewSettings,
  profilePromise,
  startupRestoreError,
} from "/app.js";
import { LAYOUT_CHANGE_EVENT } from "/panel-collapse.js";
import { applyLayout, defaultLayout, getLayout, layoutsEqual, panelList, setHiddenPanels } from "/panel-reorder.js";

const $ = (id) => document.getElementById(id);
const toggle = $("profile-toggle");
const menu = $("profile-menu");
const els = {
  name: $("profile-name"),
  state: $("profile-state"),
  save: $("profile-save"),
  revert: $("profile-revert"),
  reset: $("profile-default"),
  msg: $("profile-msg"),
  dot: $("profile-unsaved-dot"),
  filterList: $("profile-filter-list"),
  filterCount: $("profile-filter-count"),
};

const sameSettings = (a, b) =>
  Boolean(a) && Boolean(b) && a.namespace === b.namespace && a.pollSeconds === b.pollSeconds && a.range === b.range;

const describeSettings = (s) => `namespace ${s.namespace} · every ${s.pollSeconds}s · ${s.range}`;

if (toggle && menu) {
  /** What is stored in this user's profile: { layout, settings, savedAt }, or null if nothing was saved yet. */
  let saved = null;
  /** What the dashboard looked like when it was last "clean" (loaded, saved or reverted). */
  let baseline = { layout: getLayout(), settings: getViewSettings() };
  let msgTimer = null;

  const current = () => ({ layout: getLayout(), settings: getViewSettings() });
  const isDirty = () => {
    const now = current();
    return !layoutsEqual(now.layout, baseline.layout) || !sameSettings(now.settings, baseline.settings);
  };

  function say(text, kind = "ok") {
    els.msg.textContent = text;
    els.msg.className = `profile-msg ${text ? kind : ""}`;
    clearTimeout(msgTimer);
    if (text && kind === "ok") msgTimer = setTimeout(() => say(""), 4000);
  }

  // ---- Filter panels: one checkbox per panel (checked = shown) ----
  /** @type {Map<string, HTMLInputElement>} */
  const filterBoxes = new Map();
  for (const { id, title } of panelList()) {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.dataset.panel = id;
    const text = document.createElement("span");
    text.textContent = title;
    label.append(box, text);
    li.append(label);
    els.filterList.append(li);
    filterBoxes.set(id, box);
    box.addEventListener("change", () => {
      const hidden = [...filterBoxes].filter(([, b]) => !b.checked).map(([pid]) => pid);
      if (hidden.length >= filterBoxes.size) {
        box.checked = true; // keep at least one panel on the dashboard
        return;
      }
      setHiddenPanels(hidden);
    });
  }

  function syncFilter() {
    const hidden = new Set(getLayout().hidden);
    const shown = filterBoxes.size - hidden.size;
    for (const [id, box] of filterBoxes) {
      box.checked = !hidden.has(id);
      box.disabled = box.checked && shown <= 1; // the last visible panel cannot be unticked
    }
    els.filterCount.textContent = `(${shown} of ${filterBoxes.size} shown)`;
  }

  function refresh() {
    syncFilter();
    const dirty = isDirty();
    els.dot.hidden = !dirty;
    toggle.title = dirty ? "Profile — you have unsaved changes" : "Profile";
    let text = "Nothing saved yet — the defaults are used.";
    if (saved) {
      const when = saved.savedAt ? new Date(saved.savedAt).toLocaleString() : "";
      text = `Saved ${when}.`;
      if (saved.settings) text += ` ${describeSettings(saved.settings)}.`;
    }
    els.state.textContent = text + (dirty ? " You have unsaved changes." : "");
    els.save.disabled = !dirty;
    els.revert.disabled = !dirty;
    els.reset.disabled = layoutsEqual(getLayout(), defaultLayout());
  }

  // ---- open / close (same behaviour as the polling status popover) ----
  const isOpen = () => !menu.hidden;

  function place() {
    const margin = 8;
    const wrap = menu.offsetParent.getBoundingClientRect();
    const btn = toggle.getBoundingClientRect();
    const width = menu.offsetWidth;
    const maxLeft = Math.max(margin, document.documentElement.clientWidth - width - margin);
    const left = Math.min(Math.max(btn.right - width, margin), maxLeft);
    menu.style.right = "auto";
    menu.style.left = `${Math.round(left - wrap.left)}px`;
  }

  function setOpen(open) {
    menu.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      refresh();
      place();
    }
  }

  toggle.addEventListener("click", () => setOpen(!isOpen()));
  document.addEventListener("click", (e) => {
    if (isOpen() && !e.target.closest(".profile-wrap")) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      setOpen(false);
      toggle.focus();
    }
  });

  // ---- actions ----
  els.save.addEventListener("click", async () => {
    const snapshot = current();
    els.save.disabled = true;
    try {
      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(snapshot),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Save failed (${res.status}).`);
      saved = { layout: body.layout, settings: body.settings, savedAt: body.savedAt };
      baseline = snapshot;
      say("Saved to your profile.");
    } catch (e) {
      say(String(e.message || e), "err");
    }
    refresh();
  });

  els.revert.addEventListener("click", async () => {
    els.revert.disabled = true;
    try {
      applyLayout(saved?.layout ?? defaultLayout());
      // With nothing saved there are no settings to go back to; keep what the dashboard started with.
      const target = saved?.settings ?? baseline.settings;
      if (target) await applyViewSettings(target);
      baseline = current();
      say(saved ? "Restored your saved profile." : "Back to the defaults.");
    } catch (e) {
      say(String(e.message || e), "err");
    }
    refresh();
  });

  els.reset.addEventListener("click", () => {
    applyLayout(defaultLayout());
    say(saved ? "Default panel layout shown. Choose Save to keep it." : "Default panel layout shown.");
    refresh();
  });

  document.addEventListener(LAYOUT_CHANGE_EVENT, refresh);
  document.addEventListener(VIEW_SETTINGS_EVENT, refresh);

  // ---- restore this user's profile ----
  // app.js fetches the profile at startup and restores the namespace / polling / range before its first load;
  // the layout is applied here as soon as the profile arrives, without waiting for that first load.
  (async () => {
    const profile = await profilePromise;
    if (profile) {
      if (els.name) els.name.textContent = profile.username;
      if (profile.layout || profile.settings) {
        saved = { layout: profile.layout, settings: profile.settings, savedAt: profile.savedAt };
      }
      if (saved?.layout) applyLayout(saved.layout);
    }
    try {
      await appReady;
    } catch {
      /* the dashboard shows its own error; carry on with what we have */
    }
    baseline = current();
    refresh();
    if (startupRestoreError) {
      say(`Could not restore all saved settings: ${String(startupRestoreError.message || startupRestoreError)}`, "err");
    }
  })();

  refresh();
}
