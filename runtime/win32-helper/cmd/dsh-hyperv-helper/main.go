package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/chengyuchen1037/dsh-to-hyperV/runtime/win32-helper/pkg/pipe"
	"github.com/chengyuchen1037/dsh-to-hyperV/runtime/win32-helper/pkg/vsock"
)

const (
	helperVersion      = "0.0.3"
	serviceName        = "DshToHypervHelper"
	defaultPipe        = `\\.\pipe\dsh-to-hyperv-v1`
	defaultNinePTarget = "127.0.0.1:15902"
	vmPrefix           = "dsh-hv-"
	switchName         = "DSH-HV-Switch"
	natName            = "DSH-HV-NAT"
	defaultSubnet      = "100.64.240.0/24"
	firewallPrefix     = "DSH-HV-Isolate-"
	hvGuidChildren     = "90db8b89-0d35-4f79-8ce9-49ea0ac8b7cd"
)

var safeSlugRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$`)

type rpcRequest struct {
	ID     any             `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	ID     any       `json:"id"`
	Result any       `json:"result,omitempty"`
	Error  *rpcError `json:"error,omitempty"`
}

type netBlockRuleInput struct {
	Name string `json:"name"`
	CIDR string `json:"cidr"`
}

type compiledBlockRule struct {
	Name string
	CIDR string
	Net  *net.IPNet
}

type egressAuditItem struct {
	ID           string `json:"id"`
	Ts           int64  `json:"ts"`
	VmName       string `json:"vmName"`
	Event        string `json:"event"`
	Target       string `json:"target"`
	RuleName     string `json:"ruleName"`
	RuleCidr     string `json:"ruleCidr"`
	Layer        string `json:"layer"`
	Cmdline      string `json:"cmdline"`
	ProcessChain string `json:"processChain"`
}

type egressHeader struct {
	Kind         string `json:"kind"` // "tcp" | "dns" | "audit-offline"
	VmName       string `json:"vmName"`
	TargetHost   string `json:"targetHost"`
	TargetPort   int    `json:"targetPort"`
	DomainHint   string `json:"domainHint"`
	DnsQueryB64  string `json:"dnsQueryB64"`
	Pid          int    `json:"pid"`
	Cmdline      string `json:"cmdline"`
	ProcessChain string `json:"processChain"`
}

type HelperServer struct {
	mu              sync.RWMutex
	workRoot        string
	subnet          string
	egressMode      string // "vsock-proxy" | "nat-acl"
	blockRules      []compiledBlockRule
	rawBlockInputs  []netBlockRuleInput
	allowedSID      string
	ninepTarget     string
	egressListening bool
	auditMu         sync.Mutex
	auditQueue      []egressAuditItem
}

func defaultBlockRuleInputs() []netBlockRuleInput {
	return []netBlockRuleInput{
		{Name: "局域网 A 类私网", CIDR: "10.0.0.0/8"},
		{Name: "局域网 B 类私网", CIDR: "172.16.0.0/12"},
		{Name: "局域网 C 类私网", CIDR: "192.168.0.0/16"},
		{Name: "链路本地与云元数据", CIDR: "169.254.0.0/16"},
		{Name: "运营商级 / 宿主隔离网段", CIDR: "100.64.0.0/10"},
		{Name: "本地回环网段", CIDR: "127.0.0.0/8"},
	}
}

func compileBlockRules(inputs []netBlockRuleInput) []compiledBlockRule {
	if len(inputs) == 0 {
		inputs = defaultBlockRuleInputs()
	}
	var out []compiledBlockRule
	for _, in := range inputs {
		_, ipNet, err := net.ParseCIDR(strings.TrimSpace(in.CIDR))
		if err != nil || ipNet == nil {
			continue
		}
		name := strings.TrimSpace(in.Name)
		if name == "" {
			name = in.CIDR
		}
		out = append(out, compiledBlockRule{Name: name, CIDR: ipNet.String(), Net: ipNet})
	}
	// Always protect IPv6 loopback, link-local, and unique-local private space
	for _, v6 := range []struct{ n, c string }{
		{"IPv6 本地回环", "::1/128"},
		{"IPv6 链路本地", "fe80::/10"},
		{"IPv6 唯一本地私网", "fc00::/7"},
	} {
		if _, ipNet, err := net.ParseCIDR(v6.c); err == nil {
			out = append(out, compiledBlockRule{Name: v6.n, CIDR: v6.c, Net: ipNet})
		}
	}
	return out
}

func (h *HelperServer) matchBlockedIP(ip net.IP) *compiledBlockRule {
	if ip == nil {
		return nil
	}
	h.mu.RLock()
	rules := h.blockRules
	h.mu.RUnlock()
	if len(rules) == 0 {
		rules = compileBlockRules(nil)
	}
	for i := range rules {
		if rules[i].Net.Contains(ip) {
			return &rules[i]
		}
	}
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsPrivate() {
		return &compiledBlockRule{Name: "私有或保留地址段", CIDR: ip.String()}
	}
	return nil
}

func (h *HelperServer) pushAudit(item egressAuditItem) {
	if item.ID == "" {
		var b [6]byte
		_, _ = rand.Read(b[:])
		item.ID = "aud-" + hex.EncodeToString(b[:])
	}
	if item.Ts == 0 {
		item.Ts = time.Now().UnixMilli()
	}
	h.auditMu.Lock()
	defer h.auditMu.Unlock()
	h.auditQueue = append(h.auditQueue, item)
	if len(h.auditQueue) > 500 {
		h.auditQueue = h.auditQueue[len(h.auditQueue)-500:]
	}
}

func (h *HelperServer) drainAudit() []egressAuditItem {
	h.auditMu.Lock()
	defer h.auditMu.Unlock()
	if len(h.auditQueue) == 0 {
		return []egressAuditItem{}
	}
	out := make([]egressAuditItem, len(h.auditQueue))
	copy(out, h.auditQueue)
	h.auditQueue = h.auditQueue[:0]
	return out
}

func validateManagedVMName(name string) error {
	if !strings.HasPrefix(name, vmPrefix) {
		return fmt.Errorf("refused: VM name %q must start with %q", name, vmPrefix)
	}
	slug := strings.TrimPrefix(name, vmPrefix)
	if !safeSlugRe.MatchString(slug) {
		return fmt.Errorf("invalid VM name slug: %q", slug)
	}
	return nil
}

func validateWithinWorkRoot(workRoot, candidate string) (string, error) {
	if workRoot == "" {
		return "", errors.New("workspace workRoot is not initialized")
	}
	base, err := filepath.Abs(workRoot)
	if err != nil {
		return "", err
	}
	target, err := filepath.Abs(candidate)
	if err != nil {
		return "", err
	}
	cleanBase := filepath.Clean(base)
	cleanTarget := filepath.Clean(target)
	if cleanTarget != cleanBase && !strings.HasPrefix(strings.ToLower(cleanTarget), strings.ToLower(cleanBase+string(os.PathSeparator))) {
		return "", fmt.Errorf("path escapes configured workRoot")
	}
	return cleanTarget, nil
}

func encodePSCommand(script string) string {
	u16 := utf16.Encode([]rune(script))
	b := make([]byte, len(u16)*2)
	for i, v := range u16 {
		b[i*2] = byte(v)
		b[i*2+1] = byte(v >> 8)
	}
	return base64.StdEncoding.EncodeToString(b)
}

func runPowerShell(script string) (string, error) {
	if runtime.GOOS != "windows" {
		return "", errors.New("Hyper-V commands require Windows")
	}
	wrapped := "$ProgressPreference = 'SilentlyContinue'\n" + script
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePSCommand(wrapped))
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		return "", fmt.Errorf("powershell error: %v: %s", err, msg)
	}
	return strings.TrimSpace(stdout.String()), nil
}

func psQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func (h *HelperServer) handleMethod(method string, raw json.RawMessage) (any, error) {
	switch method {
	case "system.status":
		return h.systemStatus()
	case "workspace.init":
		var p struct {
			WorkRoot   string              `json:"workRoot"`
			SubnetCidr string              `json:"subnetCidr"`
			EgressMode string              `json:"egressMode"`
			Blocklist  []netBlockRuleInput `json:"blocklist"`
			Item       string              `json:"item"` // optional: "all" | "hyperv" | "bridge" | "network"
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.workspaceInit(p.WorkRoot, p.SubnetCidr, p.EgressMode, p.Blocklist, p.Item)
	case "network.updatePolicy":
		var p struct {
			SubnetCidr string              `json:"subnetCidr"`
			EgressMode string              `json:"egressMode"`
			Blocklist  []netBlockRuleInput `json:"blocklist"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.updateNetworkPolicy(p.SubnetCidr, p.EgressMode, p.Blocklist)
	case "audit.drain":
		return h.drainAudit(), nil
	case "vm.list":
		return h.vmList()
	case "vm.create":
		var p struct {
			Name       string `json:"name"`
			TemplateID string `json:"templateId"`
			CpuCount   int    `json:"cpuCount"`
			MemoryMB   int    `json:"memoryMB"`
			DiskGB     int    `json:"diskGB"`
			NetMode    string `json:"netMode"`
			EgressMode string `json:"egressMode"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.vmCreate(p.Name, p.TemplateID, p.CpuCount, p.MemoryMB, p.DiskGB, p.NetMode, p.EgressMode)
	case "vm.power":
		var p struct {
			Name   string `json:"name"`
			Action string `json:"action"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.vmPower(p.Name, p.Action)
	case "vm.setNetwork":
		var p struct {
			Name       string `json:"name"`
			Mode       string `json:"mode"`
			EgressMode string `json:"egressMode"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.vmSetNetwork(p.Name, p.Mode, p.EgressMode)
	case "vm.delete":
		var p struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.vmDelete(p.Name)
	case "metrics.poll":
		return h.metricsPoll()
	case "vsock.openBridge":
		var p struct {
			VmGUID string `json:"vmGuid"`
			Port   uint32 `json:"port"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.openVsockBridge(p.VmGUID, p.Port)
	case "template.sha256":
		var p struct {
			Path string `json:"path"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return h.templateChecksum(p.Path)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (h *HelperServer) systemStatus() (any, error) {
	h.mu.RLock()
	workRoot := h.workRoot
	egressMode := h.egressMode
	egressReady := h.egressListening
	h.mu.RUnlock()

	if runtime.GOOS != "windows" {
		return map[string]any{
			"version":            helperVersion,
			"platform":           runtime.GOOS,
			"vmmsRunning":        false,
			"bridgeRegistered":   false,
			"virtualSwitchReady": false,
			"egressProxyReady":   egressReady,
			"workRoot":           workRoot,
		}, nil
	}
	_, guid5005 := vsock.ServiceGUIDForPort(5005)
	script := fmt.Sprintf(`
$vmms = (Get-Service vmms -ErrorAction SilentlyContinue).Status -eq 'Running'
$sw = $null -ne (Get-VMSwitch -Name %s -ErrorAction SilentlyContinue)
$nat = $null -ne (Get-NetNat -Name %s -ErrorAction SilentlyContinue)
$br = Test-Path ('HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Virtualization\GuestCommunicationServices\%s')
@{ vmmsRunning = $vmms; bridgeRegistered = $br; switchExists = $sw; natExists = $nat; virtualSwitchReady = ($sw -and $nat) } | ConvertTo-Json -Compress
`, psQuote(switchName), psQuote(natName), guid5005)
	out, err := runPowerShell(script)
	if err != nil {
		return nil, err
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(out), &parsed); err != nil {
		return nil, err
	}
	parsed["version"] = helperVersion
	parsed["workRoot"] = workRoot
	parsed["egressMode"] = egressMode
	parsed["egressProxyReady"] = egressReady
	return parsed, nil
}

func buildExtendedAclPs(vmNameExpr string, rules []compiledBlockRule) string {
	var lines []string
	lines = append(lines, fmt.Sprintf(`Get-VMNetworkAdapterExtendedAcl -VMName %s -ErrorAction SilentlyContinue | Remove-VMNetworkAdapterExtendedAcl -ErrorAction SilentlyContinue`, vmNameExpr))
	weight := 100
	for _, r := range rules {
		if strings.Contains(r.CIDR, ":") {
			continue
		}
		lines = append(lines, fmt.Sprintf(
			`Add-VMNetworkAdapterExtendedAcl -VMName %s -Action Deny -Direction Outbound -RemoteIPAddress %s -Weight %d -ErrorAction SilentlyContinue | Out-Null`,
			vmNameExpr, psQuote(r.CIDR), weight,
		))
		weight++
	}
	return strings.Join(lines, "\n")
}

func (h *HelperServer) updateNetworkPolicy(subnetCidr, egressMode string, blocklist []netBlockRuleInput) (any, error) {
	if subnetCidr == "" {
		subnetCidr = defaultSubnet
	}
	if egressMode != "nat-acl" {
		egressMode = "vsock-proxy"
	}
	compiled := compileBlockRules(blocklist)
	h.mu.Lock()
	h.subnet = subnetCidr
	h.egressMode = egressMode
	h.rawBlockInputs = blocklist
	h.blockRules = compiled
	h.mu.Unlock()

	if runtime.GOOS == "windows" && egressMode == "nat-acl" {
		aclScript := fmt.Sprintf(`
Get-VM -Name (%s + '*') -ErrorAction SilentlyContinue | ForEach-Object {
  $n = $_.Name
  %s
}
`, psQuote(vmPrefix), buildExtendedAclPs("$n", compiled))
		_, _ = runPowerShell(aclScript)
	}
	return map[string]any{"ok": true, "egressMode": egressMode, "subnetCidr": subnetCidr, "ruleCount": len(compiled)}, nil
}

func (h *HelperServer) workspaceInit(workRoot, subnetCidr, egressMode string, blocklist []netBlockRuleInput, item string) (any, error) {
	if workRoot == "" {
		h.mu.RLock()
		workRoot = h.workRoot
		h.mu.RUnlock()
	}
	if workRoot == "" {
		return nil, errors.New("workRoot is required")
	}
	if subnetCidr == "" {
		subnetCidr = defaultSubnet
	}
	if egressMode != "nat-acl" {
		egressMode = "vsock-proxy"
	}
	if item == "" {
		item = "all"
	}
	absRoot, err := filepath.Abs(workRoot)
	if err != nil {
		return nil, err
	}
	for _, sub := range []string{"templates", "vms", "tmp", "metrics"} {
		if err := os.MkdirAll(filepath.Join(absRoot, sub), 0o755); err != nil {
			return nil, err
		}
	}
	compiled := compileBlockRules(blocklist)
	h.mu.Lock()
	h.workRoot = absRoot
	h.subnet = subnetCidr
	h.egressMode = egressMode
	h.rawBlockInputs = blocklist
	h.blockRules = compiled
	h.mu.Unlock()

	if runtime.GOOS != "windows" {
		return map[string]any{"ok": true, "workRoot": absRoot, "subnetCidr": subnetCidr, "egressMode": egressMode}, nil
	}

	var scriptParts []string
	scriptParts = append(scriptParts, "$ErrorActionPreference = 'Stop'")

	if item == "all" || item == "hyperv" {
		scriptParts = append(scriptParts, `
$svc = Get-Service vmms -ErrorAction SilentlyContinue
if (-not $svc) { throw 'Hyper-V Virtual Machine Management Service (vmms) is not installed on this host.' }
if ($svc.Status -ne 'Running') { Start-Service vmms }
`)
	}

	if item == "all" || item == "bridge" {
		for _, port := range []uint32{5001, 5002, 5003, 5004, 5005} {
			_, guid := vsock.ServiceGUIDForPort(port)
			scriptParts = append(scriptParts, fmt.Sprintf(`
$k = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Virtualization\GuestCommunicationServices\%s'
if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }
Set-ItemProperty -Path $k -Name ElementName -Value ('dsh-hv-vsock-%d')
`, guid, port))
		}
	}

	if item == "all" || item == "network" {
		gatewayIP := strings.TrimSuffix(strings.Split(subnetCidr, "/")[0], ".0") + ".1"
		prefixLen := "24"
		if parts := strings.Split(subnetCidr, "/"); len(parts) == 2 {
			prefixLen = parts[1]
		}
		scriptParts = append(scriptParts, fmt.Sprintf(`
if (-not (Get-VMSwitch -Name %s -ErrorAction SilentlyContinue)) {
  New-VMSwitch -Name %s -SwitchType Internal | Out-Null
}
$adapter = Get-NetAdapter | Where-Object { $_.Name -like ('*' + %s + '*') } | Select-Object -First 1
if ($adapter) {
  $hasIP = Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -IPAddress %s -ErrorAction SilentlyContinue
  if (-not $hasIP) {
    New-NetIPAddress -IPAddress %s -PrefixLength %s -InterfaceIndex $adapter.ifIndex -ErrorAction SilentlyContinue | Out-Null
  }
}
if (-not (Get-NetNat -Name %s -ErrorAction SilentlyContinue)) {
  New-NetNat -Name %s -InternalIPInterfaceAddressPrefix %s | Out-Null
}
$fwHost = %s + 'Block-Host-And-LAN'
if (-not (Get-NetFirewallRule -DisplayName $fwHost -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName $fwHost -Direction Inbound -Action Block -RemoteAddress %s -LocalAddress Any | Out-Null
}
Get-VM -Name (%s + '*') -ErrorAction SilentlyContinue | ForEach-Object {
  $n = $_.Name
  %s
}
`,
			psQuote(switchName), psQuote(switchName), psQuote(switchName),
			psQuote(gatewayIP), psQuote(gatewayIP), prefixLen,
			psQuote(natName), psQuote(natName), psQuote(subnetCidr),
			psQuote(firewallPrefix), psQuote(subnetCidr),
			psQuote(vmPrefix), buildExtendedAclPs("$n", compiled),
		))
	}

	scriptParts = append(scriptParts, fmt.Sprintf(`@{ ok = $true; item = %s } | ConvertTo-Json -Compress`, psQuote(item)))
	out, err := runPowerShell(strings.Join(scriptParts, "\n"))
	if err != nil {
		return nil, err
	}
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		return nil, err
	}
	res["workRoot"] = absRoot
	res["subnetCidr"] = subnetCidr
	res["egressMode"] = egressMode
	return res, nil
}

func (h *HelperServer) vmList() (any, error) {
	if runtime.GOOS != "windows" {
		return []any{}, nil
	}
	script := fmt.Sprintf(`
$vms = @(Get-VM -Name (%s + '*') -ErrorAction SilentlyContinue | ForEach-Object {
  $nic = Get-VMNetworkAdapter -VM $_ | Select-Object -First 1
  @{
    name = $_.Name
    id = $_.Id.ToString()
    state = $_.State.ToString()
    cpuCount = $_.ProcessorCount
    memoryMB = [int]($_.MemoryStartup / 1MB)
    switchConnected = [bool]($nic -and $nic.SwitchName)
  }
})
ConvertTo-Json -InputObject $vms -Compress
`, psQuote(vmPrefix))
	out, err := runPowerShell(script)
	if err != nil {
		return nil, err
	}
	if out == "" {
		return []any{}, nil
	}
	var list []map[string]any
	if err := json.Unmarshal([]byte(out), &list); err != nil {
		return nil, err
	}
	return list, nil
}

func (h *HelperServer) vmCreate(name, templateID string, cpuCount, memoryMB, diskGB int, netMode, egressMode string) (any, error) {
	if err := validateManagedVMName(name); err != nil {
		return nil, err
	}
	if cpuCount < 1 {
		cpuCount = 2
	}
	if memoryMB < 1024 {
		memoryMB = 4096
	}
	if diskGB < 16 {
		diskGB = 40
	}
	h.mu.RLock()
	root := h.workRoot
	if egressMode == "" {
		egressMode = h.egressMode
	}
	rules := h.blockRules
	h.mu.RUnlock()
	if len(rules) == 0 {
		rules = compileBlockRules(nil)
	}

	vmDir, err := validateWithinWorkRoot(root, filepath.Join(root, "vms", name))
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(vmDir, 0o755); err != nil {
		return nil, err
	}
	diskPath := filepath.Join(vmDir, "disk.vhdx")
	baseVhdx := ""
	if templateID != "" {
		candidate, err := validateWithinWorkRoot(root, filepath.Join(root, "templates", templateID, "root.vhdx"))
		if err == nil {
			if _, statErr := os.Stat(candidate); statErr == nil {
				baseVhdx = candidate
			}
		}
	}

	var diskCmd string
	if baseVhdx != "" {
		diskCmd = fmt.Sprintf(`$targetBytes = [uint64]%d * 1GB
$parentVhd = Get-VHD -Path %s -ErrorAction SilentlyContinue
if ($parentVhd -and $targetBytes -gt $parentVhd.Size) {
  Copy-Item -Path %s -Destination %s -Force
  Resize-VHD -Path %s -SizeBytes $targetBytes -ErrorAction SilentlyContinue | Out-Null
} else {
  New-VHD -Path %s -ParentPath %s -Differencing | Out-Null
}`, diskGB, psQuote(baseVhdx), psQuote(baseVhdx), psQuote(diskPath), psQuote(diskPath), psQuote(diskPath), psQuote(baseVhdx))
	} else {
		diskCmd = fmt.Sprintf("New-VHD -Path %s -SizeBytes ([uint64]%d * 1GB) -Dynamic | Out-Null", psQuote(diskPath), diskGB)
	}

	// Under vsock-proxy or offline mode, keep L2 virtual NIC disconnected so WinNAT can never route to LAN.
	netCmd := "Disconnect-VMNetworkAdapter -VMName " + psQuote(name)
	if netMode == "online" && egressMode == "nat-acl" {
		netCmd = fmt.Sprintf("Connect-VMNetworkAdapter -VMName %s -SwitchName %s\n%s",
			psQuote(name), psQuote(switchName), buildExtendedAclPs(psQuote(name), rules))
	}

	script := fmt.Sprintf(`
$ErrorActionPreference = 'Stop'
%s
$vm = New-VM -Name %s -Generation 2 -MemoryStartupBytes (%dMB) -VHDPath %s -Path %s
Set-VM -VM $vm -ProcessorCount %d -DynamicMemory:$false -AutomaticStopAction ShutDown -CheckpointType Disabled
Set-VMFirmware -VM $vm -SecureBootTemplate 'MicrosoftUEFICertificateAuthority'
Enable-VMIntegrationService -VM $vm -Name 'Guest Service Interface' -ErrorAction SilentlyContinue
%s
@{ name = $vm.Name; id = $vm.Id.ToString(); state = $vm.State.ToString(); diskPath = %s } | ConvertTo-Json -Compress
`, diskCmd, psQuote(name), memoryMB, psQuote(diskPath), psQuote(vmDir), cpuCount, netCmd, psQuote(diskPath))
	out, err := runPowerShell(script)
	if err != nil {
		return nil, err
	}
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		return nil, err
	}
	return res, nil
}

func (h *HelperServer) vmPower(name, action string) (any, error) {
	if err := validateManagedVMName(name); err != nil {
		return nil, err
	}
	var cmd string
	switch action {
	case "start":
		cmd = fmt.Sprintf("Start-VM -Name %s", psQuote(name))
	case "pause":
		cmd = fmt.Sprintf("Save-VM -Name %s", psQuote(name))
	case "resume":
		cmd = fmt.Sprintf("Start-VM -Name %s", psQuote(name))
	case "restart":
		cmd = fmt.Sprintf("Restart-VM -Name %s -Force", psQuote(name))
	case "shutdown":
		cmd = fmt.Sprintf("Stop-VM -Name %s -Force", psQuote(name))
	case "turnoff":
		cmd = fmt.Sprintf("Stop-VM -Name %s -TurnOff -Force", psQuote(name))
	default:
		return nil, fmt.Errorf("unsupported power action: %s", action)
	}
	script := fmt.Sprintf(`
$ErrorActionPreference = 'Stop'
%s
$vm = Get-VM -Name %s
@{ name = $vm.Name; state = $vm.State.ToString(); ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress
`, cmd, psQuote(name))
	out, err := runPowerShell(script)
	if err != nil {
		return nil, err
	}
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		return nil, err
	}
	return res, nil
}

func (h *HelperServer) vmSetNetwork(name, mode, egressMode string) (any, error) {
	if err := validateManagedVMName(name); err != nil {
		return nil, err
	}
	h.mu.RLock()
	if egressMode == "" {
		egressMode = h.egressMode
	}
	rules := h.blockRules
	h.mu.RUnlock()
	if len(rules) == 0 {
		rules = compileBlockRules(nil)
	}

	var cmd string
	switch mode {
	case "offline":
		cmd = fmt.Sprintf("Disconnect-VMNetworkAdapter -VMName %s", psQuote(name))
	case "online":
		if egressMode == "nat-acl" {
			cmd = fmt.Sprintf("Connect-VMNetworkAdapter -VMName %s -SwitchName %s\n%s",
				psQuote(name), psQuote(switchName), buildExtendedAclPs(psQuote(name), rules))
		} else {
			cmd = fmt.Sprintf("Disconnect-VMNetworkAdapter -VMName %s", psQuote(name))
		}
	default:
		return nil, fmt.Errorf("invalid network mode: %s", mode)
	}
	script := fmt.Sprintf(`
$ErrorActionPreference = 'Stop'
%s
@{ name = %s; networkMode = %s; egressMode = %s; ok = $true } | ConvertTo-Json -Compress
`, cmd, psQuote(name), psQuote(mode), psQuote(egressMode))
	out, err := runPowerShell(script)
	if err != nil {
		return nil, err
	}
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		return nil, err
	}
	return res, nil
}

func (h *HelperServer) vmDelete(name string) (any, error) {
	if err := validateManagedVMName(name); err != nil {
		return nil, err
	}
	h.mu.RLock()
	root := h.workRoot
	h.mu.RUnlock()
	script := fmt.Sprintf(`
$vm = Get-VM -Name %s -ErrorAction SilentlyContinue
if ($vm) {
  if ($vm.State -ne 'Off') { Stop-VM -VM $vm -TurnOff -Force -ErrorAction SilentlyContinue }
  Remove-VM -VM $vm -Force
}
@{ ok = $true; name = %s } | ConvertTo-Json -Compress
`, psQuote(name), psQuote(name))
	if _, err := runPowerShell(script); err != nil {
		return nil, err
	}
	if root != "" {
		if vmDir, err := validateWithinWorkRoot(root, filepath.Join(root, "vms", name)); err == nil {
			_ = os.RemoveAll(vmDir)
		}
	}
	return map[string]any{"ok": true, "name": name}, nil
}

func (h *HelperServer) metricsPoll() (any, error) {
	if runtime.GOOS != "windows" {
		return []any{}, nil
	}
	script := fmt.Sprintf(`
$items = @(Get-VM -Name (%s + '*') -ErrorAction SilentlyContinue | ForEach-Object {
  @{
    name = $_.Name
    id = $_.Id.ToString()
    state = $_.State.ToString()
    cpuPct = [double]$_.CPUUsage
    memUsedMB = [int]($_.MemoryAssigned / 1MB)
    memQuotaMB = [int]($_.MemoryStartup / 1MB)
    ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  }
})
ConvertTo-Json -InputObject $items -Compress
`, psQuote(vmPrefix))
	out, err := runPowerShell(script)
	if err != nil {
		return nil, err
	}
	if out == "" {
		return []any{}, nil
	}
	var res []map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		return nil, err
	}
	return res, nil
}

func (h *HelperServer) openVsockBridge(vmGUID string, port uint32) (any, error) {
	if port < 5001 || port > 5005 {
		return nil, fmt.Errorf("port %d is outside allowed vsock range 5001..5005", port)
	}
	conn, err := vsock.DialHyperV(vmGUID, port)
	if err != nil {
		return nil, err
	}
	var tok [8]byte
	_, _ = rand.Read(tok[:])
	pipeName := fmt.Sprintf(`\\.\pipe\dsh-to-hyperv-vsock-%s`, hex.EncodeToString(tok[:]))
	ln, err := pipe.Listen(pipeName, h.allowedSID)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	go func() {
		defer ln.Close()
		defer conn.Close()
		client, err := ln.Accept()
		if err != nil {
			return
		}
		defer client.Close()
		done := make(chan struct{}, 2)
		go func() { _, _ = io.Copy(conn, client); _ = conn.Close(); done <- struct{}{} }()
		go func() { _, _ = io.Copy(client, conn); _ = client.Close(); done <- struct{}{} }()
		<-done
		_ = conn.Close()
		_ = client.Close()
		<-done
	}()
	return map[string]any{"pipePath": pipeName, "port": port}, nil
}

func (h *HelperServer) serveNinePRelay(port uint32, stop <-chan struct{}) {
	ln, err := vsock.ListenHyperV("", port)
	if err != nil {
		log.Printf("AF_HYPERV wildcard listen on port %d failed (%v), retrying HV_GUID_CHILDREN", port, err)
		ln, err = vsock.ListenHyperV(hvGuidChildren, port)
		if err != nil {
			log.Printf("AF_HYPERV 9P relay listen on port %d failed: %v", port, err)
			return
		}
	}
	defer ln.Close()
	go func() {
		<-stop
		_ = ln.Close()
	}()
	log.Printf("AF_HYPERV 9P relay listening on port %d -> %s", port, h.ninepTarget)
	for {
		guestConn, err := ln.Accept()
		if err != nil {
			select {
			case <-stop:
				return
			default:
				time.Sleep(100 * time.Millisecond)
				continue
			}
		}
		go func(gc io.ReadWriteCloser) {
			defer gc.Close()
			localConn, err := net.DialTimeout("tcp", h.ninepTarget, 5*time.Second)
			if err != nil {
				return
			}
			defer localConn.Close()
			done := make(chan struct{}, 2)
			go func() { _, _ = io.Copy(localConn, gc); _ = localConn.Close(); done <- struct{}{} }()
			go func() { _, _ = io.Copy(gc, localConn); _ = gc.Close(); done <- struct{}{} }()
			<-done
			_ = localConn.Close()
			_ = gc.Close()
			<-done
		}(guestConn)
	}
}

func (h *HelperServer) handleEgressConn(gc io.ReadWriteCloser) {
	defer gc.Close()
	br := bufio.NewReaderSize(gc, 16*1024)
	line, err := br.ReadBytes('\n')
	if err != nil {
		return
	}
	var hdr egressHeader
	if err := json.Unmarshal(bytes.TrimSpace(line), &hdr); err != nil {
		return
	}

	if hdr.Kind == "audit-offline" {
		h.pushAudit(egressAuditItem{
			VmName:       hdr.VmName,
			Event:        "禁止联网实例尝试外联被阻断",
			Target:       fmt.Sprintf("TCP %s:%d", hdr.TargetHost, hdr.TargetPort),
			RuleName:     "实例禁止联网策略",
			RuleCidr:     "全网段阻断 (0.0.0.0/0)",
			Layer:        "沙箱离线策略门禁",
			Cmdline:      hdr.Cmdline,
			ProcessChain: hdr.ProcessChain,
		})
		_, _ = gc.Write([]byte(`{"ok":false,"blocked":true}` + "\n"))
		return
	}

	if hdr.Kind == "dns" {
		pkt, err := base64.StdEncoding.DecodeString(hdr.DnsQueryB64)
		if err != nil || len(pkt) == 0 {
			_, _ = gc.Write([]byte(`{"ok":false}` + "\n"))
			return
		}
		for _, ns := range []string{"1.1.1.1:53", "8.8.8.8:53"} {
			uConn, dErr := net.DialTimeout("udp", ns, 2500*time.Millisecond)
			if dErr != nil {
				continue
			}
			_ = uConn.SetDeadline(time.Now().Add(3 * time.Second))
			_, _ = uConn.Write(pkt)
			resp := make([]byte, 4096)
			n, rErr := uConn.Read(resp)
			_ = uConn.Close()
			if rErr == nil && n > 0 {
				ans := base64.StdEncoding.EncodeToString(resp[:n])
				_, _ = gc.Write([]byte(fmt.Sprintf(`{"ok":true,"dnsRespB64":%q}`+"\n", ans)))
				return
			}
		}
		_, _ = gc.Write([]byte(`{"ok":false}` + "\n"))
		return
	}

	// Default: "tcp" controlled outbound stream
	host := strings.TrimSpace(hdr.TargetHost)
	if host == "" || hdr.TargetPort <= 0 || hdr.TargetPort > 65535 {
		_, _ = gc.Write([]byte(`{"ok":false,"error":"invalid target"}` + "\n"))
		return
	}

	var candidateIPs []net.IP
	if parsedIP := net.ParseIP(host); parsedIP != nil {
		candidateIPs = []net.IP{parsedIP}
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		addrs, lErr := net.DefaultResolver.LookupIPAddr(ctx, host)
		cancel()
		if lErr != nil || len(addrs) == 0 {
			_, _ = gc.Write([]byte(fmt.Sprintf(`{"ok":false,"error":%q}`+"\n", "dns lookup failed")))
			return
		}
		for _, a := range addrs {
			candidateIPs = append(candidateIPs, a.IP)
		}
	}

	for _, ip := range candidateIPs {
		if matched := h.matchBlockedIP(ip); matched != nil {
			targetDesc := fmt.Sprintf("TCP %s:%d", ip.String(), hdr.TargetPort)
			eventTitle := fmt.Sprintf("访问屏蔽网段地址被阻断 (%s)", matched.Name)
			if hdr.DomainHint != "" && hdr.DomainHint != ip.String() {
				targetDesc = fmt.Sprintf("%s → %s:%d", hdr.DomainHint, ip.String(), hdr.TargetPort)
				eventTitle = fmt.Sprintf("域名解析指向屏蔽网段被阻断 (%s)", matched.Name)
			} else if host != ip.String() {
				targetDesc = fmt.Sprintf("%s → %s:%d", host, ip.String(), hdr.TargetPort)
				eventTitle = fmt.Sprintf("域名解析指向屏蔽网段被阻断 (%s)", matched.Name)
			}
			h.pushAudit(egressAuditItem{
				VmName:       hdr.VmName,
				Event:        eventTitle,
				Target:       targetDesc,
				RuleName:     matched.Name,
				RuleCidr:     matched.CIDR,
				Layer:        "vsock:5005 宿主受控出网网关",
				Cmdline:      hdr.Cmdline,
				ProcessChain: hdr.ProcessChain,
			})
			resp, _ := json.Marshal(map[string]any{
				"ok":       false,
				"blocked":  true,
				"ruleName": matched.Name,
				"ruleCidr": matched.CIDR,
			})
			_, _ = gc.Write(append(resp, '\n'))
			return
		}
	}

	dialAddr := net.JoinHostPort(candidateIPs[0].String(), strconv.Itoa(hdr.TargetPort))
	remote, err := net.DialTimeout("tcp", dialAddr, 8*time.Second)
	if err != nil {
		resp, _ := json.Marshal(map[string]any{"ok": false, "error": err.Error()})
		_, _ = gc.Write(append(resp, '\n'))
		return
	}
	defer remote.Close()
	_, _ = gc.Write([]byte(`{"ok":true}` + "\n"))

	// Forward buffered bytes already read into bufio.Reader before raw copy
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(remote, br)
		_ = remote.Close()
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(gc, remote)
		_ = gc.Close()
		done <- struct{}{}
	}()
	<-done
	_ = remote.Close()
	_ = gc.Close()
	<-done
}

func (h *HelperServer) serveEgressProxy(port uint32, stop <-chan struct{}) {
	ln, err := vsock.ListenHyperV("", port)
	if err != nil {
		ln, err = vsock.ListenHyperV(hvGuidChildren, port)
		if err != nil {
			log.Printf("AF_HYPERV egress proxy listen on port %d failed: %v", port, err)
			return
		}
	}
	h.mu.Lock()
	h.egressListening = true
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		h.egressListening = false
		h.mu.Unlock()
		_ = ln.Close()
	}()
	go func() {
		<-stop
		_ = ln.Close()
	}()
	log.Printf("AF_HYPERV controlled egress gateway listening on port %d", port)
	for {
		gc, err := ln.Accept()
		if err != nil {
			select {
			case <-stop:
				return
			default:
				time.Sleep(100 * time.Millisecond)
				continue
			}
		}
		go h.handleEgressConn(gc)
	}
}

func (h *HelperServer) templateChecksum(p string) (any, error) {
	h.mu.RLock()
	root := h.workRoot
	h.mu.RUnlock()
	safePath, err := validateWithinWorkRoot(root, p)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(safePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	hasher := sha256.New()
	n, err := io.Copy(hasher, f)
	if err != nil {
		return nil, err
	}
	return map[string]any{"sha256": hex.EncodeToString(hasher.Sum(nil)), "bytes": n}, nil
}

func (h *HelperServer) serveConn(rw io.ReadWriteCloser) {
	defer rw.Close()
	scanner := bufio.NewScanner(rw)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(rw)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			_ = enc.Encode(rpcResponse{Error: &rpcError{Code: -32700, Message: err.Error()}})
			continue
		}
		res, err := h.handleMethod(req.Method, req.Params)
		if err != nil {
			_ = enc.Encode(rpcResponse{ID: req.ID, Error: &rpcError{Code: -32000, Message: err.Error()}})
			continue
		}
		_ = enc.Encode(rpcResponse{ID: req.ID, Result: res})
	}
}

func main() {
	showVersion := flag.Bool("version", false, "Print version and exit")
	selfCheck := flag.Bool("self-check", false, "Run non-privileged capability check")
	pipePath := flag.String("pipe", defaultPipe, "Named pipe address")
	allowedSID := flag.String("allowed-sid", "", "Optional user SID for exclusive DACL")
	workRoot := flag.String("work-root", "", "Workspace root directory")
	subnet := flag.String("subnet", defaultSubnet, "Isolated Hyper-V NAT subnet")
	ninepTarget := flag.String("ninep-target", defaultNinePTarget, "Loopback TCP target for AF_HYPERV port 5002 9P relay")
	initOnly := flag.Bool("init-workspace", false, "Initialize workspace, vSwitch, WinNAT, and exit")
	asService := flag.Bool("service", false, "Run under Windows Service Control Manager")
	installSvc := flag.Bool("install-service", false, "Register DshToHypervHelper Windows service")
	uninstallSvc := flag.Bool("uninstall-service", false, "Remove DshToHypervHelper Windows service")
	flag.Parse()

	if *showVersion {
		fmt.Printf("DshToHypervHelper %s (%s/%s)\n", helperVersion, runtime.GOOS, runtime.GOARCH)
		return
	}
	if *selfCheck {
		fmt.Printf(`{"ok":true,"binary":"DshToHypervHelper","version":%q,"os":%q,"arch":%q,"service":%q,"pipe":%q}`+"\n",
			helperVersion, runtime.GOOS, runtime.GOARCH, serviceName, *pipePath)
		return
	}

	srv := &HelperServer{
		workRoot:    *workRoot,
		subnet:      *subnet,
		egressMode:  "vsock-proxy",
		blockRules:  compileBlockRules(nil),
		allowedSID:  *allowedSID,
		ninepTarget: *ninepTarget,
	}

	if *initOnly {
		res, err := srv.workspaceInit(*workRoot, *subnet, "vsock-proxy", nil, "all")
		if err != nil {
			log.Fatalf("init-workspace failed: %v", err)
		}
		b, _ := json.MarshalIndent(res, "", "  ")
		fmt.Println(string(b))
		return
	}

	if *installSvc && runtime.GOOS == "windows" {
		exe, _ := os.Executable()
		binPath := fmt.Sprintf(`"%s" --service --pipe "%s" --work-root "%s" --subnet "%s" --ninep-target "%s"`, exe, *pipePath, *workRoot, *subnet, *ninepTarget)
		if *allowedSID != "" {
			binPath += fmt.Sprintf(` --allowed-sid "%s"`, *allowedSID)
		}
		_, err := runPowerShell(fmt.Sprintf(`
sc.exe stop %s 2>$null | Out-Null
sc.exe delete %s 2>$null | Out-Null
Start-Sleep -Milliseconds 400
sc.exe create %s binPath= %s start= auto DisplayName= "DSH Hyper-V Sandbox Helper" | Out-Null
sc.exe start %s | Out-Null
`, serviceName, serviceName, serviceName, psQuote(binPath), serviceName))
		if err != nil {
			log.Fatalf("install-service failed: %v", err)
		}
		fmt.Printf("Installed and started Windows service %s\n", serviceName)
		return
	}

	if *uninstallSvc && runtime.GOOS == "windows" {
		_, err := runPowerShell(fmt.Sprintf(`sc.exe stop %s 2>$null | Out-Null; sc.exe delete %s | Out-Null`, serviceName, serviceName))
		if err != nil {
			log.Fatalf("uninstall-service failed: %v", err)
		}
		fmt.Printf("Removed Windows service %s\n", serviceName)
		return
	}

	serveLoop := func(stop <-chan struct{}) {
		ln, err := pipe.Listen(*pipePath, *allowedSID)
		if err != nil {
			log.Fatalf("listen %s: %v", *pipePath, err)
		}
		defer ln.Close()
		if runtime.GOOS == "windows" {
			if srv.ninepTarget != "" {
				go srv.serveNinePRelay(5002, stop)
			}
			go srv.serveEgressProxy(5005, stop)
		}
		go func() {
			<-stop
			_ = ln.Close()
		}()
		log.Printf("DshToHypervHelper %s listening on %s (started %s)", helperVersion, *pipePath, time.Now().Format(time.RFC3339))
		for {
			conn, err := ln.Accept()
			if err != nil {
				select {
				case <-stop:
					return
				default:
					continue
				}
			}
			go srv.serveConn(conn)
		}
	}

	if *asService {
		if err := runAsWindowsService(serveLoop); err != nil {
			log.Fatalf("service dispatcher failed: %v", err)
		}
		return
	}
	serveLoop(make(chan struct{}))
}
