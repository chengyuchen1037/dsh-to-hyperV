![dsh-to-hyperv — DeepSeek Harness × Windows Hyper-V 全隔离 Linux 沙箱工作台](assets/hero-banner.svg)

**沙箱管理 (`dsh-to-hyperv`)** 是面向 DeepSeek Harness (`>= 0.2.3-alpha.4`) 的 Windows Hyper-V Gen2 Linux 硬件级隔离执行环境、双层智能能力网关与三色分层管理工作台插件（当前版本：`v0.1.0`）。启用后，会话工作区读写、Shell 命令、代码检索、沙箱原生插件、物理独立 `Skill` / `MCP` 副本以及多层级子智能体均完整运行在独立 Linux 虚拟机内核中，按单个会话 ID 精准调控能力暴露面与注入流水，并对齐 DSH 原生 `--dsw-*` 亮/暗色视觉体系。

- **GitHub 项目主页**：https://github.com/chengyuchen1037/dsh-to-hyperV
- **Release 交付包下载（含 Ubuntu 24.04 Gen2 VM 基底模板、Windows 原生运行时与离线插件包）**：https://github.com/chengyuchen1037/dsh-to-hyperV/releases

## 为什么使用 `dsh-to-hyperv`

| 常见场景痛点 | 传统宿主机直跑 / 共享进程沙箱 | 开启 `dsh-to-hyperv` 后 |
| :--- | :--- | :--- |
| **宿主文件系统与凭据暴露风险** | 命令与脚本与宿主共享内核与用户目录，误操作或提示词注入易触及宿主私密文件 | Gen2 Linux VM 硬件虚拟化隔离，仅经 `os.OpenRoot` 单根受限 `9p2000.L` 按会话自动挂载工作区（支持只读 / 仅允许新增 / 完全读写） |
| **Windows 与 Linux 工具链二进制冲突** | 宿主 Windows 插件或原生模块直接映射入 Linux 容器会导致二进制加载失败 | 创建实例时物理复制独立 `Skill` / `MCP` 快照（与宿主后续增删彻底解耦），零宿主插件映射，插件均在 Linux VM 内原生直装 |
| **全量挂载工具导致上下文冗余** | 所有会话共享同一套全局 Skill 与 MCP，消耗大量前缀 Schema Token | 按 `sessionId` 独立维护能力暴露面与历史注入账本，内置 `sandbox_router` 元工具按需动态挂载并保持 `skill-catalog` SHA-256 摘要稳定 |
| **内网探测与宿主上下文信息泄露** | 模型或 `web_fetch` 可探测局域网路由器、`127.0.0.1` 服务或读取宿主盘符路径 | `vsock:5005` 受控出网网关 + `web_fetch` 异步 DNS 解析后 CIDR 强阻断，实时记录被拦截原始指令与客体进程调用链，零宿主路径入模 |

## 系统架构与五通道通信

![dsh-to-hyperv 四层架构与 AF_HYPERV 五通道通信](assets/architecture-flow.svg)

- **`全局环境与运行总控`（品牌蓝）**：置顶**关闭 / 开启 / 重试**三按钮状态机总开关，切换时弹出实时进度窗逐一排查全部非归档活跃对话（关闭时安全停机并完整保留磁盘与独立能力副本）；配套 `Runtime 状态` 与 `虚拟机连接状态` 双看板、存储目录浏览及出网屏蔽网段管理。
- **`沙箱实例与智能能力网关`（网关紫）**：管理沙箱实例独立 `Skill` / `MCP` 物理副本库、内置 DSH 插件市场搜索与 Linux VM 原生直装、按 `sessionId` 隔离的实时暴露面调控、历史注入流水审计及输入栏 `◈ 能力路由` 快捷胶囊。
- **`运行观测与安全审计`（观测绿）**：分栏展示 `1h / 1d / 1w` Guest 活跃内存、CPU、磁盘与网络吞吐曲线、`vsock:5001–5005` 五通道健康度与 `/proc/mounts` 对账，以及含原始指令与进程链的 `拦截审计`。

## 界面预览

![沙箱管理运行总览](assets/screens/control-center-light.png)

![原生 DSH 深色模式总览](assets/screens/control-center-dark.png)

![总开关模式切换与非归档对话逐一排查进度](assets/screens/master-switch-progress.png)

![按单个对话 ID 隔离的能力暴露调控与历史注入流水](assets/screens/extension-sync-light.png)

![实例物理独立能力副本库与拦截审计](assets/screens/gateway-standalone-library.png)

![零宿主插件映射与沙箱 VM 原生插件市场安装](assets/screens/vm-plugin-market-light.png)

![拦截审计与被拦截原指令详情](assets/screens/interception-audit-light.png)

![实机沙箱模型核验与能力路由胶囊](assets/screens/conversation-vm-light.png)

## DSH 版本要求与升级指南

本插件依赖 `@deepseek-ai/dsh-environment` 与 `@deepseek-ai/dsh-tool-environment` 执行环境注册协议，**要求 `@deepseek-ai/dsh >= 0.2.3-alpha.4 < 0.3.0` 且 Node.js `>= 24.9.0`**（Windows 10/11 Pro 及以上并开启 Hyper-V）。

1. **检查当前版本**：运行 `dsh --version` 与 `node --version`。若显示 `0.2.2`（如 `0.2.2-rc.5`），说明当前仍处于旧版通道，安装本插件时会被 DSH 版本兼容性检查拦截。
2. **升级 DSH CLI / Web 至 `0.2.3-alpha.4+`**：
   - 当前 npm 上 `0.2.3-alpha.4` 发布在 `alpha` 标签下（`latest` / `next` 仍为 `0.2.2` 系列），请执行：
     `npm install -g @deepseek-ai/dsh@alpha`（待 `0.2.3` 正式版发布后可直接执行 `npm install -g @deepseek-ai/dsh@latest`）。
   - 若希望保留原 `0.2.2` 会话目录互不干扰，启动前可指定独立数据目录（如 PowerShell：`$env:DSH_HOME = "$HOME\.dsh-alpha"; dsh web`）。
3. **升级 DSH Desktop**：在客户端设置中切换至 Alpha / 预览更新通道并升级至 `>= 0.2.3-alpha.4`。
4. **升级本插件**：执行 `dsh plugin --profile web add dsh-to-hyperv@latest`（或在客户端「插件」页点击更新）；已有沙箱虚拟机磁盘与独立 Skill/MCP 副本在升级期间自动保留。

## VM 基底模板与原生运行时部署

由于 Git 与 npm 注册表不托管 GB 级虚拟机镜像，请从 [GitHub Releases](https://github.com/chengyuchen1037/dsh-to-hyperV/releases) 下载对应版本的两项配套交付包：

1. **原生运行时包**（`dsh-to-hyperv-runtime-win32-x64-0.1.0.zip`）：解压至插件目录 `runtime/bin/`（或设置环境变量 `DSH_HYPERV_RUNTIME_BIN` 指向解压目录），并以管理员权限启动 `DshToHypervHelper.exe`。
2. **Ubuntu 24.04 Gen2 VM 基底模板包**（`dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst`，内置 `daemon-1.js`、`hv-guest-agent`、`hv-cordis-host` 与 Node 24）：
   - **方式 A（命令行一键解压自动发现）**：使用 Windows 10/11 自带 `tar.exe` 解压至沙箱存储目录下的 `templates` 子目录：`tar -xf dsh-to-hyperv-template-ubuntu-24.04-0.1.0.tar.zst -C <存储目录>/templates`。
   - **方式 B（界面直接导入）**：开启沙箱总开关后，在「**虚拟机模板 → + 导入模板**」选择「导入本地模板包」，直接填入本地下载的 `.tar.zst` 文件路径确认导入。

## 配置说明

可在 profile 的 `cordis.patch.yml` 的 `id: dsh-to-hyperv` 下调整以下配置项：

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `masterEnabled` | `boolean` | `false` | 启动时是否默认开启沙箱运行总开关（需先完成本地 Runtime 初始化） |
| `multiVmMode` | `boolean` | `false` | 是否启用多虚拟机实例并行分配模式 |
| `subnetCidr` | `string` | `'100.64.240.0/24'` | Hyper-V 隔离内部交换机与受控 NAT 默认网段 |
| `workRoot` | `string` | `'<DSH_HOME>/hyperv-data'` | 虚拟机模板、差分磁盘、独立能力快照与遥测数据库存储根目录 |

```yaml
- insert:
    - id: dsh-to-hyperv
      name: dsh-to-hyperv
      config:
        masterEnabled: false
        multiVmMode: false
        subnetCidr: '100.64.240.0/24'
```
