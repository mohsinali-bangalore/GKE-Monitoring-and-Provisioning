/**
 * RabbitMQ Queues panel: queue depths for the Xray RabbitMQ in the active namespace, read with
 *
 *     kubectl exec <rabbitmq pod> -c rabbitmq -n <ns> -- rabbitmqctl list_queues -p <vhost> \
 *         name messages messages_ready messages_unacknowledged consumers --formatter json
 *
 * for every vhost (`rabbitmqctl list_vhosts`). Nothing is exposed on localhost and no RabbitMQ password is needed:
 * `rabbitmqctl` authenticates inside the pod. Needs RBAC for `pods/exec`.
 *
 *   GET /api/rabbitmq/queues[?namespace=<ns>]  (defaults to the active namespace)
 *   -> { namespace, available, message?, pod?, container?, vhosts?, queues?, totals?, errors?, updatedAt }
 *
 * `available: false` (with a message) means "nothing to show": `kind: "info"` = no (running) RabbitMQ pod in that
 * namespace, `kind: "error"` = kubectl / exec failed.
 *
 * Env: RABBITMQ_CONTAINER (default "rabbitmq"), RABBITMQ_CACHE_MS (default 2000).
 */
import { spawn } from "child_process";
import { noteGcloudAuthFailure } from "./gcloud-auth.js";

const CONTAINER = process.env.RABBITMQ_CONTAINER || "rabbitmq";
const CACHE_MS = Math.max(0, Number(process.env.RABBITMQ_CACHE_MS) || 2000);
const VHOST_CACHE_MS = 60000;
const EXEC_TIMEOUT_MS = 20000;
const MAX_VHOSTS = 20;
const MAX_QUEUES = 5000;

const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
/** The Xray chart's StatefulSet pods: `xray-rabbitmq-0`, `<release>-rabbitmq-1`, ... */
const RABBIT_POD_RE = /^[a-z0-9]([-a-z0-9]*)?rabbitmq-\d+$/;
const VHOST_RE = /^[A-Za-z0-9_./@:+-]{1,255}$/;

/** kubectl with a timeout; resolves { code, out, err } and never rejects. */
function run(args, timeoutMs = EXEC_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const out = [];
    const err = [];
    let done = false;
    const child = spawn("kubectl", args, { env: process.env });
    const finish = (code, extra = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const errText = (Buffer.concat(err).toString("utf8") + extra).trim();
      if (code !== 0) noteGcloudAuthFailure(errText); // expired `gcloud auth login`: the dashboard shows a banner
      resolve({ code, out: Buffer.concat(out).toString("utf8"), err: errText });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(124, `timed out after ${timeoutMs / 1000}s`);
    }, timeoutMs);
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => finish(127, e.code === "ENOENT" ? "kubectl was not found on the server's PATH" : String(e.message || e)));
    child.on("close", (code) => finish(code ?? 1));
  });
}

/**
 * rabbitmqctl may print notices around the JSON ("Listing queues for vhost ..."), so take everything between the
 * first "[" and the last "]". Returns the parsed array, or null if there is none.
 */
export function parseJsonArray(text) {
  const s = String(text);
  const a = s.indexOf("[");
  const b = s.lastIndexOf("]");
  if (a < 0 || b < a) return null;
  try {
    const v = JSON.parse(s.slice(a, b + 1));
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Normalise one rabbitmqctl row. */
export function toQueueRow(vhost, r) {
  return {
    vhost,
    name: String(r?.name ?? ""),
    messages: num(r?.messages),
    messages_ready: num(r?.messages_ready),
    messages_unacknowledged: num(r?.messages_unacknowledged),
    consumers: num(r?.consumers),
  };
}

const exec = (pod, ns, cmd) => run(["exec", pod, "-c", CONTAINER, "-n", ns, "--", ...cmd]);

async function findPod(ns) {
  const r = await run(["get", "pods", "-n", ns, "-o", 'jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.status.phase}{"\\n"}{end}'], 15000);
  if (r.code !== 0) return { error: r.err || `kubectl exited ${r.code}` };
  const pods = r.out
    .split("\n")
    .map((l) => l.split("\t"))
    .filter(([name]) => name && RABBIT_POD_RE.test(name))
    .map(([name, phase]) => ({ name, phase }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!pods.length) return { missing: true };
  const running = pods.find((p) => p.phase === "Running");
  return running ? { pod: running.name } : { notRunning: pods[0].name, phase: pods[0].phase };
}

/** @type {Map<string, { t: number, vhosts: string[] }>} */
const vhostCache = new Map();

async function listVhosts(pod, ns) {
  const key = `${ns}/${pod}`;
  const hit = vhostCache.get(key);
  if (hit && Date.now() - hit.t < VHOST_CACHE_MS) return { vhosts: hit.vhosts };
  const r = await exec(pod, ns, ["rabbitmqctl", "list_vhosts", "--formatter", "json"]);
  if (r.code !== 0) return { error: r.err || `rabbitmqctl exited ${r.code}` };
  const rows = parseJsonArray(r.out);
  if (!rows) return { error: "Could not read the vhost list from rabbitmqctl." };
  const vhosts = rows.map((v) => String(v?.name ?? "")).filter(Boolean);
  vhostCache.set(key, { t: Date.now(), vhosts });
  return { vhosts };
}

async function collect(ns) {
  const base = { namespace: ns, updatedAt: Date.now() };
  const found = await findPod(ns);
  if (found.error) return { ...base, available: false, kind: "error", message: found.error };
  if (found.missing) {
    return { ...base, available: false, kind: "info", message: `No RabbitMQ pod (…rabbitmq-0) found in namespace ${ns}. Is Xray installed here?` };
  }
  if (found.notRunning) {
    return { ...base, available: false, kind: "info", message: `RabbitMQ pod ${found.notRunning} is ${found.phase || "not running"}.` };
  }
  const pod = found.pod;

  const vh = await listVhosts(pod, ns);
  if (vh.error) return { ...base, available: false, kind: "error", pod, message: vh.error };

  const errors = [];
  const usable = [];
  for (const v of vh.vhosts) {
    if (VHOST_RE.test(v)) usable.push(v);
    else errors.push(`Skipped vhost with unsupported characters: ${JSON.stringify(v)}`);
  }
  if (usable.length > MAX_VHOSTS) errors.push(`Only the first ${MAX_VHOSTS} of ${usable.length} vhosts are shown.`);

  const results = await Promise.all(
    usable.slice(0, MAX_VHOSTS).map(async (v) => {
      const r = await exec(pod, ns, [
        "rabbitmqctl",
        "list_queues",
        "-p",
        v,
        "name",
        "messages",
        "messages_ready",
        "messages_unacknowledged",
        "consumers",
        "--formatter",
        "json",
      ]);
      if (r.code !== 0) return { vhost: v, error: r.err || `rabbitmqctl exited ${r.code}` };
      const rows = parseJsonArray(r.out);
      if (!rows) return { vhost: v, error: "Could not read the queue list from rabbitmqctl." };
      return { vhost: v, rows: rows.map((row) => toQueueRow(v, row)) };
    })
  );

  const queues = [];
  const withQueues = [];
  for (const res of results) {
    if (res.error) errors.push(`vhost ${res.vhost}: ${res.error}`);
    else if (res.rows.length) {
      withQueues.push(res.vhost);
      queues.push(...res.rows);
    }
  }
  if (!queues.length && errors.length && errors.length >= results.length) {
    return { ...base, available: false, kind: "error", pod, message: errors[0] };
  }

  const truncated = queues.length > MAX_QUEUES;
  if (truncated) {
    queues.sort((a, b) => b.messages - a.messages);
    queues.length = MAX_QUEUES;
    errors.push(`Only ${MAX_QUEUES} queues are shown.`);
  }

  const totals = queues.reduce(
    (t, q) => ({
      queues: t.queues + 1,
      messages: t.messages + q.messages,
      messages_ready: t.messages_ready + q.messages_ready,
      messages_unacknowledged: t.messages_unacknowledged + q.messages_unacknowledged,
      consumers: t.consumers + q.consumers,
    }),
    { queues: 0, messages: 0, messages_ready: 0, messages_unacknowledged: 0, consumers: 0 }
  );

  return { ...base, available: true, pod, container: CONTAINER, vhosts: withQueues, queues, totals, errors };
}

/** @type {Map<string, { t: number, data?: object, pending?: Promise<object> }>} */
const cache = new Map();

/** One kubectl round-trip per namespace per CACHE_MS, shared by every open browser tab. */
function cached(ns) {
  const hit = cache.get(ns);
  if (hit?.pending) return hit.pending;
  if (hit?.data && Date.now() - hit.t < CACHE_MS) return Promise.resolve(hit.data);
  const pending = collect(ns)
    .catch((e) => ({ namespace: ns, available: false, kind: "error", message: String(e?.message || e), updatedAt: Date.now() }))
    .then((data) => {
      cache.set(ns, { t: Date.now(), data });
      return data;
    });
  cache.set(ns, { t: hit?.t ?? 0, data: hit?.data, pending });
  return pending;
}

/** @param {{ getNamespace: () => string }} opts  the active namespace, used when the request names none */
export function registerRabbitmq(app, { getNamespace }) {
  app.get("/api/rabbitmq/queues", async (req, res) => {
    const ns = String(req.query.namespace || getNamespace());
    if (!ns || ns.length > 63 || !NAMESPACE_RE.test(ns)) return res.status(400).json({ error: "Invalid namespace" });
    res.json(await cached(ns));
  });
}
