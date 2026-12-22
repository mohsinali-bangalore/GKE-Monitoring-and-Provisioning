/**
 * Dashboard session helper.
 *  - shows who is signed in and a Log out button in the header
 *  - if the server says the session ended (401 from an /api call), go back to the login page
 */
const nativeFetch = window.fetch.bind(window);

function goToLogin() {
  if (location.pathname !== "/login.html") location.replace("/login.html");
}

// Any API call that comes back 401 means the session is gone (server restarted or expired).
window.fetch = async (...args) => {
  const res = await nativeFetch(...args);
  if (res.status === 401) {
    const url = String(args[0]?.url ?? args[0]);
    if (url.includes("/api/") && !url.includes("/api/auth/")) goToLogin();
  }
  return res;
};

const box = document.getElementById("session-box");
const userEl = document.getElementById("session-user");
const logoutBtn = document.getElementById("logout-btn");

async function showUser() {
  try {
    const r = await nativeFetch("/api/auth/me");
    if (r.status === 401) return goToLogin();
    const j = await r.json();
    if (box && userEl && j.username) {
      userEl.textContent = j.username;
      userEl.title = `Signed in as ${j.username}`;
      box.hidden = false;
    }
  } catch {
    /* offline: the dashboard shows its own errors */
  }
}

logoutBtn?.addEventListener("click", async () => {
  logoutBtn.disabled = true;
  try {
    await nativeFetch("/api/auth/logout", { method: "POST" });
  } finally {
    goToLogin();
  }
});

showUser();
