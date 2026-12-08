import { Device } from "vrack2-core";
import BasicPort from "vrack2-core/lib/ports/BasicPort";
import BasicType from "vrack2-core/lib/validator/types/BasicType";
import { Store, Table } from 'vrack2-journal-db';
import IGuardMessage from "./interfaces/IGuardMessage";
export interface IVerifyEvidence {
    device?: string;
    shares?: string[];
    status?: boolean;
    metric?: string;
    period?: string;
    precision?: string;
    func?: string;
    log?: {
        types?: string;
        devices?: string;
        limit?: number;
        since?: string;
    };
    structure?: boolean;
}
export interface IVerifyPoint {
    id: string;
    claim: string;
    tier: string;
    evidence: IVerifyEvidence[];
    enforce?: string;
    severity?: string;
    kind?: string;
    rule?: string;
    failMeans?: string;
    test?: string;
    since?: string;
}
export interface IVerifySpec {
    version: number;
    intent?: string;
    points: IVerifyPoint[];
    notCovered?: string[];
}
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
    description(): string;
    shares: {
        evidenceBuilt: number;
        reportsWritten: number;
        lastReport: null | {
            service: string;
            at: number;
            reportId: string;
            accepted: number;
            failed: number;
        };
    };
    outputs(): {
        [key: string]: BasicPort;
    };
    checkOptions(): {
        [key: string]: BasicType;
    };
    DB: Store | null;
    verifyTable: Table | null;
    reportTable: Table | null;
    /** recent evidence per service (RAM, FIFO ~5): { hash, at, window, bundle } — resolves
     *  a declared bundleHash back to the analyst's material; not a register, a convenience cache */
    protected lastBundles: {
        [svc: string]: {
            hash: string;
            at: number;
            window: string;
            bundle: string;
        }[];
    };
    protected specCache: {
        [svc: string]: {
            mtimeMs: number;
            spec: IVerifySpec | null;
            problems: string[];
        };
    };
    onStartAsync(): Promise<void>;
    onStop(): void;
    /** onStart: register the command surface into Master */
    onStart(): void;
    protected registerCommand(command: string, level: number, short: string, description: string, rules: {
        [k: string]: BasicType;
    }, handler: (data: any, gData: IGuardMessage) => any): void;
    /******      SERVICE / SPEC ACCESS      *******/
    protected get serviceManager(): any;
    protected get journalDeviceRef(): any;
    /** Service record via ServiceManager.apiService (id, run, startedAt, errors, filePath...) */
    protected serviceRecord(service: string): Promise<any>;
    protected specPathFor(filePath: string): string;
    /** Read + validate the spec file; cached by mtime. hasSpec=false when absent. */
    protected readSpec(service: string, filePath: string): {
        hasSpec: boolean;
        spec: IVerifySpec | null;
        problems: string[];
    };
    protected validateSpec(raw: any): {
        spec: IVerifySpec | null;
        problems: string[];
    };
    /** Resolve a service + its (valid) spec; throws the standard errors. */
    protected requireSpec(service: string): Promise<{
        conf: any;
        spec: IVerifySpec;
        problems: string[];
    }>;
    /******      COMMAND HANDLERS      *******/
    apiAiVerifySpec(data: {
        service: string;
    }, gData: IGuardMessage): Promise<{
        service: string;
        hasSpec: boolean;
        valid: boolean;
        problems: string[];
        specPath: string;
        summaryLang: string;
        intent: string;
        points: {
            id: string;
            claim: string;
            tier: string;
            severity: string;
            kind: string;
            evidence: IVerifyEvidence[];
            enforce: string | null;
            rule: string | null;
            failMeans: string | null;
            test: string | null;
            since: string | null;
        }[];
        notCovered: string[];
    }>;
    apiAiVerifyEvidence(data: {
        service: string;
        point: string;
        window: string;
        maxBytes: number;
    }, gData: IGuardMessage): Promise<any>;
    protected rememberBundle(svc: string, hash: string, window: string, bundle: string): void;
    protected findBundle(svc: string, hash: string): {
        hash: string;
        at: number;
        window: string;
        bundle: string;
    } | null;
    apiAiVerifyReportAdd(data: {
        service: string;
        verdicts: any[];
        summary: string;
        author: string;
        bundleHash: any;
        bundle: any;
        window: string;
    }, gData: IGuardMessage): Promise<{
        accepted: number;
        skipped: number;
        failed: {
            point: string;
            error: string;
        }[];
        written: {
            rows: number;
            metrics: number;
            alerts: number;
        };
        reportId: string;
    }>;
    apiAiVerifyHealth(data: {
        service: string;
        period: string;
    }, gData: IGuardMessage): Promise<{
        service: string;
        hasSpec: boolean;
        points: number;
        run: boolean;
        bundleHash: string;
        bundleAge: string | null;
        verdicts: any[];
        unverified: string[];
    }>;
    apiAiVerifyVerdicts(data: {
        service: string;
        point: string;
        verdict: string;
        period: string;
        limit: number;
    }, gData: IGuardMessage): Promise<{
        relevant: boolean;
        total: number;
        rows: any[];
    }>;
    protected checkActor(gData: IGuardMessage): string;
    apiAiVerifyReportList(data: {
        service: string;
        period: string;
        limit: number;
    }, gData: IGuardMessage): Promise<{
        relevant: boolean;
        total: number;
        rows: any[];
    }>;
    apiAiVerifyReportGet(data: {
        id: string;
    }, gData: IGuardMessage): Promise<{
        found: boolean;
        reportId: string;
        report?: undefined;
        verdicts?: undefined;
        bundle?: undefined;
    } | {
        found: boolean;
        report: {
            id: string;
            service: string;
            ts: number;
            window: string;
            author: string;
            bundleHash: string;
            summary: string;
            verdicts: any;
        };
        verdicts: any[];
        bundle: any;
        reportId?: undefined;
    }>;
    /******      EVIDENCE COLLECTORS      *******/
    /** Return-port push into ServiceManager.submaster — reply returns to us. */
    protected submaster(command: string, data: any): Promise<any>;
    protected collectStructure(service: string, run: boolean): Promise<any>;
    protected structureFromCompact(live: any): {
        devices: {
            id: string;
            type: string;
        }[];
        edges: string[];
    };
    /** Device ids referenced by points + enforce + graph output devices. */
    protected referencedDevices(points: IVerifyPoint[], structure: any, specErrors: string[]): string[];
    protected collectDevices(service: string, ids: string[], truncated: string[]): Promise<any[]>;
    /** Deduplicated metric reads with computed summary (slopePerHour). */
    protected collectMetrics(service: string, points: IVerifyPoint[], window: string, specErrors: string[], truncated: string[]): Promise<any>;
    protected metricSummary(rows: any[]): any;
    protected collectLogs(service: string, points: IVerifyPoint[], window: string, winStart: number, winEnd: number, truncated: string[]): Promise<any[]>;
    /** auto-tier points with an enforce device: verdict from its live status. */
    protected buildAutoVerdicts(points: IVerifyPoint[], devices: any[]): any[];
    /******      HELPERS      *******/
    protected digest(devices: any[], edges: string[]): string;
    protected hashBundle(bundle: any): string;
    protected trunc(value: any): any;
    protected truncShares(shares: any): any;
    /** Enforce the size cap progressively; every clip is reported in truncated[]. */
    protected clipBundle(bundle: any, maxBytes: number): void;
    protected formatAge(ms: number): string;
    protected makeInternalRequest(): IGuardMessage;
}
