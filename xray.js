import crypto from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import {
  PROVISION_ENABLED,
  MASTER_KEY_SECRET,
  JOIN_KEY_SECRET,
  IMAGE_REGISTRY,
  DEFAULT_PULL_SECRET,
  RELEASE_NAME as ARTIFACTORY_RELEASE,
  CHART_REPO_URL,
  DEFAULT_HELM_REPO,
  TEMP_REPO_NAME,
  HELM_TIMEOUT_MS,
  PG_READY_TIMEOUT_S,
  MAX_CUSTOM_VALUES_BYTES,
  MAX_LOG_LINES,
  VERSION_RE,
  REPO_NAME_RE,
  SECRET_NAME_RE,
  exec,
  msg,
  kubectlExists,
  listHelmRepos,
  listNamespaceResources,
  helmReleaseFromLabels,
  pullSecretManifest,
  trackJob,
  runningJobIn,
  sameOriginOnly,
  checkNamespace,
  readPullSecretCreds,
  readDedicatedDbPassword,
  customKeysAlreadyDeployed,
  imageTagFromStatefulSetOutput,
} from "./provision.js";
import {
  POSTGRES_IMAGE,
  DEFAULT_PG_VERSION,
  DEFAULT_PG_STORAGE,
  PG_MAJORS,
  checkPgVersion,
  checkPgStorage,
  checkDbPassword,
  buildPostgresManifestList,
  XRAY_PG,
  XRAY_PG_NAME,
  XRAY_PG_SECRET,
  XRAY_DB_NAME,
  XRAY_DB_USER,
  XRAY_DB_URL,
  XRAY_INIT_SQL_PREVIEW,
  xrayDedicatedDbValuesLines,
} from "./postgres.js";
import { checkRegistryLogin } from "./registry.js";

/**
 * Provisioning: JFrog Xray (Helm) into a namespace that already runs Artifactory.
 *
 * Xray cannot run alone, so this flow never creates the namespace or the key secrets: it requires a running
 * Artifactory and reuses that Artifactory's master key and join key Secrets. Shares the job store, helpers and
 * `/api/provision/jobs/:id` polling endpoint with the Artifactory flow in provision.js.
 */

export const XRAY_RELEASE_NAME = process.env.XRAY_RELEASE_NAME || "xray";
const XRAY_CHART_NAME = "xray";
/** Optional: pin the Xray Helm chart version (not the Xray app version). Empty = latest. */
const XRAY_CHART_VERSION = process.env.XRAY_CHART_VERSION || "";
/** StatefulSet / Secret created by the Xray chart's own PostgreSQL subchart. */
const XRAY_BUILTIN_PG_NAME = `${XRAY_RELEASE_NAME}-postgresql`;
/** Container (in the Xray StatefulSet) whose image tag is the Xray version. */
const XRAY_VERSION_CONTAINER = "xray-server";

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Parse `component<TAB>name<TAB>type<TAB>ports,<TAB>ip<TAB>hostname` lines (one per Service).
 * @returns {Array<{ component: string, name: string, type: string, ports: number[], ip: string, host: string }>}
 */
export function parseServiceLines(out) {
  const rows = [];
  for (const line of String(out || "").split("\n")) {
    if (!line.trim()) continue;
    const c = line.split("\t");
    if (c.length < 3 || !c[1].trim()) continue;
    rows.push({
      component: (c[0] || "").trim(),
      name: c[1].trim(),
      type: (c[2] || "").trim(),
      ports: (c[3] || "").split(",").map((p) => Number(p)).filter((n) => Number.isInteger(n) && n > 0),
      ip: (c[4] || "").trim(),
      host: (c[5] || "").trim(),
    });
  }
  return rows;
}

/**
 * Where Xray should reach Artifactory (`xray.jfrogUrl`).
 *  1. the nginx Service's External IP / hostname (the address users see in the Services panel),
 *  2. otherwise the nginx Service's in-cluster DNS name (e.g. a ClusterIP / not-yet-assigned load balancer),
 *  3. otherwise the Artifactory Service's router port (8082), which exists even when nginx is disabled.
 * @returns {{ url: string, kind: "external"|"cluster", service: string, externalIp: string|null }|null}
 */
export function chooseJfrogUrl(services, ns) {
  const nginx = services.find((s) => s.component === "nginx");
  const rt = services.find((s) => s.component === "artifactory");
  if (nginx) {
    // Port 80 is plain HTTP; with only 443 exposed the URL has to be https.
    const scheme = nginx.ports.includes(80) || !nginx.ports.includes(443) ? "http" : "https";
    const external = nginx.ip || nginx.host;
    if (external) return { url: `${scheme}://${external}`, kind: "external", service: nginx.name, externalIp: external };
    return { url: `${scheme}://${nginx.name}.${ns}.svc`, kind: "cluster", service: nginx.name, externalIp: null };
  }
  if (rt && rt.ports.includes(8082)) {
    return { url: `http://${rt.name}.${ns}.svc:8082`, kind: "cluster", service: rt.name, externalIp: null };
  }
  return null;
}

/**
 * Reasons Xray cannot be provisioned into this namespace (empty = OK). Order matters: the first one is shown.
 */
export function xrayProblems(info) {
  const ns = info.namespace;
  const a = info.artifactory;
  const out = [];
  if (!info.namespaceExists) {
    out.push(`Namespace ${ns} does not exist. Xray needs a running Artifactory — provision Artifactory first.`);
    return out;
  }
  if (!a.found) {
    out.push(`No Artifactory (StatefulSet "${ARTIFACTORY_RELEASE}") was found in namespace ${ns}. Xray needs a running Artifactory — provision Artifactory first.`);
    return out;
  }
  if (!a.running) {
    out.push(
      `Artifactory is not running in ${ns} (${a.readyReplicas} of ${a.replicas} pods ready). Wait until it is ready, then try again.`
    );
    return out;
  }
  for (const [exists, name] of [
    [info.masterKeySecretExists, info.masterKeySecretName],
    [info.joinKeySecretExists, info.joinKeySecretName],
  ]) {
    if (!exists) {
      out.push(`Xray uses the master key and join key that already exist in the namespace, but Secret ${name} was not found in ${ns}.`);
    }
  }
  if (info.xrayStatefulSetExists && !info.release) {
    out.push(`Xray is already running in ${ns} but not as a Helm release named "${info.releaseName}", so it cannot be upgraded from here.`);
  }
  if (!a.jfrogUrl) {
    out.push(`Could not work out how to reach Artifactory in ${ns}: no nginx or Artifactory Service with the expected labels was found.`);
  }
  return out;
}

/**
 * Password of the chart's bundled PostgreSQL (Secret `<release>-postgresql`, key `password`). Server-side only: it is
 * written into Helm values on stdin and redacted in the job log, never returned to the browser.
 * @returns {Promise<string|null>}
 */
export async function readBuiltinPostgresPassword(ns) {
  const r = await exec("kubectl", ["get", "secret", XRAY_BUILTIN_PG_NAME, "-n", ns, "-o", "jsonpath={.data.password}"]);
  if (r.code !== 0 || !r.out.trim()) return null;
  const pw = Buffer.from(r.out.trim(), "base64").toString("utf8");
  return pw || null;
}

/** Valkey password: 8–128 characters, no whitespace or control characters (it is also embedded in connection settings). */
export function checkValkeyPassword(p) {
  const s = String(p ?? "");
  if (s.length < 8 || s.length > 128) return "Valkey password must be 8–128 characters";
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return "Valkey password must not contain spaces or control characters";
  return null;
}

/**
 * Values passed to Helm on stdin (`-f -`), never on argv. Contains a credential (the database password) only for the
 * dedicated database option, and the job log redacts it.
 *  - global: authenticated registry + pull secret
 *  - dedicated database: bundled PostgreSQL off, `database.url/user/password` pointing at the dedicated server
 *  - existing release: the chart refuses every upgrade unless `unifiedUpgradeAllowed` is set, and an upgrade with
 *    the bundled PostgreSQL additionally needs `databaseUpgradeReady` and the running PostgreSQL image tag retained.
 */
export function xrayBaseValuesYaml(job, dbPassword = "", valkeyPassword = "", catalogDbPassword = "") {
  const lines = [
    "global:",
    "  security:",
    "    allowInsecureImages: true",
    `  imageRegistry: ${JSON.stringify(IMAGE_REGISTRY)}`,
    "  imagePullSecrets:",
    `    - ${JSON.stringify(job.pullSecret.name)}`,
  ];
  // "Enable Valkey": `global.valkey.password` lives inside the `global:` block above, so it is added before any other
  // top-level key. valkeyPvcResizeAcknowledged answers the chart's guard about the larger default Valkey volume.
  if (job.valkey?.enabled) {
    lines.push("  valkey:", `    password: ${JSON.stringify(valkeyPassword)}`);
    lines.push("valkey:", "  enabled: true", "valkeyPvcResizeAcknowledged: true");
  }
  // catalog.jfrogUrl must be Artifactory's External IP (the chart's catalog does not accept the in-cluster address).
  // catalog.database.password must equal the bundled PostgreSQL password: the chart bakes it into the catalog's
  // `wait-for-catalog-database` init container (and the catalog itself), and its default is blank, so without it the
  // catalog pod waits forever. A first install also pins that password on the bundled PostgreSQL itself.
  if (job.catalog?.enabled) {
    lines.push(
      "catalog:",
      "  enabled: true",
      `  jfrogUrl: ${JSON.stringify(job.catalog.jfrogUrl)}`,
      "  database:",
      `    password: ${JSON.stringify(catalogDbPassword)}`,
      "  cache:",
      "    enabled: true"
    );
    if (job.catalog.pinPostgresPassword) lines.push("postgresql:", "  auth:", `    password: ${JSON.stringify(catalogDbPassword)}`);
  }
  if (job.database.mode === "dedicated") lines.push(...xrayDedicatedDbValuesLines(dbPassword));
  if (job.upgrade) lines.push("unifiedUpgradeAllowed: true");
  if (job.database.mode === "builtin" && job.builtinUpgrade) {
    lines.push("databaseUpgradeReady: true");
    if (job.builtinUpgrade.tag) lines.push("postgresql:", "  image:", `    tag: ${JSON.stringify(job.builtinUpgrade.tag)}`);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Helm value arguments shared by `helm template` (validation) and `helm upgrade --install`.
 * Precedence (lowest → highest): chart defaults < (existing release values) < base values (stdin) < your values file < --set.
 */
export function xrayHelmArgs(job, valuesFile) {
  return [
    "-f",
    "-",
    ...(valuesFile ? ["-f", valuesFile] : []),
    "--set-string",
    `xray.jfrogUrl=${job.jfrogUrl}`,
    "--set",
    `xray.masterKeySecretName=${MASTER_KEY_SECRET}`,
    "--set",
    `xray.joinKeySecretName=${JOIN_KEY_SECRET}`,
    // `global.versions.xray` is the chart's single switch for every Xray image tag. Blank = the chart's own default.
    ...(job.version ? ["--set-string", `global.versions.xray=${job.version}`] : []),
    ...(XRAY_CHART_VERSION ? ["--version", XRAY_CHART_VERSION] : []),
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------------------------------------------------

/** `kubectl get …` where "NotFound" (or a missing namespace) just means "nothing there". */
async function getOptional(args, errors, label) {
  const r = await exec("kubectl", ["get", ...args]);
  if (r.code === 0) return r.out;
  if (!/NotFound/i.test(r.err) && !/not found/i.test(r.err)) errors.push(`${label}: ${msg(r)}`);
  return null;
}

const CONTAINERS_JSONPATH = 'jsonpath={range .spec.template.spec.containers[*]}{.name}{"\\t"}{.image}{"\\n"}{end}';
const STS_STATE_JSONPATH =
  'jsonpath={.status.readyReplicas}{"\\t"}{.spec.replicas}{"\\n"}{range .spec.template.spec.containers[*]}{.name}{"\\t"}{.image}{"\\n"}{end}';
const SERVICES_JSONPATH =
  'jsonpath={range .items[*]}{.metadata.labels.component}{"\\t"}{.metadata.name}{"\\t"}{.spec.type}{"\\t"}{range .spec.ports[*]}{.port}{","}{end}{"\\t"}{.status.loadBalancer.ingress[0].ip}{"\\t"}{.status.loadBalancer.ingress[0].hostname}{"\\n"}{end}';

/** First line `ready<TAB>replicas`, then `container<TAB>image` lines (see STS_STATE_JSONPATH). */
export function parseStatefulSetState(out) {
  const lines = String(out || "").split("\n");
  const [ready, replicas] = (lines[0] || "").split("\t");
  return {
    readyReplicas: Number(ready) || 0, // empty when no pod is ready
    replicas: Number(replicas) || 0,
    images: lines.slice(1).join("\n"),
  };
}

/**
 * Valkey objects found in the namespace listing (`{kind,name,ready?}` rows). "running" = a Valkey StatefulSet with at
 * least one ready pod (READY column "n/m"). A Valkey Service alone still counts as "found".
 */
export function summarizeValkey(resources) {
  const vk = (resources || []).filter((x) => /valkey/i.test(x.name));
  const statefulSets = vk.filter((x) => x.kind === "StatefulSet").map((x) => ({ name: x.name, ready: x.ready || "" }));
  const services = vk.filter((x) => x.kind === "Service").map((x) => x.name);
  const running = statefulSets.some((s) => Number(String(s.ready).split("/")[0]) >= 1);
  return { found: statefulSets.length > 0 || services.length > 0, running, statefulSets, services };
}

/**
 * Everything the dialog / job needs to know about the target namespace before changing anything. All lookups are
 * independent, so they run in parallel (cost ≈ one API round trip). Reads names, labels and image tags only —
 * never Secret data.
 */
export async function inspectXrayTarget(ns, pullSecretName = DEFAULT_PULL_SECRET) {
  const info = {
    namespace: ns,
    registry: IMAGE_REGISTRY,
    pullSecretName,
    pullSecretExists: false,
    pullSecretType: null,
    pullSecretHasRegistry: null,
    dockerSecrets: [],
    context: null,
    helmVersion: null,
    namespaceExists: false,
    /** The Artifactory this Xray will be connected to. */
    artifactory: {
      found: false,
      running: false,
      readyReplicas: 0,
      replicas: 0,
      version: null,
      releaseStatus: null,
      /** Where Xray will reach it (xray.jfrogUrl) and how that address was found ("external" | "cluster"). */
      jfrogUrl: null,
      urlKind: null,
      externalIp: null,
      service: null,
    },
    masterKeySecretName: MASTER_KEY_SECRET,
    joinKeySecretName: JOIN_KEY_SECRET,
    masterKeySecretExists: false,
    joinKeySecretExists: false,
    /** Existing Xray Helm release in the namespace (null = fresh install). */
    release: null,
    releaseName: XRAY_RELEASE_NAME,
    /** Version (image tag) of the running Xray, or null. */
    xrayVersion: null,
    /** Whether a Xray StatefulSet exists (running or not), with or without a Helm release. */
    xrayStatefulSetExists: false,
    /**
     * Which database an existing Xray uses: "dedicated" (xray-db) | "builtin" (the chart's xray-postgresql) |
     * "external" (anything else, e.g. a database this tool did not create). null = no Xray in the namespace.
     * Whenever it is set, the database of that Xray must not be changed from here.
     */
    releaseDatabase: null,
    builtinPostgresImageTag: null,
    postgresName: XRAY_PG_NAME,
    postgresStatefulSetExists: false,
    postgresServiceExists: false,
    postgresSecretExists: false,
    /**
     * Valkey already in the namespace (any StatefulSet or Service with "valkey" in its name). While it is there the
     * "Enable Valkey" option is off: enabling it again would collide with it (and with its fixed-size volumes).
     */
    valkey: { found: false, running: false, statefulSets: [], services: [] },
    /** Reasons Xray can't be provisioned here (empty = ready). */
    problems: [],
    errors: [],
  };
  const fail = (e) => {
    info.errors.push(String(e?.message || e));
    return null;
  };
  const sink = info.errors;

  const tasks = [
    exec("kubectl", ["config", "current-context"]).then((r) => {
      if (r.code === 0) info.context = r.out.trim();
      else info.errors.push(`kubectl context: ${msg(r)}`);
    }),
    exec("helm", ["version", "--short"]).then((r) => {
      if (r.code === 0) info.helmVersion = r.out.trim();
      else info.errors.push(`helm: ${msg(r)}`);
    }),
    kubectlExists(["namespace", ns]).then((exists) => {
      info.namespaceExists = exists;
    }),
    listNamespaceResources(ns), // [3] secrets / statefulsets / services (names only)
    exec("kubectl", ["get", "secret", pullSecretName, "-n", ns, "-o", "jsonpath={.data.\\.dockerconfigjson}"]), // [4]
    helmReleaseFromLabels(ns, XRAY_RELEASE_NAME), // [5] Xray release
    helmReleaseFromLabels(ns, ARTIFACTORY_RELEASE), // [6] Artifactory release
    getOptional(["statefulset", ARTIFACTORY_RELEASE, "-n", ns, "-o", STS_STATE_JSONPATH], sink, "Artifactory StatefulSet"), // [7]
    getOptional(
      ["services", "-n", ns, "-l", `app=artifactory,release=${ARTIFACTORY_RELEASE}`, "-o", SERVICES_JSONPATH],
      sink,
      "Artifactory services"
    ), // [8]
    getOptional(["statefulset", XRAY_RELEASE_NAME, "-n", ns, "-o", CONTAINERS_JSONPATH], sink, "Xray StatefulSet"), // [9]
    getOptional(["statefulset", XRAY_BUILTIN_PG_NAME, "-n", ns, "-o", CONTAINERS_JSONPATH], sink, "Xray PostgreSQL StatefulSet"), // [10]
  ].map((p) => p.catch(fail));

  const [, , , listing, pullData, xrayRelease, rtRelease, rtSts, rtServices, xraySts, xrayPgSts] = await Promise.all(tasks);

  if (info.namespaceExists) {
    let res = listing;
    if (!res) {
      // Combined listing not permitted/failed: fall back to individual (still parallel) lookups.
      const [m, j, ps, pgSecret, pgSts, pgSvc, bSts] = await Promise.all([
        kubectlExists(["secret", MASTER_KEY_SECRET, "-n", ns]),
        kubectlExists(["secret", JOIN_KEY_SECRET, "-n", ns]),
        kubectlExists(["secret", pullSecretName, "-n", ns]),
        kubectlExists(["secret", XRAY_PG_SECRET, "-n", ns]),
        kubectlExists(["statefulset", XRAY_PG_NAME, "-n", ns]),
        kubectlExists(["service", XRAY_PG_NAME, "-n", ns]),
        kubectlExists(["statefulset", XRAY_BUILTIN_PG_NAME, "-n", ns]),
      ]).catch((e) => {
        fail(e);
        return [false, false, false, false, false, false, false];
      });
      res = [
        ...(m ? [{ kind: "Secret", name: MASTER_KEY_SECRET, type: "" }] : []),
        ...(j ? [{ kind: "Secret", name: JOIN_KEY_SECRET, type: "" }] : []),
        ...(ps ? [{ kind: "Secret", name: pullSecretName, type: "" }] : []),
        ...(pgSecret ? [{ kind: "Secret", name: XRAY_PG_SECRET, type: "" }] : []),
        ...(pgSts ? [{ kind: "StatefulSet", name: XRAY_PG_NAME, type: "" }] : []),
        ...(pgSvc ? [{ kind: "Service", name: XRAY_PG_NAME, type: "" }] : []),
        ...(bSts ? [{ kind: "StatefulSet", name: XRAY_BUILTIN_PG_NAME, type: "" }] : []),
      ];
    }
    const has = (kind, name) => res.find((x) => x.kind === kind && x.name === name);
    info.masterKeySecretExists = Boolean(has("Secret", MASTER_KEY_SECRET));
    info.joinKeySecretExists = Boolean(has("Secret", JOIN_KEY_SECRET));
    info.postgresSecretExists = Boolean(has("Secret", XRAY_PG_SECRET));
    info.postgresStatefulSetExists = Boolean(has("StatefulSet", XRAY_PG_NAME));
    info.postgresServiceExists = Boolean(has("Service", XRAY_PG_NAME));
    info.valkey = summarizeValkey(res);
    const pull = has("Secret", pullSecretName);
    info.pullSecretExists = Boolean(pull);
    info.dockerSecrets = res
      .filter((x) => x.kind === "Secret" && x.type === "kubernetes.io/dockerconfigjson")
      .map((x) => x.name);
    if (pull) {
      info.pullSecretType = pull.type || null;
      info.pullSecretHasRegistry = false;
      if (pullData && pullData.code === 0 && pullData.out.trim()) {
        try {
          const cfg = JSON.parse(Buffer.from(pullData.out.trim(), "base64").toString("utf8"));
          info.pullSecretHasRegistry = Object.keys(cfg?.auths || {}).some((k) => k.includes(IMAGE_REGISTRY));
        } catch {
          /* leave false */
        }
      }
    }

    // Artifactory: running = the StatefulSet has at least one ready pod.
    const a = info.artifactory;
    if (rtSts != null) {
      const st = parseStatefulSetState(rtSts);
      a.found = true;
      a.readyReplicas = st.readyReplicas;
      a.replicas = st.replicas;
      a.running = st.readyReplicas >= 1;
      a.version = imageTagFromStatefulSetOutput(st.images, "artifactory");
    }
    a.releaseStatus = rtRelease?.status ?? null;
    if (a.found) {
      const url = chooseJfrogUrl(parseServiceLines(rtServices), ns);
      if (url) {
        a.jfrogUrl = url.url;
        a.urlKind = url.kind;
        a.externalIp = url.externalIp;
        a.service = url.service;
      }
    }

    info.release = xrayRelease || null;
    info.xrayStatefulSetExists = xraySts != null;
    info.xrayVersion = xraySts != null ? imageTagFromStatefulSetOutput(xraySts, XRAY_VERSION_CONTAINER) : null;
    info.builtinPostgresImageTag = xrayPgSts != null ? imageTagFromStatefulSetOutput(xrayPgSts) : null;

    const builtinPg = Boolean(has("StatefulSet", XRAY_BUILTIN_PG_NAME) || has("Secret", XRAY_BUILTIN_PG_NAME));
    if (info.release || info.xrayStatefulSetExists) {
      if (info.postgresStatefulSetExists && !builtinPg) info.releaseDatabase = "dedicated";
      else if (builtinPg && !info.postgresStatefulSetExists) info.releaseDatabase = "builtin";
      else info.releaseDatabase = "external";
    }
  }

  info.problems = xrayProblems(info);
  return info;
}

// ---------------------------------------------------------------------------------------------------------------------
// Job
// ---------------------------------------------------------------------------------------------------------------------

function newXrayJob(ns, target, chart, pullSecret, customValues, database, version, valkey, catalog) {
  const a = target.artifactory;
  const dbLabel =
    database.mode === "dedicated"
      ? `dedicated PostgreSQL ${database.version}`
      : database.mode === "existing"
        ? "existing database, unchanged"
        : "built-in PostgreSQL";
  const job = {
    id: crypto.randomUUID(),
    kind: "xray",
    namespace: ns,
    /** Requested Xray version (may be empty = chart default). */
    version,
    chart,
    pullSecret,
    database,
    customValues,
    /** "Enable Valkey" option: `{ enabled: true }` (the password is never stored on the job). */
    valkey,
    /** "Enable Catalog" option: `{ enabled: true, jfrogUrl }` (Artifactory's External IP). */
    catalog,
    jfrogUrl: a.jfrogUrl,
    /** True when a Xray Helm release already exists (Helm treats the run as an upgrade). */
    upgrade: Boolean(target.release),
    builtinUpgrade: null,
    status: "running",
    steps: [
      {
        id: "repo",
        label:
          chart.mode === "repo"
            ? `Chart repository: configured Helm repo "${chart.repoName}"`
            : `Chart repository: ${CHART_REPO_URL} (username ${chart.username})`,
        status: "pending",
        detail: "",
      },
      ...(customValues
        ? [{ id: "values", label: `Validate custom values (${customValues.name}, ${customValues.lines} lines)`, status: "pending", detail: "" }]
        : []),
      {
        id: "artifactory",
        label: `Running Artifactory${a.version ? ` ${a.version}` : ""} in ${ns} — Xray will connect to ${a.jfrogUrl}`,
        status: "pending",
        detail: "",
      },
      { id: "keys", label: `Existing master key (${MASTER_KEY_SECRET}) and join key (${JOIN_KEY_SECRET}) secrets`, status: "pending", detail: "" },
      { id: "pullsecret", label: `Image pull secret ${pullSecret.name} (${IMAGE_REGISTRY})`, status: "pending", detail: "" },
      ...(database.mode === "dedicated"
        ? [
            {
              id: "postgres",
              label: `Dedicated PostgreSQL ${database.version} (StatefulSet ${XRAY_PG_NAME}, ${database.storage}) — database ${XRAY_DB_NAME}, user ${XRAY_DB_USER}`,
              status: "pending",
              detail: "",
            },
            { id: "dbready", label: `PostgreSQL ready and ${XRAY_DB_USER} user can log in`, status: "pending", detail: "" },
          ]
        : []),
      {
        id: "helm",
        label: `Install Xray${version ? ` ${version}` : ""} (helm release ${XRAY_RELEASE_NAME}, ${dbLabel}${valkey?.enabled ? ", Valkey enabled" : ""}${catalog?.enabled ? ", catalog enabled" : ""}${customValues ? ", custom values" : ""})`,
        status: "pending",
        detail: "",
      },
    ],
    log: [],
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  return trackJob(job);
}

async function runXrayJob(
  job,
  target,
  { chartPassword, registryUsername, registryPassword, customValues, dbPassword, valkeyPassword = "", catalogDbPassword = "", registryNote = "", dbNote = "" }
) {
  const secrets = [chartPassword, registryPassword, dbPassword, valkeyPassword, catalogDbPassword].filter(Boolean);
  const clean = (s) => {
    let t = String(s);
    for (const v of secrets) t = t.split(v).join("********");
    return t;
  };
  const log = (line) => {
    for (const l of clean(line).split("\n")) {
      if (l.trim() === "") continue;
      job.log.push(l);
    }
    if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
  };
  const step = (id, status, detail = "") => {
    const s = job.steps.find((x) => x.id === id);
    if (s) {
      s.status = status;
      s.detail = detail;
    }
  };
  const ns = job.namespace;
  const a = target.artifactory;

  let current = "repo";
  /** @type {string|null} */
  let tmpDir = null;
  try {
    // 0. Chart repository access — verified first so nothing is created if auth/network is wrong.
    step("repo", "running");
    let helmEnv = process.env;
    let chartRef;
    if (job.chart.mode === "credentials" || customValues) {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "monitoring-ui-helm-"));
    }
    if (job.chart.mode === "repo") {
      chartRef = `${job.chart.repoName}/${XRAY_CHART_NAME}`;
      log(`$ helm repo update ${job.chart.repoName}`);
      const r = await exec("helm", ["repo", "update", job.chart.repoName], { timeoutMs: HELM_TIMEOUT_MS });
      if (r.code !== 0) throw new Error(`helm repo update failed: ${msg(r)}`);
    } else {
      // Isolated Helm config so credentials never touch the user's repositories.yaml (deleted in `finally`).
      helmEnv = {
        ...process.env,
        HELM_REPOSITORY_CONFIG: path.join(tmpDir, "repositories.yaml"),
        HELM_REPOSITORY_CACHE: path.join(tmpDir, "repository"),
        HELM_CACHE_HOME: path.join(tmpDir, "cache"),
      };
      chartRef = `${TEMP_REPO_NAME}/${XRAY_CHART_NAME}`;
      log(`$ helm repo add ${TEMP_REPO_NAME} ${CHART_REPO_URL} --username ${job.chart.username} --password-stdin`);
      const r = await exec(
        "helm",
        ["repo", "add", TEMP_REPO_NAME, CHART_REPO_URL, "--username", job.chart.username, "--password-stdin", "--pass-credentials-all"],
        { input: `${chartPassword}\n`, env: helmEnv, timeoutMs: HELM_TIMEOUT_MS }
      );
      if (r.code !== 0) throw new Error(`helm repo add failed (check username/password): ${msg(r)}`);
      log(r.out.trim());
    }
    const versionArgs = XRAY_CHART_VERSION ? ["--version", XRAY_CHART_VERSION] : [];
    log(`$ helm show chart ${chartRef}${XRAY_CHART_VERSION ? ` --version ${XRAY_CHART_VERSION}` : ""}`);
    const shown = await exec("helm", ["show", "chart", chartRef, ...versionArgs], { env: helmEnv, timeoutMs: HELM_TIMEOUT_MS });
    if (shown.code !== 0) throw new Error(`Cannot fetch chart ${chartRef}: ${msg(shown)}`);
    const chartVer = /^version:\s*(\S+)/m.exec(shown.out)?.[1];
    log(`Chart ${XRAY_CHART_NAME}${chartVer ? ` ${chartVer}` : ""} is accessible.`);
    step("repo", "done", chartVer ? `chart ${chartVer} accessible` : "chart accessible");

    // 0b. Optional custom values.yaml — render the chart locally so a bad file fails before anything is created.
    let valuesFile = null;
    if (customValues) {
      current = "values";
      step("values", "running");
      valuesFile = path.join(tmpDir, "custom-values.yaml");
      await fs.writeFile(valuesFile, customValues, { mode: 0o600 });
      log(`Using custom values file "${job.customValues.name}" (${job.customValues.lines} lines, ${job.customValues.bytes} bytes; content not logged).`);
      // NOTE: no --is-upgrade here — `helm template` cannot `lookup` the existing secrets of the bundled subcharts.
      const tplArgs = ["template", XRAY_RELEASE_NAME, chartRef, "--namespace", ns, ...xrayHelmArgs(job, valuesFile)];
      log(`$ helm template ${XRAY_RELEASE_NAME} ${chartRef} -n ${ns} -f - -f <custom values> …`);
      const t = await exec("helm", tplArgs, { timeoutMs: HELM_TIMEOUT_MS, env: helmEnv, input: xrayBaseValuesYaml(job, dbPassword, valkeyPassword, catalogDbPassword) });
      if (t.code !== 0) throw new Error(`Custom values are not valid for this chart: ${msg(t)}`);
      step("values", "done", "renders OK with the chart");
    }

    // 1. Running Artifactory (re-checked by the route right before this job started)
    current = "artifactory";
    step("artifactory", "running");
    log(
      `Artifactory ${a.version || "(version unknown)"} is running in ${ns} (${a.readyReplicas}/${a.replicas} ready).` +
        ` Xray will connect to ${a.jfrogUrl}` +
        (a.urlKind === "external" ? ` (External IP ${a.externalIp} of Service ${a.service}).` : ` (in-cluster address of Service ${a.service}; it has no External IP).`)
    );
    step("artifactory", "done", `${a.version || "running"} · ${a.jfrogUrl}`);

    // 2. master / join key secrets: never created or modified here.
    current = "keys";
    step("keys", "running");
    log(`Reusing Secrets ${MASTER_KEY_SECRET} and ${JOIN_KEY_SECRET} from ${ns} (not modified).`);
    step("keys", "exists", "reused — not modified");

    // 3. image pull secret for the authenticated registry
    current = "pullsecret";
    step("pullsecret", "running");
    if (registryNote) log(registryNote);
    const psName = job.pullSecret.name;
    if (target.pullSecretExists) {
      log(`Image pull secret ${psName} already exists in ${ns}; using it unchanged.`);
      if (target.pullSecretType && target.pullSecretType !== "kubernetes.io/dockerconfigjson") {
        log(`WARNING: ${psName} has type ${target.pullSecretType}, expected kubernetes.io/dockerconfigjson.`);
      } else if (target.pullSecretHasRegistry === false) {
        log(`WARNING: ${psName} has no credentials for ${IMAGE_REGISTRY}; image pulls may fail.`);
      }
      step("pullsecret", "exists", "already exists — not modified");
    } else {
      log(`$ kubectl create -f - (docker-registry Secret ${psName} for ${IMAGE_REGISTRY} in ${ns})`);
      const r = await exec("kubectl", ["create", "-f", "-"], {
        input: pullSecretManifest(ns, psName, registryUsername, registryPassword),
      });
      if (r.code === 0) {
        log(r.out.trim());
        step("pullsecret", "done", "created");
      } else if (/AlreadyExists/i.test(r.err)) {
        step("pullsecret", "exists", "already exists — not modified");
      } else {
        throw new Error(msg(r));
      }
    }

    if (job.builtinUpgrade) {
      log(
        job.builtinUpgrade.tag
          ? `Upgrading with the built-in PostgreSQL: keeping its current image tag (${job.builtinUpgrade.tag}) and setting databaseUpgradeReady: true, as the chart requires.`
          : `WARNING: could not read the running built-in PostgreSQL image tag (StatefulSet ${XRAY_BUILTIN_PG_NAME} not found); setting databaseUpgradeReady: true without pinning the tag.`
      );
    }

    // 4. Dedicated PostgreSQL (created and verified BEFORE Xray is installed)
    if (job.database.mode === "dedicated") {
      if (dbNote) log(dbNote);
      if (target.release && target.releaseDatabase !== "dedicated") {
        log(
          `WARNING: a Helm release named ${XRAY_RELEASE_NAME} already exists in this namespace. Switching it to a different database does NOT migrate existing data.`
        );
      }
      current = "postgres";
      step("postgres", "running");
      if (target.postgresStatefulSetExists) {
        log(`StatefulSet ${XRAY_PG_NAME} already exists in ${ns}; reusing it unchanged.`);
        step("postgres", "exists", "already exists — not modified");
      } else {
        const superuserPassword = crypto.randomBytes(24).toString("hex");
        secrets.push(superuserPassword);
        log(
          `$ kubectl create -f - (Secret ${XRAY_PG_SECRET}, Service ${XRAY_PG_NAME}, StatefulSet ${XRAY_PG_NAME}: ${POSTGRES_IMAGE}:${job.database.version}, ${job.database.storage})`
        );
        log(`Init SQL (runs once on the empty data directory):\n${XRAY_INIT_SQL_PREVIEW}`);
        const r = await exec("kubectl", ["create", "-f", "-"], {
          input: buildPostgresManifestList(XRAY_PG, ns, {
            version: job.database.version,
            storage: job.database.storage,
            password: dbPassword,
            superuserPassword,
          }),
        });
        if (r.code !== 0) throw new Error(msg(r));
        log(r.out.trim());
        step("postgres", "done", "created");
      }

      current = "dbready";
      step("dbready", "running");
      log(`$ kubectl rollout status statefulset/${XRAY_PG_NAME} -n ${ns} --timeout=${PG_READY_TIMEOUT_S}s`);
      const w = await exec("kubectl", ["rollout", "status", `statefulset/${XRAY_PG_NAME}`, "-n", ns, `--timeout=${PG_READY_TIMEOUT_S}s`], {
        timeoutMs: (PG_READY_TIMEOUT_S + 30) * 1000,
      });
      if (w.code !== 0) {
        const pods = await exec("kubectl", ["get", "pods", "-n", ns, "-l", `app=${XRAY_PG_NAME}`, "-o", "wide"]);
        log(pods.out.trim() || pods.err.trim());
        throw new Error(`PostgreSQL did not become ready: ${msg(w)} (check the pod events / PVC for ${XRAY_PG_NAME}-0 in ${ns})`);
      }
      log(w.out.trim());

      // Prove the Xray login works (also catches a wrong password when an existing server is reused).
      // The password is sent on stdin, not in the command line.
      log(`Checking login: psql -U ${XRAY_DB_USER} -d ${XRAY_DB_NAME} on ${XRAY_PG_NAME}-0`);
      let lastErr = "";
      let ok = false;
      for (let i = 0; i < 10 && !ok; i++) {
        const v = await exec(
          "kubectl",
          [
            "exec",
            "-i",
            `${XRAY_PG_NAME}-0`,
            "-n",
            ns,
            "--",
            "sh",
            "-c",
            // The official image trusts 127.0.0.1 without a password, so connect via the pod IP to really test the login.
            'IFS= read -r PGPASSWORD; export PGPASSWORD; H=$(hostname -i | cut -d" " -f1); psql -h "$H" -U ' +
              XRAY_DB_USER +
              " -d " +
              XRAY_DB_NAME +
              ' -tAc "select 1"',
          ],
          { input: `${dbPassword}\n` }
        );
        if (v.code === 0 && v.out.trim() === "1") ok = true;
        else {
          lastErr = msg(v);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      if (!ok) {
        throw new Error(
          `Cannot log in to database ${XRAY_DB_NAME} as ${XRAY_DB_USER}: ${lastErr}. ` +
            `If PostgreSQL already existed, the password you entered must match the existing ${XRAY_DB_USER} user's password.`
        );
      }
      log(`Login OK — Xray will use ${XRAY_DB_URL}`);
      step("dbready", "done", `${XRAY_DB_USER}@${XRAY_DB_NAME} reachable`);
    }

    // 5. Xray via Helm
    current = "helm";
    step("helm", "running");
    // On an existing release keep what it was installed with (resources, replicas, earlier custom values, …) and layer
    // only this run's values on top — otherwise Helm would reset every earlier customisation to the chart defaults.
    const args = [
      "upgrade",
      "--install",
      XRAY_RELEASE_NAME,
      chartRef,
      "--namespace",
      ns,
      ...(job.upgrade ? ["--reset-then-reuse-values"] : []),
      ...xrayHelmArgs(job, valuesFile),
    ];
    const valuesYaml = xrayBaseValuesYaml(job, dbPassword, valkeyPassword, catalogDbPassword);
    log(`$ helm ${args.join(" ").replace(valuesFile || "\u0000", "<custom values>")}   # first -f (stdin):\n${valuesYaml}`);
    const r = await exec("helm", args, { timeoutMs: HELM_TIMEOUT_MS, env: helmEnv, input: valuesYaml });
    if (r.code !== 0) throw new Error(msg(r));
    log(r.out.trim());
    step(
      "helm",
      "done",
      target.release ? "release upgraded — pods are rolling out" : "release installed — pods are starting (this can take several minutes)"
    );

    job.status = "succeeded";
  } catch (e) {
    const m = clean(String(e.message || e));
    log(`ERROR: ${m}`);
    step(current, "failed", m.split("\n")[0].slice(0, 300));
    job.error = m;
    job.status = "failed";
  } finally {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    job.finishedAt = Date.now();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------------------

export function registerXrayRoutes(app) {
  app.get("/api/provision/xray/config", async (_req, res) => {
    let helmRepos = [];
    const errors = [];
    try {
      helmRepos = await listHelmRepos();
    } catch (e) {
      errors.push(`helm repo list: ${String(e.message || e)}`);
    }
    res.json({
      enabled: PROVISION_ENABLED,
      errors,
      helmRepos,
      defaultHelmRepo: (helmRepos.find((r) => r.name === DEFAULT_HELM_REPO) || helmRepos.find((r) => /jfrog/i.test(r.url)))?.name ?? null,
      releaseName: XRAY_RELEASE_NAME,
      chartVersion: XRAY_CHART_VERSION || null,
      masterKeySecretName: MASTER_KEY_SECRET,
      joinKeySecretName: JOIN_KEY_SECRET,
      imageRegistry: IMAGE_REGISTRY,
      defaultPullSecretName: DEFAULT_PULL_SECRET,
      postgres: {
        majors: PG_MAJORS,
        defaultVersion: DEFAULT_PG_VERSION,
        defaultStorage: DEFAULT_PG_STORAGE,
        image: POSTGRES_IMAGE,
        serviceName: XRAY_PG_NAME,
        secretName: XRAY_PG_SECRET,
        database: XRAY_DB_NAME,
        user: XRAY_DB_USER,
        databaseUrl: XRAY_DB_URL,
        initSqlPreview: XRAY_INIT_SQL_PREVIEW,
      },
    });
  });

  app.get("/api/provision/xray/preflight", async (req, res) => {
    const ns = String(req.query.namespace || "");
    const bad = checkNamespace(ns);
    if (bad) return res.status(400).json({ error: bad });
    const pullSecret = String(req.query.pullSecret || DEFAULT_PULL_SECRET);
    if (!(pullSecret.length <= 253 && SECRET_NAME_RE.test(pullSecret))) {
      return res.status(400).json({ error: "Invalid pull secret name" });
    }
    try {
      res.json(await inspectXrayTarget(ns, pullSecret));
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.post("/api/provision/xray", sameOriginOnly, async (req, res) => {
    if (!PROVISION_ENABLED) {
      return res.status(403).json({ error: "Provisioning is disabled (PROVISION_ENABLED=false)" });
    }
    const ns = String(req.body?.namespace ?? "").trim();
    const bad = checkNamespace(ns);
    if (bad) return res.status(400).json({ error: bad });

    // Optional: blank = the chart's default Xray version.
    const version = String(req.body?.version ?? "").trim();
    if (version && (!VERSION_RE.test(version) || version.length > 40)) {
      return res.status(400).json({ error: "Invalid Xray version (expected e.g. 3.156.37)" });
    }

    // Chart source: a Helm repo already configured on this machine, or a username/password for the upstream.
    const chartSource = String(req.body?.chartSource ?? "repo");
    let chart;
    let chartPassword = "";
    if (chartSource === "repo") {
      const repoName = String(req.body?.helmRepo ?? "").trim();
      if (!REPO_NAME_RE.test(repoName)) return res.status(400).json({ error: "Invalid Helm repo name" });
      let repos;
      try {
        repos = await listHelmRepos();
      } catch (e) {
        return res.status(500).json({ error: String(e.message || e) });
      }
      if (!repos.some((r) => r.name === repoName)) {
        return res.status(400).json({ error: `Helm repo "${repoName}" is not configured (see \`helm repo list\`)` });
      }
      chart = { mode: "repo", repoName };
    } else if (chartSource === "credentials") {
      const username = String(req.body?.chartUsername ?? "").trim();
      chartPassword = String(req.body?.chartPassword ?? "");
      if (!username || username.length > 256 || /[\r\n]/.test(username)) {
        return res.status(400).json({ error: "Chart repository username is required" });
      }
      if (!chartPassword || chartPassword.length > 4096 || /[\r\n]/.test(chartPassword)) {
        return res.status(400).json({ error: "Chart repository password/token is required" });
      }
      chart = { mode: "credentials", username };
    } else {
      return res.status(400).json({ error: "Invalid chartSource (repo | credentials)" });
    }

    const pullSecretName = String(req.body?.pullSecretName ?? DEFAULT_PULL_SECRET).trim();
    if (!(pullSecretName.length <= 253 && SECRET_NAME_RE.test(pullSecretName))) {
      return res.status(400).json({ error: "Invalid image pull secret name" });
    }

    // Optional custom values.yaml (merged on top of the registry values, below the dialog's own --set options).
    let customValues = "";
    let customValuesMeta = null;
    if (req.body?.customValues != null && String(req.body.customValues).trim() !== "") {
      customValues = String(req.body.customValues);
      if (Buffer.byteLength(customValues, "utf8") > MAX_CUSTOM_VALUES_BYTES) {
        return res.status(400).json({ error: `Custom values file is too large (max ${MAX_CUSTOM_VALUES_BYTES / 1024} KB)` });
      }
      if (customValues.includes("\u0000")) {
        return res.status(400).json({ error: "Custom values file contains invalid characters" });
      }
      if (!customValues.endsWith("\n")) customValues += "\n";
      const rawName = String(req.body?.customValuesName ?? "values.yaml").replace(/[^\w.\- ]/g, "_").slice(0, 80);
      customValuesMeta = {
        name: rawName || "values.yaml",
        lines: customValues.split("\n").length - 1,
        bytes: Buffer.byteLength(customValues, "utf8"),
      };
    }

    // Database: the chart's built-in PostgreSQL (default) or a dedicated PostgreSQL deployed first.
    const dbMode = String(req.body?.dbMode ?? "builtin");
    if (!["builtin", "dedicated", "existing"].includes(dbMode)) {
      return res.status(400).json({ error: "Invalid dbMode (builtin | dedicated | existing)" });
    }
    let database = { mode: dbMode };
    let dbPassword = "";
    if (dbMode === "dedicated") {
      const dbVersion = String(req.body?.dbVersion ?? DEFAULT_PG_VERSION).trim();
      const dbStorage = String(req.body?.dbStorage ?? DEFAULT_PG_STORAGE).trim();
      dbPassword = String(req.body?.dbPassword ?? "");
      // A blank password is allowed when a dedicated PostgreSQL already exists (the stored one is reused; see below).
      const dbErr = checkPgVersion(dbVersion) || checkPgStorage(dbStorage) || (dbPassword ? checkDbPassword(dbPassword) : null);
      if (dbErr) return res.status(400).json({ error: dbErr });
      database = { mode: dbMode, version: dbVersion, storage: dbStorage };
    }

    // Optional Valkey: `valkey.enabled`, `global.valkey.password` and `valkeyPvcResizeAcknowledged` are added to the values.
    const valkeyEnabled = req.body?.valkeyEnabled === true;
    const valkeyPassword = valkeyEnabled ? String(req.body?.valkeyPassword ?? "") : "";
    if (valkeyEnabled) {
      const vErr = checkValkeyPassword(valkeyPassword);
      if (vErr) return res.status(400).json({ error: vErr });
    }
    const valkey = valkeyEnabled ? { enabled: true } : null;

    const catalogEnabled = req.body?.catalogEnabled === true;

    const registryUsername = String(req.body?.registryUsername ?? "").trim();
    const registryPassword = String(req.body?.registryPassword ?? "");

    // One job per namespace at a time, across Artifactory and Xray.
    const busy = runningJobIn(ns);
    if (busy) {
      return res.status(409).json({ error: `A provisioning job for namespace ${ns} is already running`, id: busy.id });
    }

    let target;
    try {
      target = await inspectXrayTarget(ns, pullSecretName);
    } catch (e) {
      return res.status(500).json({ error: String(e.message || e) });
    }
    if (!target.context) return res.status(500).json({ error: target.errors.join("; ") || "kubectl context unavailable" });
    if (!target.helmVersion) return res.status(500).json({ error: target.errors.join("; ") || "helm unavailable" });
    if (target.errors.length) return res.status(500).json({ error: target.errors.join("; ") });

    // The mandatory part of the flow: a running Artifactory (and its keys) must already be in the namespace.
    if (target.problems.length) return res.status(409).json({ error: target.problems[0] });

    if (valkey && target.valkey?.found) {
      const names = [...target.valkey.statefulSets.map((s) => s.name), ...target.valkey.services].join(", ");
      return res.status(409).json({
        error: `Valkey is already ${target.valkey.running ? "running" : "present"} in ${ns} (${names}), so it cannot be enabled again. Untick "Enable Valkey" — the existing Valkey is left unchanged.`,
      });
    }

    // Optional catalog: `catalog.enabled`, `catalog.jfrogUrl` (Artifactory's External IP) and `catalog.cache.enabled`.
    let catalog = null;
    let catalogDbPassword = "";
    if (catalogEnabled) {
      if (target.artifactory.urlKind !== "external" || !target.artifactory.jfrogUrl) {
        return res.status(409).json({
          error: `Enable Catalog needs Artifactory's External IP, and the Artifactory nginx Service in ${ns} has none yet. Wait until its External IP is assigned, then try again.`,
        });
      }
      // The catalog database is created in the chart's bundled PostgreSQL only.
      if (database.mode !== "builtin" || (target.releaseDatabase && target.releaseDatabase !== "builtin")) {
        return res.status(409).json({
          error: "Enable Catalog works with the chart's built-in PostgreSQL only; this Xray uses a different database.",
        });
      }
      const existingPg = target.releaseDatabase === "builtin";
      if (existingPg) {
        // The catalog must use the password the bundled PostgreSQL already has.
        catalogDbPassword = (await readBuiltinPostgresPassword(ns)) || "";
        if (!catalogDbPassword) {
          return res.status(409).json({
            error: `Enable Catalog needs the built-in PostgreSQL password, but Secret ${XRAY_BUILTIN_PG_NAME} (key "password") in ${ns} could not be read.`,
          });
        }
      } else {
        catalogDbPassword = crypto.randomBytes(18).toString("hex"); // first install: choose it, and pin it on PostgreSQL too
      }
      catalog = { enabled: true, jfrogUrl: target.artifactory.jfrogUrl, pinPostgresPassword: !existingPg };
    }

    if (
      database.mode === "dedicated" &&
      !target.postgresStatefulSetExists &&
      (target.postgresServiceExists || target.postgresSecretExists)
    ) {
      return res.status(409).json({
        error:
          `Namespace ${ns} already has a Service "${XRAY_PG_NAME}" or Secret "${XRAY_PG_SECRET}" but no StatefulSet "${XRAY_PG_NAME}". ` +
          "Remove or rename them first, or choose the built-in database.",
      });
    }

    // The database of a Xray that is already in the namespace can't be changed by re-provisioning: switching it would
    // break the running service (built-in <-> dedicated) or point it at a new, empty database.
    if (target.releaseDatabase && database.mode !== (target.releaseDatabase === "external" ? "existing" : target.releaseDatabase)) {
      const have =
        target.releaseDatabase === "dedicated"
          ? `a dedicated PostgreSQL ("${XRAY_PG_NAME}")`
          : target.releaseDatabase === "builtin"
            ? `the chart's built-in PostgreSQL ("${XRAY_BUILTIN_PG_NAME}")`
            : "a database that is not managed by this tool";
      return res.status(409).json({
        error:
          `Xray is already running in ${ns} with ${have}. Its database cannot be changed here ` +
          `(it would break or lose the running service's data); it is kept as it is. ` +
          (target.releaseDatabase === "external"
            ? "Leave the database option on \"Existing database\" or provision into another namespace."
            : `Select "${target.releaseDatabase === "dedicated" ? "Dedicated" : "Built-in"}" or provision into another namespace.`),
      });
    }
    if (!target.releaseDatabase && database.mode === "existing") {
      return res.status(409).json({ error: `There is no Xray in ${ns} yet, so there is no existing database to keep. Choose Built-in or Dedicated.` });
    }

    // Built-in database on an existing release: keep the running PostgreSQL version and confirm the upgrade.
    let builtinUpgrade = null;
    if (database.mode === "builtin" && target.release) {
      builtinUpgrade = { tag: target.builtinPostgresImageTag || null };
    }

    let dbNote = "";
    if (database.mode === "dedicated" && !dbPassword) {
      if (target.postgresStatefulSetExists && target.postgresSecretExists) {
        dbPassword = (await readDedicatedDbPassword(ns, XRAY_PG_SECRET, XRAY_PG.initKey)) || "";
        if (dbPassword) dbNote = `Reusing the ${XRAY_DB_USER} database password stored in Secret ${XRAY_PG_SECRET}.`;
      }
      if (!dbPassword) {
        return res.status(400).json({
          error: target.postgresStatefulSetExists
            ? `Enter the password of the existing "${XRAY_DB_USER}" database user (it could not be read from Secret ${XRAY_PG_SECRET}).`
            : "Database password must be 8–128 characters",
        });
      }
    }

    // Custom values may only ADD keys to an existing release: refuse keys the deployed release already sets.
    if (customValues && target.release) {
      let clashes;
      try {
        clashes = await customKeysAlreadyDeployed(ns, target.release.revision, customValues, XRAY_RELEASE_NAME);
      } catch (e) {
        return res.status(400).json({ error: `Custom values check failed: ${String(e.message || e)}` });
      }
      if (clashes.length) {
        const shown = clashes.slice(0, 15).join(", ");
        const more = clashes.length > 15 ? ` … and ${clashes.length - 15} more` : "";
        return res.status(409).json({
          error:
            `Custom values already exist in the deployed Helm release "${XRAY_RELEASE_NAME}" in ${ns}: ${shown}${more}. ` +
            "Remove them from the file — only keys that are not already set can be added.",
        });
      }
    }

    if (!target.pullSecretExists) {
      const okUser = registryUsername && registryUsername.length <= 256 && !/[\r\n]/.test(registryUsername);
      const okPass = registryPassword && registryPassword.length <= 4096 && !/[\r\n]/.test(registryPassword);
      if (!okUser || !okPass) {
        return res.status(400).json({
          error: `Image pull secret ${pullSecretName} does not exist in ${ns}: registry username and password are required to create it`,
        });
      }
    }

    // Verify the registry credentials BEFORE changing anything — a bad login only shows up much later as ImagePullBackOff.
    let registryNote = "";
    {
      let creds = null;
      let what;
      if (!target.pullSecretExists) {
        creds = { username: registryUsername, password: registryPassword };
        what = "The registry credentials you entered";
      } else if (target.pullSecretHasRegistry) {
        creds = await readPullSecretCreds(ns, pullSecretName);
        what = `The credentials in the existing pull secret ${pullSecretName}`;
      }
      if (creds) {
        const chk = await checkRegistryLogin(creds.username, creds.password, { host: IMAGE_REGISTRY });
        if (chk.result === "invalid" || chk.result === "forbidden") {
          return res.status(400).json({
            error:
              `${what} do not work: ${chk.message}.` +
              (target.pullSecretExists
                ? ` Delete the secret (kubectl delete secret ${pullSecretName} -n ${ns}) or pick another secret name so it can be recreated with valid credentials.`
                : ""),
          });
        }
        if (chk.result === "unreachable") {
          registryNote = `WARNING: registry login not verified — ${chk.message}. Continuing.`;
        }
      }
    }

    const job = newXrayJob(ns, target, chart, { name: pullSecretName }, customValuesMeta, database, version, valkey, catalog);
    job.builtinUpgrade = builtinUpgrade;
    // Fire and forget; the client polls /api/provision/jobs/:id.
    runXrayJob(job, target, {
      chartPassword,
      registryUsername: target.pullSecretExists ? "" : registryUsername,
      registryPassword: target.pullSecretExists ? "" : registryPassword,
      customValues,
      dbPassword,
      valkeyPassword,
      catalogDbPassword,
      registryNote,
      dbNote,
    }).catch((e) => {
      job.status = "failed";
      job.error = String(e.message || e);
      job.finishedAt = Date.now();
    });
    res.status(202).json({ id: job.id, context: target.context });
  });
}
