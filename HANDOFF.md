# Laptop handoff

Paste this prompt into OpenCode on the laptop:

```text
Update the existing Herd MCP checkout at C:\Users\mfarhad.khaharruddin\source\misc\herd.
Read README.md, transport.mjs, worker.mjs, tasks.mjs, artifact.mjs, cleanup.mjs
and tests first. Preserve local edits, the four existing project registrations,
OpenCode configuration, SSH aliases/tunnels and Node versions. Do not modify
the worker or production projects. Do not request or display a password.

Use HERD_HOST=devon and HERD_REMOTE_ROOT=C:\Dev\work\POTF\Herd. Verify
ssh -T -oBatchMode=yes -oStrictHostKeyChecking=yes devon whoami returns
desktop-2on6djo\hachiro (case-insensitive). Stop if the identity differs.
Keep the existing SSH local forward to 127.0.0.1:4096 on the PC; do not
open firewall ports, change known_hosts, or bypass host-key checking.

Remove HERD_PASSWORD as a requirement in tasks.mjs and worker.mjs. No
static fallback. In transport.mjs use child_process.spawn('ssh', args)
without a shell, with args -T -n -oBatchMode=yes -oStrictHostKeyChecking=yes
-oConnectTimeout=8 devon followed by this ONE constant remote command:
pwsh.exe -NoLogo -NoProfile -NonInteractive -File C:\Users\Hachiro\AppData\Local\Herd\read-worker.ps1
This helper returns secret binary data. Never run that command in a terminal,
agent shell tool or visible transcript. Only invoke from code with stdin ignored,
stdout piped into a bounded Buffer and stderr separate and discarded. Do not
wrap it in the existing powershell.exe -EncodedCommand SSH helper, which can
transcode native stdout. Require exactly 32 raw bytes, EOF and exit 0 within
20 seconds. Kill and reject on overflow, partial output, timeout or spawn error.
Return only sanitized errors; no child output, debug traces or SDK error dumps.

The password is raw.toString('base64') including padding. The Authorization
value is 'Basic ' + Buffer.from('opencode:' + password, 'utf8').toString('base64').
Zero raw buffers after encoding. Use only process memory. Never use files,
environment variables for credentials, command arguments, logs, registry,
DPAPI, chat or MCP responses for secret values. Disable redirects. Send the
header only to the active Herd tunnel's loopback origin. Confirm /api/info
returns 401 without authentication and 200 with it. Print only status codes.

Cache credentials per live tunnel, coalesce concurrent reads, and invalidate
on closure, reconnect or 401. Discard late results for old tunnel generations.
Refresh once for an explicit 401. Retry only safe reads once on a new authenticated
connection. Never replay create, prompt, shell, cancellation, cleanup or uploads
after uncertain delivery. Preserve SQLite IDs, report ambiguous writes as unknown
with the existing task ID, reconcile via remote_status/remote_result and session
history, and never submit duplicate builds. Retain full SSH error isolation.

Add mock tests for valid and malformed frames, rotation, concurrent requests,
disconnects, error redaction and no duplicate submission. Run npm test. Investigate
the laptop artifact and cleanup failures using a disposable synthetic Git repo
and isolated test HOME/USERPROFILE. Test real devon SSH with that fixture only:
sync twice, run an executor command creating a small binary, download and compare
bytes, verify traversal rejection, preview cleanup then delete only that fixture.
Use exact Windows path casing; verify pwsh.exe is on the SSH PATH. Never upload
real project files, remove unrelated snapshots, or restart the PC worker.
Report changed files, test results, remaining limitations and rollback. Do not
commit or push. If SSH fails, report only the failing stage and sanitized reason.
```
