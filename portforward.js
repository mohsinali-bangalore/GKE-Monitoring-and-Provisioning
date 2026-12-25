/**
 * Port-forwarding for the Services panel: click a service, pick a local port, and the server runs
 *
 *     kubectl port-forward svc/<service> <localPort>:<servicePort> -n <namespace> --address 127.0.0.1
 *
 * then the browser opens http://127.0.0.1:<localPort>. The forward is a child process of this server, so it is only
 * reachable on the machine the server runs on (it binds 127.0.0.1 only). Forwards are listed in the panel, can be
 * stopped there, and are all stopped when the server exits.
 *
 * Routes (all behind the login gate; mutating ones also require same-origin):
 *   GET    /api/port-forwards          -> { enabled, forwards: [...] }
 *   POST   /api/port-forward           { namespace, service, servicePort, localPort? } -> the forward (201, or 200 when reused)
 *   DELETE /api/port-forward/:id       -> { ok: true }
 *
 * Env: PORT_FORWARD_ENABLED=false turns the feature off; PORT_FORWARD_MAX (default 10) caps concurrent forwards.
 */
import { spawn } from "child_process";
import crypto from "crypto";
import { sameOrigin } from "./auth.js";
import { noteGcloudAuthFailure } from "./gcloud-auth.js";

const ENABLED = process.env.PORT_FORWARD_ENABLED !== "false";
const MAX_FORWARDS = Math.max(1, Number(process.env.PORT_FORWARD_MAX) || 10);
const READY_TIMEOUT_MS = 15000;
const MIN_LOCAL_PORT = 1024; // unprivileged ports only
const BIND_ADDRESS = "127.0.0.1";

const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/; // RFC 1123 label
const SERVICE_RE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/; // services are RFC 1035 labels
const validPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;

/**
 * @typedef {{
 *   id: string, namespace: string, service: string, servicePort: number, localPort: number,
 *   startedAt: number, startedBy: string, child: import("child_process").ChildProcess,
 *   ready: Promise<void>, stopped: boolean
 * }} Forward
 */
/** @type {Map<string, Forward>} */
const forwards = new Map();

const publicView = (f) => ({
  id: f.id,
  namespace: f.namespace,
  service: f.service,
  servicePort: f.servicePort,
  localPort: f.localPort,
  url: `http://${BIND_ADDRESS}:${f.localPort}`,
  command: `kubectl port-forward svc/${f.service} ${f.localPort}:${f.servicePort} -n ${f.namespace}`,
  startedAt: f.startedAt,
  startedBy: f.startedBy,
});

function stopForward(f) {
  f.stopped = true;
  forwards.delete(f.id);
  if (f.child.exitCode === null && !f.child.killed) f.child.kill("SIGTERM");
}

export function stopAllForwards() {
  for (const f of [...forwards.values()]) stopForward(f);
}

/** Spawn kubectl and resolve once it prints "Forwarding from 127.0.0.1:<port>"; reject with kubectl's own error. */
function startForward({ namespace, service, servicePort, localPort, user }) {
  const args = [
    "port-forward",
    `svc/${service}`,
    `${localPort}:${servicePort}`,
    "-n",
    namespace,
    "--address",
    BIND_ADDRESS,
  ];
  const child = spawn("kubectl", args, { env: process.env });
  /** @type {Forward} */
  const f = {
    id: crypto.randomBytes(6).toString("hex"),
    namespace,
    service,
    servicePort,
    localPort,
    startedAt: Date.now(),
    startedBy: user || "",
    child,
    ready: Promise.resolve(),
    stopped: false,
  };
  forwards.set(f.id, f);

  f.ready = new Promise((resolve, reject) => {
    let err = "";
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      stopForward(f);
      done(reject, new Error(`kubectl port-forward did not become ready within ${READY_TIMEOUT_MS / 1000}s${err ? `: ${err.trim()}` : ""}`));
    }, READY_TIMEOUT_MS);

    // stdout must stay consumed for the life of the forward ("Handling connection for …" lines), or the pipe fills up.
    child.stdout.on("data", (d) => {
      if (!settled && String(d).includes("Forwarding from")) done(resolve);
    });
    child.stderr.on("data", (d) => {
      err = (err + d).slice(-4000);
    });
    child.on("error", (e) => {
      forwards.delete(f.id);
      done(reject, new Error(e.code === "ENOENT" ? "kubectl was not found on the server's PATH" : String(e.message || e)));
    });
    child.on("close", (code) => {
      forwards.delete(f.id); // the forward ended (stopped, pod restarted, connection lost): it is no longer usable
      if (code !== 0) noteGcloudAuthFailure(err); // expired `gcloud auth login`: the dashboard shows a banner
      done(reject, new Error(err.trim() || `kubectl port-forward exited with code ${code}`));
    });
  });
  f.ready.catch(() => {}); // the request handler reports the failure; avoid an unhandled rejection
  return f;
}

/** Friendlier text for the common kubectl failures. */
function explain(message) {
  const m = String(message);
  if (/unable to listen on any of the requested ports|address already in use/i.test(m)) {
    return "That local port is already in use on this machine. Pick another local port.";
  }
  if (/not found/i.test(m)) return m.replace(/^error:\s*/i, "");
  return m;
}

export function registerPortForward(app) {
  app.get("/api/port-forwards", (_req, res) => {
    res.json({ enabled: ENABLED, forwards: [...forwards.values()].filter((f) => !f.stopped).map(publicView) });
  });

  app.post("/api/port-forward", sameOrigin, async (req, res) => {
    if (!ENABLED) return res.status(403).json({ error: "Port forwarding is disabled on the server (PORT_FORWARD_ENABLED=false)." });

    const namespace = String(req.body?.namespace ?? "");
    const service = String(req.body?.service ?? "");
    const servicePort = Number(req.body?.servicePort);
    const localPort = req.body?.localPort == null || req.body.localPort === "" ? servicePort : Number(req.body.localPort);

    if (!namespace || namespace.length > 63 || !NAMESPACE_RE.test(namespace)) return res.status(400).json({ error: "Invalid namespace." });
    if (!service || service.length > 63 || !SERVICE_RE.test(service)) return res.status(400).json({ error: "Invalid service name." });
    if (!validPort(servicePort)) return res.status(400).json({ error: "Invalid service port." });
    if (!validPort(localPort) || localPort < MIN_LOCAL_PORT) {
      return res.status(400).json({ error: `Local port must be between ${MIN_LOCAL_PORT} and 65535.` });
    }

    // Same forward already running: reuse it (the user just wants the tab opened again).
    for (const f of forwards.values()) {
      if (f.localPort !== localPort) continue;
      if (f.namespace === namespace && f.service === service && f.servicePort === servicePort) {
        try {
          await f.ready;
          return res.json({ ...publicView(f), reused: true });
        } catch (e) {
          return res.status(502).json({ error: explain(e.message) });
        }
      }
      return res.status(409).json({
        error: `Local port ${localPort} already forwards ${f.service}:${f.servicePort} (${f.namespace}). Stop that forward or pick another local port.`,
      });
    }
    if (forwards.size >= MAX_FORWARDS) {
      return res.status(429).json({ error: `Too many active port-forwards (limit ${MAX_FORWARDS}). Stop one first.` });
    }

    const f = startForward({ namespace, service, servicePort, localPort, user: req.user });
    try {
      await f.ready;
    } catch (e) {
      return res.status(502).json({ error: explain(e.message) });
    }
    res.status(201).json({ ...publicView(f), reused: false });
  });

  app.delete("/api/port-forward/:id", sameOrigin, (req, res) => {
    const f = forwards.get(String(req.params.id));
    if (!f) return res.status(404).json({ error: "No such port-forward (it may have already ended)." });
    stopForward(f);
    res.json({ ok: true });
  });

  // The forwards are children of this process: take them down with it.
  process.on("exit", stopAllForwards);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(sig, () => {
      stopAllForwards();
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
}
