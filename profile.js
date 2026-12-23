/**
 * Per-user profile: what each user has saved about how they like the dashboard:
 *   - layout:   panel order, which panels are minimized, which panels are hidden ("Filter panels")
 *   - settings: namespace, polling frequency (seconds) and chart time range
 *
 * Stored next to the credentials, but in its own file so preferences never touch the password file:
 *   ~/.gkeCreds/gkeProfiles.json     (same folder as gkeCreds.json; override with GKE_CREDS_DIR)
 *   { "profiles": { "<username, lower-case>": {
 *       "layout":   { "order": [...], "collapsed": [...], "hidden": [...] },
 *       "settings": { "namespace": "...", "pollSeconds": 15, "range": "15m" },
 *       "savedAt": "..." } } }
 * The login gate (auth.js) has already put the signed-in username on req.user for every /api route.
 */
import fs from "fs/promises";
import path from "path";
import { CREDS_DIR, sameOrigin } from "./auth.js";

const PROFILES_FILE = path.join(CREDS_DIR, "gkeProfiles.json");
const PANEL_ID_RE = /^[a-z0-9-]{1,40}$/;
const MAX_PANELS = 50;
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/; // RFC 1123 label, same rule as the namespace API
const RANGES = ["5m", "15m", "30m", "1h", "4h"];

const key = (name) => String(name).toLowerCase();

async function readProfiles() {
  let text;
  try {
    text = await fs.readFile(PROFILES_FILE, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return {};
    throw e;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Profiles file ${PROFILES_FILE} is not valid JSON; fix or remove it.`);
  }
  if (!data || typeof data.profiles !== "object" || Array.isArray(data.profiles)) {
    throw new Error(`Profiles file ${PROFILES_FILE} has an unexpected format.`);
  }
  return data.profiles;
}

async function writeProfiles(profiles) {
  await fs.mkdir(CREDS_DIR, { recursive: true, mode: 0o700 });
  await fs.chmod(CREDS_DIR, 0o700).catch(() => {});
  const tmp = `${PROFILES_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({ profiles }, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, PROFILES_FILE); // atomic: a crash never leaves a half-written file
}

let writeChain = Promise.resolve();
function withWriteLock(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => {});
  return run;
}

/** A list of unique panel ids, or null if the value is not one. */
function cleanIdList(v) {
  if (!Array.isArray(v) || v.length > MAX_PANELS) return null;
  if (!v.every((x) => typeof x === "string" && PANEL_ID_RE.test(x))) return null;
  return [...new Set(v)];
}

/** Validated settings, or null if the value is not a valid { namespace, pollSeconds, range }. */
function cleanSettings(v) {
  if (!v || typeof v !== "object") return null;
  const { namespace, pollSeconds, range } = v;
  if (typeof namespace !== "string" || namespace.length > 63 || !NAMESPACE_RE.test(namespace)) return null;
  // Same limits as the polling API: multiples of 5 seconds, 5 s to 5 min.
  if (!Number.isInteger(pollSeconds) || pollSeconds < 5 || pollSeconds > 300 || pollSeconds % 5 !== 0) return null;
  if (!RANGES.includes(range)) return null;
  return { namespace, pollSeconds, range };
}

export function registerProfile(app) {
  app.get("/api/profile", async (req, res) => {
    const profiles = await readProfiles();
    const mine = profiles[key(req.user)];
    res.json({
      username: req.user,
      layout: mine?.layout
        ? { order: mine.layout.order, collapsed: mine.layout.collapsed, hidden: mine.layout.hidden ?? [] }
        : null,
      settings: mine?.settings ?? null,
      savedAt: mine?.savedAt ?? mine?.layout?.savedAt ?? null, // older files kept the timestamp inside `layout`
    });
  });

  // Save the whole profile (layout + settings) in one go.
  app.put("/api/profile", sameOrigin, async (req, res) => {
    const order = cleanIdList(req.body?.layout?.order);
    const collapsed = cleanIdList(req.body?.layout?.collapsed ?? []);
    const hidden = cleanIdList(req.body?.layout?.hidden ?? []);
    const settings = cleanSettings(req.body?.settings);
    if (!order || order.length === 0 || !collapsed || !hidden) {
      return res
        .status(400)
        .json({ error: "Layout must list panel ids in `order` and optionally `collapsed` and `hidden`." });
    }
    if (order.every((id) => hidden.includes(id))) {
      return res.status(400).json({ error: "At least one panel must stay visible." });
    }
    if (!settings) {
      return res.status(400).json({
        error: `Settings need a valid namespace, pollSeconds (5–300, multiple of 5) and range (${RANGES.join(", ")}).`,
      });
    }
    const record = { layout: { order, collapsed, hidden }, settings, savedAt: new Date().toISOString() };
    await withWriteLock(async () => {
      const profiles = await readProfiles();
      profiles[key(req.user)] = record;
      await writeProfiles(profiles);
    });
    res.json({ ok: true, ...record });
  });
}
