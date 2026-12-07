![dsh-to-hyperv — Isolated Hyper-V Linux Sandbox Workbench for DeepSeek Harness](docs/assets/hero-banner.en.svg)

<div align="center">

[![version](https://img.shields.io/badge/version-0.1.0-D97757?style=flat-square)](package.json)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.3--alpha.4-B85C3E?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Node](https://img.shields.io/badge/node-%3E%3D24.9.0-2E6F65?style=flat-square)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Windows%20Hyper--V-3B6E8C?style=flat-square)](#dsh-version-requirements--upgrade-guide)
[![License: MIT](https://img.shields.io/badge/license-MIT-57524C?style=flat-square)](LICENSE)

[简体中文](README.md) · **English**

[Why dsh-to-hyperv](#why-dsh-to-hyperv) · [Architecture](#architecture) · [Interface Preview](#interface-preview) · [DSH Version & Upgrade](#dsh-version-requirements--upgrade-guide) · [Quick Start & VM Template](#quick-start--vm-template-deployment) · [Configuration](#configuration) · [Security Model](#security-model) · [Development](#development)

</div>

---

**`dsh-to-hyperv`** is an isolated Windows Hyper-V Generation 2 Linux sandbox execution environment, two-layer intelligent capability gateway, and color-coded three-tier management workbench for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) (current version: `v0.1.0`, GitHub: [https://github.com/chengyuchen1037/dsh-to-hyperV](https://github.com/chengyuchen1037/dsh-to-hyperV)). It confines workspace file I/O, shell commands, code search, VM-native plugins, standalone physical `Skill` / `MCP` copies, and multi-level subagents inside a hardware-isolated Linux VM kernel, providing per-`sessionId` exposure routing and native DSH `--dsw-*` Light and Dark theme alignment.

---

## Why `dsh-to-hyperv`

Direct host execution and lightweight folder ACLs struggle to combine a full Linux toolchain, dynamic per-conversation capability pruning, and strict LAN egress containment on Windows hosts. `dsh-to-hyperv` brings hardware-virtualized isolation directly into DSH's native workflow:

| Common Pain Point | Direct Host Execution / Shared-Kernel Sandbox | With `dsh-to-hyperv` |
| :--- | :--- | :--- |
| **Host filesystem & credential risk** | Commands share the Windows host kernel and user profile directories | Gen2 Linux VM hardware isolation; workspaces auto-mount over Go 1.24 `os.OpenRoot`-confined `9p2000.L` (`ro`, `rc`, `rw`) |
| **Cross-OS native binary conflicts** | Mapping Windows plugin directories into Linux breaks native addons | Copies standalone physical `Skill` / `MCP` snapshots into the VM upon creation (immune to later host deletions/edits); **zero host plugin mapping** with native in-VM plugin installation |
| **Global tool & schema token bloat** | Every session receives the entire global Skill and MCP catalog | Strictly isolated per-`sessionId` active surface and historical injection ledger; mid-turn `sandbox_router` dynamic mounting with SHA-256 `skill-catalog` digest deduplication |
| **LAN probing & host context leakage** | Scripts or host `web_fetch` can reach LAN routers, `127.0.0.1`, or leak Windows drive paths | `vsock:5005` controlled outbound proxy + post-DNS CIDR enforcement on `web_fetch`, logging raw blocked commands and guest process chains with zero host-path leakage |

---

## Architecture

![Architecture Flow](docs/assets/architecture-flow.en.svg)

See **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for the full four-layer design and official DSH host-seam isolation matrix. Host and guest communicate exclusively over 5 kernel-authenticated `AF_HYPERV` (`vsock`) channels:

| Channel | Service | Responsibility |
| :--- | :--- | :--- |
| `vsock:5001` | Official `daemon-1.js` | Wire protocol `1.0` binary frames for `read`, `write`, `edit`, `bash`, `glob`, `grep` |
| `vsock:5002` | `hv-fsd` (`9p2000.L`) | `os.OpenRoot`-confined workspace auto-mounts and tri-mode base mounts (`ro`, `rc`, `rw`) |
| `vsock:5003` | `hv-guest-agent` | `/proc/mounts` reconciliation, `/var/lib/dsh-hv/gateway/` standalone snapshot & native plugin installer, guest metrics |
| `vsock:5004` | `hv-cordis-host` | Lightweight guest gateway host running VM-native plugins and standalone `stdio` MCP servers |
| `vsock:5005` | `hv-egress-proxy` | Controlled direct outbound gateway, DNS relay, post-DNS CIDR blocklist enforcement, and raw-command audit capture |

### Core Modules

- **Native `--dsw-*` Theme & Three Color-Coded Management Windows (`Sandbox Management`)**
  - **`Global Environment & Runtime Control` (DeepSeek Blue)**: Features a **three-button Master Switch FSM (`Off` / `On` / `Retry`)** where `Retry` stays locked in normal operation and unlocks only on transition conflict. Confirming `On` or `Off` opens a **Live Mode-Switch Progress Modal** that audits **every non-archived active conversation** (skipping archived sessions, blocking in-flight turns, locking `turn > 0` boundaries, and stopping VMs cleanly without deleting disks or standalone snapshots). Paired with `Runtime Status` and `VM Connection Status` boards, storage directory browser, and CIDR blocklist CRUD.
  - **`Sandbox Instances & Intelligent Capability Gateway` (DSH Violet)**: Layer 1 seeds standalone physical `Skill` / `MCP` copies into `/var/lib/dsh-hv/gateway/` and provides an in-VM **DSH Plugin Market search & direct spec installer**; Layer 2 isolates **Current Active Exposure** and **Historical Injection Ledgers** strictly **per `sessionId`**, paired with an inline `◈ Capability Routing` composer capsule.
  - **`Runtime Telemetry & Security Audit` (DSH Emerald)**: `1h / 1d / 1w` active guest RAM, CPU, disk I/O, and network charts with hatched off/paused spans, `vsock:5001–5005` bridge health, and `Interception Audit` raw-command + guest process-chain inspection.
- **Multi-Agent Runtime Inheritance**: Propagates VM bindings and `/workspace/...` `cwd` translation seamlessly across `subagent`, `subagent_fork`, `workflow`, and `agent-team` children.

---

## Interface Preview

### Three-Color Workbench Overview (Uninitialized / Running / Dark Theme)

| Uninitialized Default (3-Button Master Switch + Runtime Board) | Running State (Awake VM Count + Capability Gateway Summary) |
| :---: | :---: |
| ![Uninitialized Control Center](docs/assets/screens/control-center-uninitialized.png) | ![Running Control Center](docs/assets/screens/control-center-light.png) |

| Native DSH `--dsw-*` Dark Theme | Live Master-Switch Mode-Transition & Active Session Audit Modal |
| :---: | :---: |
| ![Control Center Dark](docs/assets/screens/control-center-dark.png) | ![Mode Switch Progress Modal](docs/assets/screens/master-switch-progress.png) |

### Two-Layer Intelligent Capability Gateway & Native VM Plugin Market

| Per-`sessionId` Active Exposure & Historical Injection Ledger | Standalone VM Skill / MCP Library & Interception Audit |
| :---: | :---: |
| ![Per-Session Routing & Ledger](docs/assets/screens/extension-sync-light.png) | ![Standalone Gateway Library](docs/assets/screens/gateway-standalone-library.png) |

| Zero Host Plugin Mapping · Native Linux VM Plugin Market Installer | Custom Specs & Automatic Standalone Copy Creation Modal |
| :---: | :---: |
| ![VM Plugin Market Installer](docs/assets/screens/vm-plugin-market-light.png) | ![Custom Instance Modal](docs/assets/screens/custom-instance-modal.png) |

### Telemetry, Interception Audit & Live Sandbox Model Verification

| `1h / 1d / 1w` Resource Telemetry | Raw-Command & Guest Process-Chain Interception Modal |
| :---: | :---: |
| ![Telemetry Spans](docs/assets/screens/telemetry-spans-light.png) | ![Interception Audit](docs/assets/screens/interception-audit-light.png) |

| Live Sandbox Environment Check, `sandbox_router` Dynamic Standalone Unlock, Subagent Inheritance & LAN Blocking (`◈ Capability Routing` in Composer) |
| :---: |
| ![Live Sandbox Conversation](docs/assets/screens/conversation-vm-light.png) |

---

## DSH Version Requirements & Upgrade Guide

### 1. System & Version Requirements

| Component | Requirement | Notes |
| :--- | :--- | :--- |
| **DeepSeek Harness (`@deepseek-ai/dsh`)** | **`>= 0.2.3-alpha.4 < 0.3.0`** | Requires the `@deepseek-ai/dsh-environment` and `@deepseek-ai/dsh-tool-environment` execution environment APIs introduced in `0.2.3-alpha` (`0.2.2` and older are not compatible) |
| **Node.js** | `>= 24.9.0` | Uses built-in `node:sqlite` and Node 24 ESM module resolution |
| **Host OS** | Windows 10 / 11 Pro, Enterprise, Education, or Windows Server (`win32` x64) | Must have **Hyper-V** enabled (`Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All`) |
| **Go Toolchain (Optional)** | `>= 1.24` | **Only needed when compiling native binaries from source**; not required if downloading prebuilt Release binaries |

### 2. Checking & Upgrading Your DSH Installation

Before installing `dsh-to-hyperv`, check your active DSH and Node versions:

```powershell
dsh --version
node --version
```

If `dsh --version` reports `0.2.2` (e.g. `0.2.2-rc.5`), DSH's compatibility gate will block installation with `incompatible-version` (`engines.dsh: ">=0.2.3-alpha.4 <0.3.0"`). Upgrade DSH first:

#### A. Upgrade DSH CLI / Web (Global npm Install)

On npm, `0.2.3-alpha.4` is currently published under the **`alpha` dist-tag** (`latest` and `next` currently point to `0.2.2`). Install the `alpha` channel explicitly:

```powershell
# Upgrade global DSH CLI to 0.2.3-alpha+ (use @latest once 0.2.3 reaches stable)
npm install -g @deepseek-ai/dsh@alpha

# Confirm version >= 0.2.3-alpha.4
dsh --version
```

> **Tip — Isolating `$DSH_HOME` while testing Alpha**: Because `0.2.3-alpha` migrates `$DSH_HOME` session persistence schemas, if you want to preserve your `0.2.2` `~/.dsh` directory untouched for rollback, back up `~/.dsh` or point `DSH_HOME` to a dedicated folder before starting `dsh`:
>
> ```powershell
> $env:DSH_HOME = "$HOME\.dsh-alpha"
> dsh web
> ```

#### B. Upgrade DSH Desktop

Open DSH Desktop **Settings → About / Update Channel**, switch to the **Alpha / Preview channel**, and update to `>= 0.2.3-alpha.4` (or install the `>= 0.2.3-alpha.4` Desktop installer).

---

## Quick Start & VM Template Deployment

### 1. GitHub Release Deliverables

Each release on [GitHub Releases](https://github.com/chengyuchen1037/dsh-to-hyperV/releases) provides **3 companion deliverables**:

| Release Asset | Contents | Purpose |
| :--- | :--- | :--- |
| `dsh-to-hyperv-0.1.0.tgz` | Prebuilt DSH plugin bundle (`dist/index.js`, `dist/client.js`, `cordis.patch.yml`) | Offline / zero-build `dsh plugin add` installation (identical to the npm package) |
| `dsh-to-hyperv-runtime-win32-x64-0.1.0.zip` | Native Windows `DshToHypervHelper.exe`, `hv-fsd.exe`, and Linux `hv-guest-agent` (`-trimpath` builds) | Ready-to-run `AF_HYPERV` control plane and `9p2000.L` file gateway without needing Go installed |
| `dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst` | **Ubuntu 24.04 LTS Cloud Gen2 Base VM Template** (`tpl-ubuntu-2404-base/{manifest.json, root.vhdx}`, `~1.13 GiB` compressed / `3.51 GiB` extracted) | Pre-provisioned Gen2 Linux image with `linux-azure` kernel, Node 24, `daemon-1.js`, `hv-guest-agent`, `hv-cordis-host`, and systemd units |

### 2. Install the Plugin

#### Option 1: Install from npm (Recommended)

- **DSH Desktop**: Open **Plugins → Add plugin**, enter `dsh-to-hyperv`, and click install & enable.
- **DSH Web / CLI Profile**:

```powershell
# Install into a target dsh profile (e.g. web)
dsh plugin --profile web add dsh-to-hyperv
```

> Tip: Refresh open DSH Web tabs after installing so the browser loads the client module. `dsh plugin --profile web` targets only the `web` profile; use **Plugins → Add plugin** inside DSH Desktop for desktop profiles.

#### Option 2: Install Prebuilt Tarball from GitHub Releases (Offline / No Build Approval)

```powershell
dsh plugin --profile web add https://github.com/chengyuchen1037/dsh-to-hyperV/releases/download/v0.1.0/dsh-to-hyperv-0.1.0.tgz
```

#### Option 3: Build and Link from Source (Development)

```powershell
git clone https://github.com/chengyuchen1037/dsh-to-hyperV.git
cd dsh-to-hyperV
npm install && npm run build
node scripts/build-runtime.mjs

# Link into a target dsh profile (e.g. web)
dsh plugin --profile web add .
```

### 3. Deploy Native Runtime & Import the Ubuntu 24.04 VM Base Template

1. **Deploy native runtime binaries (`runtime/bin/`)**:
   - Download `dsh-to-hyperv-runtime-win32-x64-0.1.0.zip` from [GitHub Releases](https://github.com/chengyuchen1037/dsh-to-hyperV/releases) and extract it (set `DSH_HYPERV_RUNTIME_BIN` to that folder or extract directly into `runtime/bin/` inside the installed plugin).
   - Start `DshToHypervHelper.exe` as **Administrator** (listens on `\\.\pipe\dsh-to-hyperv-v1` with a current-user SID DACL).
2. **Initialize Runtime & enable Master Switch**:
   - Open **Sandbox Management (`沙箱管理`)** in the left sidebar, set your **VM Storage Directory** (`<storage-root>`) under `Global Environment & Runtime Control`, and click **Initialize (`初始化`)**.
   - Click **On (`开启`)** on the Master Switch to complete the non-archived conversation pre-flight check.
3. **Import the Ubuntu 24.04 Gen2 VM Base Template** (choose either method):
   - **Method A · One-line CLI extract & auto-discovery (Recommended)**: Use Windows 10/11 built-in `tar.exe` to extract `dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst` directly into `<storage-root>\templates`:
     ```powershell
     mkdir "<storage-root>\templates" -Force
     tar.exe -xf dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst -C "<storage-root>\templates"
     ```
     The workbench automatically detects `ubuntu-24.04-dsh-base`.
   - **Method B · In-app UI modal import**: Under **Global Environment & Runtime Control → VM Templates**, click **`+ Import Template` (`+ 导入模板`)**, choose local template archive (`.tar.zst / .zip / .vhdx / .dshvm`), paste the local path to `dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst`, and confirm.
4. **Create & boot a sandbox instance**: Under `Sandbox Instances & Intelligent Capability Gateway`, click **`+ Add Instance` (`+ 添加实例`)**, select `ubuntu-24.04-dsh-base` (standalone Skill/MCP snapshots copy automatically), and click **`Confirm Initialize & Start` (`确认初始化启动`)**.

### 4. Upgrading & Uninstalling `dsh-to-hyperv`

- **Upgrade the plugin**:
  - **From npm**:
    ```powershell
    dsh plugin --profile web add dsh-to-hyperv@latest
    ```
    Or click Update directly on the **Plugins** page in DSH Web / Desktop.
  - **From GitHub Release tarball**:
    ```powershell
    dsh plugin --profile web add https://github.com/chengyuchen1037/dsh-to-hyperV/releases/download/v<new-version>/dsh-to-hyperv-<new-version>.tgz
    ```
  - **Data & guest compatibility across upgrades**: Upgrading the plugin preserves all existing VM disks, templates, and standalone Skill/MCP snapshots under `<storage-root>`. Updated `hv-guest-agent` binaries hot-upgrade automatically over `vsock:5001` on VM start. When updating `runtime-win32-x64` binaries, switch the Master Switch to `Off` and stop `DshToHypervHelper.exe` before replacing the `.exe` files.
- **Uninstall**:
  ```powershell
  dsh plugin --profile web remove dsh-to-hyperv
  ```

---

## Configuration

Configure options under `id: dsh-to-hyperv` in your profile's `cordis.patch.yml`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `masterEnabled` | `boolean` | `false` | Whether the global Hyper-V sandbox switch starts enabled (requires initialized local Runtime) |
| `multiVmMode` | `boolean` | `false` | Enable multi-VM instance routing across conversations |
| `subnetCidr` | `string` | `'100.64.240.0/24'` | Default CIDR for the isolated Hyper-V internal vSwitch and NAT |
| `workRoot` | `string` | `'<DSH_HOME>/hyperv-data'` | Storage root for VM templates, differencing VHDXs, standalone gateway snapshots, and telemetry SQLite DB |

Example:

```yaml
- insert:
    - id: dsh-to-hyperv
      name: dsh-to-hyperv
      config:
        masterEnabled: false
        multiVmMode: false
        subnetCidr: '100.64.240.0/24'
```

---

## Security Model

`dsh-to-hyperv` treats all model-issued commands, subagent invocations, and outbound network destinations inside sandboxed sessions as untrusted (see **[SECURITY.md](SECURITY.md)** for the full threat model and disclosure policy):

| Surface | Enforcement Mechanism |
| :--- | :--- |
| **Authenticated Web Routes** | Every `/hyperv/api/*` HTTP and SSE endpoint enforces **fail-closed** DSH `ctx.connection.requestRejection(req)` verification (Host/Origin check + authenticated DSH owner credential), preventing cross-origin browser pages from calling plugin APIs |
| **Privileged Helper Pipe Boundary** | `DshToHypervHelper.exe` enforces a current-user SID-scoped Named Pipe DACL and restricts VM operations exclusively to `dsh-hv-`-prefixed VMs and the configured `workRoot` |
| **`os.OpenRoot` `9p2000.L` Containment** | `hv-fsd` confines every exported directory via Go 1.24 `os.OpenRoot` to block symlink and `..` traversal escapes; `rc` (read + create-only) mode protects pre-existing host files against modification or deletion via a persistent `created_set` WAL ledger |
| **Post-DNS CIDR Egress Gate** | Guest outbound connections pass through `vsock:5005` (`SO_ORIGINAL_DST` transparent proxy) while host-side `web_fetch` runs async DNS resolution + IP-level CIDR checks, blocking `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `169.254/16`, `127/8`, and custom CIDRs |
| **Zero Host-Context Leakage** | Nearest-scope overrides mask `harness:source`, `app:web-surface`, unmounted host `AGENTS.md`, and host-escape tools (`cordis_inspect`, `plugin_manager`, `session_*`, `terminal_*`, `pwsh`), keeping `.v4.jsonl.zstd` logs free of host paths |

---

## Development

Enable the pre-commit privacy and large-artifact scanner right after cloning (see [AGENT.md](AGENT.md) and [CONTRIBUTING.md](CONTRIBUTING.md)):

```sh
git config core.hooksPath .githooks
```

Common commands:

```sh
npm run check                  # Typecheck + unit/integration tests + host/client build + Prettier check + privacy scan
npm test                       # Run the Node test suite (test/**/*.test.ts)
npm run build                  # Build dist/index.js (host) and dist/client.js (browser module)
npm run assets                 # Regenerate bilingual SVG banners and architecture diagrams
node scripts/build-runtime.mjs # Cross-compile pure-Go Windows & Linux runtime binaries with -trimpath
```

### Directory Structure

```text
dsh-to-hyperV/
├── src/
│   ├── client/        # Native --dsw-* 3-tier workbench UI, session header status, and composer router capsule
│   ├── host/          # DSH host plugin entry, Master FSM, 2-layer capability gateway, tool router, sanitizer & web routes
│   └── shared/        # Zero-dependency shared types, constants, path sanitizers, and exposure set-algebra
├── runtime/
│   ├── win32-helper/  # Pure-Go elevated control plane (DshToHypervHelper) & os.OpenRoot 9P2000.L server (hv-fsd)
│   └── linux-guest/   # Pure-Go guest agent (hv-guest-agent), guest plugin host (hv-cordis-host) & systemd units
├── test/              # Lifecycle, path sanitizer, rc ledger, telemetry spans, capability gateway & HTTP auth tests
├── docs/              # Architecture guide, DSH plugin detail docs (DETAIL*.md), vector diagrams & redacted screenshots
├── locale/            # DSH plugin manager bilingual metadata (en.json / zh.json)
├── scripts/           # esbuild bundler, pure-Go runtime builder, SVG renderer, and repository privacy guard
├── icon.svg           # Vector plugin icon
├── screenshots.json   # Curated storefront screenshot manifest (8 images)
├── SECURITY.md        # Threat model, isolation boundaries, and private vulnerability reporting
├── AGENT.md           # Repository engineering and commit-hygiene guidelines
└── cordis.patch.yml   # DSH bundle configuration layer
```

---

## License

Released under the [MIT License](LICENSE).
