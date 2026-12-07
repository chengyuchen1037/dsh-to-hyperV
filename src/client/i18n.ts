export const NS = 'dsh-to-hyperv'

export const zh: Record<string, string> = {
  'panel.title': '沙箱管理',
  'telemetry.cpu': 'CPU 使用率趋势 (%)',
  'telemetry.mem': 'Guest 实际活跃内存 (MB)',
  'telemetry.disk': '磁盘吞吐（实线读 / 虚线写 MB/s）',
  'telemetry.net': '网络吞吐（实线下行 / 虚线上行 KB/s）',
  'telemetry.spanOff': '已停机',
  'telemetry.spanPaused': '已休眠',
  'chat.stayTip': '建议同一对话全程保持在相同沙箱状态下运行，以保证工作目录与上下文一致',
  'chat.localMode': '宿主机本地执行',
  'boot.running': '沙箱实例 {vm} 启动中（{phase}）…',
  'boot.ready': '沙箱实例 {vm} 已就绪（耗时 {sec}s · 已挂载 {count} 个目录）',
  'boot.blocked': 'Hyper-V 沙箱运行总开关当前已关闭，请先在「沙箱管理」开启总开关。',
  'boot.phase.power-on': '引导或恢复内存状态',
  'boot.phase.vsock-ready': '建立 vsock 守护进程连接',
  'boot.phase.mounts-ready': '对账并挂载工作目录',
}

export const en: Record<string, string> = {
  'panel.title': 'Sandbox Management',
  'telemetry.cpu': 'CPU Utilization (%)',
  'telemetry.mem': 'Guest Active Memory (MB)',
  'telemetry.disk': 'Disk Throughput (Solid Read / Dashed Write MB/s)',
  'telemetry.net': 'Network Throughput (Solid RX / Dashed TX KB/s)',
  'telemetry.spanOff': 'Stopped',
  'telemetry.spanPaused': 'Paused',
  'chat.stayTip': 'Keep the conversation in the same sandbox state throughout to preserve path consistency',
  'chat.localMode': 'Local Host',
  'boot.running': 'Starting sandbox {vm} ({phase})...',
  'boot.ready': 'Sandbox {vm} ready in {sec}s ({count} directories mounted)',
  'boot.blocked': 'Hyper-V sandbox master switch is off; enable it in Sandbox Management first.',
  'boot.phase.power-on': 'booting / restoring memory',
  'boot.phase.vsock-ready': 'establishing vsock bridge',
  'boot.phase.mounts-ready': 'reconciling workspace mounts',
}
