/**
 * "Provision Xray" dialog: install JFrog Xray (Helm) into a namespace that already runs Artifactory.
 * Talks to /api/provision/xray/*; on success dispatches `provision:done` ({ detail: { namespace } }).
 * The job runs on the server, so the dialog can be minimised to the corner tray while it runs (and is picked up
 * again after a page reload).
 */
import { hideTrayItem, jobProgressText, showTrayItem } from "/job-tray.js";

const NS_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const SECRET_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const PG_VERSION_RE = /^(13|14|15|16|17)(\.\d{1,2})?$/;
const PG_STORAGE_RE = /^[1-9]\d{0,4}Gi$/;
/** Hosts we put into a link (External IP / hostname from the cluster). */
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.:-]*[A-Za-z0-9])?$/;
const MAX_VALUES_BYTES = 256 * 1024;

const $ = (id) => document.getElementById(id);

const els = {
  openBtn: $("xray-open-btn"),
  backdrop: $("modal-xray-backdrop"),
  context: $("xray-context"),
  form: $("xray-form"),
  ns: $("xray-namespace"),
  nsList: $("xray-ns-list"),
  nsStatus: $("xray-ns-status"),
  version: $("xray-version"),
  versionStatus: $("xray-version-status"),
  rtPanel: $("xray-artifactory"),
  rtStatus: $("xray-rt-status"),
  rtVersion: $("xray-rt-version"),
  rtIp: $("xray-rt-ip"),
  rtUrl: $("xray-rt-url"),
  rtKeys: $("xray-rt-keys"),
  problems: $("xray-problems"),
  chartSource: $("xray-chart-source"),
  chartHint: $("xray-chart-hint"),
  repoGroup: $("xray-repo-group"),
  helmRepo: $("xray-helm-repo"),
  credGroup: $("xray-cred-group"),
  chartUser: $("xray-chart-user"),
  chartPass: $("xray-chart-pass"),
  pullSecret: $("xray-pull-secret"),
  pullList: $("xray-pull-list"),
  pullStatus: $("xray-pull-status"),
  registry: $("xray-registry"),
  regCredGroup: $("xray-reg-cred-group"),
  regSameWrap: $("xray-reg-same-wrap"),
  regSame: $("xray-reg-same"),
  regUserGroup: $("xray-reg-user-group"),
  regPassGroup: $("xray-reg-pass-group"),
  regUser: $("xray-reg-user"),
  regPass: $("xray-reg-pass"),
  regTest: $("xray-reg-test"),
  regTestStatus: $("xray-reg-test-status"),
  dbMode: $("xray-db-mode"),
  dbHint: $("xray-db-hint"),
  dbGroup: $("xray-db-dedicated"),
  dbVersion: $("xray-db-version"),
  dbVersionList: $("xray-db-version-list"),
  dbImage: $("xray-db-image"),
  dbStorage: $("xray-db-storage"),
  dbPassword: $("xray-db-password"),
  dbGen: $("xray-db-gen"),
  dbStatus: $("xray-db-status"),
  dbSql: $("xray-db-sql"),
  showPw: $("xray-show-pw"),
  valkeyEnable: $("xray-valkey-enable"),
  valkeyNote: $("xray-valkey-note"),
  valkeyGroup: $("xray-valkey-group"),
  valkeyPassword: $("xray-valkey-password"),
  valkeyGen: $("xray-valkey-gen"),
  valkeyShow: $("xray-valkey-show"),
  valkeyStatus: $("xray-valkey-status"),
  catalogEnable: $("xray-catalog-enable"),
  catalogNote: $("xray-catalog-note"),
  catalogGroup: $("xray-catalog-group"),
  catalogPreview: $("xray-catalog-preview"),
  valuesDetails: $("xray-values-details"),
  valuesFile: $("xray-values-file"),
  valuesText: $("xray-values-text"),
  valuesClear: $("xray-values-clear"),
  valuesBadge: $("xray-values-badge"),
  valuesError: $("xray-values-error"),
  releaseStatus: $("xray-release-status"),
  submit: $("xray-submit-btn"),
  steps: $("xray-steps"),
  log: $("xray-log"),
  error: $("xray-error"),
  closeBtn: $("xray-close-btn"),
  closeX: $("xray-close-x"),
  minimise: $("xray-minimise"),
};

/** Latest preflight result for the namespace currently typed (null = unknown / loading / invalid). */
let target = null;
let preflightTimer = null;
let preflightSeq = 0;
let preflightAbort = null;
let pollTimer = null;
let running = false;
/** The job this dialog is following (kept while minimised, so reopening shows it instead of a fresh form). */
let jobId = null;
/** @type {any} Latest poll result for that job. */
let lastJob = null;
let minimised = false;
const TRAY_KEY = "xray";
const TRAY_TITLE = "Provisioning Xray";
const JOB_STORE_KEY = "gke.provisionJob.xray";
/** Values from /api/provision/xray/config (database names, release name, …). */
let cfg = null;

function setText(el, text, cls) {
  el.textContent = text;
  el.classList.remove("ok-text", "warn-text", "err-text");
  if (cls) el.classList.add(cls);
}

function randomHex(bytes = 24) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function showError(text) {
  els.error.textContent = text || "";
  els.error.hidden = !text;
}

const releaseName = () => target?.releaseName || cfg?.releaseName || "xray";
const pgName = () => target?.postgresName || cfg?.postgres?.serviceName || "xray-db";
const pgSecret = () => cfg?.postgres?.secretName || "xray-db-credentials";

/** Registry credentials to send (empty when the pull secret already exists). */
function registryCreds() {
  if (!target || target.pullSecretExists) return { username: "", password: "" };
  const same = els.chartSource.value === "credentials" && els.regSame.checked;
  return same
    ? { username: els.chartUser.value.trim(), password: els.chartPass.value }
    : { username: els.regUser.value.trim(), password: els.regPass.value };
}

/** Enable/disable inputs and the Provision button based on form + preflight state. */
function syncForm() {
  const nsOk = NS_RE.test(els.ns.value) && els.ns.value.length <= 63 && !els.ns.value.startsWith("kube-");
  const typedVersion = els.version.value.trim();
  const versionOk = typedVersion === "" || VERSION_RE.test(typedVersion);
  const toolsOk = Boolean(target && target.context && target.helmVersion && !target.errors?.length);
  // The mandatory part: a running Artifactory (with its keys) must already exist in the namespace.
  const artifactoryOk = Boolean(target && !target.problems?.length);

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
  const canReuseChartCreds = !useRepo;
  els.regSameWrap.hidden = !(needPull && canReuseChartCreds);
  const sameCreds = needPull && canReuseChartCreds && els.regSame.checked;
  els.regUserGroup.hidden = sameCreds;
  els.regPassGroup.hidden = sameCreds;
  const pullOk = pullNameOk && (!needPull || sameCreds || Boolean(els.regUser.value.trim() && els.regPass.value));
  for (const el of [els.pullSecret, els.regSame, els.regUser, els.regPass]) el.disabled = running;
  els.regTest.disabled = running || !(registryCreds().username && registryCreds().password);

  // Database: built-in (chart default) or dedicated PostgreSQL deployed first.
  const dedicated = els.dbMode.value === "dedicated";
  els.dbGroup.hidden = !dedicated;
  for (const el of [els.dbVersion, els.dbStorage, els.dbPassword, els.dbGen, els.showPw]) el.disabled = running;
  const dbConflict = Boolean(
    target && dedicated && !target.postgresStatefulSetExists && (target.postgresServiceExists || target.postgresSecretExists)
  );
  // An existing dedicated PostgreSQL keeps its password in its Secret: the server can reuse it.
  const canReuseDbPassword = Boolean(target && target.postgresStatefulSetExists && target.postgresSecretExists);
  // Xray already in the namespace keeps the database it runs on: the dropdown is locked (and, for a database this tool
  // did not create, shows "Existing database").
  const lockedDb = target && target.releaseDatabase ? target.releaseDatabase : null;
  const lockedValue = lockedDb === "external" ? "existing" : lockedDb;
  const dbSwitchBlocked = Boolean(lockedValue && els.dbMode.value !== lockedValue);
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
        `This namespace already has a Service "${pgName()}" or Secret "${pgSecret()}" but no StatefulSet. Remove them or use the built-in database.`,
        "err-text"
      );
    } else if (target.postgresStatefulSetExists) {
      setText(
        els.dbStatus,
        canReuseDbPassword
          ? `StatefulSet "${pgName()}" already exists — it will be reused unchanged. Leave the password blank to reuse the one stored in Secret ${pgSecret()} (or type it; it is verified before Xray is installed).`
          : `StatefulSet "${pgName()}" already exists — it will be reused unchanged. The password must match the existing xray user's password (it is verified before Xray is installed).`,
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
  const lockedName =
    lockedDb === "dedicated"
      ? "a dedicated PostgreSQL"
      : lockedDb === "external"
        ? "a database that is not managed by this tool"
        : "the chart's built-in PostgreSQL";
  els.dbHint.textContent = dbSwitchBlocked
    ? `The existing Xray uses ${lockedName}; its database cannot be changed.`
    : lockedDb
      ? `This namespace already runs Xray with ${lockedName}, so the database option is locked and the database is left untouched. Provision into another namespace to use a different one.`
      : dedicated
        ? "A separate PostgreSQL StatefulSet is created and verified first; Xray's built-in database is disabled."
        : "The chart's own PostgreSQL subchart is used; its version is pinned by the chart.";
  els.dbHint.classList.toggle("err-text", dbSwitchBlocked);
  els.dbHint.classList.toggle("muted", !dbSwitchBlocked);
  els.dbMode.disabled = running || Boolean(lockedDb);
  // "Existing database" is only selectable by the lock itself, never by the user.
  const existingOpt = [...els.dbMode.options].find((o) => o.value === "existing");
  if (existingOpt) existingOpt.disabled = lockedDb !== "external";
  els.dbPassword.placeholder = canReuseDbPassword ? "blank = reuse stored password" : "8+ characters";

  // Valkey: optional; when enabled a password is required (it goes into global.valkey.password).
  // A Valkey that already exists in the namespace is left as it is: the option is switched off and locked.
  const existingValkey = target?.valkey?.found ? target.valkey : null;
  if (existingValkey) els.valkeyEnable.checked = false;
  const valkeyOn = els.valkeyEnable.checked;
  els.valkeyGroup.hidden = !valkeyOn;
  for (const el of [els.valkeyPassword, els.valkeyGen, els.valkeyShow]) el.disabled = running;
  els.valkeyEnable.disabled = running || Boolean(existingValkey);
  els.valkeyEnable.title = existingValkey ? "Valkey is already present in this namespace" : "";
  els.valkeyNote.hidden = !existingValkey;
  if (existingValkey) {
    const sts = existingValkey.statefulSets.map((s) => `StatefulSet ${s.name}${s.ready ? ` (${s.ready} ready)` : ""}`);
    const svc = existingValkey.services.map((s) => `Service ${s}`);
    setText(
      els.valkeyNote,
      `Valkey is already ${existingValkey.running ? "running" : "present"} in ${els.ns.value.trim()} — ${[...sts, ...svc].join(", ")}. ` +
        "It is left unchanged, so this option is off.",
      "warn-text"
    );
  } else {
    setText(els.valkeyNote, "");
  }
  const vpw = els.valkeyPassword.value;
  const valkeyPwOk = vpw.length >= 8 && vpw.length <= 128 && !/\s/.test(vpw);
  const valkeyOk = !valkeyOn || valkeyPwOk;
  if (!valkeyOn) setText(els.valkeyStatus, "");
  else if (vpw.length === 0) setText(els.valkeyStatus, "Enter a password (8+ characters, no spaces) or click Generate.");
  else if (!valkeyPwOk) setText(els.valkeyStatus, "Password must be 8–128 characters with no spaces.", "err-text");
  else setText(els.valkeyStatus, "Valkey will be enabled with this password.", "ok-text");

  // Catalog: optional. catalog.jfrogUrl must be Artifactory's External IP, so the option is locked until one exists.
  const catalogUrl = target?.artifactory?.urlKind === "external" ? target.artifactory.jfrogUrl : null;
  // The catalog database lives in the chart's built-in PostgreSQL, so a dedicated / external database rules it out.
  const catalogNeedsBuiltinDb = dedicated || Boolean(lockedDb && lockedDb !== "builtin");
  const catalogNoIp = Boolean(target) && !catalogUrl;
  const catalogBlocked = catalogNeedsBuiltinDb || catalogNoIp;
  if (catalogBlocked) els.catalogEnable.checked = false;
  const catalogOn = els.catalogEnable.checked;
  els.catalogGroup.hidden = !catalogOn;
  els.catalogEnable.disabled = running || catalogBlocked;
  els.catalogEnable.title = catalogNeedsBuiltinDb
    ? "Catalog needs the built-in PostgreSQL"
    : catalogNoIp
      ? "Artifactory has no External IP yet"
      : "";
  els.catalogNote.hidden = !catalogBlocked;
  if (catalogNeedsBuiltinDb) {
    setText(
      els.catalogNote,
      "Catalog works with the chart's built-in PostgreSQL only. Choose \"Built-in\" as the PostgreSQL database to use it.",
      "warn-text"
    );
  } else if (catalogNoIp) {
    setText(
      els.catalogNote,
      `Catalog needs Artifactory's External IP, and the nginx Service in ${els.ns.value.trim()} has none yet. ` +
        "This option is off until an External IP is assigned.",
      "warn-text"
    );
  } else {
    setText(els.catalogNote, "");
  }
  if (catalogOn && catalogUrl) {
    els.catalogPreview.textContent =
      `catalog:\n  enabled: true\n  jfrogUrl: ${catalogUrl}\n  database:\n    password: "********"\n  cache:\n    enabled: true` +
      (target?.releaseDatabase ? "" : '\npostgresql:\n  auth:\n    password: "********"');
  }

  syncValuesUi();
  updateReleaseStatus();

  els.ns.disabled = running;
  els.version.disabled = running;
  els.submit.disabled =
    running || !(nsOk && versionOk && target && toolsOk && artifactoryOk && chartOk && pullOk && dbOk && valkeyOk && !valuesTooBig());
}

/** Status line about the Helm release (and a data-migration warning when switching to a dedicated DB). */
function updateReleaseStatus() {
  if (!target || target.problems?.length) {
    setText(els.releaseStatus, "");
    return;
  }
  if (target.release) {
    setText(
      els.releaseStatus,
      `Helm release "${releaseName()}" already exists in this namespace (status: ${target.release.status}) — it will be upgraded. ` +
        "Its current settings are kept; only the values in this dialog are applied on top." +
        (target.releaseDatabase === "external" ? " Its database is not managed by this tool and is left untouched." : "") +
        (els.dbMode.value === "builtin" && target.builtinPostgresImageTag
          ? ` The built-in PostgreSQL keeps its current image tag (${target.builtinPostgresImageTag}); databaseUpgradeReady: true is set as the chart requires for upgrades.`
          : ""),
      "warn-text"
    );
  } else {
    setText(els.releaseStatus, `Helm release "${releaseName()}" will be installed.`, "ok-text");
  }
}

/** True once the user typed in the version field themselves (never overwrite their input). */
let versionTouched = false;
/** True while the field holds a value we filled in from the cluster. */
let versionAutoFilled = false;

/** Pre-fill the version from the running Xray (when re-provisioning) and explain what is running. */
function applyDetectedVersion() {
  const detected = target?.release && VERSION_RE.test(target.xrayVersion || "") ? target.xrayVersion : null;
  if (detected && !versionTouched) {
    els.version.value = detected;
    versionAutoFilled = true;
  } else if (!detected && versionAutoFilled && !versionTouched) {
    els.version.value = ""; // moved to a namespace with no Xray: drop the stale auto-filled value
    versionAutoFilled = false;
  }
  const typed = els.version.value.trim();
  if (!detected) setText(els.versionStatus, "");
  else if (typed === detected) setText(els.versionStatus, `Running version ${detected}, detected from the cluster.`, "ok-text");
  else setText(els.versionStatus, `Running version is ${detected} — provisioning will change it${typed ? ` to ${typed}` : " to the chart's default"}.`, "warn-text");
}

function clearArtifactoryPanel() {
  els.rtPanel.hidden = true;
  for (const el of [els.rtStatus, els.rtVersion, els.rtIp, els.rtUrl, els.rtKeys]) {
    el.replaceChildren();
    el.classList.remove("ok-text", "warn-text", "err-text");
  }
  els.problems.textContent = "";
  els.problems.hidden = true;
}

/** The "Artifactory in this namespace" panel: is it running, which version, and where Xray will connect. */
function renderArtifactory() {
  clearArtifactoryPanel();
  if (!target) return;
  const a = target.artifactory;
  els.rtPanel.hidden = false;

  if (!target.namespaceExists) setText(els.rtStatus, "Namespace does not exist", "err-text");
  else if (!a.found) setText(els.rtStatus, "Not found", "err-text");
  else if (!a.running) setText(els.rtStatus, `Not running (${a.readyReplicas} of ${a.replicas} pods ready)`, "err-text");
  else setText(els.rtStatus, `✓ Running (${a.readyReplicas} of ${a.replicas} pods ready)`, "ok-text");

  setText(els.rtVersion, a.version || "—");

  if (a.externalIp) {
    if (HOST_RE.test(a.externalIp)) {
      const link = document.createElement("a");
      link.href = `http://${a.externalIp}/ui/login`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.title = "Open the Artifactory login page in a new tab";
      link.textContent = a.externalIp;
      els.rtIp.replaceChildren(link);
    } else {
      setText(els.rtIp, a.externalIp);
    }
  } else {
    setText(els.rtIp, a.found ? "none (the nginx service has no External IP)" : "—", a.found ? "warn-text" : undefined);
  }

  if (a.jfrogUrl) {
    setText(
      els.rtUrl,
      a.urlKind === "cluster" ? `${a.jfrogUrl}  (in-cluster address of Service ${a.service})` : a.jfrogUrl,
      a.urlKind === "cluster" ? "warn-text" : "ok-text"
    );
  } else {
    setText(els.rtUrl, "—");
  }

  if (target.namespaceExists && a.running) {
    const keysOk = target.masterKeySecretExists && target.joinKeySecretExists;
    setText(
      els.rtKeys,
      keysOk
        ? `✓ ${target.masterKeySecretName} and ${target.joinKeySecretName} exist — Xray reuses them unchanged`
        : [
            target.masterKeySecretExists ? null : `${target.masterKeySecretName} not found`,
            target.joinKeySecretExists ? null : `${target.joinKeySecretName} not found`,
          ]
            .filter(Boolean)
            .join(", "),
      keysOk ? "ok-text" : "err-text"
    );
  } else {
    setText(els.rtKeys, "—");
  }

  if (target.problems?.length) {
    els.problems.textContent = target.problems.join("\n");
    els.problems.hidden = false;
  }
}

function renderTarget() {
  if (!target) {
    clearArtifactoryPanel();
    setText(els.releaseStatus, "");
    setText(els.versionStatus, "");
    syncForm();
    return;
  }

  // Xray already there: the database option is fixed to what it runs on. Otherwise make sure a previously locked
  // "Existing database" choice doesn't linger when moving to another namespace.
  const wanted = target.releaseDatabase === "external" ? "existing" : target.releaseDatabase;
  if (wanted && els.dbMode.value !== wanted) {
    const opt = [...els.dbMode.options].find((o) => o.value === "existing");
    if (opt) opt.disabled = false; // must be enabled to be selected programmatically
    els.dbMode.value = wanted;
  } else if (!wanted && els.dbMode.value === "existing") {
    els.dbMode.value = "builtin";
  }

  applyDetectedVersion();
  renderArtifactory();

  if (target.context) {
    setText(els.context, `Cluster context: ${target.context}${target.helmVersion ? ` · helm ${target.helmVersion}` : ""}`);
  }
  if (target.errors?.length) setText(els.context, target.errors.join(" · "), "err-text");

  if (!target.namespaceExists) setText(els.nsStatus, "Namespace does not exist.", "err-text");
  else if (target.problems?.length) setText(els.nsStatus, "Namespace exists, but Xray can't be provisioned here (see below).", "err-text");
  else setText(els.nsStatus, "Namespace exists and has a running Artifactory.", "ok-text");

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
  } else if (target.namespaceExists) {
    setText(els.pullStatus, `${target.pullSecretName} does not exist — it will be created (enter registry credentials below).`, "ok-text");
  } else {
    setText(els.pullStatus, "");
  }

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
    const r = await fetch(`/api/provision/xray/preflight?${new URLSearchParams({ namespace: ns, pullSecret })}`, {
      signal: preflightAbort.signal,
    });
    const j = await r.json();
    if (seq !== preflightSeq) return;
    if (!r.ok) throw new Error(j.error || r.statusText);
    target = j;
    renderTarget();
  } catch (e) {
    if (seq !== preflightSeq || e?.name === "AbortError") return;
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
    title: job.status === "running" ? TRAY_TITLE : job.status === "succeeded" ? "Xray provisioned" : "Xray provisioning failed",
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
      showError("");
      document.dispatchEvent(new CustomEvent("provision:done", { detail: { namespace } }));
      els.submit.textContent = "Provision Xray";
    } else {
      showError(job.error || "Provisioning failed");
      els.submit.textContent = "Retry";
    }
    runPreflight();
  } catch (e) {
    // Transient network error: keep polling (also while minimised) unless the dialog was closed.
    if (running && id === jobId) {
      pollTimer = setTimeout(() => pollJob(id, namespace), 3000);
    }
    showError(String(e.message || e));
  }
  syncForm();
}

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
  forgetJob();
  running = true;
  syncForm();
  syncMinimise(null);
  els.submit.disabled = true;

  try {
    const dedicated = els.dbMode.value === "dedicated";
    const r = await fetch("/api/provision/xray", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace,
        version: els.version.value.trim(),
        pullSecretName: els.pullSecret.value.trim(),
        registryUsername: registryCreds().username,
        registryPassword: registryCreds().password,
        dbMode: els.dbMode.value,
        dbVersion: dedicated ? els.dbVersion.value.trim() : "",
        dbStorage: dedicated ? els.dbStorage.value.trim() : "",
        dbPassword: dedicated ? els.dbPassword.value : "",
        valkeyEnabled: els.valkeyEnable.checked,
        valkeyPassword: els.valkeyEnable.checked ? els.valkeyPassword.value : "",
        catalogEnabled: els.catalogEnable.checked,
        customValues: els.valuesText.value.trim() ? els.valuesText.value : "",
        customValuesName: valuesName,
        chartSource: els.chartSource.value,
        helmRepo: els.chartSource.value === "repo" ? els.helmRepo.value : "",
        chartUsername: els.chartSource.value === "credentials" ? els.chartUser.value.trim() : "",
        chartPassword: els.chartSource.value === "credentials" ? els.chartPass.value : "",
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    els.chartPass.value = "";
    els.regPass.value = "";
    els.dbPassword.value = "";
    els.valkeyPassword.value = "";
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

function populateHelmRepos(c) {
  const repos = c.helmRepos || [];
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
    els.helmRepo.value = repos.some((r) => r.name === prev) ? prev : c.defaultHelmRepo || repos[0].name;
    setText(els.chartHint, c.defaultHelmRepo ? `Default: ${c.defaultHelmRepo}` : "");
  } else {
    repoOpt.disabled = true;
    els.chartSource.value = "credentials";
    setText(els.chartHint, "No Helm repos are configured on the server — enter credentials.", "warn-text");
  }
  syncForm();
}

/** Fills the Xray-specific bits (database names, helm repos, registry) from the server. */
async function loadConfig() {
  try {
    const r = await fetch("/api/provision/xray/config");
    const j = await r.json();
    cfg = j;
    if (!j.enabled) {
      els.openBtn.disabled = true;
      els.openBtn.title = "Provisioning is disabled on the server (PROVISION_ENABLED=false)";
    }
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
    return j;
  } catch {
    return null;
  }
}

/** Cluster context line (same source as the Artifactory dialog). */
async function loadContext() {
  try {
    const r = await fetch("/api/provision/config");
    const j = await r.json();
    if (target) return;
    if (j.errors?.length) setText(els.context, j.errors.join(" · "), "err-text");
    else setText(els.context, `Cluster context: ${j.context || "unknown"}${j.helmVersion ? ` · helm ${j.helmVersion}` : ""}`);
  } catch {
    /* shown once the namespace is checked */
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
  clearTimeout(preflightTimer);
  preflightAbort?.abort();
  target = null;
  els.form.reset();
  valuesName = "values.yaml";
  versionTouched = false;
  versionAutoFilled = false;
  els.valuesDetails.open = false;
  showError("");
  els.steps.hidden = true;
  els.log.hidden = true;
  els.steps.replaceChildren();
  els.log.textContent = "";
  els.submit.textContent = "Provision Xray";
  syncMinimise(null);
  els.dbPassword.type = "password";
  els.valkeyPassword.type = "password";
  setText(els.nsStatus, "");
  setText(els.regTestStatus, "");
  setText(els.context, "Cluster context: …");
  renderTarget();
  els.backdrop.hidden = false;
  loadNamespaceSuggestions();
  loadConfig();
  loadContext();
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
      els.submit.textContent = job.status === "failed" ? "Retry" : "Provision Xray";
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
els.dbMode?.addEventListener("change", syncForm);
els.dbVersion?.addEventListener("input", syncForm);
els.dbStorage?.addEventListener("input", syncForm);
els.dbPassword?.addEventListener("input", syncForm);
els.dbGen?.addEventListener("click", () => {
  els.dbPassword.value = randomHex(24);
  syncForm();
});
els.showPw?.addEventListener("change", () => {
  els.dbPassword.type = els.showPw.checked ? "text" : "password";
});
els.valkeyEnable?.addEventListener("change", () => {
  syncForm();
  if (els.valkeyEnable.checked) els.valkeyPassword.focus();
});
els.valkeyPassword?.addEventListener("input", syncForm);
els.valkeyGen?.addEventListener("click", () => {
  els.valkeyPassword.value = randomHex(24);
  syncForm();
});
els.valkeyShow?.addEventListener("change", () => {
  els.valkeyPassword.type = els.valkeyShow.checked ? "text" : "password";
});
els.catalogEnable?.addEventListener("change", syncForm);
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
els.chartSource?.addEventListener("change", syncForm);
els.helmRepo?.addEventListener("change", syncForm);
els.chartUser?.addEventListener("input", syncForm);
els.chartPass?.addEventListener("input", syncForm);
els.form?.addEventListener("submit", submit);

loadConfig();
resumeStoredJob();
