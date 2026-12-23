/**
 * RabbitMQ Queues panel. The server (rabbitmq.js) reads the queues of the active namespace's RabbitMQ with
 * `kubectl exec ... rabbitmqctl list_queues`, so nothing has to be port-forwarded. This module fetches that,
 * renders the table (sortable columns, name/vhost filter, optional "hide idle") and refreshes it while the panel is
 * visible: not hidden by "Filter panels", not minimized, and the browser tab is in the foreground.
 */
import { VIEW_SETTINGS_EVENT, appReady, getViewSettings } from "/app.js";
import { LAYOUT_CHANGE_EVENT } from "/panel-collapse.js";

const $ = (id) => document.getElementById(id);
const card = document.querySelector('article.card[data-panel="rabbitmq-queues"]');
const els = {
  meta: $("rmq-meta"),
  refresh: $("rmq-refresh"),
  filter: $("rmq-filter"),
  hideIdle: $("rmq-hide-idle"),
  summary: $("rmq-summary"),
  message: $("rmq-message"),
  wrap: $("rmq-table-wrap"),
  body: $("rmq-body"),
  head: card?.querySelector("thead tr"),
};

// Same cadence as the dashboard's polling frequency (whose minimum is 5 s).
const MIN_REFRESH_S = 5;

/** @type {any} */
let data = null;
let sort = { key: "messages", dir: "desc" };
let seq = 0;
let timer = 0;
let loading = false;

const COLS = ["name", "vhost", "messages", "messages_ready", "messages_unacknowledged", "consumers"];
const NUMERIC = new Set(["messages", "messages_ready", "messages_unacknowledged", "consumers"]);

const isVisible = () =>
  Boolean(card) &&
  !card.classList.contains("panel-hidden") &&
  !card.classList.contains("panel-collapsed") &&
  document.visibilityState === "visible";

function setMessage(text, isError = false) {
  els.message.textContent = text || "";
  els.message.hidden = !text;
  els.message.classList.toggle("err", Boolean(text) && isError);
}

function compare(a, b) {
  const { key, dir } = sort;
  let r;
  if (NUMERIC.has(key)) r = a[key] - b[key];
  else r = String(a[key]).localeCompare(String(b[key]), undefined, { numeric: true, sensitivity: "base" });
  if (r === 0) r = a.name.localeCompare(b.name, undefined, { numeric: true }) || a.vhost.localeCompare(b.vhost);
  return dir === "asc" ? r : -r;
}

function cell(text, className) {
  const td = document.createElement("td");
  td.textContent = String(text);
  if (className) td.className = className;
  return td;
}

function renderHeaderState() {
  for (const th of els.head?.children ?? []) {
    th.setAttribute("aria-sort", th.dataset.sort === sort.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none");
  }
}

function render() {
  renderHeaderState();
  if (!data) {
    els.body.replaceChildren();
    return;
  }
  els.meta.textContent = data.pod
    ? `${data.pod} · namespace ${data.namespace}${data.updatedAt ? ` · updated ${new Date(data.updatedAt).toLocaleTimeString()}` : ""}`
    : `namespace ${data.namespace}`;

  if (!data.available) {
    els.body.replaceChildren();
    els.wrap.hidden = true;
    els.summary.textContent = "";
    setMessage(data.message || "RabbitMQ is not available.", data.kind === "error");
    return;
  }

  const q = els.filter.value.trim().toLowerCase();
  const hideIdle = els.hideIdle.checked;
  const rows = data.queues
    .filter((r) => !(hideIdle && r.messages === 0 && r.consumers === 0))
    .filter((r) => !q || r.name.toLowerCase().includes(q) || r.vhost.toLowerCase().includes(q))
    .sort(compare);

  const t = data.totals;
  els.summary.textContent =
    `${rows.length === t.queues ? t.queues : `${rows.length} of ${t.queues}`} queues · ` +
    `${t.messages} messages (${t.messages_ready} ready, ${t.messages_unacknowledged} unacked) · ${t.consumers} consumers`;

  const warnings = data.errors?.length ? data.errors.join(" ") : "";
  const empty = rows.length ? "" : "No queues match the filter.";
  setMessage([empty, warnings].filter(Boolean).join(" "), Boolean(warnings));
  els.wrap.hidden = rows.length === 0;

  els.body.replaceChildren(
    ...rows.map((r) => {
      const tr = document.createElement("tr");
      if (r.messages > 0 && r.consumers === 0) tr.classList.add("rmq-stuck");
      tr.append(
        cell(r.name, "rmq-name"),
        cell(r.vhost, "rmq-vhost"),
        cell(r.messages, `rmq-num ${r.messages > 0 ? "rmq-hot" : "rmq-zero"}`),
        cell(r.messages_ready, `rmq-num ${r.messages_ready > 0 ? "rmq-hot" : "rmq-zero"}`),
        cell(r.messages_unacknowledged, `rmq-num ${r.messages_unacknowledged > 0 ? "rmq-hot" : "rmq-zero"}`),
        cell(r.consumers, `rmq-num rmq-consumers ${r.consumers > 0 ? "" : "rmq-zero"}`)
      );
      return tr;
    })
  );
}

async function load() {
  if (!card || loading) return;
  loading = true;
  const mine = ++seq;
  els.refresh.disabled = true;
  if (!data) setMessage("Loading…");
  try {
    // Name the namespace explicitly: it is what the dashboard shows, whatever the server's active namespace is at the moment.
    const r = await fetch(`/api/rabbitmq/queues?namespace=${encodeURIComponent(getViewSettings().namespace)}`);
    const j = await r.json().catch(() => ({}));
    if (mine !== seq) return;
    data = r.ok ? j : { namespace: getViewSettings().namespace, available: false, kind: "error", message: j.error || `Request failed (${r.status})` };
  } catch (e) {
    if (mine !== seq) return;
    data = { namespace: getViewSettings().namespace, available: false, kind: "error", message: `Cannot reach the server: ${e.message || e}` };
  } finally {
    loading = false;
    els.refresh.disabled = false;
  }
  els.wrap.hidden = false;
  render();
}

function schedule() {
  clearInterval(timer);
  const every = Math.max(MIN_REFRESH_S, getViewSettings().pollSeconds || MIN_REFRESH_S) * 1000;
  timer = setInterval(() => {
    if (isVisible()) load();
  }, every);
}

if (card) {
  els.head?.addEventListener("click", (e) => {
    const th = e.target.closest?.("th[data-sort]");
    if (!th) return;
    const key = th.dataset.sort;
    sort = sort.key === key ? { key, dir: sort.dir === "asc" ? "desc" : "asc" } : { key, dir: NUMERIC.has(key) ? "desc" : "asc" };
    render();
  });
  els.filter.addEventListener("input", render);
  els.hideIdle.addEventListener("change", render);
  els.refresh.addEventListener("click", load);

  // New namespace / polling frequency: forget the old namespace's queues and re-query.
  document.addEventListener(VIEW_SETTINGS_EVENT, () => {
    const ns = getViewSettings().namespace;
    if (data && data.namespace !== ns) {
      data = null;
      render();
    }
    schedule();
    if (isVisible()) load();
  });
  // Panel shown again / expanded: refresh right away instead of waiting for the next tick.
  document.addEventListener(LAYOUT_CHANGE_EVENT, () => {
    if (isVisible() && (!data || Date.now() - (data.updatedAt || 0) > 5000)) load();
  });
  document.addEventListener("visibilitychange", () => {
    if (isVisible() && (!data || Date.now() - (data.updatedAt || 0) > 5000)) load();
  });

  Promise.resolve(appReady)
    .catch(() => {})
    .then(() => {
      schedule();
      if (isVisible()) load();
    });
}
