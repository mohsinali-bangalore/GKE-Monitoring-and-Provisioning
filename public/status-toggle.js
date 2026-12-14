/**
 * Polling status, on demand (UI only).
 * app.js keeps writing the text and the ok/err class on #status exactly as before; this module only
 * decides whether that box is visible. The header shows a small dot (green = polling OK, red = error);
 * clicking it opens or closes the text. One-off messages from actions (pod deleted, log export, a failed
 * namespace switch, ...) pop the box open briefly so they are not missed, then it closes again.
 */
const toggle = document.getElementById("status-toggle");
const box = document.getElementById("status");

if (toggle && box) {
  /** Text app.js writes for routine polling; anything else is feedback for something the user did. */
  const ROUTINE = /^(Starting|Polling OK|Poll error|No health data)/;
  const AUTO_CLOSE_MS = 6000;
  const AUTO_CLOSE_ERR_MS = 10000;

  let autoCloseTimer = null;
  let lastAnnounced = "";

  function isOpen() {
    return !box.hidden;
  }

  /** Right-aligned under the dot, nudged to stay fully on screen (narrow windows wrap the header). */
  function place() {
    const margin = 8;
    const wrap = box.offsetParent.getBoundingClientRect();
    const dot = toggle.getBoundingClientRect();
    const width = box.offsetWidth;
    const maxLeft = Math.max(margin, document.documentElement.clientWidth - width - margin);
    const left = Math.min(Math.max(dot.right - width, margin), maxLeft);
    box.style.right = "auto";
    box.style.left = `${Math.round(left - wrap.left)}px`;
  }

  function setOpen(open) {
    box.hidden = !open;
    if (open) place();
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Hide polling status" : "Show polling status");
    if (!open) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  }

  function syncDot() {
    toggle.classList.toggle("ok", box.classList.contains("ok"));
    toggle.classList.toggle("err", box.classList.contains("err"));
  }

  function announce() {
    const text = box.textContent.trim();
    if (!text) return;
    if (ROUTINE.test(text)) {
      lastAnnounced = ""; // the same one-off message may appear again later
      return;
    }
    if (text === lastAnnounced) return;
    lastAnnounced = text;
    setOpen(true);
    clearTimeout(autoCloseTimer);
    autoCloseTimer = setTimeout(
      () => setOpen(false),
      box.classList.contains("err") ? AUTO_CLOSE_ERR_MS : AUTO_CLOSE_MS,
    );
  }

  new MutationObserver(() => {
    syncDot();
    announce();
  }).observe(box, { attributes: true, attributeFilter: ["class"], childList: true, characterData: true, subtree: true });

  toggle.addEventListener("click", () => setOpen(!isOpen()));

  document.addEventListener("click", (e) => {
    if (isOpen() && !e.target.closest(".status-wrap")) setOpen(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      setOpen(false);
      toggle.focus();
    }
  });

  syncDot();
  setOpen(false);
}
