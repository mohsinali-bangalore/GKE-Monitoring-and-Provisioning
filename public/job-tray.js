/**
 * Corner tray for minimised provisioning dialogs (Artifactory, Xray). Each dialog owns one item (by key) that shows
 * the job's progress; clicking it restores the dialog. Finished items get a dismiss button.
 */

let tray = null;
const items = new Map();

function ensureTray() {
  if (tray) return tray;
  tray = document.createElement("div");
  tray.className = "job-tray";
  tray.setAttribute("aria-live", "polite");
  document.body.appendChild(tray);
  return tray;
}

/**
 * Show or update a tray item.
 * @param {string} key
 * @param {{ title: string, text: string, status: "running"|"succeeded"|"failed", onRestore: () => void, onDismiss?: () => void }} opts
 */
export function showTrayItem(key, { title, text, status, onRestore, onDismiss }) {
  let item = items.get(key);
  if (!item) {
    const root = document.createElement("div");
    root.className = "job-chip";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "job-chip-open";
    const icon = document.createElement("span");
    icon.className = "job-chip-icon";
    icon.setAttribute("aria-hidden", "true");
    const body = document.createElement("span");
    body.className = "job-chip-body";
    const t = document.createElement("span");
    t.className = "job-chip-title";
    const d = document.createElement("span");
    d.className = "job-chip-text";
    body.append(t, d);
    open.append(icon, body);
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "job-chip-dismiss";
    dismiss.textContent = "×";
    dismiss.setAttribute("aria-label", "Dismiss");
    root.append(open, dismiss);
    ensureTray().appendChild(root);
    item = { root, open, icon, title: t, text: d, dismiss };
    items.set(key, item);
  }
  item.root.dataset.status = status;
  item.icon.textContent = status === "succeeded" ? "✓" : status === "failed" ? "✗" : "";
  item.title.textContent = title;
  item.text.textContent = text;
  item.open.title = `${title} — ${text}. Click to open.`;
  item.open.onclick = onRestore;
  item.dismiss.hidden = status === "running" || !onDismiss;
  item.dismiss.onclick = () => {
    hideTrayItem(key);
    onDismiss?.();
  };
}

export function hideTrayItem(key) {
  items.get(key)?.root.remove();
  items.delete(key);
}

/** One-line progress for a job: the running step (or the last finished one) and how far along it is. */
export function jobProgressText(job) {
  if (job.status === "succeeded") return `Completed in ${job.namespace}`;
  if (job.status === "failed") return `Failed in ${job.namespace}`;
  const steps = job.steps || [];
  if (!steps.length) return `${job.namespace} · starting…`;
  const idx = steps.findIndex((s) => s.status === "running");
  const done = steps.filter((s) => s.status === "done" || s.status === "exists").length;
  const cur = idx >= 0 ? steps[idx] : null;
  return `${job.namespace} · step ${Math.min(done + 1, steps.length)}/${steps.length}${cur ? ` · ${cur.label}` : ""}`;
}
