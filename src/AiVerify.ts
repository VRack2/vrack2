import {
    Device,
    Port,
    Rule,
    ErrorManager,
} from "vrack2-core";

import BasicPort from "vrack2-core/lib/ports/BasicPort";
import BasicType from "vrack2-core/lib/validator/types/BasicType";

import { Store, Table, Interval, defineLogTable } from 'vrack2-journal-db'
import type { ScanOptions, Row } from 'vrack2-journal-db'

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import IGuardMessage from "./interfaces/IGuardMessage";

ErrorManager.register('AiVerify', 'AV_SPEC_MISSING', 'No verification spec found for this service (expected services/<id>.verify.json next to the service file)')
ErrorManager.register('AiVerify', 'AV_SPEC_INVALID', 'Verification spec is unreadable or violates the standard (see ai-docs/api/Ai-Verify.md)', {
    problems: Rule.array().content(Rule.string()).description('Validation problems found in the spec'),
})
ErrorManager.register('AiVerify', 'AV_POINT_NOT_FOUND', 'Verification point id is not present in the service spec', {
    point: Rule.string().example('leak-while-idle').description('Unknown point id'),
})
ErrorManager.register('AiVerify', 'AV_BAD_VERDICT', 'Verdict must be one of: ok | fail | inconclusive | no-data', {
    verdict: Rule.any().description('Rejected verdict value'),
})
ErrorManager.register('AiVerify', 'AV_REASON_REQUIRED', 'A non-ok verdict requires a reason', {
    point: Rule.string().example('leak-while-idle').description('Point id without reason'),
})
ErrorManager.register('AiVerify', 'AV_STALE_BUNDLE', 'bundleHash does not match the evidence (re-run aiVerifyEvidence and judge the fresh bundle, or pass the bundle you judged in `bundle`)', {
    expected: Rule.string().example('b4f1c9a7').description('Hash the evidence actually resolves to'),
})
ErrorManager.register('AiVerify', 'AV_BUNDLE_INVALID', 'the `bundle` parameter is not a JSON object — pass the evidence exactly as aiVerifyEvidence returned it')
ErrorManager.register('AiVerify', 'AV_STORE_NOT_READY', 'AiVerify journal store is not open yet')
ErrorManager.register('AiVerify', 'AV_SERVICE_MANAGER_NF', 'ServiceManager device not found in this container (AiVerify needs it to resolve service file paths)')
ErrorManager.register('AiVerify', 'AV_JOURNAL_NF', 'Journal device not found in this container (AiVerify reads/writes the unified journal through it)')
ErrorManager.register('AiVerify', 'AV_JOURNAL_STORE_NF', 'Resource "Journal.store" is not published (Journal device in this master graph must publish the shared journal-db store)')

export interface IVerifyEvidence {
    device?: string
    shares?: string[]
    status?: boolean
    metric?: string
    period?: string
    precision?: string
    func?: string
    log?: { types?: string, devices?: string, limit?: number, since?: string }
    structure?: boolean
}

export interface IVerifyPoint {
    id: string
    claim: string
    tier: string
    evidence: IVerifyEvidence[]
    enforce?: string
    severity?: string
    kind?: string
    rule?: string
    failMeans?: string
    test?: string
    since?: string
}

export interface IVerifySpec {
    version: number
    intent?: string
    points: IVerifyPoint[]
    notCovered?: string[]
}

const VERDICTS = ['ok', 'fail', 'inconclusive', 'no-data', 'skipped']
const LOG_TYPES = ['notify', 'alert', 'error', 'terminal', 'terminate', 'event'] // journal channel events — the only logged traffic the model sees
const TIERS = ['auto', 'guided', 'eyes']
const SEVERITIES = ['critical', 'high', 'low']
const KINDS = ['freshness', 'invariant', 'correlation', 'judgement']
const VERDICT_VALUE: { [v: string]: number } = { ok: 1, fail: 0, inconclusive: -1, 'no-data': -2, skipped: -3 }

/**
 * AiVerify — service-level verification points: the standard lives in
 * `ai-docs/api/Ai-Verify.md`. Reads `services/<id>.verify.json` (a checklist of
 * key points with typed evidence pointers), builds a capped evidence bundle
 * (live device status/shares through the submaster, metrics/logs through
 * `Journal`, structure digest), accepts verdicts and registers them in three
 * registers: the `service_verify` history table, the `service_metric` mirror
 * (`<svc>/verify/<point-id>` = 1/0/-1/-2, trends via `serviceDeviceMetric`) and
 * an `alert` on every fail (unified journal of the master → Manager).
 */
export default class AiVerify extends Device {

    description(): string {
        return `Устройство AiVerify — сервисные точки проверки (стандарт: ai-docs/api/Ai-Verify.md): читает services/<id>.verify.json,
aiVerifyEvidence — чистое ЧТЕНИЕ: собирает улики для суждения (живые статусы/shares через submaster, метрики и логи через Journal, дайджест структуры), ничего не пишет;
aiVerifyReportAdd — создаёт ОТЧЁТ (единица учёта: проверка существует, только если совершён анализ): вердикты (ok|fail|inconclusive|no-data|skipped) + summary аналитика, строка в service_report (собранные улики или их хеш) + строки service_verify со ссылкой report, метрика <свой-id>.<point> и alert при fail; точки спеки, оставленные без вердикта, при закрытии отчёта дописываются платформой как skipped (-3, без alert) — отчёт всегда покрывает весь чеклист, молчание аналитика записано, а не скрыто;
отчёты пишет тот, кто анализирует (ИИ или сам сервис); человек их только читает: aiVerifyReportList (лента), aiVerifyReportGet (один отчёт с ульями), aiVerifyHealth (здоровье сервиса), aiVerifyVerdicts (строки вердиктов), aiVerifySpec (спек).
Спущенный анализ улик = отсутствие отчёта: aiVerifyEvidence не оставляет следов.`
    }

    shares = {
        evidenceBuilt: 0,
        reportsWritten: 0,
        lastReport: null as null | { service: string, at: number, reportId: string, accepted: number, failed: number },
    }

    outputs(): { [key: string]: BasicPort; } {
        return {
            'register.command': Port.standard().description('Register command into master'),
            'journal': Port.standard().description('Journal batch to the master Journal device ({ command: "journal", metrics: [...] })'),
            'submaster': Port.return().description('Submaster request to ServiceManager ({ command, data }) — returns the worker reply'),
        }
    }

    checkOptions(): { [key: string]: BasicType; } {
        return {
            'verifyRetention': Rule.string().required().default('1m:1y').description('service_verify retention "res:ttl" (pure TTL)'),
            'reportRetention': Rule.string().required().default('1m:90d').description('service_report retention "res:ttl" — stored reports (bundles are the heavy part)'),
            'structureDir': Rule.string().required().default('./structure').description('Directory of persisted container structures (used when the service is stopped)'),
            'serviceManagerDevice': Rule.string().required().default('ServiceManager').description('Device id of ServiceManager in this container'),
            'journalDevice': Rule.string().required().default('Journal').description('Device id of the Journal device in this container'),
            'maxBundleBytes': Rule.number().integer().min(4096).default(65536).description('Hard cap of the evidence bundle JSON size'),
            'maxDevices': Rule.number().integer().min(1).default(12).description('Max devices described in one bundle'),
            'maxMetricPoints': Rule.number().integer().min(5).default(200).description('Max rows returned per metric pointer (summary survives clipping)'),
            'valueMax': Rule.number().integer().min(32).default(500).description('Max stored value length in bundle shares/logs (truncated at collect time)'),
            'defaultWindow': Rule.string().required().default('now-1h:now').description('Evidence window used when a pointer has no period, passed to Journal as-is: "start:end" (e.g. "now-6h:now") or ms'),
            'staleAfter': Rule.number().integer().min(1).default(7).description('Days after which a never/latest-failing point without a fresh verdict is reported as stale'),
            'summaryLang': Rule.string().default('en').description("Recommended language for the report summary: ru | en (empty - none); echoed by aiVerifySpec/aiVerifyEvidence so it reaches the agent with the brief - a recommendation, nothing is enforced"),
        }
    }

    DB: Store | null = null
    verifyTable: Table | null = null
    reportTable: Table | null = null
    /** recent evidence per service (RAM, FIFO ~5): { hash, at, window, bundle } — resolves
     *  a declared bundleHash back to the analyst's material; not a register, a convenience cache */
    protected lastBundles: { [svc: string]: { hash: string, at: number, window: string, bundle: string }[] } = {}
    protected specCache: { [svc: string]: { mtimeMs: number, spec: IVerifySpec | null, problems: string[] } } = {}

    async onStartAsync(): Promise<void> {
        // The journal-db store is owned by Journal and shared as a container
        // resource (publish/resolve — ai-doc-en/03-device.md §Container resources,
        // raw-key convention like vrack2-backup's 'BackupDB.store'). AiVerify only
        // creates its own table on that store; flush/closeAll belong to Journal,
        // and stopAll's reverse order guarantees our onStop() runs before it.
        let store: Store
        try {
            store = this.resolve('Journal.store') as Store
        } catch {
            throw ErrorManager.make('AV_JOURNAL_STORE_NF')
        }
        this.DB = store
        this.verifyTable = this.DB.create(defineLogTable({
            name: 'service_verify',
            desc: 'Service verification verdicts: { ts, svc, point, verdict, reason, note, bundleHash, check } — `check` is the id of the service_report they belong to',
            columns: { ts: 'delta', svc: 'dictionary', point: 'dictionary', verdict: 'dictionary', reason: 'auto', note: 'auto', bundleHash: 'dictionary', check: 'dictionary' },
            retention: this.options.verifyRetention,
            dims: ['svc', 'point', 'verdict', 'check'],
            cluster: ['svc', 'point'],
        }))
        // the report entity: a check exists only when an analysis was done, and its record
        // is this single row — written once by aiVerifyReportAdd, immutable forever
        // (re-analysis = a new report); evidence is stored here (or by hash) and verdicts
        // link back via service_verify.check; aiVerifyEvidence writes nothing at all,
        // so an abandoned analysis leaves no trace — a human opens aiVerifyReportList
        this.reportTable = this.DB.create(defineLogTable({
            name: 'service_report',
            desc: 'Service verification reports (one immutable row per completed analysis): { ts, svc, id, window, bundleHash, bundle, actor, summary, verdicts }',
            columns: { ts: 'delta', svc: 'dictionary', id: 'dictionary', window: 'auto', bundleHash: 'dictionary', bundle: 'auto', actor: 'dictionary', summary: 'auto', verdicts: 'auto' },
            retention: this.options.reportRetention,
            dims: ['svc', 'id', 'bundleHash', 'actor'],
            cluster: ['svc', 'id'],
        }))
    }

    onStop(): void {
        for (const key in this.specCache) delete this.specCache[key]
        // only our own table — the shared Store itself is closed by its owner
        // (Journal), which stops after us (stopAll is reverse start order)
        if (this.verifyTable) {
            try { this.verifyTable.flush(); this.verifyTable.compact() } catch { /* best effort */ }
            this.verifyTable = null
        }
        if (this.reportTable) {
            try { this.reportTable.flush(); this.reportTable.compact() } catch { /* best effort */ }
            this.reportTable = null
        }
        this.DB = null
    }

    /** onStart: register the command surface into Master */
    onStart(): void {
        this.registerCommand('aiVerifySpec', 3, 'Service verification spec',
            'Read and validate services/<id>.verify.json (verification points standard) — intent, points, problems, hasSpec, plus the recommended summary language (summaryLang) so the brief arrives complete. No live reads.',
            { service: Rule.string().maxLength(120).required().example('test-service').description('Service id') },
            this.apiAiVerifySpec.bind(this))

        this.registerCommand('aiVerifyEvidence', 3, 'Verification evidence (pure read)',
            'Read the evidence an analyst needs to judge: live device status/shares (submaster), metric series with computed slope (Journal), compacted logs, structure digest, auto-point verdicts — a capped bundle keyed by bundleHash. Writes nothing: an abandoned analysis leaves no report. Drill into a point or narrow the window freely, then call aiVerifyReportAdd once. Capped by maxBundleBytes; clipping is reported in truncated[]. The bundle carries summaryLang: the language recommended for the summary.',
            {
                service: Rule.string().maxLength(120).required().example('test-service').description('Service id'),
                point: Rule.string().maxLength(120).default('').example('leak-while-idle').description('Single point id (empty - all points)'),
                window: Rule.string().maxLength(60).default('').example('now-6h:now').description('Evidence window "start:end" (empty - device defaultWindow, pointer period wins); passed to Journal as-is'),
                maxBytes: Rule.number().integer().default(0).description('Bundle size cap, bytes (0 - use device maxBundleBytes)'),
            },
            this.apiAiVerifyEvidence.bind(this))

        this.registerCommand('aiVerifyReportAdd', 2, 'Add verification report',
            'Create the report — the record that an analysis was done (a check exists only when verdicts are submitted). The report row (service_report, immutable, id returned as reportId) carries the window, author, summary and the evidence (pass the judged `bundle` back — its hash is recomputed — or a `bundleHash` resolved from recent aiVerifyEvidence). Verdicts (ok|fail|inconclusive|no-data|skipped) append service_verify rows linked to the report, write the `<aiVerifyId>.<point>` metric (ok=1/fail=0/inconclusive=-1/no-data=-2/skipped=-3) and raise an alert on fail. The report always covers the whole checklist: every spec point left without a verdict is auto-closed as `skipped` ("not answered in this report", no alert) — silence is recorded, never an implicit ok. No evidence binding needed only for no-data/skipped verdicts or a self-assessed auto point.',
            {
                service: Rule.string().maxLength(120).required().example('test-service').description('Service id'),
                verdicts: Rule.array().required().content(Rule.object().fields({
                    point: Rule.string().maxLength(120).required().example('leak-while-idle').description('Point id from the spec'),
                    verdict: Rule.string().maxLength(20).required().example('fail').description('ok | fail | inconclusive | no-data | skipped (points you leave silent are auto-closed as skipped at report close)'),
                    reason: Rule.string().maxLength(2000).default('').description('Why (required for every verdict except ok)'),
                    note: Rule.string().maxLength(2000).default('').description('What to do (optional)'),
                    severity: Rule.string().maxLength(20).default('').example('high').description('critical | high | low (empty - the point severity)'),
                })).description('Verdicts rendered by the analysis'),
                summary: Rule.string().maxLength(4000).default('').example('all within the rules; did not like the rising abort rate').description('Final formulation of the analysis (optional, stored on the report; any language - the recommendation travels with the brief)'),
                author: Rule.string().maxLength(120).default('').example('kilo').description('Who performed the analysis (empty - command envelope, "unknown" for anonymous channels like MCP)'),
                bundleHash: Rule.any().default(null).example('b4f1c9a7').description('bundleHash of the evidence the verdicts were made from (resolved against recent aiVerifyEvidence)'),
                bundle: Rule.any().default(null).description('The judged evidence itself (as aiVerifyEvidence returned it; hash recomputed and stored with the report; use it when the cache no longer holds the hash)'),
                window: Rule.string().maxLength(60).default('').example('now-6h:now').description('Service time the analysis covers (empty - the evidence window)'),
            },
            this.apiAiVerifyReportAdd.bind(this))

        this.registerCommand('aiVerifyReportList', 3, 'Verification reports feed',
            'Feed of verification reports (service_report): one row per completed analysis - id, service, time, window, author, bundleHash, verdict counts and the analyst summary. What a human opens first ("how many checks today, all green, summaries clean - ok"). Absence of reports means nobody analyzed - evidence reads do not appear here. Chronological, newest at the end.',
            {
                service: Rule.string().maxLength(120).default('').example('test-service').description('Filter by service id (empty - all)'),
                period: Rule.string().maxLength(60).default('now-7d:now').example('now-1d:now').description('Period "start:end" as in serviceDeviceMetric'),
                limit: Rule.number().integer().min(1).max(1000).default(50).description('Max reports to return (latest)'),
            },
            this.apiAiVerifyReportList.bind(this))

        this.registerCommand('aiVerifyReportGet', 3, 'One verification report',
            'One verification report by id: report meta (service, time, window, author, bundleHash), the analyst summary and every verdict linked to it, plus the stored evidence bundle as judged at analysis time (readable long after, independent of any RAM state).',
            {
                id: Rule.string().maxLength(40).required().example('m1a2b3c4d5e6').description('Report id (reportId from aiVerifyReportAdd)'),
            },
            this.apiAiVerifyReportGet.bind(this))

        this.registerCommand('aiVerifyHealth', 3, 'Current service health',
            'Current health of a service per its own checklist: last verdict per verification point with age, fail streak and the period metric minimum, plus unverified points (spec minus ever-judged). The one-command answer to "is this service healthy".',
            {
                service: Rule.string().maxLength(120).required().example('test-service').description('Service id'),
                period: Rule.string().maxLength(60).default('now-30d:now').example('now-7d:now').description('Window of the metric minimum rollup, "start:end" as in serviceDeviceMetric'),
            },
            this.apiAiVerifyHealth.bind(this))

        this.registerCommand('aiVerifyVerdicts', 3, 'Verdict rows (service_verify)',
            'Verdict rows from the service_verify table — the detail data under the reports (chronological, newest at the end; the latest `limit` rows of the period). With `service` it is one service history, without it the global verdict feed. Rows carry the `check` id of their report (aiVerifyReportGet). Empty service/point/verdict - no filter.',
            {
                service: Rule.string().maxLength(120).default('').example('test-service').description('Filter by service id (empty - all services)'),
                point: Rule.string().maxLength(120).default('').example('leak-while-idle').description('Filter by point id (empty - all)'),
                verdict: Rule.string().maxLength(20).default('').example('fail').description('Filter by verdict: ok|fail|inconclusive|no-data|skipped (empty - all)'),
                period: Rule.string().maxLength(60).default('now-7d:now').example('now-30d:now').description('Period "start:end" as in serviceDeviceMetric'),
                limit: Rule.number().integer().min(1).max(10000).default(200).description('Max rows to return (latest)'),
            },
            this.apiAiVerifyVerdicts.bind(this))
    }

    protected registerCommand(command: string, level: number, short: string, description: string, rules: { [k: string]: BasicType }, handler: (data: any, gData: IGuardMessage) => any) {
        this.ports.output['register.command'].push({
            command, short, description, level, owner: this.type, icon: 'check-circle-fill', handler, rules,
            return: Rule.object().description('Result shape: see ai-docs/api/Ai-Verify.md'),
        })
    }

    /******      SERVICE / SPEC ACCESS      *******/

    protected get serviceManager(): any {
        const sm = this.Container.devices[this.options.serviceManagerDevice]
        if (!sm) throw ErrorManager.make('AV_SERVICE_MANAGER_NF')
        return sm
    }

    protected get journalDeviceRef(): any {
        const j = this.Container.devices[this.options.journalDevice]
        if (!j) throw ErrorManager.make('AV_JOURNAL_NF')
        return j
    }

    /** Service record via ServiceManager.apiService (id, run, startedAt, errors, filePath...) */
    protected async serviceRecord(service: string): Promise<any> {
        return await this.serviceManager.apiService({ service })
    }

    protected specPathFor(filePath: string): string {
        return filePath.replace(/\.json$/, '.verify.json')
    }

    /** Read + validate the spec file; cached by mtime. hasSpec=false when absent. */
    protected readSpec(service: string, filePath: string): { hasSpec: boolean, spec: IVerifySpec | null, problems: string[] } {
        const specPath = this.specPathFor(filePath)
        if (!fs.existsSync(specPath)) return { hasSpec: false, spec: null, problems: [] }
        const mtimeMs = fs.statSync(specPath).mtimeMs
        const cached = this.specCache[service]
        if (cached && cached.mtimeMs === mtimeMs) return { hasSpec: true, spec: cached.spec, problems: cached.problems }
        let raw: any
        try {
            raw = JSON.parse(fs.readFileSync(specPath, 'utf8'))
        } catch (e) {
            const problems = [`spec file is not valid JSON: ${(e as Error).message}`]
            this.specCache[service] = { mtimeMs, spec: null, problems }
            return { hasSpec: true, spec: null, problems }
        }
        const { spec, problems } = this.validateSpec(raw)
        this.specCache[service] = { mtimeMs, spec, problems }
        return { hasSpec: true, spec, problems }
    }

    protected validateSpec(raw: any): { spec: IVerifySpec | null, problems: string[] } {
        const problems: string[] = []
        if (!raw || typeof raw !== 'object') return { spec: null, problems: ['spec must be a JSON object'] }
        if (raw.version !== 1) problems.push(`version must be 1 (got ${JSON.stringify(raw.version)})`)
        if (!Array.isArray(raw.points)) problems.push('points must be an array')
        if (Array.isArray(raw.points) && raw.points.length > 12) problems.push(`points: ${raw.points.length} > 12 (key points only)`)
        const points: IVerifyPoint[] = []
        const ids = new Set<string>()
        for (const [i, p] of (Array.isArray(raw.points) ? raw.points : []).entries()) {
            if (!p || typeof p !== 'object') { problems.push(`points[${i}]: must be an object`); continue }
            if (typeof p.id !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p.id)) problems.push(`points[${i}].id: kebab-case string required ("${p.id}")`)
            else if (ids.has(p.id)) problems.push(`points[${i}].id: duplicate id "${p.id}"`)
            else ids.add(p.id)
            if (typeof p.claim !== 'string' || !p.claim.trim()) problems.push(`points[${i}].claim: one-line assertion required`)
            if (!TIERS.includes(p.tier)) problems.push(`points[${i}].tier: must be ${TIERS.join('|')} (got "${p.tier}")`)
            if (!Array.isArray(p.evidence) || !p.evidence.length) problems.push(`points[${i}].evidence: at least one typed pointer required`)
            if (p.severity !== undefined && !SEVERITIES.includes(p.severity)) problems.push(`points[${i}].severity: must be ${SEVERITIES.join('|')}`)
            if (p.kind !== undefined && !KINDS.includes(p.kind)) problems.push(`points[${i}].kind: must be ${KINDS.join('|')}`)
            const ev: IVerifyEvidence[] = []
            for (const [k, e] of (Array.isArray(p.evidence) ? p.evidence : []).entries()) {
                if (!e || typeof e !== 'object') { problems.push(`points[${i}].evidence[${k}]: must be an object`); continue }
                const typed = e as IVerifyEvidence
                const known = (typed.device !== undefined) || (typed.log !== undefined) || (typed.structure === true)
                if (!known) { problems.push(`points[${i}].evidence[${k}]: must carry device / log / structure`); continue }
                if (typed.device !== undefined && typeof typed.device !== 'string') problems.push(`points[${i}].evidence[${k}].device: string required`)
                if (typed.metric !== undefined && typed.device === undefined) problems.push(`points[${i}].evidence[${k}]: metric requires device`)
                if (typed.log) {
                    const bad = String(typed.log.types ?? '').split(/[ ,]+/).filter(Boolean).filter((t: string) => !LOG_TYPES.includes(t.toLowerCase()))
                    if (bad.length) problems.push(`points[${i}].evidence[${k}].log.types: "${bad.join(', ')}" not allowed — use ${LOG_TYPES.join('|')}`)
                }
                ev.push(typed)
            }
            points.push({
                id: String(p.id ?? ''), claim: String(p.claim ?? ''), tier: String(p.tier ?? ''), evidence: ev,
                enforce: typeof p.enforce === 'string' ? p.enforce : undefined,
                severity: typeof p.severity === 'string' ? p.severity : undefined,
                kind: typeof p.kind === 'string' ? p.kind : undefined,
                rule: typeof p.rule === 'string' ? p.rule : undefined,
                failMeans: typeof p.failMeans === 'string' ? p.failMeans : undefined,
                test: typeof p.test === 'string' ? p.test : undefined,
                since: typeof p.since === 'string' ? p.since : undefined,
            })
        }
        return { spec: problems.length ? null : { version: 1, intent: typeof raw.intent === 'string' ? raw.intent : undefined, points, notCovered: Array.isArray(raw.notCovered) ? raw.notCovered.map(String) : [] }, problems }
    }

    /** Resolve a service + its (valid) spec; throws the standard errors. */
    protected async requireSpec(service: string): Promise<{ conf: any, spec: IVerifySpec, problems: string[] }> {
        const conf = await this.serviceRecord(service)
        const { hasSpec, spec, problems } = this.readSpec(service, conf.filePath)
        if (!hasSpec) throw ErrorManager.make('AV_SPEC_MISSING')
        if (!spec) throw ErrorManager.make('AV_SPEC_INVALID', { problems })
        return { conf, spec, problems }
    }

    /******      COMMAND HANDLERS      *******/

    async apiAiVerifySpec(data: { service: string }, gData: IGuardMessage) {
        const conf = await this.serviceRecord(data.service)
        const { hasSpec, spec, problems } = this.readSpec(data.service, conf.filePath)
        if (!hasSpec) return { service: data.service, hasSpec: false, valid: false, problems: [], intent: '', points: [], notCovered: [], specPath: this.specPathFor(conf.filePath), summaryLang: String(this.options.summaryLang ?? '') }
        return {
            service: data.service, hasSpec: true, valid: !!spec, problems,
            specPath: this.specPathFor(conf.filePath), summaryLang: String(this.options.summaryLang ?? ''),
            intent: spec?.intent ?? '',
            points: (spec?.points ?? []).map(p => ({
                id: p.id, claim: p.claim, tier: p.tier, severity: p.severity ?? 'high', kind: p.kind ?? 'correlation',
                evidence: p.evidence, enforce: p.enforce ?? null, rule: p.rule ?? null, failMeans: p.failMeans ?? null, test: p.test ?? null, since: p.since ?? null,
            })),
            notCovered: spec?.notCovered ?? [],
        }
    }

    async apiAiVerifyEvidence(data: { service: string, point: string, window: string, maxBytes: number }, gData: IGuardMessage) {
        const { conf, spec } = await this.requireSpec(data.service)
        const points = data.point ? spec.points.filter(p => p.id === data.point) : spec.points
        if (data.point && !points.length) throw ErrorManager.make('AV_POINT_NOT_FOUND', { point: data.point })

        const window = data.window || this.options.defaultWindow
        const [winStart, winEnd] = Interval.period(window)

        const truncated: string[] = []
        const specErrors: string[] = []
        const missing: string[] = []

        const structure = await this.collectStructure(data.service, !!conf.run)
        const deviceIds = this.referencedDevices(points, structure, specErrors)

        const live = !!conf.run
        if (!live) missing.push('live device status/shares (service not running — verdicts over live pointers must be no-data)')

        const devices = live ? await this.collectDevices(data.service, deviceIds.slice(0, this.options.maxDevices), truncated) : []
        const metrics = await this.collectMetrics(data.service, points, window, specErrors, truncated)
        const logs = await this.collectLogs(data.service, points, window, winStart, winEnd, truncated)
        const autoVerdicts = live ? this.buildAutoVerdicts(points, devices) : []

        const bundle: any = {
            service: data.service,
            specVersion: spec.version,
            window,
            summaryLang: String(this.options.summaryLang ?? ''),
            serviceState: { run: !!conf.run, startedAt: conf.startedAt ?? null, errors: conf.errors ?? 0 },
            structure, devices, metrics, logs, autoVerdicts, specErrors, missing, truncated,
        }
        // hash AFTER clip: bundleHash binds the exact rendering the judge saw, not a fuller one
        this.clipBundle(bundle, Number(data.maxBytes) || Number(this.options.maxBundleBytes))
        bundle.bundleHash = this.hashBundle(bundle)

        // pure read: no register is written. The evidence enters the durable record
        // only inside a report — here it just lands in the RAM cache, so a later
        // aiVerifyReportAdd can resolve the declared bundleHash back to this material
        this.rememberBundle(data.service, bundle.bundleHash, window, JSON.stringify(bundle))
        this.shares.evidenceBuilt++
        this.render()

        return bundle
    }

    protected rememberBundle(svc: string, hash: string, window: string, bundle: string): void {
        const list = this.lastBundles[svc] ??= []
        list.push({ hash, at: Date.now(), window, bundle })
        while (list.length > 5) list.shift()
    }

    protected findBundle(svc: string, hash: string): { hash: string, at: number, window: string, bundle: string } | null {
        for (const e of this.lastBundles[svc] ?? []) if (e.hash === hash) return e
        return null
    }

    async apiAiVerifyReportAdd(data: { service: string, verdicts: any[], summary: string, author: string, bundleHash: any, bundle: any, window: string }, gData: IGuardMessage) {
        const { spec } = await this.requireSpec(data.service)
        if (!this.verifyTable || !this.reportTable) throw ErrorManager.make('AV_STORE_NOT_READY')
        const summary = String(data.summary ?? '').trim()
        const now = Date.now()

        // evidence resolution — the report is the unit of record, its bundleHash binds
        // what the analyst judged: (1) the judged bundle itself (hash recomputed — we
        // store exactly what produced the verdicts), (2) a declared hash resolved against
        // recent aiVerifyEvidence, (3) nothing — legal only for no-data / self-assessed
        // auto verdicts; anything else is a stale-guard failure, not an unbound report
        let givenHash = (data.bundleHash === null || data.bundleHash === undefined) ? '' : String(data.bundleHash)
        let bundleText = ''
        let evidenceWindow = ''
        if (data.bundle !== null && data.bundle !== undefined) {
            let judged: any = data.bundle
            if (typeof judged === 'string') { try { judged = JSON.parse(judged) } catch { throw ErrorManager.make('AV_BUNDLE_INVALID') } }
            if (typeof judged !== 'object' || judged === null) throw ErrorManager.make('AV_BUNDLE_INVALID')
            delete judged.bundleHash // re-add after clip: the hash of a round-tripped bundle must match its own field
            const h = this.hashBundle(judged)
            if (givenHash && givenHash !== h) throw ErrorManager.make('AV_STALE_BUNDLE', { expected: h })
            givenHash = h
            evidenceWindow = String(judged.window ?? '')
            judged.bundleHash = h // same attach-after-hash order as aiVerifyEvidence: stored bundles carry their own hash
            const cap = 3 * (Number(this.options.maxBundleBytes) || 65536)
            let stored = JSON.stringify(judged)
            if (stored.length > cap) stored = stored.slice(0, cap) + '…'
            bundleText = stored
            this.rememberBundle(data.service, h, evidenceWindow, stored)
        } else if (givenHash) {
            const cached = this.findBundle(data.service, givenHash)
            if (cached) { bundleText = cached.bundle; evidenceWindow = cached.window }
        }

        const reportId = Date.now().toString(36) + crypto.randomBytes(3).toString('hex')
        const accepted: any[] = []
        const failed: { point: string, error: string }[] = []
        const metricRows: any[] = []
        const counts: { [v: string]: number } = {}
        let alerts = 0

        for (const v of data.verdicts ?? []) {
            const point = String(v?.point ?? '')
            const p = spec.points.find(sp => sp.id === point)
            if (!p) { failed.push({ point, error: 'AV_POINT_NOT_FOUND' }); continue }
            const verdict = String(v?.verdict ?? '')
            if (!VERDICTS.includes(verdict)) { failed.push({ point, error: `AV_BAD_VERDICT: ${JSON.stringify(verdict)}` }); continue }
            const reason = String(v?.reason ?? '').trim()
            if (verdict !== 'ok' && !reason) { failed.push({ point, error: 'AV_REASON_REQUIRED' }); continue }

            // an unresolvable hash is a stale verdict, not an unbound one: for verdicts
            // that need material the evidence must actually be there (bundled or cached)
            if (verdict !== 'no-data' && verdict !== 'skipped' && (p.tier !== 'auto' || !p.enforce) && !(givenHash && bundleText)) {
                const last = (this.lastBundles[data.service] ?? []).slice(-1)[0]
                failed.push({ point, error: `AV_STALE_BUNDLE: evidence not bound (declared: ${givenHash || 'none'}) — pass a bundleHash of recent aiVerifyEvidence (last: ${last?.hash ?? 'none'}) or the judged bundle itself` })
                continue
            }

            const severity = String(v?.severity || p.severity || 'high')
            const ts = now
            this.verifyTable.append({ ts, svc: data.service, point, verdict, reason, note: String(v?.note ?? ''), bundleHash: givenHash || 'auto:' + (p.enforce ?? ''), check: reportId })
            // mirror key device = our own id (journal lowercases it) — the same model as
            // every container metric: rows live under the writer's device, no alias;
            // a real device of the service cannot collide (lowercase id is impossible)
            metricRows.push({ ts, svc: data.service, device: this.id.toLowerCase(), metric: point, value: VERDICT_VALUE[verdict] })
            if (verdict === 'fail') {
                alerts++
                // message-based identity (unwritten VRack2 rule: an alert/event is unique by
                // its message, dedup key Service.Device.<type>.message — so volatile text
                // (per-run reasons) goes to the trace and the service_verify row, never
                // into the message, or every flapping report becomes a "new" alert
                this.alert(`${data.service}:${point} ${severity}`, { reason, point, severity, service: data.service, bundleHash: givenHash })
            }
            accepted.push({ point, verdict, severity })
            counts[verdict] = (counts[verdict] || 0) + 1
        }

        // the report must cover the whole checklist: points the analyst left silent are
        // closed by the platform with its own word — recorded silence is data, absent
        // silence is an implicit "ok" nobody said (and a feed row that reads complete
        // while 4 of 5 points were never answered); skipped needs no evidence binding
        let skipped = 0
        if (accepted.length) {
            const answered = new Set(accepted.map(a => a.point))
            for (const p of spec.points) {
                if (answered.has(p.id)) continue
                this.verifyTable.append({ ts: now, svc: data.service, point: p.id, verdict: 'skipped', reason: 'not answered in this report', note: '', bundleHash: '', check: reportId })
                metricRows.push({ ts: now, svc: data.service, device: this.id.toLowerCase(), metric: p.id, value: VERDICT_VALUE['skipped'] })
                counts['skipped'] = (counts['skipped'] || 0) + 1
                skipped++
            }
        }

        if (metricRows.length) this.ports.output['journal'].push({ command: 'journal', metrics: metricRows })

        // the report is born here, in one immutable row — nothing is written for verdicts
        // that all failed validation, an analysis that produced nothing did not happen
        if (accepted.length) {
            this.reportTable.append({
                ts: now, svc: data.service, id: reportId,
                window: String(data.window ?? '') || evidenceWindow,
                bundleHash: givenHash, bundle: bundleText,
                actor: String(data.author ?? '') || this.checkActor(gData),
                summary, verdicts: JSON.stringify(counts),
            })
            this.shares.reportsWritten++
        }

        this.shares.lastReport = { service: data.service, at: now, reportId: accepted.length ? reportId : '', accepted: accepted.length, failed: failed.length }
        this.render()

        return { accepted: accepted.length, skipped, failed, written: { rows: accepted.length + skipped, metrics: metricRows.length, alerts }, reportId: accepted.length ? reportId : '' }
    }

    async apiAiVerifyHealth(data: { service: string, period: string }, gData: IGuardMessage) {
        const { conf, spec } = await this.requireSpec(data.service)
        if (!this.verifyTable) throw ErrorManager.make('AV_STORE_NOT_READY')
        Interval.period(data.period || 'now-30d:now') // fail fast on a malformed window — the per-point rollup below swallows read errors by design
        const now = Date.now()

        const byPoint: { [point: string]: { ts: number, verdict: string, reason: string }[] } = {}
        const where: NonNullable<ScanOptions['where']> = [{ field: 'svc', op: 'eq', value: data.service }]
        for (const r of this.verifyTable.scan({ start: 0, end: 'now', where, select: ['ts', 'point', 'verdict', 'reason'] }) as Row[]) {
            const point = String(r.point ?? '')
            ;(byPoint[point] ??= []).push({ ts: Number(r.ts), verdict: String(r.verdict), reason: String(r.reason ?? '') })
        }

        const journal = this.journalDeviceRef
        const verdicts: any[] = []
        for (const p of spec.points) {
            const rows = byPoint[p.id] ?? []
            if (!rows.length) continue
            const last = rows[rows.length - 1]
            let failStreak = 0
            for (let i = rows.length - 1; i >= 0 && rows[i].verdict === 'fail'; i--) failStreak++
            let minPeriod: number | null = null
            try {
                const m = journal.readMetric(data.service, this.id.toLowerCase(), p.id, data.period || 'now-30d:now', '1d', 'min')
                if (m.relevant) {
                    const vals = m.rows.map((row: any) => row.value).filter((v: any) => typeof v === 'number' && Number.isFinite(v))
                    if (vals.length) minPeriod = Math.min(...vals)
                }
            } catch { /* no journal data yet */ }
            verdicts.push({
                point: p.id, severity: p.severity ?? 'high', verdict: last.verdict, at: last.ts,
                ago: this.formatAge(now - last.ts), failStreak, minPeriod, reason: last.reason || null,
                stale: (now - last.ts) > this.options.staleAfter * 86400000 && last.verdict !== 'ok',
            })
        }
        // documented order: severity rank, then failing first, then streak desc
        verdicts.sort((a, b) => {
            const sev = SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
            if (sev) return sev
            const af = a.verdict === 'fail' ? 1 : 0
            const bf = b.verdict === 'fail' ? 1 : 0
            if (af !== bf) return bf - af
            return b.failStreak - a.failStreak
        })

        const judged = new Set(Object.keys(byPoint).filter(point => (byPoint[point] ?? []).some(r => r.verdict !== 'skipped')))
        const lastBundle = (this.lastBundles[data.service] ?? []).slice(-1)[0]

        return {
            service: data.service, hasSpec: true, points: spec.points.length,
            run: !!conf.run,
            bundleHash: lastBundle?.hash ?? null,
            bundleAge: lastBundle ? this.formatAge(now - lastBundle.at) : null,
            verdicts,
            unverified: spec.points.filter(p => !judged.has(p.id)).map(p => p.id),
        }
    }

    async apiAiVerifyVerdicts(data: { service: string, point: string, verdict: string, period: string, limit: number }, gData: IGuardMessage) {
        if (!this.verifyTable) throw ErrorManager.make('AV_STORE_NOT_READY')
        if (data.verdict && !VERDICTS.includes(data.verdict)) throw ErrorManager.make('AV_BAD_VERDICT')
        const [start, end] = Interval.period(data.period || 'now-7d:now')
        const where: NonNullable<ScanOptions['where']> = []
        if (data.service) where.push({ field: 'svc', op: 'eq', value: data.service })
        if (data.point) where.push({ field: 'point', op: 'eq', value: data.point })
        if (data.verdict) where.push({ field: 'verdict', op: 'eq', value: data.verdict })
        const rows: any[] = []
        // cluster is ['svc','point']: without a svc filter scan order is not global-ts order - sort explicitly
        for (const r of this.verifyTable.scan({ start, end, ...(where.length ? { where } : {}), select: ['ts', 'svc', 'point', 'verdict', 'reason', 'note', 'bundleHash', 'check'] }) as Row[]) {
            rows.push({ ts: Number(r.ts), service: String(r.svc ?? ''), point: String(r.point ?? ''), verdict: String(r.verdict), reason: String(r.reason ?? ''), note: String(r.note ?? ''), bundleHash: String(r.bundleHash ?? ''), check: String(r.check ?? '') })
        }
        rows.sort((a, b) => a.ts - b.ts)
        const limit = Number(data.limit) || 200
        return { relevant: rows.length > 0, total: rows.length, rows: rows.slice(-limit) }
    }

    protected checkActor(gData: IGuardMessage): string {
        const bits = [String(gData?.providerType ?? ''), String(gData?.clientId ?? gData?.providerId ?? '')]
        return bits.filter(x => x && x !== 'undefined').join(':') || 'unknown'
    }

    async apiAiVerifyReportList(data: { service: string, period: string, limit: number }, gData: IGuardMessage) {
        if (!this.reportTable) throw ErrorManager.make('AV_STORE_NOT_READY')
        const [start, end] = Interval.period(data.period || 'now-7d:now')
        const where: NonNullable<ScanOptions['where']> = []
        if (data.service) where.push({ field: 'svc', op: 'eq', value: data.service })
        const rows: any[] = []
        // one row per report — no merge: the row was written once, by the analysis itself
        for (const r of this.reportTable.scan({ start, end, ...(where.length ? { where } : {}), select: ['ts', 'svc', 'id', 'window', 'bundleHash', 'bundle', 'actor', 'summary', 'verdicts'] }) as Row[]) {
            const id = String(r.id ?? '')
            if (!id) continue
            let counts: any = null
            if (r.verdicts) try { counts = JSON.parse(String(r.verdicts)) } catch { /* keep */ }
            rows.push({
                id, service: String(r.svc ?? ''), ts: Number(r.ts), window: String(r.window ?? ''),
                author: String(r.actor ?? ''), bundleHash: String(r.bundleHash ?? ''), hasBundle: !!String(r.bundle ?? ''),
                summary: String(r.summary ?? ''), verdicts: counts,
            })
        }
        rows.sort((a, b) => a.ts - b.ts)
        const limit = Number(data.limit) || 50
        return { relevant: rows.length > 0, total: rows.length, rows: rows.slice(-limit) }
    }

    async apiAiVerifyReportGet(data: { id: string }, gData: IGuardMessage) {
        if (!this.reportTable || !this.verifyTable) throw ErrorManager.make('AV_STORE_NOT_READY')
        const id = String(data.id ?? '')
        if (!id) return { found: false, reportId: '' }
        // the report row (written once); a legacy pre-refactor check may split across
        // collected/reported rows — fold them into one view for readers
        const parts: Row[] = []
        for (const r of this.reportTable.scan({ start: 0, end: 'now', where: [{ field: 'id', op: 'eq', value: id }], select: ['ts', 'svc', 'id', 'kind', 'window', 'bundleHash', 'bundle', 'actor', 'summary', 'verdicts'] }) as Row[]) parts.push(r)
        if (!parts.length) return { found: false, reportId: id }
        const first = (parts.find(p => String(p.kind ?? '') !== 'reported') ?? parts[0]) as any
        const summaryRow = parts.find(p => String(p.summary ?? '')) as any
        let counts: any = null
        for (const p of parts) if (p.verdicts) try { counts = JSON.parse(String(p.verdicts)); break } catch { /* keep */ }
        const verdicts: any[] = []
        for (const r of this.verifyTable.scan({ start: 0, end: 'now', where: [{ field: 'check', op: 'eq', value: id }], select: ['ts', 'point', 'verdict', 'reason', 'note', 'bundleHash'] }) as Row[]) {
            verdicts.push({ ts: Number(r.ts), point: String(r.point ?? ''), verdict: String(r.verdict), reason: String(r.reason ?? ''), note: String(r.note ?? ''), bundleHash: String(r.bundleHash ?? '') })
        }
        verdicts.sort((a, b) => a.ts - b.ts)
        let bundle: any = null
        const rawBundle = String(first.bundle ?? '') || String((parts.find(p => String(p.bundle ?? '')) as any)?.bundle ?? '')
        if (rawBundle) { try { bundle = JSON.parse(rawBundle) } catch { bundle = rawBundle } }
        return {
            found: true,
            report: {
                id, service: String(first.svc ?? ''), ts: Number(first.ts), window: String(first.window ?? ''),
                author: String(first.actor ?? ''), bundleHash: String(first.bundleHash ?? ''),
                summary: String(summaryRow?.summary ?? first.summary ?? ''), verdicts: counts,
            },
            verdicts, bundle,
        }
    }

    /******      EVIDENCE COLLECTORS      *******/

    /** Return-port push into ServiceManager.submaster — reply returns to us. */
    protected async submaster(command: string, data: any): Promise<any> {
        const msg: IGuardMessage = { providerId: 0, clientId: 0, providerType: 'AiVerify', level: 0, command, data }
        return await this.ports.output['submaster'].push(msg)
    }

    protected async collectStructure(service: string, run: boolean): Promise<any> {
        if (run) {
            try {
                const live = await this.submaster('serviceStructure', { service, compact: true })
                const { devices, edges } = this.structureFromCompact(live)
                return { source: 'live', digest: this.digest(devices, edges), devices, edges }
            } catch (e) {
                // fall through to the persisted file
            }
        }
        const file = path.resolve(this.options.structureDir, service + '.json')
        if (fs.existsSync(file)) {
            try {
                const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
                const devices = (raw.devices ?? []).map((d: any) => ({ id: String(d.id), type: String(d.type ?? '') }))
                const edges = (raw.connections ?? []).map((c: any) => typeof c === 'string' ? c : `${c.device}.${c.port} -> ${c.target?.device}.${c.target?.port}`)
                return { source: 'file', digest: this.digest(devices, edges), devices, edges }
            } catch { /* keep structure empty below */ }
        }
        return { source: 'none', digest: null, devices: [], edges: [] }
    }

    protected structureFromCompact(live: any): { devices: { id: string, type: string }[], edges: string[] } {
        const devices: { id: string, type: string }[] = []
        const edges: string[] = []
        for (const id in live) {
            const d = live[id]
            devices.push({ id, type: String(d?.type ?? '') })
            for (const port in (d?.inputs ?? {})) {
                for (const src of (d.inputs[port] ?? [])) edges.push(`${src.device}.${src.port}->${id}.${port}`)
            }
        }
        return { devices, edges }
    }

    /** Device ids referenced by points + enforce + graph output devices. */
    protected referencedDevices(points: IVerifyPoint[], structure: any, specErrors: string[]): string[] {
        const known = new Set(structure.devices.map((d: any) => d.id))
        const out = new Set<string>()
        for (const p of points) {
            for (const e of p.evidence) {
                if (e.device === undefined) continue
                if (known.size && !known.has(e.device)) { specErrors.push(`point "${p.id}": device "${e.device}" is not in the service structure`); continue }
                out.add(e.device)
            }
            if (p.enforce) {
                if (known.size && !known.has(p.enforce)) specErrors.push(`point "${p.id}": enforce device "${p.enforce}" is not in the service structure`)
                else out.add(p.enforce)
            }
        }
        // graph output devices (no outgoing edges): the "is the flow actually
        // alive" guard — a service without an alive output is the argb-test trap.
        if (structure.devices.length) {
            const hasOut = new Set<string>()
            for (const e of structure.edges) {
                const from = String(e).split('.')[0]
                hasOut.add(from)
            }
            for (const d of structure.devices) if (!hasOut.has(d.id)) out.add(d.id)
        }
        return [...out]
    }

    protected async collectDevices(service: string, ids: string[], truncated: string[]): Promise<any[]> {
        const out: any[] = []
        for (const id of ids) {
            const entry: any = { id }
            try {
                const st = await this.submaster('deviceStatus', { service, device: id })
                const s = st?.status ?? {}
                entry.state = s.state ?? 'unknown'
                entry.started = !!st?.started
                entry.alertCount = s.alertCount ?? 0
                entry.errorCount = s.errorCount ?? 0
                entry.lastAlert = this.trunc(s.lastAlert ?? null)
                entry.lastError = this.trunc(s.lastError ?? null)
            } catch (e) {
                entry.state = 'unreachable'
                entry.lastError = this.trunc((e as Error).message)
            }
            try {
                const shares = await this.submaster('serviceDeviceShares', { service, device: id })
                entry.shares = this.truncShares(shares)
            } catch { /* shares unavailable */ }
            out.push(entry)
        }
        return out
    }

    /** Deduplicated metric reads with computed summary (slopePerHour). */
    protected async collectMetrics(service: string, points: IVerifyPoint[], window: string, specErrors: string[], truncated: string[]): Promise<any> {
        const journal = this.journalDeviceRef
        const pointers = new Map<string, { device: string, metric: string, period: string, precision: string, func: string }>()
        for (const p of points) for (const e of p.evidence) {
            if (!e.metric || !e.device) continue
            const period = e.period || window
            const precision = e.precision ?? '5m'
            const func = e.func ?? 'last'
            pointers.set(`${e.device}|${e.metric}|${period}|${precision}|${func}`, { device: e.device, metric: e.metric, period, precision, func })
        }
        const out: any = {}
        for (const [key, ptr] of pointers) {
            const label = `${ptr.device}.${ptr.metric}`
            try {
                const m = journal.readMetric(service, ptr.device, ptr.metric, ptr.period, ptr.precision, ptr.func)
                const summary = this.metricSummary(m.rows)
                let rows = m.rows.filter((r: any) => r.value !== null)
                const cap = Number(this.options.maxMetricPoints)
                if (rows.length > cap) {
                    const stride = Math.ceil(rows.length / cap)
                    const kept = rows.filter((_: any, i: number) => i % stride === 0)
                    if (kept[kept.length - 1] !== rows[rows.length - 1]) kept.push(rows[rows.length - 1])
                    truncated.push(`metrics ${label}: ${rows.length} points downsampled to ${kept.length}`)
                    rows = kept
                }
                out[label] = { period: ptr.period, precision: ptr.precision, func: ptr.func, relevant: m.relevant, summary, rows: rows.map((r: any) => ({ time: r.time, value: r.value })) }
            } catch (e) {
                out[label] = { period: ptr.period, precision: ptr.precision, func: ptr.func, relevant: false, error: (e as Error).message }
            }
        }
        return out
    }

    protected metricSummary(rows: any[]): any {
        const vals = rows.filter((r: any) => typeof r.value === 'number' && Number.isFinite(r.value))
        if (!vals.length) return { points: 0, first: null, last: null, min: null, max: null, slopePerHour: null }
        const first = vals[0], last = vals[vals.length - 1]
        let slopePerHour: number | null = null
        if (vals.length >= 2 && last.time > first.time) slopePerHour = Math.round((((last.value - first.value) / ((last.time - first.time) / 3600)) * 10000)) / 10000
        const values = vals.map((r: any) => r.value)
        return {
            points: vals.length,
            first: first.value, last: last.value,
            min: Math.min(...values), max: Math.max(...values),
            slopePerHour,
        }
    }

    protected async collectLogs(service: string, points: IVerifyPoint[], window: string, winStart: number, winEnd: number, truncated: string[]): Promise<any[]> {
        const journal = this.journalDeviceRef
        const wanted = new Map<string, { types: string[], devices: string, limit: number, since: number, until: number }>()
        for (const p of points) for (const e of p.evidence) {
            if (!e.log) continue
            const types = String(e.log.types ?? '').split(/[ ,]+/).filter(Boolean)
            const devices = String(e.log.devices ?? '')
            const since = e.log.since ? winStart : winStart // window-scoped unless explicit spec given later
            const key = JSON.stringify({ types, devices, limit: e.log.limit ?? 50, since, until: winEnd })
            wanted.set(key, { types, devices, limit: e.log.limit ?? 50, since, until: winEnd })
        }
        const entries: any[] = []
        for (const q of wanted.values()) {
            // implementation detail: journal rows of non-event traffic (debug port capture)
            // are dropped here — the evidence model only ever deals with channel events
            const typeList = q.types.filter(t => LOG_TYPES.includes(t.toLowerCase()))
            for (const type of (typeList.length ? typeList : [''])) {
                const res = await journal.apiServiceLog({ service, limit: q.limit, device: q.devices || undefined, type: type || undefined, since: q.since, until: q.until }, this.makeInternalRequest())
                entries.push(...(res.entries ?? []).filter((e: any) => LOG_TYPES.includes(String(e.type).toLowerCase())))
            }
        }
        entries.sort((a, b) => a.t - b.t)
        const seen = new Set<string>()
        const unique = entries.filter(e => { const k = `${e.t}|${e.device}|${e.type}`; if (seen.has(k)) return false; seen.add(k); return true })
        return unique.map(e => ({ ...e, value: this.trunc(e.value) }))
    }

    /** auto-tier points with an enforce device: verdict from its live status. */
    protected buildAutoVerdicts(points: IVerifyPoint[], devices: any[]): any[] {
        const out: any[] = []
        for (const p of points) {
            if (p.tier !== 'auto' || !p.enforce) continue
            const d = devices.find(x => x.id === p.enforce)
            if (!d || d.state === 'unreachable') {
                out.push({ point: p.id, enforce: p.enforce, verdict: 'no-data', from: d ?? null })
                continue
            }
            const clean = d.state === 'started' && !d.alertCount && !d.errorCount
            out.push({
                point: p.id, enforce: p.enforce, verdict: clean ? 'ok' : 'fail',
                from: { state: d.state, alertCount: d.alertCount, errorCount: d.errorCount, lastAlert: d.lastAlert, lastError: d.lastError, shares: d.shares },
            })
        }
        return out
    }

    /******      HELPERS      *******/

    protected digest(devices: any[], edges: string[]): string {
        const d = devices.map(x => `${x.id}:${x.type}`).sort().join(',')
        const e = [...edges].sort().join(',')
        return crypto.createHash('sha1').update(d + '|' + e).digest('hex').slice(0, 8)
    }

    protected hashBundle(bundle: any): string {
        const { bundleHash, truncated, ...core } = bundle
        return crypto.createHash('sha1').update(JSON.stringify(core)).digest('hex').slice(0, 8)
    }

    protected trunc(value: any): any {
        const max = Number(this.options.valueMax) || 500
        if (value === undefined || value === null) return value
        if (typeof value === 'string') return value.length > max ? value.slice(0, max) + '…' : value
        if (typeof value === 'object') {
            try {
                const s = JSON.stringify(value)
                return s.length > max ? s.slice(0, max) + '…' : value
            } catch { return String(value).slice(0, max) }
        }
        return value
    }

    protected truncShares(shares: any): any {
        if (!shares || typeof shares !== 'object') return this.trunc(shares)
        const out: any = {}
        for (const k of Object.keys(shares)) out[k] = this.trunc(shares[k])
        return out
    }

    /** Enforce the size cap progressively; every clip is reported in truncated[]. */
    protected clipBundle(bundle: any, maxBytes: number): void {
        let text = JSON.stringify(bundle)
        if (text.length <= maxBytes) return
        for (const label in bundle.metrics) {
            const m = bundle.metrics[label]
            if (Array.isArray(m.rows) && m.rows.length > 40) {
                m.rows = m.rows.slice(-40)
                bundle.truncated.push(`metrics ${label}: rows cut to 40 (summary kept)`)
            }
            text = JSON.stringify(bundle)
            if (text.length <= maxBytes) return
        }
        if (Array.isArray(bundle.logs) && bundle.logs.length > 20) {
            bundle.logs = bundle.logs.slice(-20)
            bundle.truncated.push('logs: cut to 20 newest entries')
            text = JSON.stringify(bundle)
            if (text.length <= maxBytes) return
        }
        for (const d of bundle.devices) {
            if (d.shares && typeof d.shares === 'object') {
                const keys = Object.keys(d.shares)
                for (const k of keys) if (JSON.stringify(d.shares[k]).length > 80) { d.shares[k] = String(this.trunc(d.shares[k])).slice(0, 80) + '…'; bundle.truncated.push(`devices ${d.id}.shares.${k}: truncated to 80 chars`) }
            }
            text = JSON.stringify(bundle)
            if (text.length <= maxBytes) return
        }
        bundle.truncated.push(`bundle still ${text.length}B > cap ${maxBytes}B — core sections kept`)
    }

    protected formatAge(ms: number): string {
        if (ms < 60000) return Math.max(1, Math.floor(ms / 1000)) + 's'
        if (ms < 3600000) return Math.floor(ms / 60000) + 'm'
        if (ms < 86400000) return Math.floor(ms / 3600000) + 'h'
        return Math.floor(ms / 86400000) + 'd'
    }

    protected makeInternalRequest(): IGuardMessage {
        return { providerId: 0, clientId: 0, providerType: 'AiVerify', level: 0, command: 'internal', data: {} }
    }
}
