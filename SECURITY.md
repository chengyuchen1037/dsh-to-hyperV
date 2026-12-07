# Security Policy

## Supported versions

`dsh-to-hyperv` is currently on the `0.1.x` release line. Security fixes are applied to the latest commit on `main` and published in the next patch release.

## Reporting a vulnerability

Please **do not open a public issue** for a security vulnerability, sandbox escape, cross-origin route bypass, or sensitive reproduction case.

Use the repository's **GitHub private vulnerability reporting** feature (**Security → Report a vulnerability**):
`https://github.com/chengyuchen1037/dsh-to-hyperV/security/advisories/new`

Please include:

- the affected `dsh-to-hyperv` version/commit, Windows version, and `@deepseek-ai/dsh` version;
- minimal steps, tool call payload, or guest command sequence required to reproduce the issue;
- the expected security boundary versus observed behavior;
- diagnostic logs with all machine-local paths, usernames, IP addresses, and credentials removed.

We will acknowledge receipt as promptly as practical, investigate the boundary violation, and coordinate a patch and disclosure timeline with the reporter.

## Threat model & security boundaries

`dsh-to-hyperv` assumes that **commands, files, subagents, skills, plugins, and network requests executed by an LLM inside a sandboxed session are untrusted** (potentially erroneous or prompt-injected).

### 1. Hardware virtualization & `AF_HYPERV` transport

- Sandbox execution occurs inside a dedicated Windows Hyper-V Generation 2 Linux VM (`dsh-hv-*` naming boundary) with an isolated Linux kernel.
- Host-to-guest control and execution channels (`vsock:5001–5005`) run over kernel-authenticated `AF_HYPERV` VMBus sockets rather than exposed TCP ports on the host network stack.

### 2. Fail-closed DSH HTTP route authentication

- All `/hyperv/api/*` HTTP and SSE management endpoints registered on `ctx.webServer` enforce **fail-closed** `ctx.connection.requestRejection(req)` verification before parsing parameters or request bodies.
- If `ctx.connection.requestRejection` is unavailable (`!== 'function'`), routes immediately reject with `403 Forbidden`; unauthenticated or cross-origin requests from arbitrary browser tabs are rejected with the exact status returned by DSH's `Connection` service (`401` / `403`).

### 3. Privileged Windows helper containment

- `DshToHypervHelper.exe` listens on `\\.\pipe\dsh-to-hyperv-v1` with a Windows DACL restricted to the SID of the launching user (plus `SYSTEM` / `Administrators`).
- Helper commands validate VM names against the `dsh-hv-` prefix and confine disk/template operations to the configured `workRoot`.

### 4. `os.OpenRoot` `9p2000.L` filesystem gateway & `rc` ledger

- `hv-fsd.exe` exports mounted host workspaces and base directories using Go 1.24 `os.OpenRoot`, preventing symlink escapes and `..` path traversal outside the exported root.
- Tri-mode mount enforcement:
  - `ro` (Read-Only): blocks all creation, mutation, rename, and unlink operations.
  - `rc` (Read + Create-Only): allows creating and subsequently editing files created by the VM (tracked by file identity in a persistent `created_set` ledger), while rejecting modification, truncation, overwrite-rename, or deletion of pre-existing host files.
  - `rw` (Read-Write): permits full read/write within the confined workspace root.

### 5. Controlled outbound egress & DNS-rebind protection

- Offline VMs (`networkMode: 'offline'`) run with guest network egress disabled and host-side `web_fetch` / `web_search` blocked.
- Online VMs (`networkMode: 'online'`) route outbound TCP and DNS through `vsock:5005` (`hv-egress-proxy`), enforcing post-DNS IP checks against the configurable CIDR blocklist (blocking `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `127.0.0.0/8`, and custom CIDRs by default) and recording blocked raw commands + guest process chains in `Interception Audit`.
- Host-side `web_fetch` (`independent` DSH tool) is wrapped with asynchronous DNS resolution (`dns.lookup(..., { all: true })`) and verified against the same CIDR blocklist prior to execution to prevent SSRF or DNS-rebinding bypasses against LAN routers and loopback services.

### 6. Host-context & host-tool isolation

- Nearest-scope prompt overrides and `system-prompt/assemble` / `agent/pre-step` sanitizers strip host drive paths, usernames, `harness:source`, `app:web-surface`, `deployment:persona-prefix`, and unmounted host-global `AGENTS.md`.
- Host-escape tools (`cordis_inspect`, `plugin_manager`, `plugin_market`, `session_*`, `schedule_*`, `terminal_*`, `enter_worktree`, `present`, `document_*`, `pwsh`) are denied on Hyper-V sessions.
- Skills and MCP configurations are copied into standalone per-VM snapshots (`/var/lib/dsh-hv/gateway/`), and no Windows host plugin directories are mapped into the Linux VM.

### Important limitations

- Anything explicitly mounted into a VM (including the active DSH conversation workspace) is readable by the sandboxed model, and writable according to its configured mode (`ro`, `rc`, or `rw`). Do not open a conversation workspace directly on a directory containing live host secrets (`~/.ssh`, `~/.dsh/.credentials.yaml`, browser profiles).
- Removing default private-network rules from the CIDR blocklist in the UI intentionally permits online sandbox VMs to reach those subnets; keep RFC 1918, CGNAT (`100.64.0.0/10`), and link-local (`169.254.0.0/16`) rules enabled unless testing an isolated lab subnet you own.
- Hyper-V hypervisor, Linux kernel, and upstream DSH runtime vulnerabilities are outside this plugin's control; keep Windows security updates, guest images, and `@deepseek-ai/dsh` current.
