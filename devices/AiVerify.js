"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __rest = (this && this.__rest) || function (s, e) {
    var t = {};
    for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
        t[p] = s[p];
    if (s != null && typeof Object.getOwnPropertySymbols === "function")
        for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
            if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
                t[p[i]] = s[p[i]];
        }
    return t;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const vrack2_core_1 = require("vrack2-core");
const vrack2_journal_db_1 = require("vrack2-journal-db");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const crypto_1 = __importDefault(require("crypto"));
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_SPEC_MISSING', 'No verification spec found for this service (expected services/<id>.verify.json next to the service file)');
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_SPEC_INVALID', 'Verification spec is unreadable or violates the standard (see ai-docs/api/Ai-Verify.md)', {
    problems: vrack2_core_1.Rule.array().content(vrack2_core_1.Rule.string()).description('Validation problems found in the spec'),
});
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_POINT_NOT_FOUND', 'Verification point id is not present in the service spec', {
    point: vrack2_core_1.Rule.string().example('leak-while-idle').description('Unknown point id'),
});
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_BAD_VERDICT', 'Verdict must be one of: ok | fail | inconclusive | no-data', {
    verdict: vrack2_core_1.Rule.any().description('Rejected verdict value'),
});
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_REASON_REQUIRED', 'A non-ok verdict requires a reason', {
    point: vrack2_core_1.Rule.string().example('leak-while-idle').description('Point id without reason'),
});
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_STALE_BUNDLE', 'bundleHash does not match the evidence (re-run aiVerifyEvidence and judge the fresh bundle, or pass the bundle you judged in `bundle`)', {
    expected: vrack2_core_1.Rule.string().example('b4f1c9a7').description('Hash the evidence actually resolves to'),
});
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_BUNDLE_INVALID', 'the `bundle` parameter is not a JSON object — pass the evidence exactly as aiVerifyEvidence returned it');
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_STORE_NOT_READY', 'AiVerify journal store is not open yet');
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_SERVICE_MANAGER_NF', 'ServiceManager device not found in this container (AiVerify needs it to resolve service file paths)');
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_JOURNAL_NF', 'Journal device not found in this container (AiVerify reads/writes the unified journal through it)');
vrack2_core_1.ErrorManager.register('AiVerify', 'AV_JOURNAL_STORE_NF', 'Resource "Journal.store" is not published (Journal device in this master graph must publish the shared journal-db store)');
const VERDICTS = ['ok', 'fail', 'inconclusive', 'no-data', 'skipped'];
const LOG_TYPES = ['notify', 'alert', 'error', 'terminal', 'terminate', 'event']; // journal channel events — the only logged traffic the model sees
const TIERS = ['auto', 'guided', 'eyes'];
const SEVERITIES = ['critical', 'high', 'low'];
const KINDS = ['freshness', 'invariant', 'correlation', 'judgement'];
const VERDICT_VALUE = { ok: 1, fail: 0, inconclusive: -1, 'no-data': -2, skipped: -3 };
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
class AiVerify extends vrack2_core_1.Device {
    constructor() {
        super(...arguments);
        this.shares = {
            evidenceBuilt: 0,
            reportsWritten: 0,
            lastReport: null,
        };
        this.DB = null;
        this.verifyTable = null;
        this.reportTable = null;
        /** recent evidence per service (RAM, FIFO ~5): { hash, at, window, bundle } — resolves
         *  a declared bundleHash back to the analyst's material; not a register, a convenience cache */
        this.lastBundles = {};
        this.specCache = {};
    }
    description() {
        return `Устройство AiVerify — сервисные точки проверки (стандарт: ai-docs/api/Ai-Verify.md): читает services/<id>.verify.json,
aiVerifyEvidence — чистое ЧТЕНИЕ: собирает улики для суждения (живые статусы/shares через submaster, метрики и логи через Journal, дайджест структуры), ничего не пишет;
aiVerifyReportAdd — создаёт ОТЧЁТ (единица учёта: проверка существует, только если совершён анализ): вердикты (ok|fail|inconclusive|no-data|skipped) + summary аналитика, строка в service_report (собранные улики или их хеш) + строки service_verify со ссылкой report, метрика <свой-id>.<point> и alert при fail; точки спеки, оставленные без вердикта, при закрытии отчёта дописываются платформой как skipped (-3, без alert) — отчёт всегда покрывает весь чеклист, молчание аналитика записано, а не скрыто;
отчёты пишет тот, кто анализирует (ИИ или сам сервис); человек их только читает: aiVerifyReportList (лента), aiVerifyReportGet (один отчёт с ульями), aiVerifyHealth (здоровье сервиса), aiVerifyVerdicts (строки вердиктов), aiVerifySpec (спек).
Спущенный анализ улик = отсутствие отчёта: aiVerifyEvidence не оставляет следов.`;
    }
    outputs() {
        return {
            'register.command': vrack2_core_1.Port.standard().description('Register command into master'),
            'journal': vrack2_core_1.Port.standard().description('Journal batch to the master Journal device ({ command: "journal", metrics: [...] })'),
            'submaster': vrack2_core_1.Port.return().description('Submaster request to ServiceManager ({ command, data }) — returns the worker reply'),
        };
    }
    checkOptions() {
        return {
            'verifyRetention': vrack2_core_1.Rule.string().required().default('1m:1y').description('service_verify retention "res:ttl" (pure TTL)'),
            'reportRetention': vrack2_core_1.Rule.string().required().default('1m:90d').description('service_report retention "res:ttl" — stored reports (bundles are the heavy part)'),
            'structureDir': vrack2_core_1.Rule.string().required().default('./structure').description('Directory of persisted container structures (used when the service is stopped)'),
            'serviceManagerDevice': vrack2_core_1.Rule.string().required().default('ServiceManager').description('Device id of ServiceManager in this container'),
            'journalDevice': vrack2_core_1.Rule.string().required().default('Journal').description('Device id of the Journal device in this container'),
            'maxBundleBytes': vrack2_core_1.Rule.number().integer().min(4096).default(65536).description('Hard cap of the evidence bundle JSON size'),
            'maxDevices': vrack2_core_1.Rule.number().integer().min(1).default(12).description('Max devices described in one bundle'),
            'maxMetricPoints': vrack2_core_1.Rule.number().integer().min(5).default(200).description('Max rows returned per metric pointer (summary survives clipping)'),
            'valueMax': vrack2_core_1.Rule.number().integer().min(32).default(500).description('Max stored value length in bundle shares/logs (truncated at collect time)'),
            'defaultWindow': vrack2_core_1.Rule.string().required().default('now-1h:now').description('Evidence window used when a pointer has no period, passed to Journal as-is: "start:end" (e.g. "now-6h:now") or ms'),
            'staleAfter': vrack2_core_1.Rule.number().integer().min(1).default(7).description('Days after which a never/latest-failing point without a fresh verdict is reported as stale'),
            'summaryLang': vrack2_core_1.Rule.string().default('en').description("Recommended language for the report summary: ru | en (empty - none); echoed by aiVerifySpec/aiVerifyEvidence so it reaches the agent with the brief - a recommendation, nothing is enforced"),
        };
    }
    onStartAsync() {
        return __awaiter(this, void 0, void 0, function* () {
            // The journal-db store is owned by Journal and shared as a container
            // resource (publish/resolve — ai-doc-en/03-device.md §Container resources,
            // raw-key convention like vrack2-backup's 'BackupDB.store'). AiVerify only
            // creates its own table on that store; flush/closeAll belong to Journal,
            // and stopAll's reverse order guarantees our onStop() runs before it.
            let store;
            try {
                store = this.resolve('Journal.store');
            }
            catch (_a) {
                throw vrack2_core_1.ErrorManager.make('AV_JOURNAL_STORE_NF');
            }
            this.DB = store;
            this.verifyTable = this.DB.create((0, vrack2_journal_db_1.defineLogTable)({
                name: 'service_verify',
                desc: 'Service verification verdicts: { ts, svc, point, verdict, reason, note, bundleHash, check } — `check` is the id of the service_report they belong to',
                columns: { ts: 'delta', svc: 'dictionary', point: 'dictionary', verdict: 'dictionary', reason: 'auto', note: 'auto', bundleHash: 'dictionary', check: 'dictionary' },
                retention: this.options.verifyRetention,
                dims: ['svc', 'point', 'verdict', 'check'],
                cluster: ['svc', 'point'],
            }));
            // the report entity: a check exists only when an analysis was done, and its record
            // is this single row — written once by aiVerifyReportAdd, immutable forever
            // (re-analysis = a new report); evidence is stored here (or by hash) and verdicts
            // link back via service_verify.check; aiVerifyEvidence writes nothing at all,
            // so an abandoned analysis leaves no trace — a human opens aiVerifyReportList
            this.reportTable = this.DB.create((0, vrack2_journal_db_1.defineLogTable)({
                name: 'service_report',
                desc: 'Service verification reports (one immutable row per completed analysis): { ts, svc, id, window, bundleHash, bundle, actor, summary, verdicts }',
                columns: { ts: 'delta', svc: 'dictionary', id: 'dictionary', window: 'auto', bundleHash: 'dictionary', bundle: 'auto', actor: 'dictionary', summary: 'auto', verdicts: 'auto' },
                retention: this.options.reportRetention,
                dims: ['svc', 'id', 'bundleHash', 'actor'],
                cluster: ['svc', 'id'],
            }));
        });
    }
    onStop() {
        for (const key in this.specCache)
            delete this.specCache[key];
        // only our own table — the shared Store itself is closed by its owner
        // (Journal), which stops after us (stopAll is reverse start order)
        if (this.verifyTable) {
            try {
                this.verifyTable.flush();
                this.verifyTable.compact();
            }
            catch ( /* best effort */_a) { /* best effort */ }
            this.verifyTable = null;
        }
        if (this.reportTable) {
            try {
                this.reportTable.flush();
                this.reportTable.compact();
            }
            catch ( /* best effort */_b) { /* best effort */ }
            this.reportTable = null;
        }
        this.DB = null;
    }
    /** onStart: register the command surface into Master */
    onStart() {
        this.registerCommand('aiVerifySpec', 3, 'Service verification spec', 'Read and validate services/<id>.verify.json (verification points standard) — intent, points, problems, hasSpec, plus the recommended summary language (summaryLang) so the brief arrives complete. No live reads.', { service: vrack2_core_1.Rule.string().maxLength(120).required().example('test-service').description('Service id') }, this.apiAiVerifySpec.bind(this));
        this.registerCommand('aiVerifyEvidence', 3, 'Verification evidence (pure read)', 'Read the evidence an analyst needs to judge: live device status/shares (submaster), metric series with computed slope (Journal), compacted logs, structure digest, auto-point verdicts — a capped bundle keyed by bundleHash. Writes nothing: an abandoned analysis leaves no report. Drill into a point or narrow the window freely, then call aiVerifyReportAdd once. Capped by maxBundleBytes; clipping is reported in truncated[]. The bundle carries summaryLang: the language recommended for the summary.', {
            service: vrack2_core_1.Rule.string().maxLength(120).required().example('test-service').description('Service id'),
            point: vrack2_core_1.Rule.string().maxLength(120).default('').example('leak-while-idle').description('Single point id (empty - all points)'),
            window: vrack2_core_1.Rule.string().maxLength(60).default('').example('now-6h:now').description('Evidence window "start:end" (empty - device defaultWindow, pointer period wins); passed to Journal as-is'),
            maxBytes: vrack2_core_1.Rule.number().integer().default(0).description('Bundle size cap, bytes (0 - use device maxBundleBytes)'),
        }, this.apiAiVerifyEvidence.bind(this));
        this.registerCommand('aiVerifyReportAdd', 2, 'Add verification report', 'Create the report — the record that an analysis was done (a check exists only when verdicts are submitted). The report row (service_report, immutable, id returned as reportId) carries the window, author, summary and the evidence (pass the judged `bundle` back — its hash is recomputed — or a `bundleHash` resolved from recent aiVerifyEvidence). Verdicts (ok|fail|inconclusive|no-data|skipped) append service_verify rows linked to the report, write the `<aiVerifyId>.<point>` metric (ok=1/fail=0/inconclusive=-1/no-data=-2/skipped=-3) and raise an alert on fail. The report always covers the whole checklist: every spec point left without a verdict is auto-closed as `skipped` ("not answered in this report", no alert) — silence is recorded, never an implicit ok. No evidence binding needed only for no-data/skipped verdicts or a self-assessed auto point.', {
            service: vrack2_core_1.Rule.string().maxLength(120).required().example('test-service').description('Service id'),
            verdicts: vrack2_core_1.Rule.array().required().content(vrack2_core_1.Rule.object().fields({
                point: vrack2_core_1.Rule.string().maxLength(120).required().example('leak-while-idle').description('Point id from the spec'),
                verdict: vrack2_core_1.Rule.string().maxLength(20).required().example('fail').description('ok | fail | inconclusive | no-data | skipped (points you leave silent are auto-closed as skipped at report close)'),
                reason: vrack2_core_1.Rule.string().maxLength(2000).default('').description('Why (required for every verdict except ok)'),
                note: vrack2_core_1.Rule.string().maxLength(2000).default('').description('What to do (optional)'),
                severity: vrack2_core_1.Rule.string().maxLength(20).default('').example('high').description('critical | high | low (empty - the point severity)'),
            })).description('Verdicts rendered by the analysis'),
            summary: vrack2_core_1.Rule.string().maxLength(4000).default('').example('all within the rules; did not like the rising abort rate').description('Final formulation of the analysis (optional, stored on the report; any language - the recommendation travels with the brief)'),
            author: vrack2_core_1.Rule.string().maxLength(120).default('').example('kilo').description('Who performed the analysis (empty - command envelope, "unknown" for anonymous channels like MCP)'),
            bundleHash: vrack2_core_1.Rule.any().default(null).example('b4f1c9a7').description('bundleHash of the evidence the verdicts were made from (resolved against recent aiVerifyEvidence)'),
            bundle: vrack2_core_1.Rule.any().default(null).description('The judged evidence itself (as aiVerifyEvidence returned it; hash recomputed and stored with the report; use it when the cache no longer holds the hash)'),
            window: vrack2_core_1.Rule.string().maxLength(60).default('').example('now-6h:now').description('Service time the analysis covers (empty - the evidence window)'),
        }, this.apiAiVerifyReportAdd.bind(this));
        this.registerCommand('aiVerifyReportList', 3, 'Verification reports feed', 'Feed of verification reports (service_report): one row per completed analysis - id, service, time, window, author, bundleHash, verdict counts and the analyst summary. What a human opens first ("how many checks today, all green, summaries clean - ok"). Absence of reports means nobody analyzed - evidence reads do not appear here. Chronological, newest at the end.', {
            service: vrack2_core_1.Rule.string().maxLength(120).default('').example('test-service').description('Filter by service id (empty - all)'),
            period: vrack2_core_1.Rule.string().maxLength(60).default('now-7d:now').example('now-1d:now').description('Period "start:end" as in serviceDeviceMetric'),
            limit: vrack2_core_1.Rule.number().integer().min(1).max(1000).default(50).description('Max reports to return (latest)'),
        }, this.apiAiVerifyReportList.bind(this));
        this.registerCommand('aiVerifyReportGet', 3, 'One verification report', 'One verification report by id: report meta (service, time, window, author, bundleHash), the analyst summary and every verdict linked to it, plus the stored evidence bundle as judged at analysis time (readable long after, independent of any RAM state).', {
            id: vrack2_core_1.Rule.string().maxLength(40).required().example('m1a2b3c4d5e6').description('Report id (reportId from aiVerifyReportAdd)'),
        }, this.apiAiVerifyReportGet.bind(this));
        this.registerCommand('aiVerifyHealth', 3, 'Current service health', 'Current health of a service per its own checklist: last verdict per verification point with age, fail streak and the period metric minimum, plus unverified points (spec minus ever-judged). The one-command answer to "is this service healthy".', {
            service: vrack2_core_1.Rule.string().maxLength(120).required().example('test-service').description('Service id'),
            period: vrack2_core_1.Rule.string().maxLength(60).default('now-30d:now').example('now-7d:now').description('Window of the metric minimum rollup, "start:end" as in serviceDeviceMetric'),
        }, this.apiAiVerifyHealth.bind(this));
        this.registerCommand('aiVerifyVerdicts', 3, 'Verdict rows (service_verify)', 'Verdict rows from the service_verify table — the detail data under the reports (chronological, newest at the end; the latest `limit` rows of the period). With `service` it is one service history, without it the global verdict feed. Rows carry the `check` id of their report (aiVerifyReportGet). Empty service/point/verdict - no filter.', {
            service: vrack2_core_1.Rule.string().maxLength(120).default('').example('test-service').description('Filter by service id (empty - all services)'),
            point: vrack2_core_1.Rule.string().maxLength(120).default('').example('leak-while-idle').description('Filter by point id (empty - all)'),
            verdict: vrack2_core_1.Rule.string().maxLength(20).default('').example('fail').description('Filter by verdict: ok|fail|inconclusive|no-data|skipped (empty - all)'),
            period: vrack2_core_1.Rule.string().maxLength(60).default('now-7d:now').example('now-30d:now').description('Period "start:end" as in serviceDeviceMetric'),
            limit: vrack2_core_1.Rule.number().integer().min(1).max(10000).default(200).description('Max rows to return (latest)'),
        }, this.apiAiVerifyVerdicts.bind(this));
    }
    registerCommand(command, level, short, description, rules, handler) {
        this.ports.output['register.command'].push({
            command, short, description, level, owner: this.type, icon: 'check-circle-fill', handler, rules,
            return: vrack2_core_1.Rule.object().description('Result shape: see ai-docs/api/Ai-Verify.md'),
        });
    }
    /******      SERVICE / SPEC ACCESS      *******/
    get serviceManager() {
        const sm = this.Container.devices[this.options.serviceManagerDevice];
        if (!sm)
            throw vrack2_core_1.ErrorManager.make('AV_SERVICE_MANAGER_NF');
        return sm;
    }
    get journalDeviceRef() {
        const j = this.Container.devices[this.options.journalDevice];
        if (!j)
            throw vrack2_core_1.ErrorManager.make('AV_JOURNAL_NF');
        return j;
    }
    /** Service record via ServiceManager.apiService (id, run, startedAt, errors, filePath...) */
    serviceRecord(service) {
        return __awaiter(this, void 0, void 0, function* () {
            return yield this.serviceManager.apiService({ service });
        });
    }
    specPathFor(filePath) {
        return filePath.replace(/\.json$/, '.verify.json');
    }
    /** Read + validate the spec file; cached by mtime. hasSpec=false when absent. */
    readSpec(service, filePath) {
        const specPath = this.specPathFor(filePath);
        if (!fs_1.default.existsSync(specPath))
            return { hasSpec: false, spec: null, problems: [] };
        const mtimeMs = fs_1.default.statSync(specPath).mtimeMs;
        const cached = this.specCache[service];
        if (cached && cached.mtimeMs === mtimeMs)
            return { hasSpec: true, spec: cached.spec, problems: cached.problems };
        let raw;
        try {
            raw = JSON.parse(fs_1.default.readFileSync(specPath, 'utf8'));
        }
        catch (e) {
            const problems = [`spec file is not valid JSON: ${e.message}`];
            this.specCache[service] = { mtimeMs, spec: null, problems };
            return { hasSpec: true, spec: null, problems };
        }
        const { spec, problems } = this.validateSpec(raw);
        this.specCache[service] = { mtimeMs, spec, problems };
        return { hasSpec: true, spec, problems };
    }
    validateSpec(raw) {
        var _a, _b, _c, _d;
        const problems = [];
        if (!raw || typeof raw !== 'object')
            return { spec: null, problems: ['spec must be a JSON object'] };
        if (raw.version !== 1)
            problems.push(`version must be 1 (got ${JSON.stringify(raw.version)})`);
        if (!Array.isArray(raw.points))
            problems.push('points must be an array');
        if (Array.isArray(raw.points) && raw.points.length > 12)
            problems.push(`points: ${raw.points.length} > 12 (key points only)`);
        const points = [];
        const ids = new Set();
        for (const [i, p] of (Array.isArray(raw.points) ? raw.points : []).entries()) {
            if (!p || typeof p !== 'object') {
                problems.push(`points[${i}]: must be an object`);
                continue;
            }
            if (typeof p.id !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p.id))
                problems.push(`points[${i}].id: kebab-case string required ("${p.id}")`);
            else if (ids.has(p.id))
                problems.push(`points[${i}].id: duplicate id "${p.id}"`);
            else
                ids.add(p.id);
            if (typeof p.claim !== 'string' || !p.claim.trim())
                problems.push(`points[${i}].claim: one-line assertion required`);
            if (!TIERS.includes(p.tier))
                problems.push(`points[${i}].tier: must be ${TIERS.join('|')} (got "${p.tier}")`);
            if (!Array.isArray(p.evidence) || !p.evidence.length)
                problems.push(`points[${i}].evidence: at least one typed pointer required`);
            if (p.severity !== undefined && !SEVERITIES.includes(p.severity))
                problems.push(`points[${i}].severity: must be ${SEVERITIES.join('|')}`);
            if (p.kind !== undefined && !KINDS.includes(p.kind))
                problems.push(`points[${i}].kind: must be ${KINDS.join('|')}`);
            const ev = [];
            for (const [k, e] of (Array.isArray(p.evidence) ? p.evidence : []).entries()) {
                if (!e || typeof e !== 'object') {
                    problems.push(`points[${i}].evidence[${k}]: must be an object`);
                    continue;
                }
                const typed = e;
                const known = (typed.device !== undefined) || (typed.log !== undefined) || (typed.structure === true);
                if (!known) {
                    problems.push(`points[${i}].evidence[${k}]: must carry device / log / structure`);
                    continue;
                }
                if (typed.device !== undefined && typeof typed.device !== 'string')
                    problems.push(`points[${i}].evidence[${k}].device: string required`);
                if (typed.metric !== undefined && typed.device === undefined)
                    problems.push(`points[${i}].evidence[${k}]: metric requires device`);
                if (typed.log) {
                    const bad = String((_a = typed.log.types) !== null && _a !== void 0 ? _a : '').split(/[ ,]+/).filter(Boolean).filter((t) => !LOG_TYPES.includes(t.toLowerCase()));
                    if (bad.length)
                        problems.push(`points[${i}].evidence[${k}].log.types: "${bad.join(', ')}" not allowed — use ${LOG_TYPES.join('|')}`);
                }
                ev.push(typed);
            }
            points.push({
                id: String((_b = p.id) !== null && _b !== void 0 ? _b : ''), claim: String((_c = p.claim) !== null && _c !== void 0 ? _c : ''), tier: String((_d = p.tier) !== null && _d !== void 0 ? _d : ''), evidence: ev,
                enforce: typeof p.enforce === 'string' ? p.enforce : undefined,
                severity: typeof p.severity === 'string' ? p.severity : undefined,
                kind: typeof p.kind === 'string' ? p.kind : undefined,
                rule: typeof p.rule === 'string' ? p.rule : undefined,
                failMeans: typeof p.failMeans === 'string' ? p.failMeans : undefined,
                test: typeof p.test === 'string' ? p.test : undefined,
                since: typeof p.since === 'string' ? p.since : undefined,
            });
        }
        return { spec: problems.length ? null : { version: 1, intent: typeof raw.intent === 'string' ? raw.intent : undefined, points, notCovered: Array.isArray(raw.notCovered) ? raw.notCovered.map(String) : [] }, problems };
    }
    /** Resolve a service + its (valid) spec; throws the standard errors. */
    requireSpec(service) {
        return __awaiter(this, void 0, void 0, function* () {
            const conf = yield this.serviceRecord(service);
            const { hasSpec, spec, problems } = this.readSpec(service, conf.filePath);
            if (!hasSpec)
                throw vrack2_core_1.ErrorManager.make('AV_SPEC_MISSING');
            if (!spec)
                throw vrack2_core_1.ErrorManager.make('AV_SPEC_INVALID', { problems });
            return { conf, spec, problems };
        });
    }
    /******      COMMAND HANDLERS      *******/
    apiAiVerifySpec(data, gData) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e;
            const conf = yield this.serviceRecord(data.service);
            const { hasSpec, spec, problems } = this.readSpec(data.service, conf.filePath);
            if (!hasSpec)
                return { service: data.service, hasSpec: false, valid: false, problems: [], intent: '', points: [], notCovered: [], specPath: this.specPathFor(conf.filePath), summaryLang: String((_a = this.options.summaryLang) !== null && _a !== void 0 ? _a : '') };
            return {
                service: data.service, hasSpec: true, valid: !!spec, problems,
                specPath: this.specPathFor(conf.filePath), summaryLang: String((_b = this.options.summaryLang) !== null && _b !== void 0 ? _b : ''),
                intent: (_c = spec === null || spec === void 0 ? void 0 : spec.intent) !== null && _c !== void 0 ? _c : '',
                points: ((_d = spec === null || spec === void 0 ? void 0 : spec.points) !== null && _d !== void 0 ? _d : []).map(p => {
                    var _a, _b, _c, _d, _e, _f, _g;
                    return ({
                        id: p.id, claim: p.claim, tier: p.tier, severity: (_a = p.severity) !== null && _a !== void 0 ? _a : 'high', kind: (_b = p.kind) !== null && _b !== void 0 ? _b : 'correlation',
                        evidence: p.evidence, enforce: (_c = p.enforce) !== null && _c !== void 0 ? _c : null, rule: (_d = p.rule) !== null && _d !== void 0 ? _d : null, failMeans: (_e = p.failMeans) !== null && _e !== void 0 ? _e : null, test: (_f = p.test) !== null && _f !== void 0 ? _f : null, since: (_g = p.since) !== null && _g !== void 0 ? _g : null,
                    });
                }),
                notCovered: (_e = spec === null || spec === void 0 ? void 0 : spec.notCovered) !== null && _e !== void 0 ? _e : [],
            };
        });
    }
    apiAiVerifyEvidence(data, gData) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c;
            const { conf, spec } = yield this.requireSpec(data.service);
            const points = data.point ? spec.points.filter(p => p.id === data.point) : spec.points;
            if (data.point && !points.length)
                throw vrack2_core_1.ErrorManager.make('AV_POINT_NOT_FOUND', { point: data.point });
            const window = data.window || this.options.defaultWindow;
            const [winStart, winEnd] = vrack2_journal_db_1.Interval.period(window);
            const truncated = [];
            const specErrors = [];
            const missing = [];
            const structure = yield this.collectStructure(data.service, !!conf.run);
            const deviceIds = this.referencedDevices(points, structure, specErrors);
            const live = !!conf.run;
            if (!live)
                missing.push('live device status/shares (service not running — verdicts over live pointers must be no-data)');
            const devices = live ? yield this.collectDevices(data.service, deviceIds.slice(0, this.options.maxDevices), truncated) : [];
            const metrics = yield this.collectMetrics(data.service, points, window, specErrors, truncated);
            const logs = yield this.collectLogs(data.service, points, window, winStart, winEnd, truncated);
            const autoVerdicts = live ? this.buildAutoVerdicts(points, devices) : [];
            const bundle = {
                service: data.service,
                specVersion: spec.version,
                window,
                summaryLang: String((_a = this.options.summaryLang) !== null && _a !== void 0 ? _a : ''),
                serviceState: { run: !!conf.run, startedAt: (_b = conf.startedAt) !== null && _b !== void 0 ? _b : null, errors: (_c = conf.errors) !== null && _c !== void 0 ? _c : 0 },
                structure, devices, metrics, logs, autoVerdicts, specErrors, missing, truncated,
            };
            // hash AFTER clip: bundleHash binds the exact rendering the judge saw, not a fuller one
            this.clipBundle(bundle, Number(data.maxBytes) || Number(this.options.maxBundleBytes));
            bundle.bundleHash = this.hashBundle(bundle);
            // pure read: no register is written. The evidence enters the durable record
            // only inside a report — here it just lands in the RAM cache, so a later
            // aiVerifyReportAdd can resolve the declared bundleHash back to this material
            this.rememberBundle(data.service, bundle.bundleHash, window, JSON.stringify(bundle));
            this.shares.evidenceBuilt++;
            this.render();
            return bundle;
        });
    }
    rememberBundle(svc, hash, window, bundle) {
        var _a;
        var _b;
        const list = (_a = (_b = this.lastBundles)[svc]) !== null && _a !== void 0 ? _a : (_b[svc] = []);
        list.push({ hash, at: Date.now(), window, bundle });
        while (list.length > 5)
            list.shift();
    }
    findBundle(svc, hash) {
        var _a;
        for (const e of (_a = this.lastBundles[svc]) !== null && _a !== void 0 ? _a : [])
            if (e.hash === hash)
                return e;
        return null;
    }
    apiAiVerifyReportAdd(data, gData) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m;
            const { spec } = yield this.requireSpec(data.service);
            if (!this.verifyTable || !this.reportTable)
                throw vrack2_core_1.ErrorManager.make('AV_STORE_NOT_READY');
            const summary = String((_a = data.summary) !== null && _a !== void 0 ? _a : '').trim();
            const now = Date.now();
            // evidence resolution — the report is the unit of record, its bundleHash binds
            // what the analyst judged: (1) the judged bundle itself (hash recomputed — we
            // store exactly what produced the verdicts), (2) a declared hash resolved against
            // recent aiVerifyEvidence, (3) nothing — legal only for no-data / self-assessed
            // auto verdicts; anything else is a stale-guard failure, not an unbound report
            let givenHash = (data.bundleHash === null || data.bundleHash === undefined) ? '' : String(data.bundleHash);
            let bundleText = '';
            let evidenceWindow = '';
            if (data.bundle !== null && data.bundle !== undefined) {
                let judged = data.bundle;
                if (typeof judged === 'string') {
                    try {
                        judged = JSON.parse(judged);
                    }
                    catch (_o) {
                        throw vrack2_core_1.ErrorManager.make('AV_BUNDLE_INVALID');
                    }
                }
                if (typeof judged !== 'object' || judged === null)
                    throw vrack2_core_1.ErrorManager.make('AV_BUNDLE_INVALID');
                delete judged.bundleHash; // re-add after clip: the hash of a round-tripped bundle must match its own field
                const h = this.hashBundle(judged);
                if (givenHash && givenHash !== h)
                    throw vrack2_core_1.ErrorManager.make('AV_STALE_BUNDLE', { expected: h });
                givenHash = h;
                evidenceWindow = String((_b = judged.window) !== null && _b !== void 0 ? _b : '');
                judged.bundleHash = h; // same attach-after-hash order as aiVerifyEvidence: stored bundles carry their own hash
                const cap = 3 * (Number(this.options.maxBundleBytes) || 65536);
                let stored = JSON.stringify(judged);
                if (stored.length > cap)
                    stored = stored.slice(0, cap) + '…';
                bundleText = stored;
                this.rememberBundle(data.service, h, evidenceWindow, stored);
            }
            else if (givenHash) {
                const cached = this.findBundle(data.service, givenHash);
                if (cached) {
                    bundleText = cached.bundle;
                    evidenceWindow = cached.window;
                }
            }
            const reportId = Date.now().toString(36) + crypto_1.default.randomBytes(3).toString('hex');
            const accepted = [];
            const failed = [];
            const metricRows = [];
            const counts = {};
            let alerts = 0;
            for (const v of (_c = data.verdicts) !== null && _c !== void 0 ? _c : []) {
                const point = String((_d = v === null || v === void 0 ? void 0 : v.point) !== null && _d !== void 0 ? _d : '');
                const p = spec.points.find(sp => sp.id === point);
                if (!p) {
                    failed.push({ point, error: 'AV_POINT_NOT_FOUND' });
                    continue;
                }
                const verdict = String((_e = v === null || v === void 0 ? void 0 : v.verdict) !== null && _e !== void 0 ? _e : '');
                if (!VERDICTS.includes(verdict)) {
                    failed.push({ point, error: `AV_BAD_VERDICT: ${JSON.stringify(verdict)}` });
                    continue;
                }
                const reason = String((_f = v === null || v === void 0 ? void 0 : v.reason) !== null && _f !== void 0 ? _f : '').trim();
                if (verdict !== 'ok' && !reason) {
                    failed.push({ point, error: 'AV_REASON_REQUIRED' });
                    continue;
                }
                // an unresolvable hash is a stale verdict, not an unbound one: for verdicts
                // that need material the evidence must actually be there (bundled or cached)
                if (verdict !== 'no-data' && verdict !== 'skipped' && (p.tier !== 'auto' || !p.enforce) && !(givenHash && bundleText)) {
                    const last = ((_g = this.lastBundles[data.service]) !== null && _g !== void 0 ? _g : []).slice(-1)[0];
                    failed.push({ point, error: `AV_STALE_BUNDLE: evidence not bound (declared: ${givenHash || 'none'}) — pass a bundleHash of recent aiVerifyEvidence (last: ${(_h = last === null || last === void 0 ? void 0 : last.hash) !== null && _h !== void 0 ? _h : 'none'}) or the judged bundle itself` });
                    continue;
                }
                const severity = String((v === null || v === void 0 ? void 0 : v.severity) || p.severity || 'high');
                const ts = now;
                this.verifyTable.append({ ts, svc: data.service, point, verdict, reason, note: String((_j = v === null || v === void 0 ? void 0 : v.note) !== null && _j !== void 0 ? _j : ''), bundleHash: givenHash || 'auto:' + ((_k = p.enforce) !== null && _k !== void 0 ? _k : ''), check: reportId });
                // mirror key device = our own id (journal lowercases it) — the same model as
                // every container metric: rows live under the writer's device, no alias;
                // a real device of the service cannot collide (lowercase id is impossible)
                metricRows.push({ ts, svc: data.service, device: this.id.toLowerCase(), metric: point, value: VERDICT_VALUE[verdict] });
                if (verdict === 'fail') {
                    alerts++;
                    // message-based identity (unwritten VRack2 rule: an alert/event is unique by
                    // its message, dedup key Service.Device.<type>.message — so volatile text
                    // (per-run reasons) goes to the trace and the service_verify row, never
                    // into the message, or every flapping report becomes a "new" alert
                    this.alert(`${data.service}:${point} ${severity}`, { reason, point, severity, service: data.service, bundleHash: givenHash });
                }
                accepted.push({ point, verdict, severity });
                counts[verdict] = (counts[verdict] || 0) + 1;
            }
            // the report must cover the whole checklist: points the analyst left silent are
            // closed by the platform with its own word — recorded silence is data, absent
            // silence is an implicit "ok" nobody said (and a feed row that reads complete
            // while 4 of 5 points were never answered); skipped needs no evidence binding
            let skipped = 0;
            if (accepted.length) {
                const answered = new Set(accepted.map(a => a.point));
                for (const p of spec.points) {
                    if (answered.has(p.id))
                        continue;
                    this.verifyTable.append({ ts: now, svc: data.service, point: p.id, verdict: 'skipped', reason: 'not answered in this report', note: '', bundleHash: '', check: reportId });
                    metricRows.push({ ts: now, svc: data.service, device: this.id.toLowerCase(), metric: p.id, value: VERDICT_VALUE['skipped'] });
                    counts['skipped'] = (counts['skipped'] || 0) + 1;
                    skipped++;
                }
            }
            if (metricRows.length)
                this.ports.output['journal'].push({ command: 'journal', metrics: metricRows });
            // the report is born here, in one immutable row — nothing is written for verdicts
            // that all failed validation, an analysis that produced nothing did not happen
            if (accepted.length) {
                this.reportTable.append({
                    ts: now, svc: data.service, id: reportId,
                    window: String((_l = data.window) !== null && _l !== void 0 ? _l : '') || evidenceWindow,
                    bundleHash: givenHash, bundle: bundleText,
                    actor: String((_m = data.author) !== null && _m !== void 0 ? _m : '') || this.checkActor(gData),
                    summary, verdicts: JSON.stringify(counts),
                });
                this.shares.reportsWritten++;
            }
            this.shares.lastReport = { service: data.service, at: now, reportId: accepted.length ? reportId : '', accepted: accepted.length, failed: failed.length };
            this.render();
            return { accepted: accepted.length, skipped, failed, written: { rows: accepted.length + skipped, metrics: metricRows.length, alerts }, reportId: accepted.length ? reportId : '' };
        });
    }
    apiAiVerifyHealth(data, gData) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e, _f, _g;
            const { conf, spec } = yield this.requireSpec(data.service);
            if (!this.verifyTable)
                throw vrack2_core_1.ErrorManager.make('AV_STORE_NOT_READY');
            vrack2_journal_db_1.Interval.period(data.period || 'now-30d:now'); // fail fast on a malformed window — the per-point rollup below swallows read errors by design
            const now = Date.now();
            const byPoint = {};
            const where = [{ field: 'svc', op: 'eq', value: data.service }];
            for (const r of this.verifyTable.scan({ start: 0, end: 'now', where, select: ['ts', 'point', 'verdict', 'reason'] })) {
                const point = String((_a = r.point) !== null && _a !== void 0 ? _a : '');
                ((_b = byPoint[point]) !== null && _b !== void 0 ? _b : (byPoint[point] = [])).push({ ts: Number(r.ts), verdict: String(r.verdict), reason: String((_c = r.reason) !== null && _c !== void 0 ? _c : '') });
            }
            const journal = this.journalDeviceRef;
            const verdicts = [];
            for (const p of spec.points) {
                const rows = (_d = byPoint[p.id]) !== null && _d !== void 0 ? _d : [];
                if (!rows.length)
                    continue;
                const last = rows[rows.length - 1];
                let failStreak = 0;
                for (let i = rows.length - 1; i >= 0 && rows[i].verdict === 'fail'; i--)
                    failStreak++;
                let minPeriod = null;
                try {
                    const m = journal.readMetric(data.service, this.id.toLowerCase(), p.id, data.period || 'now-30d:now', '1d', 'min');
                    if (m.relevant) {
                        const vals = m.rows.map((row) => row.value).filter((v) => typeof v === 'number' && Number.isFinite(v));
                        if (vals.length)
                            minPeriod = Math.min(...vals);
                    }
                }
                catch ( /* no journal data yet */_h) { /* no journal data yet */ }
                verdicts.push({
                    point: p.id, severity: (_e = p.severity) !== null && _e !== void 0 ? _e : 'high', verdict: last.verdict, at: last.ts,
                    ago: this.formatAge(now - last.ts), failStreak, minPeriod, reason: last.reason || null,
                    stale: (now - last.ts) > this.options.staleAfter * 86400000 && last.verdict !== 'ok',
                });
            }
            // documented order: severity rank, then failing first, then streak desc
            verdicts.sort((a, b) => {
                const sev = SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity);
                if (sev)
                    return sev;
                const af = a.verdict === 'fail' ? 1 : 0;
                const bf = b.verdict === 'fail' ? 1 : 0;
                if (af !== bf)
                    return bf - af;
                return b.failStreak - a.failStreak;
            });
            const judged = new Set(Object.keys(byPoint).filter(point => { var _a; return ((_a = byPoint[point]) !== null && _a !== void 0 ? _a : []).some(r => r.verdict !== 'skipped'); }));
            const lastBundle = ((_f = this.lastBundles[data.service]) !== null && _f !== void 0 ? _f : []).slice(-1)[0];
            return {
                service: data.service, hasSpec: true, points: spec.points.length,
                run: !!conf.run,
                bundleHash: (_g = lastBundle === null || lastBundle === void 0 ? void 0 : lastBundle.hash) !== null && _g !== void 0 ? _g : null,
                bundleAge: lastBundle ? this.formatAge(now - lastBundle.at) : null,
                verdicts,
                unverified: spec.points.filter(p => !judged.has(p.id)).map(p => p.id),
            };
        });
    }
    apiAiVerifyVerdicts(data, gData) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e, _f;
            if (!this.verifyTable)
                throw vrack2_core_1.ErrorManager.make('AV_STORE_NOT_READY');
            if (data.verdict && !VERDICTS.includes(data.verdict))
                throw vrack2_core_1.ErrorManager.make('AV_BAD_VERDICT');
            const [start, end] = vrack2_journal_db_1.Interval.period(data.period || 'now-7d:now');
            const where = [];
            if (data.service)
                where.push({ field: 'svc', op: 'eq', value: data.service });
            if (data.point)
                where.push({ field: 'point', op: 'eq', value: data.point });
            if (data.verdict)
                where.push({ field: 'verdict', op: 'eq', value: data.verdict });
            const rows = [];
            // cluster is ['svc','point']: without a svc filter scan order is not global-ts order - sort explicitly
            for (const r of this.verifyTable.scan(Object.assign(Object.assign({ start, end }, (where.length ? { where } : {})), { select: ['ts', 'svc', 'point', 'verdict', 'reason', 'note', 'bundleHash', 'check'] }))) {
                rows.push({ ts: Number(r.ts), service: String((_a = r.svc) !== null && _a !== void 0 ? _a : ''), point: String((_b = r.point) !== null && _b !== void 0 ? _b : ''), verdict: String(r.verdict), reason: String((_c = r.reason) !== null && _c !== void 0 ? _c : ''), note: String((_d = r.note) !== null && _d !== void 0 ? _d : ''), bundleHash: String((_e = r.bundleHash) !== null && _e !== void 0 ? _e : ''), check: String((_f = r.check) !== null && _f !== void 0 ? _f : '') });
            }
            rows.sort((a, b) => a.ts - b.ts);
            const limit = Number(data.limit) || 200;
            return { relevant: rows.length > 0, total: rows.length, rows: rows.slice(-limit) };
        });
    }
    checkActor(gData) {
        var _a, _b, _c;
        const bits = [String((_a = gData === null || gData === void 0 ? void 0 : gData.providerType) !== null && _a !== void 0 ? _a : ''), String((_c = (_b = gData === null || gData === void 0 ? void 0 : gData.clientId) !== null && _b !== void 0 ? _b : gData === null || gData === void 0 ? void 0 : gData.providerId) !== null && _c !== void 0 ? _c : '')];
        return bits.filter(x => x && x !== 'undefined').join(':') || 'unknown';
    }
    apiAiVerifyReportList(data, gData) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e, _f, _g;
            if (!this.reportTable)
                throw vrack2_core_1.ErrorManager.make('AV_STORE_NOT_READY');
            const [start, end] = vrack2_journal_db_1.Interval.period(data.period || 'now-7d:now');
            const where = [];
            if (data.service)
                where.push({ field: 'svc', op: 'eq', value: data.service });
            const rows = [];
            // one row per report — no merge: the row was written once, by the analysis itself
            for (const r of this.reportTable.scan(Object.assign(Object.assign({ start, end }, (where.length ? { where } : {})), { select: ['ts', 'svc', 'id', 'window', 'bundleHash', 'bundle', 'actor', 'summary', 'verdicts'] }))) {
                const id = String((_a = r.id) !== null && _a !== void 0 ? _a : '');
                if (!id)
                    continue;
                let counts = null;
                if (r.verdicts)
                    try {
                        counts = JSON.parse(String(r.verdicts));
                    }
                    catch ( /* keep */_h) { /* keep */ }
                rows.push({
                    id, service: String((_b = r.svc) !== null && _b !== void 0 ? _b : ''), ts: Number(r.ts), window: String((_c = r.window) !== null && _c !== void 0 ? _c : ''),
                    author: String((_d = r.actor) !== null && _d !== void 0 ? _d : ''), bundleHash: String((_e = r.bundleHash) !== null && _e !== void 0 ? _e : ''), hasBundle: !!String((_f = r.bundle) !== null && _f !== void 0 ? _f : ''),
                    summary: String((_g = r.summary) !== null && _g !== void 0 ? _g : ''), verdicts: counts,
                });
            }
            rows.sort((a, b) => a.ts - b.ts);
            const limit = Number(data.limit) || 50;
            return { relevant: rows.length > 0, total: rows.length, rows: rows.slice(-limit) };
        });
    }
    apiAiVerifyReportGet(data, gData) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q;
            if (!this.reportTable || !this.verifyTable)
                throw vrack2_core_1.ErrorManager.make('AV_STORE_NOT_READY');
            const id = String((_a = data.id) !== null && _a !== void 0 ? _a : '');
            if (!id)
                return { found: false, reportId: '' };
            // the report row (written once); a legacy pre-refactor check may split across
            // collected/reported rows — fold them into one view for readers
            const parts = [];
            for (const r of this.reportTable.scan({ start: 0, end: 'now', where: [{ field: 'id', op: 'eq', value: id }], select: ['ts', 'svc', 'id', 'kind', 'window', 'bundleHash', 'bundle', 'actor', 'summary', 'verdicts'] }))
                parts.push(r);
            if (!parts.length)
                return { found: false, reportId: id };
            const first = ((_b = parts.find(p => { var _a; return String((_a = p.kind) !== null && _a !== void 0 ? _a : '') !== 'reported'; })) !== null && _b !== void 0 ? _b : parts[0]);
            const summaryRow = parts.find(p => { var _a; return String((_a = p.summary) !== null && _a !== void 0 ? _a : ''); });
            let counts = null;
            for (const p of parts)
                if (p.verdicts)
                    try {
                        counts = JSON.parse(String(p.verdicts));
                        break;
                    }
                    catch ( /* keep */_r) { /* keep */ }
            const verdicts = [];
            for (const r of this.verifyTable.scan({ start: 0, end: 'now', where: [{ field: 'check', op: 'eq', value: id }], select: ['ts', 'point', 'verdict', 'reason', 'note', 'bundleHash'] })) {
                verdicts.push({ ts: Number(r.ts), point: String((_c = r.point) !== null && _c !== void 0 ? _c : ''), verdict: String(r.verdict), reason: String((_d = r.reason) !== null && _d !== void 0 ? _d : ''), note: String((_e = r.note) !== null && _e !== void 0 ? _e : ''), bundleHash: String((_f = r.bundleHash) !== null && _f !== void 0 ? _f : '') });
            }
            verdicts.sort((a, b) => a.ts - b.ts);
            let bundle = null;
            const rawBundle = String((_g = first.bundle) !== null && _g !== void 0 ? _g : '') || String((_j = (_h = parts.find(p => { var _a; return String((_a = p.bundle) !== null && _a !== void 0 ? _a : ''); })) === null || _h === void 0 ? void 0 : _h.bundle) !== null && _j !== void 0 ? _j : '');
            if (rawBundle) {
                try {
                    bundle = JSON.parse(rawBundle);
                }
                catch (_s) {
                    bundle = rawBundle;
                }
            }
            return {
                found: true,
                report: {
                    id, service: String((_k = first.svc) !== null && _k !== void 0 ? _k : ''), ts: Number(first.ts), window: String((_l = first.window) !== null && _l !== void 0 ? _l : ''),
                    author: String((_m = first.actor) !== null && _m !== void 0 ? _m : ''), bundleHash: String((_o = first.bundleHash) !== null && _o !== void 0 ? _o : ''),
                    summary: String((_q = (_p = summaryRow === null || summaryRow === void 0 ? void 0 : summaryRow.summary) !== null && _p !== void 0 ? _p : first.summary) !== null && _q !== void 0 ? _q : ''), verdicts: counts,
                },
                verdicts, bundle,
            };
        });
    }
    /******      EVIDENCE COLLECTORS      *******/
    /** Return-port push into ServiceManager.submaster — reply returns to us. */
    submaster(command, data) {
        return __awaiter(this, void 0, void 0, function* () {
            const msg = { providerId: 0, clientId: 0, providerType: 'AiVerify', level: 0, command, data };
            return yield this.ports.output['submaster'].push(msg);
        });
    }
    collectStructure(service, run) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b;
            if (run) {
                try {
                    const live = yield this.submaster('serviceStructure', { service, compact: true });
                    const { devices, edges } = this.structureFromCompact(live);
                    return { source: 'live', digest: this.digest(devices, edges), devices, edges };
                }
                catch (e) {
                    // fall through to the persisted file
                }
            }
            const file = path_1.default.resolve(this.options.structureDir, service + '.json');
            if (fs_1.default.existsSync(file)) {
                try {
                    const raw = JSON.parse(fs_1.default.readFileSync(file, 'utf8'));
                    const devices = ((_a = raw.devices) !== null && _a !== void 0 ? _a : []).map((d) => { var _a; return ({ id: String(d.id), type: String((_a = d.type) !== null && _a !== void 0 ? _a : '') }); });
                    const edges = ((_b = raw.connections) !== null && _b !== void 0 ? _b : []).map((c) => { var _a, _b; return typeof c === 'string' ? c : `${c.device}.${c.port} -> ${(_a = c.target) === null || _a === void 0 ? void 0 : _a.device}.${(_b = c.target) === null || _b === void 0 ? void 0 : _b.port}`; });
                    return { source: 'file', digest: this.digest(devices, edges), devices, edges };
                }
                catch ( /* keep structure empty below */_c) { /* keep structure empty below */ }
            }
            return { source: 'none', digest: null, devices: [], edges: [] };
        });
    }
    structureFromCompact(live) {
        var _a, _b, _c;
        const devices = [];
        const edges = [];
        for (const id in live) {
            const d = live[id];
            devices.push({ id, type: String((_a = d === null || d === void 0 ? void 0 : d.type) !== null && _a !== void 0 ? _a : '') });
            for (const port in ((_b = d === null || d === void 0 ? void 0 : d.inputs) !== null && _b !== void 0 ? _b : {})) {
                for (const src of ((_c = d.inputs[port]) !== null && _c !== void 0 ? _c : []))
                    edges.push(`${src.device}.${src.port}->${id}.${port}`);
            }
        }
        return { devices, edges };
    }
    /** Device ids referenced by points + enforce + graph output devices. */
    referencedDevices(points, structure, specErrors) {
        const known = new Set(structure.devices.map((d) => d.id));
        const out = new Set();
        for (const p of points) {
            for (const e of p.evidence) {
                if (e.device === undefined)
                    continue;
                if (known.size && !known.has(e.device)) {
                    specErrors.push(`point "${p.id}": device "${e.device}" is not in the service structure`);
                    continue;
                }
                out.add(e.device);
            }
            if (p.enforce) {
                if (known.size && !known.has(p.enforce))
                    specErrors.push(`point "${p.id}": enforce device "${p.enforce}" is not in the service structure`);
                else
                    out.add(p.enforce);
            }
        }
        // graph output devices (no outgoing edges): the "is the flow actually
        // alive" guard — a service without an alive output is the argb-test trap.
        if (structure.devices.length) {
            const hasOut = new Set();
            for (const e of structure.edges) {
                const from = String(e).split('.')[0];
                hasOut.add(from);
            }
            for (const d of structure.devices)
                if (!hasOut.has(d.id))
                    out.add(d.id);
        }
        return [...out];
    }
    collectDevices(service, ids, truncated) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e, _f;
            const out = [];
            for (const id of ids) {
                const entry = { id };
                try {
                    const st = yield this.submaster('deviceStatus', { service, device: id });
                    const s = (_a = st === null || st === void 0 ? void 0 : st.status) !== null && _a !== void 0 ? _a : {};
                    entry.state = (_b = s.state) !== null && _b !== void 0 ? _b : 'unknown';
                    entry.started = !!(st === null || st === void 0 ? void 0 : st.started);
                    entry.alertCount = (_c = s.alertCount) !== null && _c !== void 0 ? _c : 0;
                    entry.errorCount = (_d = s.errorCount) !== null && _d !== void 0 ? _d : 0;
                    entry.lastAlert = this.trunc((_e = s.lastAlert) !== null && _e !== void 0 ? _e : null);
                    entry.lastError = this.trunc((_f = s.lastError) !== null && _f !== void 0 ? _f : null);
                }
                catch (e) {
                    entry.state = 'unreachable';
                    entry.lastError = this.trunc(e.message);
                }
                try {
                    const shares = yield this.submaster('serviceDeviceShares', { service, device: id });
                    entry.shares = this.truncShares(shares);
                }
                catch ( /* shares unavailable */_g) { /* shares unavailable */ }
                out.push(entry);
            }
            return out;
        });
    }
    /** Deduplicated metric reads with computed summary (slopePerHour). */
    collectMetrics(service, points, window, specErrors, truncated) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b;
            const journal = this.journalDeviceRef;
            const pointers = new Map();
            for (const p of points)
                for (const e of p.evidence) {
                    if (!e.metric || !e.device)
                        continue;
                    const period = e.period || window;
                    const precision = (_a = e.precision) !== null && _a !== void 0 ? _a : '5m';
                    const func = (_b = e.func) !== null && _b !== void 0 ? _b : 'last';
                    pointers.set(`${e.device}|${e.metric}|${period}|${precision}|${func}`, { device: e.device, metric: e.metric, period, precision, func });
                }
            const out = {};
            for (const [key, ptr] of pointers) {
                const label = `${ptr.device}.${ptr.metric}`;
                try {
                    const m = journal.readMetric(service, ptr.device, ptr.metric, ptr.period, ptr.precision, ptr.func);
                    const summary = this.metricSummary(m.rows);
                    let rows = m.rows.filter((r) => r.value !== null);
                    const cap = Number(this.options.maxMetricPoints);
                    if (rows.length > cap) {
                        const stride = Math.ceil(rows.length / cap);
                        const kept = rows.filter((_, i) => i % stride === 0);
                        if (kept[kept.length - 1] !== rows[rows.length - 1])
                            kept.push(rows[rows.length - 1]);
                        truncated.push(`metrics ${label}: ${rows.length} points downsampled to ${kept.length}`);
                        rows = kept;
                    }
                    out[label] = { period: ptr.period, precision: ptr.precision, func: ptr.func, relevant: m.relevant, summary, rows: rows.map((r) => ({ time: r.time, value: r.value })) };
                }
                catch (e) {
                    out[label] = { period: ptr.period, precision: ptr.precision, func: ptr.func, relevant: false, error: e.message };
                }
            }
            return out;
        });
    }
    metricSummary(rows) {
        const vals = rows.filter((r) => typeof r.value === 'number' && Number.isFinite(r.value));
        if (!vals.length)
            return { points: 0, first: null, last: null, min: null, max: null, slopePerHour: null };
        const first = vals[0], last = vals[vals.length - 1];
        let slopePerHour = null;
        if (vals.length >= 2 && last.time > first.time)
            slopePerHour = Math.round((((last.value - first.value) / ((last.time - first.time) / 3600)) * 10000)) / 10000;
        const values = vals.map((r) => r.value);
        return {
            points: vals.length,
            first: first.value, last: last.value,
            min: Math.min(...values), max: Math.max(...values),
            slopePerHour,
        };
    }
    collectLogs(service, points, window, winStart, winEnd, truncated) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a, _b, _c, _d, _e;
            const journal = this.journalDeviceRef;
            const wanted = new Map();
            for (const p of points)
                for (const e of p.evidence) {
                    if (!e.log)
                        continue;
                    const types = String((_a = e.log.types) !== null && _a !== void 0 ? _a : '').split(/[ ,]+/).filter(Boolean);
                    const devices = String((_b = e.log.devices) !== null && _b !== void 0 ? _b : '');
                    const since = e.log.since ? winStart : winStart; // window-scoped unless explicit spec given later
                    const key = JSON.stringify({ types, devices, limit: (_c = e.log.limit) !== null && _c !== void 0 ? _c : 50, since, until: winEnd });
                    wanted.set(key, { types, devices, limit: (_d = e.log.limit) !== null && _d !== void 0 ? _d : 50, since, until: winEnd });
                }
            const entries = [];
            for (const q of wanted.values()) {
                // implementation detail: journal rows of non-event traffic (debug port capture)
                // are dropped here — the evidence model only ever deals with channel events
                const typeList = q.types.filter(t => LOG_TYPES.includes(t.toLowerCase()));
                for (const type of (typeList.length ? typeList : [''])) {
                    const res = yield journal.apiServiceLog({ service, limit: q.limit, device: q.devices || undefined, type: type || undefined, since: q.since, until: q.until }, this.makeInternalRequest());
                    entries.push(...((_e = res.entries) !== null && _e !== void 0 ? _e : []).filter((e) => LOG_TYPES.includes(String(e.type).toLowerCase())));
                }
            }
            entries.sort((a, b) => a.t - b.t);
            const seen = new Set();
            const unique = entries.filter(e => { const k = `${e.t}|${e.device}|${e.type}`; if (seen.has(k))
                return false; seen.add(k); return true; });
            return unique.map(e => (Object.assign(Object.assign({}, e), { value: this.trunc(e.value) })));
        });
    }
    /** auto-tier points with an enforce device: verdict from its live status. */
    buildAutoVerdicts(points, devices) {
        const out = [];
        for (const p of points) {
            if (p.tier !== 'auto' || !p.enforce)
                continue;
            const d = devices.find(x => x.id === p.enforce);
            if (!d || d.state === 'unreachable') {
                out.push({ point: p.id, enforce: p.enforce, verdict: 'no-data', from: d !== null && d !== void 0 ? d : null });
                continue;
            }
            const clean = d.state === 'started' && !d.alertCount && !d.errorCount;
            out.push({
                point: p.id, enforce: p.enforce, verdict: clean ? 'ok' : 'fail',
                from: { state: d.state, alertCount: d.alertCount, errorCount: d.errorCount, lastAlert: d.lastAlert, lastError: d.lastError, shares: d.shares },
            });
        }
        return out;
    }
    /******      HELPERS      *******/
    digest(devices, edges) {
        const d = devices.map(x => `${x.id}:${x.type}`).sort().join(',');
        const e = [...edges].sort().join(',');
        return crypto_1.default.createHash('sha1').update(d + '|' + e).digest('hex').slice(0, 8);
    }
    hashBundle(bundle) {
        const { bundleHash, truncated } = bundle, core = __rest(bundle, ["bundleHash", "truncated"]);
        return crypto_1.default.createHash('sha1').update(JSON.stringify(core)).digest('hex').slice(0, 8);
    }
    trunc(value) {
        const max = Number(this.options.valueMax) || 500;
        if (value === undefined || value === null)
            return value;
        if (typeof value === 'string')
            return value.length > max ? value.slice(0, max) + '…' : value;
        if (typeof value === 'object') {
            try {
                const s = JSON.stringify(value);
                return s.length > max ? s.slice(0, max) + '…' : value;
            }
            catch (_a) {
                return String(value).slice(0, max);
            }
        }
        return value;
    }
    truncShares(shares) {
        if (!shares || typeof shares !== 'object')
            return this.trunc(shares);
        const out = {};
        for (const k of Object.keys(shares))
            out[k] = this.trunc(shares[k]);
        return out;
    }
    /** Enforce the size cap progressively; every clip is reported in truncated[]. */
    clipBundle(bundle, maxBytes) {
        let text = JSON.stringify(bundle);
        if (text.length <= maxBytes)
            return;
        for (const label in bundle.metrics) {
            const m = bundle.metrics[label];
            if (Array.isArray(m.rows) && m.rows.length > 40) {
                m.rows = m.rows.slice(-40);
                bundle.truncated.push(`metrics ${label}: rows cut to 40 (summary kept)`);
            }
            text = JSON.stringify(bundle);
            if (text.length <= maxBytes)
                return;
        }
        if (Array.isArray(bundle.logs) && bundle.logs.length > 20) {
            bundle.logs = bundle.logs.slice(-20);
            bundle.truncated.push('logs: cut to 20 newest entries');
            text = JSON.stringify(bundle);
            if (text.length <= maxBytes)
                return;
        }
        for (const d of bundle.devices) {
            if (d.shares && typeof d.shares === 'object') {
                const keys = Object.keys(d.shares);
                for (const k of keys)
                    if (JSON.stringify(d.shares[k]).length > 80) {
                        d.shares[k] = String(this.trunc(d.shares[k])).slice(0, 80) + '…';
                        bundle.truncated.push(`devices ${d.id}.shares.${k}: truncated to 80 chars`);
                    }
            }
            text = JSON.stringify(bundle);
            if (text.length <= maxBytes)
                return;
        }
        bundle.truncated.push(`bundle still ${text.length}B > cap ${maxBytes}B — core sections kept`);
    }
    formatAge(ms) {
        if (ms < 60000)
            return Math.max(1, Math.floor(ms / 1000)) + 's';
        if (ms < 3600000)
            return Math.floor(ms / 60000) + 'm';
        if (ms < 86400000)
            return Math.floor(ms / 3600000) + 'h';
        return Math.floor(ms / 86400000) + 'd';
    }
    makeInternalRequest() {
        return { providerId: 0, clientId: 0, providerType: 'AiVerify', level: 0, command: 'internal', data: {} };
    }
}
exports.default = AiVerify;
