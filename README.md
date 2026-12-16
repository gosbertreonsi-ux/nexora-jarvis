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
$env:PORT = "8080"
$env:JARVIS_TOKEN | Set-Clipboard
npm.cmd run dev
```

The token is copied to the clipboard. Paste it into the dashboard token field and then clear the clipboard. It is not stored by the dashboard. Use the companion dashboard recovery branch, set its WebSocket URL to ws://127.0.0.1:8080/jarvis-core and start it at http://127.0.0.1:3010. Do not expose this service to a network. The token is sent only over loopback; it is not a production authentication scheme.

Health: http://127.0.0.1:8080/health. The WebSocket requires an exact local dashboard origin and an authentication packet before sending telemetry or handling commands.

Commands: help, system status, current time. Unknown commands are denied. Hardware telemetry reflects actual OS values; battery and CPU load are not fabricated. Run npm test for protocol and command tests. Native capabilities must be implemented later with explicit authorization and bounded non-shell execution. Existing folder-hiding is not encryption.
