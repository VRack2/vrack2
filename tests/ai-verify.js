/*
 * AiVerify — binary smoke (format per devices/vrack2-test/README.md):
 * a real master-shaped container (Master + real Journal + real ServiceManager with
 * autoStart:false) — services stay STOPPED, evidence comes from journal seeds and
 * structure files, which is exactly the offline half of the contract.
 * Proves: registration surface (7 new commands, old model gone), spec read+validate,
 * evidence = PURE READ (no report), stale guard rejects (never weakens), report birth
 * in aiVerifyReportAdd (one immutable row; evidence by cached hash, by returned bundle,
 * or absent only for no-data), auto-coverage on close (silent spec points -> skipped),
 * verdicts linked by reportId, feed/detail/health/verdicts,
 * metric mirror via the journal port, alert identity (message = service:point severity,
 * volatile reason only in data), summaryLang is a recommendation never a gate,
 * strict periods, store sharing (Journal.store).
 * Run from the vrack2-service root:  node run/run-test.js devices/vrack2/tests/ai-verify.js
 */
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const os = require('os')

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vrack2-aiverify-'))
const svcDir = path.join(DIR, 'services')
const structDir = path.join(DIR, 'structure')
fs.mkdirSync(svcDir, { recursive: true })
fs.mkdirSync(structDir, { recursive: true })

fs.writeFileSync(path.join(svcDir, 'mx900.json'), '{"devices":[{"id":"router1","type":"my/Router"},{"id":"c1","type":"my/Counter"}],"connections":[]}')
fs.writeFileSync(path.join(structDir, 'mx900.json'), '{"devices":[{"id":"router1","type":"my/Router"},{"id":"c1","type":"my/Counter"}],"connections":[]}')
fs.writeFileSync(path.join(svcDir, 'mx900.verify.json'), JSON.stringify({
    version: 1,
    intent: 'routing stays alive and latency stays flat',
    points: [
        { id: 'traffic-path-alive', claim: 'the graph has an alive output', tier: 'eyes', severity: 'low', evidence: [{ structure: true }, { log: { types: 'notify', limit: 500 } }] },
        { id: 'leak-while-idle', claim: 'latency must not grow while traffic is flat', tier: 'guided', severity: 'high', evidence: [{ device: 'router1', metric: 'latency', period: 'now-2h:now', precision: '5m', func: 'max' }] },
    ],
}))
fs.writeFileSync(path.join(svcDir, 'nospec.json'), '{"devices":[],"connections":[]}')
fs.writeFileSync(path.join(svcDir, 'broken.json'), '{"devices":[],"connections":[]}')
fs.writeFileSync(path.join(svcDir, 'broken.verify.json'), '{ not json')

function structure() {
    return {
        devices: [
            { id: 'Master', type: 'vrack2.Master' },
            { id: 'Journal', type: 'vrack2.Journal', options: { journalsDir: path.join(DIR, 'journals'), store: 'test' } },
            { id: 'ServiceManager', type: 'vrack2.ServiceManager', options: { autoStart: false, servicesDirs: [{ dir: svcDir, generate: false }] } },
            { id: 'AiVerify', type: 'vrack2.AiVerify', options: { structureDir: structDir } },
        ],
        connections: [
            'AiVerify.register.command -> Master.register1',
            'Journal.register.command -> Master.register2',
            'AiVerify.journal -> Journal.journal',
        ],
    }
}

async function run(container, ctx) {

    const Master = container.getDevice('Master')
    const Journal = container.getDevice('Journal')
    const AV = container.getDevice('AiVerify')

    const err = async (fn, code) => {
        try { await fn() } catch (e) {
            assert.strictEqual(e.vShort, code, `want ${code}, got ${e.vShort}: ${e.message}`)
            return e
        }
        throw new Error(`no error, expected ${code}`)
    }
    const exec = (command, data) => Master.ports.input['command1'].push({ command, data, level: 0, providerId: 0, clientId: 0, providerType: 'test' })

    await ctx.wait(300)

    // ── 1. registration surface: the new 7, none of the old model ──
    for (const c of ['aiVerifySpec', 'aiVerifyEvidence', 'aiVerifyReportAdd', 'aiVerifyReportList', 'aiVerifyReportGet', 'aiVerifyHealth', 'aiVerifyVerdicts']) {
        assert.ok(Master.commands[c], 'registered: ' + c)
    }
    for (const gone of ['aiVerify', 'aiVerifyStatus', 'aiVerifyHistory', 'aiVerifyLog', 'aiVerifyChecks', 'aiVerifyCheck', 'aiVerifyReport']) {
        assert.ok(!Master.commands[gone], 'old command gone: ' + gone)
    }
    assert.strictEqual(Master.commands['aiVerifyReportAdd'].level, 2, 'reportAdd is a write (level 2)')
    assert.strictEqual(Master.commands['aiVerifyEvidence'].level, 3, 'evidence is a read (level 3)')

    // ── 2. spec ──
    const spec = await exec('aiVerifySpec', { service: 'mx900' })
    assert.ok(spec.hasSpec && spec.valid && spec.points.length === 2, 'spec: ' + JSON.stringify(spec.problems))
    assert.strictEqual(spec.summaryLang, 'en', 'spec echoes the recommended summary language')
    assert.strictEqual(spec.points.find(p => p.id === 'leak-while-idle').tier, 'guided', 'tier parsed')
    const broken = await exec('aiVerifySpec', { service: 'broken' })
    assert.ok(broken.hasSpec && !broken.valid && broken.problems.length, 'broken spec: reported, not thrown by the reader')
    await err(() => exec('aiVerifyHealth', { service: 'broken' }), 'AV_SPEC_INVALID')
    await err(() => exec('aiVerifyHealth', { service: 'nospec' }), 'AV_SPEC_MISSING')

    // ── 3. seed router latency (decreasing → negative slope) straight into the store ──
    const now = Date.now()
    for (let k = 0; k < 12; k++) {
        Journal.metricTable.append({ ts: now - (120 - k * 10) * 60000, svc: 'mx900', device: 'router1', metric: 'latency', value: 300 - k * 18 })
    }

    for (let k = 0; k < 250; k++) {
        Journal.eventTable.append({ ts: now - k * 1000, svc: 'mx900', device: 'router1', event: 'notify', data: 'route flap entry ' + k, trace: null })
    }

    // ── 4. evidence: pure read, bundle complete, no trace left ──
    const feed0 = await exec('aiVerifyReportList', { service: 'mx900' })
    assert.strictEqual(feed0.rows.length, 0, 'no reports before analysis')

    const b = await exec('aiVerifyEvidence', { service: 'mx900' })
    assert.ok(typeof b.bundleHash === 'string' && b.bundleHash.length >= 8, 'bundleHash: ' + b.bundleHash)
    assert.strictEqual(b.checkId, undefined, 'evidence is not a check')
    assert.strictEqual(b.summaryLang, 'en', 'evidence bundle carries the recommended language')
    assert.strictEqual(b.serviceState.run, false, 'service stopped recorded')
    const m = Object.values(b.metrics).find(x => x.rows)
    assert.ok(m && m.rows.length > 3, 'metric seeded: ' + JSON.stringify(m && m.rows.length))
    assert.ok(typeof m.summary.slopePerHour === 'number' && m.summary.slopePerHour < 0, 'slope computed: ' + m.summary.slopePerHour)
    assert.ok(Array.isArray(b.logs) && b.logs.length > 100, 'logs collected: ' + b.logs.length)
    const feed1 = await exec('aiVerifyReportList', { service: 'mx900' })
    assert.strictEqual(feed1.rows.length, 0, 'evidence left NO report — abandoned analysis leaves no trace')

    let winErr = null
    try { await exec('aiVerifyEvidence', { service: 'mx900', window: 'now:now-6h' }) } catch (e) { winErr = e }
    assert.ok(winErr, 'evidence window: rejected at all')
    let perErr = null
    try { await exec('aiVerifyHealth', { service: 'mx900', period: '6h' }) } catch (e) { perErr = e }
    assert.ok(perErr, 'health period: rejected at all')
    await err(() => exec('aiVerifyEvidence', { service: 'mx900', point: 'nope' }), 'AV_POINT_NOT_FOUND')

    const small = await exec('aiVerifyEvidence', { service: 'mx900', maxBytes: 1500 })
    assert.ok(small.truncated.some(x => x.includes('logs: cut to 20')), 'clipping reported: ' + JSON.stringify(small.truncated))
    assert.strictEqual(small.logs.length, 20, 'logs clipped to 20 newest')

    // ── 5. validation rejects leave no report at all ──
    const bad = await exec('aiVerifyReportAdd', { service: 'mx900', bundleHash: b.bundleHash, verdicts: [
        { point: 'nope', verdict: 'ok' },
        { point: 'traffic-path-alive', verdict: 'maybe' },
        { point: 'leak-while-idle', verdict: 'fail' },
    ] })
    assert.strictEqual(bad.accepted, 0, 'nothing accepted')
    assert.strictEqual(bad.reportId, '', 'no report for an analysis that produced nothing')
    const errs = bad.failed.map(x => x.error).join('|')
    assert.ok(errs.includes('AV_POINT_NOT_FOUND') && errs.includes('AV_BAD_VERDICT') && errs.includes('AV_REASON_REQUIRED'), errs)
    assert.strictEqual((await exec('aiVerifyReportList', { service: 'mx900' })).rows.length, 0, 'no garbage report')

    // ── 6. stale guard: declared-but-unresolvable hash is rejected, not weakened ──
    const stale = await exec('aiVerifyReportAdd', { service: 'mx900', bundleHash: 'deadbeef01', verdicts: [
        { point: 'traffic-path-alive', verdict: 'ok' },
        { point: 'leak-while-idle', verdict: 'fail', reason: 'x' },
    ] })
    assert.strictEqual(stale.accepted, 0, 'stale accepted nothing')
    assert.ok(stale.failed.every(x => x.error.includes('AV_STALE_BUNDLE')), JSON.stringify(stale.failed))
    assert.strictEqual((await exec('aiVerifyReportList', { service: 'mx900' })).rows.length, 0, 'no unbound report')

    // ── 7. happy report: evidence by cached hash — one row, verdicts linked, summary ──
    const rep = await exec('aiVerifyReportAdd', {
        service: 'mx900', bundleHash: b.bundleHash, window: 'now-1h:now',
        summary: 'latency slope is down but traffic unproven', author: 'kilo-fixture',
        verdicts: [
            { point: 'traffic-path-alive', verdict: 'ok' },
            { point: 'leak-while-idle', verdict: 'fail', reason: 'slope -216/h', note: 'check router' },
        ],
    })
    assert.strictEqual(rep.accepted, 2, 'accepted 2')
    assert.ok(rep.reportId && rep.reportId.length >= 8, 'reportId: ' + rep.reportId)
    assert.strictEqual(rep.written.alerts, 1, 'one alert for one fail')
    assert.strictEqual(rep.written.metrics, 2, 'two metric rows pushed')

    const feed = await exec('aiVerifyReportList', { service: 'mx900' })
    assert.strictEqual(feed.rows.length, 1, 'ONE report per completed analysis')
    const rec = feed.rows[0]
    assert.strictEqual(rec.id, rep.reportId, 'feed id == reportId')
    assert.strictEqual(rec.author, 'kilo-fixture', 'author explicit')
    assert.strictEqual(rec.window, 'now-1h:now', 'window explicit')
    assert.ok(rec.summary.includes('slope is down'), 'summary on the feed')
    assert.ok(rec.verdicts.fail === 1 && rec.verdicts.ok === 1, 'counts: ' + JSON.stringify(rec.verdicts))
    assert.strictEqual(rec.hasBundle, true, 'evidence stored with the report')

    // metric mirror arrived via the journal port
    const metricRows = Journal.DB.openTables.get('service_metric').scan({ start: 0, end: 'now', where: [{ field: 'svc', op: 'eq', value: 'mx900' }, { field: 'device', op: 'eq', value: 'aiverify' }] })
    const byMetric = {}
    for (const r of metricRows) byMetric[r.metric] = r.value
    assert.strictEqual(byMetric['traffic-path-alive'], 1, 'ok mirrored as 1')
    assert.strictEqual(byMetric['leak-while-idle'], 0, 'fail mirrored as 0')

    // alert identity: message = service:point severity; volatile reason only in data
    const events = Journal.DB.openTables.get('service_event').scan({ start: 0, end: 'now', where: [{ field: 'device', op: 'eq', value: 'AiVerify' }] })
    const alerts = events.filter(e => e.event === 'alert')
    assert.ok(alerts.length >= 1, 'alert registered')
    assert.strictEqual(alerts[alerts.length - 1].data, 'mx900:leak-while-idle high', 'message identity: ' + JSON.stringify(alerts[alerts.length - 1]))
    assert.ok(JSON.stringify(alerts).includes('slope -216/h'), 'reason survives in the event trace')
    assert.ok(!alerts.some(a => String(a.data).includes('slope')), 'reason is NOT in the message')

    // ── 8. reportGet: full picture from stored data alone ──
    const one = await exec('aiVerifyReportGet', { id: rep.reportId })
    assert.ok(one.found, 'found')
    assert.strictEqual(one.report.summary, 'latency slope is down but traffic unproven', 'summary readable')
    assert.strictEqual(one.report.author, 'kilo-fixture', 'author readable')
    assert.strictEqual(one.verdicts.length, 2, 'verdicts linked to the report')
    assert.ok(one.bundle && one.bundle.service === 'mx900' && one.bundle.bundleHash === b.bundleHash, 'stored bundle is exactly what was judged')
    const none = await exec('aiVerifyReportGet', { id: 'zzz-nothing' })
    assert.strictEqual(none.found, false, 'unknown id: found=false, not an error')

    // ── 9. evidence by the returned bundle itself (hash recomputed; mismatch = stale) ──
    const clone = o => JSON.parse(JSON.stringify(o))
    const byBundle = await exec('aiVerifyReportAdd', { service: 'mx900', bundle: clone(b), bundleHash: b.bundleHash, verdicts: [
        { point: 'traffic-path-alive', verdict: 'ok' },
    ] })
    assert.strictEqual(byBundle.accepted, 1, 'accepted with bundle param')
    assert.strictEqual(byBundle.written.rows, 2, 'the silent point auto-closed as skipped')
    const one9 = await exec('aiVerifyReportGet', { id: byBundle.reportId })
    assert.strictEqual(one9.bundle.bundleHash, b.bundleHash, 'bundle stored under recomputed hash')
    assert.ok(one9.verdicts.some(v => v.point === 'leak-while-idle' && v.verdict === 'skipped' && v.reason.includes('not answered')), 'silence is recorded, not hidden')
    await err(() => exec('aiVerifyReportAdd', { service: 'mx900', bundle: clone(b), bundleHash: 'ffffffff', verdicts: [{ point: 'traffic-path-alive', verdict: 'ok' }] }), 'AV_STALE_BUNDLE')

    // ── 10. report without evidence only when nothing needs it (no-data) ──
    const nodata = await exec('aiVerifyReportAdd', { service: 'mx900', summary: 'service stopped, judging nothing', verdicts: [
        { point: 'leak-while-idle', verdict: 'no-data', reason: 'service stopped — no material to judge' },
    ] })
    assert.strictEqual(nodata.accepted, 1, 'no-data needs no binding: ' + JSON.stringify(nodata.failed))
    assert.strictEqual(nodata.written.rows, 2, 'the other point auto-closed as skipped')
    const one10 = await exec('aiVerifyReportGet', { id: nodata.reportId })
    assert.strictEqual(one10.report.bundleHash, '', 'report carries no evidence')
    assert.strictEqual(one10.bundle, null, 'no bundle stored')
    assert.ok(one10.verdicts.some(v => v.point === 'traffic-path-alive' && v.verdict === 'skipped'), 'auto-skipped needs no binding either')

    // ── 11. health: last verdicts, streak, metric min from the mirror ──
    const health = await exec('aiVerifyHealth', { service: 'mx900' })
    assert.strictEqual(health.hasSpec, true, 'hasSpec')
    assert.strictEqual(health.points, 2, 'points counted')
    assert.deepStrictEqual(health.unverified, [], 'both points judged')
    const tp = health.verdicts.find(v => v.point === 'traffic-path-alive')
    const leak = health.verdicts.find(v => v.point === 'leak-while-idle')
    assert.strictEqual(tp.verdict, 'skipped', 'last report (no-data) left tp silent — recorded, not an implicit ok')
    assert.strictEqual(tp.failStreak, 0, 'skipped breaks the fail streak')
    assert.strictEqual(tp.minPeriod, -3, 'the mirror saw the auto-skipped (-3)')
    assert.strictEqual(leak.verdict, 'no-data', 'leak last is the no-data report')
    assert.strictEqual(leak.minPeriod, -3, 'the mirror saw fail(0), skipped(-3) and no-data(-2)')
    assert.strictEqual(health.bundleHash, b.bundleHash, 'health knows the latest evidence hash')

    // ── 12. verdicts rows: feeds and filters ──
    const all = await exec('aiVerifyVerdicts', { period: 'now-30d:now' })
    assert.ok(all.rows.length >= 4, 'rows: ' + all.rows.length)
    assert.ok(all.rows.every(r => r.service === 'mx900' && r.check), 'every row belongs to a report')
    const fails = await exec('aiVerifyVerdicts', { service: 'mx900', verdict: 'fail' })
    assert.ok(fails.rows.length === 1 && fails.rows[0].reason.includes('-216/h'), 'verdict+service filters')
    const leakRows = await exec('aiVerifyVerdicts', { service: 'mx900', point: 'leak-while-idle' })
    assert.ok(leakRows.rows.length === 3, 'point filter (fail, skipped, no-data)')
    assert.ok(leakRows.rows[0].ts < leakRows.rows[1].ts, 'chronological')
    assert.strictEqual((await exec('aiVerifyVerdicts', { period: '2098-01-01:2099-01-01' })).rows.length, 0, 'window filter')
    await err(() => exec('aiVerifyVerdicts', { verdict: 'bogus' }), 'AV_BAD_VERDICT')
    const sk = await exec('aiVerifyVerdicts', { service: 'mx900', verdict: 'skipped' })
    assert.ok(sk.rows.length === 2 && sk.rows.every(r => r.reason === 'not answered in this report'), 'platform silence is queryable: ' + JSON.stringify(sk.rows))

    // ── 13. summaryLang is a recommendation, not a gate: a summary in any language
    // is accepted (it only reaches the agent as advice, with the spec and the bundle) ──
    const ru = await exec('aiVerifyReportAdd', { service: 'mx900', bundleHash: b.bundleHash,
        summary: 'Задержка падает, но трафик не подтверждён — сводка на русском',
        verdicts: [{ point: 'traffic-path-alive', verdict: 'ok' }] })
    assert.strictEqual(ru.accepted, 1, 'a Russian summary under the en recommendation is accepted: ' + JSON.stringify(ru.failed))
    const ruRow = (await exec('aiVerifyReportList', { service: 'mx900' })).rows.at(-1)
    assert.strictEqual(ruRow.id, ru.reportId, 'the report is on the feed as any other')
    assert.strictEqual(ruRow.verdicts.skipped, 1, 'a one-question report still lands on the feed as full-coverage: the rest is skipped')

    // ── 14. the store is Journal's, shared via the published resource ──
    assert.strictEqual(AV.DB, Journal.DB, 'AiVerify works on the store published by Journal')
}

module.exports = { structure, run }

process.on('exit', () => { try { fs.rmSync(DIR, { recursive: true, force: true }) } catch { /* temp */ } })
