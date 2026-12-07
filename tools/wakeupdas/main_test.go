package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseBuild(t *testing.T) {
	cases := []struct {
		in   string
		want int
		ok   bool
	}{
		{"version: 0.9.0-dev (build 12298, commit b8abe41a5)\nbuilt with GNU 13.3.0", 12298, true},
		{"version: 1.0.0 (build 12969, commit abc)\n", 12969, true},
		{"some unrelated output", 0, false},
		{"", 0, false},
	}
	for _, c := range cases {
		got, ok := parseBuild(c.in)
		if got != c.want || ok != c.ok {
			t.Errorf("parseBuild(%q) = (%d, %v), want (%d, %v)", c.in, got, ok, c.want, c.ok)
		}
	}
}

func TestFindGGUFFlatAndSubdir(t *testing.T) {
	dir := t.TempDir()
	flat1 := filepath.Join(dir, "Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf")
	flat2 := filepath.Join(dir, "Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf")
	for _, f := range []string{flat1, flat2} {
		if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if p, _, ok := findGGUF(dir, "00001-of"); !ok || p != flat1 {
		t.Errorf("flat layout: got %q ok=%v, want %q", p, ok, flat1)
	}

	// hf-style subfolder layout, one level deep.
	sub := filepath.Join(dir, "UD-IQ4_XS")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(sub, "other-00001-of-00003.gguf")
	if err := os.WriteFile(nested, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Bigger file wins when both match.
	if err := os.Truncate(flat1, 4096); err != nil {
		t.Fatal(err)
	}
	p, size, ok := findGGUF(dir, "00001-of")
	if !ok || p != flat1 || size != 4096 {
		t.Errorf("size preference: got %q size=%d ok=%v, want flat1 size=4096", p, size, ok)
	}
}

func TestCheckModel(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("LLM_MODEL_DIR", dir)

	old1, old2 := minShard1, minShard2
	minShard1, minShard2 = 1, 1
	defer func() { minShard1, minShard2 = old1, old2 }()

	// Missing shards -> FAIL with fix.
	if c := checkModel(); c.OK {
		t.Errorf("empty dir should FAIL, got PASS: %s", c.Detail)
	} else if c.Fix == "" {
		t.Error("failure must carry a fix hint")
	}

	// Both shards present and big enough -> PASS.
	for _, name := range []string{"m-00001-of-00002.gguf", "m-00002-of-00002.gguf"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if c := checkModel(); !c.OK {
		t.Errorf("complete model should PASS, got FAIL: %s", c.Detail)
	}

	// Undersized shard -> FAIL.
	minShard1 = 1 << 30
	if c := checkModel(); c.OK {
		t.Errorf("undersized shard should FAIL, got PASS")
	}
}

func TestFindRootViaEnv(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "scripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "config"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{
		filepath.Join(root, "scripts", "01-install-deps.sh"),
		filepath.Join(root, "config", "opencode.json"),
	} {
		if err := os.WriteFile(f, []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("WAKEUPDAS_ROOT", root)
	got, err := findRoot()
	if err != nil {
		t.Fatalf("findRoot: %v", err)
	}
	if got != filepath.Clean(root) {
		t.Errorf("findRoot = %q, want %q", got, root)
	}

	t.Setenv("WAKEUPDAS_ROOT", t.TempDir())
	if _, err := findRoot(); err == nil {
		t.Error("invalid WAKEUPDAS_ROOT must error")
	}
}

func TestCheckConfigSyncAndDrift(t *testing.T) {
	root := t.TempDir()
	cfg := filepath.Join(root, "cfg", "opencode")
	repoCfg := filepath.Join(root, "config")

	mustWrite := func(path, content string) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite(filepath.Join(repoCfg, "opencode.json"), `{"model":"x"}`)
	mustWrite(filepath.Join(repoCfg, "AGENTS.global.md"), "rules")
	mustWrite(filepath.Join(repoCfg, "commands", "plan.md"), "plan")
	mustWrite(filepath.Join(repoCfg, "plugins", "adaptive-reasoning", "policy.ts"), "code")
	mustWrite(filepath.Join(repoCfg, "plugins", "adaptive-reasoning", "policy.test.ts"), "test")

	// Deploy the same files (mirrors 04-install-opencode-config.sh).
	mustWrite(filepath.Join(cfg, "opencode.json"), `{"model":"x"}`)
	mustWrite(filepath.Join(cfg, "AGENTS.md"), "rules")
	mustWrite(filepath.Join(cfg, "commands", "plan.md"), "plan")
	mustWrite(filepath.Join(cfg, "plugins", "adaptive-reasoning", "policy.ts"), "code")

	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "cfg"))
	if c := checkConfig(root); !c.OK {
		t.Errorf("in-sync config should PASS, got: %s", c.Detail)
	}

	// Drift in a deployed file -> FAIL naming the file.
	mustWrite(filepath.Join(cfg, "opencode.json"), `{"model":"old"}`)
	c := checkConfig(root)
	if c.OK {
		t.Error("drifted config should FAIL")
	}
	if !strings.Contains(c.Detail, "opencode.json") {
		t.Errorf("detail should name the drifted file, got: %s", c.Detail)
	}

	// Deleted deployed file -> FAIL naming it as not deployed.
	mustWrite(filepath.Join(cfg, "opencode.json"), `{"model":"x"}`)
	if err := os.Remove(filepath.Join(cfg, "commands", "plan.md")); err != nil {
		t.Fatal(err)
	}
	c = checkConfig(root)
	if c.OK || !strings.Contains(c.Detail, "plan.md") {
		t.Errorf("missing deployed file should FAIL naming plan.md, got ok=%v detail=%q", c.OK, c.Detail)
	}
}

func TestSourceRootIsRepo(t *testing.T) {
	src := sourceRoot()
	if src == "" {
		t.Skip("runtime.Caller unavailable")
	}
	if !isRepoRoot(src) {
		t.Errorf("sourceRoot() = %q is not a repo root", src)
	}
}

func TestWiringStatus(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "opencode.json")
	good := `{"model":"v100/qwen4-35b-a3b-ud-iq4-xs","providers":{"v100":` +
		`{"settings":{"baseURL":"http://127.0.0.1:8080/v1"},` +
		`"models":{"qwen4-35b-a3b-ud-iq4-xs":{}}}}}`
	if err := os.WriteFile(cfg, []byte(good), 0o644); err != nil {
		t.Fatal(err)
	}

	// Fully wired: port matches, model id matches the live server.
	if s := wiringStatus(cfg, "8080", "qwen4-35b-a3b-ud-iq4-xs"); !strings.Contains(s, "✓ wired") {
		t.Errorf("wired case: got %q", s)
	}
	// Live server serves a different model.
	if s := wiringStatus(cfg, "8080", "other-model"); !strings.Contains(s, "NOT wired") ||
		!strings.Contains(s, "server model") {
		t.Errorf("model mismatch case: got %q", s)
	}
	// Server moved to another port.
	if s := wiringStatus(cfg, "9091", "qwen4-35b-a3b-ud-iq4-xs"); !strings.Contains(s, "port") {
		t.Errorf("port mismatch case: got %q", s)
	}
	// Missing config file.
	if s := wiringStatus(filepath.Join(dir, "absent.json"), "8080", ""); !strings.Contains(s, "not readable") {
		t.Errorf("missing file case: got %q", s)
	}
	// Config without a default model.
	bad := `{"providers":{}}`
	if err := os.WriteFile(cfg, []byte(bad), 0o644); err != nil {
		t.Fatal(err)
	}
	if s := wiringStatus(cfg, "8080", ""); !strings.Contains(s, "no default model") {
		t.Errorf("no model case: got %q", s)
	}
}

func TestStepsFor(t *testing.T) {
	// All green → no step needed (matching requirements are kept).
	green := []Check{
		{Name: "deps", OK: true}, {Name: "opencode", OK: true},
		{Name: "llama-server", OK: true}, {Name: "gpu", OK: true},
		{Name: "model", OK: true}, {Name: "config", OK: true},
	}
	for _, s := range stepsFor(green) {
		if s.needed {
			t.Errorf("all-green should need no step, got %q", s.script)
		}
	}
	// A single failed check maps to exactly its fixing script.
	cases := map[string]string{
		"deps":         "01-install-deps.sh",
		"opencode":     "01-install-deps.sh",
		"build-deps":   "01-install-deps.sh",
		"llama-server": "02-build-llama-cpp.sh",
		"gpu":          "02-build-llama-cpp.sh",
		"model":        "03-download-model.sh",
		"config":       "04-install-opencode-config.sh",
	}
	for failed, want := range cases {
		checks := []Check{{Name: "deps", OK: true}, {Name: failed, OK: false}}
		var got []string
		for _, s := range stepsFor(checks) {
			if s.needed {
				got = append(got, s.script)
			}
		}
		if len(got) != 1 || got[0] != want {
			t.Errorf("failed %q → scripts %v, want [%s]", failed, got, want)
		}
	}
}

func TestSimpleLogFilter(t *testing.T) {
	show := []string{
		"error: CUDA out of memory",
		"warn: MemAvailable is below 8 GiB",
		"load_model: failed to load",
	}
	hide := []string{
		"print_info: model params = ...",
		"srv  new_connection",
		"slot 0 is processing",
		"listening on 127.0.0.1:8080",
	}
	for _, s := range show {
		if !simpleLogRe.MatchString(s) {
			t.Errorf("should show %q", s)
		}
	}
	for _, s := range hide {
		if simpleLogRe.MatchString(s) {
			t.Errorf("should hide %q", s)
		}
	}
}

func TestParseMiB(t *testing.T) {
	for _, c := range []struct {
		in   string
		want int
		ok   bool
	}{
		{"132 MiB", 132, true},
		{" 513   MiB ", 513, true},
		{"n/a", 0, false},
		{"", 0, false},
	} {
		got, ok := parseMiB(c.in)
		if got != c.want || ok != c.ok {
			t.Errorf("parseMiB(%q) = (%d, %v), want (%d, %v)", c.in, got, ok, c.want, c.ok)
		}
	}
}

func TestLogFilePathAndWithEnv(t *testing.T) {
	// Unset → default next to home; set → honored (even empty = disabled).
	t.Setenv("LLM_LOG_FILE", "")
	if got := logFilePath(); got != "" {
		t.Errorf("empty LLM_LOG_FILE should disable, got %q", got)
	}
	t.Setenv("LLM_LOG_FILE", "/tmp/x.log")
	if got := logFilePath(); got != "/tmp/x.log" {
		t.Errorf("logFilePath = %q, want /tmp/x.log", got)
	}
	// withEnv replaces an existing key instead of appending a duplicate.
	got := withEnv([]string{"A=1", "LLM_LOG_FILE=/old", "B=2"}, "LLM_LOG_FILE", "")
	joined := strings.Join(got, " ")
	if strings.Contains(joined, "/old") || !strings.Contains(joined, "LLM_LOG_FILE=") {
		t.Errorf("withEnv = %v", got)
	}
}
