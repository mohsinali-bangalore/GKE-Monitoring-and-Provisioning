/**
 * Services panel -> "Expose service". Clicking a service name in the `kubectl get svc` output (app.js turns the names
 * into .svc-name links) opens a small dialog: choose the service port and a local port, and the server runs
 *   kubectl port-forward svc/<name> <local>:<port> -n <namespace>
 * (portforward.js), after which a new browser tab opens on http://127.0.0.1:<local>. Running forwards are listed under
 * the services output with Open and Stop buttons.
 *
 * The forward lives on the machine running this server, so 127.0.0.1 in your browser only reaches it when the
 * dashboard itself is served from your own machine.
 */
const $ = (id) => document.getElementById(id);

const els = {
  backdrop: $("modal-pf-backdrop"),
  closeX: $("pf-close-x"),
  cancel: $("pf-cancel"),
  lead: $("pf-lead"),
  form: $("pf-form"),
  servicePort: $("pf-service-port"),
  localPort: $("pf-local-port"),
  command: $("pf-command"),
  error: $("pf-error"),
  note: $("pf-note"),
  start: $("pf-start"),
  active: $("pf-active"),
  activeList: $("pf-active-list"),
};

/** @type {{ namespace: string, service: string } | null} */
let target = null;
let busy = false;
/** @type {Array<{ id: string, namespace: string, service: string, servicePort: number, localPort: number, url: string, command: string }>} */
let forwards = [];
let forwardsEnabled = true;

/** Unprivileged default: the service port itself when it is >= 1024, otherwise +8000 (80 -> 8080, 443 -> 8443). */
const defaultLocalPort = (servicePort) => (servicePort >= 1024 ? servicePort : Math.min(65535, servicePort + 8000));

async function api(url, opts) {
  const r = await fetch(url, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

// ---------------------------------------------------------------------------------------------------------------------
// Running forwards
// ---------------------------------------------------------------------------------------------------------------------
function renderForwards() {
  if (!els.active) return;
  els.active.hidden = forwards.length === 0;
  els.activeList.replaceChildren(
    ...forwards.map((f) => {
      const li = document.createElement("li");
      const code = document.createElement("code");
      code.textContent = `127.0.0.1:${f.localPort} → ${f.service}:${f.servicePort} (${f.namespace})`;
      code.title = f.command;
      const open = document.createElement("button");
      open.type = "button";
      open.textContent = "Open";
      open.addEventListener("click", () => window.open(f.url, "_blank", "noopener,noreferrer"));
      const stop = document.createElement("button");
      stop.type = "button";
      stop.textContent = "Stop";
      stop.addEventListener("click", async () => {
        stop.disabled = true;
        try {
          await api(`/api/port-forward/${encodeURIComponent(f.id)}`, { method: "DELETE" });
        } catch {
          /* already gone: the refresh below drops it */
        }
        await refreshForwards();
      });
      li.append(code, open, stop);
      return li;
    })
  );
}

let hintTimer = 0;
function hintOpenButton() {
  const title = els.active?.querySelector(".pf-active-title");
  if (!title) return;
  const normal = "Exposed services (kubectl port-forward)";
  title.textContent = `${normal} — if the new tab did not open, use Open`;
  title.classList.add("pf-hint");
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    title.textContent = normal;
    title.classList.remove("pf-hint");
  }, 10000);
}

async function refreshForwards() {
  try {
    const j = await api("/api/port-forwards");
    forwards = j.forwards || [];
    forwardsEnabled = j.enabled !== false;
    renderForwards();
  } catch {
    /* offline / signed out: session.js handles the latter */
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------------------------------------------------
function showError(text) {
  els.error.textContent = text || "";
  els.error.hidden = !text;
}

function renderCommand() {
  if (!target) return;
  const sp = els.servicePort.value || "<port>";
  const lp = els.localPort.value || "<port>";
  els.command.textContent = `kubectl port-forward svc/${target.service} ${lp}:${sp} -n ${target.namespace}`;
}

function setBusy(on) {
  busy = on;
  els.start.disabled = on;
  els.servicePort.disabled = on;
  els.localPort.disabled = on;
  els.start.textContent = on ? "Starting…" : "Expose & open";
}

function openDialog(service, namespace, ports) {
  target = { namespace, service };
  showError("");
  setBusy(false);
  els.note.hidden = true;
  els.lead.textContent = `${service} · namespace ${namespace}`;

  els.servicePort.replaceChildren(
    ...ports.map((p) => {
      const o = document.createElement("option");
      o.value = String(p);
      o.textContent = String(p);
      return o;
    })
  );

  // A forward for this service is already running: show its ports so "Expose & open" just reopens the tab.
  const existing = forwards.find((f) => f.namespace === namespace && f.service === service);
  const noPorts = ports.length === 0;
  els.start.disabled = noPorts || !forwardsEnabled;
  els.servicePort.disabled = noPorts;
  els.localPort.disabled = noPorts;
  if (noPorts) {
    els.localPort.value = "";
    showError("This service has no TCP ports to forward.");
  } else if (!forwardsEnabled) {
    showError("Port forwarding is disabled on the server (PORT_FORWARD_ENABLED=false).");
  }
  if (existing && ports.includes(existing.servicePort)) {
    els.servicePort.value = String(existing.servicePort);
    els.localPort.value = String(existing.localPort);
    els.note.textContent = `Already exposed on 127.0.0.1:${existing.localPort}. Expose & open will reuse it.`;
    els.note.hidden = false;
  } else if (!noPorts) {
    els.localPort.value = String(defaultLocalPort(ports[0]));
  }
  renderCommand();
  els.backdrop.hidden = false;
  (noPorts ? els.cancel : els.localPort).focus();
}

function closeDialog() {
  if (busy) return;
  els.backdrop.hidden = true;
  target = null;
}

async function submit(ev) {
  ev.preventDefault();
  if (!target || busy) return;
  const servicePort = Number(els.servicePort.value);
  const localPort = Number(els.localPort.value);
  if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
    showError("Local port must be a whole number between 1024 and 65535.");
    els.localPort.focus();
    return;
  }
  showError("");
  setBusy(true);

  try {
    const f = await api("/api/port-forward", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ namespace: target.namespace, service: target.service, servicePort, localPort }),
    });
    const tab = window.open(f.url, "_blank"); // straight away: the click's permission to open a tab does not last long
    if (tab) tab.opener = null;
    busy = false;
    els.backdrop.hidden = true;
    target = null;
    await refreshForwards();
    // No window handle back: either a pop-up blocker stopped the tab or the browser just doesn't hand one out.
    // Either way the forward is running and listed below, so point at its Open button for a few seconds.
    if (!tab) hintOpenButton();
  } catch (e) {
    setBusy(false);
    showError(String(e.message || e));
  }
}

els.form?.addEventListener("submit", submit);
els.servicePort?.addEventListener("change", () => {
  // Keep the suggested local port in step with the chosen service port until the user types their own.
  if (els.localPort.dataset.touched !== "1") els.localPort.value = String(defaultLocalPort(Number(els.servicePort.value)));
  renderCommand();
});
els.localPort?.addEventListener("input", () => {
  els.localPort.dataset.touched = "1";
  renderCommand();
});
els.closeX?.addEventListener("click", closeDialog);
els.cancel?.addEventListener("click", closeDialog);
els.backdrop?.addEventListener("click", (e) => {
  if (e.target === els.backdrop) closeDialog();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && els.backdrop && !els.backdrop.hidden) {
    e.stopPropagation();
    closeDialog();
  }
});

// Service names are rebuilt on every refresh (and the panel body moves when it is enlarged): delegate from the document.
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element ? e.target.closest("a.svc-name") : null;
  if (!a) return;
  e.preventDefault();
  const namespace = a.closest("#services-output")?.dataset.namespace || "";
  if (!namespace) return;
  els.localPort.dataset.touched = "";
  const ports = (a.dataset.ports || "").split(",").filter(Boolean).map(Number);
  openDialog(a.dataset.service, namespace, ports);
});

refreshForwards();
setInterval(refreshForwards, 10000);
