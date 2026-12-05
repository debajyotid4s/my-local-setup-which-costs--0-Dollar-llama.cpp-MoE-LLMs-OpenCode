package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// First llama.cpp release with Qwen4 support (PR #33626).
const minLlamaBuild = 12969

// Minimum accepted sizes for the two GGUF shards (bytes).
var (
	minShard1 int64 = 19_000_000_000 // main weights, listed as 20.5 GB
	minShard2 int64 = 11_000_000_000 // Engram/PLE table, listed as 11.5 GB
)

// Check is one preflight result. Required failures flip the exit code;
// optional failures (build-only tooling) render as WARN.
type Check struct {
	Name     string `json:"name"`
	OK       bool   `json:"ok"`
	Required bool   `json:"required"`
	Detail   string `json:"detail"`
	Fix      string `json:"fix,omitempty"`
}

func (c Check) status() string {
	switch {
	case c.OK:
		return "PASS"
	case !c.Required:
		return "WARN"
	default:
		return "FAIL"
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func homeDir() string {
	h, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return h
}

// sourceRoot resolves the repo root from this file's compile-time location,
// the fallback when cwd-based discovery fails (e.g. binary run elsewhere).
func sourceRoot() string {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return ""
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

func isRepoRoot(dir string) bool {
	_, err1 := os.Stat(filepath.Join(dir, "scripts", "01-install-deps.sh"))
	_, err2 := os.Stat(filepath.Join(dir, "config", "opencode.json"))
	return err1 == nil && err2 == nil
}

// findRoot: WAKEUPDAS_ROOT env, then walk up from cwd, then binary source dir.
func findRoot() (string, error) {
	if v := os.Getenv("WAKEUPDAS_ROOT"); v != "" {
		if !isRepoRoot(v) {
			return "", fmt.Errorf("WAKEUPDAS_ROOT=%s is not a repo root (missing scripts/ or config/)", v)
		}
		return filepath.Clean(v), nil
	}
	wd, err := os.Getwd()
	if err == nil {
		dir := wd
		for i := 0; i < 10; i++ {
			if isRepoRoot(dir) {
				return dir, nil
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	if src := sourceRoot(); src != "" && isRepoRoot(src) {
		return src, nil
	}
	return "", fmt.Errorf("repo root not found from %s; run inside the repo or set WAKEUPDAS_ROOT", wd)
}

// lookPath finds a tool on PATH with a fallback to ~/.local/bin (where 01
// installs user-local binaries), so a minimal PATH gives no false negatives.
func lookPath(tool string) (string, bool) {
	if p, err := exec.LookPath(tool); err == nil {
		return p, true
	}
	alt := filepath.Join(homeDir(), ".local", "bin", tool)
	if st, err := os.Stat(alt); err == nil && !st.IsDir() {
		return alt, true
	}
	return "", false
}

var buildRe = regexp.MustCompile(`build (\d+)`)

func parseBuild(versionOut string) (int, bool) {
	m := buildRe.FindStringSubmatch(versionOut)
	if m == nil {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return 0, false
	}
	return n, true
}

// findGGUF locates a shard by marker (e.g. "00001-of") within dir, at most
// two levels deep (flat layout or hf's <quant>/ subfolder).
func findGGUF(dir, marker string) (string, int64, bool) {
	var best string
	var bestSize int64
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(dir, path)
		if strings.Count(rel, string(filepath.Separator)) > 2 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.HasSuffix(name, ".gguf") && strings.Contains(name, marker) {
			if info, err := d.Info(); err == nil && info.Size() > bestSize {
				best, bestSize = path, info.Size()
			}
		}
		return nil
	})
	return best, bestSize, best != ""
}

func checkRepo(root string) Check {
	if root == "" {
		return Check{Name: "repo", OK: false, Required: true,
			Detail: "repository root not located",
			Fix:    "run wakeupdas from inside the repo, or set WAKEUPDAS_ROOT"}
	}
	return Check{Name: "repo", OK: true, Required: true, Detail: root}
}

func checkModel() Check {
	dir := envOr("LLM_MODEL_DIR", filepath.Join(homeDir(), "models", "qwen4"))
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return Check{Name: "model", OK: false, Required: true,
			Detail: fmt.Sprintf("directory missing: %s", dir),
			Fix:    "scripts/03-download-model.sh (or set LLM_MODEL_DIR)"}
	}
	p1, s1, ok1 := findGGUF(dir, "00001-of")
	p2, s2, ok2 := findGGUF(dir, "00002-of")
	switch {
	case !ok1 || !ok2:
		return Check{Name: "model", OK: false, Required: true,
			Detail: fmt.Sprintf("shard(s) missing under %s (need *00001-of* and *00002-of* .gguf)", dir),
			Fix:    "scripts/03-download-model.sh"}
	case s1 < minShard1 || s2 < minShard2:
		return Check{Name: "model", OK: false, Required: true,
			Detail: fmt.Sprintf("shard too small: %s=%.2f GB (need >= %.0f GB), %s=%.2f GB (need >= %.0f GB)",
				filepath.Base(p1), float64(s1)/1e9, float64(minShard1)/1e9,
				filepath.Base(p2), float64(s2)/1e9, float64(minShard2)/1e9),
			Fix: "re-run scripts/03-download-model.sh (it resumes)"}
	}
	return Check{Name: "model", OK: true, Required: true,
		Detail: fmt.Sprintf("%s (%.1f GB) + shard 2 (%.1f GB)", p1, float64(s1)/1e9, float64(s2)/1e9)}
}

func checkLlamaServer() Check {
	srv := envOr("LLM_SERVER", filepath.Join(homeDir(), "llama.cpp", "build", "bin", "llama-server"))
	st, err := os.Stat(srv)
	if err != nil || st.IsDir() {
		return Check{Name: "llama-server", OK: false, Required: true,
			Detail: fmt.Sprintf("binary missing: %s", srv),
			Fix:    "scripts/02-build-llama-cpp.sh"}
	}
	if st.Mode()&0111 == 0 {
		return Check{Name: "llama-server", OK: false, Required: true,
			Detail: fmt.Sprintf("not executable: %s", srv),
			Fix:    "scripts/02-build-llama-cpp.sh"}
	}
	out, _ := exec.Command(srv, "--version").CombinedOutput()
	build, hasBuild := parseBuild(string(out))
	help, _ := exec.Command(srv, "--help").CombinedOutput()
	hasLazy := strings.Contains(string(help), "--lazy-mode")
	hasCpuMoe := strings.Contains(string(help), "--n-cpu-moe")

	switch {
	case !hasBuild:
		return Check{Name: "llama-server", OK: false, Required: true,
			Detail: fmt.Sprintf("could not parse build number from: %s", firstLine(string(out))),
			Fix:    "scripts/02-build-llama-cpp.sh"}
	case build < minLlamaBuild:
		return Check{Name: "llama-server", OK: false, Required: true,
			Detail: fmt.Sprintf("build %d < %d: no Qwen4 support (PR #33626)", build, minLlamaBuild),
			Fix:    "scripts/02-build-llama-cpp.sh (git pull + rebuild)"}
	case !hasLazy || !hasCpuMoe:
		return Check{Name: "llama-server", OK: false, Required: true,
			Detail: fmt.Sprintf("build %d lacks flags: lazy-mode=%v n-cpu-moe=%v", build, hasLazy, hasCpuMoe),
			Fix:    "scripts/02-build-llama-cpp.sh"}
	}
	return Check{Name: "llama-server", OK: true, Required: true,
		Detail: fmt.Sprintf("build %d (>= %d), Qwen4 flags present", build, minLlamaBuild)}
}

func checkGPU() Check {
	if _, ok := lookPath("nvidia-smi"); !ok {
		return Check{Name: "gpu", OK: false, Required: true,
			Detail: "nvidia-smi not found (NVIDIA driver missing?)",
			Fix:    "install the NVIDIA driver, then re-run"}
	}
	out, err := exec.Command("nvidia-smi",
		"--query-gpu=compute_cap,memory.total,name", "--format=csv,noheader").Output()
	if err != nil || len(bytes.TrimSpace(out)) == 0 {
		return Check{Name: "gpu", OK: false, Required: true,
			Detail: fmt.Sprintf("nvidia-smi query failed: %v", err),
			Fix:    "check driver installation (nvidia-smi must work standalone)"}
	}
	return Check{Name: "gpu", OK: true, Required: true,
		Detail: strings.TrimSpace(strings.ReplaceAll(string(out), "\n", " | "))}
}

func checkDeps() Check {
	required := []string{"hf", "jq", "curl", "python3"}
	var missing []string
	for _, t := range required {
		if _, ok := lookPath(t); !ok {
			missing = append(missing, t)
		}
	}
	if len(missing) > 0 {
		return Check{Name: "deps", OK: false, Required: true,
			Detail: "missing: " + strings.Join(missing, ", "),
			Fix:    "scripts/01-install-deps.sh"}
	}
	return Check{Name: "deps", OK: true, Required: true,
		Detail: strings.Join(required, ", ")}
}

func checkBuildDeps() Check {
	// Needed only to (re)build llama.cpp or wakeupdas itself: WARN, not FAIL.
	required := []string{"git", "cmake", "go"}
	var missing []string
	for _, t := range required {
		if _, ok := lookPath(t); !ok {
			missing = append(missing, t)
		}
	}
	if len(missing) > 0 {
		return Check{Name: "build-deps", OK: false, Required: false,
			Detail: "missing (needed to rebuild llama.cpp): " + strings.Join(missing, ", "),
			Fix:    "scripts/01-install-deps.sh"}
	}
	return Check{Name: "build-deps", OK: true, Required: true,
		Detail: strings.Join(required, ", ")}
}

func checkOpenCode() Check {
	p, ok := lookPath("opencode")
	if !ok {
		return Check{Name: "opencode", OK: false, Required: true,
			Detail: "opencode not found",
			Fix:    "scripts/01-install-deps.sh"}
	}
	out, _ := exec.Command(p, "--version").CombinedOutput()
	ver := firstLine(string(out))
	major := 0
	if m := regexp.MustCompile(`(\d+)\.`).FindStringSubmatch(ver); m != nil {
		major, _ = strconv.Atoi(m[1])
	}
	if major < 2 {
		return Check{Name: "opencode", OK: false, Required: true,
			Detail: fmt.Sprintf("version %q is not 2.x", ver),
			Fix:    "scripts/01-install-deps.sh (installs the current 2.x)"}
	}
	return Check{Name: "opencode", OK: true, Required: true, Detail: "version " + ver}
}

// configPairs mirrors the unconditional install list of
// scripts/04-install-opencode-config.sh (keep in sync when 04 changes).
func configPairs(root, cfgDir string) [][2]string {
	pairs := [][2]string{
		{filepath.Join(root, "config", "opencode.json"), filepath.Join(cfgDir, "opencode.json")},
		{filepath.Join(root, "config", "AGENTS.global.md"), filepath.Join(cfgDir, "AGENTS.md")},
	}
	addDir := func(rel string) {
		src := filepath.Join(root, "config", rel)
		entries, err := os.ReadDir(src)
		if err != nil {
			return
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") {
				continue
			}
			pairs = append(pairs, [2]string{
				filepath.Join(src, e.Name()),
				filepath.Join(cfgDir, rel, e.Name()),
			})
		}
	}
	addDir("commands")
	for _, plugin := range []string{"deferred-compaction", "adaptive-reasoning"} {
		src := filepath.Join(root, "config", "plugins", plugin)
		entries, err := os.ReadDir(src)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".ts") || strings.HasSuffix(e.Name(), ".test.ts") {
				continue
			}
			pairs = append(pairs, [2]string{
				filepath.Join(src, e.Name()),
				filepath.Join(cfgDir, "plugins", plugin, e.Name()),
			})
		}
	}
	return pairs
}

// opencodeConfigDir is the deployed OpenCode config directory (mirrors 04).
func opencodeConfigDir() string {
	return filepath.Join(envOr("XDG_CONFIG_HOME", filepath.Join(homeDir(), ".config")), "opencode")
}

func checkConfig(root string) Check {
	cfgDir := opencodeConfigDir()
	var missing, differ []string
	for _, p := range configPairs(root, cfgDir) {
		src, dst := p[0], p[1]
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if _, err := os.Stat(dst); err != nil {
			missing = append(missing, filepath.Base(dst))
			continue
		}
		a, err1 := os.ReadFile(src)
		b, err2 := os.ReadFile(dst)
		if err1 != nil || err2 != nil || !bytes.Equal(a, b) {
			differ = append(differ, filepath.Base(dst))
		}
	}
	if len(missing) == 0 && len(differ) == 0 {
		return Check{Name: "config", OK: true, Required: true,
			Detail: fmt.Sprintf("%d files in sync with %s", len(configPairs(root, cfgDir)), cfgDir)}
	}
	var parts []string
	if len(missing) > 0 {
		parts = append(parts, "not deployed: "+strings.Join(missing, ", "))
	}
	if len(differ) > 0 {
		parts = append(parts, "differs from repo: "+strings.Join(differ, ", "))
	}
	return Check{Name: "config", OK: false, Required: true,
		Detail: strings.Join(parts, "; "),
		Fix:    "scripts/04-install-opencode-config.sh (backs up changes first)"}
}

func serverPort() string {
	return envOr("LLM_PORT", "8080")
}

// wiringStatus verifies the deployed OpenCode config points at THIS live
// server: provider baseURL port matches, and the configured model id matches
// the id the server actually serves. Returns a one-line verdict.
func wiringStatus(cfgPath, port, liveModelID string) string {
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		return fmt.Sprintf("config not readable: %s", cfgPath)
	}
	var cfg struct {
		Model     string `json:"model"`
		Providers map[string]struct {
			Settings *struct {
				BaseURL string `json:"baseURL"`
			} `json:"settings"`
			Models map[string]json.RawMessage `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return fmt.Sprintf("config parse error: %v", err)
	}
	// Default model is "provider/model-id".
	prov, modelID, _ := strings.Cut(cfg.Model, "/")
	if prov == "" || modelID == "" {
		return fmt.Sprintf("config has no default model (got %q)", cfg.Model)
	}
	p, ok := cfg.Providers[prov]
	if !ok || p.Settings == nil || p.Settings.BaseURL == "" {
		return fmt.Sprintf("provider %q missing or has no baseURL", prov)
	}
	u, err := url.Parse(p.Settings.BaseURL)
	if err != nil {
		return fmt.Sprintf("bad baseURL %q: %v", p.Settings.BaseURL, err)
	}
	var problems []string
	if u.Port() != port {
		problems = append(problems, fmt.Sprintf("baseURL port %s != server port %s", u.Port(), port))
	}
	if _, ok := p.Models[modelID]; !ok {
		problems = append(problems, fmt.Sprintf("model %q not listed for provider %q", modelID, prov))
	}
	if liveModelID != "" && modelID != liveModelID {
		problems = append(problems, fmt.Sprintf("config model %q != server model %q", modelID, liveModelID))
	}
	if len(problems) > 0 {
		return "NOT wired: " + strings.Join(problems, "; ")
	}
	return fmt.Sprintf("%s/%s → %s ✓ wired", prov, modelID, p.Settings.BaseURL)
}

// checkServer: OK when the port is cleanly free or a healthy llama-server
// answers /health; FAIL when the port is held by something else.
func checkServer() Check {
	port := serverPort()
	conn, err := net.DialTimeout("tcp", "127.0.0.1:"+port, time.Second)
	if err != nil {
		return Check{Name: "server", OK: true, Required: true, Detail: "not running (port " + port + " free)"}
	}
	conn.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/health")
	if err != nil {
		return Check{Name: "server", OK: false, Required: true,
			Detail: fmt.Sprintf("port %s is in use but /health did not answer (another process?)", port),
			Fix:    "wakeupdas stop, or free the port"}
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return Check{Name: "server", OK: false, Required: true,
			Detail: fmt.Sprintf("/health returned %d", resp.StatusCode),
			Fix:    "wakeupdas stop and wakeupdas up"}
	}
	detail := "running on port " + port
	if id := fetchModelID(port); id != "" {
		detail += ", model " + id
	}
	return Check{Name: "server", OK: true, Required: true, Detail: detail}
}

func fetchModelID(port string) string {
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/v1/models")
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var payload struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if json.NewDecoder(resp.Body).Decode(&payload) != nil || len(payload.Data) == 0 {
		return ""
	}
	return payload.Data[0].ID
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return strings.TrimSpace(s)
}

func runAllChecks(root string) []Check {
	return []Check{
		checkRepo(root),
		checkModel(),
		checkLlamaServer(),
		checkGPU(),
		checkDeps(),
		checkBuildDeps(),
		checkOpenCode(),
		checkConfig(root),
		checkServer(),
	}
}

func failedRequired(checks []Check) []Check {
	var out []Check
	for _, c := range checks {
		if !c.OK && c.Required {
			out = append(out, c)
		}
	}
	return out
}

func printChecks(checks []Check) {
	for _, c := range checks {
		fmt.Printf("%-5s %-13s %s\n", c.status(), c.Name, c.Detail)
		if !c.OK && c.Fix != "" {
			fmt.Printf("      fix: %s\n", c.Fix)
		}
	}
}

func cmdCheck(args []string) error {
	jsonOut := false
	for _, a := range args {
		if a == "--json" {
			jsonOut = true
		}
	}
	root, rootErr := findRoot()
	var checks []Check
	if rootErr != nil {
		checks = []Check{{Name: "repo", OK: false, Required: true,
			Detail: rootErr.Error(), Fix: "run inside the repo or set WAKEUPDAS_ROOT"}}
	} else {
		checks = runAllChecks(root)
	}
	if jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(checks)
	} else {
		printChecks(checks)
		failed := failedRequired(checks)
		if len(failed) == 0 {
			fmt.Println("\nall required checks passed")
		} else {
			fmt.Printf("\n%d required check(s) failed — run `wakeupdas install`\n", len(failed))
		}
	}
	if len(failedRequired(checks)) > 0 {
		os.Exit(1)
	}
	return nil
}
