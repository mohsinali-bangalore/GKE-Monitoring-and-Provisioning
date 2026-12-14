/**
 * Dedicated PostgreSQL for Artifactory and Xray: validation, manifests and Helm values.
 * Each product has its own profile (names, database, role, init SQL) over one shared manifest builder; the
 * Artifactory description below applies to Xray with its own names (see the XRAY_* exports further down).
 *
 * "Dedicated" = a standalone PostgreSQL StatefulSet + Service (named `postgresql`) deployed in the
 * same namespace *before* Artifactory, using the official Docker Hub image `postgres:<version>`.
 * The Artifactory role/database are created by an init script (first start of an empty data dir):
 *
 *   CREATE USER artifactory WITH PASSWORD '<password>';
 *   CREATE DATABASE artifactory WITH OWNER=artifactory ENCODING='UTF8';
 *   GRANT ALL PRIVILEGES ON DATABASE artifactory TO artifactory;
 */

/** Image repository for the dedicated server (override to use a mirror / private registry). */
export const POSTGRES_IMAGE = process.env.POSTGRES_IMAGE || "postgres";

/** Name of the StatefulSet and Service. Also the host in the JDBC URL. */
export const POSTGRES_NAME = "postgresql";
/** Secret holding the (random) superuser password and the init SQL. */
export const POSTGRES_SECRET = "postgresql-credentials";

export const DB_NAME = "artifactory";
export const DB_USER = "artifactory";

export const DEFAULT_PG_VERSION = "16";
export const DEFAULT_PG_STORAGE = "50Gi";
/** Majors offered in the UI. 18+ changed the image's data directory layout, so it is not supported here. */
export const PG_MAJORS = ["17", "16", "15", "14", "13"];

const PG_VERSION_RE = /^(13|14|15|16|17)(\.\d{1,2})?$/;
const STORAGE_RE = /^[1-9]\d{0,4}Gi$/;

/** @returns {string|null} error message, or null if valid */
export function checkPgVersion(v) {
  return PG_VERSION_RE.test(String(v)) ? null : `Invalid PostgreSQL version (use ${PG_MAJORS.join(", ")}, optionally with a minor like 16.4)`;
}

export function checkPgStorage(v) {
  return STORAGE_RE.test(String(v)) ? null : "Invalid storage size (e.g. 50Gi)";
}

export function checkDbPassword(p) {
  const s = String(p ?? "");
  if (s.length < 8 || s.length > 128) return "Database password must be 8–128 characters";
  if (/[\r\n\0]/.test(s)) return "Database password must not contain line breaks";
  return null;
}

/** SQL string literal: double any single quote (standard_conforming_strings is on by default). */
function sqlLiteral(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

export function initSql(password) {
  return [
    `CREATE USER ${DB_USER} WITH PASSWORD ${sqlLiteral(password)};`,
    `CREATE DATABASE ${DB_NAME} WITH OWNER=${DB_USER} ENCODING='UTF8';`,
    `GRANT ALL PRIVILEGES ON DATABASE ${DB_NAME} TO ${DB_USER};`,
    "",
  ].join("\n");
}

/** Same SQL with the password masked, for display in the UI / logs. */
export const INIT_SQL_PREVIEW = initSql("********");

/**
 * Describes one dedicated PostgreSQL (names, database, role, init script) so Artifactory and Xray can each get their own.
 * @typedef {{ name: string, secret: string, db: string, user: string, initKey: string, initFile: string,
 *   maxConnections: number, initSql: (password: string) => string }} PgProfile
 */

/** @type {PgProfile} */
export const ARTIFACTORY_PG = {
  name: POSTGRES_NAME,
  secret: POSTGRES_SECRET,
  db: DB_NAME,
  user: DB_USER,
  initKey: "init-artifactory.sql",
  initFile: "10-artifactory.sql",
  // Artifactory opens up to ~80 pooled connections; the image default (100) is tight.
  maxConnections: 300,
  initSql,
};

/**
 * `kind: List` of Secret + Service + StatefulSet, for `kubectl create -f -` (credentials stay off argv).
 * @param {PgProfile} profile
 * @param {string} ns
 * @param {{ version: string, storage: string, password: string, superuserPassword: string }} o
 */
export function buildPostgresManifestList(profile, ns, { version, storage, password, superuserPassword }) {
  const NAME = profile.name;
  const SECRET = profile.secret;
  const labels = { app: NAME, "app.kubernetes.io/managed-by": "gke-monitoring-ui" };
  const probe = { exec: { command: ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"] } };
  return JSON.stringify({
    apiVersion: "v1",
    kind: "List",
    items: [
      {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: SECRET, namespace: ns, labels },
        type: "Opaque",
        stringData: { "postgres-password": superuserPassword, [profile.initKey]: profile.initSql(password) },
      },
      {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: NAME, namespace: ns, labels },
        spec: {
          type: "ClusterIP",
          selector: { app: NAME },
          ports: [{ name: "postgresql", port: 5432, targetPort: "postgresql" }],
        },
      },
      {
        apiVersion: "apps/v1",
        kind: "StatefulSet",
        metadata: { name: NAME, namespace: ns, labels },
        spec: {
          serviceName: NAME,
          replicas: 1,
          selector: { matchLabels: { app: NAME } },
          template: {
            metadata: { labels: { app: NAME } },
            spec: {
              containers: [
                {
                  name: NAME,
                  image: `${POSTGRES_IMAGE}:${version}`,
                  args: ["-c", `max_connections=${profile.maxConnections}`],
                  ports: [{ name: "postgresql", containerPort: 5432 }],
                  env: [
                    {
                      name: "POSTGRES_PASSWORD",
                      valueFrom: { secretKeyRef: { name: SECRET, key: "postgres-password" } },
                    },
                    // Sub-directory avoids the `lost+found` problem on freshly formatted volumes.
                    { name: "PGDATA", value: "/var/lib/postgresql/data/pgdata" },
                  ],
                  volumeMounts: [
                    { name: "data", mountPath: "/var/lib/postgresql/data" },
                    { name: "initdb", mountPath: "/docker-entrypoint-initdb.d", readOnly: true },
                  ],
                  // TCP (127.0.0.1) on purpose: during first-time init the image runs a temporary
                  // server that only listens on the unix socket, so this turns ready only after init.
                  readinessProbe: { ...probe, initialDelaySeconds: 5, periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 12 },
                  livenessProbe: { ...probe, initialDelaySeconds: 60, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6 },
                  resources: { requests: { cpu: "250m", memory: "512Mi" } },
                },
              ],
              volumes: [
                {
                  name: "initdb",
                  secret: { secretName: SECRET, items: [{ key: profile.initKey, path: profile.initFile }] },
                },
              ],
            },
          },
          volumeClaimTemplates: [
            {
              metadata: { name: "data" },
              spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage } } },
            },
          ],
        },
      },
    ],
  });
}

/**
 * Artifactory's dedicated PostgreSQL manifests.
 * @param {string} ns
 * @param {{ version: string, storage: string, password: string, superuserPassword: string }} o
 */
export function postgresManifestList(ns, o) {
  return buildPostgresManifestList(ARTIFACTORY_PG, ns, o);
}

// ---------------------------------------------------------------------------------------------------------------------
// Xray's dedicated PostgreSQL (separate server, so it never collides with Artifactory's `postgresql`, nor with the
// `<release>-postgresql` that the Xray chart's own bundled database would create).
// ---------------------------------------------------------------------------------------------------------------------

/** Xray's database/role (matches the chart's bundled defaults: user xray, database xraydb). */
export const XRAY_DB_NAME = "xraydb";
export const XRAY_DB_USER = "xray";
/** StatefulSet + Service name (also the host in Xray's database URL) and the Secret with its init SQL. */
export const XRAY_PG_NAME = "xray-db";
export const XRAY_PG_SECRET = "xray-db-credentials";

export function xrayInitSql(password) {
  return [
    `CREATE USER ${XRAY_DB_USER} WITH PASSWORD ${sqlLiteral(password)};`,
    `CREATE DATABASE ${XRAY_DB_NAME} WITH OWNER=${XRAY_DB_USER} ENCODING='UTF8' lc_collate='en_US.utf8' lc_ctype='en_US.utf8' template=template0;`,
    `GRANT ALL PRIVILEGES ON DATABASE ${XRAY_DB_NAME} TO ${XRAY_DB_USER};`,
    "",
  ].join("\n");
}

export const XRAY_INIT_SQL_PREVIEW = xrayInitSql("********");

/** @type {PgProfile} */
export const XRAY_PG = {
  name: XRAY_PG_NAME,
  secret: XRAY_PG_SECRET,
  db: XRAY_DB_NAME,
  user: XRAY_DB_USER,
  initKey: "init-xray.sql",
  initFile: "10-xray.sql",
  // The chart's bundled PostgreSQL uses 1500 (many Xray services keep pools open).
  maxConnections: 1500,
  initSql: xrayInitSql,
};

/** Xray's database URL (same namespace → plain service name). */
export const XRAY_DB_URL = `postgres://${XRAY_PG_NAME}:5432/${XRAY_DB_NAME}?sslmode=disable`;

/** Extra Helm values (YAML lines) that point Xray at the dedicated database and turn the bundled one off. */
export function xrayDedicatedDbValuesLines(password) {
  return [
    "postgresql:",
    "  enabled: false",
    "database:",
    `  url: ${JSON.stringify(XRAY_DB_URL)}`,
    `  user: ${XRAY_DB_USER}`,
    `  password: ${JSON.stringify(password)}`,
  ];
}

/** JDBC URL for the dedicated server (same namespace → plain service name). */
export const JDBC_URL = `jdbc:postgresql://${POSTGRES_NAME}:5432/${DB_NAME}`;

/** Extra Helm values (YAML lines) that point Artifactory at the dedicated database. */
export function dedicatedDbValuesLines(password) {
  return [
    "postgresql:",
    "  enabled: false",
    "database:",
    "  allowNonPostgresql: false",
    "  type: postgresql",
    "  driver: org.postgresql.Driver",
    `  url: ${JSON.stringify(JDBC_URL)}`,
    `  user: ${DB_USER}`,
    `  password: ${JSON.stringify(password)}`, // JSON string == valid double-quoted YAML scalar
  ];
}
