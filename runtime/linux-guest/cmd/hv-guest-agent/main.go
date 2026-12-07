package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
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
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

const (
	agentVersion        = "0.1.0"
	egressHostVsockPort = 5005
	transparentPort     = 15081
	egressBypassMark    = 0x5055
	agentExtRoot        = "/var/lib/dsh-hv/agent-extensions"
	gatewayRoot         = "/var/lib/dsh-hv/gateway"
)

type blockRule struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	CIDR    string `json:"cidr"`
	Enabled *bool  `json:"enabled,omitempty"`
}

type guestAuditEvent struct {
	ID           string `json:"id"`
	Ts           int64  `json:"ts"`
	VmName       string `json:"vmName"`
	Event        string `json:"event"`
	Target       string `json:"target"`
	RuleName     string `json:"ruleName"`
	RuleCIDR     string `json:"ruleCidr"`
	Layer        string `json:"layer"`
	Cmdline      string `json:"cmdline"`
	ProcessChain string `json:"processChain"`
}

var defaultGuestBlocklist = []blockRule{
	{ID: "blk-rfc1918-a", Name: "局域网 A 类私网", CIDR: "10.0.0.0/8"},
	{ID: "blk-rfc1918-b", Name: "局域网 B 类私网", CIDR: "172.16.0.0/12"},
	{ID: "blk-rfc1918-c", Name: "家用与办公路由网段", CIDR: "192.168.0.0/16"},
	{ID: "blk-cgnat-host", Name: "运营商级 / 宿主隔离网段", CIDR: "100.64.0.0/10"},
	{ID: "blk-linklocal", Name: "链路本地与云元数据", CIDR: "169.254.0.0/16"},
}

var (
	aliasRe        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$`)
	bridgeBindPort = 15002

	egressMu        sync.RWMutex
	egressOnline    = false
	egressMode      = "vsock-proxy"
	egressVmName    = "dsh-hv-sandbox"
	egressDns       = []string{"1.1.1.1", "8.8.8.8"}
	egressBlocklist = append([]blockRule(nil), defaultGuestBlocklist...)
	dnsDomainByIP   = make(map[string]string)
	egressServices  sync.Once
	vsockRxBytes    atomic.Uint64
	vsockTxBytes    atomic.Uint64

	auditMu         sync.Mutex
	guestAuditSeq   uint64
	guestAuditQueue []guestAuditEvent

	metricsMu       sync.Mutex
	prevTotalJiff   uint64
	prevIdleJiff    uint64
	prevDiskReadB   uint64
	prevDiskWriteB  uint64
	prevNetRxB      uint64
	prevNetTxB      uint64
	prevSampleMs    int64
)

type request struct {
	ID     any             `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type response struct {
	ID     any    `json:"id"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

type mountSpec struct {
	ID    string `json:"id"`
	Alias string `json:"alias"`
	Mode  string `json:"mode"` // ro | rw | rc
	Kind  string `json:"kind"` // workspace | skill
}

type egressHeader struct {
	Kind         string `json:"kind"`
	VmName       string `json:"vmName"`
	TargetHost   string `json:"targetHost"`
	TargetPort   int    `json:"targetPort"`
	DomainHint   string `json:"domainHint,omitempty"`
	DnsQueryB64  string `json:"dnsQueryB64,omitempty"`
	Pid          int    `json:"pid,omitempty"`
	Cmdline      string `json:"cmdline,omitempty"`
	ProcessChain string `json:"processChain,omitempty"`
}

func mountTarget(spec mountSpec) (string, error) {
	if !aliasRe.MatchString(spec.Alias) {
		return "", fmt.Errorf("invalid mount alias: %q", spec.Alias)
	}
	if spec.Kind == "skill" {
		return filepath.Join("/opt/dsh-hv/skills", spec.Alias), nil
	}
	return filepath.Join("/workspace", spec.Alias), nil
}

func readCpuJiffies() (total, idle uint64) {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.HasPrefix(line, "cpu ") {
			continue
		}
		fields := strings.Fields(line)
		for i := 1; i < len(fields); i++ {
			v, _ := strconv.ParseUint(fields[i], 10, 64)
			total += v
			if i == 4 || i == 5 { // idle + iowait
				idle += v
			}
		}
		break
	}
	return total, idle
}

func readDiskBytes() (readB, writeB uint64) {
	data, err := os.ReadFile("/proc/diskstats")
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 10 {
			continue
		}
		dev := f[2]
		if dev == "sda" || dev == "vda" || dev == "nvme0n1" {
			secR, _ := strconv.ParseUint(f[5], 10, 64)
			secW, _ := strconv.ParseUint(f[9], 10, 64)
			readB += secR * 512
			writeB += secW * 512
		}
	}
	return readB, writeB
}

func readNetBytes() (rxB, txB uint64) {
	rxB = vsockRxBytes.Load()
	txB = vsockTxBytes.Load()
	data, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		return rxB, txB
	}
	for _, line := range strings.Split(string(data), "\n") {
		idx := strings.IndexByte(line, ':')
		if idx < 0 {
			continue
		}
		iface := strings.TrimSpace(line[:idx])
		if iface == "lo" || iface == "dsh0" {
			continue
		}
		f := strings.Fields(line[idx+1:])
		if len(f) >= 9 {
			r, _ := strconv.ParseUint(f[0], 10, 64)
			t, _ := strconv.ParseUint(f[8], 10, 64)
			rxB += r
			txB += t
		}
	}
	return rxB, txB
}

func readGuestMetrics() map[string]any {
	now := time.Now().UnixMilli()
	memTotalKB, memAvailKB := int64(0), int64(0)
	if data, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			val, _ := strconv.ParseInt(fields[1], 10, 64)
			switch fields[0] {
			case "MemTotal:":
				memTotalKB = val
			case "MemAvailable:":
				memAvailKB = val
			}
		}
	}
	var st syscall.Statfs_t
	diskUsedGB := 0.0
	rootTotalGB := 0.0
	if err := syscall.Statfs("/", &st); err == nil {
		total := st.Blocks * uint64(st.Bsize)
		used := (st.Blocks - st.Bfree) * uint64(st.Bsize)
		rootTotalGB = float64(total) / (1024 * 1024 * 1024)
		diskUsedGB = float64(used) / (1024 * 1024 * 1024)
	}
	memUsedMB := (memTotalKB - memAvailKB) / 1024
	if memUsedMB < 0 {
		memUsedMB = 0
	}

	totJ, idlJ := readCpuJiffies()
	dReadB, dWriteB := readDiskBytes()
	nRxB, nTxB := readNetBytes()

	metricsMu.Lock()
	cpuPct := 0.0
	var diskReadBps, diskWriteBps, netRxBps, netTxBps int64
	if prevSampleMs > 0 && now > prevSampleMs {
		dtSec := float64(now-prevSampleMs) / 1000.0
		if totJ > prevTotalJiff {
			dTot := float64(totJ - prevTotalJiff)
			dIdl := float64(idlJ - prevIdleJiff)
			if dTot > 0 && dTot >= dIdl {
				cpuPct = ((dTot - dIdl) / dTot) * 100.0
			}
		}
		if dReadB >= prevDiskReadB {
			diskReadBps = int64(float64(dReadB-prevDiskReadB) / dtSec)
		}
		if dWriteB >= prevDiskWriteB {
			diskWriteBps = int64(float64(dWriteB-prevDiskWriteB) / dtSec)
		}
		if nRxB >= prevNetRxB {
			netRxBps = int64(float64(nRxB-prevNetRxB) / dtSec)
		}
		if nTxB >= prevNetTxB {
			netTxBps = int64(float64(nTxB-prevNetTxB) / dtSec)
		}
	}
	prevTotalJiff, prevIdleJiff = totJ, idlJ
	prevDiskReadB, prevDiskWriteB = dReadB, dWriteB
	prevNetRxB, prevNetTxB = nRxB, nTxB
	prevSampleMs = now
	metricsMu.Unlock()

	return map[string]any{
		"ts":           now,
		"cpuPct":       cpuPct,
		"memUsedMB":    memUsedMB,
		"memQuotaMB":   memTotalKB / 1024,
		"diskReadBps":  diskReadBps,
		"diskWriteBps": diskWriteBps,
		"diskUsedGB":   diskUsedGB,
		"rootTotalGB":  rootTotalGB,
		"netRxBps":     netRxBps,
		"netTxBps":     netTxBps,
	}
}

func startNinePBridge(listenAddr string, hostPort uint32) error {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		bridgeBindPort = tcpAddr.Port
	}
	log.Printf("hv-guest-agent 9p bridge %s -> AF_VSOCK(host:%d)", listenAddr, hostPort)
	go func() {
		for {
			localConn, err := ln.Accept()
			if err != nil {
				continue
			}
			go func(c net.Conn) {
				defer c.Close()
				remote, err := dialVsockHost(hostPort)
				if err != nil {
					return
				}
				defer remote.Close()
				done := make(chan struct{}, 2)
				go func() { _, _ = io.Copy(remote, c); _ = remote.Close(); done <- struct{}{} }()
				go func() { _, _ = io.Copy(c, remote); _ = c.Close(); done <- struct{}{} }()
				<-done
				_ = remote.Close()
				_ = c.Close()
				<-done
			}(localConn)
		}
	}()
	return nil
}

// Extract domain & A-records from minimal DNS response to annotate raw IP connects
func rememberDnsMappings(pkt []byte) {
	if len(pkt) < 12 {
		return
	}
	qdCount := int(binary.BigEndian.Uint16(pkt[4:6]))
	anCount := int(binary.BigEndian.Uint16(pkt[6:8]))
	if qdCount < 1 || anCount < 1 {
		return
	}
	off := 12
	var labels []string
	for off < len(pkt) {
		l := int(pkt[off])
		off++
		if l == 0 {
			break
		}
		if l&0xc0 == 0xc0 || off+l > len(pkt) {
			return
		}
		labels = append(labels, string(pkt[off:off+l]))
		off += l
	}
	domain := strings.Join(labels, ".")
	if domain == "" || off+4 > len(pkt) {
		return
	}
	off += 4 // QTYPE + QCLASS
	for i := 0; i < anCount && off+10 <= len(pkt); i++ {
		if pkt[off]&0xc0 == 0xc0 {
			off += 2
		} else {
			for off < len(pkt) && pkt[off] != 0 {
				off += int(pkt[off]) + 1
			}
			off++
		}
		if off+10 > len(pkt) {
			break
		}
		rtype := binary.BigEndian.Uint16(pkt[off : off+2])
		rdlen := int(binary.BigEndian.Uint16(pkt[off+8 : off+10]))
		off += 10
		if off+rdlen > len(pkt) {
			break
		}
		if rtype == 1 && rdlen == 4 {
			ip := net.IP(pkt[off : off+4]).String()
			egressMu.Lock()
			if len(dnsDomainByIP) > 512 {
				dnsDomainByIP = make(map[string]string)
			}
			dnsDomainByIP[ip] = domain
			egressMu.Unlock()
		}
		off += rdlen
	}
}

func resolveSocketProcess(srcPort int) (pid int, cmdline string, chain string) {
	data, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return 0, "", ""
	}
	portHex := fmt.Sprintf(":%04X", srcPort)
	var inode string
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 10 {
			continue
		}
		if strings.HasSuffix(strings.ToUpper(f[1]), portHex) {
			inode = f[9]
			break
		}
	}
	if inode == "" || inode == "0" {
		return 0, "", ""
	}
	targetLink := "socket:[" + inode + "]"
	procs, err := os.ReadDir("/proc")
	if err != nil {
		return 0, "", ""
	}
	for _, p := range procs {
		if !p.IsDir() {
			continue
		}
		pNum, pErr := strconv.Atoi(p.Name())
		if pErr != nil || pNum <= 1 {
			continue
		}
		fds, fErr := os.ReadDir(filepath.Join("/proc", p.Name(), "fd"))
		if fErr != nil {
			continue
		}
		matched := false
		for _, fd := range fds {
			lk, lErr := os.Readlink(filepath.Join("/proc", p.Name(), "fd", fd.Name()))
			if lErr == nil && lk == targetLink {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		pid = pNum
		if rawCmd, cErr := os.ReadFile(filepath.Join("/proc", p.Name(), "cmdline")); cErr == nil {
			parts := bytes.Split(bytes.TrimRight(rawCmd, "\x00"), []byte{0})
			sParts := make([]string, 0, len(parts))
			for _, pt := range parts {
				sParts = append(sParts, string(pt))
			}
			cmdline = strings.Join(sParts, " ")
		}
		// Build up to 3-level parent process chain
		var chainParts []string
		cur := pid
		for depth := 0; depth < 4 && cur > 1; depth++ {
			statBytes, sErr := os.ReadFile(filepath.Join("/proc", strconv.Itoa(cur), "stat"))
			if sErr != nil {
				break
			}
			s := string(statBytes)
			lPar := strings.IndexByte(s, '(')
			rPar := strings.LastIndexByte(s, ')')
			if lPar < 0 || rPar <= lPar {
				break
			}
			comm := s[lPar+1 : rPar]
			rest := strings.Fields(s[rPar+2:])
			chainParts = append([]string{fmt.Sprintf("%s (pid %d)", comm, cur)}, chainParts...)
			if len(rest) < 2 {
				break
			}
			ppid, _ := strconv.Atoi(rest[1])
			cur = ppid
		}
		chain = strings.Join(chainParts, " → ")
		return pid, cmdline, chain
	}
	return 0, "", ""
}

func getOriginalDst(tc *net.TCPConn) (string, int, error) {
	if runtime.GOOS != "linux" {
		return "", 0, fmt.Errorf("SO_ORIGINAL_DST requires linux")
	}
	rawConn, err := tc.SyscallConn()
	if err != nil {
		return "", 0, err
	}
	const soOriginalDst = 80
	var addr [16]byte
	var sockErr error
	err = rawConn.Control(func(fd uintptr) {
		addrLen := uint32(len(addr))
		_, _, e1 := syscall.Syscall6(
			syscall.SYS_GETSOCKOPT,
			fd,
			uintptr(syscall.SOL_IP),
			uintptr(soOriginalDst),
			uintptr(unsafe.Pointer(&addr[0])),
			uintptr(unsafe.Pointer(&addrLen)),
			0,
		)
		if e1 != 0 {
			sockErr = e1
		}
	})
	if err != nil {
		return "", 0, err
	}
	if sockErr != nil {
		return "", 0, sockErr
	}
	port := int(binary.BigEndian.Uint16(addr[2:4]))
	ip := net.IPv4(addr[4], addr[5], addr[6], addr[7]).String()
	return ip, port, nil
}

type countingWriter struct {
	w       io.Writer
	counter *atomic.Uint64
}

func (cw countingWriter) Write(p []byte) (int, error) {
	n, err := cw.w.Write(p)
	if n > 0 {
		cw.counter.Add(uint64(n))
	}
	return n, err
}

func pushGuestAudit(ev guestAuditEvent) {
	auditMu.Lock()
	defer auditMu.Unlock()
	guestAuditSeq++
	if ev.ID == "" {
		ev.ID = fmt.Sprintf("gaudit-%d-%d", time.Now().UnixMilli(), guestAuditSeq)
	}
	if ev.Ts == 0 {
		ev.Ts = time.Now().UnixMilli()
	}
	if len(guestAuditQueue) >= 500 {
		guestAuditQueue = guestAuditQueue[1:]
	}
	guestAuditQueue = append(guestAuditQueue, ev)
}

func drainGuestAudits() []guestAuditEvent {
	auditMu.Lock()
	defer auditMu.Unlock()
	if len(guestAuditQueue) == 0 {
		return []guestAuditEvent{}
	}
	out := make([]guestAuditEvent, len(guestAuditQueue))
	copy(out, guestAuditQueue)
	guestAuditQueue = guestAuditQueue[:0]
	return out
}

func matchGuestBlocklist(ipStr string, rules []blockRule) *blockRule {
	ip := net.ParseIP(strings.TrimSpace(ipStr))
	if ip == nil {
		return nil
	}
	for i := range rules {
		r := &rules[i]
		if r.Enabled != nil && !*r.Enabled {
			continue
		}
		_, ipNet, err := net.ParseCIDR(strings.TrimSpace(r.CIDR))
		if err == nil && ipNet.Contains(ip) {
			return r
		}
	}
	return nil
}

func markedDialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{
		Timeout: timeout,
		Control: func(_ string, _ string, c syscall.RawConn) error {
			return c.Control(func(fd uintptr) {
				_ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_MARK, egressBypassMark)
			})
		},
	}
}

func probeHostVsockEgress() bool {
	c, err := dialVsockHost(egressHostVsockPort)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func ensureLocalEgressListeners() {
	egressServices.Do(func() {
		// 1. Local UDP DNS forwarder on 127.0.0.1:53 -> vsock:5005 (with SO_MARK upstream fallback)
		if pc, err := net.ListenPacket("udp", "127.0.0.1:53"); err == nil {
			go func() {
				buf := make([]byte, 4096)
				for {
					n, clientAddr, rErr := pc.ReadFrom(buf)
					if rErr != nil || n == 0 {
						continue
					}
					pkt := make([]byte, n)
					copy(pkt, buf[:n])
					go func(q []byte, addr net.Addr) {
						egressMu.RLock()
						online := egressOnline
						vmName := egressVmName
						dnsServers := append([]string(nil), egressDns...)
						egressMu.RUnlock()
						if !online {
							return
						}
						if vc, dErr := dialVsockHost(egressHostVsockPort); dErr == nil {
							defer vc.Close()
							hdr, _ := json.Marshal(egressHeader{
								Kind:        "dns",
								VmName:      vmName,
								DnsQueryB64: base64.StdEncoding.EncodeToString(q),
							})
							_, _ = vc.Write(append(hdr, '\n'))
							if line, lErr := bufio.NewReader(vc).ReadBytes('\n'); lErr == nil {
								var res struct {
									Ok         bool   `json:"ok"`
									DnsRespB64 string `json:"dnsRespB64"`
								}
								if json.Unmarshal(bytes.TrimSpace(line), &res) == nil && res.Ok {
									if rawAns, decErr := base64.StdEncoding.DecodeString(res.DnsRespB64); decErr == nil {
										rememberDnsMappings(rawAns)
										_, _ = pc.WriteTo(rawAns, addr)
										return
									}
								}
							}
						}
						// Fallback: forward UDP DNS via SO_MARK-bypassed socket
						if len(dnsServers) == 0 {
							dnsServers = []string{"1.1.1.1", "8.8.8.8"}
						}
						dl := markedDialer(2 * time.Second)
						for _, srv := range dnsServers {
							uc, uErr := dl.Dial("udp", net.JoinHostPort(strings.TrimSpace(srv), "53"))
							if uErr != nil {
								continue
							}
							_ = uc.SetDeadline(time.Now().Add(2 * time.Second))
							_, _ = uc.Write(q)
							ans := make([]byte, 4096)
							an, aErr := uc.Read(ans)
							_ = uc.Close()
							if aErr == nil && an > 0 {
								rememberDnsMappings(ans[:an])
								_, _ = pc.WriteTo(ans[:an], addr)
								return
							}
						}
					}(pkt, clientAddr)
				}
			}()
		}

		// 2. Transparent TCP redirect listener on 127.0.0.1:15081 -> vsock:5005 (or local CIDR gate + SO_MARK egress)
		if tLn, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", transparentPort)); err == nil {
			go func() {
				for {
					c, aErr := tLn.Accept()
					if aErr != nil {
						continue
					}
					go func(conn net.Conn) {
						defer conn.Close()
						tc, ok := conn.(*net.TCPConn)
						if !ok {
							return
						}
						dstIP, dstPort, oErr := getOriginalDst(tc)
						if oErr != nil || dstPort == transparentPort {
							return
						}
						srcPort := 0
						if tcpSrc, ok := tc.RemoteAddr().(*net.TCPAddr); ok {
							srcPort = tcpSrc.Port
						}
						pid, cmdline, chain := resolveSocketProcess(srcPort)

						egressMu.RLock()
						online := egressOnline
						mode := egressMode
						vmName := egressVmName
						domainHint := dnsDomainByIP[dstIP]
						rules := append([]blockRule(nil), egressBlocklist...)
						egressMu.RUnlock()

						if mode == "vsock-proxy" {
							if vc, dErr := dialVsockHost(egressHostVsockPort); dErr == nil {
								defer vc.Close()
								kind := "tcp"
								if !online {
									kind = "audit-offline"
								}
								hdr, _ := json.Marshal(egressHeader{
									Kind:         kind,
									VmName:       vmName,
									TargetHost:   dstIP,
									TargetPort:   dstPort,
									DomainHint:   domainHint,
									Pid:          pid,
									Cmdline:      cmdline,
									ProcessChain: chain,
								})
								_, _ = vc.Write(append(hdr, '\n'))

								vReader := bufio.NewReaderSize(vc, 16*1024)
								respLine, rErr := vReader.ReadBytes('\n')
								if rErr != nil {
									return
								}
								var status struct {
									Ok bool `json:"ok"`
								}
								if json.Unmarshal(bytes.TrimSpace(respLine), &status) != nil || !status.Ok {
									return
								}

								done := make(chan struct{}, 2)
								go func() {
									_, _ = io.Copy(countingWriter{w: vc, counter: &vsockTxBytes}, tc)
									_ = vc.Close()
									done <- struct{}{}
								}()
								go func() {
									_, _ = io.Copy(countingWriter{w: tc, counter: &vsockRxBytes}, vReader)
									_ = tc.Close()
									done <- struct{}{}
								}()
								<-done
								_ = vc.Close()
								_ = tc.Close()
								<-done
								return
							}
						}

						// Local transparent CIDR gate & SO_MARK outbound proxy
						targetDesc := fmt.Sprintf("TCP %s:%d", dstIP, dstPort)
						if domainHint != "" {
							targetDesc = fmt.Sprintf("TCP %s (%s:%d)", domainHint, dstIP, dstPort)
						}
						if !online {
							pushGuestAudit(guestAuditEvent{
								VmName:       vmName,
								Event:        "禁止联网实例发起出网连接被阻断",
								Target:       targetDesc,
								RuleName:     "实例离线断网隔离策略",
								RuleCIDR:     "0.0.0.0/0",
								Layer:        "沙箱内核透明网关阻断",
								Cmdline:      cmdline,
								ProcessChain: chain,
							})
							return
						}
						if matched := matchGuestBlocklist(dstIP, rules); matched != nil {
							pushGuestAudit(guestAuditEvent{
								VmName:       vmName,
								Event:        fmt.Sprintf("访问屏蔽网段地址被阻断 (%s)", matched.Name),
								Target:       targetDesc,
								RuleName:     matched.Name,
								RuleCIDR:     matched.CIDR,
								Layer:        "沙箱受控出网网关阻断",
								Cmdline:      cmdline,
								ProcessChain: chain,
							})
							return
						}

						upConn, uErr := markedDialer(8 * time.Second).Dial("tcp", net.JoinHostPort(dstIP, strconv.Itoa(dstPort)))
						if uErr != nil {
							return
						}
						defer upConn.Close()
						done := make(chan struct{}, 2)
						go func() {
							_, _ = io.Copy(countingWriter{w: upConn, counter: &vsockTxBytes}, tc)
							_ = upConn.Close()
							done <- struct{}{}
						}()
						go func() {
							_, _ = io.Copy(countingWriter{w: tc, counter: &vsockRxBytes}, upConn)
							_ = tc.Close()
							done <- struct{}{}
						}()
						<-done
						_ = upConn.Close()
						_ = tc.Close()
						<-done
					}(c)
				}
			}()
		}
	})
}

func configureGuestNetwork(online bool, mode, vmName, cidr, gateway string, dns []string, blocklist []blockRule) error {
	if mode == "" {
		mode = "vsock-proxy"
	}
	if vmName == "" {
		vmName = "dsh-hv-sandbox"
	}
	if len(dns) == 0 {
		dns = []string{"1.1.1.1", "8.8.8.8"}
	}
	if len(blocklist) == 0 {
		blocklist = append([]blockRule(nil), defaultGuestBlocklist...)
	}
	egressMu.Lock()
	egressOnline = online
	egressMode = mode
	egressVmName = vmName
	egressDns = append([]string(nil), dns...)
	egressBlocklist = append([]blockRule(nil), blocklist...)
	egressMu.Unlock()

	// Find physical/Hyper-V vNIC if present
	iface := ""
	if ents, err := os.ReadDir("/sys/class/net"); err == nil {
		for _, e := range ents {
			if e.Name() != "lo" && e.Name() != "dsh0" {
				iface = e.Name()
				break
			}
		}
	}

	ensureLocalEgressListeners()

	hostVsockReady := online && mode == "vsock-proxy" && probeHostVsockEgress()

	if online && !hostVsockReady {
		// Configure isolated NIC route while keeping transparent CIDR + raw-command audit gate active
		_ = exec.Command("ip", "link", "del", "dsh0").Run()
		if cidr == "" {
			cidr = "100.64.240.10/24"
		}
		if gateway == "" {
			gateway = "100.64.240.1"
		}
		if iface != "" {
			_ = exec.Command("ip", "link", "set", iface, "up").Run()
			_ = exec.Command("ip", "addr", "flush", "dev", iface).Run()
			if out, err := exec.Command("ip", "addr", "add", cidr, "dev", iface).CombinedOutput(); err != nil {
				return fmt.Errorf("ip addr add: %v: %s", err, strings.TrimSpace(string(out)))
			}
			_ = exec.Command("ip", "route", "replace", "default", "via", gateway, "dev", iface).Run()
		}
	} else {
		// Pure vsock-proxy (host vsock:5005 active) or offline mode: keep eth0 physically down
		if iface != "" {
			_ = exec.Command("ip", "addr", "flush", "dev", iface).Run()
			_ = exec.Command("ip", "link", "set", iface, "down").Run()
		}
		_ = exec.Command("ip", "link", "add", "dsh0", "type", "dummy").Run()
		_ = exec.Command("ip", "addr", "replace", "198.18.0.2/30", "dev", "dsh0").Run()
		_ = exec.Command("ip", "link", "set", "dsh0", "up").Run()
		_ = exec.Command("ip", "route", "replace", "default", "dev", "dsh0").Run()
	}

	// Install transparent TCP redirect (excluding SO_MARK 0x5055 upstream proxy sockets & 127.0.0.0/8)
	_ = exec.Command("iptables", "-t", "nat", "-N", "DSH_HV_EGRESS").Run()
	_ = exec.Command("iptables", "-t", "nat", "-F", "DSH_HV_EGRESS").Run()
	_ = exec.Command("iptables", "-t", "nat", "-A", "DSH_HV_EGRESS", "-m", "mark", "--mark", fmt.Sprintf("0x%x", egressBypassMark), "-j", "RETURN").Run()
	_ = exec.Command("iptables", "-t", "nat", "-A", "DSH_HV_EGRESS", "-d", "127.0.0.0/8", "-j", "RETURN").Run()
	_ = exec.Command("iptables", "-t", "nat", "-A", "DSH_HV_EGRESS", "-p", "tcp", "-j", "REDIRECT", "--to-ports", strconv.Itoa(transparentPort)).Run()
	if exec.Command("iptables", "-t", "nat", "-C", "OUTPUT", "-p", "tcp", "-j", "DSH_HV_EGRESS").Run() != nil {
		_ = exec.Command("iptables", "-t", "nat", "-A", "OUTPUT", "-p", "tcp", "-j", "DSH_HV_EGRESS").Run()
	}

	// Block non-TCP (ICMP ping, raw UDP) packets targeting blocked CIDRs at kernel OUTPUT filter
	_ = exec.Command("iptables", "-N", "DSH_HV_FILTER").Run()
	_ = exec.Command("iptables", "-F", "DSH_HV_FILTER").Run()
	_ = exec.Command("iptables", "-A", "DSH_HV_FILTER", "-m", "mark", "--mark", fmt.Sprintf("0x%x", egressBypassMark), "-j", "RETURN").Run()
	_ = exec.Command("iptables", "-A", "DSH_HV_FILTER", "-d", "127.0.0.0/8", "-j", "RETURN").Run()
	if !online {
		_ = exec.Command("iptables", "-A", "DSH_HV_FILTER", "!", "-p", "tcp", "-j", "REJECT").Run()
	} else {
		for _, r := range blocklist {
			if (r.Enabled == nil || *r.Enabled) && strings.TrimSpace(r.CIDR) != "" {
				_ = exec.Command("iptables", "-A", "DSH_HV_FILTER", "!", "-p", "tcp", "-d", strings.TrimSpace(r.CIDR), "-j", "REJECT").Run()
			}
		}
	}
	if exec.Command("iptables", "-C", "OUTPUT", "-j", "DSH_HV_FILTER").Run() != nil {
		_ = exec.Command("iptables", "-A", "OUTPUT", "-j", "DSH_HV_FILTER").Run()
	}

	_ = os.Remove("/etc/resolv.conf")
	if online {
		return os.WriteFile("/etc/resolv.conf", []byte("nameserver 127.0.0.1\noptions timeout:2 attempts:2\n"), 0o644)
	}
	return os.WriteFile("/etc/resolv.conf", []byte("# offline sandbox\n"), 0o644)
}

func reconcileStaleNinePMounts(desiredTargets map[string]bool) []string {
	var unmounted []string
	data, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return unmounted
	}
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 3 || f[2] != "9p" {
			continue
		}
		mp := f[1]
		if !strings.HasPrefix(mp, "/workspace/") && !strings.HasPrefix(mp, "/opt/dsh-hv/skills/") {
			continue
		}
		if desiredTargets[mp] {
			continue
		}
		_ = exec.Command("umount", "-l", mp).Run()
		_ = os.Remove(mp)
		unmounted = append(unmounted, mp)
	}
	return unmounted
}

func inspectActiveMounts() []map[string]any {
	var out []map[string]any
	data, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 4 || f[2] != "9p" {
			continue
		}
		mp := f[1]
		if !strings.HasPrefix(mp, "/workspace/") && !strings.HasPrefix(mp, "/opt/dsh-hv/skills/") {
			continue
		}
		var st syscall.Statfs_t
		healthy := syscall.Statfs(mp, &st) == nil
		out = append(out, map[string]any{
			"guestPath": mp,
			"options":   f[3],
			"healthy":   healthy,
		})
	}
	return out
}

func scanAgentExtensions(allowInstall bool) []map[string]any {
	mode := os.FileMode(0o755)
	if !allowInstall {
		mode = 0o555
	}
	var items []map[string]any
	for _, bucket := range []string{"skills", "mcps", "plugins"} {
		dir := filepath.Join(agentExtRoot, bucket)
		_ = os.MkdirAll(dir, 0o755)
		_ = os.Chmod(dir, mode)
		ents, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range ents {
			if !e.IsDir() && !strings.HasSuffix(e.Name(), ".json") {
				continue
			}
			name := strings.TrimSuffix(e.Name(), ".json")
			items = append(items, map[string]any{
				"bucket":    bucket,
				"name":      name,
				"guestPath": filepath.Join(dir, e.Name()),
			})
		}
	}
	return items
}

type seedSkillFile struct {
	RelPath    string `json:"relPath"`
	ContentB64 string `json:"contentB64"`
}

type seedSkillBundle struct {
	Name  string          `json:"name"`
	Files []seedSkillFile `json:"files"`
}

func safeGatewayRelPath(baseDir, rel string) (string, error) {
	cleaned := filepath.Clean(strings.TrimLeft(strings.ReplaceAll(rel, "\\", "/"), "/"))
	if cleaned == "." || cleaned == "" || strings.HasPrefix(cleaned, "..") {
		return "", fmt.Errorf("invalid relative path: %q", rel)
	}
	full := filepath.Join(baseDir, cleaned)
	prefix := filepath.Clean(baseDir) + string(os.PathSeparator)
	if !strings.HasPrefix(full, prefix) {
		return "", fmt.Errorf("path escapes skill directory: %q", rel)
	}
	return full, nil
}

func seedGatewayAssets(skills []seedSkillBundle, mcpsJson string) (map[string]any, error) {
	skillsRoot := filepath.Join(gatewayRoot, "skills")
	pluginsRoot := filepath.Join(gatewayRoot, "plugins")
	if err := os.MkdirAll(skillsRoot, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(pluginsRoot, 0o755); err != nil {
		return nil, err
	}
	copiedSkills := 0
	for _, sk := range skills {
		if !aliasRe.MatchString(sk.Name) {
			continue
		}
		destDir := filepath.Join(skillsRoot, sk.Name)
		_ = os.RemoveAll(destDir)
		if err := os.MkdirAll(destDir, 0o755); err != nil {
			return nil, err
		}
		for _, f := range sk.Files {
			targetFile, err := safeGatewayRelPath(destDir, f.RelPath)
			if err != nil {
				continue
			}
			rawBytes, err := base64.StdEncoding.DecodeString(f.ContentB64)
			if err != nil {
				continue
			}
			_ = os.MkdirAll(filepath.Dir(targetFile), 0o755)
			_ = os.WriteFile(targetFile, rawBytes, 0o644)
		}
		copiedSkills++
	}
	if strings.TrimSpace(mcpsJson) != "" {
		mcpsFile := filepath.Join(gatewayRoot, "mcps.json")
		if err := os.WriteFile(mcpsFile, []byte(mcpsJson), 0o644); err != nil {
			return nil, err
		}
	}
	return map[string]any{"ok": true, "copiedSkills": copiedSkills}, nil
}

func scanGatewayCatalog(allowInstall bool) map[string]any {
	mode := os.FileMode(0o755)
	if !allowInstall {
		mode = 0o555
	}
	skillsRoot := filepath.Join(gatewayRoot, "skills")
	pluginsRoot := filepath.Join(gatewayRoot, "plugins")
	_ = os.MkdirAll(skillsRoot, 0o755)
	_ = os.MkdirAll(pluginsRoot, 0o755)
	_ = os.Chmod(skillsRoot, mode)
	_ = os.Chmod(pluginsRoot, mode)

	var skills []map[string]any
	if ents, err := os.ReadDir(skillsRoot); err == nil {
		for _, e := range ents {
			if !e.IsDir() {
				continue
			}
			mdFile := filepath.Join(skillsRoot, e.Name(), "SKILL.md")
			b, err := os.ReadFile(mdFile)
			if err != nil {
				continue
			}
			content := string(b)
			if len(content) > 256*1024 {
				content = content[:256*1024]
			}
			skills = append(skills, map[string]any{
				"name":      e.Name(),
				"guestPath": filepath.Join(skillsRoot, e.Name()),
				"sizeBytes": len(b),
				"content":   content,
			})
		}
	}

	var plugins []map[string]any
	pkgFile := filepath.Join(pluginsRoot, "package.json")
	if b, err := os.ReadFile(pkgFile); err == nil {
		var pj struct {
			Dependencies map[string]string `json:"dependencies"`
		}
		if json.Unmarshal(b, &pj) == nil {
			for depName := range pj.Dependencies {
				modDir := filepath.Join(pluginsRoot, "node_modules", filepath.FromSlash(depName))
				modPjBytes, err := os.ReadFile(filepath.Join(modDir, "package.json"))
				version := "latest"
				desc := ""
				if err == nil {
					var modPj struct {
						Version     string `json:"version"`
						Description string `json:"description"`
					}
					if json.Unmarshal(modPjBytes, &modPj) == nil {
						if modPj.Version != "" {
							version = modPj.Version
						}
						desc = modPj.Description
					}
				}
				plugins = append(plugins, map[string]any{
					"packageName": depName,
					"version":     version,
					"description": desc,
					"guestPath":   modDir,
				})
			}
		}
	}

	mcpsRaw := ""
	if b, err := os.ReadFile(filepath.Join(gatewayRoot, "mcps.json")); err == nil {
		mcpsRaw = string(b)
	}

	return map[string]any{
		"skills":          skills,
		"plugins":         plugins,
		"mcpsJson":        mcpsRaw,
		"agentExtensions": scanAgentExtensions(allowInstall),
	}
}

func installVmMarketPlugin(spec string) (map[string]any, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" || strings.ContainsAny(spec, ";&|`$\n\r") {
		return nil, fmt.Errorf("invalid plugin install spec: %q", spec)
	}
	pluginsRoot := filepath.Join(gatewayRoot, "plugins")
	if err := os.MkdirAll(pluginsRoot, 0o755); err != nil {
		return nil, err
	}
	pkgJsonPath := filepath.Join(pluginsRoot, "package.json")
	if _, err := os.Stat(pkgJsonPath); err != nil {
		initPkg := `{"name":"dsh-hv-gateway-plugins","private":true,"dependencies":{}}` + "\n"
		if err := os.WriteFile(pkgJsonPath, []byte(initPkg), 0o644); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "npm", "install", "--prefix", pluginsRoot, "--save", "--no-audit", "--no-fund", spec)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("vm npm install failed: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return scanGatewayCatalog(true), nil
}

func uninstallVmMarketPlugin(pkgName string) (map[string]any, error) {
	pkgName = strings.TrimSpace(pkgName)
	if pkgName == "" || strings.ContainsAny(pkgName, ";&|`$\n\r") {
		return nil, fmt.Errorf("invalid plugin package name: %q", pkgName)
	}
	pluginsRoot := filepath.Join(gatewayRoot, "plugins")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "npm", "uninstall", "--prefix", pluginsRoot, "--no-audit", "--no-fund", pkgName)
	_, _ = cmd.CombinedOutput()
	_ = os.RemoveAll(filepath.Join(pluginsRoot, "node_modules", filepath.FromSlash(pkgName)))
	return scanGatewayCatalog(true), nil
}

func handleRPC(method string, raw json.RawMessage) (any, error) {
	switch method {
	case "ping":
		return map[string]any{"ok": true, "version": agentVersion, "ts": time.Now().UnixMilli()}, nil
	case "metrics.guest":
		return readGuestMetrics(), nil
	case "mounts.inspect":
		return map[string]any{"mounts": inspectActiveMounts()}, nil
	case "extensions.scan":
		var p struct {
			AllowInstall bool `json:"allowInstall"`
		}
		p.AllowInstall = true
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &p)
		}
		return map[string]any{"items": scanAgentExtensions(p.AllowInstall)}, nil
	case "gateway.seed":
		var p struct {
			Skills   []seedSkillBundle `json:"skills"`
			McpsJson string            `json:"mcpsJson"`
		}
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &p); err != nil {
				return nil, err
			}
		}
		return seedGatewayAssets(p.Skills, p.McpsJson)
	case "gateway.removeAsset":
		var p struct {
			Kind     string `json:"kind"`
			Name     string `json:"name"`
			McpsJson string `json:"mcpsJson"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		if p.Kind == "skill" && aliasRe.MatchString(p.Name) {
			_ = os.RemoveAll(filepath.Join(gatewayRoot, "skills", p.Name))
		}
		if p.McpsJson != "" {
			_ = os.WriteFile(filepath.Join(gatewayRoot, "mcps.json"), []byte(p.McpsJson), 0o644)
		}
		return map[string]any{"ok": true}, nil
	case "gateway.scan":
		var p struct {
			AllowInstall bool `json:"allowInstall"`
		}
		p.AllowInstall = true
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &p)
		}
		return scanGatewayCatalog(p.AllowInstall), nil
	case "gateway.installPlugin":
		var p struct {
			Spec string `json:"spec"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return installVmMarketPlugin(p.Spec)
	case "gateway.uninstallPlugin":
		var p struct {
			PackageName string `json:"packageName"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return uninstallVmMarketPlugin(p.PackageName)
	case "audit.drain":
		return drainGuestAudits(), nil
	case "disk.configure":
		var p struct {
			DiskGB int `json:"diskGB"`
		}
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &p)
		}
		// Expand root partition & ext4 filesystem online whenever the backing VHDX exceeds current partition size
		_ = exec.Command("growpart", "/dev/sda", "1").Run()
		_ = exec.Command("resize2fs", "/dev/sda1").Run()
		var st syscall.Statfs_t
		rootTotalGB := 0.0
		if err := syscall.Statfs("/", &st); err == nil {
			rootTotalGB = float64(st.Blocks*uint64(st.Bsize)) / (1024 * 1024 * 1024)
		}
		return map[string]any{"ok": true, "requestedDiskGB": p.DiskGB, "rootTotalGB": rootTotalGB}, nil
	case "net.configure":
		var p struct {
			Online     *bool       `json:"online"`
			EgressMode string      `json:"egressMode"`
			VmName     string      `json:"vmName"`
			CIDR       string      `json:"cidr"`
			Gateway    string      `json:"gateway"`
			DNS        []string    `json:"dns"`
			Blocklist  []blockRule `json:"blocklist"`
		}
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &p)
		}
		online := true
		if p.Online != nil {
			online = *p.Online
		}
		if err := configureGuestNetwork(online, p.EgressMode, p.VmName, p.CIDR, p.Gateway, p.DNS, p.Blocklist); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "online": online, "egressMode": p.EgressMode}, nil
	case "mount.sync":
		var p struct {
			Mounts  []mountSpec `json:"mounts"`
			NinePFD string      `json:"ninepAddr"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		addr := strings.TrimSpace(p.NinePFD)
		if addr == "" || addr == "vsock" {
			addr = "127.0.0.1"
		}
		desired := make(map[string]bool, len(p.Mounts))
		for _, m := range p.Mounts {
			if t, tErr := mountTarget(m); tErr == nil {
				desired[t] = true
			}
		}
		cleaned := reconcileStaleNinePMounts(desired)

		results := make([]map[string]any, 0, len(p.Mounts))
		for _, m := range p.Mounts {
			target, err := mountTarget(m)
			if err != nil {
				results = append(results, map[string]any{"alias": m.Alias, "ok": false, "error": err.Error()})
				continue
			}
			_ = os.MkdirAll(target, 0o755)
			for i := 0; i < 4 && exec.Command("mountpoint", "-q", target).Run() == nil; i++ {
				_ = exec.Command("umount", "-l", target).Run()
			}
			opts := fmt.Sprintf("trans=tcp,port=%d,version=9p2000.L,msize=65536,cache=none,aname=%s", bridgeBindPort, m.ID)
			if m.Mode == "ro" || m.Kind == "skill" {
				opts += ",ro"
			}
			cmd := exec.Command("mount", "-t", "9p", "-o", opts, addr, target)
			if out, err := cmd.CombinedOutput(); err != nil {
				results = append(results, map[string]any{"alias": m.Alias, "target": target, "ok": false, "error": strings.TrimSpace(string(out))})
				continue
			}
			results = append(results, map[string]any{"alias": m.Alias, "target": target, "mode": m.Mode, "ok": true})
		}
		return map[string]any{"ok": true, "results": results, "cleaned": cleaned}, nil
	case "mount.unmount":
		var p mountSpec
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		target, err := mountTarget(p)
		if err != nil {
			return nil, err
		}
		_ = exec.Command("umount", "-l", target).Run()
		_ = os.Remove(target)
		return map[string]any{"ok": true, "target": target}, nil
	case "plugin.install":
		var p struct {
			PackageName string `json:"packageName"`
			TarZstB64   string `json:"tarZstBase64"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		safeName := strings.ReplaceAll(strings.TrimPrefix(p.PackageName, "@"), "/", "__")
		if !aliasRe.MatchString(safeName) {
			return nil, fmt.Errorf("invalid plugin package name: %q", p.PackageName)
		}
		dest := filepath.Join("/var/lib/dsh-hv/plugins", safeName)
		if err := os.MkdirAll(dest, 0o755); err != nil {
			return nil, err
		}
		payload, err := base64.StdEncoding.DecodeString(p.TarZstB64)
		if err != nil {
			return nil, err
		}
		tmpFile := filepath.Join(os.TempDir(), safeName+".tar.zst")
		if err := os.WriteFile(tmpFile, payload, 0o600); err != nil {
			return nil, err
		}
		defer os.Remove(tmpFile)
		cmd := exec.Command("tar", "--zstd", "-xf", tmpFile, "-C", dest)
		if out, err := cmd.CombinedOutput(); err != nil {
			return nil, fmt.Errorf("extract plugin bundle: %v: %s", err, strings.TrimSpace(string(out)))
		}
		return map[string]any{"ok": true, "dest": dest}, nil
	case "plugin.remove":
		var p struct {
			PackageName string `json:"packageName"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		safeName := strings.ReplaceAll(strings.TrimPrefix(p.PackageName, "@"), "/", "__")
		if !aliasRe.MatchString(safeName) {
			return nil, fmt.Errorf("invalid plugin package name: %q", p.PackageName)
		}
		dest := filepath.Join("/var/lib/dsh-hv/plugins", safeName)
		_ = os.RemoveAll(dest)
		return map[string]any{"ok": true}, nil
	default:
		return nil, fmt.Errorf("unknown guest RPC method: %s", method)
	}
}

func serveConn(c io.ReadWriteCloser) {
	defer c.Close()
	scanner := bufio.NewScanner(c)
	scanner.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	enc := json.NewEncoder(c)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			_ = enc.Encode(response{Error: err.Error()})
			continue
		}
		res, err := handleRPC(req.Method, req.Params)
		if err != nil {
			_ = enc.Encode(response{ID: req.ID, Error: err.Error()})
			continue
		}
		_ = enc.Encode(response{ID: req.ID, Result: res})
	}
}

func main() {
	showVersion := flag.Bool("version", false, "Print version and exit")
	selfCheck := flag.Bool("self-check", false, "Run capability self-check and exit")
	tcpAddr := flag.String("tcp", "", "Optional loopback TCP listen address for integration tests")
	vsockPort := flag.Uint("vsock-port", 5003, "AF_VSOCK listen port inside Linux guest")
	ninepVsockPort := flag.Uint("ninep-vsock-port", 5002, "Host AF_VSOCK port for 9p2000.L filesystem")
	hostNinepPort := flag.Uint("host-ninep-port", 0, "Alias for --ninep-vsock-port")
	ninepLocalBridge := flag.String("ninep-bridge", "127.0.0.1:15002", "Guest loopback TCP bridge for Linux 9p kernel client")
	flag.Parse()
	if *hostNinepPort != 0 {
		*ninepVsockPort = *hostNinepPort
	}

	if *showVersion {
		fmt.Printf("hv-guest-agent %s\n", agentVersion)
		return
	}
	if *selfCheck {
		m := readGuestMetrics()
		b, _ := json.Marshal(map[string]any{"ok": true, "binary": "hv-guest-agent", "version": agentVersion, "metrics": m})
		fmt.Println(string(b))
		return
	}

	_ = os.MkdirAll("/workspace", 0o755)
	_ = os.MkdirAll("/opt/dsh-hv/skills", 0o755)
	_ = os.MkdirAll("/var/lib/dsh-hv/plugins", 0o755)
	_ = os.MkdirAll(filepath.Join(gatewayRoot, "skills"), 0o755)
	_ = os.MkdirAll(filepath.Join(gatewayRoot, "plugins"), 0o755)
	_ = scanAgentExtensions(true)

	if *tcpAddr != "" {
		ln, err := net.Listen("tcp", *tcpAddr)
		if err != nil {
			log.Fatalf("listen tcp %s: %v", *tcpAddr, err)
		}
		log.Printf("hv-guest-agent %s listening on tcp %s", agentVersion, *tcpAddr)
		for {
			conn, err := ln.Accept()
			if err != nil {
				continue
			}
			go serveConn(conn)
		}
	}

	if err := startNinePBridge(*ninepLocalBridge, uint32(*ninepVsockPort)); err != nil {
		log.Printf("warning: failed to start 9p loopback bridge (%v)", err)
	}

	ln, err := listenVsock(uint32(*vsockPort))
	if err != nil {
		log.Fatalf("listen AF_VSOCK port %d: %v", *vsockPort, err)
	}
	log.Printf("hv-guest-agent %s listening on AF_VSOCK port %d", agentVersion, *vsockPort)
	for {
		conn, err := ln.Accept()
		if err != nil {
			continue
		}
		go serveConn(conn)
	}
}
