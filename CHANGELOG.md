# Changelog

All notable changes to `dsh-to-hyperv` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-07

### Added

- **Isolated Windows Hyper-V Gen2 Linux Sandbox & Five `AF_HYPERV` (`vsock:5001–5005`) Channels**:
  - Kernel-authenticated `AF_HYPERV` transport bridging official `daemon-1.js` (`5001`), pure-Go `os.OpenRoot`-confined `hv-fsd` `9p2000.L` workspace & tri-mode (`ro` / `rc` / `rw`) file gateway (`5002`), `hv-guest-agent` (`5003`), `hv-cordis-host` (`5004`), and `hv-egress-proxy` (`5005`).
  - Pure-Go elevated Windows control-plane service (`DshToHypervHelper.exe`) over a current-user SID-scoped Named Pipe (`\\.\pipe\dsh-to-hyperv-v1`) confined to `dsh-hv-*` VMs.
- **Two-Layer Intelligent Capability Gateway**:
  - **Layer 1 — Physical Standalone Snapshot Copies & Zero Host Plugin Mapping**: Copies host `Skill` directories and `MCP` configurations into standalone per-VM snapshots (`/var/lib/dsh-hv/gateway/`) on creation/initialization (100% immune to subsequent host edits or deletions), eliminates cross-OS Windows-to-Linux plugin folder mapping, and adds native Linux VM plugin installation via the built-in DSH Plugin Market search/installer or Agent self-install.
  - **Layer 2 — Per-`sessionId` Capability Router & `sandbox_router` Meta-Tool**: Prefix capability groups, built-in `Full Enabled` and `Minimal On-Demand` templates plus custom templates, inline `◈ Capability Routing` composer capsule (`conversation.input.left`), mid-turn dynamic mounting/unmounting with SHA-256 `skill-catalog` digest deduplication, and per-conversation active surface & historical injection ledger auditing.
- **Native `--dsw-*` Three-Tier Workbench & 3-Button Master Switch FSM**:
  - Color-coded management workbench aligned with DSH Light and Dark themes: `Global Environment & Runtime Control` (DeepSeek Blue), `Sandbox Instances & Intelligent Capability Gateway` (DSH Violet), and `Runtime Telemetry & Security Audit` (DSH Emerald).
  - Three-button Master Switch state machine (`Off` / `On` / `Retry`) with a live Mode-Switch Progress Modal auditing all non-archived active conversations before switching.
- **Multi-Agent Inheritance, Post-DNS CIDR Egress Enforcement & Zero Host-Context Leakage**:
  - Automatic VM binding and `/workspace/...` `cwd` translation across `subagent`, `subagent_fork`, `workflow`, and `agent-team` children.
  - Post-DNS CIDR blocklist enforcement across both guest `vsock:5005` traffic and host-side `web_fetch` calls, capturing blocked raw commands and guest process chains in `Interception Audit`.
  - Nearest-scope prompt sanitization, host-escape tool restrictions, and fail-closed `ctx.connection.requestRejection` authentication on all `/hyperv/api/*` HTTP and SSE routes.

[0.1.0]: https://github.com/chengyuchen1037/dsh-to-hyperV/releases/tag/v0.1.0
