# Cross-region DR for btp-bookshop: deployment options (service binding vs. UPS)

| | |
|---|---|
| **Applies to** | `btp-bookshop`, a single-tenant CAP Node.js MTA (`btp-bookshop-srv`, `btp-bookshop-db-deployer`, approuter `btp-bookshop`; services `btp-bookshop-auth`, `btp-bookshop-db`). |
| **Regions** | `us10` (AWS US East) primary · `us11` (AWS US West) HANA Cloud DR pair · `us20` (Azure US West) third region. |
| **Status** | 2026-12-18. Option B's HDI-pair-only secondary is validated in a DR drill. Steps marked 🔶 validate go beyond that drill. |

`-db` below is the HDI service instance `btp-bookshop-db`; `hana-cloud` is the name of the HANA Cloud instance in the CF space (the same name in us10 and us11).

---

## 1. Overview: what we try to achieve

The goal is **cross-region disaster recovery for SAP HANA Cloud**: if us10 is lost, the bookshop data must be available in another region with little data loss, and users must be able to keep working.

SAP HANA Cloud gives us the database part: an asynchronous, active-passive **replica in the BTP-defined paired region** (`us10 ⇄ us11`, the same hyperscaler), plus a **paired HDI container** (`dr_setup` on `-db`). After a failover the replica is promoted to primary; later a new replica is created in the old region (re-protect), and the roles can be swapped back (re-elect).

How the **CAP app** (and SAP Build Work Zone, which shows its UI) reaches the database decides what a failover looks like for users. There are two options:

- **A · Service binding:** the CAP app runs next to the database, in us10 and as a stopped standby in us11, bound to the local `-db`. This is the SAP standard approach ([An Example of Multi-Region CAP Application](https://help.sap.com/docs/btp/sap-btp-multi-region-guide/example-of-multi-region-cap-application)).
- **B · User-provided service (UPS):** the CAP app runs in a third region (us20, possibly another hyperscaler) and connects to whichever HANA Cloud instance is primary through the UPS `btp-bookshop-db-ups` ([`dr-ups.mtaext`](../dr-ups.mtaext)). The database DR is the same as in A.

![US map: us10 (AWS US East) primary with HANA Cloud source; us11 (AWS US West, options A and B) with the HANA Cloud replica and paired -db, plus stopped standby apps for option A; us20 (Azure US West, option B) with Work Zone and the CAP app connected through the UPS to the current primary](img/dr-options-map.png)

## 2. Option A vs. option B

| | A · Service binding | B · UPS |
|---|---|---|
| **Description** | Tightly coupled with the HANA Cloud db module: the CAP app is bound to the HDI instance `-db` in its own space. The SAP standard HA/DR guide documents this approach ([An Example of Multi-Region CAP Application](https://help.sap.com/docs/btp/sap-btp-multi-region-guide/example-of-multi-region-cap-application)). | Loosely coupled connection between the CAP app and HANA Cloud through a user-provided service (`btp-bookshop-db-ups`, tag `hana`) holding the HDI credentials. |
| **Work Zone / CAP app location** | The CAP app and HANA Cloud stay within the **same region and hyperscaler** (us10 + us10, us11 + us11). | The CAP app and HANA Cloud can be deployed **across regions on different hyperscalers** (for example Work Zone and the CAP app in us20 on Azure, HANA Cloud in us10 or us11 on AWS). |
| **Initial setup** | CAP app **and** db module with `dr_setup` config deployed in the secondary region ([`dr-secondary.mtaext`](../dr-secondary.mtaext)). | CAP app with the UPS deployed in the 3rd region (us20, [`dr-ups.mtaext`](../dr-ups.mtaext)) **plus** the db module with `dr_setup` config in the secondary region (no standby apps in secondary region). |
| **Work Zone / CAP app availability** | The standby Work Zone / CAP app in us11 is **not accessible** while in standby. It can only fail over and get activated **after** the HANA Cloud failover/promotion in us11, so only **active/passive** is possible. Work Zone **can't fail over independently**: an isolated Work Zone outage in us10 (more frequent than a HANA Cloud or AWS region outage) isn't covered by this DR setup, unless you also fail over the healthy HANA Cloud instance. | The Work Zone / CAP app in us20 can be **active regardless** of the primary/secondary HANA Cloud status, so **active/active** is supported (us20 together with us10). The app's own failover **doesn't depend on HANA Cloud**; a HANA failover only needs a UPS repoint. |
| **Credentials** | Managed by the HDI broker binding; rotated with the binding. | Copied into the UPS from a service key. After a failover the UPS keeps using the replicated DB user, which no HDI broker in the new primary region manages; to rotate, create new service keys on the current primary and recreate the UPS. |
| **Network** | Local: HANA allowed connections include the region's own CF egress IPs. | Cross-region: **both** HANA instances must allow the us20 egress IPs (not replicated). Every SQL call crosses regions, so expect higher latency. |

## 3. DR stages

![DR stages: 1 initial setup, 2 failover, 3 cleanup, 4 re-protect, 5 re-elect, then back to initial setup in us11](img/dr-stages.png)

1. **Initial setup:** create the secondary HANA Cloud instance with `dr_setup` in the secondary region us11, within the same hyperscaler, and a paired `-db`.
2. **Failover:** stop all apps in the primary region us10, promote HANA Cloud and the `-db` module in us11, and (option B) repoint the UPS in us20 to us11.
3. **Cleanup:** when us10 comes back, deactivate the `dr_setup` pairs of HANA Cloud and `-db`, reconcile data, then delete the obsolete old primary HANA database and the obsolete `-db` in us10.
4. **Re-protect:** create a new secondary HANA Cloud instance in us10 that syncs from us11, and a new `-db` with `dr_setup` pointing at the us11 `-db` service instance ID.
5. **Re-elect:** stop all apps in us11 (if any) and us20, promote the us10 HANA instance and `-db`, bind `-db` to the us10 CAP apps, and (option B) point the us20 UPS back to us10.

After stage 5 us11 holds the obsolete instances: clean them up (stage 3 with the roles swapped) and run stage 1 in us11 again. The circle completes.

### What is replicated and what isn't

| Asset | Replicated? | Notes |
|---|---|---|
| HDI container `btp-bookshop-db`: schema, tables, data | ✅ Asynchronous | The most recent changes may be lost in a forced failover. |
| DB users and passwords, roles, X.509 / SAML / JWT providers | ✅ | The same credentials work on both instances, so the UPS user keeps working after a failover. Don't log on to the replica **while replication is active**: failed logons can lock the user, which then also breaks the primary connection. |
| HANA allowed connections, private link, instance mapping | ❌ Region-specific | Configure them separately on each instance. |
| HA (synchronous replica), near-zero-downtime operations, elastic compute nodes | ❌ | Not enabled on a promoted replica. Re-enable them if you need them. |
| CF apps, routes, xsuaa, role collection **assignments**, trust/IdP, destinations, Work Zone content | ❌ | You set these up in each subaccount yourself. |
| HANA SQL endpoint and instance ID | — | **Different** for every instance. Every client that connects without a BTP binding (the UPS) must be switched. |

## 4. Stages in detail

Every stage below shows the **common** commands first, then a table with the **additional** commands for option A and option B where they differ.

### Before you start

**Prerequisites**

1. **Two subaccounts in a BTP-defined region pair** in the same global account, here `us10 ⇄ us11` ([Region Pairs](https://help.sap.com/docs/btp/sap-btp-multi-region-guide/btp-multi-region-pairs)). Option B also needs a third subaccount (us20).
2. **The same entitlements** in us10 and us11: SAP HANA Cloud (`hana-cloud`), SAP HANA Schemas & HDI Containers (`hana` / `hdi-shared`), Authorization & Trust Management (`xsuaa` / `application`), and Cloud Foundry runtime memory.
3. **Primary HANA instance:** pairing fails if it uses storage auto-upsize or has snapshots. Plug-ins, an associated data lake and customer-managed keys aren't available with multi-region DR.
4. **Roles:** Global Account Administrator (or Viewer) plus Subaccount Administrator or Central Disaster Recovery Administrator on both paired subaccounts; Space Developer in every CF space used.

**Pair the subaccounts** (once), with the btp CLI:

```sh
btp create disaster-recovery/subaccount-pair \
  --subaccount <us10-subaccount-id> --with-subaccount <us11-subaccount-id>
btp get disaster-recovery/subaccount-pair --subaccount <us10-subaccount-id>
```

Or in the SAP BTP cockpit: *global account → Disaster Recovery → Create*. A subaccount can only be in one pair, and the pair stays in place through failover, re-protect and re-elect.

**Mirror the subaccount configuration** in us10 and us11 (and us20 for option B):

- **Trust:** the same IdP, ideally SAP Cloud Identity Services, so users and the JWT issuer stay the same after a failover.
- **CF org and space names:** the same names keep `xsappname` (`btp-bookshop-<org>-<space>`) and the app routes predictable. For option B the us20 **space name must match** the us10 space name (see `bo create-ups` below).
- **Role collections:** `BookshopAdmin` comes with each deployment of `xs-security.json`, but **user assignments aren't replicated**. Map an IdP group to `BookshopAdmin` in every subaccount.

**Tools**

- `cf` CLI with the MultiApps plugin, and `mbt`. Each region has its own CF API endpoint, and `cf target` can't change it (it has no `-a`), so switch regions with `cf login -a <api> --sso` and pick the org and space in the dialog. Copy the exact API endpoint from the subaccount overview: some subaccounts run on extension landscapes such as `https://api.cf.us10-001.hana.ondemand.com`.
- For option B, [`bo` (btp-open-cli)](https://github.com/sap-pilot/btp-open-cli/blob/main/README.md#create-service-keys). It logs in to several regions at once; `bo orgs` selects the target org for the following commands:

```sh
wget -O bo https://github.com/sap-pilot/btp-open-cli/releases/latest/download/bo-linux-amd64
chmod +x bo && mkdir -p ~/.local/bin && mv bo ~/.local/bin/   # ~/.local/bin must be on PATH
bo login --regions us10,us11,us20
```

`hana-creds.json` written by `bo create-service-keys` contains **live credentials**: keep it out of git and off shared terminals. `bo` also writes command output, secrets included, to `~/.bo/log/`.

**Allowed connections** are set in **SAP HANA Cloud Central**: open the instance `hana-cloud` → *Manage Configuration* → *Connections* → *Allowed connections*, then either allow all IP addresses or add the CF egress IPs of the regions that connect (listed per region in the SAP BTP documentation *Regions and API Endpoints*). They aren't replicated, so set them on **every** HANA instance: for option B always include **us20**.

### 4.1 Stage 1: Initial setup

**Common**

The primary is deployed in us10 with `npm run bd`. Record its IDs and keep them in the runbook, because us10 may be unreachable when you need them:

```sh
# us10: IDs of the primary instances
cf login -a https://api.cf.us10.hana.ondemand.com --sso
cf service hana-cloud --guid                    # <us10-hana-id>
cf service btp-bookshop-db --guid               # <us10-db-guid>

# us11: HANA Cloud replica, same size as the primary
cf login -a https://api.cf.us11.hana.ondemand.com --sso
cat > pair.json <<'EOF'
{
  "data": { "memory": 16, "vcpu": 1, "storage": 80, "edition": "cloud", "systempassword": "<password>" },
  "dr_setup": { "op": "pair", "values": ["<us10-hana-id>"] }
}
EOF
cf create-service hana-cloud hana hana-cloud -c pair.json
until cf service hana-cloud | grep -Eq 'create (succeeded|failed)'; do sleep 60; done
cf service hana-cloud --params                  # dr_setup.dr_status: MultiRegionFailoverReady = True
```

Then, in SAP HANA Cloud Central, map the us11 replica to the us11 space (so HDI containers there are created on it), and set its allowed connections and private link.

<table>
<tr><th>A · Service binding</th><th>B · UPS</th></tr>
<tr valign="top"><td>

Deploy the CAP app **and** the paired `-db` in us11, apps stopped, without the db-deployer (its content is replicated):

```sh
sed 's/<primary-hdi-service-instance-id>/<us10-db-guid>/' \
  dr-secondary.mtaext > dr-secondary.local.mtaext
cf deploy mta_archives/btp-bookshop.mtar \
  -e dr-secondary.local.mtaext --no-start \
  -m btp-bookshop-srv -m btp-bookshop
cf service btp-bookshop-db --params   # MultiRegionFailoverReady
cf apps                               # both apps stopped
```

Map the IdP group to `BookshopAdmin` in us11 as in us10. Every later release goes to us10 with `npm run bd` and to us11 with the command above.

</td><td>

1. Paired `-db` only in us11 (no apps):

```sh
cf create-service hana hdi-shared btp-bookshop-db \
  -c '{"dr_setup":{"op":"pair","values":["<us10-db-guid>"]}}'
until cf service btp-bookshop-db | grep -Eq 'create (succeeded|failed)'; do sleep 15; done
cf service btp-bookshop-db --params   # MultiRegionFailoverReady
```

2. Allow the us20 CF egress IPs (or all IPs) on **both** HANA instances in SAP HANA Cloud Central.

3. Service keys in us10: select the us10 org, then create a key `btp-ups` on every `-db` / `-hdi` instance in that org (not just the bookshop):

```sh
bo orgs     # select the us10 org
bo create-service-keys btp-ups --service-instances '*-db*,*-hdi*' --output hana-creds.json
```

4. UPS in us20: select the us20 org, then create one `<instance>-ups` per entry (here `btp-bookshop-db-ups`):

```sh
bo orgs     # select the us20 org
bo create-ups hana-creds.json --postfix '-ups' --tags 'hana,database,relational'
```

Each UPS goes to the space named in its entry, so the us20 space must have the same name as the us10 space; check the preview before confirming.

5. CAP app in us20 on the UPS:

```sh
cf login -a https://api.cf.us20.hana.ondemand.com --sso
cf deploy mta_archives/btp-bookshop.mtar -e dr-ups.mtaext \
  -m btp-bookshop-srv -m btp-bookshop
```

Keep `hana-creds.json` (outside the repo): stages 2 and 5 reuse it.

</td></tr>
</table>

### 4.2 Stage 2: Failover

**Common**

```sh
# us10, if still reachable: nothing may write to the old primary any more
cf login -a https://api.cf.us10.hana.ondemand.com --sso
cf stop btp-bookshop; cf stop btp-bookshop-srv

# us11: promote HANA Cloud first, then -db
cf login -a https://api.cf.us11.hana.ondemand.com --sso
cf service hana-cloud --params                  # last dr_status before promoting
cf update-service hana-cloud -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
until cf service hana-cloud | grep -Eq 'update (succeeded|failed)'; do sleep 30; done
cf update-service btp-bookshop-db -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
until cf service btp-bookshop-db | grep -Eq 'update (succeeded|failed)'; do sleep 15; done
```

`forced` doesn't wait for the replica to catch up: changes not yet replicated are lost. If either promotion fails, stop here. After the promotion the pairs are **detached** (no longer replicating). Check the us11 instance mapping, allowed connections and private link in SAP HANA Cloud Central, and re-enable HA, NZDO or ECN if you need them.

<table>
<tr><th>A · Service binding</th><th>B · UPS</th></tr>
<tr valign="top"><td>

Start the CAP apps in us11, srv first:

```sh
cf start btp-bookshop-srv
cf start btp-bookshop
cf logs btp-bookshop-srv --recent   # no HANA errors
```

🔶 If srv can't connect with the binding it got while `-db` was a replica, refresh it:

```sh
cf unbind-service btp-bookshop-srv btp-bookshop-db
cf bind-service btp-bookshop-srv btp-bookshop-db
cf restage btp-bookshop-srv
```

Switch users to the us11 URL (or the custom domain's DNS).

</td><td>

1. Make sure the us11 HANA instance allows the us20 egress IPs (or all IPs) in SAP HANA Cloud Central: settings aren't replicated.

2. Repoint the UPS: swap the database ID and domain in `hana-creds.json` and create the UPS again in us20:

```sh
OLD_ID=<us10-hana-id>   # from stage 1
NEW_ID=<us11-hana-id>   # cf service hana-cloud --guid in us11
sed -e "s/$OLD_ID/$NEW_ID/g" \
    -e 's/hna0\.prod-us10\.hanacloud\.ondemand\.com/hana.aws.hc-us11.hanacloud.ondemand.com/g' \
    hana-creds.json > hana-creds-us11.json
grep -E '"(host|url|database_id)"' hana-creds-us11.json
bo orgs     # select the us20 org
bo create-ups hana-creds-us11.json --postfix '-ups' --tags 'hana,database,relational'
```

3. Restage all `-srv` apps in us20 (they read `VCAP_SERVICES` at start):

```sh
bo restage-apps "*-srv"
```

Note: No apps are started in us11; users keep using us20.<br />
The DB user and password in `hana-creds.json` keep working because the user store is replicated.
</td></tr>
</table>

### 4.3 Stage 3: Cleanup (us10 is back online)

The same for option A and B.

```sh
# us10: make sure the old primary apps stay stopped
cf login -a https://api.cf.us10.hana.ondemand.com --sso
cf stop btp-bookshop; cf stop btp-bookshop-srv

# us11: deactivate the pairs (HDI first, then HANA) and wait for each
cf login -a https://api.cf.us11.hana.ondemand.com --sso
cf update-service btp-bookshop-db -c '{"dr_setup":{"op":"deactivate","values":[]}}'
until cf service btp-bookshop-db | grep -Eq 'update (succeeded|failed)'; do sleep 15; done
cf update-service hana-cloud -c '{"dr_setup":{"op":"deactivate","values":[]}}'
until cf service hana-cloud | grep -Eq 'update (succeeded|failed)'; do sleep 30; done
cf service btp-bookshop-db --params             # no pair any more; check us10 the same way
```

Deactivation needs **both** instances running; if the old us10 instance can't be started, or an update ends in `update failed`, contact SAP support before deleting anything. Promotion only detaches a pair: until it's deactivated, the promoted us11 `-db` can't be the primary of a new pair, and the re-protect in stage 4 fails with `has been paired; it can not be used to create a instance pair`. Don't delete anything while either side still shows the pair: that can leave a stale pair record that only SAP support can clear.

**Reconcile data.** A forced failover may lose the last changes, and resolving conflicts is your responsibility. After the deactivation the old us10 HANA instance is standalone and keeps its data: compare its `btp-bookshop-db` tables with us11 (for example `Books.stock`, or rows with `modifiedAt` / `createdAt` after the failover time) and re-apply what's missing.

**Delete the obsolete us10 instances:**

```sh
cf login -a https://api.cf.us10.hana.ondemand.com --sso
cf delete-service btp-bookshop-db -f            # its bindings and service keys go with it
# remove the old HANA instance's space mapping in SAP HANA Cloud Central, then:
cf delete-service hana-cloud -f
```

If `cf delete-service` refuses because bindings or service keys still exist, remove them first (`cf unbind-service`, `cf delete-service-key`). Keep `btp-bookshop-auth`: deleting it deletes the `BookshopAdmin` role collection and its assignments.

### 4.4 Stage 4: Re-protect (new secondary in us10)

The same for option A and B.

```sh
# us11: IDs of the current primary instances
cf login -a https://api.cf.us11.hana.ondemand.com --sso
cf service hana-cloud --guid                    # <us11-hana-id>
cf service btp-bookshop-db --guid               # <us11-db-guid>

# us10: new HANA Cloud replica paired with us11 (pair.json from stage 1 with <us11-hana-id>)
cf login -a https://api.cf.us10.hana.ondemand.com --sso
cf create-service hana-cloud hana hana-cloud -c pair.json
until cf service hana-cloud | grep -Eq 'create (succeeded|failed)'; do sleep 60; done
cf service hana-cloud --params                  # MultiRegionFailoverReady = True

# us10: new -db paired with the us11 -db
cf create-service hana hdi-shared btp-bookshop-db \
  -c '{"dr_setup":{"op":"pair","values":["<us11-db-guid>"]}}'
until cf service btp-bookshop-db | grep -Eq 'create (succeeded|failed)'; do sleep 15; done
cf service btp-bookshop-db --params             # MultiRegionFailoverReady = True
```

In SAP HANA Cloud Central, map the new us10 instance to the us10 space and set allowed connections (us10 CF egress IPs, and us20 for option B). The us10 apps stay stopped and unbound until stage 5; for option B the us20 UPS stays on us11.

### 4.5 Stage 5: Re-elect (us10 becomes the primary again)

Do this in a planned window: with all apps stopped and replication caught up, the `forced` promotion loses nothing.

**Common**

```sh
# us11 (if any apps) and us20: stop the apps
cf login -a https://api.cf.us11.hana.ondemand.com --sso
cf stop btp-bookshop; cf stop btp-bookshop-srv
cf login -a https://api.cf.us20.hana.ondemand.com --sso
cf stop btp-bookshop; cf stop btp-bookshop-srv

# us10: wait for MultiRegionFailoverReady, then promote HANA Cloud and -db
cf login -a https://api.cf.us10.hana.ondemand.com --sso
cf service hana-cloud --params
cf update-service hana-cloud -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
until cf service hana-cloud | grep -Eq 'update (succeeded|failed)'; do sleep 30; done
cf update-service btp-bookshop-db -c '{"dr_setup":{"op":"promote","values":["forced"]}}'
until cf service btp-bookshop-db | grep -Eq 'update (succeeded|failed)'; do sleep 15; done

# us10: bind the new -db to the CAP apps
cf bind-service btp-bookshop-srv btp-bookshop-db
```

Check the us10 instance mapping, allowed connections and private link in SAP HANA Cloud Central. Instead of binding by hand you can also run `npm run bd` in us10: it binds, runs the db-deployer and starts the apps.

<table>
<tr><th>A · Service binding</th><th>B · UPS</th></tr>
<tr valign="top"><td>

Start the us10 apps:

```sh
cf restage btp-bookshop-srv
cf start btp-bookshop
```

Switch users back to the us10 URL. From now on release us10 with `npm run bd`.

</td><td>

1. Start the us10 apps, if you run any there (`cf restage btp-bookshop-srv`, `cf start btp-bookshop`).

2. Allow the us20 egress IPs (or all IPs) on the **new** us10 HANA instance in SAP HANA Cloud Central.

3. Repoint the us20 UPS back to us10 and restage:

```sh
OLD_ID=<us10-hana-id>   # the old us10 instance, from stage 1
NEW_ID=<new-us10-hana-id>   # cf service hana-cloud --guid in us10
sed -e "s/$OLD_ID/$NEW_ID/g" hana-creds.json > hana-creds-us10.json
grep -E '"(host|url|database_id)"' hana-creds-us10.json
bo orgs     # select the us20 org
bo create-ups hana-creds-us10.json --postfix '-ups' --tags 'hana,database,relational'
bo restage-apps "*-srv"
cf start btp-bookshop   # approuter in us20
```

`hana-creds.json` still has the us10 domain; only the database ID changes, because the us10 HANA instance is new. Compare the host with the SQL endpoint of the new instance in SAP HANA Cloud Central, in case its domain differs.

</td></tr>
</table>

**Back to stage 1.** us11 now holds detached, obsolete instances. Clean them up as in stage 3 with the roles swapped (deactivate from us10 and wait, delete the us11 `-db` and HANA instance), then run stage 1 to create a new us11 secondary paired with the us10 instances.

## 5. Command quick reference

| Stage | Common | A · Service binding | B · UPS |
|---|---|---|---|
| 1 Initial setup | us11: `cf create-service hana-cloud hana hana-cloud -c pair.json` | us11: `cf deploy … -e dr-secondary.local.mtaext --no-start -m btp-bookshop-srv -m btp-bookshop` | us11: `cf create-service hana hdi-shared btp-bookshop-db -c '{"dr_setup":…}'`; us10: `bo orgs`, `bo create-service-keys btp-ups --service-instances '*-db*,*-hdi*' --output hana-creds.json`; us20: `bo orgs`, `bo create-ups hana-creds.json --postfix '-ups' --tags 'hana,database,relational'`, `cf deploy … -e dr-ups.mtaext`; allow us20 IPs |
| 2 Failover | us10: `cf stop`; us11: `promote` HANA, then `-db` | us11: `cf start` srv, approuter | allow us20 IPs on us11; swap ID + domain in `hana-creds.json`; `bo create-ups`; `bo restage-apps "*-srv"` |
| 3 Cleanup | us11: `deactivate` `-db`, HANA; reconcile; us10: `cf delete-service` `-db`, HANA | — | — |
| 4 Re-protect | us10: new HANA replica with `pair` (us11 ID); `cf create-service hana hdi-shared btp-bookshop-db` with `pair` (us11 `-db` GUID) | — | — |
| 5 Re-elect | stop us11, us20 apps; us10: `promote` HANA, then `-db`; bind `-db` to the us10 apps | us10: `cf start` | allow us20 IPs on us10; swap ID in `hana-creds.json`; `bo create-ups`; `bo restage-apps "*-srv"` |

## 6. References

| Topic | Link |
|---|---|
| SAP BTP Multi-Region Guide: An Example of Multi-Region CAP Application (option A) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/example-of-multi-region-cap-application |
| Region Pairs | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/btp-multi-region-pairs |
| Configure Subaccount Pairs | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/configure-subaccount-pairs |
| Multi-Region Redundant Setup (what to mirror, shared responsibility) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/multi-region-redundant-setup |
| Configure Service Instance Pairs (`dr_setup`, `dr_status`) | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/configure-service-instance-pairs |
| Deactivate Service Instance Pairs | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/deactivate-service-instance-pairs |
| SAP HANA Cloud: Configure Multi-Region Disaster Recovery (`pair`, `promote`, `deactivate`) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/configure-multi-region-disaster-recovery-for-sap-hana-database |
| SAP HANA Cloud: Multi-Region Disaster Recovery (detached state, restrictions, region-specific settings) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/multi-region-disaster-recovery |
| SAP HANA Cloud: Connecting to the Secondary Region Replica Instance (replicated user store, IP restrictions) | https://help.sap.com/docs/hana-cloud/sap-hana-cloud-administration-guide/connecting-to-secondary-region-replica-instance |
| Implementing Failover · Decide on the Failback | https://help.sap.com/docs/btp/sap-btp-multi-region-guide/implementing-failover |
| btp-open-cli (`bo`): create-service-keys, create-ups, restage-apps | https://github.com/sap-pilot/btp-open-cli/blob/main/README.md#create-service-keys |
| This repo | [`dr-secondary.mtaext`](../dr-secondary.mtaext) · [`dr-ups.mtaext`](../dr-ups.mtaext) · [README: Multi-region disaster recovery](../README.md#multi-region-disaster-recovery) |
