/**
 * Login page. "Log in" checks the local credential file on the server; "Sign in" creates an account.
 * A non-existing user gets the banner "User does not exists. Sign-In first...".
 */
const $ = (id) => document.getElementById(id);
const els = {
  sub: $("login-sub"),
  banner: $("login-banner"),
  form: $("login-form"),
  username: $("login-username"),
  password: $("login-password"),
  rules: $("login-rules"),
  confirmGroup: $("login-confirm-group"),
  confirm: $("login-confirm"),
  submit: $("login-submit"),
  switchText: $("login-switch-text"),
  switchBtn: $("login-switch-btn"),
};

/** Eye button on a password field: toggles between hidden dots and plain text. */
function wirePasswordToggle(input) {
  const btn = input.closest(".password-field")?.querySelector(".password-toggle");
  if (!btn) return () => {};
  const eye = btn.querySelector(".icon-eye");
  const eyeOff = btn.querySelector(".icon-eye-off");
  const show = (visible) => {
    input.type = visible ? "text" : "password";
    btn.setAttribute("aria-pressed", String(visible));
    const label = visible ? "Hide password" : "Show password";
    btn.setAttribute("aria-label", label);
    btn.title = label;
    eye.hidden = visible;
    eyeOff.hidden = !visible;
  };
  // Keep focus (and the caret) in the field when the eye is clicked.
  btn.addEventListener("mousedown", (e) => e.preventDefault());
  btn.addEventListener("click", () => show(input.type === "password"));
  return () => show(false);
}

const hidePassword = wirePasswordToggle(els.password);
const hideConfirm = wirePasswordToggle(els.confirm);

/** Same policy as auth.js (passwordProblems): >= 8 chars, an uppercase letter and a special character. */
const PASSWORD_RULES_TEXT = "Password must be at least 8 characters and include an uppercase letter and a special character (e.g. ! @ # $ %).";
function passwordProblems(pw) {
  const problems = [];
  if (pw.length < 8) problems.push("length");
  if (!/\p{Lu}/u.test(pw)) problems.push("uppercase");
  if (!/[^\p{L}\p{N}\s]/u.test(pw)) problems.push("special");
  return problems;
}

/** Live checklist under the password field (sign-in mode only): each rule turns into a tick once it is met. */
function renderRules() {
  const unmet = new Set(passwordProblems(els.password.value));
  for (const li of els.rules.querySelectorAll("li")) {
    li.classList.toggle("met", !unmet.has(li.dataset.rule));
  }
}
els.password.addEventListener("input", renderRules);

/** "login" | "signin" */
let mode = "login";
let busy = false;

function showBanner(text, kind = "err") {
  els.banner.textContent = text || "";
  els.banner.hidden = !text;
  els.banner.classList.toggle("err", kind === "err");
  els.banner.classList.toggle("ok", kind === "ok");
}

function setMode(next, { keepBanner = false } = {}) {
  mode = next;
  const signin = mode === "signin";
  els.sub.textContent = signin ? "Create an account to continue." : "Log in to continue.";
  els.confirmGroup.hidden = !signin;
  els.rules.hidden = !signin;
  renderRules();
  els.confirm.required = signin;
  els.confirm.value = "";
  hidePassword(); // never carry a revealed password over to the other mode
  hideConfirm();
  els.password.autocomplete = signin ? "new-password" : "current-password";
  els.submit.textContent = signin ? "Sign in" : "Log in";
  els.switchText.textContent = signin ? "Already have an account?" : "New here?";
  els.switchBtn.textContent = signin ? "Log in" : "Sign in to create an account";
  if (!keepBanner) showBanner("");
}

function setBusy(on) {
  busy = on;
  els.submit.disabled = on;
  for (const el of [els.username, els.password, els.confirm, els.switchBtn]) el.disabled = on;
}

async function post(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j };
}

async function submit(ev) {
  ev.preventDefault();
  if (busy) return;
  const username = els.username.value.trim();
  const password = els.password.value;

  if (!username || !password) {
    showBanner("Enter your username and password.");
    return;
  }

  if (mode === "signin") {
    if (passwordProblems(password).length) {
      showBanner(PASSWORD_RULES_TEXT);
      els.password.focus();
      return;
    }
    if (password !== els.confirm.value) {
      showBanner("The two passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const res = await post("/api/auth/signin", { username, password });
      if (!res.ok) {
        showBanner(res.body.error || `Sign in failed (${res.status}).`);
        return;
      }
      // Account created: send the user to the log-in step with the name filled in.
      setMode("login", { keepBanner: true });
      els.password.value = "";
      showBanner(`Account "${res.body.username}" created. Log in to continue.`, "ok");
      els.password.focus();
    } catch (e) {
      showBanner(`Cannot reach the server: ${e.message || e}`);
    } finally {
      setBusy(false);
    }
    return;
  }

  setBusy(true);
  try {
    const res = await post("/api/auth/login", { username, password });
    if (res.ok) {
      location.replace("/");
      return;
    }
    // Unknown user: the banner reads "User does not exists. Sign-In first..." (text comes from the server).
    showBanner(res.body.error || `Log in failed (${res.status}).`);
    if (res.body.code === "no-user") els.username.select();
    else els.password.select();
  } catch (e) {
    showBanner(`Cannot reach the server: ${e.message || e}`);
  } finally {
    setBusy(false);
  }
}

els.form.addEventListener("submit", submit);
els.switchBtn.addEventListener("click", () => setMode(mode === "login" ? "signin" : "login"));

setMode("login");
els.username.focus();
