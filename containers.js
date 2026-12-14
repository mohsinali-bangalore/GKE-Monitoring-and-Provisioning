/**
 * Per-container view of one pod: `kubectl top pod <pod> --containers` (CPU/memory)
 * merged with the pod's spec + status (type, state, ready, restarts, image).
 * Pure helpers only — the Express route lives in server.js.
 */

/**
 * Parse `kubectl top pod <pod> -n <ns> --containers` output.
 * Columns: POD  NAME  CPU(cores)  MEMORY(bytes)
 * @param {string} text
 * @returns {Map<string, { cpu: string, memory: string }>} container name → usage
 */
export function parseTopContainers(text) {
  const usage = new Map();
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4) continue;
    if (cols[0].toUpperCase() === "POD" && cols[1].toUpperCase() === "NAME") continue; // header
    usage.set(cols[1], { cpu: cols[2], memory: cols[3] });
  }
  return usage;
}

/** @param {any} st one entry of status.*ContainerStatuses */
function describeState(st) {
  const s = st?.state;
  if (!s) return { kind: "unknown", text: "Unknown" };
  if (s.running) return { kind: "running", text: "Running" };
  if (s.waiting) return { kind: "waiting", text: s.waiting.reason ? `Waiting (${s.waiting.reason})` : "Waiting" };
  if (s.terminated) {
    const why = s.terminated.reason || (s.terminated.exitCode != null ? `exit ${s.terminated.exitCode}` : "");
    return { kind: "terminated", text: why ? `Terminated (${why})` : "Terminated" };
  }
  return { kind: "unknown", text: "Unknown" };
}

/**
 * @param {any} pod parsed `kubectl get pod -o json`
 * @param {Map<string, { cpu: string, memory: string }>} usage from {@link parseTopContainers}
 */
export function buildContainerRows(pod, usage) {
  const spec = pod?.spec || {};
  const status = pod?.status || {};
  const byName = (list) => new Map((list || []).map((s) => [s.name, s]));
  const mainStatus = byName(status.containerStatuses);
  const initStatus = byName(status.initContainerStatuses);
  const ephStatus = byName(status.ephemeralContainerStatuses);

  const rows = [];
  const add = (c, type, statuses) => {
    if (!c?.name) return;
    const st = statuses.get(c.name);
    const state = describeState(st);
    const u = usage.get(c.name);
    rows.push({
      name: c.name,
      type,
      state: state.text,
      stateKind: state.kind,
      ready: st ? Boolean(st.ready) : false,
      restarts: st ? Number(st.restartCount) || 0 : 0,
      image: st?.image || c.image || "",
      cpu: u ? u.cpu : null,
      memory: u ? u.memory : null,
    });
  };

  for (const c of spec.containers || []) add(c, "container", mainStatus);
  for (const c of spec.initContainers || []) {
    // Native sidecars are init containers with restartPolicy: Always (they keep running).
    add(c, c.restartPolicy === "Always" ? "sidecar" : "init", initStatus);
  }
  for (const c of spec.ephemeralContainers || []) add(c, "ephemeral", ephStatus);
  return rows;
}
