# btp-bookshop

A minimal **single-tenant** version of the [capire/bookshop](https://github.com/capire/bookshop) sample for **SAP BTP Cloud Foundry**, built with CAP. It is the single-tenant sibling of `btp-bookshop-mte`: no MTX sidecar, no SaaS registry, no per-subscriber routes.

- Builds into an MTA archive (`mbt build`), deploys with `cf deploy`.
- One HDI container (`hana` / `hdi-shared`), filled by the `db-deployer` module with the schema and the initial content from `db/data/*.csv`.
- Login through XSUAA (`tenant-mode: dedicated`) via the approuter, with a user button and **Log off / Switch user**.
- **Admins** (role collection `BookshopAdmin`) can **update the inventory** (stock and price) and **order books**. Other logged-in users can browse the catalog.

## Architecture

```
                 ┌─────────────────────────── CF space ───────────────────────────┐
 browser ──────► │ btp-bookshop (approuter) ──srv-api──► btp-bookshop-srv (CAP)   │
                 │   login/logout (XSUAA)                    │                     │
                 │   static UI app/vue                       ▼                     │
                 │                           btp-bookshop-db (HDI container)       │
                 │                             ▲                                   │
                 │                             └── btp-bookshop-db-deployer (task) │
                 └────────────────────────────────────────────────────────────────┘
```

| Path | Purpose |
|---|---|
| `db/` | Bookshop domain model and initial CSV data (incl. currencies). |
| `srv/cat-service.*` | `CatalogService` (`/browse`, `/rest/browse`): browse books; `submitOrder` requires role `admin`. |
| `srv/admin-service.*`, `srv/admin-constraints.cds` | `AdminService` (`/admin`, `/rest/admin`), role `admin`: CRUD on books, authors, genres, with input validation (stock ≥ 0, price 1–111, …). |
| `srv/user-service.*` | `GET /rest/user/me`: the logged-in user, identity provider and roles for the user button. |
| `app/vue/` | Vue UI: Shop (all users) and Manage inventory (admins). Copied to `app/router/resources` at build time (`npm run build:ui`). |
| `app/router/` | Approuter: login, central logout `/do/logout`, proxy to `srv-api`. |
| `xs-security.json` | Scope `admin`, role template `Admin`, role collection `BookshopAdmin`. |
| `mta.yaml` | Modules `btp-bookshop-srv`, `btp-bookshop-db-deployer`, `btp-bookshop` (approuter); services `xsuaa`, `hana hdi-shared`. |

## Features in the UI

| | Any logged-in user | Admin (`BookshopAdmin`) |
|---|---|---|
| **Shop**: browse / search catalog, see details and stock | ✓ | ✓ |
| Order a book (reduces stock, fails if stock is insufficient) | – | ✓ |
| **Manage inventory** tab (see below) | – | ✓ |
| User button (details dialog), Log off, Switch user | ✓ | ✓ |

These rules are enforced in the CAP service (`@requires: 'admin'`); the UI only hides what the user cannot use.

To let every logged-in user order (as in the original bookshop), change `@requires: 'admin'` on `submitOrder` in `srv/cat-service.cds` back to `'authenticated-user'`, and remove the `v-if="isAdmin"` from the order form in `app/vue/index.html`.

### Manage inventory (admins)

Users with the `admin` role see two tabs, **Shop** and **Manage inventory**, and an **admin** badge on the user button. The inventory tab is an editable table of all books, and it uses the `AdminService` REST API (`/rest/admin`):

- **Edit:** change title, author, genre, stock, price or currency inline. Changed rows are highlighted; **Save** stores them (only the changed fields are sent) and **↺** discards the changes.
- **Restock:** **+10** adds 10 to a book's stock and saves straight away.
- **Add book:** fill in the last row and click **Add book**. The ID is assigned automatically by `srv/admin-service.js`.
- **Delete:** **✕** deletes a book, after a confirmation.
- **Filter:** filter by title or author, or show only books with low stock (< 5).

The server validates every change, and errors appear under the row. The rules are in `srv/admin-constraints.cds`: price must be between 1 and 111, stock must be ≥ 0, and the author must exist. The shop list refreshes automatically after each change.

## Prerequisites

- Node.js 22+, the [Cloud MTA Build Tool](https://sap.github.io/cloud-mta-build-tool/) (`npm i -g mbt`), and the cf CLI with the [MultiApps plugin](https://github.com/cloudfoundry/multiapps-cli-plugin).
- Subaccount entitlements:
  - SAP HANA Cloud: a running instance, mapped to the space or the subaccount.
  - SAP HANA Schemas & HDI Containers (`hana`): plan `hdi-shared`.
  - Authorization & Trust Management (`xsuaa`): plan `application`.

## Build & deploy

```sh
npm install
npm run build          # = mbt build → mta_archives/btp-bookshop.mtar
cf login ...
npm run deploy         # = cf deploy mta_archives/btp-bookshop.mtar
# or both in one go:
npm run bd
```

Then open the approuter URL (`cf app btp-bookshop`), e.g. `https://<org>-<space>-btp-bookshop.cfapps.<region>.hana.ondemand.com`.

### Make a user admin

In the BTP cockpit of the subaccount: *Security → Users → (user) → Assign Role Collection → `BookshopAdmin`*. The user has to log off and log in again to get a new token with the `admin` scope. The user dialog lists `admin` under *Roles*, the user button shows an **admin** badge, and the **Manage inventory** tab appears.

## Current user, log off / switch user

The top bar shows the logged-in user as **`email (identity provider)`**, for example `jane.doe@example.com (sap.default)`. `sap.default` is SAP ID service; `sap.custom` or your own origin key means IAS or another IdP. Clicking it opens a dialog with user ID, name, email, identity provider, subaccount zone, roles, login time and token expiry.

- **Log off** calls the approuter's central logout `/do/logout` (see `app/router/xs-app.json`), which ends both the approuter and the XSUAA/IdP session, then shows the public page `/app/vue/logout.html` with *Log in again*.
- **Switch user** logs off the same way with `?switch=1`; the logoff page goes straight back to the app, which shows the login page.

## Multi-region disaster recovery

To run a standby copy in the paired BTP region, see [doc/multi-region-cap-app-setup.md](doc/multi-region-cap-app-setup.md). It covers:

- subaccount pairing and the HANA Cloud replica with a paired HDI container
- deploying the secondary app without the db-deployer
- the failover runbook, and creating a new secondary afterwards
- reconnecting an app in a third subaccount that uses a user-provided service

### Deploy the DR secondary with `dr-secondary.mtaext`

[`dr-secondary.mtaext`](dr-secondary.mtaext) is an MTA extension that deploys the **same** `mtar` as the DR secondary in the paired subaccount. It does two things:

- pairs the HDI container `btp-bookshop-db` with the primary's HDI container (`dr_setup.op: pair`)
- keeps `btp-bookshop-srv` and `btp-bookshop` stopped (`no-start`) until a failover

Before using it, complete the one-time setup in the guide: subaccount pair, paired HANA Cloud replica, instance mapping and allowed connections ([§4.1–4.4](doc/multi-region-cap-app-setup.md#41-pair-the-subaccounts)). Then:

1. **Get the primary HDI instance ID.** Run this in the current **primary** subaccount:
   ```sh
   cf target -a https://api.cf.eu10.hana.ondemand.com -o <org> -s <space>
   cf service btp-bookshop-db --guid
   ```

2. **Fill in a local copy of the extension.** `*.local.mtaext` is git-ignored, because the ID changes after every failover:
   ```sh
   sed 's/<primary-hdi-service-instance-id>/<guid-from-step-1>/' dr-secondary.mtaext > dr-secondary.local.mtaext
   ```

3. **Build and deploy to the DR subaccount.** Deploy only the srv and approuter modules: the db-deployer must not run there, because the content is replicated from the primary.
   ```sh
   npm run build
   cf target -a https://api.cf.eu13.hana.ondemand.com -o <org> -s <space>
   cf deploy mta_archives/btp-bookshop.mtar -e dr-secondary.local.mtaext --no-start \
     -m btp-bookshop-srv -m btp-bookshop
   ```

4. **Check the pairing.** The apps must be stopped, and there must be no `btp-bookshop-db-deployer` app:
   ```sh
   cf service btp-bookshop-db --params    # dr_setup.dr_status: MultiRegionFailoverReady = True
   cf apps
   ```

Keep the two sides in step:

- **Every release:** deploy the primary with `npm run bd` as usual, then repeat step 3 for the secondary. Schema and data changes reach the secondary only through replication.
- **On failover:** promote HANA, then `btp-bookshop-db`, in the DR subaccount, and `cf start btp-bookshop-srv btp-bookshop` ([§5](doc/multi-region-cap-app-setup.md#5-failover-runbook-primary-eu10--dr-eu13)).
- **After failover:** the roles swap. Use the extension in the **old primary** subaccount with the promoted instance's ID ([§6.2](doc/multi-region-cap-app-setup.md#62-steps-once-eu10-is-back-online)).

## Undeploy

```sh
npm run undeploy       # deletes apps, HDI container (with its data) and xsuaa instance
```

## Local development

```sh
npm install
cds watch              # in-memory SQLite, mocked auth
```

Open <http://localhost:4004/vue/index.html> and log in with basic auth (empty password):

| User | Roles | |
|---|---|---|
| `alice` | `admin` | Shop + ordering + Manage inventory |
| `bob` | – | Shop only |

There's no approuter locally, so the log off buttons are hidden (to switch user, close the browser or use a private window).
