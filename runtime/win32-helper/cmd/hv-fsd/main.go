package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"

	"github.com/chengyuchen1037/dsh-to-hyperV/runtime/win32-helper/pkg/ninep"
	"github.com/chengyuchen1037/dsh-to-hyperV/runtime/win32-helper/pkg/rcledger"
	"github.com/chengyuchen1037/dsh-to-hyperV/runtime/win32-helper/pkg/vsock"
)

const version = "0.0.2"

func main() {
	showVersion := flag.Bool("version", false, "Print version and exit")
	selfCheck := flag.Bool("self-check", false, "Verify runtime capabilities and exit")
	ledgerPath := flag.String("ledger", "", "Path to persistent rc-ledger WAL file")
	controlAddr := flag.String("control", "127.0.0.1:0", "Loopback HTTP control address for hot mount updates")
	tcpAddr := flag.String("tcp", "", "Optional TCP address for 9P2000.L listener (loopback/testing)")
	hvPort := flag.Uint("hv-port", 5002, "AF_HYPERV vsock port (Windows)")
	hvVM := flag.String("hv-vm", "", "Optional VM GUID filter for AF_HYPERV listener")
	flag.Parse()

	if *showVersion {
		fmt.Printf("hv-fsd %s (%s/%s)\n", version, runtime.GOOS, runtime.GOARCH)
		return
	}
	if *selfCheck {
		fmt.Printf(`{"ok":true,"binary":"hv-fsd","version":%q,"os":%q,"arch":%q,"openRoot":true}`+"\n", version, runtime.GOOS, runtime.GOARCH)
		return
	}

	wal := *ledgerPath
	if wal == "" {
		wal = filepath.Join(os.TempDir(), "dsh-hv-rc-ledger.wal")
	}
	ledger, err := rcledger.Open(wal)
	if err != nil {
		log.Fatalf("open rc ledger: %v", err)
	}
	srv := ninep.NewServer(ledger)
	defer srv.Close()

	// Control API for dynamic mount registration and hot ro/rw/rc mode switching.
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "version": version, "exports": srv.ListExports()})
	})
	mux.HandleFunc("/exports/upsert", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var cfg ninep.ExportConfig
		if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := srv.AddOrUpdateExport(cfg); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "export": cfg})
	})
	mux.HandleFunc("/exports/mode", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			ID   string     `json:"id"`
			Mode ninep.Mode `json:"mode"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := srv.SetMode(body.ID, body.Mode); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	mux.HandleFunc("/exports/remove", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		srv.RemoveExport(body.ID)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	ctrlLn, err := net.Listen("tcp", *controlAddr)
	if err != nil {
		log.Fatalf("listen control %s: %v", *controlAddr, err)
	}
	go func() {
		log.Printf("hv-fsd control listening on http://%s", ctrlLn.Addr().String())
		_ = http.Serve(ctrlLn, mux)
	}()

	if *tcpAddr != "" {
		tcpLn, err := net.Listen("tcp", *tcpAddr)
		if err != nil {
			log.Fatalf("listen 9p tcp %s: %v", *tcpAddr, err)
		}
		log.Printf("hv-fsd 9P2000.L TCP listening on %s", tcpLn.Addr().String())
		if err := srv.ServeListener(tcpLn); err != nil {
			log.Fatalf("serve 9p tcp: %v", err)
		}
		return
	}

	if runtime.GOOS == "windows" {
		hvLn, err := vsock.ListenHyperV(*hvVM, uint32(*hvPort))
		if err != nil {
			log.Fatalf("listen AF_HYPERV port %d: %v", *hvPort, err)
		}
		defer hvLn.Close()
		log.Printf("hv-fsd 9P2000.L AF_HYPERV listening on port %d", *hvPort)
		for {
			conn, err := hvLn.Accept()
			if err != nil {
				log.Printf("accept AF_HYPERV: %v", err)
				continue
			}
			go srv.ServeConn(conn)
		}
	}

	select {}
}
