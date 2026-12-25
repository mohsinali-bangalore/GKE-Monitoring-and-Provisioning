/**
 * Detects "your Google Cloud login has expired" failures.
 *
 * GKE kubeconfigs call `gke-gcloud-auth-plugin`, which asks `gcloud` for a token. When the gcloud login has lapsed
 * (for example an organisation that forces `gcloud auth login` every 12 hours) every kubectl / helm call fails with
 * text such as "Reauthentication failed. cannot prompt during non-interactive execution. Please run: $ gcloud auth
 * login". The server cannot fix that (it needs a browser on the user's terminal), so it only recognises it, remembers
 * it, and lets the UI tell the user. The state clears itself as soon as a kubectl call gets past authentication.
 *
 *   isGcloudAuthError(text)       true when that text is an expired-login failure
 *   noteGcloudAuthFailure(text)   record it when it is one (returns whether it was)
 *   clearGcloudAuth()             a call got past authentication: the login works again
 *   gcloudAuthState()             { expired, since, lastSeen, message }  (served by /api/health)
 */

export const GCLOUD_AUTH_MESSAGE =
  "Authentication to Google Cloud Services has expired. Please re-authenticate using the `gcloud auth login` command on your terminal!";

const PATTERNS = [
  /Reauthentication (failed|required)/i,
  /problem refreshing your current auth tokens/i,
  /failed to retrieve access token/i,
  /gcloud\.config\.config-helper/i,
  /gcloud auth (application-default )?login/i,
  // The exec plugin ran and failed (a missing plugin says "not found" instead, which is a different problem).
  /getting credentials: exec: executable \S+ failed with exit code/i,
];

export function isGcloudAuthError(text) {
  const s = String(text ?? "");
  return s !== "" && PATTERNS.some((re) => re.test(s));
}

let expired = false;
let since = null;
let lastSeen = null;

export function noteGcloudAuthFailure(text) {
  if (!isGcloudAuthError(text)) return false;
  const now = Date.now();
  if (!expired) since = now;
  expired = true;
  lastSeen = now;
  return true;
}

export function clearGcloudAuth() {
  expired = false;
  since = null;
}

export function gcloudAuthState() {
  return { expired, since, lastSeen, message: expired ? GCLOUD_AUTH_MESSAGE : null };
}

/** Error thrown by runKubectl for an expired login: short and readable instead of kubectl's wall of text. */
export class GcloudAuthError extends Error {
  constructor() {
    super(GCLOUD_AUTH_MESSAGE);
    this.name = "GcloudAuthError";
    this.code = "GCLOUD_AUTH_EXPIRED";
  }
}
