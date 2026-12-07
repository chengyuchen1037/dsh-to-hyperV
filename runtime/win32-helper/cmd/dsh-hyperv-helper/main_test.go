package main

import (
	"bufio"
	"encoding/json"
	"net"
	"path/filepath"
	"strings"
	"testing"
)

func TestSecurityGuardrails(t *testing.T) {
	if err := validateManagedVMName("dsh-hv-ubuntu-dev"); err != nil {
		t.Fatalf("expected valid managed VM name, got %v", err)
	}
	for _, bad := range []string{"my-personal-vm", "dsh-hv-", "dsh-hv-../escape", "dsh-hv-bad space"} {
		if err := validateManagedVMName(bad); err == nil {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}

	root := t.TempDir()
	okPath := filepath.Join(root, "vms", "dsh-hv-1", "disk.vhdx")
	if _, err := validateWithinWorkRoot(root, okPath); err != nil {
		t.Fatalf("expected path within workRoot to pass, got %v", err)
	}
	escapePath := filepath.Join(root, "..", "outside.vhdx")
	if _, err := validateWithinWorkRoot(root, escapePath); err == nil {
		t.Fatalf("expected escape path to be rejected")
	}
}

func TestEgressGatewayBlocksPrivateAndCustomCidrWithAudit(t *testing.T) {
	rules := append(defaultBlockRuleInputs(), netBlockRuleInput{
		Name: "文档测试屏蔽段",
		CIDR: "198.51.100.0/24",
	})
	srv := &HelperServer{
		blockRules: compileBlockRules(rules),
	}

	// Verify RFC1918 gateway IP and custom CIDR are blocked while public DNS IP is allowed
	lanGateway := net.IPv4(10, 0, 0, 1)
	if hit := srv.matchBlockedIP(lanGateway); hit == nil || hit.CIDR != "10.0.0.0/8" {
		t.Fatalf("expected RFC1918 gateway to match 10.0.0.0/8, got %+v", hit)
	}
	if hit := srv.matchBlockedIP(net.ParseIP("1.1.1.1")); hit != nil {
		t.Fatalf("expected public IP 1.1.1.1 to be allowed, got %+v", hit)
	}

	client, server := net.Pipe()
	go srv.handleEgressConn(server)

	hdr, _ := json.Marshal(egressHeader{
		Kind:         "tcp",
		VmName:       "dsh-hv-ubuntu-dev",
		TargetHost:   "198.51.100.25",
		TargetPort:   80,
		Cmdline:      "curl -sI http://198.51.100.25:80/admin",
		ProcessChain: "daemon.js -> bash (pid 101) -> curl (pid 105)",
	})
	_, _ = client.Write(append(hdr, '\n'))
	respLine, err := bufio.NewReader(client).ReadString('\n')
	_ = client.Close()
	if err != nil {
		t.Fatalf("read egress response: %v", err)
	}
	if !strings.Contains(respLine, `"blocked":true`) {
		t.Fatalf("expected blocked response, got %s", respLine)
	}

	audits := srv.drainAudit()
	if len(audits) != 1 {
		t.Fatalf("expected 1 audit record, got %d", len(audits))
	}
	if audits[0].RuleName != "文档测试屏蔽段" || !strings.Contains(audits[0].Cmdline, "curl -sI") {
		t.Fatalf("unexpected audit payload: %+v", audits[0])
	}
}
