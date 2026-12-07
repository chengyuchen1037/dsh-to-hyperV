![dsh-to-hyperv — Isolated Hyper-V Linux Sandbox Workbench for DeepSeek Harness](assets/hero-banner.en.svg)

**Sandbox Manager (`dsh-to-hyperv`)** provides a hardware-isolated Windows Hyper-V Generation 2 Linux execution environment, two-layer intelligent capability gateway, and color-coded three-tier management workbench for DeepSeek Harness (`>= 0.2.3-alpha.4`, current version: `v0.1.0`). It confines workspace file I/O, shell commands, code search, VM-native plugins, standalone physical `Skill` / `MCP` copies, and multi-level subagents inside an isolated Linux VM kernel with strict per-`sessionId` capability routing and native DSH `--dsw-*` Light and Dark theme alignment.

- **GitHub Repository**: https://github.com/chengyuchen1037/dsh-to-hyperV
- **Release Deliverables (Ubuntu 24.04 Gen2 VM Base Template, Windows Native Runtime & Prebuilt Tarball)**: https://github.com/chengyuchen1037/dsh-to-hyperV/releases

## Why `dsh-to-hyperv`

| Common Pain Point | Host Execution / Shared-Kernel Sandbox | With `dsh-to-hyperv` |
| :--- | :--- | :--- |
| **Host filesystem & credential exposure** | Shell commands share the host OS kernel and user profile directories | Hardware-isolated Gen2 Linux VM; workspaces auto-mount via `os.OpenRoot`-confined `9p2000.L` (`ro`, `rc`, `rw`) |
| **Cross-OS native binary conflicts** | Mapping Windows host plugin folders into Linux breaks native addons | Copies standalone physical `Skill` / `MCP` snapshots into the VM on creation (100% decoupled from later host edits) and installs plugins natively inside Linux |
| **Global tool & schema token bloat** | Every conversation inherits the full global Skill and MCP surface | Per-`sessionId` active exposure and injection ledger with mid-turn `sandbox_router` dynamic mounting and SHA-256 `skill-catalog` digest deduplication |
| **LAN probing & host context leakage** | Commands or `web_fetch` can probe LAN routers, `127.0.0.1`, or leak host drive paths | `vsock:5005` controlled outbound proxy + post-DNS CIDR enforcement on `web_fetch`, capturing raw blocked commands and guest process chains with zero host-path leakage |

## Architecture & Five `AF_HYPERV` Channels

![dsh-to-hyperv Four-Layer Architecture & 5 AF_HYPERV Channels](assets/architecture-flow.en.svg)

- **`Global Environment & Runtime Control` (DeepSeek Blue)**: Three-button Master Switch FSM (`Off` / `On` / `Retry`) with a live Mode-Switch Progress Modal that audits every non-archived active conversation before switching (stopping VMs cleanly without deleting disks or standalone snapshots). Includes `Runtime Status` and `VM Connection Status` boards, storage directory browser, and CIDR blocklist CRUD.
- **`Sandbox Instances & Intelligent Capability Gateway` (DSH Violet)**: Standalone VM `Skill` / `MCP` snapshot library, built-in DSH Plugin Market search and direct Linux VM installer, per-`sessionId` active exposure controls and historical injection ledger, plus an inline `◈ Capability Routing` composer capsule.
- **`Runtime Telemetry & Security Audit` (DSH Emerald)**: `1h / 1d / 1w` active guest RAM, CPU, disk, and network telemetry, `vsock:5001–5005` and `/proc/mounts` bridge health, and `Interception Audit` raw-command + guest process-chain inspection.

## Interface Preview

![Sandbox Management Overview](assets/screens/control-center-light.png)

![Native DSH Dark Theme Overview](assets/screens/control-center-dark.png)

![Master Switch Mode Transition and Active Session Pre-Flight Modal](assets/screens/master-switch-progress.png)

![Per-Session Capability Router and Historical Injection Ledger](assets/screens/extension-sync-light.png)

![Standalone VM Capability Library and Interception Audit](assets/screens/gateway-standalone-library.png)

![Zero Host Plugin Mapping and Native VM Plugin Market Installer](assets/screens/vm-plugin-market-light.png)

![Interception Audit and Raw Command Inspection](assets/screens/interception-audit-light.png)

![Live Sandbox Model Verification and Composer Capability Routing Capsule](assets/screens/conversation-vm-light.png)

## DSH Version Requirements & Upgrade Guide

`dsh-to-hyperv` builds on `@deepseek-ai/dsh-environment` and `@deepseek-ai/dsh-tool-environment`, requiring **`@deepseek-ai/dsh >= 0.2.3-alpha.4 < 0.3.0`** and **Node.js `>= 24.9.0`** on Windows 10/11 Pro+ or Windows Server (`win32` x64) with Hyper-V enabled.

1. **Check your installed DSH version**: Run `dsh --version` and `node --version`. If `dsh --version` prints `0.2.2` (such as `0.2.2-rc.5`), upgrade DSH before installing this plugin.
2. **Upgrade DSH CLI / Web to `0.2.3-alpha.4+`**:
   - On npm, `0.2.3-alpha.4` is currently published under the `alpha` dist-tag (`latest` and `next` still point to `0.2.2`). Upgrade via:
     `npm install -g @deepseek-ai/dsh@alpha` (once `0.2.3` is promoted to stable, use `npm install -g @deepseek-ai/dsh@latest`).
   - To keep an existing `0.2.2` home directory untouched while testing `alpha`, set a separate `DSH_HOME` before launching (PowerShell: `$env:DSH_HOME = "$HOME\.dsh-alpha"; dsh web`).
3. **Upgrade DSH Desktop**: Switch to the Alpha / Preview update channel in Desktop Settings and update to `>= 0.2.3-alpha.4`.
4. **Upgrade `dsh-to-hyperv`**: Run `dsh plugin --profile web add dsh-to-hyperv@latest` (or click Update on the **Plugins** page). Existing VM differencing disks and standalone Skill/MCP snapshots are preserved automatically across plugin upgrades.

## Deploying the VM Base Template & Native Runtime

Because npm and Git do not host multi-gigabyte VM images, download the companion deliverables from [GitHub Releases](https://github.com/chengyuchen1037/dsh-to-hyperV/releases):

1. **Windows Native Runtime (`dsh-to-hyperv-runtime-win32-x64-0.1.0.zip`)**: Extract into the plugin's `runtime/bin/` directory (or point `DSH_HYPERV_RUNTIME_BIN` to the extracted folder) and start `DshToHypervHelper.exe` as Administrator.
2. **Ubuntu 24.04 Gen2 VM Base Template (`dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst`)**: Preloaded with `daemon-1.js`, `hv-guest-agent`, `hv-cordis-host`, and Node 24.
   - **Option A (CLI one-step extract & auto-discovery)**: Extract into `<storage-root>/templates` using Windows 10/11 built-in `tar.exe`: `tar -xf dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst -C <storage-root>/templates`.
   - **Option B (In-app UI import)**: Turn on the Master Switch, open **VM Templates → `+ Import Template`**, select local template archive, and enter the path to the downloaded `.tar.zst` file.

## Configuration

Configure options under `id: dsh-to-hyperv` in your profile's `cordis.patch.yml`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `masterEnabled` | `boolean` | `false` | Whether the global Hyper-V sandbox switch starts enabled (requires initialized local Runtime) |
| `multiVmMode` | `boolean` | `false` | Enable multi-VM instance routing across conversations |
| `subnetCidr` | `string` | `'100.64.240.0/24'` | Default CIDR for the isolated Hyper-V internal vSwitch and NAT |
| `workRoot` | `string` | `'<DSH_HOME>/hyperv-data'` | Root directory for VM templates, differencing VHDXs, standalone gateway snapshots, and telemetry SQLite DB |

```yaml
- insert:
    - id: dsh-to-hyperv
      name: dsh-to-hyperv
      config:
        masterEnabled: false
        multiVmMode: false
        subnetCidr: '100.64.240.0/24'
```
