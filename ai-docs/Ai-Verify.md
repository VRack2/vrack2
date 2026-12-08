# vrack2.AiVerify

Service-level verification points ("key points"): a per-service checklist of what "healthy" means in the real world, an evidence reader that collects it mechanically, and a report register — the record of a completed analysis (one immutable report each time somebody actually judged), so "is it healthy, who checked it, over what data, and what did they conclude" is answered from stored facts, not from an investigation.

Device class `vrack2.AiVerify`, master-level (started in `vrack2.conf.json` like `Journal`), so it never dies with the service it verifies.

**Status: implemented** (`src/AiVerify.ts`, compiled `devices/AiVerify.js`, registered in the master via `vrack2.conf.json`). End-to-end smoke fixture: `devices/vrack2/tests/ai-verify.js` (`cd devices/vrack2 && npm test`).

## Why this exists

`running + 0 errors` is not end-to-end health (see `ai-doc-en/00-ai-start.md` §3), and no artifact states what health would be. Existing verification layers:

| layer | artifact | covers |
|---|---|---|
| device test | `devices/<vendor>/tests/*.js` | binary, isolated, one-shot |
| device card | `devices/<vendor>/cards/<Device>.md` (`Checks` table) | per-device assertions with dates |
| `serviceCheck` | `ServiceManager` | config validity only |
| **service verification points** | **`services/<id>.verify.json`** | **service-level invariants and correlations, verdict history** |

A point is a requirement that is not expressible as one data setting but is visible "with eyes" over slices — e.g. *the level slowly falls while the pump is off and the draw is zero ⇒ leak, although the absolute level looks normal*.

## File standard

```
services/tank.json            ← structure (graph)
services/tank.meta.json       ← name/group/autoStart/journal toggles
services/tank.conf.json       ← option overrides
services/tank.verify.json     ← verification points (this standard)
```

- One file per service, next to the service file. If a service lives in a vendor dir (`devices/<vendor>/services/`), its `.verify.json` lives there too — resolve it from the service object's `filePath` (`ServiceManager`) and swap the suffix; never by guessing a dir.
- The file is invisible to the platform: `ServiceManager.updateServicesDir` accepts only exactly `name.json` (`src/ServiceManager.ts:932-935`), exactly like `.meta.json`/`.conf.json`. The `.js` generator watcher also ignores it (`src/ServiceManager.ts:710-713`). No scanner change is needed.
- The file is the source of truth and is versioned (git), like device cards. Verdicts and dates do **not** live in the file — they live in the journal. Editing the file never mutates the service.
- English only, one line per claim, card-style brevity (`vrack2-test/README.md`): every line is an assertion or a pointer to evidence, no reasoning paragraphs.

### Shape

```json
{
  "version": 1,
  "intent": "Keep the tank filled; never miss a leak; never miss a stuck probe.",
  "points": [
    {
      "id": "leak-while-idle",
      "claim": "Level falls while the pump is off and the draw is zero => leak; the absolute level may look normal.",
      "tier": "guided",
      "evidence": [
        { "device": "Level", "metric": "cm",    "period": "now-6h:now", "precision": "5m", "func": "avg" },
        { "device": "Pump",  "shares": ["running"] },
        { "device": "Flow",  "metric": "l/min", "period": "now-30m:now", "precision": "1m", "func": "avg" }
      ],
      "failMeans": "Membrane or pipe leak: the level drifts down with no consumption.",
      "severity": "high",
      "rule": "pump off + draw ~0 + level trending down",
      "since": "2026-12-04"
    },
    {
      "id": "level-freshness",
      "claim": "The level metric updates at least once per 120 s; silence means the probe is dead, not that the tank is stable.",
      "tier": "auto",
      "enforce": "Staleness",
      "evidence": [
        { "device": "Level", "metric": "cm", "period": "now-30m:now", "precision": "1m", "func": "last" },
        { "device": "Staleness", "status": true, "shares": ["silentSince"] }
      ],
      "severity": "critical",
      "since": "2026-12-04"
    },
    {
      "id": "alarm-path-alive",
      "claim": "The output device really delivers: alerts being computed is not alerts being sent.",
      "tier": "eyes",
      "evidence": [
        { "device": "Notifier", "status": true },
        { "log": { "types": "error alert", "limit": 50 } },
        { "structure": true }
      ],
      "severity": "high",
      "since": "2026-12-04"
    }
  ],
  "notCovered": [
    "Probe calibration drift: no reference channel in this service."
  ]
}
```

### Point fields

| field | req | meaning | rule |
|---|---|---|---|
| `id` | ✅ | point id, `kebab-case`, unique in the service | **never rename**: rows and metrics are keyed by it, renaming loses history |
| `claim` | ✅ | one assertible statement about the real world | English, one line |
| `tier` | ✅ | who renders the verdict — see below | `auto` \| `guided` \| `eyes` |
| `evidence` | ✅ | typed pointers to where to look | a point without `evidence` is invalid |
| `enforce` | — | id of the in-graph device that already enforces the rule | makes the point 24/7 without an AI |
| `severity` | — | `critical` \| `high` \| `low` | report order, default `high` |
| `kind` | — | `freshness` \| `invariant` \| `correlation` \| `judgement` | hint about which verdict is honest, default `correlation` |
| `failMeans` | — | what a fail means in the world | appears in the alert/report line |
| `rule` | — | one plain-language hint of the relation, **not a DSL** | documentation for the judge; the platform does not parse it |
| `test` | — | path to `devices/<vendor>/tests/x.js` | the binary part is covered by the test, the point only links |
| `since` | — | date the point was added | card discipline: a fact with a date |

`intent` — one line: what the service guarantees in the world, not in code. `notCovered[]` — what is deliberately not checked (the `Not covered` section of the card format).

There is **no rule language**. If a relation is formalizable, it is service logic: the author puts it into the graph (`Aggregate`/`Compare`/a small `my-vendor.*` device) and records that device in `enforce`. `rule` stays human-readable text.

### Evidence pointers

Each entry names one place the collector must read. All five forms may repeat in any mix:

| pointer | fields | resolved by | available when service stopped |
|---|---|---|---|
| `{ device, shares: [..] }` | device id, list of share paths | submaster `serviceDeviceShares` ([Service.md](./Service.md)) | no |
| `{ device, status: true }` | device id | submaster `deviceStatus` → `state/lastError/lastAlert/alertCount/errorCount` | no |
| `{ device, metric, period, precision, func }` | metric path + `serviceDeviceMetric` args (period `now-6h:now`, precision `5m`, `last\|first\|min\|max\|avg\|sum`) | master `Journal.serviceDeviceMetric` | **yes** |
| `{ log: { types, devices, limit, since } }` | journal read args; `types` ⊆ `notify\|alert\|error\|terminal\|terminate\|event` (channel events — the only logged traffic the model knows) | master `Journal.serviceLog` | **yes** |
| `{ structure: true }` | device ids/types + edges + digest | `structure/<id>.json` / submaster `serviceStructure` | yes (file) |

Constraint: a `metric` path must be one the device declares in `metrics()`. v1 does not validate paths against vendor meta — an undeclared path simply reads back `relevant: false` and the point can only ever be `no-data`; that is a spec bug to fix, visible in every bundle.

## Standard: tiers, verdicts, authoring

### Tiers — who renders the verdict

| `tier` | judge | how the verdict arrives |
|---|---|---|
| `auto` | the service graph, continuously | the service itself calls `aiVerifyReportAdd` through `vrack2.InterService`; `enforce` is required; no scheduler, no AI |
| `guided` | an AI over the evidence bundle | `aiVerifyEvidence {service, point}` → judge → `aiVerifyReportAdd` |
| `eyes` | an AI over bundle + structure + world knowledge | same path; typically `kind: judgement` |

The promotion path `eyes → guided → auto` is the point of the standard: a relation starts as "only visible with eyes", gets a written `rule` once the data shape is known, and when it becomes formal it moves into the graph and gains `enforce`. The file records the promotion; the journal keeps the history of both states.

### Verdict vocabulary (closed)

`ok` \| `fail` \| `inconclusive` \| `no-data` \| `skipped`.

- `inconclusive` — the condition never occurred in the window ("the pump never stopped"), so nothing can be said. Not `ok`.
- `no-data` — no samples/rows in the window (`relevant: false` from `serviceDeviceMetric`, empty log). Not `ok`.
- `skipped` — the point was not answered in this report. On report close the platform auto-appends it for every spec point the analyst left silent (reason `not answered in this report`) — a report always covers the whole checklist, and silence is recorded as data instead of hiding as absence; an analyst may also write it explicitly (then `reason` is required). Not `ok`, no alert — it speaks about the analysis, not about the service.
- `reason` is mandatory for every verdict except `ok`.
- `inconclusive`/`no-data` are what make the report trustworthy: "no leak" and "cannot tell" are different statements.

### Authoring (4 questions, one point per answer)

Written at authoring time, from the intent of the service, not from its code:

1. How would this service notice that its data source went silent? → `freshness`.
2. Which value looks normal while the system is actually broken? → `invariant` / `judgement`.
3. Which correlation of two signals separates a real fault from normal state, while each signal alone is normal? → `correlation` (the leak case).
4. Under which condition is nothing observable at all? → that condition becomes the point's honest `inconclusive` wording.

### Hard rules

- At most 12 points per service; more means they are no longer key points.
- A point that is fully binary and device-local belongs in `devices/<vendor>/tests/`, not here — link it via `test` (`vrack2-test/README.md` owns the binary rule).
- `evidence` is mandatory: no vibes-only points.
- there are exactly four evidence sources — device status, shares, declared metrics, channel events (`log.types` ⊆ `notify|alert|error|terminal|terminate|event`). There is no fifth: traffic on the wires between devices is not a monitoring concept at all, and the spec never references it.
- At least one point per service must look at an **output** device (`status`/`log`), not at `run: true` — that is the `argb-test` trap generalized.
- A spec that disagrees with the code is fixed in the spec (the code is the source of truth).
- `aiVerifyHealth` lists `unverified` points: a point with no verdict for `staleAfter` days is itself a finding.

## Evidence bundle

`aiVerifyEvidence` output — a **pure read** that leaves no trace anywhere, capped by design so it always fits an AI context:

```json
{
  "service": "tank", "specVersion": 1, "window": "now-6h:now",
  "summaryLang": "ru",
  "bundleHash": "b4f1c9a7",
  "serviceState": { "run": true, "startedAt": 1764841200000, "errors": 0 },
  "structure": { "digest": "9c2e...", "devices": [{ "id": "Level", "type": "vrack2-owen.ENARGUS1" }],
                 "edges": ["Level.unit -> Pump.level"] },
  "devices": [
    { "id": "Pump", "state": "started", "alertCount": 3, "errorCount": 0,
      "lastAlert": "pump runtime exceeded 45 min", "lastError": null,
      "shares": { "running": false } }
  ],
  "metrics": {
    "Level.cm": { "period": "now-6h:now", "precision": "5m", "func": "avg", "relevant": true,
      "summary": { "first": 68.2, "last": 61.4, "min": 61.4, "max": 68.2, "points": 72, "slopePerHour": -1.13 },
      "rows": [{ "time": 1764820500000, "value": 68.2 }] }
  },
  "logs": [ { "t": 1764830000000, "l": 1764830000000, "n": 3, "type": "alert", "device": "Pump",
              "value": "pump runtime exceeded 45 min" } ],
  "autoVerdicts": [ { "point": "level-freshness", "enforce": "Staleness", "verdict": "ok",
                      "from": { "state": "started", "alertCount": 0 } } ],
  "specErrors": [], "missing": [], "truncated": ["logs limit 50"]
}
```

Division of labour:

- The platform computes `slopePerHour` from the requested buckets — arithmetic, not judgement. The AI decides whether `-1.13 cm/h` with pump off and zero draw means a leak.
- Logs arrive pre-compacted (`t/l/n`, `Journal.ts:281-300`): thousands of repeated alerts collapse into one record.
- `relevant: false` and empty `logs` map to `no-data` honestly.
- `structure.digest` reveals "the graph changed since the spec was written".
- `truncated[]` is mandatory on any clipping: silent truncation would let an AI declare health over missing data.
- `specErrors[]` — dangling device ids, unknown metric paths, duplicate ids, `>12` points. A bundle is still produced; the spec gets fixed by report pressure.
- `bundleHash` — hash of the evidence payload: ties every verdict to the exact data it was judged from, and detects a stale verdict.

## Storage

Four registers, all on the platform side, so reports outlive the service:

0. **The report entity** — journal-db table `service_report { ts, svc, id, window, bundleHash, bundle, actor, summary, verdicts }`. The report is the unit of record: a check **exists only when an analysis was done**, and its record is this single row — written exactly once by `aiVerifyReportAdd` and immutable forever (re-analysis = a new report). It carries the analyst (`actor`), the service time the analysis covers (`window`), the verdict counts, the final formulation (`summary`) and the evidence: the bundle the verdicts were made from (`bundle`, capped at 3x `maxBundleBytes`, plus its `bundleHash`) — either resolved from the RAM cache of recent evidence, or passed back by the analyst when the cache no longer holds it, or empty for `no-data`/self-assessed reports. `aiVerifyEvidence` writes nothing at all: an analysis abandoned at the evidence stage leaves no row, so there is no "collected but nobody judged" garbage — absence of a report *is* the statement "nobody analyzed". Verdict rows link back via `service_verify.check` (the report id). Nobody writes reports by hand: the analyst (an AI over the bundle, or the service for auto points) writes them; a human reads `aiVerifyReportList`/`aiVerifyReportGet` and, if something must change, changes the spec — not the history. Retention `1m:90d` (option `reportRetention`).
1. **Verdict rows** — journal-db table `service_verify { ts, svc, point, verdict, reason, note, bundleHash, check }` created on the journal-db store **owned by `Journal`**: `Journal.onStartAsync()` shares it as a container resource (`this.publish('Journal.store', this.DB)`), `AiVerify` does `this.resolve('Journal.store')` and creates only its own tables on it — one Store instance, one owner, no second opener of the directory. Mechanism and contract: `ai-doc-en/03-device.md` §Container resources; raw dot-namespaced key convention as in vrack2-backup's `BackupDB.store` (no `publish`/`resolve` maps needed). Flush/closeAll stay with the owner: `stopAll()` stops devices in reverse start order, so `AiVerify.onStop()` flushes/compacts `service_verify` and `service_report` before `Journal` closes the store (hard-kill loses the open segment — same semantics as the rest of the unified journal). Retention `1m:1y` (verdicts are rare and worth a year, unlike `service_event` at `1s:30d`). `cluster: ['svc','point']`; `svc/point/verdict/check` as `dictionary`, `reason/note` as `auto`.
2. **Verdict metric mirror** — rows in the existing `service_metric` table with `service = <service-id>`, `device = <aiVerifyId>.toLowerCase()` (default `aiverify`), `metric = <point-id>`, value `ok=1 / fail=0 / inconclusive=-1 / no-data=-2 / skipped=-3`. The standard journal model: a row belongs to the device that wrote it — no alias, and a real service device cannot collide (a lowercase id is outside the naming convention). Written through the `journal` input of `Journal` (`{ command: "journal", metrics: [...] }`) — the same batch the worker sends, so `Journal` needs no change for this register. Trends and rollups come free via the existing `serviceDeviceMetric`: `func: "min"` over `now-30d:now` answers "was this point ever red", `func: "last"` answers "is it red now".
3. **Alert on fail** — `this.alert()` of `AiVerify` lands in `service_event` of the `vrack2` container → `Broadcaster` → Manager and notifications. **Message = identity** (the unwritten VRack2 rule: alerts/events are unique by their message, the dedup key is `service.device.<type>.message`, journal compaction `t/l/n` uses the same): the alert text is the stable `<service>:<point> <severity>`, and everything volatile — the per-run `reason`, `bundleHash` — goes to the event **trace** and the `service_verify` row. A point failing the same way reports the same message, so the whole stack dedups it for free and repeated flaps are not new alerts.

A verdict is read back through these registers, **not** through `serviceLog`: its `type` filter is a closed enum (`port|notify|alert|event|terminal|error|terminate`) and it carries events/ports, not per-point records.

## Options (`checkOptions`)

| option | default | meaning |
|---|---|---|
| `verifyRetention` | `1m:1y` | `service_verify` retention (the store location itself is `Journal`'s concern, not an option here) |
| `reportRetention` | `1m:90d` | `service_report` retention — stored reports (the bundles are the heavy part) |
| `maxBundleBytes` | `65536` | hard cap on the evidence bundle |
| `maxDevices` | `12` | devices section = devices referenced by points + graph output devices only |
| `maxMetricPoints` | `200` | per metric pointer; `precision` is coarsened automatically before clipping |
| `valueMax` | `500` | value truncation in shares/logs (as `Journal.truncValue`) |
| `defaultWindow` | `now-1h:now` | used when a pointer has no `period` (passed to Journal as-is) |
| `staleAfter` | `7` (days) | a point without a verdict for longer is reported as `unverified` |
| `structureDir` | `./structure` | persisted structures dir (used for the structure digest of a stopped service) |
| `serviceManagerDevice` | `ServiceManager` | id of the ServiceManager device in this container |
| `journalDevice` | `Journal` | id of the Journal device in this container |
| `summaryLang` | `en` | recommended language for report summaries (`ru`, `en`, empty = none) — echoed by `aiVerifySpec` and carried in the evidence bundle so it reaches the agent with the brief; a recommendation, nothing is enforced |

## API

Levels: reads **3** (dispatcher, like `serviceLog`), report write **2** (operator — it produces alerts). Over MCP every command runs at level 1.

`period`/`window` params pass through to `Journal` unchanged: exactly `start:end` (e.g. `now-6h:now`) or ms numbers — the same contract as `serviceDeviceMetric`. AiVerify does not guess bounds: a malformed period fails the call with the journal's own error. The `.verify.json` `period` fields use the same form.

### aiVerifySpec
Read and validate a service's point list, so an AI over MCP does not need a filesystem.
- params: `service` string (required)
- returns: `{ service, hasSpec: true, valid, problems: [...], specPath, summaryLang, intent, points: [{ id, claim, tier, kind, severity, evidence, rule?, enforce?, test?, since? }], notCovered }`
- returns `hasSpec: false` (with `specPath` pointing where the file should be) when `services/<id>.verify.json` is absent
- errors: SM_SERVICE_NOT_FOUND only — spec problems are returned in `valid`/`problems`, never thrown by the reader; the *consumers* of the spec (`aiVerifyEvidence`, `aiVerifyReportAdd`, `aiVerifyHealth`) throw `AV_SPEC_MISSING` / `AV_SPEC_INVALID`

### aiVerifyEvidence
Read the evidence an analyst needs to judge — mechanically, with no judgement — and **leave no trace**: nothing is written, no report is opened. Drill into one point or narrow the window as many times as you like; the analysis ends at `aiVerifyReportAdd`, once.
- params:
  - `service` string (required)
  - `point` string (default `''` = all points of the spec)
  - `window` string (default = the option, per-pointer `period` wins) — `start:end` form
  - `maxBytes` number (default = the option)
- returns: the bundle (see above) — its `bundleHash` is the binding handle for the report; it carries `summaryLang`, the language recommended for the summary
- errors: SM_SERVICE_NOT_FOUND, AV_SPEC_MISSING, AV_SPEC_INVALID, AV_POINT_NOT_FOUND — a stopped service is not an error
- note: works for a stopped service in the historical part (metrics, logs, structure file); the live `devices[]` comes back empty and `missing[]` says why — the matching verdicts must be `no-data`
- note: the last 5 bundles per service are kept in a RAM cache so a later `bundleHash` resolves back to the exact material; the cache is convenience, not a register

### aiVerifyReportAdd
Create the report — the record that an analysis was done. One immutable `service_report` row is born here (its id returned as `reportId`), bound to the evidence the verdicts were actually made from.
- params:
  - `service` (required)
  - `verdicts` array (required): `{ point: string, verdict: 'ok'|'fail'|'inconclusive'|'no-data'|'skipped', reason?: string, note?: string, severity?: 'critical'|'high'|'low' }` — spec points you do not answer are auto-closed as `skipped` at report close, you may also mark them yourself
  - `summary` string (default `''`) — the analyst's final formulation stored on the report: what is within the rules, what raised doubts; it does not change any verdict, it is what a human reads first
  - `author` string (default `''`) — who performed the analysis, stored as the report `actor`; empty falls back to the command envelope, anonymous channels (MCP bridge) store `unknown`
  - `bundleHash` (default null) — `bundleHash` of the evidence the verdicts were made from; resolved against the recent `aiVerifyEvidence` bundles, whose material is then stored with the report
  - `bundle` (default null) — the judged evidence itself, exactly as `aiVerifyEvidence` returned it; its hash is recomputed and must match `bundleHash` when both are given (AV_STALE_BUNDLE on mismatch) — use it when the cache no longer holds the hash (e.g. after a master restart)
  - `window` string (default `''`) — the service time the analysis covers; empty takes the evidence window
- returns: `{ accepted: n, skipped: n, failed: [{ point, error }], written: { rows, metrics, alerts }, reportId }` — a rejected verdict never stops the rest, every rejection names its code; `skipped` is how many silent spec points the platform auto-closed; `reportId` is `''` when nothing was accepted (an analysis that produced nothing did not happen — no row, no auto-close)
- evidence binding per verdict before writing: for every verdict except `no-data`/`skipped` on points that are not self-assessed (`tier: auto` + `enforce`), the evidence must be bound — a resolved `bundleHash` or the returned `bundle` — otherwise AV_STALE_BUNDLE ("pass the bundleHash of recent aiVerifyEvidence or the judged bundle itself"); an unresolvable hash is a *stale* verdict, never an unbound report
- validation per verdict: the `point` id exists in the spec (AV_POINT_NOT_FOUND); the verdict is in the closed set (AV_BAD_VERDICT); `reason` is present for everything except `ok` (AV_REASON_REQUIRED); malformed `bundle` (AV_BUNDLE_INVALID)
- note: a self-report (`tier: auto` + `enforce`, the service judging itself through `InterService`) needs no binding — the rows record `bundleHash: "auto:<device>"` and the report carries no bundle
- note: each accepted verdict writes one `service_verify` row (with `check` = `reportId`), one `service_metric` value, and (on `fail`) one `alert` with stable message `<service>:<point> <severity>` (reason/bundleHash in its trace — volatile text never enters an alert message)
- note: **the report always covers the whole checklist** — at close, every spec point left without a verdict is written by the platform as `skipped` ("not answered in this report", mirror `-3`, no alert). A one-question analysis lands in the feed as `{fail: 1, skipped: 4}`, visibly incomplete — silence is a record, never an implicit ok

### aiVerifyHealth
Current health of a service per its own checklist, in one command.
- params: `service` (required), `period` (default `now-30d:now`, window of the metric minimum; strict `start:end`, fails fast)
- returns: `{ service, hasSpec, points, run, bundleHash, bundleAge, verdicts: [{ point, severity, verdict, at, ago, failStreak, minPeriod, reason, stale }], unverified: [pointId, ...] }`
- `stale: true` — the last verdict is older than `staleAfter` days and is not `ok`
- note: built from `service_verify` (last row + consecutive-fail streak per point) + `min` of the mirrored metric + the spec (`points` minus points ever answered = `unverified`; a point whose only rows are platform `skipped` was never answered and stays `unverified`)
- ordering: severity rank first, then failing points, then by `failStreak` desc

### aiVerifyVerdicts
The verdict rows — the detail data under the reports. One service's history with `service`, the global verdict feed without it.
- params: `service` (filter, empty - all), `point` (filter, empty - all), `verdict` (filter: `ok|fail|inconclusive|no-data|skipped`, empty - all), `period` (default `now-7d:now`), `limit` (default 200)
- returns: `{ relevant, total, rows: [{ ts, service, point, verdict, reason, note, bundleHash, check }] }` (chronological, newest at the end)
- note: only verdicts written by completed analyses appear — `aiVerifyEvidence` computes `autoVerdicts` on the fly but writes nothing (author model — see Tiers); `check` is the report id, drill through `aiVerifyReportGet`

### aiVerifyReportList
The report feed — what a human opens first: "how many checks today, all green, summaries clean — ok". Absence of reports means nobody analyzed; evidence reads never appear here.
- params: `service` (filter, empty - all), `period` (default `now-7d:now`), `limit` (default 50)
- returns: `{ relevant, total, rows: [{ id, service, ts, window, author, bundleHash, hasBundle, verdicts: {ok,fail,inconclusive,no-data,skipped}, summary }] }` (chronological, newest at the end; one row per completed analysis, no merging)

### aiVerifyReportGet
One report by id — drill-down from the feed: the analyst's document with its evidence, openable long after, independent of any RAM state.
- params: `id` (required)
- returns: `{ found, report: { id, service, ts, window, author, bundleHash, summary, verdicts }, verdicts: [{ ts, point, verdict, reason, note, bundleHash }], bundle }` — `bundle` is the exact rendering the judge saw (clipped as it was clipped; `null` for evidence-free reports)
- returns when unknown id: `{ found: false, reportId }`

## Diagnostic use (replaces the blind descent)

1. `aiVerifyHealth { service }` → the red points say where to descend.
2. `aiVerifyEvidence { service, point, window }` → the evidence for the red point; drill or re-narrow freely — a read, it opens nothing.
3. `aiVerifyReportAdd { service, bundleHash, verdicts, summary }` → the analysis ends here: the report is created once, verdicts bind to it, the `summary` is the formulation a human reads ("works within the rules, but I did not like X").
4. Reading is a human job: `aiVerifyReportList` → the feed of reports, `aiVerifyReportGet { id }` → one report with its stored evidence. The analyst writes reports, the human consumes them and, when reality disagrees with the checklist, edits the spec.
5. Services without a spec keep the manual ladder of `ai-doc-en/00-ai-start.md` §3; writing the spec is the fix for "I don't know what healthy means here".

## Traps (fixed by this standard)

| trap | rule |
|---|---|
| fresh service, no metric history yet | `no-data`, never `ok`; the first meaningful window is ≥ 2× the point's period |
| stopped service | live pointers resolve to nothing → `no-data`; history still readable |
| metric path invented in the spec | reads `relevant: false` forever → point is stuck at `no-data`; the path must be one declared in `metrics()` |
| point references a removed device | `specErrors` in every bundle → the spec must be repaired; history under the old `id` is preserved |
| silent output ("the device pushes only when connected") | point at the receiver's `shares`/metric, not at "a push happened" |
| verdict rendered from old data | `AV_STALE_BUNDLE` — refuse instead of recording |
| renamed `id` | history lost; rename only when history is meant to restart |
| spec drifts from code | the report shows it (`unverified`, `specErrors`); the spec is the side that changes |

## Implementation surface (v1, done)

`devices/vrack2/src/AiVerify.ts` (class `AiVerify`) · entry `"AiVerify": "devices/AiVerify"` in `list.json` · graph entry in `vrack2.conf.json` (a local, gitignored file): connections `AiVerify.register.command -> Master.register8`, `AiVerify.journal -> Journal.journal`, `AiVerify.submaster -> ServiceManager.submaster`, plus `Master.options.registerPorts: 8` · the `service_verify` and `service_report` tables are created by `AiVerify.onStartAsync()` on the store resolved from the `Journal.store` resource (`Journal.ts` gained exactly one line: `this.publish('Journal.store', this.DB)`) · commands registered through the `register.command` output exactly as `Journal` does · verdict metric rows are appended through the `journal` input of `Journal` (`{ command: "journal", metrics: [...] }`, each row carries its own `svc`) — `Journal` code is untouched · live reads go through the return port to `ServiceManager.submaster` (`deviceStatus`, `serviceDeviceShares`, `serviceStructure`) · `IServiceMeta` and the services scanner are untouched; `vrack2-core` is untouched.

Known v1 edges (measured in `tests/ai-verify.js` and on the live stand): reports are durable on a graceful stop (SIGTERM → `System.gracefulShutdown` → `onStop()` flush; measured: report read back by id after a restart with summary, verdict links and stored evidence intact) — a supervisor that kills without SIGTERM loses only the un-rotated segment tail, the same semantics as the rest of the unified journal; after a restart the RAM evidence cache is empty, so a report on pre-restart material must carry the judged `bundle` itself. `actor` comes from the explicit `author` parameter or the command envelope (WS+Guard carries the key/client; the stateless MCP bridge carries no identity, so it stores `unknown` unless the analyst signs with `author` — teaching the bridge to pass MCP `clientInfo` is a possible later improvement, history rows never get invented after the fact). The `verify_state` upsert table, Manager UI, and validation of metric paths against vendor meta are not built.

See also: `Journal` and `Service` command cards via `command_info` (metrics/log reads, submaster reads the bundle uses), `ServiceManager` (service object, `filePath`), `../../ai-doc-en/00-ai-start.md` §3 (the trap this standard closes), `../../devices/vrack2-test/README.md` (binary tests and the card format).
