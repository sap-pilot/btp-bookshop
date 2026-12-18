# btp-bookshop

A minimal **single-tenant** version of the [capire/bookshop](https://github.com/capire/bookshop) sample for **SAP BTP Cloud Foundry**, built with CAP. It is the single-tenant sibling of `btp-bookshop-mte`: no MTX sidecar, no SaaS registry, no per-subscriber routes.

- Builds into an MTA archive (`mbt build`), deploys with `cf deploy`.
- One HDI container (`hana` / `hdi-shared`), filled by the `db-deployer` module with the schema and the initial content from `db/data/*.csv`.
- Login through XSUAA (`tenant-mode: dedicated`) via the approuter, with a user button and **Log off / Switch user**.
- **Admins** (role collection `BookshopAdmin`) can **update the inventory** (stock and price) and **order books**. Other logged-in users can browse the catalog.

## Architecture

![Architecture: browser → approuter btp-bookshop (XSUAA login, Vue UI) → btp-bookshop-srv (CAP: CatalogService, AdminService, UserService) → HDI container btp-bookshop-db on SAP HANA Cloud, filled by btp-bookshop-db-deployer; xsuaa btp-bookshop-auth with role collection BookshopAdmin, trusted IdP](doc/img/arch.png)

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

![Multi-region deployment: primary us10 (AWS US East), DR secondary us11 (AWS US West) receiving HANA Cloud replication, third region us20 (Azure US West) connected to the primary HANA through a user-provided service](doc/img/multi-region-arch.png)

To run a standby copy in the paired BTP region (example: primary `us10`, DR `us11`, third region `us20`), see [doc/multi-region-cap-app-setup.md](doc/multi-region-cap-app-setup.md). It covers:

- subaccount pairing and the HANA Cloud replica with a paired HDI container
- deploying the secondary app without the db-deployer
- the failover runbook, and creating a new secondary afterwards
- reconnecting an app in a third subaccount that uses a user-provided service
- deploying this app in a third subaccount on the primary's database through the existing user-provided service `btp-bookshop-db-ups`, using [`dr-ups.mtaext`](dr-ups.mtaext) (§7.5)
- a variant without standby apps in us11, when users only use us10 and us20: create only the paired HDI instance there ([§4.7](doc/multi-region-cap-app-setup.md#47-variant-secondary-database-only-no-standby-apps-in-us11))

### Deploy the DR secondary with `dr-secondary.mtaext`

[`dr-secondary.mtaext`](dr-secondary.mtaext) is an MTA extension that deploys the **same** `mtar` as the DR secondary in the paired subaccount. It does two things:

- pairs the HDI container `btp-bookshop-db` with the primary's HDI container (`dr_setup.op: pair`)
- keeps `btp-bookshop-srv` and `btp-bookshop` stopped (`no-start`) until a failover

> **Switching regions:** `cf target` has no `-a` option and only switches org and space. To move to another region's CF API endpoint, run `cf login -a <api-endpoint>` again (add `--sso` for SSO users). The steps below do that whenever the region changes.

Before using it, complete the one-time setup in the guide: subaccount pair, paired HANA Cloud replica, instance mapping and allowed connections ([§4.1–4.4](doc/multi-region-cap-app-setup.md#41-pair-the-subaccounts)). Then:

1. **Get the primary HDI instance ID.** Run this in the current **primary** subaccount:
   ```sh
   cf login -a https://api.cf.us10.hana.ondemand.com -o <org> -s <space>
   cf service btp-bookshop-db --guid
   ```

2. **Fill in a local copy of the extension.** `*.local.mtaext` is git-ignored, because the ID changes after every failover:
   ```sh
   sed 's/<primary-hdi-service-instance-id>/<guid-from-step-1>/' dr-secondary.mtaext > dr-secondary.local.mtaext
   ```

3. **Build and deploy to the DR subaccount.** Deploy only the srv and approuter modules: the db-deployer must not run there, because the content is replicated from the primary.
   ```sh
   npm run build
   cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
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
- **On failover:** promote the secondary to primary, as described in *Failover: make us11 the primary* below.
- **After failover:** the roles swap. Use the extension in the **old primary** subaccount with the promoted instance's ID ([§6.2](doc/multi-region-cap-app-setup.md#62-steps-once-us10-is-back-online)).

#### Failover: make us11 the primary

Use this when us10 is down, or for a DR drill. The failover is **one-way**: the promoted us11 instances can't be paired back to the old us10 ones, so afterwards you re-protect with **new** instances ([§6](doc/multi-region-cap-app-setup.md#6-after-failover-create-a-new-secondary-re-protect)). The full runbook is in [§5](doc/multi-region-cap-app-setup.md#5-failover-runbook-primary-us10--dr-us11). `<hana-instance-name>` is the name of the HANA Cloud instance in the CF space.

1. **Decide, and check that the DR side is ready.** Both instances must report `MultiRegionFailoverReady = True`:
   ```sh
   cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
   cf service <hana-instance-name> --params | grep -A6 dr_status
   cf service btp-bookshop-db --params | grep -A6 dr_status
   cf apps                                       # btp-bookshop, btp-bookshop-srv: stopped
   ```
   SAP HANA Cloud currently supports only a **forced** promotion. Changes that weren't replicated yet are lost (RPO = the replication lag). Tell users about the outage first.

2. **Stop the old primary, if us10 is still reachable.** This avoids writes to both databases (split brain). Skip it if the region is down:
   ```sh
   cf login -a https://api.cf.us10.hana.ondemand.com -o <org> -s <space>
   cf stop btp-bookshop
   cf stop btp-bookshop-srv
   ```

3. **Promote the HANA Cloud replica in us11** and wait until the update has finished:
   ```sh
   cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
   cf update-service <hana-instance-name> -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
   until cf service <hana-instance-name> | grep -Eq 'update (succeeded|failed)'; do sleep 30; done
   cf service <hana-instance-name>               # status: update succeeded
   ```

4. **Promote the paired HDI container `btp-bookshop-db`.** Do this only after the HANA instance is promoted:
   ```sh
   cf update-service btp-bookshop-db -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
   until cf service btp-bookshop-db | grep -Eq 'update (succeeded|failed)'; do sleep 20; done
   cf service btp-bookshop-db                    # status: update succeeded
   cf service btp-bookshop-db --params           # dr_status no longer "ready": the pair is detached
   ```
   If a promotion reports `update failed`, check `cf service <name>` for the broker message and **don't** start the apps.

5. **Fix the HANA settings that aren't replicated**, in HANA Cloud Central (us11) on the promoted instance:
   - **Allowed connections:** include the us11 and us20 CF egress IPs.
   - **Instance mapping:** map the instance to the us11 org/space.
   - **Private link**, if you use it.
   - **High availability, near-zero downtime and elastic compute nodes:** they are not enabled after a failover. Turn them on again if you need them.

6. **Start the CAP app in us11.** srv first, then the approuter:
   ```sh
   cf start btp-bookshop-srv
   cf logs btp-bookshop-srv --recent             # no HANA connection / authentication errors
   cf start btp-bookshop
   cf app btp-bookshop                           # routes: the us11 URL
   ```
   If srv can't connect with the binding it got while the container was still a replica, rebind it. This is still to be confirmed in a drill:
   ```sh
   cf unbind-service btp-bookshop-srv btp-bookshop-db
   cf bind-service btp-bookshop-srv btp-bookshop-db
   cf restage btp-bookshop-srv
   ```

7. **Verify and switch the users.**
   - Open the us11 URL and log in. The user dialog should list the `admin` role (assign `BookshopAdmin` in us11 if it doesn't).
   - Check books and stock, then save a test change in **Manage inventory**, to prove the database is writable.
   - Then send users to us11: switch the custom domain's DNS or traffic manager, or publish the new URL.

8. **Reconnect the third region**, if you use one: step 4 of *Deploy to a third region with `dr-ups.mtaext`* below.

9. **From now on, us11 is the primary.**
   - **Releases** go to us11 as a normal deployment, without the extension. That includes the db-deployer, because the container is now writable:
     ```sh
     cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
     npm run bd                                  # mbt build + cf deploy (all modules)
     ```
   - ⚠️ **Don't** run a normal `cf deploy` or `npm run bd` against us10 any more. It would start the old apps against the old, detached database.
   - **Re-protect** instead: once us10 is back, follow [§6.2](doc/multi-region-cap-app-setup.md#62-steps-once-us10-is-back-online). It deactivates the old pairing **from us11 and waits until that has finished** (otherwise the us10 redeploy fails with `has been paired`; see the troubleshooting note in step 7), reconciles lost changes ([§5.6](doc/multi-region-cap-app-setup.md#56-reconcile-data-when-the-old-primary-is-readable-again)), creates a new replica in us10 paired with us11, and redeploys us10 with `dr-secondary.local.mtaext` and the us11 `btp-bookshop-db` ID.

### Deploy to a third region with `dr-ups.mtaext`

[`dr-ups.mtaext`](dr-ups.mtaext) deploys the **same** `mtar` in a third region or subaccount that is not part of the DR pair (for example `us20`, Azure US West). There, the app has no HANA database of its own: `btp-bookshop-srv` uses the **current primary's** HDI container through the existing user-provided service `btp-bookshop-db-ups`.

- `btp-bookshop-db` (HDI container) is set to `active: false`, so no container is created or bound.
- `btp-bookshop-db-ups` (declared in `mta.yaml` as an inactive existing service) is set to `active: true` and bound to srv.
- The xsuaa instance and the approuter are created in the third subaccount, with their own URL.

1. **Create the user-provided service once**, in the third subaccount's space. Use the credentials of a service key on the primary's `btp-bookshop-db` and the tag **`hana`**, which CAP uses to find the database ([§7](doc/multi-region-cap-app-setup.md#7-third-subaccount-connected-through-a-user-provided-service)):
   ```sh
   # primary subaccount (us10)
   cf login -a https://api.cf.us10.hana.ondemand.com -o <org> -s <space>
   cf create-service-key btp-bookshop-db third-region-key
   cf service-key btp-bookshop-db third-region-key | sed -n '/{/,$p' | jq '.credentials' > ups.json
   # third subaccount (us20)
   cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
   cf create-user-provided-service btp-bookshop-db-ups -p ups.json -t hana
   rm ups.json                                  # contains DB credentials
   ```
   Also allow the third region's CF egress IPs in the allowed connections of the primary HANA instance **and** of its replica ([§7.1](doc/multi-region-cap-app-setup.md#71-before-any-failover-preparation)).

2. **Build and deploy** srv and the approuter only. The db-deployer is left out, because the schema and content come from the primary:
   ```sh
   npm run build
   cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
   cf deploy mta_archives/btp-bookshop.mtar -e dr-ups.mtaext \
     -m btp-bookshop-srv -m btp-bookshop
   ```

3. **Check the result.** There must be no `btp-bookshop-db` instance in this space, and `btp-bookshop-db-ups` must be bound:
   ```sh
   cf services
   cf env btp-bookshop-srv | grep -A3 '"user-provided"'
   cf logs btp-bookshop-srv --recent             # no HANA connection errors
   ```
   Then open the URL from `cf app btp-bookshop`, and assign the `BookshopAdmin` role collection in this subaccount to the admins.


4. **After a failover: point `btp-bookshop-db-ups` at the promoted us11 instance.** The UPS still holds the **us10** endpoint. No redeploy is needed: replace the credentials and restart srv.

   **Before you start:**
   - In us11, the HANA instance **and** `btp-bookshop-db` must be promoted ([§5.3](doc/multi-region-cap-app-setup.md#53-promote-the-database-layer-t5-min)).
   - The promoted instance's allowed connections must include the us20 egress IPs. These settings aren't replicated.
   - Never point the UPS at the replica *before* the promotion: failed logons can lock the DB user, and the lock also hits the primary.

   **Recommended: new service key on the promoted HDI container** (guide §7.3). It gives a new DB user, managed by the new primary:
   ```sh
   # DR subaccount (us11), now the primary
   cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
   cf service btp-bookshop-db                    # last operation: update succeeded (promoted)
   cf create-service-key btp-bookshop-db third-region-key
   cf service-key btp-bookshop-db third-region-key | sed -n '/{/,$p' | jq '.credentials' > ups-us11.json
   jq -r '.host + ":" + (.port|tostring)' ups-us11.json   # must be the us11 HANA host (prod-us11)

   # third subaccount (us20)
   cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
   cf update-user-provided-service btp-bookshop-db-ups -p ups-us11.json   # replaces ALL credentials
   cf restart btp-bookshop-srv                   # VCAP_SERVICES is read at start
   rm ups-us11.json
   ```

   **Fastest: same user, new endpoint** (guide §7.2). The DB users are replicated with the database, so the current user and password also work on the promoted instance. Only `host`, `url` and `database_id` change.
   - Copy the promoted instance's SQL endpoint and instance ID in *HANA Cloud Central (us11) → instance → Actions → Copy SQL Endpoint*.
   - Make a follow-up task to switch to the recommended way: the old user isn't managed by any service key in us11.
   ```sh
   cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
   # current UPS credentials (ups.json was deleted in step 1)
   cf curl "/v3/service_instances/$(cf service btp-bookshop-db-ups --guid)/credentials" > ups.json
   NEW_HOST=<promoted-instance-id>.hana.prod-us11.hanacloud.ondemand.com
   NEW_DB_ID=<promoted-hana-instance-id>
   jq --arg h "$NEW_HOST" --arg id "$NEW_DB_ID" '
     .host = $h | .database_id = $id
     | .url = (.url | sub("//[^:/]+"; "//" + $h))' ups.json > ups-us11.json
   cf update-user-provided-service btp-bookshop-db-ups -p ups-us11.json
   cf restart btp-bookshop-srv
   rm ups.json ups-us11.json
   ```

   **Verify:**
   ```sh
   cf curl "/v3/service_instances/$(cf service btp-bookshop-db-ups --guid)/credentials" | jq -r .host   # us11 host
   cf logs btp-bookshop-srv --recent             # no HANA connection errors
   ```
   Then open the us20 app and save a change in **Manage inventory**, to prove that the promoted database is writable from us20.

   **Afterwards:**
   - **Clean up:** when us10 is back, delete the old key there with `cf delete-service-key btp-bookshop-db third-region-key`. This only affects the old, detached database.
   - **Re-protection:** creating the new secondary in us10 ([§6.2](doc/multi-region-cap-app-setup.md#62-steps-once-us10-is-back-online)) doesn't change the primary, so the UPS stays on us11.
   - **Failback:** a failback to us10 means repeating this step with the regions swapped.

Operating notes:

- **Every release:** deploy the primary first, so its db-deployer migrates the schema. Then deploy step 2 here with the same `mtar`.
- **Shared data:** orders and inventory changes made here are written to the primary database, across regions.
- **After a failover:** no redeploy is needed. Update `btp-bookshop-db-ups` and restart srv (step 4). The same options are covered in detail in [§7.2](doc/multi-region-cap-app-setup.md#72-after-failover-option-a-same-user-new-endpoint-fastest) and [§7.3](doc/multi-region-cap-app-setup.md#73-after-failover-option-b-new-service-key-on-the-promoted-hdi-instance-clean).
- **Background:** why `mta.yaml` declares the inactive service, and what still needs testing in a drill, are covered in [§7.5](doc/multi-region-cap-app-setup.md#75-deploy-btp-bookshop-in-the-third-subaccount-dr-upsmtaext).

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
