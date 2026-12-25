/**
 * "Provision Artifactory" dialog: namespace + master/join key secrets + Helm install.
 * Talks to /api/provision/*; on success dispatches `provision:done` ({ detail: { namespace } }).
 * The job runs on the server, so the dialog can be minimised to the corner tray while it runs (and is picked up
 * again after a page reload).
 */
import { hideTrayItem, jobProgressText, showTrayItem } from "/job-tray.js";

const NS_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const SECRET_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const PG_VERSION_RE = /^(13|14|15|16|17)(\.\d{1,2})?$/;
const PG_STORAGE_RE = /^[1-9]\d{0,4}Gi$/;
const HEX_KEY_RE = /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{48}|[0-9a-fA-F]{64})$/;

const $ = (id) => document.getElementById(id);

const els = {
  openBtn: $("provision-open-btn"),
  backdrop: $("modal-provision-backdrop"),
  context: $("provision-context"),
  form: $("provision-form"),
  ns: $("provision-namespace"),
  nsList: $("provision-ns-list"),
  nsStatus: $("provision-ns-status"),
  version: $("provision-version"), // text fallback; the single source of truth for the chosen version
  versionSelect: $("provision-version-select"),
  versionPicker: document.querySelector("#provision-version-select")?.closest(".version-picker"),
  versionRefresh: $("provision-version-refresh"),
  versionStatus: $("provision-version-status"),
  masterKey: $("provision-master-key"),
  masterGen: $("provision-master-gen"),
  masterName: $("provision-master-name"),
  masterStatus: $("provision-master-status"),
  joinKey: $("provision-join-key"),
  joinGen: $("provision-join-gen"),
  joinName: $("provision-join-name"),
  joinStatus: $("provision-join-status"),
  showKeys: $("provision-show-keys"),
  dbMode: $("provision-db-mode"),
  dbHint: $("provision-db-hint"),
  dbGroup: $("provision-db-dedicated"),
  dbVersion: $("provision-db-version"),
  dbVersionList: $("provision-db-version-list"),
  dbImage: $("provision-db-image"),
  dbStorage: $("provision-db-storage"),
  dbPassword: $("provision-db-password"),
  dbGen: $("provision-db-gen"),
  dbStatus: $("provision-db-status"),
  dbSql: $("provision-db-sql"),
  internalLb: $("provision-internal-lb"),
  valuesDetails: $("provision-values-details"),
  valuesFile: $("provision-values-file"),
  valuesText: $("provision-values-text"),
  valuesClear: $("provision-values-clear"),
  valuesBadge: $("provision-values-badge"),
  valuesError: $("provision-values-error"),
  pullSecret: $("provision-pull-secret"),
  pullList: $("provision-pull-list"),
  pullStatus: $("provision-pull-status"),
  registry: $("provision-registry"),
  regCredGroup: $("provision-reg-cred-group"),
  regSameWrap: $("provision-reg-same-wrap"),
  regSame: $("provision-reg-same"),
  regUserGroup: $("provision-reg-user-group"),
  regPassGroup: $("provision-reg-pass-group"),
  regUser: $("provision-reg-user"),
  regPass: $("provision-reg-pass"),
  regTest: $("provision-reg-test"),
  regTestStatus: $("provision-reg-test-status"),
  chartSource: $("provision-chart-source"),
  chartHint: $("provision-chart-hint"),
  repoGroup: $("provision-repo-group"),
  helmRepo: $("provision-helm-repo"),
  credGroup: $("provision-cred-group"),
  chartUser: $("provision-chart-user"),
  chartPass: $("provision-chart-pass"),
  tlsMode: $("provision-tls-mode"),
  tlsSecretGroup: $("provision-tls-secret-group"),
  tlsSecret: $("provision-tls-secret"),
  releaseStatus: $("provision-release-status"),
  submit: $("provision-submit-btn"),
  steps: $("provision-steps"),
  log: $("provision-log"),
  error: $("provision-error"),
  closeBtn: $("provision-close-btn"),
  closeX: $("provision-close-x"),
  minimise: $("provision-minimise"),
};

/** Latest preflight result for the namespace currently typed (null = unknown / loading / invalid). */
let target = null;
let preflightTimer = null;
let preflightSeq = 0;
/** Aborts the in-flight preflight request when a newer one starts (or the form becomes invalid). */
let preflightAbort = null;
let pollTimer = null;
let running = false;
/** The job this dialog is following (kept while minimised, so reopening shows it instead of a fresh form). */
let jobId = null;
/** @type {any} Latest poll result for that job. */
let lastJob = null;
let minimised = false;
const TRAY_KEY = "artifactory";
const TRAY_TITLE = "Provisioning Artifactory";
const JOB_STORE_KEY = "gke.provisionJob.artifactory";

function setText(el, text, cls) {
  el.textContent = text;
  el.classList.remove("ok-text", "warn-text", "err-text");
  if (cls) el.classList.add(cls);
}

function randomHex(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function showError(text) {
  els.error.textContent = text || "";
  els.error.hidden = !text;
}

function keyNeeded(which) {
  return Boolean(target) && !(which === "master" ? target.masterKeySecretExists : target.joinKeySecretExists);
}

/** Enable/disable inputs and the Provision button based on form + preflight state. */
function syncForm() {
  const nsOk = NS_RE.test(els.ns.value) && els.ns.value.length <= 63 && !els.ns.value.startsWith("kube-");
  const typedVersion = els.version.value.trim();
  const versionOk = (typedVersion === "" || VERSION_RE.test(typedVersion)) && !isDowngrade();

  const needMaster = keyNeeded("master");
  const needJoin = keyNeeded("join");
  els.masterKey.disabled = running || !target || !needMaster;
  els.masterGen.disabled = els.masterKey.disabled;
  els.joinKey.disabled = running || !target || !needJoin;
  els.joinGen.disabled = els.joinKey.disabled;

  const masterOk = !needMaster || HEX_KEY_RE.test(els.masterKey.value.trim());
  const joinOk = !needJoin || HEX_KEY_RE.test(els.joinKey.value.trim());
  const toolsOk = Boolean(target && target.context && target.helmVersion && !target.errors?.length);

  const useRepo = els.chartSource.value === "repo";
  els.repoGroup.hidden = !useRepo;
  els.credGroup.hidden = useRepo;
  const chartOk = useRepo ? Boolean(els.helmRepo.value) : Boolean(els.chartUser.value.trim() && els.chartPass.value);
  for (const el of [els.chartSource, els.helmRepo, els.chartUser, els.chartPass]) el.disabled = running;

  // Image pull secret: reuse if it exists in the namespace, otherwise collect registry credentials to create it.
  const pullName = els.pullSecret.value.trim();
  const pullNameOk = pullName.length > 0 && pullName.length <= 253 && SECRET_NAME_RE.test(pullName);
  const needPull = Boolean(target) && !target.pullSecretExists;
  els.regCredGroup.hidden = !needPull;
  const canReuseChartCreds = !useRepo; // chart repo username/password were typed in this dialog
  els.regSameWrap.hidden = !(needPull && canReuseChartCreds);
  const sameCreds = needPull && canReuseChartCreds && els.regSame.checked;
  els.regUserGroup.hidden = sameCreds;
  els.regPassGroup.hidden = sameCreds;
  const pullOk =
    pullNameOk && (!needPull || sameCreds || Boolean(els.regUser.value.trim() && els.regPass.value));
  els.internalLb.disabled = running;

  // Database: built-in (chart default) or dedicated PostgreSQL deployed first.
  const dedicated = els.dbMode.value === "dedicated";
  els.dbGroup.hidden = !dedicated;
  for (const el of [els.dbMode, els.dbVersion, els.dbStorage, els.dbPassword, els.dbGen]) el.disabled = running;
  const dbConflict = Boolean(
    target && dedicated && !target.postgresStatefulSetExists && (target.postgresServiceExists || target.postgresSecretExists)
  );
  // An existing dedicated PostgreSQL keeps its password in Secret postgresql-credentials: the server can reuse it.
  const canReuseDbPassword = Boolean(target && target.postgresStatefulSetExists && target.postgresSecretExists);
  // The existing release runs on a dedicated PostgreSQL; "built-in" would make Helm fail on upgrade.
  // An existing release keeps the database type it runs on: the dropdown is locked to it.
  const lockedDb = target && target.release && target.releaseDatabase ? target.releaseDatabase : null;
  const dbSwitchBlocked = Boolean(lockedDb && els.dbMode.value !== lockedDb);
  const pwLen = els.dbPassword.value.length;
  const dbOk =
    !dbSwitchBlocked &&
    (!dedicated ||
      (PG_VERSION_RE.test(els.dbVersion.value.trim()) &&
        PG_STORAGE_RE.test(els.dbStorage.value.trim()) &&
        (pwLen >= 8 || (pwLen === 0 && canReuseDbPassword)) &&
        !dbConflict));
  if (dedicated && target) {
    if (dbConflict) {
      setText(
        els.dbStatus,
        `This namespace already has a Service "${target.postgresName}" or Secret "postgresql-credentials" but no StatefulSet. Remove them or use the built-in database.`,
        "err-text"
      );
    } else if (target.postgresStatefulSetExists) {
      setText(
        els.dbStatus,
        canReuseDbPassword
          ? `StatefulSet "${target.postgresName}" already exists — it will be reused unchanged. Leave the password blank to reuse the one stored in Secret postgresql-credentials (or type it; it is verified before Artifactory is installed).`
          : `StatefulSet "${target.postgresName}" already exists — it will be reused unchanged. The password must match the existing artifactory user's password (it is verified before Artifactory is installed).`,
        "warn-text"
      );
    } else if (pwLen > 0 && pwLen < 8) {
      setText(els.dbStatus, "Password must be at least 8 characters.", "err-text");
    } else {
      setText(els.dbStatus, "A new PostgreSQL will be created with this password.", "ok-text");
    }
  } else if (!dedicated) {
    setText(els.dbStatus, "");
  }
  const lockedName = lockedDb === "dedicated" ? "a dedicated PostgreSQL" : "the chart's built-in PostgreSQL";
  els.dbHint.textContent = dbSwitchBlocked
    ? `The existing Artifactory release uses ${lockedName}; its database type cannot be changed.`
    : lockedDb
      ? `This namespace already runs Artifactory with ${lockedName}, so the database type is locked. Provision into another namespace to use a different one.`
      : dedicated
      ? "A separate PostgreSQL StatefulSet is created and verified first; Artifactory's built-in database is disabled."
      : "The chart's own PostgreSQL subchart is used; its version is pinned by the chart.";
  els.dbHint.classList.toggle("err-text", dbSwitchBlocked);
  els.dbHint.classList.toggle("muted", !dbSwitchBlocked);
  els.dbMode.disabled = running || Boolean(lockedDb);
  els.dbPassword.placeholder = canReuseDbPassword ? "blank = reuse stored password" : "8+ characters";
  for (const el of [els.pullSecret, els.regSame, els.regUser, els.regPass]) el.disabled = running;
  els.regTest.disabled = running || !(registryCreds().username && registryCreds().password);

  syncValuesUi();
  updateReleaseStatus();
  els.tlsSecretGroup.hidden = els.tlsMode.value !== "secret";
  const tlsOk = els.tlsMode.value !== "secret" || /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(els.tlsSecret.value.trim());

  els.ns.disabled = running;
  els.version.disabled = running;
  els.versionSelect.disabled = running;
  els.versionRefresh.disabled = running || els.versionRefresh.classList.contains("is-loading");
  els.tlsMode.disabled = running;
  els.tlsSecret.disabled = running;
  els.submit.disabled = running || !(nsOk && versionOk && target && toolsOk && masterOk && joinOk && tlsOk && chartOk && pullOk && dbOk && !valuesTooBig());

  if (target && needMaster && els.masterKey.value && !masterOk) {
    setText(els.masterStatus, "Must be a hex string of 32, 48 or 64 characters.", "err-text");
  }
  if (target && needJoin && els.joinKey.value && !joinOk) {
    setText(els.joinStatus, "Must be a hex string of 32, 48 or 64 characters.", "err-text");
  }
}

/** Status line about the Helm release (and a data-migration warning when switching to a dedicated DB). */
function updateReleaseStatus() {
  if (!target) return;
  if (target.release) {
    setText(
      els.releaseStatus,
      `Helm release "${target.releaseName}" already exists in this namespace (status: ${target.release.status}) — it will be upgraded.` +
        (els.dbMode.value === "dedicated" && target.releaseDatabase !== "dedicated"
          ? " Warning: switching an existing release to a dedicated database does not migrate its data."
          : "") +
        (els.dbMode.value === "builtin" && target.builtinPostgresImageTag
          ? ` The built-in PostgreSQL keeps its current image tag (${target.builtinPostgresImageTag}); databaseUpgradeReady: true is set as the chart requires for upgrades.`
          : ""),
      "warn-text"
    );
  } else {
    setText(els.releaseStatus, `Helm release "${target.releaseName}" will be installed.`, "ok-text");
  }
}

/** True once the user chose / typed a version themselves (never overwrite their choice). */
let versionTouched = false;
/** True while the field holds a value we filled in from the cluster. */
let versionAutoFilled = false;

/** Numeric dotted-version comparison (7.98.9 < 7.111.4); NaN when either side is not a version. */
function compareVersions(a, b) {
  const parts = (v) => {
    const m = /^(\d+(?:\.\d+)*)/.exec(String(v ?? "").trim());
    return m ? m[1].split(".").map(Number) : null;
  };
  const x = parts(a);
  const y = parts(b);
  if (!x || !y) return NaN;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Version of the Artifactory that already runs in the typed namespace, or null. */
function runningVersion() {
  return target?.release && VERSION_RE.test(target.artifactoryVersion || "") ? target.artifactoryVersion : null;
}

/** True when the chosen / typed version is older than the running one (upgrades only). */
function isDowngrade() {
  const running = runningVersion();
  const typed = els.version.value.trim();
  return Boolean(running && typed && compareVersions(typed, running) < 0);
}

// ---- version dropdown (from `helm search repo <repo>/artifactory -l`) ----
/** repo name -> versions, newest first (one fetch per repo while the page is open; the refresh button refetches). */
const versionCache = new Map();
/** Versions for the selected Helm repo; null = none (credentials mode, nothing loaded yet, or the lookup failed). */
let repoVersions = null;
let versionsError = "";
let versionsSeq = 0;

function usingVersionList() {
  return els.chartSource.value === "repo" && Array.isArray(repoVersions) && repoVersions.length > 0;
}

/** Keep the dropdown and the text field in step (the text field is what the rest of the form reads). */
function setVersionValue(v) {
  els.version.value = v;
  if ([...els.versionSelect.options].some((o) => o.value === v)) els.versionSelect.value = v;
}

/**
 * Rebuild the dropdown. Nothing running: "Latest" plus every version. Something running: only that version
 * and newer ones, so the namespace can be upgraded but never downgraded.
 */
function renderVersionOptions() {
  const useList = usingVersionList();
  els.versionPicker.hidden = !useList;
  els.version.hidden = useList;
  if (!useList) return;

  const running = runningVersion();
  let list = [...repoVersions];
  if (running) {
    list = list.filter((v) => compareVersions(v, running) >= 0);
    if (!list.includes(running)) list.push(running); // a running tag the repo no longer lists is still selectable
    list.sort((a, b) => compareVersions(b, a));
  }

  const current = els.version.value.trim();
  els.versionSelect.replaceChildren();
  if (!running) {
    const latest = document.createElement("option");
    latest.value = "";
    latest.textContent = `Latest (${repoVersions[0]})`;
    els.versionSelect.appendChild(latest);
  }
  for (const v of list) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = v === running ? `${v} (running)` : v;
    els.versionSelect.appendChild(o);
  }

  // Keep a still-valid choice; otherwise fall back to the running version, or to latest.
  const valid = current === "" ? !running : list.includes(current);
  const next = valid && (versionTouched || current === "") ? current : running || "";
  els.version.value = next;
  els.versionSelect.value = next;
}

async function loadVersions({ refresh = false } = {}) {
  const useRepo = els.chartSource.value === "repo";
  const repo = els.helmRepo.value;
  const seq = ++versionsSeq;
  versionsError = "";
  if (!useRepo || !repo) {
    repoVersions = null;
    renderVersionOptions();
    applyDetectedVersion();
    return;
  }
  if (!refresh && versionCache.has(repo)) {
    repoVersions = versionCache.get(repo);
    renderVersionOptions();
    applyDetectedVersion();
    return;
  }
  els.versionRefresh.disabled = true;
  els.versionRefresh.classList.add("is-loading");
  setText(els.versionStatus, refresh ? "Refreshing from the Helm repo…" : "Loading versions from the Helm repo…");
  try {
    const r = await fetch(`/api/provision/artifactory/versions?${new URLSearchParams({ helmRepo: repo, ...(refresh ? { refresh: "1" } : {}) })}`);
    const j = await r.json().catch(() => ({}));
    if (seq !== versionsSeq) return; // a newer request (repo changed) superseded this one
    if (!r.ok) throw new Error(j.error || r.statusText);
    versionCache.set(repo, j.versions || []);
    repoVersions = j.versions || [];
    if (!repoVersions.length) versionsError = `No Artifactory versions found in ${j.chart || repo}. Type a version instead.`;
  } catch (e) {
    if (seq !== versionsSeq) return;
    repoVersions = null;
    versionsError = `Could not list versions (${String(e.message || e)}). Type a version instead.`;
  } finally {
    if (seq === versionsSeq) {
      els.versionRefresh.disabled = running;
      els.versionRefresh.classList.remove("is-loading");
    }
  }
  renderVersionOptions();
  applyDetectedVersion();
  syncForm();
}

/** Pre-fill the version from the running Artifactory (when re-provisioning) and explain what is running. */
function applyDetectedVersion() {
  const detected = runningVersion();
  if (detected && !versionTouched) {
    setVersionValue(detected);
    versionAutoFilled = true;
  } else if (!detected && versionAutoFilled && !versionTouched) {
    setVersionValue(""); // moved to a namespace with nothing running: drop the stale auto-filled value
    versionAutoFilled = false;
  }
  renderVersionOptions(); // the allowed range depends on what is running
  const typed = els.version.value.trim();
  if (!detected) {
    setText(els.versionStatus, versionsError, versionsError ? "warn-text" : "");
    if (target?.release && !target.artifactoryVersion) {
      setText(els.versionStatus, "The running Artifactory version could not be detected, so older versions are not filtered out.", "warn-text");
    }
    return;
  }
  const rule = usingVersionList() ? " Only this version and newer are listed (no downgrades)." : "";
  if (isDowngrade()) {
    setText(els.versionStatus, `Running version is ${detected}. Downgrading to ${typed} is not allowed — use ${detected} or newer.`, "err-text");
  } else if (typed === detected) {
    setText(els.versionStatus, `Running version ${detected}, detected from the cluster.${rule}`, "ok-text");
  } else {
    setText(els.versionStatus, `Running version is ${detected} — provisioning will upgrade it${typed ? ` to ${typed}` : " to latest"}.${rule}`, "warn-text");
  }
}

function renderTarget() {
  if (!target) {
    setText(els.masterStatus, "");
    setText(els.joinStatus, "");
    setText(els.releaseStatus, "");
    els.masterKey.placeholder = "hex string, 32 / 48 / 64 chars";
    els.joinKey.placeholder = "hex string, 32 / 48 / 64 chars";
    applyDetectedVersion(); // nothing is running as far as we know: back to the full version list
    syncForm();
    return;
  }

  // Re-provisioning an existing release: the database type is fixed to the one it already runs on.
  if (target.release && target.releaseDatabase && els.dbMode.value !== target.releaseDatabase) {
    els.dbMode.value = target.releaseDatabase;
  }

  applyDetectedVersion();

  els.masterName.textContent = `(${target.masterKeySecretName})`;
  els.joinName.textContent = `(${target.joinKeySecretName})`;

  if (target.context) {
    setText(els.context, `Cluster context: ${target.context}${target.helmVersion ? ` · helm ${target.helmVersion}` : ""}`);
  }
  if (target.errors?.length) setText(els.context, target.errors.join(" · "), "err-text");

  setText(
    els.nsStatus,
    target.namespaceExists ? "Namespace already exists — it will be reused." : "Namespace does not exist — it will be created.",
    target.namespaceExists ? "warn-text" : "ok-text"
  );

  const secretMsg = (exists, name) =>
    exists
      ? [`${name} already exists in this namespace — it will be left unchanged.`, "warn-text"]
      : [`${name} will be created with the key above.`, "ok-text"];

  const [mMsg, mCls] = secretMsg(target.masterKeySecretExists, target.masterKeySecretName);
  const [jMsg, jCls] = secretMsg(target.joinKeySecretExists, target.joinKeySecretName);
  setText(els.masterStatus, mMsg, mCls);
  setText(els.joinStatus, jMsg, jCls);
  els.masterKey.placeholder = target.masterKeySecretExists ? "not needed — secret exists" : "hex string, 32 / 48 / 64 chars";
  els.joinKey.placeholder = target.joinKeySecretExists ? "not needed — secret exists" : "hex string, 32 / 48 / 64 chars";
  if (target.masterKeySecretExists) els.masterKey.value = "";
  if (target.joinKeySecretExists) els.joinKey.value = "";

  els.pullList.replaceChildren();
  for (const n of target.dockerSecrets || []) {
    const o = document.createElement("option");
    o.value = n;
    els.pullList.appendChild(o);
  }
  if (target.pullSecretExists) {
    if (target.pullSecretType && target.pullSecretType !== "kubernetes.io/dockerconfigjson") {
      setText(els.pullStatus, `${target.pullSecretName} exists but has type ${target.pullSecretType} (expected kubernetes.io/dockerconfigjson).`, "warn-text");
    } else if (target.pullSecretHasRegistry === false) {
      setText(els.pullStatus, `${target.pullSecretName} exists but has no credentials for ${target.registry} — it will still be used unchanged.`, "warn-text");
    } else {
      setText(els.pullStatus, `${target.pullSecretName} already exists in this namespace — it will be used unchanged.`, "warn-text");
    }
  } else {
    setText(els.pullStatus, `${target.pullSecretName} does not exist — it will be created (enter registry credentials below).`, "ok-text");
  }

  updateReleaseStatus();
  syncForm();
}

async function runPreflight() {
  const ns = els.ns.value.trim();
  const seq = ++preflightSeq;
  preflightAbort?.abort();
  preflightAbort = null;
  target = null;
  if (!ns || !NS_RE.test(ns) || ns.startsWith("kube-")) {
    setText(els.nsStatus, ns ? "Invalid namespace (lowercase letters, digits, '-'; not kube-*)." : "", ns ? "err-text" : "");
    renderTarget();
    return;
  }
  setText(els.nsStatus, "Checking cluster…");
  try {
    const pullSecret = els.pullSecret.value.trim() || "auth-releases";
    preflightAbort = new AbortController();
    const r = await fetch(`/api/provision/artifactory/preflight?${new URLSearchParams({ namespace: ns, pullSecret })}`, {
      signal: preflightAbort.signal,
    });
    const j = await r.json();
    if (seq !== preflightSeq) return;
    if (!r.ok) throw new Error(j.error || r.statusText);
    target = j;
    renderTarget();
  } catch (e) {
    if (seq !== preflightSeq) return;
    target = null;
    setText(els.nsStatus, String(e.message || e), "err-text");
    renderTarget();
  }
}

function schedulePreflight() {
  clearTimeout(preflightTimer);
  target = null;
  syncForm();
  preflightTimer = setTimeout(runPreflight, 400);
}

const ICONS = { pending: "○", running: "◔", done: "✓", exists: "✓", failed: "✗" };

function renderJob(job) {
  els.steps.hidden = false;
  els.log.hidden = false;
  els.steps.replaceChildren();
  for (const s of job.steps) {
    const li = document.createElement("li");
    li.className = `provision-step provision-step-${s.status}`;
    const icon = document.createElement("span");
    icon.className = "provision-step-icon";
    icon.textContent = ICONS[s.status] || "○";
    const label = document.createElement("span");
    label.className = "provision-step-label";
    label.textContent = s.label;
    li.append(icon, label);
    if (s.detail) {
      const d = document.createElement("span");
      d.className = "provision-step-detail muted";
      d.textContent = s.detail;
      li.append(d);
    }
    els.steps.appendChild(li);
  }
  els.log.textContent = job.log.join("\n");
  els.log.scrollTop = els.log.scrollHeight;
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

function syncMinimise(job) {
  els.minimise.hidden = !running;
  els.closeBtn.textContent = running ? "Minimise" : "Close";
  els.closeX.title = running ? "Minimise — provisioning keeps running" : "";
  if (!minimised || !job) return;
  showTrayItem(TRAY_KEY, {
    title: job.status === "running" ? TRAY_TITLE : job.status === "succeeded" ? "Artifactory provisioned" : "Artifactory provisioning failed",
    text: jobProgressText(job),
    status: job.status,
    onRestore: restoreDialog,
    onDismiss: forgetJob,
  });
}

function minimiseDialog() {
  minimised = true;
  els.backdrop.hidden = true;
  syncMinimise(lastJob || { status: "running", namespace: els.ns.value.trim(), steps: [] });
}

function restoreDialog() {
  minimised = false;
  hideTrayItem(TRAY_KEY);
  els.backdrop.hidden = false;
  els.log.scrollTop = els.log.scrollHeight;
}

/** Stop following the job (dialog closed or tray item dismissed after it finished). */
function forgetJob() {
  stopPolling();
  jobId = null;
  lastJob = null;
  minimised = false;
  hideTrayItem(TRAY_KEY);
  try {
    localStorage.removeItem(JOB_STORE_KEY);
  } catch {
    /* storage is optional */
  }
}

async function pollJob(id, namespace) {
  try {
    const r = await fetch(`/api/provision/jobs/${encodeURIComponent(id)}`);
    const job = await r.json();
    if (r.status === 404) {
      // The server was restarted (jobs are kept in memory): nothing left to follow.
      running = false;
      forgetJob();
      showError("The provisioning job is no longer known to the server (it was restarted). Check the namespace for its state.");
      syncForm();
      syncMinimise(null);
      return;
    }
    if (!r.ok) throw new Error(job.error || r.statusText);
    if (id !== jobId) return;
    lastJob = job;
    renderJob(job);
    if (job.status === "running") {
      syncMinimise(job);
      pollTimer = setTimeout(() => pollJob(id, namespace), 1500);
      return;
    }
    running = false;
    try {
      localStorage.removeItem(JOB_STORE_KEY);
    } catch {
      /* storage is optional */
    }
    syncMinimise(job);
    if (job.status === "succeeded") {
      els.masterKey.value = "";
      els.joinKey.value = "";
      showError("");
      document.dispatchEvent(new CustomEvent("provision:done", { detail: { namespace } }));
      els.submit.textContent = "Provision";
      runPreflight();
    } else {
      showError(job.error || "Provisioning failed");
      els.submit.textContent = "Retry";
      runPreflight();
    }
  } catch (e) {
    // Transient network error: keep polling (also while minimised) unless the dialog was closed.
    if (running && id === jobId) {
      pollTimer = setTimeout(() => pollJob(id, namespace), 3000);
    }
    showError(String(e.message || e));
  }
  syncForm();
}

const MAX_VALUES_BYTES = 256 * 1024;
/** File name shown in the job (set when a file is loaded; "values.yaml" for pasted text). */
let valuesName = "values.yaml";

function valuesTooBig() {
  return new Blob([els.valuesText.value]).size > MAX_VALUES_BYTES;
}

function syncValuesUi() {
  const has = els.valuesText.value.trim() !== "";
  els.valuesBadge.hidden = !has;
  els.valuesBadge.textContent = has ? `${valuesName} · ${els.valuesText.value.split("\n").length} lines` : "";
  els.valuesClear.disabled = running || !has;
  els.valuesText.disabled = running;
  els.valuesFile.disabled = running;
  const big = valuesTooBig();
  els.valuesError.hidden = !big;
  els.valuesError.textContent = big ? "Custom values file is larger than 256 KB." : "";
}

/** Registry credentials to send (empty when the pull secret already exists). */
function registryCreds() {
  if (!target || target.pullSecretExists) return { username: "", password: "" };
  const same = els.chartSource.value === "credentials" && els.regSame.checked;
  return same
    ? { username: els.chartUser.value.trim(), password: els.chartPass.value }
    : { username: els.regUser.value.trim(), password: els.regPass.value };
}

let regTestSeq = 0;
/** Ask the server to try the entered registry credentials against the registry (the same login the kubelet does). */
async function testRegistryLogin() {
  const { username, password } = registryCreds();
  if (!username || !password) return;
  const seq = ++regTestSeq;
  els.regTest.disabled = true;
  setText(els.regTestStatus, "Testing login…");
  try {
    const r = await fetch("/api/provision/registry-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const j = await r.json().catch(() => ({}));
    if (seq !== regTestSeq) return;
    if (!r.ok) throw new Error(j.error || r.statusText);
    const cls = j.result === "ok" ? "ok-text" : j.result === "invalid" || j.result === "forbidden" ? "err-text" : "warn-text";
    setText(els.regTestStatus, (j.result === "ok" ? "✓ " : j.result === "unreachable" || j.result === "unknown" ? "⚠ " : "✗ ") + j.message, cls);
  } catch (e) {
    if (seq === regTestSeq) setText(els.regTestStatus, String(e.message || e), "err-text");
  } finally {
    if (seq === regTestSeq) syncForm();
  }
}

async function submit(ev) {
  ev.preventDefault();
  if (els.submit.disabled) return;
  showError("");
  const namespace = els.ns.value.trim();
  const version = els.version.value.trim();
  forgetJob();
  running = true;
  syncForm();
  syncMinimise(null);
  els.submit.disabled = true;

  try {
    const r = await fetch("/api/provision/artifactory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace,
        version,
        masterKey: keyNeeded("master") ? els.masterKey.value.trim() : "",
        joinKey: keyNeeded("join") ? els.joinKey.value.trim() : "",
        pullSecretName: els.pullSecret.value.trim(),
        registryUsername: registryCreds().username,
        registryPassword: registryCreds().password,
        internalLb: els.internalLb.checked,
        dbMode: els.dbMode.value,
        dbVersion: els.dbMode.value === "dedicated" ? els.dbVersion.value.trim() : "",
        dbStorage: els.dbMode.value === "dedicated" ? els.dbStorage.value.trim() : "",
        dbPassword: els.dbMode.value === "dedicated" ? els.dbPassword.value : "",
        customValues: els.valuesText.value.trim() ? els.valuesText.value : "",
        customValuesName: valuesName,
        chartSource: els.chartSource.value,
        helmRepo: els.chartSource.value === "repo" ? els.helmRepo.value : "",
        chartUsername: els.chartSource.value === "credentials" ? els.chartUser.value.trim() : "",
        chartPassword: els.chartSource.value === "credentials" ? els.chartPass.value : "",
        tlsMode: els.tlsMode.value,
        tlsSecretName: els.tlsMode.value === "secret" ? els.tlsSecret.value.trim() : "",
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    els.chartPass.value = "";
    els.regPass.value = "";
    els.dbPassword.value = "";
    els.steps.hidden = false;
    els.log.hidden = false;
    els.log.textContent = "Started…";
    jobId = j.id;
    try {
      localStorage.setItem(JOB_STORE_KEY, JSON.stringify({ id: j.id, namespace }));
    } catch {
      /* storage is optional */
    }
    pollJob(j.id, namespace);
  } catch (e) {
    running = false;
    showError(String(e.message || e));
    syncForm();
    syncMinimise(null);
    if (minimised) restoreDialog(); // minimised before the server answered: show why it did not start
  }
}

async function loadNamespaceSuggestions() {
  try {
    const r = await fetch("/api/namespaces");
    const j = await r.json();
    els.nsList.replaceChildren();
    for (const n of j.namespaces || []) {
      const o = document.createElement("option");
      o.value = n;
      els.nsList.appendChild(o);
    }
  } catch {
    /* suggestions are optional */
  }
}

function populateHelmRepos(cfg) {
  const repos = cfg.helmRepos || [];
  const prev = els.helmRepo.value;
  els.helmRepo.replaceChildren();
  for (const r of repos) {
    const o = document.createElement("option");
    o.value = r.name;
    o.textContent = `${r.name} — ${r.url}`;
    els.helmRepo.appendChild(o);
  }
  const repoOpt = [...els.chartSource.options].find((o) => o.value === "repo");
  if (repos.length) {
    repoOpt.disabled = false;
    els.helmRepo.value = repos.some((r) => r.name === prev) ? prev : cfg.defaultHelmRepo || repos[0].name;
    setText(els.chartHint, cfg.defaultHelmRepo ? `Default: ${cfg.defaultHelmRepo}` : "");
  } else {
    repoOpt.disabled = true;
    els.chartSource.value = "credentials";
    setText(els.chartHint, "No Helm repos are configured on the server — enter credentials.", "warn-text");
  }
  syncForm();
  loadVersions();
}

/** Fills the "Cluster context" line (and secret names); returns the config. */
async function loadConfig() {
  try {
    const r = await fetch("/api/provision/config");
    const j = await r.json();
    if (!j.enabled) {
      els.openBtn.disabled = true;
      els.openBtn.title = "Provisioning is disabled on the server (PROVISION_ENABLED=false)";
    }
    els.masterName.textContent = `(${j.masterKeySecretName})`;
    els.joinName.textContent = `(${j.joinKeySecretName})`;
    if (j.postgres) {
      els.dbVersionList.replaceChildren();
      for (const v of j.postgres.majors || []) {
        const o = document.createElement("option");
        o.value = v;
        els.dbVersionList.appendChild(o);
      }
      els.dbImage.textContent = j.postgres.image || "postgres";
      els.dbSql.textContent = j.postgres.initSqlPreview || "";
    }
    if (j.imageRegistry) els.registry.textContent = j.imageRegistry;
    if (j.defaultPullSecretName && !els.pullSecret.value) els.pullSecret.value = j.defaultPullSecretName;
    populateHelmRepos(j);
    if (!target) {
      if (j.errors?.length) setText(els.context, j.errors.join(" · "), "err-text");
      else setText(els.context, `Cluster context: ${j.context || "unknown"}${j.helmVersion ? ` · helm ${j.helmVersion}` : ""}`);
    }
    return j;
  } catch {
    return null;
  }
}

/**
 * Clicking the dimmed area outside the dialog only closes it while the form is untouched. Once the user has
 * typed, picked or pasted something it needs the x button, Cancel or Esc, so a stray click can't lose input.
 * Only real user events count (isTrusted); values the dialog fills in itself don't make the form "dirty".
 */
let formDirty = false;
const markDirty = (e) => {
  if (e.isTrusted) formDirty = true;
};
els.form?.addEventListener("input", markDirty);
els.form?.addEventListener("change", markDirty);

function openDialog() {
  // A job that is running (or finished while minimised) is shown again rather than replaced by a fresh form.
  if (running || jobId) {
    restoreDialog();
    return;
  }
  running = false;
  formDirty = false;
  forgetJob();
  target = null;
  els.form.reset();
  versionTouched = false; // a fresh dialog starts from the running version / latest again
  versionAutoFilled = false;
  valuesName = "values.yaml";
  els.valuesDetails.open = false;
  showError("");
  els.steps.hidden = true;
  els.log.hidden = true;
  els.steps.replaceChildren();
  els.log.textContent = "";
  els.submit.textContent = "Provision";
  syncMinimise(null);
  els.masterKey.type = "password";
  els.joinKey.type = "password";
  els.dbPassword.type = "password";
  setText(els.nsStatus, "");
  setText(els.context, "Cluster context: …");
  renderTarget();
  els.backdrop.hidden = false;
  loadNamespaceSuggestions();
  loadConfig();
  els.ns.focus();
}

/** While a job runs, closing only minimises: the job keeps running on the server and stays in the tray. */
function closeDialog() {
  if (running) {
    minimiseDialog();
    return;
  }
  forgetJob();
  els.backdrop.hidden = true;
}

/** After a page reload, pick up a job this browser started that is still running (or finished meanwhile). */
async function resumeStoredJob() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(JOB_STORE_KEY) || "null");
  } catch {
    /* storage is optional */
  }
  if (!saved?.id) return;
  try {
    const r = await fetch(`/api/provision/jobs/${encodeURIComponent(saved.id)}`);
    if (!r.ok) throw new Error("gone");
    const job = await r.json();
    if (jobId || running) return; // the user started something in the meantime
    els.ns.value = job.namespace || saved.namespace || "";
    if (job.version) els.version.value = job.version;
    jobId = saved.id;
    lastJob = job;
    running = job.status === "running";
    minimised = true;
    renderJob(job);
    syncForm();
    syncMinimise(job);
    if (running) pollJob(saved.id, job.namespace);
    else {
      try {
        localStorage.removeItem(JOB_STORE_KEY);
      } catch {
        /* storage is optional */
      }
      if (job.status === "failed") showError(job.error || "Provisioning failed");
      els.submit.textContent = job.status === "failed" ? "Retry" : "Provision";
      runPreflight();
    }
  } catch {
    try {
      localStorage.removeItem(JOB_STORE_KEY);
    } catch {
      /* storage is optional */
    }
  }
}

els.openBtn?.addEventListener("click", openDialog);
els.closeBtn?.addEventListener("click", closeDialog);
els.closeX?.addEventListener("click", closeDialog);
els.minimise?.addEventListener("click", minimiseDialog);
els.backdrop?.addEventListener("click", (e) => {
  if (e.target === els.backdrop && !running && !formDirty) closeDialog();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.backdrop.hidden) {
    if (running) minimiseDialog();
    else closeDialog();
  }
});

els.ns?.addEventListener("input", () => {
  // An emptied version field means "no opinion": let the next namespace fill it in again.
  if (!els.version.value.trim()) versionTouched = false;
  schedulePreflight();
});
els.version?.addEventListener("input", () => {
  versionTouched = true;
  versionAutoFilled = false;
  applyDetectedVersion(); // refresh the hint only; typed input is never overwritten
  syncForm();
});
els.tlsMode?.addEventListener("change", syncForm);
els.dbMode?.addEventListener("change", syncForm);
els.dbVersion?.addEventListener("input", syncForm);
els.dbStorage?.addEventListener("input", syncForm);
els.dbPassword?.addEventListener("input", syncForm);
els.dbGen?.addEventListener("click", () => {
  els.dbPassword.value = randomHex(24);
  syncForm();
});
els.valuesText?.addEventListener("input", () => {
  if (!els.valuesText.value.trim()) valuesName = "values.yaml";
  syncForm();
});
els.valuesClear?.addEventListener("click", () => {
  els.valuesText.value = "";
  els.valuesFile.value = "";
  valuesName = "values.yaml";
  syncForm();
});
els.valuesFile?.addEventListener("change", async () => {
  const f = els.valuesFile.files?.[0];
  if (!f) return;
  if (f.size > MAX_VALUES_BYTES) {
    els.valuesText.value = "";
    els.valuesError.hidden = false;
    els.valuesError.textContent = `${f.name} is larger than 256 KB.`;
    els.valuesFile.value = "";
    return;
  }
  valuesName = f.name;
  els.valuesText.value = await f.text();
  els.valuesDetails.open = true;
  syncForm();
});
els.pullSecret?.addEventListener("input", () => {
  if (els.ns.value.trim()) schedulePreflight();
  else syncForm();
});
els.regTest?.addEventListener("click", testRegistryLogin);
for (const el of [els.regUser, els.regPass, els.regSame, els.chartUser, els.chartPass]) {
  el?.addEventListener("input", () => setText(els.regTestStatus, ""));
}
els.regSame?.addEventListener("change", syncForm);
els.regUser?.addEventListener("input", syncForm);
els.regPass?.addEventListener("input", syncForm);
els.chartSource?.addEventListener("change", () => {
  syncForm();
  loadVersions();
});
els.helmRepo?.addEventListener("change", () => {
  syncForm();
  loadVersions();
});
els.versionSelect?.addEventListener("change", () => {
  versionTouched = true;
  versionAutoFilled = false;
  els.version.value = els.versionSelect.value;
  applyDetectedVersion();
  syncForm();
});
els.versionRefresh?.addEventListener("click", () => loadVersions({ refresh: true }));
els.chartUser?.addEventListener("input", syncForm);
els.chartPass?.addEventListener("input", syncForm);
els.tlsSecret?.addEventListener("input", syncForm);
els.masterKey?.addEventListener("input", syncForm);
els.joinKey?.addEventListener("input", syncForm);
els.masterGen?.addEventListener("click", () => {
  els.masterKey.value = randomHex(32);
  syncForm();
});
els.joinGen?.addEventListener("click", () => {
  els.joinKey.value = randomHex(32);
  syncForm();
});
els.showKeys?.addEventListener("change", () => {
  const t = els.showKeys.checked ? "text" : "password";
  els.masterKey.type = t;
  els.joinKey.type = t;
  els.dbPassword.type = t;
});
els.form?.addEventListener("submit", submit);

loadConfig();
resumeStoredJob();
