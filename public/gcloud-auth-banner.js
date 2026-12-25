/**
 * Banner shown while the server reports that the Google Cloud login (`gcloud auth login`) has expired, i.e. while
 * kubectl fails because gke-gcloud-auth-plugin cannot get a token. app.js passes it the `gcloudAuth` part of every
 * /api/health response; the banner hides itself again as soon as the server sees kubectl working.
 */

const banner = document.getElementById("gcloud-auth-banner");
const recheck = document.getElementById("gcloud-auth-recheck");
const note = document.getElementById("gcloud-auth-note");
const DEFAULT_NOTE = note?.textContent || "";

/** @param {{ expired?: boolean } | null | undefined} state */
export function showGcloudAuthBanner(state) {
  if (!banner) return;
  const expired = Boolean(state?.expired);
  if (banner.hidden === !expired) return;
  banner.hidden = !expired;
  if (!expired && note) note.textContent = DEFAULT_NOTE;
}

recheck?.addEventListener("click", async () => {
  recheck.disabled = true;
  const label = recheck.textContent;
  recheck.textContent = "Checking…";
  try {
    const r = await fetch("/api/gcloud-auth/recheck", { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    showGcloudAuthBanner(j);
    if (j.expired && note) note.textContent = `Still not signed in (checked ${new Date().toLocaleTimeString()}). Run gcloud auth login in your terminal, then check again.`;
  } catch (e) {
    if (note) note.textContent = `Could not check: ${e.message || e}`;
  } finally {
    recheck.disabled = false;
    recheck.textContent = label;
  }
});
