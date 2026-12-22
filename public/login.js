/**
 * Login page. "Log in" checks the local credential file on the server; "Sign in" creates an account.
 * A non-existing user gets the banner "User does not exists. Sign-In first...".
 */
const $ = (id) => document.getElementById(id);
const els = {
  tabLogin: $("tab-login"),
  tabSignin: $("tab-signin"),
  banner: $("login-banner"),
  form: $("login-form"),
  username: $("login-username"),
  password: $("login-password"),
  confirmGroup: $("login-confirm-group"),
  confirm: $("login-confirm"),
  submit: $("login-submit"),
  switchText: $("login-switch-text"),
  switchBtn: $("login-switch-btn"),
};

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
  els.tabLogin.classList.toggle("active", !signin);
  els.tabSignin.classList.toggle("active", signin);
  els.tabLogin.setAttribute("aria-selected", String(!signin));
  els.tabSignin.setAttribute("aria-selected", String(signin));
  els.confirmGroup.hidden = !signin;
  els.confirm.required = signin;
  els.confirm.value = "";
  els.password.autocomplete = signin ? "new-password" : "current-password";
  els.submit.textContent = signin ? "Sign in" : "Log in";
  els.switchText.textContent = signin ? "Already have an account?" : "New here?";
  els.switchBtn.textContent = signin ? "Log in" : "Sign in to create an account";
  if (!keepBanner) showBanner("");
}

function setBusy(on) {
  busy = on;
  els.submit.disabled = on;
  for (const el of [els.username, els.password, els.confirm, els.tabLogin, els.tabSignin, els.switchBtn]) el.disabled = on;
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
els.tabLogin.addEventListener("click", () => setMode("login"));
els.tabSignin.addEventListener("click", () => setMode("signin"));
els.switchBtn.addEventListener("click", () => setMode(mode === "login" ? "signin" : "login"));

setMode("login");
els.username.focus();
