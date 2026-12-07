# Architecture Overview

`dsh-to-hyperv` (`v0.1.0`) isolates DeepSeek Harness workspace I/O, shell commands, subagents, standalone `Skill` / `MCP` snapshots, and VM-native plugins inside a Windows Hyper-V Generation 2 Linux VM while preserving the native DSH Web and Desktop interface.

![Architecture Flow](./assets/architecture-flow.en.svg)

## Two-Layer Intelligent Capability Gateway (`v0.1.0`)

1. **Layer 1 — Physical Standalone Snapshot Copy & Zero Host Plugin Mapping (`src/host/capability-gateway.ts` + `hv-guest-agent` `0.1.0`)**:
   - **Host-Decoupled Skill & MCP Seeding**: When a sandbox VM is created/initialized (`autoSeedOnInit: true`), host `Skill` directories (`SKILL.md` + scripts/resources, excluding `HOST_ONLY_INTERNAL_SKILLS`) are physically copied into `/var/lib/dsh-hv/gateway/skills/<name>/` inside the Linux VM (mirrored in `<workRoot>/vms/<vmId>/gateway-snapshot/`) and host MCP definitions are cloned into `/var/lib/dsh-hv/gateway/mcps.json`. Deleting or editing skills/MCPs on the Windows host never affects existing sandbox VMs.
   - **Zero Host Plugin Mapping**: No host plugin directories are ever mapped into the Linux VM. Plugins are installed natively inside `/var/lib/dsh-hv/gateway/plugins/` via `gateway.installPlugin` (DSH Plugin Market search / direct npm spec) or by Agent autonomous installation inside the VM (`gateway.scan`).
2. **Layer 2 — Per-`sessionId` Capability Router, `sandbox_router` Meta-Tool & Injection Ledger**:
   - **Set-Algebra Exposure Resolution (`src/shared/gateway-view.ts`)**: Computes each session's active capability surface `Active(session) = ((TemplateSurface ∪ manualAdded ∪ agentAdded) \ manualRemoved \ agentRemoved) ∩ VmStandaloneCatalog` strictly per `sessionId`.
   - **`sandbox_router` Dynamic Mid-Turn Mounting (`src/host/tool-router.ts`)**: Always exposed on Hyper-V sessions (hidden on local sessions), allowing sandbox Agents to inspect hidden capability groups (`list_catalog`, `inspect_group`) and dynamically mount/unmount Skills, MCPs, or VM plugins (`add`, `remove`, `switch_template`) between `Step k` and `Step k+1`.
   - **KV-Cache-Preserving `skill-catalog` Deduplication (`src/host/prompt-sanitizer.ts`)**: Rewrites `<available_skills>` strictly to the session's active exposed skills and updates `digest` to the canonical SHA-256 hash when changed, suppressing redundant duplicate `<system-reminder>` blocks across steps when exposure is unchanged.

## Official DSH Host-Plugin & Tool Isolation Matrix

| Official DSH Seam / Plugin | Default Host Risk | Sandbox Bridge Enforcement (`v0.1.0`) |
| :--- | :--- | :--- |
| `dsh-working-directory`, `dsh-sandbox-policy`, `dsh-agent-instructions` | Injects Windows workspace path (`<HostWorkspacePath>`), host sandbox ACL text, and unmounted `$DSH_HOME/AGENTS.md` | Nearest-scope `agent.ctx.systemPrompt` override + outermost `agent/pre-step` filter rewrites mounted paths to `/workspace/ws-*` and drops unmounted host-global `AGENTS.md` |
| `harness:source`, `app:web-surface`, `deployment:persona-prefix` (`cordis` preset) | Injects DSH implementation checkout path (`<HostCheckoutPath>`) and local Web GUI URL (`http://127.0.0.1:...`) into `runtime-context` | Stripped at both `agent.ctx.systemPrompt` nearest scope and `system-prompt/assemble` / `agent/pre-step` |
| `dsh-skill`, `dsh-skill-filesystem`, `dsh-tool-skill` | Injects host skill directories and exposes Windows-only internal skills (`diagnose-windows-sandbox-acl`, `dsh-doc`, etc.) | `skill-bridge.ts` serves skills exclusively from the VM's standalone snapshot (`/var/lib/dsh-hv/gateway/skills/<name>`), filters per `sessionId` active surface, records `skill-load` ledger entries, and shadows unexposed/host-only skills with `modelInvocable: false` |
| `dsh-tool-web-fetch`, `dsh-tool-web-search` | `web_fetch` runs in host Node process (`independent`), bypassing guest `vsock:5005` to reach LAN routers or `127.0.0.1` | Denied completely on `offline` VMs; enforced via async DNS resolution + CIDR blocklist gate (`inspectWebFetchTargetAgainstBlocklist`) in `tools/pre-execute` & `tools.guard` with full `拦截审计` logging |
| `cordis_inspect`, `plugin_manager`, `plugin_market`, `session_*`, `schedule_*`, `terminal_*`, `enter_worktree`, `present`, `document_*`, `pwsh` | Inspects or mutates host Cordis runtime, `$DSH_HOME` plugins, other host sessions, host terminals, or host cron jobs | Strictly denied on Hyper-V sessions via `agent.ctx.tools.restrict({ deny })`, `filterAndAdaptTools`, and `tools.guard` (`run_code` PTC automatically inherits restrictions) |

## Four-Layer Architecture

1. **Web Client (`src/client/`)**
   - Built on DSH's native `--dsw-alias-*` / `--dsw-static-*` Light & Dark design tokens (`body[data-ds-dark-theme]`) with three color-coded management tiers:
     - **`全局环境与运行总控` (DeepSeek Blue)**: Three-button Master Switch FSM (`关闭` / `开启` / `重试`) + Live Mode-Switch Progress Modal (`✓ 目前：xxx已完成`) auditing non-archived sessions, `Runtime 状态` & `虚拟机连接状态` boards, storage `浏览 / 应用`, CIDR blocklist CRUD, and VM template management.
     - **`沙箱实例与智能能力网关` (DSH Violet)**: Top instance selector, immutable hardware & network spec bar, two-stage initialization gate, and 4 gateway sub-pages (`按对话路由与注入审计`, `实例独立能力库`, `沙箱插件市场与自安装`, `工作区与基础目录映射`).
     - **`运行观测与安全审计` (DSH Emerald)**: Top instance selector with `资源监控` (`1h / 1d / 1w`), `桥梁状态` (`vsock:5001–5005` & `/proc/mounts`), and `拦截审计` raw-command inspection modals.
   - Integrates into the Conversation view (`conversation.hero.options`, `conversation.session.header.actions`, `conversation.input.dock`, and `conversation.input.left` Portal `ComposerRouterCapsule`).

2. **DSH Host Plugin (`src/host/`)**
   - **`backend.ts`**: Manages VM lifecycle, the 4-state Master Switch FSM (`off | switching | on | error`) with one-by-one non-archived session pre-flight auditing (`auditNonArchivedSessionsForMasterTransition`), standalone gateway seeding, and DSH Plugin Market queries.
   - **`capability-gateway.ts` & `skill-bridge.ts` & `tool-router.ts`**: Implements standalone snapshot storage, per-`sessionId` exposure algebra & historical injection ledger, `sandbox_router`, `bash`/`pwsh` per-session swap, and `/workspace/...` `cwd` translation across nested subagents.
   - **`prompt-sanitizer.ts` & `lifecycle-hooks.ts`**: Enforces zero host-path leakage, workspace auto-mounting (`/workspace/ws-<slug>-<hash6>`), recursive multi-agent inheritance, and on-demand VM wake.
   - **`TelemetryService`**: Persists `5s`, `1m`, and `15m` guest active metrics, `vm_power_spans`, and `vm_interception_audit` records in `node:sqlite`.

3. **Native Windows Runtime (`runtime/win32-helper/`)**
   - **`DshToHypervHelper`**: Pure-Go Windows service over SID-restricted Named Pipe (`\\.\pipe\dsh-to-hyperv-v1`), managing `dsh-hv-*` VMs, `Resize-VHD` disk provisioning, `vsock:5005` controlled direct outbound TCP/DNS gateway + CIDR blocklist auditing, and `AF_HYPERV` bridges (`5001–5005`).
   - **`hv-fsd`**: Pure-Go `9p2000.L` user-space file server confined via Go 1.24 `os.OpenRoot` with dynamic `ro`, `rc` (`created_set` WAL ledger), and `rw` enforcement.

4. **Hyper-V Gen2 Linux Guest (`runtime/linux-guest/`)**
   - **`vsock:5001` (`daemon-1.js`)**: Official DSH protocol `1.0` execution daemon.
   - **`vsock:5002` (9p VFS)**: Linux `9p2000.L` workspace & base mounts under `/workspace/*`.
   - **`vsock:5003` (`hv-guest-agent` `0.1.0`)**: Reconciles `/proc/mounts`, manages `/var/lib/dsh-hv/gateway/{skills,mcps.json,plugins}`, runs isolated `npm install` for sandbox plugins, samples active metrics, and enforces transparent `SO_ORIGINAL_DST` CIDR interception with process-chain attribution.
   - **`vsock:5004` (`hv-cordis-host.mjs`)**: Guest plugin & standalone MCP host.
   - **`vsock:5005` (`hv-egress-proxy`)**: Controlled outbound TCP & UDP DNS tunnel.
