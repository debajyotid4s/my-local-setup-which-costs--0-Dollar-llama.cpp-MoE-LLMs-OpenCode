package main

// server.go: lifecycle commands for a running llama-server. Ports of llm-stop.sh,
// llm-cancel.sh, llm-status.sh (-w) and diagnose-cancel.sh.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
)

var ssPidRe = regexp.MustCompile(`pid=(\d+)`)

// serverPIDs finds llama-server processes for port: listening socket owner first, then by name.
func serverPIDs(port string) []int {
	set := map[int]bool{}
	if out, err := exec.Command("ss", "-tlnpH", "sport = :"+port).Output(); err == nil {
		for _, m := range ssPidRe.FindAllStringSubmatch(string(out), -1) {
			set[atoiOr(m[1], 0)] = true
		}
	}
	if len(set) == 0 {
		for _, pat := range []string{"llama-server.*--port " + port, "llama-server"} {
			if out, err := exec.Command("pgrep", "-f", pat).Output(); err == nil {
				for _, f := range strings.Fields(string(out)) {
					if n := atoiOr(f, 0); n > 0 && n != os.Getpid() {
						set[n] = true
					}
				}
			}
			if len(set) > 0 {
				break
			}
		}
	}
	delete(set, 0)
	var pids []int
	for p := range set {
		pids = append(pids, p)
	}
	sort.Ints(pids)
	return pids
}

func alive(pid int) bool { return syscall.Kill(pid, 0) == nil }

// saveMainSlot saves slot 0 as main.slot so the next `up` restores it (ADR-025).
// Skipped for a busy slot or a prompt shorter than LLM_SLOT_MIN_TOKENS.
func saveMainSlot(base string) {
	slots, err := fetchSlots(base)
	if err != nil {
		return
	}
	for _, s := range slots {
		if s.ID != 0 {
			continue
		}
		if s.IsProcessing {
			fmt.Println("Slot 0 is busy; not saving it.")
			return
		}
		if s.NPromptTok < atoiOr(envDefault("LLM_SLOT_MIN_TOKENS", "4096"), 4096) {
			return
		}
		fmt.Printf("Saving slot 0 (~%d tokens) for restore on next start...\n", s.NPromptTok)
		var out map[string]any
		if err := httpJSON("POST", base+"/slots/0?action=save", map[string]string{"filename": "main.slot"}, 300*time.Second, &out); err != nil {
			fmt.Println("  slot save failed or unsupported (server without --slot-save-path?); continuing.")
			return
		}
		fmt.Printf("  saved: %v\n", out)
	}
}

func cmdStop(args []string) error {
	port, graceful := serverPort(), true
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--force":
			graceful = false
		case "--port":
			if i+1 < len(args) {
				port = args[i+1]
				i++
			}
		default:
			return fmt.Errorf("usage: wakeupdas stop [--force] [--port PORT]")
		}
	}
	const timeout = 30
	if graceful {
		fmt.Printf("Stopping llama-server (graceful, %ds timeout)...\n", timeout)
	} else {
		fmt.Println("Force-killing llama-server...")
	}
	pids := serverPIDs(port)
	if len(pids) == 0 {
		fmt.Printf("No llama-server process found on port %s.\n", port)
		return nil
	}
	fmt.Printf("Found PIDs: %v\n", pids)
	if graceful && envDefault("LLM_SLOT_PERSIST", "1") == "1" {
		saveMainSlot("http://" + envDefault("LLM_HOST", "127.0.0.1") + ":" + port)
	}
	if graceful {
		for _, p := range pids {
			fmt.Printf("  Sending SIGTERM to %d...\n", p)
			_ = syscall.Kill(p, syscall.SIGTERM)
		}
		for waited := 0; waited < timeout; {
			any := false
			for _, p := range pids {
				any = any || alive(p)
			}
			if !any {
				fmt.Println("Server stopped cleanly.")
				return nil
			}
			time.Sleep(time.Second)
			waited++
			if waited%5 == 0 {
				fmt.Printf("  Waiting... (%d/%ds)\n", waited, timeout)
			}
		}
		fmt.Printf("Graceful shutdown timed out after %ds. Force-killing...\n", timeout)
	}
	for _, p := range pids {
		if alive(p) {
			fmt.Printf("  Sending SIGKILL to %d...\n", p)
			_ = syscall.Kill(p, syscall.SIGKILL)
		}
	}
	time.Sleep(time.Second)
	if conn, err := net.DialTimeout("tcp", "127.0.0.1:"+port, time.Second); err == nil {
		conn.Close()
		return fmt.Errorf("port %s still in use; check for stale processes", port)
	}
	fmt.Printf("Port %s is free.\n", port)
	return nil
}

// cmdCancel stops the current computation without a restart by destroying the TCP connections
// to the server port (llama.cpp frees a slot when its connection closes). Needs root + ss -K.
func cmdCancel(args []string) error {
	port := serverPort()
	out, _ := exec.Command("sudo", "ss", "-K", "state", "established",
		fmt.Sprintf("( sport = :%s or dport = :%s )", port, port)).CombinedOutput()
	if len(strings.TrimSpace(string(out))) > 0 {
		fmt.Printf("closed connections on port %s; check with `wakeupdas status`\n", port)
		return nil
	}
	fmt.Fprintln(os.Stderr, "no connection was destroyed (none open, or ss -K is unsupported on this kernel).")
	return fmt.Errorf("fallback: wakeupdas stop && wakeupdas up")
}

// printSlotActivity is the llm-status.sh view: each slot busy/idle plus the last prefill line.
func printSlotActivity(base string) {
	slots, err := fetchSlots(base)
	if err != nil {
		return
	}
	for _, s := range slots {
		state := "idle"
		if s.IsProcessing {
			state = "BUSY"
		}
		fmt.Printf("           slot %d: %s  n_ctx=%d n_past=%d\n", s.ID, state, s.NCtx, s.NPast)
	}
	if lp := logFilePath(); lp != "" {
		if last := lastLineMatching(lp, "prompt processing progress"); last != "" {
			if i := strings.LastIndex(last, "| "); i >= 0 {
				last = last[i+2:]
			}
			fmt.Printf("prefill:   %s\n", strings.TrimSpace(last))
		}
	}
}

// cmdDiagnoseCancel answers "does llama-server free its slot when a client disconnects
// mid-prefill?". It REPLACES slot 0's cached prompt, so run it while no session is mid-task.
func cmdDiagnoseCancel(args []string) error {
	base := baseURL()
	words := atoiOr(envDefault("DIAG_WORDS", "30000"), 30000)
	if !healthy(base) {
		return fmt.Errorf("server not healthy at %s", base)
	}
	if busy, _ := anyBusy(base); busy {
		return fmt.Errorf("a slot is busy right now; wait until idle and retry")
	}
	var b strings.Builder
	fmt.Fprintf(&b, "diag %d ", time.Now().UnixNano())
	for i := 0; i < words/10; i++ {
		b.WriteString("alpha beta gamma delta epsilon zeta eta theta iota kappa ")
	}
	body, _ := json.Marshal(map[string]any{
		"messages": []map[string]string{{"role": "user", "content": b.String()}},
		"stream":   true, "max_tokens": 16, "id_slot": 0,
		"chat_template_kwargs": map[string]any{"enable_thinking": false},
	})
	fmt.Printf("sending ~%d-word prompt, dropping the connection after 6 s ...\n", words)
	client := &http.Client{Timeout: 6 * time.Second}
	if resp, err := client.Post(base+"/v1/chat/completions", "application/json", strings.NewReader(string(body))); err == nil {
		_, _ = bufio.NewReader(resp.Body).ReadString(0)
		resp.Body.Close()
	}
	client.CloseIdleConnections()
	fmt.Println("client disconnected; polling /slots")
	start := time.Now()
	for {
		busy, _ := anyBusy(base)
		waited := int(time.Since(start).Seconds())
		if !busy {
			fmt.Printf("RESULT: slot released %ds after the disconnect -> llama.cpp honours disconnects.\n", waited)
			fmt.Println("        If Esc does not stop OpenCode, look at the keystroke path (README, 'Interrupting a turn').")
			return nil
		}
		if waited >= 60 {
			fmt.Printf("RESULT: slot STILL BUSY %ds after the disconnect -> this build ignores disconnects during prefill.\n", waited)
			fmt.Println("        Use `wakeupdas cancel`, or `wakeupdas stop` + `wakeupdas up`, to stop a runaway prefill.")
			os.Exit(2)
		}
		time.Sleep(time.Second)
	}
}

// watchStatus redraws cmdStatus every 2 s (llm-status.sh -w).
func watchStatus() error {
	for {
		fmt.Print("\033[H\033[2J")
		fmt.Println(time.Now().Format(time.RFC1123))
		_ = cmdStatus(nil)
		time.Sleep(2 * time.Second)
	}
}
