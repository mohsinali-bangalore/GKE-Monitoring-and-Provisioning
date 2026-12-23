/**
 * Local login for the dashboard.
 *
 * Users live in a hidden folder on this Mac, not in a central store:
 *   ~/.gkeCreds/gkeCreds.json        (override the folder with GKE_CREDS_DIR)
 * The folder is created 0700 and the file 0600. Each user is stored as
 *   { "username": "...", "password": { "algo": "scrypt", "salt": "...", "hash": "..." }, "createdAt": "..." }
 * i.e. the password is kept as a salted scrypt hash, never in clear text.
 *
 * Flow: "Sign in" creates an account, "Log in" checks the file. A successful log-in sets an HttpOnly,
 * SameSite=Strict session cookie; everything except the login page and /api/auth/* requires it.
 * Sessions are held in memory, so restarting the server logs everyone out.
 */
import crypto from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";

const scrypt = promisify(crypto.scrypt);

export const CREDS_DIR = process.env.GKE_CREDS_DIR || path.join(os.homedir(), ".gkeCreds");
export const CREDS_FILE = path.join(CREDS_DIR, "gkeCreds.json");

const COOKIE = "gke_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 128;

/**
 * Password policy for NEW accounts (sign in): at least MIN_PASSWORD characters, one uppercase letter and one special
 * character (anything that is not a letter, digit or whitespace). public/login.js mirrors these rules for the live
 * checklist; this server-side check is the one that counts. Existing accounts can still log in with what they have.
 */
export const PASSWORD_RULES_TEXT = `Password must be at least ${MIN_PASSWORD} characters and include an uppercase letter and a special character (e.g. ! @ # $ %).`;
export function passwordProblems(password) {
  const problems = [];
  if (password.length < MIN_PASSWORD) problems.push("length");
  if (!/\p{Lu}/u.test(password)) problems.push("uppercase");
  if (!/[^\p{L}\p{N}\s]/u.test(password)) problems.push("special");
  return problems;
}

export const MSG_NO_USER = "User does not exists. Sign-In first...";
export const MSG_BAD_PASSWORD = "Incorrect password.";

// ---------------------------------------------------------------------------------------------------------------------
// Credential file
// ---------------------------------------------------------------------------------------------------------------------

/** Read the users; a missing file just means "nobody has signed in yet". Throws if the file is unreadable/corrupt. */
async function readUsers() {
  let text;
  try {
    text = await fs.readFile(CREDS_FILE, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Credentials file ${CREDS_FILE} is not valid JSON; fix or remove it.`);
  }
  if (!data || !Array.isArray(data.users)) throw new Error(`Credentials file ${CREDS_FILE} has an unexpected format.`);
  return data.users;
}

async function writeUsers(users) {
  await fs.mkdir(CREDS_DIR, { recursive: true, mode: 0o700 });
  await fs.chmod(CREDS_DIR, 0o700).catch(() => {});
  const tmp = `${CREDS_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({ users }, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, CREDS_FILE); // atomic: a crash never leaves a half-written file
}

/** Serialise read-modify-write cycles so two sign-ins at once cannot overwrite each other. */
let writeChain = Promise.resolve();
function withWriteLock(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => {});
  return run;
}

const key = (name) => String(name).toLowerCase();

async function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = await scrypt(password, salt, 64);
  return { algo: "scrypt", salt: salt.toString("hex"), hash: hash.toString("hex") };
}

async function verifyPassword(password, stored) {
  if (!stored || stored.algo !== "scrypt") return false;
  const expected = Buffer.from(String(stored.hash), "hex");
  const actual = await scrypt(password, Buffer.from(String(stored.salt), "hex"), expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ---------------------------------------------------------------------------------------------------------------------
// Sessions and throttling
// ---------------------------------------------------------------------------------------------------------------------

/** @type {Map<string, { username: string, expires: number }>} */
const sessions = new Map();

function createSession(username) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { username, expires: Date.now() + SESSION_TTL_MS });
  return token;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* malformed cookie value: ignore it */
    }
  }
  return out;
}

// Drop expired sessions now and then (they are also dropped when presented).
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) if (s.expires < now) sessions.delete(t);
}, 10 * 60 * 1000).unref();

function sessionFrom(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expires < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token, username: s.username };
}

const cookieAttrs = "Path=/; HttpOnly; SameSite=Strict";
const setSessionCookie = (res, token) =>
  res.setHeader("Set-Cookie", `${COOKIE}=${token}; ${cookieAttrs}; Max-Age=${SESSION_TTL_MS / 1000}`);
const clearSessionCookie = (res) => res.setHeader("Set-Cookie", `${COOKIE}=; ${cookieAttrs}; Max-Age=0`);

/** Slow down password guessing: 5 wrong passwords for a user from one address lock that pair for a minute. */
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;
/** @type {Map<string, { fails: number, lockedUntil: number }>} */
const attempts = new Map();
const attemptKey = (req, username) => `${req.ip}|${key(username)}`;

function lockedFor(k) {
  const a = attempts.get(k);
  return a && a.lockedUntil > Date.now() ? Math.ceil((a.lockedUntil - Date.now()) / 1000) : 0;
}
function recordFailure(k) {
  const a = attempts.get(k) || { fails: 0, lockedUntil: 0 };
  a.fails += 1;
  if (a.fails >= MAX_FAILS) {
    a.fails = 0;
    a.lockedUntil = Date.now() + LOCK_MS;
  }
  attempts.set(k, a);
}

// ---------------------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------------------

/** Pages and files the login screen itself needs. Everything else requires a session. */
const PUBLIC_PATHS = new Set(["/login.html", "/login.js", "/styles.css", "/favicon.ico"]);

/** Reject cross-origin browser requests to the auth endpoints. */
export function sameOrigin(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      /* invalid */
    }
    if (host !== req.get("host")) return res.status(403).json({ error: "Cross-origin request rejected" });
  }
  next();
}

function readCredentials(req) {
  const username = String(req.body?.username ?? "").trim();
  const password = String(req.body?.password ?? "");
  return { username, password };
}

export function registerAuth(app) {
  // Gate: runs before the static files and every other route.
  app.use((req, res, next) => {
    const s = sessionFrom(req);
    if (req.path === "/login.html" && s) return res.redirect("/"); // already logged in
    if (PUBLIC_PATHS.has(req.path) || req.path.startsWith("/api/auth/")) return next();
    if (s) {
      req.user = s.username;
      return next();
    }
    if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Not logged in" });
    return res.redirect("/login.html");
  });

  app.get("/api/auth/me", (req, res) => {
    const s = sessionFrom(req);
    if (!s) return res.status(401).json({ error: "Not logged in" });
    res.json({ username: s.username });
  });

  // Sign in = create an account.
  app.post("/api/auth/signin", sameOrigin, async (req, res) => {
    const { username, password } = readCredentials(req);
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: "Username must be 3–32 characters: letters, digits, dot, dash or underscore." });
    }
    if (password.length > MAX_PASSWORD) {
      return res.status(400).json({ error: `Password must be at most ${MAX_PASSWORD} characters.` });
    }
    if (passwordProblems(password).length) {
      return res.status(400).json({ error: PASSWORD_RULES_TEXT, code: "weak-password" });
    }
    try {
      await withWriteLock(async () => {
        const users = await readUsers();
        if (users.some((u) => key(u.username) === key(username))) {
          const err = new Error("That username is already taken. Log in instead.");
          err.status = 409;
          throw err;
        }
        users.push({ username, password: await hashPassword(password), createdAt: new Date().toISOString() });
        await writeUsers(users);
      });
    } catch (e) {
      return res.status(e.status || 500).json({ error: String(e.message || e) });
    }
    res.status(201).json({ ok: true, username });
  });

  app.post("/api/auth/login", sameOrigin, async (req, res) => {
    const { username, password } = readCredentials(req);
    if (!username || !password) return res.status(400).json({ error: "Enter your username and password." });

    const k = attemptKey(req, username);
    const wait = lockedFor(k);
    if (wait) return res.status(429).json({ error: `Too many wrong passwords. Try again in ${wait}s.` });

    let users;
    try {
      users = await readUsers();
    } catch (e) {
      return res.status(500).json({ error: String(e.message || e) });
    }
    const user = users.find((u) => key(u.username) === key(username));
    if (!user) return res.status(404).json({ error: MSG_NO_USER, code: "no-user" });

    if (!(await verifyPassword(password, user.password))) {
      recordFailure(k);
      return res.status(401).json({ error: MSG_BAD_PASSWORD, code: "bad-password" });
    }
    attempts.delete(k);
    setSessionCookie(res, createSession(user.username));
    res.json({ ok: true, username: user.username });
  });

  app.post("/api/auth/logout", sameOrigin, (req, res) => {
    const s = sessionFrom(req);
    if (s) sessions.delete(s.token);
    clearSessionCookie(res);
    res.json({ ok: true });
  });
}
