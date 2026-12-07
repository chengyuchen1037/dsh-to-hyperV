export const PACKAGE_NAME = 'dsh-to-hyperv'
export const PANEL_ID = 'hyperv'
export const PROJECTION_KEY = 'hypervSession'
export const API_BASE = '/hyperv/api'
export const ENV_HANDLE_PREFIX = 'hyperv:'
export const VM_NAME_PREFIX = 'dsh-hv-'
export const HELPER_SERVICE_NAME = 'DshToHypervHelper'
export const HELPER_PIPE_PATH = '\\\\.\\pipe\\dsh-to-hyperv-v1'
export const DEFAULT_SUBNET_CIDR = '100.64.240.0/24'
export const DEFAULT_SWITCH_NAME = 'DSH-HV-Switch'
export const DEFAULT_NAT_NAME = 'DSH-HV-NAT'
export const WORKSPACE_MOUNT_ROOT = '/workspace'
export const SKILLS_MOUNT_ROOT = '/opt/dsh-hv/skills'
export const PLUGINS_GUEST_ROOT = '/var/lib/dsh-hv/plugins'
export const AGENT_EXT_GUEST_ROOT = '/var/lib/dsh-hv/agent-extensions'
export const GATEWAY_GUEST_ROOT = '/var/lib/dsh-hv/gateway'
export const GATEWAY_SKILLS_GUEST_ROOT = '/var/lib/dsh-hv/gateway/skills'
export const GATEWAY_MCPS_GUEST_FILE = '/var/lib/dsh-hv/gateway/mcps.json'
export const GATEWAY_PLUGINS_GUEST_ROOT = '/var/lib/dsh-hv/gateway/plugins'
export const SANDBOX_ROUTER_TOOL_NAME = 'sandbox_router'
export const DEFAULT_ROUTER_TEMPLATE_FULL = 'tpl-router-full'
export const DEFAULT_ROUTER_TEMPLATE_MINIMAL = 'tpl-router-minimal'

export const VSOCK_PORTS = {
  daemon: 5001,
  ninep: 5002,
  guestAgent: 5003,
  cordisHost: 5004,
  egressProxy: 5005,
} as const

export const DEFAULT_NETWORK_BLOCKLIST = [
  { id: 'rule-rfc1918-a', name: '局域网 A 类私网', cidr: '10.0.0.0/8', builtin: false },
  { id: 'rule-rfc1918-b', name: '局域网 B 类私网', cidr: '172.16.0.0/12', builtin: false },
  { id: 'rule-rfc1918-c', name: '局域网 C 类私网', cidr: '192.168.0.0/16', builtin: false },
  { id: 'rule-link-local', name: '链路本地与云元数据', cidr: '169.254.0.0/16', builtin: false },
  { id: 'rule-cgnat', name: '运营商级 / 宿主隔离网段', cidr: '100.64.0.0/10', builtin: false },
  { id: 'rule-loopback', name: '本地回环网段', cidr: '127.0.0.0/8', builtin: false },
] as const

export const HOST_ONLY_INTERNAL_SKILLS = new Set([
  'diagnose-windows-sandbox-acl',
  'dsh-doc',
  'dsh-upgrade-plugin',
  'official-plugins',
  'personalized-pages',
  'office',
])

export const FREQUENT_TOGGLE_WINDOW_MS = 3 * 60 * 1000
export const FREQUENT_TOGGLE_THRESHOLD = 2
