# AGENT.md — Repository & Development Guidelines

本文档定义 `dsh-to-hyperv` 仓库的版本、入库边界与工程规范。所有贡献者与自动化编码智能体在修改代码、编写文档或提交变更前须遵守以下约定。

---

## 1. 版本号规范

- 统一采用语义化版本（SemVer：`MAJOR.MINOR.PATCH`），当前公开基线版本为 `0.1.0`。
- 升级版本号时，同步更新以下位置并重新构建：
  - `package.json`
  - `CHANGELOG.md`
  - 运行 `npm run assets` 刷新 `docs/assets/hero-banner*.svg` 中的版本标识
  - 运行 `npm run build` 验证双端产物构建（`dist/index.js` 与 `dist/client.js`）
- 不在代码注释、测试用例、配置文件、图表、文档或提交说明中引入内部里程碑代号、设计决策编号、自定义验收编号、多智能体分工标记或临时试验后缀。

---

## 2. 严禁入库清单

以下内容在任何情况下均不得提交至 Git 仓库（含提交历史与提交说明）：

1. **开发过程与临时草稿**
   - 开发计划、任务拆解清单、立项设计草稿、阶段验收记录、临时验证脚本与目录（`.dev-notes/`、`scratch/`、`tmp/`）。
   - 提示词复述、开发约束说明、内部审阅往来记录或调试过程摘要。
2. **虚拟机大文件、运行数据与构建产物**
   - 虚拟机基底模板、差分盘、镜像与运行工作区：`.hyperv-data/`、`.local-dsh/`、`*.vhdx`、`*.avhdx`、`*.qcow2`、`*.img`、`*.iso`、`*.dshvm`、`*.sqlite`、`*.sqlite3`、`*.db`。
   - 原生编译产物与前端/服务端构建输出：`runtime/bin/`、`dist/`、`lib/`、`build/`、`coverage/`、`*.exe`、`*.dll`、`*.tgz`。
   - 会话日志、轨迹与未筛选的临时截图：`*.log`、`*.jsonl`、`*.zstd`、`sessions/`、`traces/`、`shots/`。
3. **本机环境与隐私信息**
   - 本机盘符路径、操作系统用户目录路径、测试宿主机或个人工作站绝对路径。
   - 本机用户名、主机名、测试集群节点名及私网网段 IPv4 地址（`10/8`、`172.16/12`、`192.168/16`）。
   - API Key、访问令牌、私钥证书及任意 `*.local` 本地配置文件（如 `.privacy-patterns.local`、`dsh.local.yml`）。
   - 入库文档中的实机或沙箱运行截图须对本机盘符路径、用户名、宿主机私网地址与访问令牌等敏感信息完整打码脱敏，且禁止提交未经脱敏的原始会话导出。

---

## 3. 文档与代码规范

- **直接克制的表达**：文档、注释与界面文案直接说明功能、配置与技术原理，避免过度防御性免责声明、冗余铺垫或与开发流程相关的元描述。
- **双语文档与插件详情页同步**：
  - 功能或配置调整时，同步维护 `README.md`（简体中文）、`README.en.md`（英文）、`docs/DETAIL.zh.md` 与 `docs/DETAIL.md`。
  - `docs/DETAIL.zh.md` 与 `docs/DETAIL.md` 由 `locale/*.json` 的 `meta.detail` 引用，面向 DSH 客户端插件详情页渲染，须保持纯 Markdown（不使用 `<p>`、`<img>`、`<picture>`、`<details>` 等原始 HTML 标签，也不使用页内 `#` 锚点链接）。
  - 涉及矢量横幅或架构图调整时，修改 `scripts/render-docs-assets.mjs` 并运行 `npm run assets` 重新生成。
- **模块边界**：
  - **共享层（`src/shared/`）**：保持纯 ESM 零外部依赖，不包含 DOM 或 Node 专属 API。
  - **宿主层（`src/host/`）**：通过标准 `EnvironmentTransport`、生命周期钩子与鉴权同源路由接入 DSH；在 `EnvironmentChannel.input` 上严禁调用 `setEncoding()`，避免破坏二进制分帧流；路径脱敏逻辑确保宿主路径不出现在模型请求中。
  - **客户端层（`src/client/`）**：运行时仅依赖宿主模块表提供的 `react`；样式统一使用 `hv_` 前缀隔离、继承 `--dsw-alias-*` 宿主主题变量并兼容深浅色与 `prefers-reduced-motion`。
  - **原生运行时（`runtime/win32-helper/` 与 `runtime/linux-guest/`）**：源码入库，编译出的二进制落盘于本地忽略目录 `runtime/bin/`；权限控制严格限定在工作根目录与 `dsh-hv-` 前缀虚拟机内。

---

## 4. 提交前检查

克隆仓库后先启用本地提交前隐私扫描钩子：

```sh
git config core.hooksPath .githooks
```

每次提交或推送前依次执行并通过以下检查：

```sh
npm run check          # TypeScript 类型检查 + 单元测试 + 双端构建 + 格式校验 + 全仓隐私与大文件扫描
git status --short     # 核对暂存与未跟踪文件，确认无本地目录或运行产物混入
```
