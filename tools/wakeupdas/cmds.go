package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// step maps failed checks to the script that fixes them, in README order.
// Shared by `install` (fix only) and `up` (fix then start) so the two
// commands can never disagree about what a failure means.
type step struct {
	name   string
	check  string
	script string
	needed bool
}

func stepsFor(checks []Check) []step {
	failed := map[string]bool{}
	for _, c := range checks {
		if !c.OK {
			failed[c.Name] = true
		}
	}
	return []step{
		{"dependencies", "deps/opencode", "01-install-deps.sh", failed["deps"] || failed["opencode"] || failed["build-deps"]},
		{"llama.cpp build", "llama-server", "02-build-llama-cpp.sh", failed["llama-server"] || failed["gpu"]},
		{"model download", "model", "03-download-model.sh", failed["model"]},
		{"OpenCode config", "config", "04-install-opencode-config.sh", failed["config"]},
	}
}

// runNeededSteps prints "keep" for satisfied steps (matching requirements are
// never touched) and runs the script for failed ones. Returns whether any
// script ran.
func runNeededSteps(root string, checks []Check, dryRun bool) (bool, error) {
	any := false
	for _, s := range stepsFor(checks) {
		if !s.needed {
			fmt.Printf("keep  %s (%s ok)\n", s.name, s.check)
			continue
		}
		any = true
		if dryRun {
			fmt.Printf("would run scripts/%s\n", s.script)
			continue
		}
		fmt.Printf("\n==> running scripts/%s\n", s.script)
		if err := runScript(root, s.script); err != nil {
			return any, err
		}
	}
	return any, nil
}

func cmdInstall(args []string) error {
	dryRun := false
	for _, a := range args {
		if a == "--dry-run" {
			dryRun = true
		}
	}
	root, err := findRoot()
	if err != nil {
		return err
	}

	checks := runAllChecks(root)
	any, err := runNeededSteps(root, checks, dryRun)
	if err != nil {
		return err
	}
	if !any && !dryRun {
		fmt.Println("nothing to install: all steps already satisfied")
	}
	if dryRun {
		return nil
	}

	// Re-run the preflight so the final state is observed, not assumed.
	fmt.Println("\n==> re-checking")
	checks = runAllChecks(root)
	printChecks(checks)
	if n := len(failedRequired(checks)); n > 0 {
		return fmt.Errorf("%d required check(s) still failing", n)
	}
	fmt.Println("\ninstall complete: all required checks passed")
	return nil
}

func cmdStop(args []string) error {
	root, err := findRoot()
	if err != nil {
		return err
	}
	return runScript(root, "qwen4-35b-a3b/llm-stop.sh", args...)
}

func serverRunning() bool {
	conn, err := net.DialTimeout("tcp", "127.0.0.1:"+serverPort(), time.Second)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

// healthOK is the readiness probe: only an HTTP 200 counts. The port can
// answer while the model is still loading (503), so TCP alone is not "up".
func healthOK(port string) bool {
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/health")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == 200
}

type slotInfo struct {
	ID    int `json:"id"`
	NCtx  int `json:"n_ctx"`
	NPast int `json:"n_past"`
}

func fetchNCtx(port string) int {
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/slots")
	if err != nil {
		return 0
	}
	defer resp.Body.Close()
	var slots []slotInfo
	if json.NewDecoder(resp.Body).Decode(&slots) == nil && len(slots) > 0 {
		return slots[0].NCtx
	}
	return 0
}

func cmdStatus(args []string) error {
	port := serverPort()
	client := &http.Client{Timeout: 3 * time.Second}

	health, err := client.Get("http://127.0.0.1:" + port + "/health")
	if err != nil {
		fmt.Printf("server:    not running on port %s (%v)\n", port, err)
		return fmt.Errorf("server down")
	}
	health.Body.Close()
	if health.StatusCode != 200 {
		fmt.Printf("server:    starting on port %s (health %d, model loading)\n", port, health.StatusCode)
		return nil
	}
	fmt.Printf("server:    running on port %s (health ok)\n", port)

	id := fetchModelID(port)
	if id != "" {
		fmt.Printf("model:     %s\n", id)
	}
	if nctx := fetchNCtx(port); nctx > 0 {
		fmt.Printf("context:   %d tokens\n", nctx)
	}
	if resp, err := client.Get("http://127.0.0.1:" + port + "/slots"); err == nil {
		var slots []slotInfo
		if json.NewDecoder(resp.Body).Decode(&slots) == nil {
			for _, s := range slots {
				fmt.Printf("           slot %d: n_ctx=%d n_past=%d\n", s.ID, s.NCtx, s.NPast)
			}
		}
		resp.Body.Close()
	}
	fmt.Printf("opencode:  %s\n", wiringStatus(opencodeConfigPath(), port, id))

	if srv := envOr("LLM_SERVER", homeDir()+"/llama.cpp/build/bin/llama-server"); fileExists(srv) {
		if out, err := exec.Command(srv, "--version").CombinedOutput(); err == nil {
			fmt.Printf("llama.cpp: %s\n", firstLine(string(out)))
		}
	}
	if _, ok := lookPath("nvidia-smi"); ok {
		if out, err := exec.Command("nvidia-smi",
			"--query-gpu=memory.used,memory.free", "--format=csv,noheader").Output(); err == nil {
			// csv output already carries the unit ("15871 MiB, 274 MiB").
			fields := strings.Split(strings.TrimSpace(string(out)), ",")
			if len(fields) == 2 {
				fmt.Printf("VRAM:      %s used / %s free\n",
					strings.TrimSpace(fields[0]), strings.TrimSpace(fields[1]))
				if free, ok := parseMiB(fields[1]); ok && free < 400 {
					fmt.Printf("WARN:      free VRAM %d MiB < 400 MiB; lower LLM_MOE_CACHE_MIB or raise LLM_NCMOE\n", free)
				}
			}
		}
	}
	return nil
}

// parseMiB reads nvidia-smi's "132 MiB" form.
func parseMiB(s string) (int, bool) {
	s = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(s), "MiB"))
	n, err := strconv.Atoi(strings.TrimSpace(s))
	return n, err == nil
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

// opencodeConfigPath is the deployed OpenCode config the agent actually reads.
func opencodeConfigPath() string {
	return filepath.Join(opencodeConfigDir(), "opencode.json")
}
