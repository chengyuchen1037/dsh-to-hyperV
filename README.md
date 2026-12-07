![dsh-to-hyperv — DeepSeek Harness × Windows Hyper-V 全隔离 Linux 沙箱工作台](docs/assets/hero-banner.svg)

<div align="center">

[![version](https://img.shields.io/badge/version-0.1.0-D97757?style=flat-square)](package.json)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.3--alpha.4-B85C3E?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Node](https://img.shields.io/badge/node-%3E%3D24.9.0-2E6F65?style=flat-square)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Windows%20Hyper--V-3B6E8C?style=flat-square)](#dsh-版本要求与升级教程)
[![License: MIT](https://img.shields.io/badge/license-MIT-57524C?style=flat-square)](LICENSE)

**简体中文** · [English](README.en.md)

[为什么使用](#为什么使用-dsh-to-hyperv) · [系统架构](#系统架构) · [界面预览](#界面预览) · [DSH 版本与升级](#dsh-版本要求与升级教程) · [快速开始与 VM 模板](#快速开始与-vm-模板部署) · [配置说明](#配置说明) · [安全模型](#安全模型) · [开发指南](#开发指南)

</div>

---

**`dsh-to-hyperv`** 是面向 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) 的 Windows Hyper-V Gen2 Linux 全隔离沙箱插件、双层智能能力网关与三色分层管理工作台（当前版本：`v0.1.0`，项目主页：[https://github.com/chengyuchen1037/dsh-to-hyperV](https://github.com/chengyuchen1037/dsh-to-hyperV)）。插件将会话工作区读写、Shell 命令、代码检索、沙箱原生插件、物理独立 `Skill` / `MCP` 副本以及多层级子智能体完整收容在硬件级隔离的 Linux 虚拟机内核中，按单个会话 ID 精准调控能力暴露面与注入账本，并全面继承 DSH 原生 `--dsw-*` 亮色与暗色视觉体系。

---

## 为什么使用 `dsh-to-hyperv`

宿主机直跑或轻量级目录 ACL 限制难以同时兼顾完整的 Linux 工具链生态、跨会话动态能力裁剪与内网横向探测阻断。`dsh-to-hyperv` 在 DSH 原生交互流内提供硬件虚拟化级隔离：

| 常见场景痛点 | 传统宿主机直跑 / 共享内核方案 | 开启 `dsh-to-hyperv` 后 |
| :--- | :--- | :--- |
| **宿主文件系统与凭据越界风险** | 命令与宿主共享操作系统内核与用户目录，误操作或提示词注入可能触及私密文件 | Gen2 Linux VM 硬件隔离，仅通过 Go 1.24 `os.OpenRoot` 受限 `9p2000.L` 自动挂载当前会话工作区（支持只读 / 仅允许新增 / 完全读写） |
| **Windows 与 Linux 原生依赖冲突** | 将 Windows 宿主插件目录直接映射进 Linux 环境会导致原生二进制模块加载失败 | 创建实例时物理复制独立 `Skill` / `MCP` 快照入 VM（与宿主后续增删改彻底解耦）；**零宿主插件映射**，插件均在 Linux VM 内原生安装 |
| **全局工具全量注入拖慢上下文** | 所有对话挂载相同的全局 Skill 与 MCP 列表，持续占用每步 Schema Token | 按 `sessionId` 独立维护实时暴露面与历史注入流水；内置 `sandbox_router` 元工具按需动态增减，并以 SHA-256 摘要去重稳定前缀 KV-Cache |
| **私网横向探测与宿主路径泄露** | 脚本或宿主 `web_fetch` 可访问局域网路由器、`127.0.0.1` 或在提示词中暴露宿主盘符路径 | `vsock:5005` 受控出网网关 + `web_fetch` 异步 DNS 解析后 CIDR 强阻断，完整记录被拦截原指令与客体进程链，模型可见记录零宿主路径泄露 |

---

## 系统架构

![架构总览](docs/assets/architecture-flow.svg)

完整架构与官方 DSH 插件隔离矩阵详见 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**。宿主与客体之间通过 5 条经内核认证的 `AF_HYPERV` (`vsock`) 通道通信：

| 通道 | 服务端 | 职责 |
| :--- | :--- | :--- |
| `vsock:5001` | 官方 `daemon-1.js` | 线协议 `1.0` 二进制帧流，执行内置 `read` / `write` / `edit` / `bash` / `glob` / `grep` |
| `vsock:5002` | `hv-fsd` (`9p2000.L`) | 单根 `os.OpenRoot` 会话工作区自动挂载与三态目录权限执行（`ro` 只读 / `rc` 仅允许新增 / `rw` 完全读写） |
| `vsock:5003` | `hv-guest-agent` | `/proc/mounts` 对账、`/var/lib/dsh-hv/gateway/` 独立副本写入与沙箱插件原生安装、客体活跃指标采集 |
| `vsock:5004` | `hv-cordis-host` | 虚拟机内轻量网关插件宿主，运行沙箱内原生插件与独立 `stdio` MCP 服务 |
| `vsock:5005` | `hv-egress-proxy` | 受控直连出站网关与 DNS 转发，执行解析后目标 IP 网段屏蔽校验并上报被拦截原始指令 |

### 核心模块设计

- **原生 `--dsw-*` 配色与三色分层管理工作台（侧栏 `沙箱管理`）**
  - **`全局环境与运行总控`（DeepSeek 品牌蓝）**：置顶**三按钮状态机总开关（`关闭` / `开启` / `重试`）**，正常态下锁定「重试」，点击切换确认后弹出**实时模式切换进度窗**，逐一排查全部**非归档活跃对话**（自动跳过已归档对话、拦截在途推理冲突、固化已运行会话环境边界、安全停机并保留磁盘与独立能力快照）后切入目标状态；配套 `Runtime 状态` 与 `虚拟机连接状态` 双看板、存储目录「浏览 / 应用」、网段屏蔽清单增删与模板引用保护。
  - **`沙箱实例与智能能力网关`（DSH 智能网关紫）**：第一层提供与宿主机物理隔离的 `Skill` / `MCP` 独立快照副本及内置 **DSH 插件市场搜索 / 包名直装**（安装至沙箱 `/var/lib/dsh-hv/gateway/plugins/`）；第二层支持按单个 `sessionId` 查看调控当前暴露面与历史注入流水，并在对话输入栏左侧挂载 `◈ 能力路由` 快捷胶囊。
  - **`运行观测与安全审计`（DSH 观测翡翠绿）**：拆分展示 `资源监控`（`1h / 1d / 1w` Guest 活跃内存、CPU、磁盘读写、网络吞吐与停机/休眠斜纹标注）、`桥梁状态`（五通道延迟与挂载对账）及 `拦截审计`（检视被阻断的原始指令与沙箱进程调用链）。
- **多智能体全链路继承**：无侵入兼容 `subagent`、`subagent_fork`、`workflow` 与 `agent-team` 自动继承父会话虚拟机绑定与 `/workspace/...` 工作目录转换。

---

## 界面预览

### 三色分层工作台总览（未初始化态 / 运行态 / 深色模式）

| 默认未初始化态（三态总开关 + Runtime 看板） | 已初始化运行态（唤醒计数 + 智能能力网关总览） |
| :---: | :---: |
| ![沙箱管理未初始化](docs/assets/screens/control-center-uninitialized.png) | ![沙箱管理运行态](docs/assets/screens/control-center-light.png) |

| 原生 DSH `--dsw-*` 深色模式对齐 | 总开关切换与非归档活跃对话逐一排查进度窗 |
| :---: | :---: |
| ![深色模式总览](docs/assets/screens/control-center-dark.png) | ![模式切换会话排查进度](docs/assets/screens/master-switch-progress.png) |

### 双层智能能力网关与沙箱原生插件市场

| 按单个 `sessionId` 隔离的暴露面调控与历史注入流水 | 实例物理独立 Skill / MCP 副本库与拦截审计同屏视图 |
| :---: | :---: |
| ![按对话路由与注入审计](docs/assets/screens/extension-sync-light.png) | ![实例独立能力库](docs/assets/screens/gateway-standalone-library.png) |

| 零宿主插件映射 · 沙箱 VM 插件市场搜索与原生直装 | 自定义规格与自动独立副本复制创建弹窗 |
| :---: | :---: |
| ![沙箱插件市场直装](docs/assets/screens/vm-plugin-market-light.png) | ![自定义硬件实例](docs/assets/screens/custom-instance-modal.png) |

### 运行观测、原指令拦截审计与实机模型对话核验

| 实时资源监控看板 | 拦截审计被阻断原始指令与进程调用链详情 |
| :---: | :---: |
| ![运行监控看板](docs/assets/screens/telemetry-spans-light.png) | ![原指令拦截审计](docs/assets/screens/interception-audit-light.png) |

| 真实模型沙箱环境、`sandbox_router` 动态解锁独立副本、子智能体继承与私网阻断实测（底部含 `◈ 能力路由` 胶囊） |
| :---: |
| ![实机沙箱对话核验](docs/assets/screens/conversation-vm-light.png) |

---

## DSH 版本要求与升级教程

### 1. 环境与版本要求

| 组件 | 版本要求 | 说明 |
| :--- | :--- | :--- |
| **DeepSeek Harness (`@deepseek-ai/dsh`)** | **`>= 0.2.3-alpha.4 < 0.3.0`** | 依赖 `0.2.3-alpha` 引入的 `@deepseek-ai/dsh-environment` 与 `@deepseek-ai/dsh-tool-environment` 执行环境协议（`0.2.2` 及更早版本不支持） |
| **Node.js** | `>= 24.9.0` | 宿主插件使用 `node:sqlite` 与 Node 24 ESM 解析器 |
| **操作系统** | Windows 10 / 11 Pro、Enterprise、Education 或 Windows Server（`win32` x64） | 需开启系统 **Hyper-V** 功能（`Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All`） |
| **Go 工具链（可选）** | `>= 1.24` | **仅从源码自行编译原生二进制时需要**；直接下载 GitHub Release 预编译包无需安装 Go |

### 2. 如何检查与升级 DSH 版本

安装插件前，请先在终端确认当前 DSH 与 Node 版本：

```powershell
dsh --version
node --version
```

如果 `dsh --version` 输出 `0.2.2` 系列（例如 `0.2.2-rc.5`），DSH 的插件兼容性门禁会拒绝挂载本插件并提示 `incompatible-version`（未满足 `engines.dsh: ">=0.2.3-alpha.4 <0.3.0"`）。请按以下方式升级 DSH：

#### A. 升级 DSH CLI / Web（npm 全局安装）

当前 npm 注册表上 `0.2.3-alpha.4` 发布在 **`alpha` 通道**（`latest` 与 `next` 标签目前仍指向 `0.2.2` 系列），请显式指定 `@alpha` 升级：

```powershell
# 升级全局 DSH CLI 至最新 0.2.3-alpha 通道（待 0.2.3 正式版转正后可改用 @latest）
npm install -g @deepseek-ai/dsh@alpha

# 验证版本已达 >= 0.2.3-alpha.4
dsh --version
```

> **多版本共存与数据目录隔离提示**：`0.2.3-alpha` 会升级 `$DSH_HOME` 下的会话持久化格式。若你希望保留原 `0.2.2` 稳定版的 `~/.dsh` 目录随时可回退，建议先备份 `~/.dsh`，或在启动 `0.2.3-alpha` 时指定独立的 `DSH_HOME`：
>
> ```powershell
> $env:DSH_HOME = "$HOME\.dsh-alpha"
> dsh web
> ```

#### B. 升级 DSH Desktop 客户端

打开 DSH Desktop **设置（Settings）→ 关于 / 更新通道**，切换至 **Alpha / 预览版通道** 并升级至 `>= 0.2.3-alpha.4`（或安装对应 `>= 0.2.3-alpha.4` 桌面端安装包）。

---

## 快速开始与 VM 模板部署

### 1. GitHub Release 交付物一览

每个版本的 [GitHub Releases](https://github.com/chengyuchen1037/dsh-to-hyperV/releases) 同步提供以下 **3 项完整交付包**：

| 交付文件名 | 内容说明 | 用途 |
| :--- | :--- | :--- |
| `dsh-to-hyperv-0.1.0.tgz` | 插件预构建组合包（含 `dist/index.js`、`dist/client.js` 与 `cordis.patch.yml`） | 离线或免 npm 镜像直接 `dsh plugin add` 安装（与公共 npm 发布包一致） |
| `dsh-to-hyperv-runtime-win32-x64-0.1.0.zip` | Windows 原生辅助程序 `DshToHypervHelper.exe`、`hv-fsd.exe` 与客体 `hv-guest-agent`（`-trimpath` 编译） | 免安装 Go 编译器，开箱提供 `AF_HYPERV` 控制面与 `9p2000.L` 文件网关 |
| `dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst` | **Ubuntu 24.04 LTS Cloud Gen2 基底虚拟机模板**（`tpl-ubuntu-2404-base/{manifest.json, root.vhdx}`，压缩后约 `1.13 GiB`，解压后 `3.51 GiB`） | 预置 Linux Azure Gen2 内核、Node 24、`daemon-1.js`、`hv-guest-agent`、`hv-cordis-host` 与 systemd 自启单元，开箱即创建沙箱实例 |

### 2. 安装插件

#### 方式一：通过 npm 安装（推荐）

- **DSH Desktop 客户端**：打开侧边栏 **插件 → 添加插件**，输入 `dsh-to-hyperv` 并点击安装启用。
- **DSH Web / CLI Profile**：

```powershell
# 安装到目标 dsh profile（如 web）
dsh plugin --profile web add dsh-to-hyperv
```

> 提示：安装完成后请刷新已打开的 DSH Web 页面以加载客户端工作台模块；`dsh plugin --profile web` 仅作用于 `web` profile，Desktop 端请通过应用内「插件 → 添加插件」安装。

#### 方式二：通过 GitHub Release 预构建包安装（离线 / 免构建）

```powershell
dsh plugin --profile web add https://github.com/chengyuchen1037/dsh-to-hyperV/releases/download/v0.1.0/dsh-to-hyperv-0.1.0.tgz
```

#### 方式三：从源码本地构建安装（开发与调试）

```powershell
git clone https://github.com/chengyuchen1037/dsh-to-hyperV.git
cd dsh-to-hyperV
npm install && npm run build
node scripts/build-runtime.mjs

# 链接安装到目标 dsh profile（如 web）
dsh plugin --profile web add .
```

### 3. 部署原生运行时与导入 VM 基底模板

1. **部署原生运行时（`runtime/bin/`）**：
   - 从 [GitHub Releases](https://github.com/chengyuchen1037/dsh-to-hyperV/releases) 下载 `dsh-to-hyperv-runtime-win32-x64-0.1.0.zip` 解压至任意本地目录（例如 `<runtime-dir>/bin`），设置系统/用户环境变量 `DSH_HYPERV_RUNTIME_BIN` 指向该目录（或直接解压至已安装插件目录的 `runtime/bin/` 下）。
   - 以**管理员权限**启动 `DshToHypervHelper.exe`（监听受当前用户 SID DACL 保护的命名管道 `\\.\pipe\dsh-to-hyperv-v1`）。
2. **初始化 Runtime 并开启沙箱总开关**：
   - 进入 DSH 左侧栏「**沙箱管理**」，在 **`全局环境与运行总控`** 设置好「虚拟机存储目录」（假设为 `<存储目录>`），点击「**初始化**」完成本地 Runtime 自检。
   - 点击总开关「**开启**」，等待非归档活跃对话预检完成后进入运行态。
3. **导入 Ubuntu 24.04 Gen2 VM 基底模板**（任选一种方式）：
   - **方式 A · 命令行一键解压自动识别（推荐）**：下载 `dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst` 后，使用 Windows 10/11 内置的 `tar.exe` 直接解压到 `<存储目录>\templates`：
     ```powershell
     mkdir "<存储目录>\templates" -Force
     tar.exe -xf dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst -C "<存储目录>\templates"
     ```
     刷新或重新扫描后，插件会自动识别出 `ubuntu-24.04-dsh-base` 模板。
   - **方式 B · 界面弹窗直接导入**：在「**全局环境与运行总控 → 虚拟机模板**」页签点击「**+ 导入模板**」，选择「导入本地模板包（`.tar.zst / .zip / .vhdx / .dshvm`）」，填入本地下载的 `dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst` 完整路径并点击「确认导入」，后台将自动解压并完成注册。
4. **创建并启动沙箱实例**：在 **`沙箱实例与智能能力网关`** 点击「**+ 添加实例**」，选择 `ubuntu-24.04-dsh-base` 模板创建实例（自动物理复制独立 Skill / MCP 快照），随后点击「**确认初始化启动**」即可在新建对话中使用。

### 4. 插件升级与卸载教程

- **升级 `dsh-to-hyperv` 插件**：
  - **npm 渠道升级**：
    ```powershell
    dsh plugin --profile web add dsh-to-hyperv@latest
    ```
    或在 DSH Web / Desktop「插件」页直接点击版本更新按钮。
  - **GitHub Release 离线包升级**：
    ```powershell
    dsh plugin --profile web add https://github.com/chengyuchen1037/dsh-to-hyperV/releases/download/v<新版本号>/dsh-to-hyperv-<新版本号>.tgz
    ```
  - **升级后的数据与客体兼容性**：升级插件不会删除 `<存储目录>` 下已有的虚拟机磁盘、模板或独立 Skill/MCP 快照；当新版包含客体守护升级时，实例启动期间会自动经 `vsock:5001` 热更新 `hv-guest-agent`。若新版本 Release 更新了 `runtime-win32-x64` 压缩包，请先在界面关闭沙箱总开关、停止 `DshToHypervHelper.exe`，替换二进制后再重新启动。
- **卸载插件**：
  ```powershell
  dsh plugin --profile web remove dsh-to-hyperv
  ```

---

## 配置说明

可在 profile 的 `cordis.patch.yml` 的 `id: dsh-to-hyperv` 下调整以下配置项：

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `masterEnabled` | `boolean` | `false` | 启动时是否默认开启 Hyper-V 沙箱总开关（需已完成本地 Runtime 初始化） |
| `multiVmMode` | `boolean` | `false` | 是否启用多虚拟机实例并行绑定模式 |
| `subnetCidr` | `string` | `'100.64.240.0/24'` | 隔离内部虚拟交换机与受控 NAT 使用的默认网段 |
| `workRoot` | `string` | `'<DSH_HOME>/hyperv-data'` | 虚拟机模板、差分磁盘、独立网关快照与遥测 SQLite 数据库存储目录 |

配置示例：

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

## 安全模型

`dsh-to-hyperv` 将沙箱内模型执行的任意命令、子智能体调用及网络目标视为不可信输入（完整威胁模型详见 **[SECURITY.md](SECURITY.md)**）：

| 防护面 | 安全机制 |
| :--- | :--- |
| **Web 管理路由鉴权** | 所有 `/hyperv/api/*` HTTP 与 SSE 路由强制通过 DSH `ctx.connection.requestRejection(req)` 故障闭合（fail-closed）校验（含 Host / Origin 同源保护与宿主会话凭据核验），防止浏览器中其他网页跨源调用 |
| **特权守护管道边界** | `DshToHypervHelper.exe` 采用当前用户 SID 限定的 Windows Named Pipe DACL，且严格限制仅可操作 `dsh-hv-` 前缀虚拟机与指定 `workRoot` 目录 |
| **工作区单根防逃逸** | `hv-fsd` 基于 Go 1.24 `os.OpenRoot` 构建用户态 `9p2000.L` 文件网关，阻断符号链接与 `..` 目录遍历逃逸；`rc`（仅允许新增）模式以持久化 `created_set` WAL 账本保护宿主机存量文件不可改删 |
| **受控出网与 DNS 防重绑** | 客体经 `vsock:5005` 出网网关与透明 `SO_ORIGINAL_DST` 拦截，宿主侧 `web_fetch` 同步执行异步 DNS 解析后 IP 级 CIDR 校验，阻断 `10/8`、`172.16/12`、`192.168/16`、`100.64/10`、`169.254/16`、`127/8` 及自定义屏蔽网段 |
| **宿主上下文零泄露** | 最近作用域屏蔽 `harness:source`、`app:web-surface`、未挂载宿主 `AGENTS.md` 以及 `cordis_inspect`、`plugin_manager`、`session_*`、`terminal_*`、`pwsh` 等宿主越界工具，确保 `.v4.jsonl.zstd` 会话记录零宿主路径泄露 |

---

## 开发指南

克隆仓库进行开发时，请先启用提交前隐私扫描钩子（详见 [AGENT.md](AGENT.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)）：

```sh
git config core.hooksPath .githooks
```

常用命令：

```sh
npm run check                  # TypeScript 类型检查 + 单元/集成测试 + 双端构建 + Prettier 格式检查 + 全仓隐私扫描
npm test                       # 运行全部 Node 测试套件（test/**/*.test.ts）
npm run build                  # 构建宿主产物 dist/index.js 与客户端产物 dist/client.js
npm run assets                 # 重新生成 docs/assets/ 下的双语矢量横幅与架构图
node scripts/build-runtime.mjs # 使用 -trimpath 交叉编译 Windows 与 Linux 原生纯 Go 运行时组件
```

### 目录结构

```text
dsh-to-hyperV/
├── src/
│   ├── client/        # 原生 --dsw-* 三色分层沙箱管理工作台、会话头部标签与输入栏能力路由胶囊
│   ├── host/          # DSH 宿主入口、状态机总控、双层能力网关、工具路由、提示词脱敏与鉴权 Web 路由
│   └── shared/        # 前后端共享类型、常量、路径净化与会话暴露面集合代数（零外部依赖）
├── runtime/
│   ├── win32-helper/  # 纯 Go 特权控制面 DshToHypervHelper 与单根受限 9P2000.L 文件服务 hv-fsd
│   └── linux-guest/   # 纯 Go 客体守护 hv-guest-agent、轻量网关宿主 hv-cordis-host 与 systemd 单元
├── test/              # 生命周期、路径脱敏、rc 账本、遥测区间、双层网关与 HTTP 鉴权回归测试
├── docs/              # 架构文档（ARCHITECTURE.md）、插件详情文档（DETAIL*.md）、矢量图与脱敏截图
├── locale/            # DSH 插件页中英双语展示元数据（en.json / zh.json）
├── scripts/           # esbuild 双端打包、Go 原生组件编译、SVG 资产渲染与全仓隐私扫描脚本
├── icon.svg           # 插件矢量图标
├── screenshots.json   # 插件市场详情页精选截图清单（8 张）
├── SECURITY.md        # 威胁模型、隔离边界与漏洞私密报告策略
├── AGENT.md           # 仓库开发与严禁入库规范
└── cordis.patch.yml   # DSH 组合包挂载配置层
```

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
