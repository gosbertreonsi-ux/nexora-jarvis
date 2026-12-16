# Nexora JARVIS — secure local recovery

This branch runs a read-only local core; the original main branch is preserved. No shell execution, application launching, file modification, vault operations, or external access is enabled.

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

The token is copied to the clipboard. Paste it into the dashboard token field and then clear the clipboard. It is not stored by the dashboard. Use the companion dashboard recovery branch, set its WebSocket URL to ws://127.0.0.1:8082/jarvis-core and start it at http://127.0.0.1:3010. Do not expose this service to a network. The token is sent only over loopback; it is not a production authentication scheme.

Health: http://127.0.0.1:8082/health. The WebSocket requires an exact local dashboard origin and an authentication packet before sending telemetry or handling commands.

Commands: help, system status, current time. Unknown commands are denied. Hardware telemetry reflects actual OS values; battery and CPU load are not fabricated. Run npm test for protocol and command tests. Native capabilities must be implemented later with explicit authorization and bounded non-shell execution. Existing folder-hiding is not encryption.

## Local AI

Start Ollama locally and install qwen2.5:3b if missing. Use the authenticated POST /v1/ask route with JSON {"question":"Hello"} or the authenticated WebSocket command "ask Hello". The AI sends text only, never invokes native commands or tools. Generation is limited to one concurrent request, 256 output tokens, and a 120-second timeout. No cloud model is selectable. The automated tests use a mock model; live Ollama testing is required on Windows.

The companion dashboard's final versioned handshake is not yet verified, so use the HTTP route for local testing until dashboard integration is completed.
