# GKE Monitoring & Provisioning

A lightweight web dashboard for **Google Kubernetes Engine (GKE)** and any cluster reachable via `kubectl`. It polls the API server on a schedule, keeps recent samples **in memory**, and renders live **CPU / memory** charts plus namespace-scoped **kubectl** views—without installing Prometheus or a metrics stack beyond what you already use for `kubectl top`.

**Repository:** [mohsinali-bangalore/GKE-Monitoring-and-Provisioning](https://github.com/mohsinali-bangalore/GKE-Monitoring-and-Provisioning)

---

## What it does

| Area | Data source | UI |
|------|-------------|-----|
| **Nodes** | `kubectl top nodes` (+ allocatable % from `kubectl get nodes` when `%` columns are missing) | CPU & memory line charts |
| **Pods** | `kubectl top pods -n <ns>` | CPU & memory line charts |
| **Pod list** | `kubectl get pods -n <ns> -o json` | Wide pod table |
| **Services** | `kubectl get svc -n <ns>` | Copyable table above pod list |
| **Namespaces** | `kubectl get namespaces` | Dropdown selector |
| **Pod actions** | `kubectl describe`, `logs`, `delete` | Row menu (describe / logs / delete) |

Charts use [Chart.js](https://www.chartjs.org/) (loaded from CDN). History exists **only while the Node.js server is running**—restarts clear in-memory series.

---

## Prerequisites

1. **Node.js** 18 or newer  
2. **`kubectl`** installed and on your `PATH`  
3. A valid **kubeconfig** pointing at your cluster (same context you use for day-to-day work)  
4. **Metrics Server** (or equivalent) so these commands work:

   ```bash
   kubectl top nodes
   kubectl top pods -n <namespace>
   ```

5. **RBAC**: your user/service account needs read access for top/get/describe/logs, and **delete** if you use “Delete pod” in the UI.

Verify locally:

```bash
kubectl cluster-info
kubectl top nodes
kubectl get namespaces
```

---

## Quick start

```bash
git clone https://github.com/mohsinali-bangalore/GKE-Monitoring-and-Provisioning.git
cd GKE-Monitoring-and-Provisioning

npm install
npm start
```

Open **http://127.0.0.1:3847** (default port).

Run it in the background (detached from the terminal, survives closing the shell):

```bash
npm run start:bg     # start; prints the pid
npm run status       # running? (exit 1 if not)
npm run stop         # stop it
npm run restart      # stop, then start
```

To get short shell commands for these, run `./setup-aliases.zsh` once: it adds `startGke`, `stopGke`, `restartGke` and `statusGke` to your `~/.zshrc` (as one marked block, so re-running updates it instead of duplicating; a backup is saved first, and `./setup-aliases.zsh --uninstall` removes them). Open a new terminal afterwards.

Output goes to `logs/server.log` and the pid to `logs/server.pid` (both git-ignored). Starting again while it is already running does nothing. If the port is already taken (for example by a server started with `npm start` in another terminal), `start:bg` refuses to start and says which port is busy. It only reports success once the server answers on its port. `PORT` and the other environment variables work the same way, e.g. `PORT=8080 npm run start:bg`.

Development with auto-restart on file changes:

```bash
npm run dev
```

---

## Configuration

Environment variables (all optional):

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3847` | HTTP listen port |
| `POLL_MS` | `15000` (15s) | Initial poll interval (rounded to a **multiple of 5 seconds**, minimum **5s**, maximum **5m**) |
| `MAX_SAMPLES` | `2000` | Max time-series points kept per series in memory |
| `DEFAULT_NAMESPACE` | `default` | Namespace used until you pick another in the UI |
| `GKE_CREDS_DIR` | `~/.gkeCreds` | Folder holding `gkeCreds.json` (see [Logging in](#logging-in)) |
| `KUBECTL_LOGS_MAX_REQUESTS_ALL` | `64` | When streaming **all** container logs, passed to `kubectl logs --max-log-requests` (valid range: 6–256) |

Example:

```bash
export DEFAULT_NAMESPACE=my-app
export POLL_MS=10000
export PORT=8080
npm start
```

The server uses your current **`KUBECONFIG`** / default context—the same as running `kubectl` in your shell.

---

## Logging in

The whole UI and API sit behind a login page. Credentials are kept **locally on your Mac**, not in a central store.

- Every password field has an **eye button**: click it to show the password as plain text, click again to hide it. It always starts hidden.
- **Sign in** (first time): pick a username (3–32 letters, digits, `.`, `-`, `_`) and a password, type it twice, and the account is created. The password must be **8–128 characters with at least one uppercase letter and one special character** (anything that is not a letter, digit or space, e.g. `! @ # $ %`); a checklist under the field ticks off each rule as you type, and the server enforces the same rules. The rules apply to new accounts only; existing accounts keep logging in with the password they already have.
- **Log in** (existing users): username + password are checked against the local file.
- A user that is not in the file gets the banner **“User does not exists. Sign-In first...”**; a wrong password gets “Incorrect password.”
- **Log out** is in the dashboard header, next to the signed-in username.

**Where credentials live:** `~/.gkeCreds/gkeCreds.json` (hidden folder `0700`, file `0600`). Set `GKE_CREDS_DIR` to use another folder.

```json
{ "users": [ { "username": "mohsin", "password": { "algo": "scrypt", "salt": "…", "hash": "…" }, "createdAt": "…" } ] }
```

Passwords are stored as **salted scrypt hashes**, never as plain text, so the file is safe to leave on disk. To remove a user, delete their entry; to reset everything, delete the folder.

Sessions are held in server memory (12 h, `HttpOnly` + `SameSite=Strict` cookie), so **restarting the server logs everybody out**. After 5 wrong passwords for a user from one address, that user is locked for 60 seconds.

## Using the dashboard

### Namespace

1. Choose a namespace from the **dropdown** (populated from `kubectl get namespaces`).
2. **Status** and **Age** for the selected namespace appear beside the dropdown (same fields as `kubectl get ns`).
3. Click **Apply** to switch charts and tables to that namespace.

The dropdown list refreshes when you focus it and every 60 seconds; Status/Age update when the selection changes.

### Time range

Use **5m / 15m / 30m / 1h / 4h** to control the chart window. Legends for node/pod CPU and memory are ordered by **highest latest value** in that window.

### Polling frequency

Use **5s / 10s / 15s / 30s / 60s / 120s** to control how often the server runs `kubectl top` and related `get` commands. Values are always multiples of **5 seconds** (minimum **5s**). The status bar shows the active interval (e.g. `every 15s`). The UI refresh cycle matches the selected poll interval.

### Charts

- **Nodes — CPU / memory**: One line per node. Tooltips show millicores or MiB and **% of allocatable** when available.
- **Pods — CPU / memory**: Top pods in the namespace (by latest usage in the window).

**Filtering series:** click legend entries to pick which series to show. The first click shows only that series; each further click **adds** another (or removes it if already picked), so you can compare any combination. Removing the last pick, or **double-clicking the legend**, shows everything again. The pick survives refreshes, and a note in the chart corner shows how many series are shown.

Click the **chevron** on any panel to minimize it to its header (click again to expand; whether it stays minimized is part of your [saved layout](#your-profile-a-saved-layout-per-user), and data keeps updating while a panel is minimized). Click the **expand** icon on any panel for a larger view. Node chart legends show **truncated** names in the grid and **full** names when expanded.

### Rearranging panels

Every panel has a grip handle (⋮⋮) at the left of its header.

- **Drag** the handle onto another panel. A blue bar shows where it will land: left or right of a half-width panel, above or below a full-width one.
- **Keyboard:** focus a handle and press the arrow keys to move that panel one step earlier or later.
- Changes apply immediately, but are only kept once you save them to your profile (next section).

#### Your profile: saved layout and settings per user

Click your **username** in the header to open your profile. It keeps, per user:

- the **panel layout**: order, which panels are minimized, and which panels are shown at all (**Filter panels**, below)
- the **namespace** you are looking at
- the **polling frequency**
- the **time range** of the charts

**Save to profile** stores all of these in *your* profile. They are restored every time you log in, on any browser that reaches this server.

- **Filter panels** (in the same menu) has a checkbox for each of the six panels. Untick a panel to hide it from the dashboard and tick it again to bring it back. At least one panel always stays visible. Hidden panels keep collecting data in the background, so nothing is missing when you show them again. The choice is saved with **Save to profile** like the rest.
- A small amber dot on your username means you have **unsaved changes**. Reloading drops them and shows your saved profile again.
- **Revert to saved** undoes unsaved changes (layout and settings). **Reset panel layout to default** shows every panel in the original arrangement, none minimized (choose Save if you want to keep that).
- Each user has their own profile; one user's changes never affect another's. Until you save one, you get the defaults.
- The namespace and polling frequency are **server-wide** (the server polls one namespace at one interval), so restoring a profile switches them for the whole app, not just your tab. If a saved namespace is no longer accepted, the rest of the profile is still restored and the menu says what was skipped.

Profiles live in `~/.gkeCreds/gkeProfiles.json` (next to `gkeCreds.json`, file mode `0600`), keyed by lower-case username, so they never touch the password file. Layouts saved by earlier versions in the browser are not migrated; profiles saved with only a layout still load.

### Services

- **Services**: Full-width, **selectable** text (drag to copy) plus **Copy all** for the whole block. The **EXTERNAL-IP** of Artifactory/nginx services (name contains `artifactory` or `nginx`) is a link that opens `http://<external-ip>/ui/login` in a new tab; the text itself is unchanged, so selecting and copying still work.
- **Expose a service on localhost (port-forward)**: every service **name** is a link, except headless services (`CLUSTER-IP` `None`, e.g. `*-headless`) and ExternalName services, which have no cluster IP to forward to and stay plain text. Click a name (e.g. `xray-rabbitmq`) to open *Expose service*: pick one of the service's TCP ports (read from the `PORT(S)` column) and a local port (defaults to the service port, or +8000 for ports below 1024, so `80` suggests `8080`). The dialog previews the command, for example `kubectl port-forward svc/xray-rabbitmq 15672:15672 -n mdmohsina`; **Expose & open** runs it on the server, bound to `127.0.0.1` only, and opens `http://127.0.0.1:<local port>` in a new tab. Running forwards are listed under the services output (**Exposed services**) with **Open** and **Stop**; clicking the same service again reuses its forward. Notes: the forward is a child process of the server, so `127.0.0.1` reaches it only when the dashboard runs on your own machine; local ports below `1024` are refused; a service with only UDP ports cannot be forwarded; forwards end when you press **Stop**, when the pod behind them goes away, or when the server stops. Set `PORT_FORWARD_ENABLED=false` to turn the feature off and `PORT_FORWARD_MAX` (default `10`) to cap concurrent forwards.

### RabbitMQ Queues

Queue depths of the Xray RabbitMQ in the active namespace. The server reads them with `kubectl exec <rabbitmq pod> -c rabbitmq -n <ns> -- rabbitmqctl list_queues -p <vhost> name messages messages_ready messages_unacknowledged consumers --formatter json`, once per vhost (`rabbitmqctl list_vhosts`). Nothing is port-forwarded or exposed on localhost and no RabbitMQ password is needed (`rabbitmqctl` authenticates inside the pod). It needs RBAC for `pods/exec` (and `pods/list`).

- **Columns**: Queue, VHost, Messages, Ready, Unacked, Consumers. Click a header to sort (default: most messages first). Numbers above zero are highlighted, and a queue that has messages but **no consumers** shows its `0` consumers in red.
- **Controls**: a filter box (queue or vhost name), *Hide idle queues* (no messages and no consumers), a **Refresh** button and a one-line total (queues, messages, ready, unacked, consumers).
- **Refresh**: at the dashboard's **polling frequency** (5 s to 120 s, the same selector as the other panels) while the panel is visible (not hidden by *Filter panels*, not minimized, browser tab in the foreground), and when you switch namespace. The server caches a result for 2 s, so several open tabs cost one `kubectl exec` round-trip.
- **Which pod**: the first *Running* pod named `…rabbitmq-<n>` in the namespace (the Xray chart's StatefulSet; the queues are cluster-wide, so any node answers). With no such pod the panel says so; failures (for example missing `pods/exec` permission) are shown as an error. A vhost that fails is reported in the panel while the other vhosts are still listed.
- Like every panel it can be rearranged, minimized, enlarged and hidden, and it is part of your saved profile layout. Env vars: `RABBITMQ_CONTAINER` (default `rabbitmq`), `RABBITMQ_CACHE_MS` (default `2000`).

### Pod table

Columns match **`kubectl get pods -n <ns> -o wide`**: **Name**, **Ready**, **Status**, **Restarts** (including `N (11h ago)` when applicable), **Node**.

Click a pod row to open the menu:

| Action | Command | Notes |
|--------|---------|--------|
| **Describe pod** | `kubectl describe pod` | Modal with full describe output |
| **View containers** | `kubectl top pod <pod> --containers` (+ `kubectl get pod -o json`) | Panel with every container in the pod (main, init, sidecar, ephemeral): state, ready, restarts, **CPU**, **Memory**, image. Refreshes while open; containers without metrics show `—` |
| **View logs** | `kubectl logs -f` | Pick a container, or **All containers**; click **Stream logs** |
| **Export logs** | `kubectl exec … tar czf - … /opt/jfrog/<base>/var/log/` | **Artifactory & Xray pods only** (name starts with `artifactory` or `xray`); downloads `<base>Logs.tar.gz` |
| **Delete pod** | `kubectl delete pod` | Confirmation (**YES** / **NO**); shows “Pod delete request sent” and closes the dialog |

For logs:

- Choose one container from the dropdown (grouped: main / init / ephemeral), or check **All containers**.
- Large pods (e.g. JFrog) may need a higher `KUBECTL_LOGS_MAX_REQUESTS_ALL` when following all containers.

### Minimising a running provisioning

Provisioning (Artifactory or Xray) runs on the server, so you don't have to keep its dialog open. While a job runs, the dialog shows a **–** (Minimise) button, and **×**, **Esc** and the footer button (labelled **Minimise** while running) all minimise instead of closing. The dialog moves to a chip in the bottom-right corner that shows the current step (for example `mdmohsina · step 5/7 · Install Artifactory …`). Click the chip, or choose the same service again under **Provision JFrog Services…**, to bring the dialog back with its full steps and log. When the job finishes the chip turns into ✓ *provisioned* or ✗ *failed*; click it to see the result, or dismiss it with **×**. If you reload the page while a job is running, the chip comes back (the job id is kept in the browser's local storage); jobs are kept in the server's memory, so after a server restart the chip is dropped.

### Provision Artifactory

Click **Provision JFrog Services…** in the controls card and choose **JFrog Artifactory**. The dialog asks for:

| Field | Notes |
|-------|-------|
| **Namespace** | Created if missing; reused if it exists (`kube-*` is refused) |
| **Artifactory version** *(optional)* | A dropdown of the Artifactory versions in the selected Helm repo — the **APP VERSION** column of `helm search repo <repo>/artifactory -l`. Only the chart named exactly `<repo>/artifactory` is used (`artifactory-oss`, `-jcr`, `-ha`, … are ignored), release-style versions only, newest first. **No Artifactory running in the namespace:** every version is listed, plus *Latest* (blank = the chart's default image tags). **Artifactory already running:** the running version is preselected (read from the `artifactory` StatefulSet's image tag, labelled *running*) and only that version and newer are listed, so you can only upgrade. A downgrade is refused by the dialog and by the server (`409`). The chosen version sets `artifactory.image.tag` and `nginx.image.tag`; it does not change the chart version. The ↻ button runs `helm repo update` and reloads the list. With *credentials* as the chart source, or if the search fails, the dropdown is replaced by a text field (same upgrade-only rule) |
| **Master key** / **Join key** | Hex string of 32, 48 or 64 chars (**Generate** = `openssl rand -hex 32` equivalent). Only needed if the secret does not already exist |
| **Helm chart source** | **A configured Helm repo** (dropdown from `helm repo list`; `auth-jfrog` is preselected when present) or **username + password / identity token** for `https://charts.jfrog.io` |
| **Image pull secret** | Name (default `auth-releases`). If it already exists in the namespace it is reused untouched; otherwise enter a registry username & password (or tick "same as chart repository") and it is created as a `kubernetes.io/dockerconfigjson` secret for `releases-authenticated-docker.jfrog.io` (same result as `kubectl create secret docker-registry`) |
| **Registry login check** | Before anything is changed, the credentials (the ones you entered, or those stored in an existing pull secret) are verified against the registry using the same token flow the kubelet uses. A `401`/`403` stops the provision with a clear message instead of leaving pods in `ImagePullBackOff`; if the registry can't be reached from this server it only logs a warning. The **Test login** button runs the same check on demand |
| **Custom values.yaml** *(optional)* | Upload a file or paste YAML. Merged on top of the registry/pull-secret values; the dialog's own settings (version, key secrets, TLS) win on conflict. It is rendered with `helm template` first (a bad file fails before anything is created), kept only in a temp file, and never logged. **When the namespace already has a Helm release**, the file may only *add* keys: any key path (exact, e.g. `mc.enabled` or `nginx.service.annotations`) that the deployed release already sets — including the values this app applied itself — fails the provision before anything is changed. Only key paths are reported, never values |
| **PostgreSQL database** | **Built-in** (default): the Artifactory chart's own PostgreSQL. **If the namespace already has a release, the database type is locked to the one it runs on** (built-in ↔ dedicated switching is refused in the dialog and by the server). When the release already exists, the app reads the running PostgreSQL image tag from the `artifactory-postgresql` StatefulSet and sends `postgresql.image.tag: <that tag>` plus `databaseUpgradeReady: true` — the chart refuses built-in-database upgrades without both (and the pin stops an upgrade from silently moving your data to a newer PostgreSQL). **Dedicated**: a separate PostgreSQL deployed and verified *before* Artifactory — choose the **version** (13–17, e.g. `16` or `16.4`), **storage size** (default `50Gi`) and the password for the `artifactory` user (**Generate** available) |
| **TLS (nginx)** | Self-signed (dev/test, default), HTTP only, or an existing `kubernetes.io/tls` secret. The current chart refuses to install without one of these |

On **Provision** the server runs, in order, and shows live progress:

1. Verify chart access first (`helm repo update <repo>` or, with credentials, `helm repo add` in a **temporary Helm config** + `helm show chart`) — nothing is created in the cluster if this fails
2. `kubectl create namespace <ns>` (skipped if it exists)
3. `my-masterkey-secret` (key `master-key`) — created only if missing, never overwritten
4. `my-joinkey-secret` (key `join-key`) — created only if missing, never overwritten
5. Image pull secret (`auth-releases` by default) — created only if missing
6. *(Dedicated PostgreSQL only)* create and verify the database — see below
7. `helm upgrade --install artifactory <repo>/artifactory -n <ns> --set artifactory.masterKeySecretName=… --set artifactory.joinKeySecretName=… …`

#### Dedicated PostgreSQL

When "Dedicated PostgreSQL" is selected, the server creates, in the same namespace and **before** installing Artifactory:

- Secret `postgresql-credentials` (random superuser password + the init SQL), Service `postgresql` (5432) and StatefulSet `postgresql` running the official image `postgres:<version>` (override the repository with `POSTGRES_IMAGE`) with a PVC of the chosen size.
- On the first start of the empty data directory the init script runs:

```sql
CREATE USER artifactory WITH PASSWORD '<password>';
CREATE DATABASE artifactory WITH OWNER=artifactory ENCODING='UTF8';
GRANT ALL PRIVILEGES ON DATABASE artifactory TO artifactory;
```

- The job waits for the StatefulSet to roll out and then proves that `artifactory` can log in with the supplied password (over the pod IP — the official image trusts `127.0.0.1` without a password, so localhost would prove nothing). If a `postgresql` StatefulSet already exists it is **reused unchanged** and the password must match; a mismatch fails the job before Artifactory is touched.
- Artifactory is then installed with these additional values (the password is sent on stdin and redacted from the log):

```yaml
postgresql:
  enabled: false
database:
  allowNonPostgresql: false
  type: postgresql
  driver: org.postgresql.Driver
  url: "jdbc:postgresql://postgresql:5432/artifactory"
  user: artifactory
  password: "<password>"
```

Notes: the database/user names are fixed to `artifactory`; the image is pulled from Docker Hub (not the JFrog registry), so set `POSTGRES_IMAGE` if your nodes can't reach it; switching an *existing* Artifactory release to a dedicated database does not migrate its data (the dialog warns).

Helm also receives these values on stdin (`-f -`), so every image (Artifactory, nginx, router, PostgreSQL, init containers…) is pulled from the authenticated registry:

```yaml
global:
  security:
    allowInsecureImages: true
  imageRegistry: "releases-authenticated-docker.jfrog.io"
  imagePullSecrets:
    - auth-releases
nginx:
  service:
    annotations:
      networking.gke.io/load-balancer-type: "Internal"
      networking.gke.io/internal-load-balancer-allow-global-access: "true"
  generateSelfSignedCert: true
```

The `nginx.service.annotations` block (GKE **internal** load balancer) is controlled by the "Expose nginx on a GKE internal load balancer" checkbox (on by default). `generateSelfSignedCert: true` is included when TLS is "Self-signed"; for "HTTP only" or "Existing TLS secret" the matching `--set` flag is used instead.

Key values are sent to `kubectl` on stdin (never on the command line) and are redacted from the log. Chart-repo credentials are passed to `helm repo add --password-stdin` and live only in a temp directory that is deleted when the job ends; they are never written to your `repositories.yaml`. Helm is not run with `--wait`; Artifactory pods keep starting after the job reports success — watch the pod table. If a Helm release named `artifactory` already exists in the namespace it is **upgraded**. On success the dashboard switches to the new namespace.

Extra env vars: `PROVISION_ENABLED` (`false` disables all write endpoints), `MASTER_KEY_SECRET_NAME`, `JOIN_KEY_SECRET_NAME`, `ARTIFACTORY_RELEASE_NAME`, `JFROG_CHART_REPO_URL`, `ARTIFACTORY_CHART_VERSION` (pin the chart), `JFROG_HELM_REPO_NAME` (preselected repo, default `auth-jfrog`), `JFROG_IMAGE_REGISTRY` (default `releases-authenticated-docker.jfrog.io`), `IMAGE_PULL_SECRET_NAME` (default `auth-releases`), `POSTGRES_IMAGE` (default `postgres`, used for the dedicated database). Requires `helm` on `PATH` and RBAC to create namespaces/secrets and the chart's resources.

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/provision/config` | kube context, helm version, secret names, configured Helm repos |
| `GET` | `/api/provision/artifactory/preflight?namespace=&pullSecret=` | What already exists in the namespace |
| `GET` | `/api/provision/artifactory/versions?helmRepo=[&refresh=1]` | Artifactory app versions of `<helmRepo>/artifactory` (newest first); `refresh=1` runs `helm repo update` first |
| `POST` | `/api/provision/artifactory` | Start job: `{ namespace, version, masterKey?, joinKey?, tlsMode, tlsSecretName?, chartSource: "repo"\|"credentials", helmRepo?, chartUsername?, chartPassword?, pullSecretName?, registryUsername?, registryPassword?, dbMode?: "builtin"\|"dedicated", dbVersion?, dbStorage?, dbPassword? }` |
| `POST` | `/api/provision/registry-check` | `{ username, password }` → `{ result: ok\|invalid\|forbidden\|unreachable\|unknown, message }` (credentials go only to the registry) |
| `GET` | `/api/provision/xray/config` | Xray release name, database names, Helm repos, init SQL preview |
| `GET` | `/api/provision/xray/preflight?namespace=&pullSecret=` | Does the namespace exist, is Artifactory running (version, External IP, URL Xray will use), key secrets, existing Xray release / database |
| `POST` | `/api/provision/xray` | Start job: `{ namespace, version?, chartSource: "repo"\|"credentials", helmRepo?, chartUsername?, chartPassword?, pullSecretName?, registryUsername?, registryPassword?, dbMode?: "builtin"\|"dedicated", dbVersion?, dbStorage?, dbPassword?, valkeyEnabled?, valkeyPassword?, catalogEnabled?, customValues? }` |
| `GET` | `/api/provision/jobs/:id` | Job steps + log |

### Provision Xray

Click **Provision JFrog Services…** and choose **JFrog Xray**. Xray cannot run without Artifactory, so this flow **never creates the namespace or the key secrets** — it connects Xray to an Artifactory that is already running:

1. Enter the **namespace**. The server checks (read-only, ~2 s) whether it exists and whether it has a **running Artifactory** (StatefulSet `artifactory` with at least one ready pod).
2. If Artifactory is running, the dialog shows its **version**, its **External IP** (a link to `http://<ip>/ui/login`, opens in a new tab) and the **URL Xray will connect to** (`xray.jfrogUrl`). If the nginx service has no External IP (e.g. `ClusterIP`), Xray is pointed at the in-cluster address of that service instead (`http://<service>.<ns>.svc`) and the dialog says so; with nginx disabled it falls back to the Artifactory service's router port (`:8082`).
3. If the namespace does not exist, has no Artifactory, or Artifactory is not ready, a bold red message explains why and **Provision Xray stays disabled** (the server refuses the request too).

| Field | Notes |
|-------|-------|
| **Master key / join key** | Not entered: Xray **reuses the existing** `my-masterkey-secret` and `my-joinkey-secret` of the namespace (`xray.masterKeySecretName` / `xray.joinKeySecretName`), unchanged. If either is missing, provisioning is blocked |
| **Xray version** *(optional)* | Sets every Xray image tag (`global.versions.xray`). Blank = the chart's default. When Xray already runs, pre-filled with the running version (image tag of the `xray-server` container); anything you type is never overwritten |
| **Helm chart source**, **Image pull secret**, **Registry login check** | Same as Artifactory (chart `xray`, release `xray`). Normally the existing `auth-releases` secret in the namespace is reused untouched |
| **PostgreSQL database** | **Built-in** (the Xray chart's own PostgreSQL) or **Dedicated** (see below). An existing Xray release **locks the database type** to the one it runs on, exactly like Artifactory |
| **Enable Valkey** *(optional)* | Checkbox plus a required password (8–128 characters, no spaces; **Generate** available). When ticked, Xray is installed with `global.valkey.password: "<password>"`, `valkey.enabled: true` and `valkeyPvcResizeAcknowledged: true` added to the base values (a values file you supply still wins on conflict). The password is passed to Helm on stdin only and redacted in the job log. **If the namespace already has Valkey** (any StatefulSet or Service with "valkey" in its name), the checkbox is unticked and locked with a note naming what was found, and the server refuses `valkeyEnabled: true` for that namespace (HTTP 409); the existing Valkey is left unchanged |
| **Enable Catalog** *(optional)* | Checkbox, off by default. When ticked, Xray is installed with `catalog.enabled: true`, `catalog.jfrogUrl: http://<External-IP>` and `catalog.cache.enabled: true` added to the base values (a values file you supply still wins on conflict). The URL is the External IP of Artifactory's nginx Service in the namespace, the same address Xray itself connects to; the option is locked with a note, and the server refuses `catalogEnabled: true` (HTTP 409), until that External IP exists. It also adds `catalog.database.password`, which must equal the built-in PostgreSQL password (the chart leaves it blank, and the catalog pod then waits forever in its `wait-for-catalog-database` init container): on an existing Xray it is read server-side from Secret `xray-postgresql`, on a first install one is generated and also set as `postgresql.auth.password`; it is hidden in the job log. Catalog works with the built-in PostgreSQL only, so the option is locked for a dedicated or external database. Unticking it on a later run does not turn catalog off, because an existing release keeps its earlier settings |
| **Custom values.yaml** *(optional)* | Same feature as Artifactory: uploaded/pasted YAML merged on top of the registry values, validated with `helm template` first, never logged. On an existing Xray release it may only **add** keys that the deployed release doesn't already set (checked on the `xray` release) |

On **Provision Xray** the server shows live progress: chart access → *(custom values check)* → Artifactory/URL confirmed → key secrets confirmed (not modified) → pull secret → *(dedicated PostgreSQL create + login check)* → `helm upgrade --install xray <repo>/xray -n <ns> …` with:

```
--set-string xray.jfrogUrl=http://<External IP>
--set xray.masterKeySecretName=my-masterkey-secret --set xray.joinKeySecretName=my-joinkey-secret
--set-string global.versions.xray=<version>        # only if a version is given
```

#### Xray with a dedicated PostgreSQL

Created in the same namespace **before** Xray, as a separate server so it never touches Artifactory's `postgresql`: Secret `xray-db-credentials`, Service `xray-db` (5432) and StatefulSet `xray-db` (official `postgres:<version>`, 13–17, PVC default `50Gi`, `max_connections=1500` like the chart's bundled database). The init SQL runs once on the empty data directory:

```sql
CREATE USER xray WITH PASSWORD '<password>';
CREATE DATABASE xraydb WITH OWNER=xray ENCODING='UTF8' lc_collate='en_US.utf8' lc_ctype='en_US.utf8' template=template0;
GRANT ALL PRIVILEGES ON DATABASE xraydb TO xray;
```

The job waits for the rollout and proves the `xray` login (over the pod IP) before installing Xray; an existing `xray-db` is reused unchanged (blank password = the one stored in `xray-db-credentials`). Xray then receives (password on stdin, redacted from the log):

```yaml
postgresql:
  enabled: false
database:
  url: "postgres://xray-db:5432/xraydb?sslmode=disable"
  user: xray
  password: "<password>"
```

#### Upgrading an existing Xray release

The Xray chart refuses every upgrade without `unifiedUpgradeAllowed: true`, and an upgrade with the built-in PostgreSQL additionally needs `databaseUpgradeReady: true` and the running PostgreSQL image tag kept (`postgresql.image.tag`) — the app sets these automatically when a release already exists. Unlike the Artifactory flow, an existing Xray release is upgraded with `--reset-then-reuse-values`, so its current settings (resources, replicas, earlier custom values, …) are **kept** and only the values from the dialog are layered on top; this also makes "custom values may only add keys" safe to repeat.

Extra env vars: `XRAY_RELEASE_NAME` (default `xray`), `XRAY_CHART_VERSION` (pin the chart). The registry, pull-secret, Helm repo and `POSTGRES_IMAGE` variables of the Artifactory flow apply as well. Jobs from both dialogs share one store and one running job per namespace at a time.

### Status bar

The header has a small status dot (green = polling OK, red = error). Click it to show or hide the poll health, last sample age, active namespace, and poll interval; click elsewhere or press Escape to close. One-off messages (pod deleted, log export, a failed namespace switch) open it briefly on their own. Errors from `kubectl` appear here and in the browser console.

---

## Architecture

```
Browser (Chart.js + vanilla JS)
    │  HTTP / SSE
    ▼
Express (server.js)
    │  spawn("kubectl", …)
    ▼
Kubernetes API (via your kubeconfig)
```

- **Polling loop** (`POLL_MS`): `top nodes`, `top pods`, `get pods`, `get svc` for the active namespace.
- **On demand**: describe, delete, container list, log stream (SSE).
- **Storage**: in-process arrays/maps only—no database.

### API endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/auth/me` | Signed-in username (401 if not logged in) |
| `POST` | `/api/auth/signin` | Create an account (`{ "username", "password" }`) |
| `POST` | `/api/auth/login` | Log in; 404 “User does not exists. Sign-In first...” / 401 wrong password |
| `POST` | `/api/auth/logout` | End the session |
| `GET` | `/api/profile` | Signed-in user's profile: `{ username, layout, settings, savedAt }` (`null` until saved) |
| `PUT` | `/api/profile` | Save the profile: `{ "layout": { "order": [...], "collapsed": [...], "hidden": [...] }, "settings": { "namespace": "…", "pollSeconds": 15, "range": "15m" } }` |
| `GET` | `/api/health` | Poll status, active namespace, `gcloudAuth: { expired, since, lastSeen, message }` |
| `POST` | `/api/gcloud-auth/recheck` | Poll now and return `{ expired, ok, lastPollError, … }` (used by the expired-login banner's **Check again**) |
| `GET` | `/api/namespaces` | List namespace names |
| `POST` | `/api/namespace` | Set active namespace (`{ "namespace": "…" }`) |
| `POST` | `/api/poll-interval` | Set poll interval (`{ "pollSeconds": 15 }` or `{ "pollMs": 15000 }`) |
| `GET` | `/api/series?namespace=&range=&top=` | Chart series + pod table + services snapshot |
| `GET` | `/api/port-forwards` | Running port-forwards: `{ enabled, forwards: [{ id, namespace, service, servicePort, localPort, url, command, startedBy }] }` |
| `POST` | `/api/port-forward` | Start (or reuse) `kubectl port-forward svc/<service> <localPort>:<servicePort> -n <namespace>` on `127.0.0.1`: `{ namespace, service, servicePort, localPort? }` (409 local port used by another forward, 502 kubectl's own error) |
| `DELETE` | `/api/port-forward/:id` | Stop a port-forward |
| `GET` | `/api/rabbitmq/queues?namespace=` | RabbitMQ queues via `kubectl exec ... rabbitmqctl`: `{ namespace, available, kind?, message?, pod, vhosts, queues: [{ vhost, name, messages, messages_ready, messages_unacknowledged, consumers }], totals, errors }` |
| `GET` | `/api/pod/describe?namespace=&pod=` | Describe output |
| `DELETE` | `/api/pod?namespace=&pod=` | Delete pod |
| `GET` | `/api/pod/containers?namespace=&pod=` | Container names for log picker |
| `GET` | `/api/pod/container-usage?namespace=&pod=` | Per-container CPU/memory + state (View containers panel) |
| `GET` | `/api/pod/logs?namespace=&pod=&container=` or `&all=1` | SSE log stream |

Static assets are served from `public/`.

---

## Project layout

```
.
├── server.js          # Express API + kubectl polling
├── package.json
├── public/
│   ├── index.html     # Dashboard markup
│   ├── app.js         # Charts, modals, API client
│   └── styles.css     # Dark theme UI
└── README.md
```

---

## Security considerations

> **This tool runs `kubectl` with the permissions of whoever started the server.** Anyone who can reach the web UI can trigger the same operations (including **pod delete** and **log stream**) as that identity.

- Run on **localhost** or bind behind a VPN / SSO reverse proxy for team use.
- The login page keeps casual visitors out, but it is a basic local login: the server listens on all interfaces and uses plain HTTP, so don't expose port `3847` beyond your own machine or trusted network.
- Treat the UI like direct `kubectl` access from a shared workstation.
- **Port-forwarding** (Services panel) makes a cluster service reachable on `127.0.0.1` of the machine running the server, for every program on that machine, until the forward is stopped. Names and ports are validated and passed to `kubectl` as separate arguments (never through a shell). Disable it with `PORT_FORWARD_ENABLED=false` if you don't want it.

---

## Troubleshooting

| Problem | What to check |
|---------|----------------|
| Red banner "Authentication to Google Cloud Services has expired" | Your `gcloud` login lapsed (for example a policy that requires `gcloud auth login` every 12 hours). Run `gcloud auth login` in a terminal; the banner disappears by itself on the next poll, or press **Check again**. See *Expired Google Cloud login* below |
| `Poll error` / empty charts | `kubectl top nodes` and `metrics-server` in `kube-system` |
| Namespace dropdown empty | `kubectl get namespaces` and RBAC `list namespaces` |
| No pod rows | Wrong namespace; wait for next poll after **Apply** |
| `kubectl top` without `%` columns | Normal in non-TTY; server computes % from `kubectl get nodes` allocatable |
| Log stream: “maximum allowed concurrency is 5” | Use single container or raise `KUBECTL_LOGS_MAX_REQUESTS_ALL` for **All containers** |
| Charts empty after restart | Expected—history is in-memory only |
| Wrong cluster | `kubectl config current-context` before starting the server |

### Expired Google Cloud login

GKE kubeconfigs get their token from `gke-gcloud-auth-plugin`, which asks `gcloud`. When the `gcloud` login has expired (`Reauthentication failed. cannot prompt during non-interactive execution. Please run: $ gcloud auth login`), every `kubectl` / `helm` call the server makes fails, and the server cannot sign in for you (it needs a browser on your terminal). Instead the dashboard recognises that failure and shows a red banner under the header:

> Authentication to Google Cloud Services has expired. Please re-authenticate using the `gcloud auth login` command on your terminal!

- Run `gcloud auth login` in any terminal on the machine running the server. No restart is needed: the banner disappears on its own after the next successful poll, or immediately when you press **Check again** (which polls right away).
- The status dot and `Poll error` text show that one sentence instead of `kubectl`'s repeated stack of messages, and API errors (namespace list, pod describe, ...) carry the same short message.
- Detected from `kubectl` (polling, panels), `helm`/`kubectl` in the provisioning jobs, the RabbitMQ panel and port-forward. A missing `gke-gcloud-auth-plugin` or an RBAC error is *not* reported as an expired login. `/api/health` carries `gcloudAuth: { expired, since, lastSeen, message }`, and `POST /api/gcloud-auth/recheck` runs a poll and returns the same.

---

## Development

```bash
npm run dev    # node --watch server.js
```

Frontend dependencies: **Chart.js 4** via jsDelivr CDN (no bundler). Backend: **Express 4** only.

To change default top-N pods/nodes per chart, the server uses query `top` on `/api/series` (default **12**, max **20**); the UI currently sends `top=12`.

---

## License

This project is provided as-is for learning and operations use. Add a `LICENSE` file in the repository if you need a specific open-source license.

---

## Author / maintenance

Maintained under [mohsinali-bangalore](https://github.com/mohsinali-bangalore). Issues and pull requests welcome on the GitHub repository.
