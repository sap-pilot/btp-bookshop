# Multi-region setup for btp-bookshop (single-tenant CAP, SAP HANA Cloud multi-region DR)

| | |
|---|---|
| **Applies to** | `btp-bookshop`: a single-tenant CAP Node.js app deployed as one MTA. Modules `btp-bookshop-srv`, `btp-bookshop-db-deployer` (HDI deployer) and `btp-bookshop` (approuter). Services `btp-bookshop-auth` (xsuaa) and `btp-bookshop-db` (`hana` / `hdi-shared`). |
| **Based on** | SAP BTP Multi-Region Guide, *An Example of Multi-Region CAP Application* [R1], plus the SAP BTP and SAP HANA Cloud pages it builds on (§10). |
| **Database** | SAP HANA Cloud with **multi-region disaster recovery**: an asynchronous, active-passive replica in the BTP-defined paired region [R9]. |
| **Status** | Runbook draft, 2026-12-16. Steps marked **🔶 validate** go beyond what SAP documents. Prove them in a non-productive DR drill before you rely on them. |

Example regions used throughout (the AWS region pair `us10 ⇄ us11`, see [R4]):

- **Primary:** `us10` (AWS, US East, Virginia), the *productive subaccount*.
- **DR:** `us11` (AWS, US West, Oregon), the *DR subaccount*.
- **Third region:** `us20` (Azure, US West, Washington). A separate subaccount that is not part of the pair. Its app (for example `btp-bookshop` itself, deployed with `dr-ups.mtaext`) uses the bookshop HDI container through the user-provided service `btp-bookshop-db-ups` (§7).

---

## 1. Short answers

| Question | Answer |
|---|---|
| How do I protect the app against a regional outage? | Pair two subaccounts in a BTP region pair. Create a **paired HANA Cloud replica** and a **paired HDI container** in the DR subaccount. Deploy the same MTA there **without the db-deployer** and **without starting** the apps (§4) [R1]. |
| How do I fail over when HANA Cloud fails over? | Promote the HANA replica, then promote the paired HDI instance (`dr_setup.op = promote`, `forced`). Then `cf start` the srv and approuter apps in the DR subaccount and send users to the DR URL (§5) [R1][R6][R10]. |
| Do I need standby apps in the DR subaccount? | **No**, if users only use us10 and a third region whose app follows the database through a UPS. You still need the **paired HDI instance** in us11 for failover, re-protect and releases; only the stopped apps can be skipped (§4.7). |
| After failover, where can the new secondary be? | **Only in the paired region of the new primary.** Region pairs are fixed by SAP BTP, so for `us11` that is `us10`, the **old primary region** [R4]. |
| Can I reuse the old primary subaccount as the new secondary? | **Yes, and that's the recommended approach.** The subaccount pair stays in place, and SAP BTP doesn't keep "productive" and "DR" roles for paired subaccounts; your designations don't change on failover [R3]. |
| Can I reuse the old primary **HANA instance / HDI container** as the new secondary? | **No.** After failover the instances are *detached*, and "detached instances cannot be re-paired". A pairing is immutable and is only created together with a **new** secondary instance. Deactivate the pairing, then create **new** paired instances in the old primary region (§6) [R6][R8][R9]. |
| A third subaccount reads the primary HDI container through a user-provided service (UPS). How do I reconnect it after failover? | Update the UPS so it points at the **promoted** HANA instance, then restart the app. The quick option keeps the replicated DB user and only changes the endpoint. The clean option creates a **new service key** on the promoted HDI instance and puts those credentials into the UPS (§7). Before failover, allow the third region's egress IPs on the **replica's** allowed connections, because connection settings are not replicated [R9]. |

---

## 2. Architecture

![Multi-region deployment: us10 primary, us11 DR secondary with HANA Cloud replication (solid arrow), us20 third region connected to the primary HANA through the UPS btp-bookshop-db-ups (dashed arrow)](img/multi-region-arch.png)

The same setup as text:

```
            BTP region pair (fixed by SAP BTP)                               not paired
 ┌──────────── us10: productive subaccount ────────────┐   ┌──────── us11: DR subaccount ────────┐   ┌──── us20: 3rd subaccount ────┐
 │ btp-bookshop (approuter) ─► btp-bookshop-srv        │   │ btp-bookshop  (stopped)             │   │ btp-bookshop-srv (dr-ups)    │
 │                                  │                  │   │ btp-bookshop-srv (stopped)          │   │   │                          │
 │ btp-bookshop-auth (xsuaa)        ▼                  │   │ btp-bookshop-auth (xsuaa)           │   │   ▼                          │
 │                    btp-bookshop-db (HDI) ───────────┼─┐ │ btp-bookshop-db (HDI, dr_setup:pair)│   │ btp-bookshop-db-ups (UPS) ───┼──► SQL endpoint
 │                                  │                  │ │ │              │                      │   └──────────────────────────────┘    of the current
 │                    HANA Cloud (source) ═════════════╪═╪═╪═► HANA Cloud (replica, read-only)   │                                       primary HANA
 └─────────────────────────────────────────────────────┘ │ └─────────────────────────────────────┘
                                   async replication ════╝   (whole database incl. HDI containers, users, PSEs, IdP configs)
```

### What is replicated and what isn't

| Asset | Replicated? | Notes |
|---|---|---|
| HDI container `btp-bookshop-db`: schema, tables, data, including what admins changed in the inventory | ✅ Asynchronous | The most recent changes may be lost in a forced failover (RPO > 0) [R9]. |
| DB users and passwords, roles, PSEs, X.509 / SAML / JWT providers | ✅ | Same credentials on both instances. Don't use them against the replica **while replication is active** (§7.1) [R11]. |
| HANA allowed connections, private link, instance mapping | ❌ Region-specific | Configure them separately on the replica [R9]. |
| HA (synchronous replica), near-zero-downtime operations, elastic compute nodes | ❌ | Not enabled on the promoted replica. Re-enable them manually if you need them [R9]. |
| CF apps, routes, xsuaa instance, role collection **assignments**, trust/IdP, destinations | ❌ | You set these up in the DR subaccount yourself (shared responsibility) [R3]. Only HANA Cloud and Data Lake Files have built-in multi-region support [R5]. |
| HANA SQL endpoint and instance ID | — | **Different** for source and replica [R9][R11]. Every client that connects without a BTP binding (for example the UPS in §7) must be switched. |

---

## 3. Prerequisites

1. **Two subaccounts in a BTP-defined region pair**, in the same global account (see the table in [R4], for example `us10 ⇄ us11` as used here, `eu10 ⇄ eu13` or `eu20 ⇄ eu22`).
2. **The same entitlements in both** [R1][R3]: SAP HANA Cloud (`hana-cloud`), SAP HANA Schemas & HDI Containers (`hana` / `hdi-shared`), Authorization & Trust Management (`xsuaa` / `application`), and Cloud Foundry runtime memory.
3. **Primary HANA instance prerequisites:** the pairing fails if the primary uses storage auto-upsize or has snapshots. Plug-ins, an associated data lake and customer-managed keys aren't available in a multi-region DR setup [R9].
4. **Roles:**
   - **Subaccount pair:** Global Account Administrator (or Viewer), plus Subaccount Administrator or Central Disaster Recovery Administrator on **both** subaccounts [R2].
   - **CF:** Space Developer in both spaces.
5. **Tools:** `btp` CLI, `cf` CLI with the MultiApps plugin, `mbt`, and `jq` (for §7).
6. **Switching regions with the cf CLI:** each region has its own CF API endpoint, and `cf target` can't change it: it has no `-a` option and only switches org and space. To work in another region, **log in again** against that region's endpoint:
   ```sh
   cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>   # add --sso for SSO / IAS users
   ```
   The commands in this guide therefore use `cf login -a …` whenever the region changes. Copy the exact endpoint from the subaccount overview in the cockpit. Some subaccounts run on extension landscapes, such as `https://api.cf.us10-001.hana.ondemand.com`.

---

## 4. One-time setup

### 4.1 Pair the subaccounts

With the btp CLI [R2]:

```sh
btp create disaster-recovery/subaccount-pair \
  --subaccount <us10-subaccount-id> --with-subaccount <us11-subaccount-id>
btp get disaster-recovery/subaccount-pair --subaccount <us10-subaccount-id>
```

Alternatively, in the SAP BTP cockpit: *global account → Disaster Recovery → Create*. The wizard shows which service instances in the productive subaccount aren't covered by DR [R2].

### 4.2 Mirror the subaccount configuration

SAP recommends identical configurations in both subaccounts [R3]:

- **Trust:** use the **same IdP**, ideally SAP Cloud Identity Services, so users and the JWT issuer stay the same after failover [R3][R11].
- **CF org and space:** using the same names keeps the generated `xsappname` (`btp-bookshop-<org>-<space>`) and the app routes predictable.
- **Role collections:** `xs-security.json` defines the role collection **`BookshopAdmin`**, so it is created automatically when the MTA is deployed in each subaccount. **User assignments are not replicated.** Map an IdP group to `BookshopAdmin` in both subaccounts (recommended), or assign the same users in both.

### 4.3 Deploy the primary app (us10)

The primary deployment needs no DR-specific changes [R1]:

```sh
cf login -a https://api.cf.us10.hana.ondemand.com -o <org> -s <space>
npm run bd                                       # mbt build + cf deploy (all modules, incl. db-deployer)
```

**Record the IDs you'll need for pairing**, and keep them in the DR runbook, because the primary region may be unreachable when you need them later:

```sh
cf service <hana-instance-name> --guid           # primary HANA Cloud instance ID (or copy it in HANA Cloud Central)
cf service btp-bookshop-db --guid                # primary HDI service instance ID
```

> The HANA Cloud instance itself isn't part of `mta.yaml`. It's created once, in HANA Cloud Central or with `cf create-service hana-cloud hana …`, and mapped to the CF space.

### 4.4 Create the paired HANA Cloud replica (us11)

Create the replica in the DR subaccount, with the **same size** as the primary [R1][R8]:

```sh
cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
cat > pair.json <<'EOF'
{
  "data": { "memory": 16, "vcpu": 1, "storage": 80, "edition": "cloud", "systempassword": "<password>" },
  "dr_setup": { "op": "pair", "values": ["<primary-hana-instance-id>"] }
}
EOF
cf create-service hana-cloud hana <hana-instance-name> -c pair.json
cf service <hana-instance-name> --params         # dr_setup.dr_status: MultiRegionFailoverReady = True
```

Then configure the replica's **region-specific settings**. They are not shared with the source, and you can set them before any failover [R9][R11]:

- **Instance mapping:** map the replica to the DR subaccount or CF org/space, so HDI containers in the DR space are created on it.
- **Allowed connections:** include the CF egress IPs of `us11` **and of every external client**, such as the third region `us20` in §7.
- **Private link**, if you use it.
- **Identity providers:** if the DR region uses a different X.509 CA or JWT/SAML issuer, create the extra provider on the **primary** while it is still writable, so it gets replicated [R11].

Optional safety net: regularly create cloning-template backups of the primary into a Data Lake Files instance in the DR region. This is mandatory on SAP Cloud Infrastructure regions, where backups aren't replicated [R9].

### 4.5 Deploy the secondary app (us11)

Compared with the primary, the secondary deployment differs in three ways [R1]:

1. **Pair the HDI container** with the primary HDI instance (`dr_setup.op = pair`).
2. **Don't deploy `btp-bookshop-db-deployer`.** The content is already replicated, and the deployer would try to write to the read-only replica.
3. **Keep the apps stopped**, to avoid unintended activation.

The DR-specific settings are in the MTA extension descriptor [`dr-secondary.mtaext`](../dr-secondary.mtaext) at the repo root. Before deploying, replace `<primary-hdi-service-instance-id>` with the GUID of `btp-bookshop-db` in the current primary subaccount. Don't commit the real GUID, because it changes with every failover and re-protection. Fill in a git-ignored copy instead (`sed 's/<primary-hdi-service-instance-id>/<guid>/' dr-secondary.mtaext > dr-secondary.local.mtaext`) and pass that to `cf deploy -e`:

```yaml
_schema-version: "3.3"
ID: btp-bookshop.dr-secondary
extends: btp-bookshop

modules:
  - name: btp-bookshop-srv
    parameters:
      no-start: true
  - name: btp-bookshop
    parameters:
      no-start: true

resources:
  - name: btp-bookshop-db
    parameters:
      config:
        dr_setup:
          op: pair
          values: ["<primary-hdi-service-instance-id>"]
```

Deploy only the srv and approuter modules. 🔶 validate: check that the selected modules' resources (`btp-bookshop-auth`, `btp-bookshop-db`) are still processed and that `btp-bookshop-db-deployer` is skipped:

```sh
npm run build                                    # same mtar as the primary
cf deploy mta_archives/btp-bookshop.mtar -e dr-secondary.local.mtaext --no-start \
  -m btp-bookshop-srv -m btp-bookshop
cf service btp-bookshop-db --params              # dr_setup.dr_status: MultiRegionFailoverReady = True
cf apps                                          # btp-bookshop, btp-bookshop-srv: stopped; no db-deployer
```

> SAP's example removes the db-deployer module and its references from `mta.yaml` for the secondary instead [R1]. A separate descriptor works too. The extension approach above keeps one `mta.yaml` for both sides.

**Every later release** has to be deployed in **both** regions: the primary as usual, and the secondary with the command above. Database changes reach the secondary only through replication, because the db-deployer runs in the primary only.

### 4.6 Stable URL (optional, recommended)

Without a custom domain, the app URL changes on failover, from `…cfapps.us10.hana.ondemand.com` to `…cfapps.us11.hana.ondemand.com`. To keep one URL:

- **Custom domain:** register a custom domain (for example `bookshop.example.com`) in both regions with SAP Custom Domain Service, and switch the DNS CNAME on failover.
- **Traffic manager:** alternatively, put a global traffic manager in front of both approuters. See the reference architectures [R13].

Also add the custom domain to the xsuaa `redirect-uris` in `mta.yaml`.

### 4.7 Variant: secondary database only (no standby apps in us11)

✅ Validated in a DR drill (2026-12-18): failover, repoint the us20 UPS, re-protect into us10.

Use this variant when users only ever use the app in **us10 and us20**, and us20 follows the database through `btp-bookshop-db-ups` (§7). After a failover, us20 switches to the us11 database and keeps serving users, so standby apps in us11 are never started.

The §4.5 deploy does two separate things. In this variant you keep the first and skip the second:

| Part of §4.5 | In this variant | Why |
|---|---|---|
| Paired HDI instance `btp-bookshop-db` in us11 | **Required** | HANA replication copies the container's schema and data, but only a paired HDI instance makes a us11 service instance own that container. Without it: no re-protect (the us10 `dr-secondary.local.mtaext` deploy needs the us11 `btp-bookshop-db` GUID to pair with), no db-deployer while us11 is the primary, and only §7.2 option A for the us20 UPS (unmanaged credentials) instead of §7.3 option B. |
| Stopped srv and approuter apps (and `btp-bookshop-auth`) in us11 | **Skipped** | Only a standby; users go to us10 or us20. |

#### Setup: create only the HDI pair in us11

After §4.4 (the us11 HANA replica exists, is mapped to the us11 space and shows `MultiRegionFailoverReady = True`), create the paired HDI instance directly, without the MTA:

```sh
cf login -a https://api.cf.us10.hana.ondemand.com -o <org> -s <space>
cf service btp-bookshop-db --guid                # the primary HDI ID

cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
cf create-service hana hdi-shared btp-bookshop-db \
  -c '{"dr_setup":{"op":"pair","values":["<us10-btp-bookshop-db-guid>"]}}'
until cf service btp-bookshop-db | grep -Eq 'create (succeeded|failed)'; do sleep 15; done
cf service btp-bookshop-db --params              # dr_setup.dr_status: MultiRegionFailoverReady = True
```

This passes the same parameters that `dr-secondary.local.mtaext` would. Releases need nothing in us11: the db-deployer runs in us10 and replication carries the changes.

#### Failover (instead of §5.4–§5.5)

1. §5.1–§5.3 unchanged: decide, stop the us10 apps if reachable, promote the us11 HANA instance, then `btp-bookshop-db`.
2. **Don't start any apps in us11.** There are none.
3. Repoint the us20 UPS with a new service key on the promoted us11 instance (§7.3, option B) and restart `btp-bookshop-srv` in us20. Users carry on in us20.
4. Check the HANA settings that aren't replicated (instance mapping, allowed connections including the us20 egress IPs, private link), as in §5.3.

#### Releases while us11 is the primary

Deploy only the db-deployer to us11, then the app to us20 with the same `mtar`:

```sh
cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
cf deploy mta_archives/btp-bookshop.mtar -m btp-bookshop-db-deployer
# also creates btp-bookshop-auth in us11; harmless, no app uses it

cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
cf deploy mta_archives/btp-bookshop.mtar -e dr-ups.mtaext -m btp-bookshop-srv -m btp-bookshop
```

#### Re-protect into us10 (§6.2, unchanged)

Follow §6.2 as written: deactivate the old pairs from us11 and wait, verify, delete the orphaned us10 `btp-bookshop-db`, create the new us10 HANA replica, then deploy us10 with `dr-secondary.local.mtaext` and the **us11** `btp-bookshop-db` GUID. That creates the new paired HDI instance in us10 and the us10 apps, stopped.

- **Users on us10 while us11 is still the primary?** Start the us10 apps only after a failback (§6.3). Until then us10 holds a read-only replica.
- **Failback to us10** (§6.3): promote the us10 HANA instance and `btp-bookshop-db`, `cf start` the us10 apps, and repoint the us20 UPS back to us10 (§7.3 in the other direction). No redeploy is needed: the us10 apps are already bound to the promoted container. Then re-protect us11: deactivate the pairs from us10 and wait (§6.2 steps 2–3, roles swapped), delete the orphaned us11 `btp-bookshop-db` (its name is needed again), create a new us11 HANA replica (§4.4), and repeat the HDI-only setup above, paired with the us10 `btp-bookshop-db` GUID.

---

## 5. Failover runbook (primary us10 → DR us11)

Times are indicative only.

### 5.1 Decide (T+0)

- **Confirm the outage** and that the DR region is healthy. The failover is **one-way**: afterwards the old primary can't simply become the replica again (§6).
- **Choose a strategy.** SAP BTP describes **planned** (no data loss, waits for replication) and **forced** (immediate, data loss possible) failover [R10]. The SAP HANA Cloud reference currently accepts only `forced` for `promote` [R8]. Use `forced`; for a drill, stop the apps first (5.2) so nothing is written that could be lost.
- **Tell users** about the outage and the possible data-loss window (RPO = the replication lag at the time of the disaster).

### 5.2 Stop the primary app, if the primary region is still reachable

This avoids split-brain writes:

```sh
cf login -a https://api.cf.us10.hana.ondemand.com -o <org> -s <space>
cf stop btp-bookshop; cf stop btp-bookshop-srv
```

### 5.3 Promote the database layer (T+5 min)

Run these in the DR subaccount, HANA instance first, then the HDI instance [R1][R8]:

```sh
cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
cf update-service <hana-instance-name> -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
cf service <hana-instance-name>                  # wait for "update succeeded"
cf update-service btp-bookshop-db -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
cf service btp-bookshop-db                       # wait for "update succeeded"
```

> The *Promoting the Secondary HANA Cloud Instance* step in [R1] currently shows an `mta.yaml` snippet instead of the parameters. The HANA command above comes from the SAP HANA Cloud reference [R8] and the BTP failover page [R10].

After promotion:

- The instances are **detached**: still paired, but no longer replicating [R9].
- **Re-enable** HA, NZDO or ECN on the promoted instance if you need them [R9].
- **Check** the instance mapping, allowed connections and private link of the promoted instance (§4.4).

### 5.4 Start the DR app (T+15 min)

Start the CAP modules manually [R1]:

```sh
cf start btp-bookshop-srv
cf start btp-bookshop
cf logs btp-bookshop-srv --recent                # no HANA connection errors
```

🔶 validate: if `btp-bookshop-srv` can't connect with the binding it got while the HDI instance was still a replica, refresh the binding:

```sh
cf unbind-service btp-bookshop-srv btp-bookshop-db
cf bind-service btp-bookshop-srv btp-bookshop-db
cf restage btp-bookshop-srv
```

### 5.5 Verify and switch users (T+20 min)

1. Open `https://<org>-<space>-btp-bookshop.cfapps.us11.hana.ondemand.com` and log in.
2. Check the user dialog for the `admin` role, and that the books and stock look right.
3. In **Manage inventory**, save a test change, to prove the database is writable.
4. Switch users over: update the DNS record of the custom domain or the traffic manager (§4.6), or publish the DR URL.
5. Reconnect the third-region app (§7.2).

### 5.6 Reconcile data (when the old primary is readable again)

A forced failover may lose the last changes. You are responsible for finding and resolving any data conflicts [R10]:

- Once the pairing is deactivated (§6.2), the old primary is a standalone instance that keeps its data [R6].
- Compare its `btp-bookshop-db` tables with the promoted instance, for example `Books.stock` or orders after the failover time, and re-apply what is missing.
- `modifiedAt` / `createdAt` (from `managed`) help to find recent changes.

---

## 6. After failover: create a new secondary (re-protect)

### 6.1 Where does the new secondary go?

| Option | Possible? | Why |
|---|---|---|
| A new HANA/HDI secondary in **the old primary region (us10)**, in the **old primary subaccount** | ✅ **Recommended** | `us10` is the only paired region of `us11` [R4]. The subaccount pair still exists, and BTP doesn't care which subaccount is "productive" [R3]. |
| A new subaccount in us10 | ✅ but more work | A subaccount can only be in one pair. You'd have to deactivate all instance pairs, delete the subaccount pair and create a new one [R2][R7]. |
| Any other region (for example us20) | ❌ | It isn't the BTP-defined pair of us11 [R4]. |
| **Reuse the old primary HANA instance / HDI container** as the replica | ❌ | Detached instances can't be re-paired. A pairing is created only together with a new secondary instance [R6][R9]. |

So **you can reuse the previous primary region and subaccount, but not its database instances**. The old primary HANA instance is useful only for data reconciliation (§5.6); delete it afterwards.

### 6.2 Steps (once us10 is back online)

1. **Make sure the old primary app is stopped** (`cf stop btp-bookshop btp-bookshop-srv` in us10). It must never write to the old database again.

2. **Deactivate the pairings, and wait for each to finish.** Run this in **us11**, the side you'll keep. Promotion only *detaches* a pair; until it's deactivated, the promoted instance can't be the primary of a new pair (the redeploy in step 7 fails with `has been paired`). Afterwards both instances are standalone and keep their data [R6][R8]. `cf update-service` returns at once and the work runs in the background, so poll the last operation before moving on:
   ```sh
   cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
   # HDI first, then HANA
   cf update-service btp-bookshop-db -c '{"dr_setup":{"op":"deactivate","values":[]}}'
   until cf service btp-bookshop-db | grep -Eq 'update (succeeded|failed)'; do sleep 15; done
   cf update-service <hana-instance-name> -c '{"dr_setup":{"op":"deactivate","values":[]}}'
   until cf service <hana-instance-name> | grep -Eq 'update (succeeded|failed)'; do sleep 30; done
   ```
   Unpairing only works when both instances are running [R9]. If the old primary can't be started, or an update ends in `update failed`, contact SAP support before deleting anything.

3. **Verify the deactivation on both sides** before any cleanup:
   ```sh
   # in us11, then again in us10
   cf service btp-bookshop-db                 # last operation: update succeeded
   cf service btp-bookshop-db --params        # dr_setup no longer shows a pair / dr_status
   cf service <hana-instance-name> --params
   ```
   🔶 The exact `--params` layout after deactivation isn't validated here; what matters is that no pairing is reported. Don't go on while either side still shows the pair: deleting the us10 instance now can leave a stale pair record on the us11 instance, which only SAP support can clear.

4. **Reconcile the data** from the old primary (§5.6).

5. **Clean up the old primary database in us10.** Paired instances can't be deleted; after deactivation they can [R9].
   1. Delete the old HDI service instance. Its name, `btp-bookshop-db`, is needed again for the new paired instance:
      ```sh
      cf login -a https://api.cf.us10.hana.ondemand.com -o <org> -s <space>
      cf unbind-service btp-bookshop-srv btp-bookshop-db
      cf delete-service btp-bookshop-db
      ```
   2. Remove the old HANA instance's mapping to the us10 space, then delete the instance (or keep it until reconciliation is done).
   3. Keep `btp-bookshop-auth`. Deleting it would also delete the `BookshopAdmin` role collection and its user assignments.

6. **Create the new HANA replica in us10**, paired with the **promoted us11** instance. This is §4.4 with the roles swapped:
   ```sh
   cf service <hana-instance-name> --guid        # in us11: the new primary ID
   # in us10:
   cf create-service hana-cloud hana <hana-instance-name> -c pair.json   # values: ["<us11-hana-instance-id>"]
   ```
   Then map it to the us10 space and set allowed connections (us10 and third-region IPs).

7. **Redeploy the app in us10 as the secondary.** Use §4.5 with `<us11-btp-bookshop-db-guid>` in `dr-secondary.local.mtaext`, `--no-start`, and without the db-deployer:
   ```sh
   cf deploy mta_archives/btp-bookshop.mtar -e dr-secondary.local.mtaext --no-start \
     -m btp-bookshop-srv -m btp-bookshop
   cf stop btp-bookshop; cf stop btp-bookshop-srv   # no-start doesn't stop apps that are already running
   cf service btp-bookshop-db --params              # MultiRegionFailoverReady = True
   ```

   **Troubleshooting: `CDR generic validations failed: service instance <guid> has been paired; it can not be used to create a instance pair`.** The `<guid>` is the us11 instance (check with `cf service btp-bookshop-db --guid` in us11); it still holds the old pair. The usual causes are a skipped or unfinished step 2 (deactivated only HANA, or the update was still running) or the us10 instance being deleted before the deactivation finished. Fix:
   ```sh
   # 1. us11: deactivate the HDI pair and wait, then check --params (steps 2-3)
   cf update-service btp-bookshop-db -c '{"dr_setup":{"op":"deactivate","values":[]}}'
   until cf service btp-bookshop-db | grep -Eq 'update (succeeded|failed)'; do sleep 15; done
   cf service btp-bookshop-db --params
   # 2. us10: abort the failed deploy and remove a half-created instance, if any
   cf deploy -i <operation-id> -a abort
   cf services                                      # btp-bookshop-db "create failed"?
   cf delete-service btp-bookshop-db -f
   # 3. us10: run the deploy of step 7 again
   ```
   If the deactivation fails because the us10 partner no longer exists, or `--params` shows no pair and the deploy still fails, the pair record is stale on the SAP side. Open an SAP support ticket with the instance GUID and the CDR request IDs from the deploy log.

8. **From now on us11 is the primary.** Deploy releases there with the full MTA, including the db-deployer, and to us10 as the secondary.

### 6.3 Failback to us10 (optional)

A failback is the same procedure again, in the reverse direction: §5 from us11 to us10, then §6.2. Because the apps are identical in both regions, a failback isn't required [R12].

If you do want us10 as the primary again:

- Do it in a **planned window**.
- Stop the us11 apps first and wait until replication has caught up: `dr_status` is ready, and the replica's `M_SERVICE_REPLICATION_SECONDARY` view shows no lag [R11].
- Then promote. With the apps stopped, the `forced` promotion loses nothing.

---

## 7. Third subaccount connected through a user-provided service

**Scenario:** an app in a third subaccount (`us20`, not part of the pair) uses the bookshop data directly from the HDI container of the current primary. It can be `btp-bookshop` itself, deployed with `dr-ups.mtaext` (§7.5), or any other app. It uses a **user-provided service** (`btp-bookshop-db-ups`) whose credentials came from a service key on the primary `btp-bookshop-db`:

```sh
# us10 (primary), done once:
cf create-service-key btp-bookshop-db third-region-key
cf service-key btp-bookshop-db third-region-key | sed -n '/{/,$p' | jq '.credentials' > ups.json
# us20:
cf create-user-provided-service btp-bookshop-db-ups -p ups.json -t hana   # tag 'hana': CAP finds the DB binding by it
# then deploy btp-bookshop with dr-ups.mtaext (§7.5), or bind any other app:
#   cf bind-service <app> btp-bookshop-db-ups && cf restage <app>
```

The credentials contain `host`, `port`, `url` (JDBC), `user` / `password`, `hdi_user` / `hdi_password`, `schema`, `certificate` and `database_id`.

After a failover:

- **The user, password and schema still work.** The database, including its user store, was replicated, so they are the same on the promoted instance [R11].
- **The endpoint does not.** `host`, `url` and `database_id` still point at the **old** primary, which has a different SQL endpoint and instance ID [R9][R11].

So yes: **updating the UPS to the failover HDI container is the right approach.** There are two ways to do it.

### 7.1 Before any failover (preparation)

- **Allowed connections:** add the `us20` CF egress IPs to the allowed connections of **both** HANA instances. They are region-specific and **not replicated** [R9][R11].
- **Don't point the UPS at the replica while replication is active.** Logon attempts fail on the read-only replica, can **lock the DB user**, and the lock then also breaks the connection to the primary. HDI broker credentials "can only be used after a failover" [R11].
- **Keep the promoted endpoint ready:** in HANA Cloud Central (us11), copy the replica's **SQL endpoint** (`<id>.hana.prod-us11.hanacloud.ondemand.com:443`) and its instance ID, and keep both in the runbook.
- **Client version:** with SAP HANA Client 2.28 or later, `siteType` defaults to `PRIMARY`. That's fine after promotion, but connecting to the replica earlier would need `SECONDARY` or `ANY` [R11].

### 7.2 After failover, option A: same user, new endpoint (fastest)

Update only the endpoint fields and keep the replicated user and password:

```sh
NEW_HOST=<promoted-instance-id>.hana.prod-us11.hanacloud.ondemand.com
NEW_DB_ID=<promoted-hana-instance-id>
jq --arg h "$NEW_HOST" --arg id "$NEW_DB_ID" '
  .host = $h | .database_id = $id
  | .url = (.url | sub("//[^:/]+"; "//" + $h))' ups.json > ups-us11.json
cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
cf update-user-provided-service btp-bookshop-db-ups -p ups-us11.json   # replaces all credentials
cf restart btp-bookshop-srv                                            # apps read VCAP_SERVICES at start
```

`cf update-user-provided-service -p` replaces **all** credentials, so always pass the complete JSON.

**Caveat:** the DB user belongs to a service key of the **old** primary's HDI instance, and no service key in us11 manages it. The HDI broker in us11 can't rotate or delete it. Deleting the old key or instance in us10 (§6.2 step 5) only affects the old, standalone database. 🔶 validate. Treat option A as the immediate fix and follow up with option B.

### 7.3 After failover, option B: new service key on the promoted HDI instance (clean)

This works once `btp-bookshop-db` in us11 is promoted (§5.3):

```sh
cf login -a https://api.cf.us11.hana.ondemand.com -o <org> -s <space>
cf create-service-key btp-bookshop-db third-region-key
cf service-key btp-bookshop-db third-region-key | sed -n '/{/,$p' | jq '.credentials' > ups-us11.json
cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
cf update-user-provided-service btp-bookshop-db-ups -p ups-us11.json
cf restart btp-bookshop-srv
```

The DB user is now a new one, managed by the current primary's HDI instance. If the third-region app grants privileges to that user or refers to it by name, re-apply those grants.

### 7.4 After re-protection and failback

- **Re-protection (§6)** doesn't change the primary, so the UPS stays on us11.
- **Failback (§6.3)** means repeating §7.2 or §7.3 in the other direction.
- Script the UPS switch (for example the `jq` command above, parameterized with the target region) so it's part of every DR drill.

**Alternative without UPS changes:** if the third app could use a stable DNS name instead of the HANA host, you'd still need a SQL proxy. HANA Cloud's TLS certificate is issued for the `hanacloud.ondemand.com` host, so a plain CNAME breaks host-name validation. In practice, updating the UPS is the simpler and supported route.

### 7.5 Deploy btp-bookshop in the third subaccount (`dr-ups.mtaext`)

[`dr-ups.mtaext`](../dr-ups.mtaext) deploys the **same** `mtar` in a third region or subaccount. There, the app uses the primary's database through the existing user-provided service `btp-bookshop-db-ups` instead of its own HDI container:

| Resource / module | Primary and secondary (`mta.yaml`, `dr-secondary.mtaext`) | Third region (`dr-ups.mtaext`) |
|---|---|---|
| `btp-bookshop-db` (HDI container) | active, bound to srv | **inactive**: not created, not bound |
| `btp-bookshop-db-ups` (`org.cloudfoundry.existing-service`) | **inactive** | active, bound to srv |
| `btp-bookshop-db-deployer` | primary only | **not deployed** (`-m`): schema and content come from the primary |
| `btp-bookshop-auth`, `btp-bookshop` (approuter) | deployed | deployed: own xsuaa and URL in the third subaccount |

**Why `mta.yaml` declares the UPS resource.** An extension descriptor can only add or overwrite **parameters and properties** of existing modules and resources [R16]. It can't change a resource's `type`, for example from HDI container to existing service, and it can't add resources. So `mta.yaml` declares `btp-bookshop-db-ups` as an existing service with `active: false`, and `btp-bookshop-srv` requires it. An inactive resource is neither created nor bound [R17], so the primary and secondary deployments don't change. `dr-ups.mtaext` only switches the two `active` flags.

#### Prerequisites in the third subaccount

1. **The UPS exists** in the target space, named `btp-bookshop-db-ups`, with the HDI credentials of the **current primary** and the tag **`hana`** (see the start of §7). CAP binds the database by that tag, because `cds.requires.db.kind` is `hana`.
   - If the UPS has a different name, set `parameters.service-name` for `btp-bookshop-db-ups` in the extension.
2. **The current primary allows connections** from the third region's CF egress IPs, and so does the replica (§7.1).
3. **The same IdP trust** as the primary. Assign the `BookshopAdmin` role collection (created by the deployment) to the admins, or map an IdP group to it.

#### Deploy

```sh
npm run build                                     # same mtar as primary and secondary
cf login -a https://api.cf.us20.hana.ondemand.com -o <org> -s <space>
cf service btp-bookshop-db-ups                    # must exist: type user-provided, tags: hana
cf deploy mta_archives/btp-bookshop.mtar -e dr-ups.mtaext \
  -m btp-bookshop-srv -m btp-bookshop
```

`-m` deploys only srv and the approuter. Don't deploy `btp-bookshop-db-deployer` here:

- it requires the HDI container, which is inactive in this extension
- the schema belongs to the primary deployment
- the UPS holds a runtime user, not an HDI deploy user

#### Verify

```sh
cf services                                       # no btp-bookshop-db instance in this space
cf env btp-bookshop-srv | grep -A3 '"user-provided"'   # btp-bookshop-db-ups is bound
cf logs btp-bookshop-srv --recent                 # no HANA connection errors
```

Then open the approuter URL (`cf app btp-bookshop`) and check that the shop lists the same books as the primary.

#### Operating notes

- **Shared data, cross-region access.** Orders and **Manage inventory** changes made in the third region are written to the **primary** database, so all regions see the same stock. Expect higher latency, because every query crosses regions.
- **Release order.** Deploy releases to the primary first: its db-deployer migrates the schema. Then deploy the third region with the same `mtar`, so the srv model matches the schema.
- **Failover.** After §5, update `btp-bookshop-db-ups` to the promoted instance and `cf restart btp-bookshop-srv` (§7.2 or §7.3). No redeploy is needed.
- 🔶 validate in a drill:
  - the module selection with `-m` together with the `active` switches
  - that the deployer binds the existing user-provided service

---

## 8. Drill checklist

| # | Check | Why |
|---|---|---|
| 1 | Subaccount pair exists; `dr_status` `MultiRegionFailoverReady=True` on the HANA and HDI instances | Pairing works and replication is active [R6]. |
| 2 | Secondary MTA deploy skips `btp-bookshop-db-deployer` and leaves the apps stopped | Prevents writes to the read-only replica [R1]. 🔶 validate the `-m` module selection. |
| 3 | IdP group → `BookshopAdmin` mapping in both subaccounts | Admins can manage inventory right after failover. |
| 4 | Allowed connections on both instances include us10, us11 and us20 egress IPs | Not replicated [R9]. |
| 5 | Primary HANA / HDI IDs and the replica SQL endpoint recorded in the runbook | Needed when the primary region is down. |
| 6 | srv connects after promotion without a rebind | 🔶 validate (§5.4). |
| 7 | UPS switch script (§7) tested; no logon attempts against the replica before failover | Avoids locked DB users [R11]. |
| 8 | Third-region deploy with `dr-ups.mtaext` binds `btp-bookshop-db-ups` and creates no HDI container | 🔶 validate (§7.5). |
| 9 | Drills run on a separate non-productive pair | Failover is one-way, and re-protecting means new instances and a full initial replication (§6). |

---

## 9. Command summary

| Step | Where | Command |
|---|---|---|
| Pair subaccounts | btp CLI | `btp create disaster-recovery/subaccount-pair --subaccount <prod> --with-subaccount <dr>` |
| Create HANA replica | DR | `cf create-service hana-cloud hana <name> -c '{"data":{…},"dr_setup":{"op":"pair","values":["<primary-hana-id>"]}}'` |
| Deploy secondary | DR | `cf deploy <mtar> -e dr-secondary.local.mtaext --no-start -m btp-bookshop-srv -m btp-bookshop` |
| HDI pair only (§4.7) | DR | `cf create-service hana hdi-shared btp-bookshop-db -c '{"dr_setup":{"op":"pair","values":["<primary-hdi-guid>"]}}'` |
| Release, DB only (§4.7) | us11 as primary | `cf deploy <mtar> -m btp-bookshop-db-deployer` |
| Pair status | DR | `cf service <name> --params` |
| Promote | DR | `cf update-service <name> -c '{"dr_setup":{"op":"promote","values":["forced"]}}'` (HANA, then HDI) |
| Start app | DR | `cf start btp-bookshop-srv; cf start btp-bookshop` |
| Deactivate pairing | either | `cf update-service <name> -c '{"dr_setup":{"op":"deactivate","values":[]}}'` |
| Deploy third-region app | us20 | `cf deploy <mtar> -e dr-ups.mtaext -m btp-bookshop-srv -m btp-bookshop` |
| Repoint third app | us20 | `cf update-user-provided-service btp-bookshop-db-ups -p <creds.json>; cf restart btp-bookshop-srv` |

---

## 10. References

| Ref | Title | URL |
|---|---|---|
| R1 | SAP BTP Multi-Region Guide – An Example of Multi-Region CAP Application | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/example-of-multi-region-cap-application |
| R2 | Configure Subaccount Pairs · Using the BTP CLI · Create Subaccount Pairs (cockpit) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/configure-subaccount-pairs · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/how-to-create-multi-region-setup-on-btp · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/create-subaccount-pairs |
| R3 | Multi-Region Redundant Setup (shared responsibility, what to mirror, roles unchanged on failover) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/multi-region-redundant-setup |
| R4 | Region Pairs | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/btp-multi-region-pairs |
| R5 | Services with Built-In Multi-Region Support | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/btp-services-with-built-in-multi-region-support |
| R6 | Configure Service Instance Pairs (`dr_setup` pair, `dr_status`) · Deactivate Service Instance Pairs | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/configure-service-instance-pairs · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/deactivate-service-instance-pairs |
| R7 | Delete Subaccount Pairs · Multi-Region Redundant Teardown | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/delete-multi-region-subaccounts-pairing-using-cockpit · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/viewing-multi-region-dr-pair-details |
| R8 | SAP HANA Cloud – Configure Multi-Region Disaster Recovery for SAP HANA Database (`pair` / `promote` `forced` / `deactivate`) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/configure-multi-region-disaster-recovery-for-sap-hana-database |
| R9 | SAP HANA Cloud – Multi-Region Disaster Recovery (pairing, detached state, restrictions, region-specific configurations) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/multi-region-disaster-recovery |
| R10 | Trigger a Failover to the Paired Region (planned vs. forced) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/how-to-manage-multi-region-subaccounts-pairing-using-cockpit |
| R11 | SAP HANA Cloud – Connecting to the Secondary Region Replica Instance (replicated user store, HDI credential caution, `siteType`, IP restrictions) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/connecting-to-secondary-region-replica-instance |
| R12 | Implementing Failover · Decide on the Failback | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/implementing-failover · https://help.sap.com/docs/btp/sap-btp-multi-region-guide/decide-on-failback |
| R13 | Reference Architectures for Failover Scenarios (traffic routing samples) · SAP Architecture Center – Multi-Region HA/DR | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/reference-architectures-for-failover-scenarios · https://architecture.learning.sap.com/docs/ref-arch/bbfc34 |
| R14 | SAP HANA Cloud – Remote Source Connections After Multi-Region Failover (SDA / RTR, Data Access Agents) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/troubleshooting-after-multi-region-failover |
| R15 | Multi-tenant variant of this app: `doc/multi-tenant-across-region-disaster-recovery-setup.md` | `../btp-bookshop-mte` |
| R16 | SAP BTP – Defining MTA Extension Descriptors (add or overwrite parameters and properties) | https://help.sap.com/docs/btp/sap-business-technology-platform/defining-mta-extension-descriptors |
| R17 | SAP BTP – MTA Resources (`active: false`, `org.cloudfoundry.existing-service`) | https://help.sap.com/docs/btp/sap-business-technology-platform/resources |

The SAP Help pages were read on 2026-12-16. Multi-region DR on SAP BTP is evolving: subaccount-level failover and planned failover for HANA Cloud may change these steps, so re-check the pages before implementing.
