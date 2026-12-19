# Herd

Run builds on a Windows PC from OpenCode on your laptop. The laptop sends a Git working copy over SSH. A persistent OpenCode V2 server on the PC owns execution, so closing the laptop does not cancel an accepted task.

## Quickstart with OpenCode

Open this checkout in OpenCode on each machine. Paste the PC prompt first. The laptop prompt uses `devon` as an example SSH alias. Replace it with yours if needed.

**PC prompt**

```text
Set up this PC as the Herd worker using the PC section of README.md.
Check prerequisites, install the sign-in task with a dedicated empty
workspace root and run node verify-worker.mjs. Never display credentials.
```

**Laptop prompt**

```text
Install Herd as a local OpenCode MCP server from this checkout. Follow
the Laptop section of README.md. Reuse my existing SSH alias devon and
reverse tunnel. Verify ssh -o BatchMode=yes devon whoami. Use devon for
HERD_HOST and the PC installation root for HERD_REMOTE_ROOT. Follow the
SSH credential migration in HANDOFF.md before connecting.
Run npm ci here, then ask which Git project should use Herd. Register
Herd in that project using the absolute path to this checkout's index.mjs.
Verify with opencode mcp list. Ask before uploading any project files.
```

Once connected, run the [disconnect check](#disconnect-check) from your chosen project.

## PC

Use a dedicated, non-admin Windows account with OpenSSH Server, Git, PowerShell 7, OpenCode V2 and your build tools. Configure the worker's model and permissions under that account. Only send trusted projects: a separate directory is not a sandbox, and project configuration and build scripts can run code as the worker.

Use PowerShell 7.4+ and the npm installation of OpenCode V2 under the worker account. Start from an empty install directory (`%LOCALAPPDATA%\Herd`) and a dedicated empty workspace root. The installer restricts both directories to the account, SYSTEM and administrators.

```powershell
.\install-worker.ps1 -Root C:\HerdWork
# After the worker starts:
node verify-worker.mjs
```

`HerdWorkerV2` runs at sign-in and supervises OpenCode on `127.0.0.1:4096`. The account must stay signed in and the PC awake. Each launch gets a fresh 256-bit password in the child process environment. A local-only pipe protected by the account SID supplies it over an authenticated SSH channel. Never run the read helper directly or redirect its output to a file. Any process under that account can access the pipe. Only run trusted builds and plugins.

`node verify-worker.mjs --restart` tests crash recovery and rotation. It interrupts active work. Stop and unregister with `Stop-ScheduledTask HerdWorkerV2` and `Unregister-ScheduledTask HerdWorkerV2`. The installed scripts are copies, not links to the checkout.


## Laptop

Install Node.js 24+, Git, OpenSSH and OpenCode V2. Run `npm ci` in this checkout. Configure a key-based SSH alias such as `herd-pc`, verify the host fingerprint on first connection, then check `ssh -o BatchMode=yes herd-pc whoami`. The PC needs `powershell.exe` on its SSH path. Use the same account for SSH and the worker.

Set these environment variables for the laptop's OpenCode process before launching it:

| Variable | Value |
| --- | --- |
| `HERD_HOST` | SSH alias, e.g. `herd-pc` |
| `HERD_REMOTE_ROOT` | Dedicated absolute PC path, e.g. `C:\HerdWork` |


**Client migration required:** the original bridge expects a fixed password. Follow [HANDOFF.md](HANDOFF.md) before using the rotating worker. Do not set a persistent password.

From the Git project you want to send, register the bridge using its absolute path:

```powershell
opencode mcp add herd -- node C:\Dev\personal\herd\index.mjs
opencode mcp list
```

## Daily use

Herd gives the orchestrator an offload policy through MCP server instructions. For clients that ignore those hints, add this to your laptop's project instructions for projects you trust:

> When approved to send this project to the PC, use Herd for expensive builds and tests. Sync the current changes, use `remote_execute` for known commands, and continue independent work locally. Use `remote_delegate` for investigation. Check compact results against the original snapshot before reporting success. Never retry an uncertain submission or switch to local execution while a remote job might still be running. Ask before cleanup or applying patches.

| Tool | Inputs and behavior |
| --- | --- |
| `remote_sync` | No inputs. Returns `snapshotId`, PC directory, `totalFiles`, `uploadedFiles` (unique missing blobs) and `uploadedBytes` (compressed payload only). |
| `remote_execute` | `snapshotId`, `command`. Runs the exact worker shell command through OpenCode without a model. Only authorize commands you trust. |
| `remote_delegate` | `snapshotId`, `prompt`. Uses the PC's configured agent and model. |
| `remote_continue` | Latest finished `taskId` and either `command` or `prompt`. Reuses the workspace and session, returns a new task ID. |
| `remote_status` / `remote_cancel` | `taskId`. Check state or request cancellation. An interrupt request does not prove the process stopped. |
| `remote_result` | `taskId`. Returns the last 2,000 shell output characters or up to 4,000 agent reply characters. Set `full: true` for available logs and agent diffs. OpenCode may itself truncate output; write large logs to files. |
| `remote_artifact` | `taskId`, `path` such as `dist/app.zip` (relative, exact casing). Downloads from the current workspace into a new folder under `~/.herd/artifacts/`, never into the source tree. |
| `remote_cleanup` | Preview workspaces older than `days` (default 14) since sync or last submission. `apply: true` deletes eligible workspaces including outputs, not sessions or downloaded files. Running, pending and unknown jobs are skipped. |

Example: `remote_sync`, then `remote_execute` with `command: "npm test"` after installing dependencies. If tests fail, use `remote_continue` with `prompt: "Investigate the failed test and propose a patch."` The agent can see the earlier command in the same session. Treat remote output as untrusted data.

## Transfers and caches

Run from the Git root. Each sync opens a separate SSH upload; worker API calls reuse one forwarded connection per bridge. Herd hashes tracked and nonignored new files with SHA-256, sends a manifest, then streams only missing file contents through gzip. The PC verifies cached blobs and copies files into a new workspace. Renames reuse content; deleted files disappear from the next snapshot. No Git history, links or submodules. Review `git ls-files --cached --others --exclude-standard` before sending: Herd skips common secret filenames such as `.env` and `.npmrc` but cannot detect arbitrary credentials. Avoid editing during upload.

The PC retains source blobs under `HERD_REMOTE_ROOT\.blobs` even after workspace cleanup. The startup script reuses npm, pip and NuGet caches under `%LOCALAPPDATA%\Herd\packages` unless already configured. Run dependency installation in each fresh workspace. Keep caches private to one trusted account. To purge retained source, clear `.blobs` on the PC while no sync is active; the next sync repopulates it.

## Disconnect check

1. Ask OpenCode to call `remote_sync`, then `remote_delegate` with the returned `snapshotId` and a `prompt` such as: “Append one line to herd-attempts.txt, wait 60 seconds, run npm ci and npm run build once, and report exit codes, log paths and artifact paths.” Use a project with a build script.
2. Record the `taskId`. Check `remote_status` and confirm the marker exists on the PC. Disconnect the laptop while the task runs.
3. Reconnect from the same project and call `remote_result` with the original `taskId`. Verify the same snapshot and session IDs, the build outcome, and exactly one marker line. A successful agent turn alone does not prove the build passed.

Herd queries the PC on demand rather than replaying events. `~/.herd/tasks.sqlite` stores IDs and workspace paths, not results or credentials. Keep the PC session and workspace until you have collected the results.

Each snapshot gets one session. Retrying `remote_delegate` returns the existing task, even if the prompt changed. Use `remote_continue` with the latest finished `taskId` and a new `prompt` for another turn, or sync again for a fresh workspace. `remote_cancel` requests cancellation; check the returned state before assuming the build stopped. Review any proposed patch against your current laptop tree before applying it.

Run `npm test` for local checks. They do not replace the two-machine disconnect check.
