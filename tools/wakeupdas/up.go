package main

import (
	"bufio"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// simpleLogRe decides what reaches the terminal after startup: warnings and
// errors only. Everything else goes to the log file — that is the "simple
// logs" contract. `up --raw` bypasses the filter.
var simpleLogRe = regexp.MustCompile(`(?i)\b(error|fatal|warn|failed|failure|out of memory|oom)\b`)

// loadTimeout: the model (20.5 + 11.5 GB, mmap) loads in well under this.
const loadTimeout = 15 * time.Minute

func cmdUp(args []string) error {
	raw, printOnly, noFix, noDeploy := false, false, false, false
	var passthrough []string
argLoop:
	for i, a := range args {
		switch a {
		case "--raw":
			raw = true
		case "--print":
			printOnly = true
		case "--no-fix":
			noFix = true
		case "--no-deploy":
			noDeploy = true
		case "--":
			passthrough = append(passthrough, args[i+1:]...)
			break argLoop
		default:
			return fmt.Errorf("unknown up option %q (llama-server flags go after --)", a)
		}
	}
	root, err := findRoot()
	if err != nil {
		return err
	}
	if !printOnly {
		selfUpdate(root) // re-execs into a fresh build when the repo's CLI sources changed
	}
	port := serverPort()

	if printOnly {
		plan, err := planLaunch(passthrough, true)
		if err != nil {
			return err
		}
		for _, l := range plan.Summary {
			fmt.Println(l)
		}
		fmt.Println("\n" + shellJoin(append([]string{plan.Server}, plan.Args...)))
		return nil
	}

	// Every start reinstalls the OpenCode config from the repo as an exact mirror: anything
	// stale (old opencode.json, backups, removed plugins) is deleted and every shipped file
	// is rewritten unless already identical, so a running OpenCode service only reloads when
	// something really changed (see freshDeploy).
	if !noDeploy {
		cfg := opencodeConfigDir()
		fmt.Println("OpenCode config: fresh install into", cfg)
		res, err := freshDeploy(root, cfg, os.Getenv("OPENCODE_EXTRAS") == "1")
		if err != nil {
			return fmt.Errorf("config deploy: %w", err)
		}
		if err := ensurePluginSDK(cfg); err != nil {
			return err
		}
		fmt.Println("  " + res.summary())
		if len(res.Changed) > 0 {
			fmt.Println("  updated: " + strings.Join(res.Changed, ", "))
		}
		if res.Written > 0 || len(res.Removed) > 0 {
			fmt.Println("  changed: the OpenCode background service reloads it; open sessions get the new rules on their next prompt")
		}
	}

	// Fast path: already serving.
	if healthOK(port) {
		fmt.Println("server already running")
		printConnected(port, 0, logFilePath())
		return nil
	}
	// Our server may be mid-load (bound or not yet bound to the port).
	if serverLoading(port) {
		return fmt.Errorf("llama-server is already starting on port %s (model loading);\nwait for it, or run `wakeupdas stop` to cancel", port)
	}

	// Preflight + auto-fix: everything that matches is kept, anything missing
	// is installed by the same steps `install` would run.
	checks := runAllChecks(root)
	if anyNotOK(checks) {
		if anyStepNeeded(checks) && !noFix {
			fmt.Println("auto-fix (keeping everything that already matches):")
			if _, err := runNeededSteps(root, checks, false); err != nil {
				return err
			}
		}
		checks = runAllChecks(root)
		if failed := failedRequired(checks); len(failed) > 0 {
			printChecks(checks)
			return fmt.Errorf("%d required check(s) failing — fix the FAIL lines above", len(failed))
		}
	}
	printCheckSummary(checks)

	plan, err := planLaunch(passthrough, false)
	if err != nil {
		return err
	}

	// Log file: this process owns it, so the launch summary and the whole server stream land in
	// one file while the terminal only shows warnings and errors.
	logPath := logFilePath()
	var logf *os.File
	if logPath != "" {
		if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err == nil {
			logf, _ = os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		}
		if logf == nil {
			fmt.Printf("note: cannot write %s — output stays on this terminal only\n", logPath)
			logPath = ""
		}
	}

	// Spawn llama-server in its own process group so a terminal Ctrl+C reaches only wakeupdas
	// first; we forward it, keeping signal handling in one place.
	pr, pw, err := os.Pipe()
	if err != nil {
		return err
	}
	cmd := exec.Command(plan.Server, plan.Args...)
	cmd.Dir = root
	cmd.Stdout, cmd.Stderr = pw, pw
	cmd.Env = append(os.Environ(), plan.Env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		pr.Close()
		pw.Close()
		return err
	}
	pw.Close() // child holds its own copy; ours must close for EOF on exit

	msg := "starting llama.cpp"
	if logPath != "" {
		msg += " (full log: " + logPath + ")"
	}
	fmt.Println(msg)

	// Ring buffer of recent lines for failure tails (works even with no file).
	var ring []string
	ready := false
	tty := isTTY(os.Stdout)
	show := func(line string) {
		if logf != nil {
			fmt.Fprintln(logf, line)
		}
		ring = append(ring, line)
		if len(ring) > 40 {
			ring = ring[len(ring)-40:]
		}
		if raw || simpleLogRe.MatchString(line) {
			if tty && !ready {
				fmt.Print("\r\033[2K") // clear the loading line first
			}
			fmt.Println(line)
		}
	}
	for _, l := range plan.Summary {
		show(l)
	}
	lines := make(chan string, 512)
	go func() {
		sc := bufio.NewScanner(pr)
		sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for sc.Scan() {
			lines <- sc.Text()
		}
		pr.Close()
		close(lines)
	}()

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	started := time.Now()
	aborted := false
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	timeout := time.After(loadTimeout)

	// ── Phase 1: wait for /health = 200 (model loaded) ──────────────────────
	for !ready {
		select {
		case line, ok := <-lines:
			if !ok {
				lines = nil
				continue
			}
			show(line)
		case <-tick.C:
			if healthOK(port) {
				ready = true
				if tty {
					fmt.Print("\r\033[2K")
				}
				break
			}
			elapsed := int(time.Since(started).Seconds())
			if tty {
				fmt.Fprintf(os.Stdout, "\r  loading model… %ds   ", elapsed)
			} else if elapsed > 0 && elapsed%30 == 0 {
				fmt.Printf("loading model… %ds\n", elapsed)
			}
		case waitErr := <-done:
			if aborted {
				fmt.Println("\naborted.")
				return nil
			}
			return startupFailure(waitErr, ring, logPath)
		case sig := <-sigCh:
			aborted = true
			if cmd.Process != nil {
				_ = cmd.Process.Signal(sig)
			}
		case <-timeout:
			fmt.Println("\ntimed out waiting for the model to load (15m).")
			return killAndTail(cmd, done, ring, logPath, "model load timed out")
		}
	}

	// ── Phase 2: connected — show the summary, then stream simple logs ──────
	printConnected(port, time.Since(started), logPath)
	restored := make(chan string, 1)
	if plan.Restore {
		go func() { restored <- restoreMainSlot("http://127.0.0.1:" + port) }()
	}
	for {
		select {
		case r := <-restored:
			show(r)
			if !strings.HasPrefix(r, "WARN") {
				fmt.Println(r)
			}
		case line, ok := <-lines:
			if !ok {
				lines = nil
				continue
			}
			show(line)
		case waitErr := <-done:
			if aborted {
				fmt.Println("\nserver stopped.")
				return nil
			}
			code := exitCode(waitErr)
			if code == 0 {
				fmt.Println("\nserver stopped.")
				return nil
			}
			fmt.Printf("\nserver exited (code %d)\n", code)
			printTail(ring, 15)
			if logPath != "" {
				return fmt.Errorf("full log: %s", logPath)
			}
			return fmt.Errorf("server exited with code %d", code)
		case sig := <-sigCh:
			aborted = true
			if cmd.Process != nil {
				_ = cmd.Process.Signal(sig)
			}
		}
	}
}

// printConnected is the simple, human summary shown once the model answers.
func printConnected(port string, took time.Duration, logPath string) {
	id := fetchModelID(port)
	fmt.Printf("\n✓ connected http://127.0.0.1:%s", port)
	if took > 0 {
		fmt.Printf("  (%s)", took.Round(time.Second))
	}
	fmt.Println()
	if id != "" {
		fmt.Printf("  model     %s\n", id)
	}
	if nctx := fetchNCtx(port); nctx > 0 {
		fmt.Printf("  context   %d tokens\n", nctx)
	}
	fmt.Printf("  opencode  %s\n", wiringStatus(opencodeConfigPath(), port, id))
	if logPath != "" {
		fmt.Printf("  log       %s\n", logPath)
	}
	fmt.Println("  watching for warnings/errors only — Ctrl+C or `wakeupdas stop` (any terminal) to stop")
	fmt.Println("  do not: edit HANDOFF.md/AGENTS.md mid-session, @-attach big files, or run scripts/subagents during a turn")
}

// serverLoading: an llama-server for this port exists (maybe not bound yet),
// or the port answers /health with a non-200 (503 while loading).
func serverLoading(port string) bool {
	if _, ok := lookPath("pgrep"); ok {
		out, err := exec.Command("pgrep", "-f", "llama-server.*--port "+port).Output()
		if err == nil && len(strings.TrimSpace(string(out))) > 0 {
			return true
		}
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/health")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode != 200
}

func startupFailure(waitErr error, ring []string, logPath string) error {
	fmt.Println("\nllama-server failed to start.")
	printTail(ring, 25)
	if logPath != "" {
		return fmt.Errorf("startup failed (%v); full log: %s", waitErr, logPath)
	}
	return fmt.Errorf("startup failed: %v", waitErr)
}

func killAndTail(cmd *exec.Cmd, done chan error, ring []string, logPath, why string) error {
	if cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
	}
	printTail(ring, 25)
	if logPath != "" {
		return fmt.Errorf("%s; full log: %s", why, logPath)
	}
	return fmt.Errorf("%s", why)
}

func printTail(ring []string, n int) {
	if len(ring) == 0 {
		return
	}
	fmt.Println("last output:")
	start := 0
	if len(ring) > n {
		start = len(ring) - n
	}
	for _, l := range ring[start:] {
		fmt.Println("  " + l)
	}
}

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	if ee, ok := err.(*exec.ExitError); ok {
		return ee.ExitCode()
	}
	return -1
}

func anyNotOK(checks []Check) bool {
	for _, c := range checks {
		if !c.OK {
			return true
		}
	}
	return false
}

func anyStepNeeded(checks []Check) bool {
	for _, s := range stepsFor(checks) {
		if s.needed {
			return true
		}
	}
	return false
}

// printCheckSummary: the quiet happy path — one line, warnings noted.
func printCheckSummary(checks []Check) {
	passed, warns := 0, 0
	for _, c := range checks {
		switch {
		case c.OK:
			passed++
		case !c.Required:
			warns++
		}
	}
	if warns > 0 {
		fmt.Printf("checks passed (%d/%d, %d warning)\n", passed, len(checks), warns)
	} else {
		fmt.Printf("checks passed (%d/%d)\n", passed, len(checks))
	}
}

// logFilePath is ${LLM_LOG_FILE-$HOME/llm-server.log}:
// unset → default, set (even empty) → that value (empty disables).
func logFilePath() string {
	if v, ok := os.LookupEnv("LLM_LOG_FILE"); ok {
		return v
	}
	return filepath.Join(homeDir(), "llm-server.log")
}

func withEnv(env []string, key, val string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	for _, e := range env {
		if !strings.HasPrefix(e, prefix) {
			out = append(out, e)
		}
	}
	return append(out, prefix+val)
}

func isTTY(f *os.File) bool {
	fi, err := f.Stat()
	return err == nil && fi.Mode()&os.ModeCharDevice != 0
}

// shellJoin quotes argv for display/copy-paste.
func shellJoin(argv []string) string {
	out := make([]string, len(argv))
	for i, a := range argv {
		if a != "" && !strings.ContainsAny(a, " \t\n'\"\\$`;&|<>()*?[]{}!#~") {
			out[i] = a
		} else {
			out[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
		}
	}
	return strings.Join(out, " ")
}
