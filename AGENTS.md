# VRack2 — AGENTS.md

The VRack2 platform device (`devices/vrack2`): the master process that runs and controls other VRack2 services. This file describes platform concepts; device-authoring API lives in `vrack2-core`.

## What VRack2 is

The concept and mental model are owned by [`00-ai-start`](../../ai-doc-en/00-ai-start.md) §1 — read it there, not here.

## Runtime architecture

```
node ./run/index
  └─ MainProcess
       ├─ vrack2.json         ← master's device graph
       ├─ vrack2.conf.json    ← extra devices merged in (Mcp, ServiceManager options)
       │
       ├─ Master              ← command controller: command%d, register%d, submaster(out)
       ├─ ServiceManager      ← service lifecycle → WorkersManager
       ├─ WorkersManager      ← worker_threads pool (one worker per running service)
       ├─ Guard               ← auth + routing: client level vs command level → Master.command
       ├─ WSProvider          ← WS server :4044
       ├─ Broadcaster         ← fan-out journal/events to clients
       ├─ KeyManager          ← API keys (keys.json)
       ├─ System              ← system commands
       ├─ Journal             ← logs/metrics/ports; answers for any service, running or not
       ├─ DeviceInfo          ← transient worker graph for device queries
       ├─ InterService        ← run service commands from inside a service (port command%d)
       │
       └─ Workers (one per running service)
            process.json: Master + WorkerProvider + Service
            Service loads services/<id>.json
```

**Submaster routing**: unknown command → `submaster` → ServiceManager → worker of target service. `service` param in `data` is required.

## Service = two files

- `services/<id>.json` — the device graph (structure): devices, options, connections.
- `services/<id>.meta.json` — `{ name, group, autoStart, autoReload, description }`.

ServiceManager scans `servicesDirs` from `vrack2.conf.json` — services can also live inside vendor device dirs (e.g. `./devices/<vendor>/services`). `generate: true` for a dir watches its `.js` service sources and regenerates `<id>.json` from them on change. `autoReload` (global option + per-service meta flag) restarts a crashed service; an explicit stop clears it. Editing a service file does NOT reload a running service.

## Platform command surface

Discover at runtime: `commands_list` (platform) and `serviceCommandsList` (inside a running service), cards via `command_info` — never memorize command names.

**Journal caveat**: `serviceLog*` / `serviceDeviceMetric` are master-level Journal commands, not submaster ones — they work for stopped services too. `service="vrack2"` reads the platform's own journal.

## Access model

Every registered command has a `level`; every client connection has a `level` (Guard/Master check: client level ≤ command level — lower number = more rights). API keys (`keys.json`, KeyManager) grant a level over WS :4044. Details: `docs/Authentication.md`.

## Inter-service calls

`InterService` device (inside a service) pushes `{ command, data }` to its `command%d` port to execute platform/service commands from another service — cross-service actions and control without going through an external client.

## File layout

```
src/              TypeScript source (edit here)
  interfaces/     platform contracts: IGuardMessage, ICommandRegister, IServiceMeta, IServiceConfig, …
devices/          compiled JS + .d.ts — do NOT edit directly
vrack2.json       master's primary device graph
vrack2.conf.json  extra devices merged into the graph
process.json      container template per service worker
device-info.json  transient worker graph (DeviceInfo)
list.json         device name → class path (registry; add new device classes here)
ai-docs/          service verification mechanism doc (Ai-Verify.md)
```

## Build

```bash
npx tsc -p devices/vrack2/tsconfig.json   # from vrack2-service/ root
```

Restart master after changes (require cache).

## Testing/interaction — MCP tools

The only way to talk to a live platform: `commands_list` / `command_info` / `command_execute` — see [`00-ai-start`](../../ai-doc-en/00-ai-start.md) §2.

## Docs map (link, don't duplicate)

- `../../ai-doc-en/00-ai-start.md` — canonical AI onboarding (mental model, MCP workflows, traps); depth in `01`–`04`.
- `docs/` — user/platform docs (RU): `Introduction.md` (philosophy), `ServiceFile.md` (service files), `Devices.md` (device API), `Service.md` (design principles), `LLHardware.md` (I²C/Serial/workers), `Api.md` (WS, auth), `Authentication.md` (keys, levels), `SystemEvents.md`, `Errors.md`, `FirstService.md`, `Install.md`.
- `ai-docs/Ai-Verify.md` — service verification points (`verify.json`, evidence, reports).
- `vrack2-core/AGENTS.md` — device API contract (Device/Port/Metric/Rule) — the only place for it.
