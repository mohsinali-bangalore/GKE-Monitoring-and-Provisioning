import { showGcloudAuthBanner } from "/gcloud-auth-banner.js";

/** @type {any} */
let chartNodesCpu = null;
/** @type {any} */
let chartNodesMem = null;
/** @type {any} */
let chartPodsCpu = null;
/** @type {any} */
let chartPodsMem = null;

const paletteDark = [
  "#5b9cf5",
  "#7fd99a",
  "#e6b84d",
  "#c79ef6",
  "#f07178",
  "#5bd6d6",
  "#ffb454",
  "#7aa2f7",
  "#9ece6a",
  "#bb9af7",
  "#f7768e",
  "#7dcfff",
];

/** Same hues, darker so lines stay readable on a white card. */
const paletteLight = [
  "#2563eb",
  "#1f9d55",
  "#b7791f",
  "#8b5cf6",
  "#d63a47",
  "#0e9aa7",
  "#d9730d",
  "#4f6fd8",
  "#5f9b1a",
  "#7c4dce",
  "#d6336c",
  "#1f8fc4",
];

function isLightTheme() {
  return document.documentElement.dataset.theme === "light";
}

function currentPalette() {
  return isLightTheme() ? paletteLight : paletteDark;
}

/** Theme color from CSS custom properties (falls back to the dark value). */
function themeColor(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function chartTextColor() {
  return themeColor("--muted", "#8b9bb5");
}

function chartLegendColor() {
  return themeColor("--chart-legend", "#b8c5da");
}

function chartGridColor() {
  return themeColor("--chart-grid", "rgba(255,255,255,0.06)");
}

/** ISO timestamp string from chart `data.labels[index]`, for category/time ticks. */
function formatAxisTimeFromChart(chart, index) {
  const raw = chart?.data?.labels?.[index];
  if (raw == null || raw === "") return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function tooltipTitleFromItems(items) {
  const item = items[0];
  if (!item?.chart) return "";
  const idx = item.dataIndex;
  const raw = item.chart.data.labels[idx];
  if (raw == null) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleString();
}

/** Numeric y at hover for tooltip ordering (missing → sort last). */
function tooltipSortValue(item) {
  const y = item?.parsed?.y;
  if (typeof y === "number" && Number.isFinite(y)) return y;
  return Number.NEGATIVE_INFINITY;
}

function nodeBaseName(dataset) {
  let text = String(dataset?.label || "");
  return text.replace(/ CPU \(mcores\)$/i, "").replace(/ Mem \(MiB\)$/i, "");
}

/** Compact grid: truncated names; expanded zoom: full node names (tooltip always has full label). */
function nodeLegendText(dataset, chart) {
  const text = nodeBaseName(dataset);
  if (chart?.canvas?.closest("#chart-zoom-slot")) return text;
  const max = 32;
  if (text.length > max) return `${text.slice(0, max - 1)}…`;
  return text;
}

/**
 * Legend selection: canvas -> labels of the series the user picked by clicking legend entries.
 * Absent / empty = all series visible. Clicking an entry adds it to the selection (the first click shows only that
 * series), clicking a selected entry removes it, and removing the last one shows everything again.
 * Double-clicking the legend clears the selection. Remembered by label so it survives every polling refresh
 * (each refresh builds brand-new dataset objects, which would otherwise reset Chart.js' hidden state).
 */
const legendFocus = new Map();

/** Show only the selected series (no-op when nothing is selected). */
function applyLegendFocus(canvas, chart, datasets) {
  let picked = legendFocus.get(canvas);
  if (picked) {
    // Series that are gone (e.g. pod deleted) drop out of the selection; none left means show everything.
    const present = new Set(datasets.map((d) => d.label));
    for (const label of [...picked]) if (!present.has(label)) picked.delete(label);
    if (picked.size === 0) {
      legendFocus.delete(canvas);
      picked = null;
    }
  }
  datasets.forEach((ds, i) => {
    ds.hidden = picked != null && !picked.has(ds.label);
    if (chart) chart.getDatasetMeta(i).hidden = null; // let ds.hidden decide
  });
}

/** Click a legend entry -> add it to / remove it from the selection. */
function onLegendClick(_event, item, legend) {
  const chart = legend.chart;
  const ds = chart.data.datasets[item.datasetIndex];
  if (!ds) return;
  const canvas = chart.canvas;
  const picked = legendFocus.get(canvas) ?? new Set();
  if (picked.has(ds.label)) picked.delete(ds.label);
  else picked.add(ds.label);
  if (picked.size) legendFocus.set(canvas, picked);
  else legendFocus.delete(canvas);
  applyLegendFocus(canvas, chart, chart.data.datasets);
  chart.update();
}

/** Small note in the corner of a filtered chart: how many series are shown and how to get them all back. */
const legendSelectionNote = {
  id: "legendSelectionNote",
  afterDraw(chart) {
    const picked = legendFocus.get(chart.canvas);
    if (!picked?.size) return;
    const { ctx, chartArea } = chart;
    const total = chart.data.datasets.length;
    const text = `${picked.size} of ${total} shown · double-click the legend to show all`;
    ctx.save();
    ctx.font = "10px sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.fillStyle = chartLegendColor();
    ctx.globalAlpha = 0.85;
    ctx.fillText(text, chartArea.right - 4, chartArea.top + 2);
    ctx.restore();
  },
};

const legendResetWired = new WeakSet();

/** Create a line chart with the legend selection note, and wire "double-click the legend = show all". */
function createLineChart(ctx, config) {
  const chart = new Chart(ctx, { ...config, plugins: [legendSelectionNote] });
  const canvas = chart.canvas;
  if (!legendResetWired.has(canvas)) {
    legendResetWired.add(canvas);
    canvas.addEventListener("dblclick", (e) => {
      const c = Chart.getChart(canvas);
      const lg = c?.legend;
      if (!lg || !legendFocus.has(canvas)) return;
      const r = canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      if (x < lg.left || x > lg.right || y < lg.top || y > lg.bottom) return;
      legendFocus.delete(canvas);
      applyLegendFocus(canvas, c, c.data.datasets);
      c.update();
    });
  }
  return chart;
}

function chartDefaults() {
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: {
        position: "bottom",
        onClick: onLegendClick,
        labels: { boxWidth: 10, font: { size: 10 }, color: chartLegendColor() },
      },
      tooltip: {
        /** Primary axis (y) rows first, then y1; within each group, highest value first. */
        itemSort: (a, b) => {
          const axisA = a.dataset.yAxisID || "y";
          const axisB = b.dataset.yAxisID || "y";
          if (axisA !== axisB) return axisA === "y" ? -1 : 1;
          return tooltipSortValue(b) - tooltipSortValue(a);
        },
        callbacks: {
          title(items) {
            return tooltipTitleFromItems(items);
          },
        },
      },
    },
    scales: {
      x: {
        ticks: {
          maxTicksLimit: 8,
          color: chartTextColor(),
          /** Category scale: use `data.labels[index]`, not `ticks[index].label` (fixes "Invalid Date"). */
          callback(tickValue, index) {
            return formatAxisTimeFromChart(this.chart, index);
          },
        },
        grid: { color: chartGridColor() },
      },
      y: {
        ticks: { color: chartTextColor() },
        grid: { color: chartGridColor() },
      },
    },
  };
}

function colorize(datasets) {
  const colors = currentPalette();
  datasets.forEach((ds, i) => {
    const c = colors[i % colors.length];
    ds.borderColor = c;
    ds.backgroundColor = `${c}22`;
    ds.tension = 0.25;
    ds.pointRadius = 0;
    ds.borderWidth = 1.5;
    ds.fill = false;
    delete ds.yAxisID;
    delete ds.borderDash;
  });
  return datasets;
}

/** One line per node; % of allocatable only in the tooltip (via `pctData`). */
function nodeChartOptions(yAxisTitle) {
  const base = chartDefaults();
  return {
    ...base,
    layout: {
      padding: { bottom: 4, top: 2 },
    },
    plugins: {
      ...base.plugins,
      legend: {
        ...base.plugins.legend,
        position: "bottom",
        align: "start",
        labels: {
          ...base.plugins.legend.labels,
          padding: 10,
          generateLabels(chart) {
            const items = Chart.defaults.plugins.legend.labels.generateLabels(chart);
            return items.map((item) => {
              const ds = chart.data.datasets[item.datasetIndex];
              return { ...item, text: nodeLegendText(ds, chart) };
            });
          },
        },
      },
      tooltip: {
        ...base.plugins.tooltip,
        callbacks: {
          ...base.plugins.tooltip.callbacks,
          label(ctx) {
            const y = ctx.parsed?.y;
            const ds = ctx.dataset;
            const pct = ds.pctData?.[ctx.dataIndex];
            if (y == null || !Number.isFinite(y)) return `${ds.label || ""}: —`;
            const unit = ds.label?.includes("CPU") ? " mcores" : " MiB";
            let line = `${ds.label}: ${y.toLocaleString()}${unit}`;
            if (pct != null && Number.isFinite(pct)) line += ` (${pct}%)`;
            return line;
          },
        },
      },
    },
    scales: {
      ...base.scales,
      y: {
        ...base.scales.y,
        title: { display: true, text: yAxisTitle, color: chartTextColor(), font: { size: 11 } },
      },
    },
  };
}

function ensureNodeChart(ctx, prev, labels, datasets, yAxisTitle) {
  const hadDual =
    Boolean(prev?.options?.scales?.y1) || Boolean(prev?.data?.datasets?.some((d) => d.yAxisID === "y1"));
  if (prev && hadDual) {
    prev.destroy();
    prev = null;
  }

  colorize(datasets);
  const options = nodeChartOptions(yAxisTitle);

  if (prev) {
    prev.data.labels = labels;
    prev.data.datasets = datasets;
    applyLegendFocus(ctx, prev, datasets);
    prev.options = options;
    prev.update("none");
    return prev;
  }
  applyLegendFocus(ctx, null, datasets);
  return createLineChart(ctx, {
    type: "line",
    data: { labels, datasets },
    options,
  });
}

function ensureChart(ctx, prev, labels, datasets) {
  colorize(datasets);
  if (prev) {
    prev.data.labels = labels;
    prev.data.datasets = datasets;
    applyLegendFocus(ctx, prev, datasets);
    prev.update("none");
    return prev;
  }
  applyLegendFocus(ctx, null, datasets);
  return createLineChart(ctx, {
    type: "line",
    data: { labels, datasets },
    options: chartDefaults(),
  });
}

/** Re-color every live chart (axes, legend, grid, series) after a light/dark switch. */
function rethemeCharts() {
  if (typeof Chart === "undefined") return;
  const colors = currentPalette();
  const text = chartTextColor();
  const legend = chartLegendColor();
  const grid = chartGridColor();
  for (const canvas of document.querySelectorAll("canvas")) {
    const chart = Chart.getChart(canvas);
    if (!chart) continue;
    const opts = chart.options;
    if (opts.plugins?.legend?.labels) opts.plugins.legend.labels.color = legend;
    for (const scale of Object.values(opts.scales || {})) {
      if (scale.ticks) scale.ticks.color = text;
      if (scale.grid) scale.grid.color = grid;
      if (scale.title) scale.title.color = text;
    }
    let i = 0;
    for (const ds of chart.data.datasets) {
      const c = colors[i++ % colors.length];
      ds.borderColor = c;
      ds.backgroundColor = `${c}22`;
    }
    chart.update("none");
  }
}

document.addEventListener("theme:change", rethemeCharts);

let currentRange = "15m";
let currentNamespace = "default";
let currentPollMs = 15000;

/** Fired on `document` whenever namespace, polling frequency or time range changes (the profile menu listens). */
export const VIEW_SETTINGS_EVENT = "view-settings-change";
const RANGES = ["5m", "15m", "30m", "1h", "4h"];
const notifyViewSettings = () => document.dispatchEvent(new Event(VIEW_SETTINGS_EVENT));

/**
 * The signed-in user's saved profile, fetched as soon as the page starts (null if none / not reachable).
 * boot() applies its settings before the first load, and profile-menu.js applies its layout.
 */
export const profilePromise = fetch("/api/profile")
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null);
/** Set when the saved settings could not all be restored at startup (shown in the profile menu). */
export let startupRestoreError = null;
/** @type {ReturnType<typeof setInterval> | null} */
let uiRefreshTimer = null;

function setStatus(el, health) {
  el.classList.remove("ok", "err");
  if (!health) {
    el.textContent = "No health data yet.";
    return;
  }
  const age = health.lastPollAt ? `${Math.round((Date.now() - health.lastPollAt) / 1000)}s ago` : "never";
  if (health.ok) {
    el.classList.add("ok");
    const pollSec = Math.round((health.pollMs || currentPollMs) / 1000);
    el.textContent = `Polling OK · last sample ${age} · ns ${health.activeNamespace} · every ${pollSec}s`;
  } else {
    el.classList.add("err");
    el.textContent = `Poll error (${age}): ${health.lastPollError || "unknown"}`;
  }
}

/** @type {Map<string, { name: string, status: string, age: string }>} */
let namespaceInfoByName = new Map();

function updateNamespaceMeta(name) {
  const el = document.getElementById("namespace-meta");
  if (!el) return;
  if (!name) {
    el.textContent = "";
    el.hidden = true;
    return;
  }
  const info = namespaceInfoByName.get(name);
  if (!info) {
    el.textContent = "";
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.innerHTML = `<span class="namespace-meta-label">Status</span> <span class="namespace-meta-status">${escapeHtml(info.status)}</span> <span class="namespace-meta-sep">·</span> <span class="namespace-meta-label">Age</span> <span class="namespace-meta-age">${escapeHtml(info.age)}</span>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fillNamespaceSelect(items, selected) {
  const sel = document.getElementById("namespace");
  if (!sel) return;

  const prev = sel.dataset.touched === "1" ? sel.value : selected || currentNamespace;
  sel.replaceChildren();
  namespaceInfoByName = new Map();

  const rows = Array.isArray(items) ? [...items] : [];
  for (const item of rows) {
    if (item?.name) namespaceInfoByName.set(item.name, item);
  }

  if (!rows.length) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = "No namespaces found";
    sel.appendChild(o);
    sel.disabled = true;
    updateNamespaceMeta("");
    return;
  }

  sel.disabled = false;
  if (prev && !namespaceInfoByName.has(prev)) {
    namespaceInfoByName.set(prev, { name: prev, status: "—", age: "—" });
    const extra = document.createElement("option");
    extra.value = prev;
    extra.textContent = prev;
    sel.appendChild(extra);
  }
  for (const item of rows) {
    const o = document.createElement("option");
    o.value = item.name;
    o.textContent = item.name;
    sel.appendChild(o);
  }
  if (prev) sel.value = prev;
  updateNamespaceMeta(sel.value);
}

async function loadNamespaces() {
  const r = await fetch("/api/namespaces");
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  const selected = j.activeNamespace || currentNamespace;
  if (j.activeNamespace) currentNamespace = j.activeNamespace;
  const items = j.items?.length
    ? j.items
    : (j.namespaces || []).map((name) => ({ name, status: "—", age: "—" }));
  fillNamespaceSelect(items, selected);
  return j;
}

async function refreshHealth() {
  const el = document.getElementById("status");
  try {
    const r = await fetch("/api/health");
    const h = await r.json();
    setStatus(el, h);
    showGcloudAuthBanner(h.gcloudAuth);
    const before = `${currentNamespace}|${currentPollMs}`;
    if (h.activeNamespace) currentNamespace = h.activeNamespace;
    if (h.pollMs) {
      currentPollMs = h.pollMs;
      syncPollUiActive(currentPollMs);
    }
    if (before !== `${currentNamespace}|${currentPollMs}`) notifyViewSettings();
    const sel = document.getElementById("namespace");
    if (sel && !sel.dataset.touched && h.activeNamespace) {
      sel.value = h.activeNamespace;
      updateNamespaceMeta(h.activeNamespace);
    }
    return h;
  } catch (e) {
    el.classList.add("err");
    el.textContent = `Cannot reach server: ${e}`;
    return null;
  }
}

async function applyNamespace(ns) {
  const r = await fetch("/api/namespace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ namespace: ns }),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || r.statusText);
  }
  const j = await r.json();
  currentNamespace = j.namespace;
  notifyViewSettings();
}

async function loadSeries() {
  const q = new URLSearchParams({ range: currentRange, namespace: currentNamespace, top: "12" });
  const r = await fetch(`/api/series?${q}`);
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || r.statusText);
  }
  return r.json();
}

/** @type {EventSource | null} */
let podLogEventSource = null;
/** @type {string | null} */
let logsModalPodName = null;
/** Bumped on each logs modal open/close so stale container fetches are ignored. */
let logsModalFetchGen = 0;
/** Whether the logs modal loaded at least one streamable container (or “all” is allowed). */
let logsModalHasStreamableContainers = false;
/** @type {string | null} */
let podMenuPod = null;

function hidePodActionMenu() {
  const menu = document.getElementById("pod-action-menu");
  if (!menu) return;
  menu.hidden = true;
  menu.innerHTML = "";
  menu.dataset.pod = "";
  podMenuPod = null;
}

function positionPodMenu(menu, clientX, clientY) {
  menu.hidden = false;
  const pad = 8;
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  let x = clientX;
  let y = clientY;
  if (x + w + pad > window.innerWidth) x = Math.max(pad, window.innerWidth - w - pad);
  if (y + h + pad > window.innerHeight) y = Math.max(pad, window.innerHeight - h - pad);
  menu.style.left = `${Math.max(pad, x)}px`;
  menu.style.top = `${Math.max(pad, y)}px`;
}

/** Log export only for Artifactory and Xray pods (name prefix). */
function isJfrogExportLogsPod(podName) {
  const n = String(podName || "").toLowerCase();
  return n.startsWith("artifactory") || n.startsWith("xray");
}

function showPodActionMenu(clientX, clientY, podName) {
  const menu = document.getElementById("pod-action-menu");
  if (!menu) return;
  if (podMenuPod === podName && !menu.hidden) {
    hidePodActionMenu();
    return;
  }
  const exportItem = isJfrogExportLogsPod(podName)
    ? `<button type="button" class="pod-menu-item" role="menuitem" data-action="export-logs">Export logs</button>`
    : "";
  menu.innerHTML = `
    <button type="button" class="pod-menu-item" role="menuitem" data-action="describe">Describe pod</button>
    <button type="button" class="pod-menu-item" role="menuitem" data-action="containers">View containers</button>
    <button type="button" class="pod-menu-item" role="menuitem" data-action="logs">View logs</button>
    ${exportItem}
    <button type="button" class="pod-menu-item pod-menu-danger" role="menuitem" data-action="delete">Delete pod</button>
  `;
  menu.dataset.pod = podName;
  podMenuPod = podName;
  positionPodMenu(menu, clientX, clientY);
}

function closeModalById(id) {
  const el = document.getElementById(id);
  if (el) el.hidden = true;
}

function openDescribeModal(podName) {
  const backdrop = document.getElementById("modal-describe-backdrop");
  const out = document.getElementById("describe-output");
  const err = document.getElementById("describe-error");
  const title = document.getElementById("describe-modal-title");
  if (!backdrop || !out || !err || !title) return;
  title.textContent = `Describe pod — ${podName}`;
  out.textContent = "Loading…";
  err.hidden = true;
  err.textContent = "";
  backdrop.hidden = false;

  const q = new URLSearchParams({ namespace: currentNamespace, pod: podName });
  fetch(`/api/pod/describe?${q}`)
    .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
    .then(({ ok, j }) => {
      if (!ok) {
        out.textContent = "";
        err.textContent = j.error || "Request failed";
        err.hidden = false;
        return;
      }
      out.textContent = j.output || "(empty)";
    })
    .catch((e) => {
      out.textContent = "";
      err.textContent = String(e.message || e);
      err.hidden = false;
    });
}

/** @type {string | null} */
let containersModalPod = null;
/** Bumped on every open/close/refresh so slow, stale responses are ignored. */
let containersFetchGen = 0;
/** @type {ReturnType<typeof setInterval> | null} */
let containersRefreshTimer = null;

function containersCell(text, className) {
  const td = document.createElement("td");
  if (className) td.className = className;
  td.textContent = text;
  return td;
}

function renderContainersTable(rows) {
  const body = document.getElementById("containers-body");
  if (!body) return;
  body.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement("tr");
    const td = containersCell("No containers found for this pod.", "muted");
    td.colSpan = 8;
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const c of rows) {
    const tr = document.createElement("tr");
    tr.appendChild(containersCell(c.name, "pod-name"));
    tr.appendChild(containersCell(c.type, "container-type"));
    tr.appendChild(containersCell(c.state, `container-state container-state-${c.stateKind}`));
    tr.appendChild(containersCell(c.ready ? "Yes" : "No", "pod-ready"));
    tr.appendChild(containersCell(String(c.restarts), "pod-restarts"));
    tr.appendChild(containersCell(c.cpu ?? "—", "num"));
    tr.appendChild(containersCell(c.memory ?? "—", "num"));
    const img = containersCell(c.image || "—", "pod-node container-image");
    if (c.image) img.title = c.image;
    tr.appendChild(img);
    body.appendChild(tr);
  }
}

function loadContainersUsage({ initial = false } = {}) {
  const podName = containersModalPod;
  const note = document.getElementById("containers-note");
  const err = document.getElementById("containers-error");
  const meta = document.getElementById("containers-meta");
  const cmd = document.getElementById("containers-command");
  if (!podName || !note || !err || !meta || !cmd) return Promise.resolve();

  const gen = ++containersFetchGen;
  if (initial) {
    cmd.textContent = `kubectl top pod ${podName} -n ${currentNamespace} --containers`;
    meta.textContent = "Loading…";
    document.getElementById("containers-body")?.replaceChildren();
  }
  const q = new URLSearchParams({ namespace: currentNamespace, pod: podName });
  return fetch(`/api/pod/container-usage?${q}`)
    .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
    .then(({ ok, j }) => {
      if (gen !== containersFetchGen) return;
      if (!ok) {
        err.textContent = j.error || "Request failed";
        err.hidden = false;
        note.hidden = true;
        meta.textContent = "";
        if (initial) document.getElementById("containers-body")?.replaceChildren();
        return;
      }
      err.hidden = true;
      err.textContent = "";
      cmd.textContent = j.command || cmd.textContent;
      if (j.topError) {
        note.textContent = `CPU/memory unavailable: ${j.topError}`;
        note.hidden = false;
      } else {
        note.hidden = true;
        note.textContent = "";
      }
      renderContainersTable(j.containers || []);
      const phase = j.phase ? `Pod ${j.phase}` : "Pod";
      meta.textContent = `${phase} · ${(j.containers || []).length} container(s) · updated ${new Date().toLocaleTimeString()}`;
    })
    .catch((e) => {
      if (gen !== containersFetchGen) return;
      err.textContent = String(e.message || e);
      err.hidden = false;
    });
}

function closeContainersModal() {
  containersFetchGen += 1;
  containersModalPod = null;
  if (containersRefreshTimer) {
    clearInterval(containersRefreshTimer);
    containersRefreshTimer = null;
  }
  closeModalById("modal-containers-backdrop");
}

function openContainersModal(podName) {
  const backdrop = document.getElementById("modal-containers-backdrop");
  const title = document.getElementById("containers-modal-title");
  const note = document.getElementById("containers-note");
  const err = document.getElementById("containers-error");
  if (!backdrop || !title || !note || !err) return;
  containersModalPod = podName;
  title.textContent = `Containers — ${podName}`;
  note.hidden = true;
  err.hidden = true;
  backdrop.hidden = false;
  loadContainersUsage({ initial: true });
  // Keep the numbers live at the dashboard's polling rhythm while the panel is open.
  if (containersRefreshTimer) clearInterval(containersRefreshTimer);
  containersRefreshTimer = setInterval(() => loadContainersUsage(), Math.max(5000, currentPollMs));
}

function syncLogsFormDisabled() {
  const sel = document.getElementById("logs-container-select");
  const allChk = document.getElementById("logs-all-containers");
  const start = document.getElementById("logs-start-btn");
  if (!sel || !allChk || !start) return;
  const streaming = Boolean(podLogEventSource);
  const all = allChk.checked;
  allChk.disabled = streaming || !logsModalHasStreamableContainers;
  sel.disabled = streaming || all || !logsModalHasStreamableContainers;
  const canPickOne = Boolean(sel.value);
  start.disabled =
    streaming ||
    !logsModalHasStreamableContainers ||
    (!all && !canPickOne);
}

function stopPodLogs() {
  if (podLogEventSource) {
    podLogEventSource.close();
    podLogEventSource = null;
  }
  syncLogsFormDisabled();
}

function attachPodLogStreamHandlers(out, err) {
  if (!podLogEventSource) return;
  podLogEventSource.onmessage = (ev) => {
    try {
      const line = JSON.parse(ev.data);
      out.textContent += (out.textContent ? "\n" : "") + line;
      out.scrollTop = out.scrollHeight;
    } catch {
      out.textContent += (out.textContent ? "\n" : "") + ev.data;
      out.scrollTop = out.scrollHeight;
    }
  };

  podLogEventSource.addEventListener("end", () => {
    stopPodLogs();
  });

  podLogEventSource.onerror = () => {
    err.textContent = "Log stream ended or failed. Stop and try again.";
    err.hidden = false;
    stopPodLogs();
  };
}

function startPodLogStreamFromForm() {
  if (!logsModalPodName) return;
  const allChk = document.getElementById("logs-all-containers");
  const sel = document.getElementById("logs-container-select");
  const out = document.getElementById("logs-output");
  const err = document.getElementById("logs-error");
  if (!allChk || !sel || !out || !err) return;

  const all = allChk.checked;
  const container = sel.value;
  if (!all && !container) {
    err.textContent = "Pick a container, or enable “All containers”.";
    err.hidden = false;
    return;
  }

  err.hidden = true;
  err.textContent = "";
  out.textContent = "";
  stopPodLogs();

  const q = new URLSearchParams({
    namespace: currentNamespace,
    pod: logsModalPodName,
  });
  if (all) q.set("all", "1");
  else q.set("container", container);

  const url = `/api/pod/logs?${q}`;
  podLogEventSource = new EventSource(url);
  syncLogsFormDisabled();
  attachPodLogStreamHandlers(out, err);
}

function closeLogsModal() {
  logsModalFetchGen += 1;
  stopPodLogs();
  closeModalById("modal-logs-backdrop");
}

function openLogsModal(podName) {
  logsModalHasStreamableContainers = false;
  stopPodLogs();
  logsModalFetchGen += 1;
  const fetchTicket = logsModalFetchGen;
  logsModalPodName = podName;

  const backdrop = document.getElementById("modal-logs-backdrop");
  const out = document.getElementById("logs-output");
  const err = document.getElementById("logs-error");
  const title = document.getElementById("logs-modal-title");
  const sel = document.getElementById("logs-container-select");
  const allChk = document.getElementById("logs-all-containers");
  const startBtn = document.getElementById("logs-start-btn");
  if (!backdrop || !out || !err || !title || !sel || !allChk || !startBtn) return;

  title.textContent = `Logs — ${podName} (${currentNamespace})`;
  out.textContent = "";
  err.hidden = true;
  err.textContent = "";
  allChk.checked = false;
  sel.innerHTML = "";
  const loadingOpt = document.createElement("option");
  loadingOpt.value = "";
  loadingOpt.textContent = "Loading…";
  sel.appendChild(loadingOpt);
  backdrop.hidden = false;
  syncLogsFormDisabled();

  const q = new URLSearchParams({ namespace: currentNamespace, pod: podName });
  fetch(`/api/pod/containers?${q}`)
    .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
    .then(({ ok, j }) => {
      if (fetchTicket !== logsModalFetchGen || backdrop.hidden) return;
      if (logsModalPodName !== podName || backdrop.hidden) return;
      sel.innerHTML = "";
      if (!ok) {
        const o = document.createElement("option");
        o.value = "";
        o.textContent = j.error || "Failed to load";
        sel.appendChild(o);
        err.textContent = j.error || "Failed to load containers";
        err.hidden = false;
        logsModalHasStreamableContainers = false;
        syncLogsFormDisabled();
        return;
      }
      const containers = j.containers || [];
      const initContainers = j.initContainers || [];
      const ephemeralContainers = j.ephemeralContainers || [];
      const total = containers.length + initContainers.length + ephemeralContainers.length;
      if (total === 0) {
        const o = document.createElement("option");
        o.value = "";
        o.textContent = "No containers";
        sel.appendChild(o);
        err.textContent = "No containers in pod spec.";
        err.hidden = false;
        logsModalHasStreamableContainers = false;
        syncLogsFormDisabled();
        return;
      }

      function addGroup(label, names) {
        if (!names.length) return;
        const og = document.createElement("optgroup");
        og.label = label;
        for (const n of names) {
          const o = document.createElement("option");
          o.value = n;
          o.textContent = n;
          og.appendChild(o);
        }
        sel.appendChild(og);
      }
      addGroup("Containers", containers);
      addGroup("Init containers", initContainers);
      addGroup("Ephemeral containers", ephemeralContainers);

      logsModalHasStreamableContainers = true;
      sel.selectedIndex = 0;
      syncLogsFormDisabled();
    })
    .catch((e) => {
      if (fetchTicket !== logsModalFetchGen || backdrop.hidden) return;
      if (logsModalPodName !== podName || backdrop.hidden) return;
      sel.innerHTML = "";
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "Error";
      sel.appendChild(o);
      err.textContent = String(e.message || e);
      err.hidden = false;
      logsModalHasStreamableContainers = false;
      syncLogsFormDisabled();
    });
}

/** @type {string | null} */
let exportLogsModalPod = null;

function podNameWithoutOrdinal(podName) {
  return String(podName).replace(/-\d+$/, "");
}

function buildExportLogsCommand(pod, container) {
  const base = podNameWithoutOrdinal(pod);
  return (
    `kubectl exec ${pod} -c ${container} -n ${currentNamespace} -- \\\n` +
    `  tar czf - --warning=no-file-changed --ignore-failed-read /opt/jfrog/${base}/var/log/ > ${base}Logs.tar.gz`
  );
}

function updateExportLogsPreview(pod, container) {
  const pre = document.getElementById("export-logs-cmd-preview");
  if (!pre) return;
  pre.textContent = pod && container ? buildExportLogsCommand(pod, container) : "";
}

function openExportLogsModal(podName) {
  if (!isJfrogExportLogsPod(podName)) return;
  exportLogsModalPod = podName;
  const backdrop = document.getElementById("modal-export-logs-backdrop");
  const title = document.getElementById("export-logs-modal-title");
  const sel = document.getElementById("export-logs-container-select");
  const err = document.getElementById("export-logs-error");
  const btn = document.getElementById("export-logs-download-btn");
  if (!backdrop || !sel || !title) return;

  title.textContent = `Export logs — ${podName}`;
  err.hidden = true;
  err.textContent = "";
  btn.disabled = true;
  sel.innerHTML = "";
  const loadingOpt = document.createElement("option");
  loadingOpt.value = "";
  loadingOpt.textContent = "Loading containers…";
  sel.appendChild(loadingOpt);
  updateExportLogsPreview(podName, "");
  backdrop.hidden = false;

  const q = new URLSearchParams({ namespace: currentNamespace, pod: podName });
  fetch(`/api/pod/containers?${q}`)
    .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
    .then(({ ok, j }) => {
      if (exportLogsModalPod !== podName || backdrop.hidden) return;
      sel.innerHTML = "";
      if (!ok) {
        err.textContent = j.error || "Failed to load containers";
        err.hidden = false;
        return;
      }
      const containers = j.containers || [];
      if (!containers.length) {
        err.textContent = "No containers in pod spec.";
        err.hidden = false;
        const o = document.createElement("option");
        o.value = "";
        o.textContent = "No containers";
        sel.appendChild(o);
        return;
      }
      for (const n of containers) {
        const o = document.createElement("option");
        o.value = n;
        o.textContent = n;
        sel.appendChild(o);
      }
      sel.selectedIndex = 0;
      btn.disabled = false;
      updateExportLogsPreview(podName, sel.value);
    })
    .catch((e) => {
      if (exportLogsModalPod !== podName || backdrop.hidden) return;
      err.textContent = String(e.message || e);
      err.hidden = false;
    });
}

async function downloadExportLogs() {
  const pod = exportLogsModalPod;
  const sel = document.getElementById("export-logs-container-select");
  const err = document.getElementById("export-logs-error");
  const btn = document.getElementById("export-logs-download-btn");
  const container = sel?.value?.trim();
  if (!pod || !container) return;

  const base = podNameWithoutOrdinal(pod);
  const filename = `${base}Logs.tar.gz`;
  const q = new URLSearchParams({ namespace: currentNamespace, pod, container });

  if (btn) btn.disabled = true;
  if (err) {
    err.hidden = true;
    err.textContent = "";
  }
  const status = document.getElementById("status");
  if (status) {
    status.classList.remove("err");
    status.classList.add("ok");
    status.textContent = `Exporting logs from ${pod}…`;
  }

  try {
    const r = await fetch(`/api/pod/export-logs?${q}`);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.error || r.statusText);
    }
    const blob = await r.blob();
    if (!blob.size) throw new Error("Empty archive (no log files or path not found)");

    let name = filename;
    const cd = r.headers.get("Content-Disposition");
    const m = cd?.match(/filename="?([^";\n]+)"?/);
    if (m?.[1]) name = m[1];

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);

    if (status) status.textContent = `Downloaded ${name}`;
    closeModalById("modal-export-logs-backdrop");
  } catch (e) {
    if (err) {
      err.textContent = String(e.message || e);
      err.hidden = false;
    }
    if (status) {
      status.classList.remove("ok");
      status.classList.add("err");
      status.textContent = String(e.message || e);
    }
  } finally {
    if (btn) btn.disabled = !sel?.value;
  }
}

function openDeleteConfirmModal(podName) {
  const backdrop = document.getElementById("modal-delete-backdrop");
  const nEl = document.getElementById("delete-pod-name");
  const nsEl = document.getElementById("delete-pod-ns");
  if (!backdrop || !nEl || !nsEl) return;
  nEl.textContent = podName;
  nsEl.textContent = currentNamespace;
  backdrop.dataset.pod = podName;
  backdrop.hidden = false;
}

function openDeleteDoneModal(podName, namespace) {
  const backdrop = document.getElementById("modal-delete-done-backdrop");
  const nEl = document.getElementById("delete-done-pod-name");
  const nsEl = document.getElementById("delete-done-pod-ns");
  if (!backdrop || !nEl || !nsEl) return;
  nEl.textContent = podName;
  nsEl.textContent = namespace;
  backdrop.hidden = false;
}

async function confirmDeletePod() {
  const backdrop = document.getElementById("modal-delete-backdrop");
  const podName = backdrop?.dataset?.pod;
  if (!podName) return;

  const ns = currentNamespace;
  closeModalById("modal-delete-backdrop");

  const status = document.getElementById("status");
  if (status) {
    status.classList.remove("err");
    status.classList.add("ok");
    status.textContent = "Deleting pod…";
  }

  const q = new URLSearchParams({ namespace: ns, pod: podName });
  try {
    const r = await fetch(`/api/pod?${q}`, { method: "DELETE" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    await redraw();
    await refreshHealth();
    if (status) {
      status.classList.remove("err");
      status.classList.add("ok");
      status.textContent = `Pod ${podName} deleted from namespace ${ns}`;
    }
    openDeleteDoneModal(podName, ns);
  } catch (e) {
    if (status) {
      status.classList.remove("ok");
      status.classList.add("err");
      status.textContent = String(e.message || e);
    }
  }
}

function wirePodKubectlUi() {
  const tbody = document.getElementById("pod-table-body");
  const menu = document.getElementById("pod-action-menu");

  tbody?.addEventListener("click", (e) => {
    const tr = e.target.closest("tr.pod-row-interactive");
    if (!tr || !tr.dataset.podName) return;
    e.stopPropagation();
    showPodActionMenu(e.clientX, e.clientY, tr.dataset.podName);
  });

  tbody?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const tr = e.target.closest("tr.pod-row-interactive");
    if (!tr || !tr.dataset.podName) return;
    e.preventDefault();
    const r = tr.getBoundingClientRect();
    showPodActionMenu(r.left + 8, r.bottom + 4, tr.dataset.podName);
  });

  menu?.addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = e.target.closest("[data-action]");
    if (!btn || !menu.dataset.pod) return;
    const action = btn.dataset.action;
    const pod = menu.dataset.pod;
    hidePodActionMenu();
    if (action === "describe") openDescribeModal(pod);
    else if (action === "containers") openContainersModal(pod);
    else if (action === "logs") openLogsModal(pod);
    else if (action === "export-logs") openExportLogsModal(pod);
    else if (action === "delete") openDeleteConfirmModal(pod);
  });

  document.addEventListener("click", () => hidePodActionMenu());

  document.querySelectorAll("[data-modal-close]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const which = btn.getAttribute("data-modal-close");
      if (which === "describe") closeModalById("modal-describe-backdrop");
      if (which === "containers") closeContainersModal();
      if (which === "logs") closeLogsModal();
      if (which === "export-logs") closeModalById("modal-export-logs-backdrop");
    });
  });

  document.getElementById("logs-stop-btn")?.addEventListener("click", () => {
    stopPodLogs();
  });

  document.getElementById("logs-all-containers")?.addEventListener("change", () => {
    syncLogsFormDisabled();
  });

  document.getElementById("logs-container-select")?.addEventListener("change", () => {
    syncLogsFormDisabled();
  });

  document.getElementById("logs-start-btn")?.addEventListener("click", () => {
    startPodLogStreamFromForm();
  });

  document.getElementById("export-logs-container-select")?.addEventListener("change", () => {
    if (exportLogsModalPod) {
      updateExportLogsPreview(exportLogsModalPod, document.getElementById("export-logs-container-select")?.value);
    }
  });

  document.getElementById("export-logs-download-btn")?.addEventListener("click", () => {
    downloadExportLogs();
  });

  document.getElementById("modal-export-logs-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "modal-export-logs-backdrop") closeModalById("modal-export-logs-backdrop");
  });

  document.getElementById("containers-refresh-btn")?.addEventListener("click", () => {
    loadContainersUsage();
  });
  document.getElementById("modal-containers-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "modal-containers-backdrop") closeContainersModal();
  });

  document.getElementById("modal-describe-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "modal-describe-backdrop") closeModalById("modal-describe-backdrop");
  });
  document.getElementById("modal-logs-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "modal-logs-backdrop") {
      closeLogsModal();
    }
  });
  document.getElementById("modal-delete-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "modal-delete-backdrop") closeModalById("modal-delete-backdrop");
  });

  document.getElementById("delete-no-btn")?.addEventListener("click", () => closeModalById("modal-delete-backdrop"));
  document.getElementById("delete-yes-btn")?.addEventListener("click", () => confirmDeletePod());

  document.getElementById("delete-done-close-btn")?.addEventListener("click", () => {
    closeModalById("modal-delete-done-backdrop");
  });

  document.getElementById("modal-delete-done-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "modal-delete-done-backdrop") closeModalById("modal-delete-done-backdrop");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    hidePodActionMenu();
    if (!document.getElementById("modal-logs-backdrop")?.hidden) {
      closeLogsModal();
    }
    closeModalById("modal-describe-backdrop");
    if (!document.getElementById("modal-containers-backdrop")?.hidden) closeContainersModal();
    closeModalById("modal-export-logs-backdrop");
    closeModalById("modal-delete-backdrop");
    closeModalById("modal-delete-done-backdrop");
  });
}

/** @type {string} */
let servicesOutputForCopy = "";

function renderKubectlSnapshotOutput(preId, metaId, output, updatedAt) {
  const pre = document.getElementById(preId);
  const meta = metaId ? document.getElementById(metaId) : null;
  if (!pre) return "";

  if (meta) {
    if (updatedAt) meta.textContent = `Last updated: ${new Date(updatedAt).toLocaleString()}`;
    else meta.textContent = "";
  }

  if (updatedAt == null) {
    const msg =
      "No snapshot for this namespace yet. Apply the namespace above and wait for the next poll.";
    pre.textContent = msg;
    return "";
  }

  const text = typeof output === "string" ? output.trimEnd() : "";
  const display = text || "(empty)";
  pre.textContent = display;
  return text;
}

const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
/** Services whose External IP is linked to the Artifactory login page (nginx front end or Artifactory itself). */
const ARTIFACTORY_SVC_RE = /nginx|artifactory/i;

/** `5672/TCP,15672/TCP` or `80:31234/TCP` -> service ports (TCP only: `kubectl port-forward` cannot forward UDP). */
function parseServicePorts(field) {
  const ports = [];
  for (const m of field.matchAll(/(\d+)(?::\d+)?\/(TCP|UDP|SCTP)/g)) {
    if (m[2] === "TCP" && !ports.includes(Number(m[1]))) ports.push(Number(m[1]));
  }
  return ports;
}

/**
 * Split `kubectl get svc` text into DOM nodes: identical text, but
 *  - each service NAME becomes a link that opens the "Expose service" dialog (port-forward.js), and
 *  - the EXTERNAL-IP of Artifactory/nginx services becomes a link to http://<ip>/ui/login (new tab).
 * Column alignment is untouched because only the name's / IP's own characters are wrapped.
 * @param {string} text
 * @returns {DocumentFragment}
 */
function linkifyServicesOutput(text) {
  const frag = document.createDocumentFragment();
  const lines = text.split("\n");
  const header = lines[0] || "";
  const start = header.indexOf("EXTERNAL-IP");
  const portsCol = header.indexOf("PORT(S)");
  const end = portsCol > start ? portsCol : -1;
  const clusterCol = header.indexOf("CLUSTER-IP");
  const clusterEnd = start > clusterCol ? start : undefined; // CLUSTER-IP is followed by EXTERNAL-IP
  const ageCol = header.indexOf("AGE");
  const portsEnd = ageCol > portsCol ? ageCol : undefined;

  lines.forEach((line, i) => {
    if (i > 0) frag.append("\n");
    const name = line.trim().split(/\s+/)[0] || "";
    if (i === 0 || !name) {
      frag.append(line);
      return;
    }
    /** @type {Array<{ start: number, end: number, node: Node }>} */
    const marks = [];

    // Headless services (CLUSTER-IP "None") have no cluster IP to forward to, so their names stay plain text.
    // `<none>` (ExternalName services) is treated the same way.
    const clusterIp = clusterCol >= 0 ? line.slice(clusterCol, clusterEnd).trim() : "";
    const hasClusterIp = clusterCol < 0 || !/^(none|<none>)$/i.test(clusterIp);

    const nameStart = line.indexOf(name);
    if (hasClusterIp) {
      const a = document.createElement("a");
      a.href = "#";
      a.className = "svc-name";
      a.setAttribute("role", "button");
      a.dataset.service = name;
      a.dataset.ports = portsCol >= 0 ? parseServicePorts(line.slice(portsCol, portsEnd)).join(",") : "";
      a.title = `Expose ${name} on 127.0.0.1 (kubectl port-forward)`;
      a.textContent = name;
      marks.push({ start: nameStart, end: nameStart + name.length, node: a });
    }

    if (start >= 0 && ARTIFACTORY_SVC_RE.test(name)) {
      const fieldEnd = end > start ? end : line.length;
      for (const m of line.slice(start, fieldEnd).matchAll(IPV4_RE)) {
        const ip = document.createElement("a");
        ip.href = `http://${m[0]}/ui/login`;
        ip.target = "_blank";
        ip.rel = "noopener noreferrer";
        ip.className = "svc-external-ip";
        ip.title = `Open http://${m[0]}/ui/login in a new tab`;
        ip.textContent = m[0];
        marks.push({ start: start + m.index, end: start + m.index + m[0].length, node: ip });
      }
    }

    marks.sort((x, y) => x.start - y.start);
    let last = 0;
    for (const mk of marks) {
      frag.append(line.slice(last, mk.start), mk.node);
      last = mk.end;
    }
    frag.append(line.slice(last));
  });
  return frag;
}

function renderServicesOutput(output, updatedAt, namespace = "") {
  servicesOutputForCopy = renderKubectlSnapshotOutput(
    "services-output",
    "services-meta",
    output,
    updatedAt
  );
  // Real output only (not the "No snapshot…"/"(empty)" placeholders): make External IPs clickable.
  const pre = document.getElementById("services-output");
  if (pre) pre.dataset.namespace = namespace || ""; // which namespace the names below belong to (port-forward.js)
  if (pre && servicesOutputForCopy) pre.replaceChildren(linkifyServicesOutput(servicesOutputForCopy));
}

function renderPodTable(pods, updatedAt) {
  hidePodActionMenu();
  const tbody = document.getElementById("pod-table-body");
  const meta = document.getElementById("pod-table-meta");
  if (!tbody) return;

  if (meta) {
    if (updatedAt) meta.textContent = `Last updated: ${new Date(updatedAt).toLocaleString()}`;
    else meta.textContent = "";
  }

  tbody.replaceChildren();

  if (updatedAt == null) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "muted";
    td.textContent =
      "No snapshot for this namespace yet. Apply the namespace above and wait for the next poll.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  if (!pods.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "muted";
    td.textContent = "No pods in this namespace.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const p of pods) {
    const tr = document.createElement("tr");
    tr.className = "pod-row-interactive";
    tr.dataset.podName = p.name ?? "";
    tr.setAttribute("tabindex", "0");
    tr.setAttribute("role", "button");
    tr.setAttribute("aria-haspopup", "menu");
    tr.setAttribute("aria-label", `Pod ${p.name ?? ""}, open actions menu`);
    const name = document.createElement("td");
    name.className = "pod-name";
    name.textContent = p.name ?? "";
    const ready = document.createElement("td");
    ready.className = "pod-ready";
    ready.textContent = p.ready ?? "";
    const status = document.createElement("td");
    status.className = "pod-status";
    status.textContent = p.status ?? "";
    const restarts = document.createElement("td");
    restarts.className = "pod-restarts";
    restarts.textContent = String(p.restarts ?? "");
    const node = document.createElement("td");
    node.className = "pod-node";
    node.textContent = p.node ?? "";
    node.title = p.node ?? "";
    tr.append(name, ready, status, restarts, node);
    tbody.appendChild(tr);
  }
}

async function redraw() {
  const data = await loadSeries();
  const nodes = data.nodes || {};
  const { labels, cpu: nCpu, mem: nMem } = nodes;
  const { cpu: pCpu, mem: pMem } = data.pods;

  chartNodesCpu = ensureNodeChart(
    document.getElementById("chart-nodes-cpu"),
    chartNodesCpu,
    labels,
    nCpu || [],
    "CPU (millicores)"
  );
  chartNodesMem = ensureNodeChart(
    document.getElementById("chart-nodes-mem"),
    chartNodesMem,
    labels,
    nMem || [],
    "Memory (MiB)"
  );
  chartPodsCpu = ensureChart(document.getElementById("chart-pods-cpu"), chartPodsCpu, labels, pCpu);
  chartPodsMem = ensureChart(document.getElementById("chart-pods-mem"), chartPodsMem, labels, pMem);
  renderServicesOutput(data.servicesOutput ?? "", data.servicesUpdatedAt ?? null, data.namespace);
  renderPodTable(data.podList || [], data.podListUpdatedAt ?? null);
}

function syncPollUiActive(pollMs) {
  const sec = Math.round(pollMs / 1000);
  document.querySelectorAll("#poll-group button").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.pollSeconds) === sec);
  });
}

function startUiRefresh(pollMs) {
  const ms = Math.max(5000, pollMs);
  if (uiRefreshTimer) clearInterval(uiRefreshTimer);
  uiRefreshTimer = setInterval(() => {
    refreshHealth().catch(() => {});
    redraw().catch(() => {});
  }, ms);
}

async function applyPollInterval(pollSeconds) {
  const r = await fetch("/api/poll-interval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pollSeconds }),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || r.statusText);
  }
  const j = await r.json();
  currentPollMs = j.pollMs;
  syncPollUiActive(currentPollMs);
  startUiRefresh(currentPollMs);
  notifyViewSettings();
  return j;
}

function wireRange() {
  document.getElementById("range-group").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-range]");
    if (!btn) return;
    currentRange = btn.dataset.range;
    document.querySelectorAll("#range-group button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    notifyViewSettings();
    redraw().catch((err) => console.error(err));
  });
}

/** The view settings a profile stores: active namespace, polling frequency in seconds, chart time range. */
export function getViewSettings() {
  return { namespace: currentNamespace, pollSeconds: Math.round(currentPollMs / 1000), range: currentRange };
}

/** Switch to the given settings (any missing or invalid part is left as it is) and refresh the dashboard. */
export async function applyViewSettings(settings) {
  if (RANGES.includes(settings?.range)) {
    currentRange = settings.range;
    document.querySelectorAll("#range-group button").forEach((b) => {
      b.classList.toggle("active", b.dataset.range === currentRange);
    });
  }
  const pollSeconds = Number(settings?.pollSeconds);
  if (Number.isFinite(pollSeconds) && pollSeconds >= 5 && pollSeconds * 1000 !== currentPollMs) {
    await applyPollInterval(pollSeconds);
  }
  if (settings?.namespace && settings.namespace !== currentNamespace) {
    await applyNamespace(settings.namespace);
    const sel = document.getElementById("namespace");
    if (sel) sel.dataset.touched = "";
    await loadNamespaces().catch(() => {}); // refills the list and selects the active namespace
    if (sel && sel.value !== settings.namespace) {
      // The namespace list could not be loaded (or does not contain it): still show what is active.
      if (![...sel.options].some((o) => o.value === settings.namespace)) {
        const o = document.createElement("option");
        o.value = settings.namespace;
        o.textContent = settings.namespace;
        sel.appendChild(o);
      }
      sel.value = settings.namespace;
      updateNamespaceMeta(settings.namespace);
    }
  }
  await redraw();
  await refreshHealth();
  notifyViewSettings();
}

function wirePollInterval() {
  document.getElementById("poll-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-poll-seconds]");
    if (!btn) return;
    const pollSeconds = Number(btn.dataset.pollSeconds);
    if (!Number.isFinite(pollSeconds) || pollSeconds < 5) return;
    document.querySelectorAll("#poll-group button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    applyPollInterval(pollSeconds)
      .then(() => refreshHealth())
      .catch((err) => {
        const el = document.getElementById("status");
        if (el) {
          el.classList.add("err");
          el.textContent = String(err.message || err);
        }
      });
  });
}

function wireForm() {
  const form = document.getElementById("ns-form");
  const sel = document.getElementById("namespace");
  sel?.addEventListener("change", () => {
    if (sel) {
      sel.dataset.touched = "1";
      updateNamespaceMeta(sel.value);
    }
  });
  sel?.addEventListener("focus", () => {
    loadNamespaces().catch(() => {});
  });
  form?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const ns = sel?.value?.trim();
    if (!ns) return;
    try {
      await applyNamespace(ns);
      currentNamespace = ns;
      if (sel) sel.dataset.touched = "";
      updateNamespaceMeta(ns);
      await redraw();
      await refreshHealth();
    } catch (e) {
      const el = document.getElementById("status");
      el.classList.add("err");
      el.textContent = String(e.message || e);
    }
  });
}

/** After moving a panel with canvases, Chart.js needs resize + legend refresh (zoom vs compact labels). */
function refreshChartsInPanel(panel) {
  if (typeof Chart === "undefined") return;
  for (const canvas of panel.querySelectorAll("canvas")) {
    const inst = Chart.getChart(canvas);
    if (!inst) continue;
    requestAnimationFrame(() => {
      inst.resize();
      inst.update("none");
    });
  }
}

/** @type {{ card: Element; body: HTMLElement } | null} */
let chartZoomState = null;

function openChartZoom(card) {
  if (chartZoomState) return;
  const body = card.querySelector(".panel-body");
  if (!body) return;

  const backdrop = document.getElementById("chart-zoom-backdrop");
  const slot = document.getElementById("chart-zoom-slot");
  const titleEl = document.getElementById("chart-zoom-title");
  const h = card.querySelector(".panel-head h2");
  titleEl.textContent = h?.textContent?.trim() || "Panel";

  chartZoomState = { card, body };
  slot.appendChild(body);
  backdrop.hidden = false;
  document.body.classList.add("chart-zoom-active");
  document.getElementById("chart-zoom-close")?.focus({ preventScroll: true });

  requestAnimationFrame(() => refreshChartsInPanel(body));
}

function closeChartZoom() {
  if (!chartZoomState) return;
  const { card, body } = chartZoomState;
  card.appendChild(body);

  const backdrop = document.getElementById("chart-zoom-backdrop");
  backdrop.hidden = true;
  document.body.classList.remove("chart-zoom-active");
  chartZoomState = null;

  requestAnimationFrame(() => refreshChartsInPanel(body));
}

function wireServicesCopy() {
  const btn = document.getElementById("services-copy-btn");
  const pre = document.getElementById("services-output");
  if (!btn || !pre) return;

  btn.addEventListener("click", async () => {
    const text = servicesOutputForCopy || pre.textContent || "";
    if (!text || text.startsWith("No snapshot")) return;
    try {
      await navigator.clipboard.writeText(text);
      const prev = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  });
}

function wireChartZoom() {
  const main = document.querySelector("main.grid");
  const backdrop = document.getElementById("chart-zoom-backdrop");
  const closeBtn = document.getElementById("chart-zoom-close");

  main?.addEventListener("click", (e) => {
    const btn = e.target.closest(".panel-enlarge");
    if (!btn) return;
    const card = btn.closest(".zoomable-card");
    if (card) openChartZoom(card);
  });

  closeBtn?.addEventListener("click", () => closeChartZoom());

  backdrop?.addEventListener("click", (e) => {
    if (e.target === backdrop) closeChartZoom();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && chartZoomState) {
      e.preventDefault();
      closeChartZoom();
    }
  });
}

/** After "Provision Artifactory" succeeds: switch the dashboard to the new namespace. */
function wireProvisionDone() {
  document.addEventListener("provision:done", async (ev) => {
    const ns = ev.detail?.namespace;
    if (!ns) return;
    try {
      await applyNamespace(ns);
      const sel = document.getElementById("namespace");
      if (sel) sel.dataset.touched = "";
      await loadNamespaces();
      await redraw();
      await refreshHealth();
    } catch (e) {
      console.error("provision:done", e);
    }
  });
}

/**
 * Put the saved namespace, polling frequency and time range in place before anything is loaded. The namespace and
 * polling frequency live on the server for the whole app, so without this the first load would still show whatever
 * the previous user left behind and only switch afterwards.
 */
async function restoreSavedSettings() {
  const settings = (await profilePromise)?.settings;
  if (!settings) return;
  if (RANGES.includes(settings.range)) {
    currentRange = settings.range;
    document.querySelectorAll("#range-group button").forEach((b) => {
      b.classList.toggle("active", b.dataset.range === currentRange);
    });
  }
  const pollSeconds = Number(settings.pollSeconds);
  if (Number.isFinite(pollSeconds) && pollSeconds >= 5) await applyPollInterval(pollSeconds);
  if (settings.namespace) await applyNamespace(settings.namespace);
}

async function boot() {
  try {
    await restoreSavedSettings();
  } catch (e) {
    startupRestoreError = e;
  }
  wireProvisionDone();
  wireRange();
  wirePollInterval();
  wireForm();
  wireChartZoom();
  wireServicesCopy();
  wirePodKubectlUi();
  try {
    await loadNamespaces();
  } catch (e) {
    fillNamespaceSelect([{ name: currentNamespace, status: "—", age: "—" }], currentNamespace);
    console.error("loadNamespaces:", e);
  }
  const health = await refreshHealth();
  if (health?.pollMs) currentPollMs = health.pollMs;
  syncPollUiActive(currentPollMs);
  startUiRefresh(currentPollMs);
  try {
    await redraw();
  } catch (e) {
    const el = document.getElementById("status");
    el.classList.add("err");
    el.textContent = String(e.message || e);
  }
  setInterval(() => {
    loadNamespaces().catch(() => {});
  }, 60000);
}

/** Resolves once the first load (namespaces, health, charts) has finished. */
export const appReady = boot();
