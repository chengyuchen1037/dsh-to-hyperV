package vsock

import (
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strings"
)

// Hyper-V Linux vsock template GUID: {00000000-facb-11e6-bd58-64006a7986d3}
// Port number fills the first 32-bit little-endian Data1 field.
var hvVsockTemplate = [16]byte{
	0x00, 0x00, 0x00, 0x00, // Data1 (port LE)
	0xcb, 0xfa, // Data2: 0xfacb
	0xe6, 0x11, // Data3: 0x11e6
	0xbd, 0x58, // Data4[0..1]
	0x64, 0x00, 0x6a, 0x79, 0x86, 0xd3, // Data4[2..7]
}

// ServiceGUIDForPort returns the Windows GUID bytes and canonical string for a Linux AF_VSOCK port.
func ServiceGUIDForPort(port uint32) ([16]byte, string) {
	g := hvVsockTemplate
	binary.LittleEndian.PutUint32(g[0:4], port)
	s := fmt.Sprintf("%08x-facb-11e6-bd58-64006a7986d3", port)
	return g, s
}

// ParseGUID parses a canonical UUID string into Windows mixed-endian GUID bytes.
func ParseGUID(raw string) ([16]byte, error) {
	var out [16]byte
	clean := strings.Trim(strings.TrimSpace(raw), "{}")
	parts := strings.Split(clean, "-")
	if len(parts) != 5 {
		return out, fmt.Errorf("invalid GUID format: %s", raw)
	}
	hexStr := strings.Join(parts, "")
	if len(hexStr) != 32 {
		return out, fmt.Errorf("invalid GUID length: %s", raw)
	}
	b, err := hex.DecodeString(hexStr)
	if err != nil {
		return out, err
	}
	// Windows GUID stores Data1 (4B), Data2 (2B), Data3 (2B) in little-endian.
	out[0], out[1], out[2], out[3] = b[3], b[2], b[1], b[0]
	out[4], out[5] = b[5], b[4]
	out[6], out[7] = b[7], b[6]
	copy(out[8:], b[8:16])
	return out, nil
}
