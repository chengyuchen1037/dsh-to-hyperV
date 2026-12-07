#!/usr/bin/env node
/**
 * Generates vector hero banners and architecture diagrams into `docs/assets/`.
 * Run via `npm run assets`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const outDir = resolve(root, 'docs/assets')
mkdirSync(outDir, { recursive: true })

function escXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function renderHeroBanner(lang) {
  const isZh = lang === 'zh'
  const title = 'dsh-to-hyperv'
  const subtitle = isZh
    ? 'DeepSeek Harness × Windows Hyper-V 全隔离 Linux 沙箱工作台'
    : 'Isolated Hyper-V Linux Sandbox Environment & Workbench for DeepSeek Harness'
  const pills = isZh
    ? [
        '双层智能能力网关 · 按会话路由',
        '物理独立副本 · 零宿主插件映射',
        '三态总开关 · 活跃会话逐一排查',
        '受控直连出站 + 网段阻断审计',
      ]
    : [
        '2-Layer Gateway · Session Router',
        'Standalone Copy · Zero Host Plugin',
        '3-State Switch · Session Pre-Flight',
        'Controlled Egress + CIDR Audit',
      ]

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1120 300" width="1120" height="300" role="img" aria-label="${escXml(title)}">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FAF9F6"/>
      <stop offset="100%" stop-color="#F1EDE5"/>
    </linearGradient>
    <linearGradient id="accentGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#D97757"/>
      <stop offset="100%" stop-color="#C46243"/>
    </linearGradient>
  </defs>
  <rect width="1120" height="300" rx="20" fill="url(#bgGrad)" stroke="#E8E4DC" stroke-width="2"/>
  <circle cx="960" cy="70" r="140" fill="#D97757" fill-opacity="0.06"/>
  <circle cx="1010" cy="240" r="110" fill="#2E7D5B" fill-opacity="0.06"/>

  <!-- Emblem -->
  <g transform="translate(56, 62)">
    <rect width="92" height="92" rx="22" fill="#FFFFFF" stroke="#E8E4DC" stroke-width="2"/>
    <path d="M46 18L72 33V63L46 78L20 63V33L46 18Z" fill="#D97757" fill-opacity="0.14" stroke="#D97757" stroke-width="3" stroke-linejoin="round"/>
    <path d="M46 18V48M46 48L72 33M46 48L20 33M46 48V78" stroke="#D97757" stroke-width="2.5" stroke-linecap="round"/>
    <circle cx="46" cy="48" r="5" fill="#D97757"/>
    <circle cx="72" cy="33" r="3.8" fill="#2E7D5B"/>
  </g>

  <!-- Title & Subtitle -->
  <text x="174" y="104" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="40" font-weight="750" fill="#1F1E1D">${escXml(title)}</text>
  <rect x="466" y="74" width="76" height="30" rx="15" fill="url(#accentGrad)"/>
  <text x="504" y="94" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Consolas,monospace" font-size="14" font-weight="600" fill="#FFFFFF">v${escXml(pkg.version)}</text>
  <text x="174" y="142" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="18" fill="#6B6660">${escXml(subtitle)}</text>

  <!-- Capability Pills -->
  ${pills
    .map((label, i) => {
      const x = 56 + i * 256
      return `<g transform="translate(${x}, 206)">
    <rect width="242" height="44" rx="12" fill="#FFFFFF" stroke="#E8E4DC" stroke-width="1.5"/>
    <circle cx="20" cy="22" r="5" fill="${i % 2 === 0 ? '#D97757' : '#2E7D5B'}"/>
    <text x="34" y="27" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="13.5" font-weight="600" fill="#1F1E1D">${escXml(label)}</text>
  </g>`
    })
    .join('\n  ')}
</svg>`
}

function renderArchitectureFlow(lang) {
  const isZh = lang === 'zh'
  const header = isZh
    ? 'dsh-to-hyperv 四层架构与 AF_HYPERV (vsock) 五通道通信'
    : 'dsh-to-hyperv Four-Layer Architecture & 5 AF_HYPERV (vsock) Channels'
  const c1 = isZh ? '1. DSH Web 客户端 (src/client)' : '1. DSH Web Client (src/client)'
  const c1Sub = isZh
    ? '原生 --dsw-* 三色分层窗口 (全局总控 / 智能能力网关 / 观测审计) · 按会话 ID 暴露与注入流水 · 拦截原指令详情'
    : 'Native --dsw-* 3-Color Windows (Global Control / Capability Gateway / Telemetry & Audit) · Per-Session Ledger'
  const c2 = isZh
    ? '2. DSH Host 插件与智能能力网关层 (Node 24 · DSH >= 0.2.3)'
    : '2. DSH Host Plugin & Capability Gateway Layer (Node 24 · DSH >= 0.2.3)'
  const c2Sub = isZh
    ? '非归档对话逐一排查 FSM · 物理独立 Skill/MCP 快照 · sandbox_router 动态路由 · 工作区自动挂载与零泄露'
    : 'Non-Archived Session Pre-Flight FSM · Standalone Skill/MCP Snapshot · sandbox_router · Zero Host Leak'
  const c3a = isZh ? 'DshToHypervHelper.exe (特权服务)' : 'DshToHypervHelper.exe (Privileged Service)'
  const c3aSub = isZh
    ? 'SID-ACL 管道 · 启停暂停 · vsock:5005 受控直连出站与网段阻断'
    : 'SID-ACL Pipe · Power · vsock:5005 Controlled Egress & CIDR Block'
  const c3b = isZh ? 'hv-fsd.exe (9P2000.L 文件网关)' : 'hv-fsd.exe (9P2000.L File Gateway)'
  const c3bSub = isZh
    ? 'os.OpenRoot 防逃逸 · 只读 / 读写 / 拷贝复写映射'
    : 'os.OpenRoot Confinement · Read-Only / Read-Write / Copy-on-Write'
  const c4 = isZh
    ? '4. Hyper-V Gen2 Linux 隔离虚拟机 (Ubuntu 24.04 LTS)'
    : '4. Hyper-V Gen2 Linux Isolated VM (Ubuntu 24.04 LTS)'
  const ports = isZh
    ? [
        ['vsock:5001', 'daemon-1.js', '内置文件 / bash / grep'],
        ['vsock:5002', '9p2000.L VFS', '/workspace 工作区与目录映射'],
        ['vsock:5003', 'hv-guest-agent', '热挂载对账 · 扩展扫描 · 指标'],
        ['vsock:5004', 'hv-cordis-host', 'VM 内插件与 stdio MCP'],
        ['vsock:5005', 'egress-proxy', '受控直连出站 · DNS · 拦截审计'],
      ]
    : [
        ['vsock:5001', 'daemon-1.js', 'Built-in fs / bash / grep'],
        ['vsock:5002', '9p2000.L VFS', '/workspace mounts & sync'],
        ['vsock:5003', 'hv-guest-agent', 'Mount reconcile · Scan · Metrics'],
        ['vsock:5004', 'hv-cordis-host', 'Guest plugins & stdio MCP'],
        ['vsock:5005', 'egress-proxy', 'Controlled egress & CIDR audit'],
      ]

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1120 520" width="1120" height="520" role="img" aria-label="${escXml(header)}">
  <rect width="1120" height="520" rx="18" fill="#FAF9F6" stroke="#E8E4DC" stroke-width="2"/>
  <text x="40" y="44" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="20" font-weight="700" fill="#1F1E1D">${escXml(header)}</text>

  <!-- Layer 1 -->
  <rect x="40" y="66" width="1040" height="70" rx="12" fill="#FFFFFF" stroke="#E8E4DC" stroke-width="1.6"/>
  <text x="64" y="96" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="15" font-weight="700" fill="#D97757">${escXml(c1)}</text>
  <text x="64" y="120" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="13" fill="#6B6660">${escXml(c1Sub)}</text>

  <line x1="560" y1="136" x2="560" y2="162" stroke="#D97757" stroke-width="2.2" stroke-dasharray="4 3"/>

  <!-- Layer 2 -->
  <rect x="40" y="162" width="1040" height="74" rx="12" fill="#FFFFFF" stroke="#D97757" stroke-width="1.6"/>
  <text x="64" y="192" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="15" font-weight="700" fill="#1F1E1D">${escXml(c2)}</text>
  <text x="64" y="216" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="13" fill="#6B6660">${escXml(c2Sub)}</text>

  <line x1="300" y1="236" x2="300" y2="264" stroke="#6B6660" stroke-width="2"/>
  <line x1="820" y1="236" x2="820" y2="264" stroke="#2E7D5B" stroke-width="2"/>

  <!-- Layer 3 -->
  <rect x="40" y="264" width="504" height="72" rx="12" fill="#F3F1EC" stroke="#E8E4DC" stroke-width="1.5"/>
  <text x="64" y="294" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="14.5" font-weight="700" fill="#1F1E1D">${escXml(c3a)}</text>
  <text x="64" y="317" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="12.5" fill="#6B6660">${escXml(c3aSub)}</text>

  <rect x="576" y="264" width="504" height="72" rx="12" fill="#F3F1EC" stroke="#2E7D5B" stroke-width="1.5"/>
  <text x="600" y="294" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="14.5" font-weight="700" fill="#2E7D5B">${escXml(c3b)}</text>
  <text x="600" y="317" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="12.5" fill="#6B6660">${escXml(c3bSub)}</text>

  <!-- Layer 4: Guest VM + 5 vsock ports -->
  <rect x="40" y="366" width="1040" height="122" rx="14" fill="#FFFFFF" stroke="#2E7D5B" stroke-width="2"/>
  <text x="64" y="396" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="15" font-weight="700" fill="#2E7D5B">${escXml(c4)}</text>
  ${ports
    .map(([port, svc, desc], idx) => {
      const x = 58 + idx * 201
      return `<g transform="translate(${x}, 410)">
    <rect width="191" height="62" rx="9" fill="#FAF9F6" stroke="#E8E4DC" stroke-width="1.3"/>
    <text x="10" y="22" font-family="ui-monospace,SFMono-Regular,Consolas,monospace" font-size="11.2" font-weight="700" fill="#D97757">${escXml(port)} · ${escXml(svc)}</text>
    <text x="10" y="44" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="11.2" fill="#6B6660">${escXml(desc)}</text>
  </g>`
    })
    .join('\n  ')}
</svg>`
}

writeFileSync(resolve(outDir, 'hero-banner.svg'), renderHeroBanner('zh'), 'utf8')
writeFileSync(resolve(outDir, 'hero-banner.en.svg'), renderHeroBanner('en'), 'utf8')
writeFileSync(resolve(outDir, 'architecture-flow.svg'), renderArchitectureFlow('zh'), 'utf8')
writeFileSync(resolve(outDir, 'architecture-flow.en.svg'), renderArchitectureFlow('en'), 'utf8')
console.log('Generated SVG assets in docs/assets/.')
