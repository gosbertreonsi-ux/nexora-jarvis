# Nexora JARVIS — secure local recovery

This branch runs a local core with read-only diagnostics, manual task tracking, and optional confirmed launching of two fixed Windows applications. No arbitrary shell execution, file modification, vault operations, or external access is enabled. Optional local conversation storage is described below.

Generate a new local 32-byte random token in PowerShell and start the service:

```powershell
npm.cmd ci
$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$env:JARVIS_TOKEN = -join ($bytes | ForEach-Object { $_.ToString("x2") })
$env:PORT = "8082"
$env:JARVIS_TOKEN | Set-Clipboard
npm.cmd run dev
```

The token is copied to the clipboard. Paste it into the dashboard token field and then clear the clipboard. It is not stored by the dashboard. Use the companion HTTP dashboard recovery branch and start it at http://127.0.0.1:3010. Do not expose this service to a network. The token is sent only over loopback; it is not a production authentication scheme.

Health: http://127.0.0.1:8082/health. The WebSocket requires an exact local dashboard origin and an authentication packet before sending telemetry or handling commands.

Commands: help, system status, current time. Unknown commands are denied. Hardware telemetry reflects actual OS values; battery and CPU load are not fabricated. Run npm test for protocol and command tests. Native capabilities must be implemented later with explicit authorization and bounded non-shell execution. Existing folder-hiding is not encryption.

## Local AI

Start Ollama locally and install qwen2.5:3b if missing. Use the authenticated POST /v1/ask route with JSON {"question":"Hello"} or the authenticated WebSocket command "ask Hello". The AI sends text only, never invokes native commands or tools. Generation is limited to one concurrent request, 256 output tokens, and a 120-second timeout. No cloud model is selectable. The automated tests use a mock model; live Ollama testing is required on Windows.

The companion dashboard's final versioned handshake is not yet verified, so use the HTTP route for local testing until dashboard integration is completed.

## Optional conversation memory

Set JARVIS_MEMORY_ENABLED=1 before starting the core. POST /v1/ask with {"question":"Remember my project is Nexora","remember":true}; subsequent requests with remember:true include recent saved messages. Ordinary requests omit history and do not save it. WebSocket equivalent: remember ask followed by a question. Authenticated GET /v1/memory shows the stored message count; DELETE /v1/memory clears it (only when enabled and AI idle). No history is returned by the status endpoint. History is a single local owner's conversation, capped at 12 messages, with a bounded recent context sent to Ollama's /api/chat. The file .jarvis-data/history.json is plaintext, gitignored, and survives restarts. Do not enter sensitive information. Disable memory for private sessions; disabling does not delete existing history. Use one backend process per working directory. On Windows use OS account permissions or disk encryption for protection at rest. Tests mock the model and verify persistence and deletion; live model recall still needs local testing.

## Reviewable task planning

Authenticated POST /v1/plan accepts {"goal":"Prepare a project testing checklist"}. WebSocket equivalent: plan followed by a goal. The local Qwen model generates 1–6 ordered steps, each with title, description and success criteria. The server validates the output and sets all steps to pending, the plan to draft, and executionEnabled to false. Plans are returned to the caller and not persisted or executed. The planner and chat share the same one-request concurrency guard. Tests use a mocked model; live structured output needs local verification. Dashboard integration remains pending.

## Phase 8: persistent manual task tracking

The health endpoint now reports phase: 8 and the tasks feature. Save a reviewed plan with POST /v1/tasks (send its goal and steps). GET /v1/tasks lists stored plans and GET /v1/tasks/:id retrieves one. POST /v1/tasks/:id/transition accepts action and expectedVersion, plus stepId for complete-step. Actions: approve, start, complete-step (next pending step only), cancel. Every successful transition increments version. DELETE /v1/tasks/:id?version=N removes completed or cancelled tasks only. All routes require the local bearer token. Task status is manually reported, never inferred as completed by AI. No native commands execute. Storage is plaintext .jarvis-data/tasks.json, gitignored, max 100 tasks; run one process per directory. Task generation still works without persistence until explicitly saved. No external service or database is required. Dashboard UI integration remains pending.

If tsx is missing on Windows, run npm.cmd ci --include=dev and check node_modules/.bin/tsx.cmd. Stop the old secured core before starting the new one. Check /health for phase: 8 before testing new endpoints.

## Phase 10 foundation: local diagnostics

Authenticated GET /v1/capabilities lists available and disabled features. POST /v1/capabilities/read with an ID returns system.resources, system.platform or system.clock diagnostics only. No shell or native execution is enabled; application launching and file management remain disabled. The health response retains phase: 8 for dashboard compatibility and adds implementationPhase: 10 and features.diagnostics: true. This is a capability registry foundation, not an automation release.

## Phase 11: approved local applications

On Windows only, set JARVIS_APP_LAUNCH_ENABLED=1 before startup to allow Notepad and Calculator. Disabled by default. GET /v1/apps lists the fixed apps and recent launch requests. POST /v1/apps/prepare accepts appId; review the returned ticket and POST /v1/apps/confirm with ticketId and approved:true only if you intend to open that app. Tickets expire in 30 seconds, are single-use, and may be cancelled via /v1/apps/cancel. No arbitrary paths, arguments, shell, elevated privileges, AI-triggered launches or task-triggered launches are supported. Three launch attempts per minute; audit is in memory only. A requested launch is not proof that a window appeared. Health reports implementationPhase:11 and features.applicationLaunch; nativeExecution remains false for arbitrary commands. Automated tests use a mock launcher; live Windows testing is required. Use the companion HTTP dashboard on 3010, not the legacy WebSocket console.


## Source-backed architecture review

```mermaid
flowchart LR
N0["Dashboard"] --> N1["Loopback Fastify core"] --> N2["Capability checks"] --> N3["Local Ollama"]
```

## Actual selected project structure

```text
nexora-jarvis/
src/server/
  app-launcher.ts
  capabilities.ts
  core.ts
  index.ts
  memory.ts
  ollama.ts
  planner.ts
  tasks.ts
tests/core.test.ts
.env.example
.github/
.gitignore
package-lock.json
package.json
tsconfig.json
README.md
```

Selected source paths from repository listings; unexpanded directories and ancillary root configuration are omitted.

## Engineering findings and release gates

Core entry imports memory, task store and app launcher; binds 127.0.0.1. Keep token authentication, explicit launch confirmation and opt-in plaintext memory. Verify protocol, task transitions and Windows launch behavior.

```powershell
npm.cmd test
```

Follow the existing local installation instructions above. No verified public deployment; preserve loopback-only operation. Capture genuine screenshots and verify live local behavior before claiming completion. This audit inspected source entry points and manifests; no runtime tests or application changes performed.
