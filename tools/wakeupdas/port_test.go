package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeHelp advertises every option the launcher may use, the way llama-server --help prints them.
func fakeHelp(extra ...string) string {
	opts := append([]string{}, requiredOptions...)
	opts = append(opts, "--moe-cache-mib", "--reasoning-budget", "--reasoning-budget-message", "--cache-ram",
		"--ctx-checkpoints", "--checkpoint-every-n-tokens", "--kv-unified", "--no-cache-idle-slots",
		"--kv-unified-per-slot", "--slot-save-path", "--spec-type", "--spec-draft-n-max", "--mmproj")
	opts = append(opts, extra...)
	var b strings.Builder
	for _, o := range opts {
		b.WriteString("-x,    " + o + " N    some help text\n")
	}
	return b.String()
}

func envFrom(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
}

// flagValue returns the argument after flag, or "" (and false) when flag is absent.
func flagValue(args []string, flag string) (string, bool) {
	for i, a := range args {
		if a == flag {
			if i+1 < len(args) {
				return args[i+1], true
			}
			return "", true
		}
	}
	return "", false
}

func TestHasOption(t *testing.T) {
	help := "-c,    --ctx-size N\n       --fit [on|off]\n       --fit-target MiB\n--jinja\n"
	for _, o := range []string{"--ctx-size", "--fit", "--fit-target", "--jinja"} {
		if !hasOption(help, o) {
			t.Errorf("%s should be found", o)
		}
	}
	for _, o := range []string{"--ctx", "--fi", "--reasoning"} {
		if hasOption(help, o) {
			t.Errorf("%s must not match a longer option", o)
		}
	}
}

func TestParseLaunchEnvDefaultsAndValidation(t *testing.T) {
	c, err := parseLaunchEnv(envFrom(map[string]string{}))
	if err != nil {
		t.Fatal(err)
	}
	if c.Ctx != 262144 || c.Parallel != 2 || c.SideCtx != 131072 || c.NCMoE != 22 || c.ReasoningBudget != 2048 {
		t.Errorf("defaults: %+v", c)
	}
	// Owner-fixed compaction floor: 87.5% of the window.
	if c.CompactionAt != 229376 {
		t.Errorf("CompactionAt = %d, want 229376", c.CompactionAt)
	}
	if c.Temp != "1.0" || c.TopP != "0.95" || c.PresencePenalty != "0" {
		t.Errorf("thinking sampling: %s %s %s", c.Temp, c.TopP, c.PresencePenalty)
	}
	c, _ = parseLaunchEnv(envFrom(map[string]string{"LLM_THINKING": "0"}))
	if c.Temp != "0.7" || c.TopP != "0.8" || c.PresencePenalty != "1.5" {
		t.Errorf("non-thinking sampling: %s %s %s", c.Temp, c.TopP, c.PresencePenalty)
	}
	bad := []map[string]string{
		{"LLM_PARALLEL": "0"}, {"LLM_PARALLEL": "9"}, {"LLM_NCMOE": "41"}, {"LLM_PORT": "70000"},
		{"LLM_UBATCH": "4096"}, {"LLM_FIT": "maybe"}, {"LLM_KV_K": "q3_k"}, {"LLM_CTX": "x"},
		{"LLM_CTX_CHECKPOINTS": "0"}, {"LLM_THINKING": "yes"}, {"LLM_TEMP": "-1"},
	}
	for _, env := range bad {
		if _, err := parseLaunchEnv(envFrom(env)); err == nil {
			t.Errorf("%v should be rejected", env)
		}
	}
	c, _ = parseLaunchEnv(envFrom(map[string]string{"LLM_COMPACTION_AT": "300000"}))
	if len(c.Warnings) == 0 {
		t.Error("COMPACTION_AT >= CTX should warn")
	}
}

func TestBuildServerArgsLanesAndOptions(t *testing.T) {
	slotDir := t.TempDir()
	c, err := parseLaunchEnv(envFrom(map[string]string{"LLM_SLOT_DIR": slotDir}))
	if err != nil {
		t.Fatal(err)
	}
	p, err := buildServerArgs(c, fakeHelp(), 4, 8)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"--ctx-size": "393216", "--parallel": "2", "--kv-unified-per-slot": "262144",
		"--n-cpu-moe": "22", "--reasoning-budget": "2048", "--cache-ram": "1536",
		"--threads": "4", "--threads-batch": "8", "--slot-save-path": slotDir,
		"--override-tensor": "per_layer_token_embd=CPU", "--reasoning": "on",
	}
	for f, v := range want {
		if got, ok := flagValue(p.Args, f); !ok || got != v {
			t.Errorf("%s = %q, want %q", f, got, v)
		}
	}
	for _, f := range []string{"--kv-unified", "--no-cache-idle-slots", "--no-context-shift", "--jinja"} {
		if _, ok := flagValue(p.Args, f); !ok {
			t.Errorf("%s missing", f)
		}
	}
	if p.Restore {
		t.Error("no main.slot: restore must be off")
	}
	os.WriteFile(filepath.Join(slotDir, "main.slot"), []byte("x"), 0o644)
	if p, _ = buildServerArgs(c, fakeHelp(), 4, 8); !p.Restore {
		t.Error("non-empty main.slot: restore must be on")
	}

	// Single slot: no lane flags, pool = CTX.
	c1, _ := parseLaunchEnv(envFrom(map[string]string{"LLM_PARALLEL": "1", "LLM_SLOT_DIR": slotDir}))
	p1, _ := buildServerArgs(c1, fakeHelp(), 4, 8)
	if v, _ := flagValue(p1.Args, "--ctx-size"); v != "262144" {
		t.Errorf("single-slot ctx = %s", v)
	}
	if _, ok := flagValue(p1.Args, "--kv-unified"); ok {
		t.Error("single slot must not pass --kv-unified")
	}

	// The launcher never passes a client-overridable budget other than the fallback.
	if strings.Count(strings.Join(p.Args, " "), "--reasoning-budget ") != 1 {
		t.Error("exactly one --reasoning-budget expected")
	}

	// A missing required option is a hard error; a missing optional one is a warning.
	if _, err := buildServerArgs(c, strings.Replace(fakeHelp(), "--no-context-shift", "--nope", 1), 4, 8); err == nil {
		t.Error("missing --no-context-shift must be an error")
	}
	p2, err := buildServerArgs(c, strings.Replace(fakeHelp(), "--cache-ram", "--nope", 1), 4, 8)
	if err != nil || !strings.Contains(strings.Join(p2.Summary, "\n"), "--cache-ram is unavailable") {
		t.Errorf("missing --cache-ram should warn, err=%v", err)
	}
	cm, _ := parseLaunchEnv(envFrom(map[string]string{"LLM_NCMOE": "0", "LLM_OFFLOAD_MIN_BATCH": "64"}))
	pm, _ := buildServerArgs(cm, fakeHelp(), 4, 8)
	if _, ok := flagValue(pm.Args, "--n-cpu-moe"); ok {
		t.Error("NCMOE=0 must omit --n-cpu-moe")
	}
	if len(pm.Env) != 1 || pm.Env[0] != "GGML_OP_OFFLOAD_MIN_BATCH=64" {
		t.Errorf("env = %v", pm.Env)
	}
}

func TestShellJoin(t *testing.T) {
	got := shellJoin([]string{"a", "b c", "it's"})
	if got != `a 'b c' 'it'\''s'` {
		t.Errorf("shellJoin = %s", got)
	}
}

func TestInstallFileBackups(t *testing.T) {
	d := t.TempDir()
	src, dst := filepath.Join(d, "src"), filepath.Join(d, "dst")
	os.WriteFile(src, []byte("new"), 0o644)
	os.WriteFile(dst, []byte("old"), 0o644)
	os.WriteFile(dst+".bak.20250101", []byte("ancient"), 0o644)
	if err := installFile(src, dst); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(dst); string(b) != "new" {
		t.Errorf("dst = %s", b)
	}
	if b, _ := os.ReadFile(dst + ".bak"); string(b) != "old" {
		t.Errorf("bak = %s", b)
	}
	if fileExists(dst + ".bak.20250101") {
		t.Error("timestamped backups must be removed")
	}
	// Identical content: no new backup.
	os.Remove(dst + ".bak")
	installFile(src, dst)
	if fileExists(dst + ".bak") {
		t.Error("identical file must not be backed up")
	}
}

func TestDeployPairsExtras(t *testing.T) {
	root := sourceRoot()
	core := deployPairs(root, "/cfg", false)
	all := deployPairs(root, "/cfg", true)
	if len(all) <= len(core) {
		t.Fatalf("extras add nothing: %d vs %d", len(all), len(core))
	}
	for _, p := range all {
		if strings.HasSuffix(p[0], ".test.ts") {
			t.Errorf("test file deployed: %s", p[0])
		}
	}
}

func TestInitProjectNeverOverwrites(t *testing.T) {
	tpl := filepath.Join(sourceRoot(), "config", "project-templates")
	proj := t.TempDir()
	os.MkdirAll(filepath.Join(proj, ".git", "info"), 0o755)
	os.WriteFile(filepath.Join(proj, "AGENTS.md"), []byte("mine"), 0o644)
	if err := initProject(tpl, proj); err != nil {
		t.Fatal(err)
	}
	if err := initProject(tpl, proj); err != nil { // idempotent
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(proj, "AGENTS.md")); string(b) != "mine" {
		t.Error("existing AGENTS.md overwritten")
	}
	for _, f := range []string{".agent/HANDOFF.md", ".agent/SCRATCH.md", ".agent/PLAN.md", "opencode.json", ".opencode/agents/reviewer.md"} {
		if !fileExists(filepath.Join(proj, f)) {
			t.Errorf("%s not created", f)
		}
	}
	ex, _ := os.ReadFile(filepath.Join(proj, ".git", "info", "exclude"))
	if strings.Count(string(ex), ".agent/") != 1 {
		t.Errorf("exclude = %q", ex)
	}
}

func TestHoldsModels(t *testing.T) {
	d := t.TempDir()
	os.MkdirAll(filepath.Join(d, "a"), 0o755)
	os.WriteFile(filepath.Join(d, "a", "m.gguf"), nil, 0o644)
	os.MkdirAll(filepath.Join(d, "b"), 0o755)
	if !holdsModels(filepath.Join(d, "a"), "/elsewhere") {
		t.Error("dir with gguf must be protected")
	}
	if holdsModels(filepath.Join(d, "b"), "/elsewhere") {
		t.Error("empty dir is not protected")
	}
	if !holdsModels(d, filepath.Join(d, "b")) {
		t.Error("parent of the model dir must be protected")
	}
}

func TestStaleCMakeCache(t *testing.T) {
	cache := []byte("CMAKE_CUDA_COMPILER:FILEPATH=/usr/local/cuda-13.0/bin/nvcc\n")
	if staleCMakeCache(cache, "/usr/local/cuda-12.8/bin/nvcc") == "" {
		t.Error("different compiler must be stale")
	}
	if staleCMakeCache(cache, "/usr/local/cuda-13.0/bin/nvcc") != "" {
		t.Error("same compiler is not stale")
	}
}

func TestVerifyTaskAnswers(t *testing.T) {
	root := sourceRoot()
	ok := map[string]string{
		"t3-longctx": "The window is 2027-04-19 at 03:17 UTC.",
		"t5-trivial": "17 * 23 = 391",
	}
	for task, ans := range ok {
		if err := verifyTask(root, task, t.TempDir(), ans); err != nil {
			t.Errorf("%s: %v", task, err)
		}
	}
	if verifyTask(root, "t3-longctx", t.TempDir(), "April 19, 2027 at 3:17") == nil {
		t.Error("t3 without 03:17 must fail")
	}
	if verifyTask(root, "t5-trivial", t.TempDir(), "392") == nil {
		t.Error("t5 wrong answer must fail")
	}
}

func TestParseRunJSONL(t *testing.T) {
	in := `{"type":"text","part":{"text":"hello "}}
{"type":"tool_use","part":{"error":"boom"}}
{"type":"text","part":{"text":"world"}}
{"type":"error","error":{"message":"x"}}`
	ans, errs := parseRunJSONL([]byte(in))
	if ans != "hello world" || errs != 2 {
		t.Errorf("got %q %d", ans, errs)
	}
}

func TestSpliceAndMergeRows(t *testing.T) {
	doc := filepath.Join(t.TempDir(), "b.md")
	os.WriteFile(doc, []byte("x\n<!-- bench:context:rows -->\n| h |\n| 4096 | old |\n| 32768 | keep |\n<!-- /bench:context:rows -->\ny"), 0o644)
	rows := mergeSizeRows(doc, []string{"| 4096 | new |"}, []int{4096})
	if err := spliceRows(doc, "bench:context:rows", []string{"| h |"}, rows); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(doc)
	want := "x\n<!-- bench:context:rows -->\n| h |\n| 4096 | new |\n| 32768 | keep |\n<!-- /bench:context:rows -->\ny"
	if string(b) != want {
		t.Errorf("got:\n%s", b)
	}
}

func TestFreshDeployWipesOnlyManaged(t *testing.T) {
	root := t.TempDir()
	cfg := filepath.Join(t.TempDir(), "opencode")
	mk := func(p, s string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mk(filepath.Join(root, "config", "opencode.json"), `{"model":"new"}`)
	mk(filepath.Join(root, "config", "AGENTS.global.md"), "rules")
	mk(filepath.Join(root, "config", "commands", "plan.md"), "plan")
	mk(filepath.Join(root, "config", "plugins", "adaptive-reasoning", "a.ts"), "a")
	mk(filepath.Join(root, "config", "plugins", "adaptive-reasoning", "a.test.ts"), "t")

	mk(filepath.Join(cfg, "opencode.json"), `{"model":"old"}`)
	mk(filepath.Join(cfg, "opencode.json.bak"), "old")
	mk(filepath.Join(cfg, "opencode.jsonc"), "stale")
	mk(filepath.Join(cfg, "commands", "gone.md"), "removed upstream")
	mk(filepath.Join(cfg, "plugins", "old-plugin", "x.ts"), "stale")
	mk(filepath.Join(cfg, "service.json"), "secret")
	mk(filepath.Join(cfg, "cli.json"), "prefs")
	mk(filepath.Join(cfg, "package.json"), "{}")
	mk(filepath.Join(cfg, "node_modules", "@opencode", "plugin", "package.json"), "{}")

	res, err := freshDeploy(root, cfg, false)
	if err != nil {
		t.Fatal(err)
	}
	if res.Written != 4 || res.Unchanged != 0 {
		t.Fatalf("written=%d unchanged=%d, want 4/0", res.Written, res.Unchanged)
	}
	for _, gone := range []string{"opencode.json.bak", "opencode.jsonc", "commands/gone.md", "plugins/old-plugin", "plugins/adaptive-reasoning/a.test.ts"} {
		if _, err := os.Stat(filepath.Join(cfg, gone)); err == nil {
			t.Errorf("%s should be gone", gone)
		}
	}
	for _, kept := range []string{"service.json", "cli.json", "package.json", "node_modules/@opencode/plugin/package.json"} {
		if _, err := os.Stat(filepath.Join(cfg, kept)); err != nil {
			t.Errorf("%s should be kept: %v", kept, err)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(cfg, "opencode.json")); string(b) != `{"model":"new"}` {
		t.Errorf("opencode.json = %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(cfg, "AGENTS.md")); string(b) != "rules" {
		t.Errorf("AGENTS.md = %q", b)
	}
}

// A second deploy with nothing changed must not touch a single file: the OpenCode service
// watches them, and any rewrite injects "instructions changed" into live sessions.
func TestFreshDeployIsIdempotent(t *testing.T) {
	root := t.TempDir()
	cfg := filepath.Join(t.TempDir(), "opencode")
	for p, s := range map[string]string{
		"config/opencode.json":                       `{"a":1}`,
		"config/AGENTS.global.md":                    "rules",
		"config/commands/plan.md":                    "plan",
		"config/plugins/adaptive-reasoning/index.ts": "x",
	} {
		full := filepath.Join(root, p)
		_ = os.MkdirAll(filepath.Dir(full), 0o755)
		if err := os.WriteFile(full, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := freshDeploy(root, cfg, false); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	agents := filepath.Join(cfg, "AGENTS.md")
	if err := os.Chtimes(agents, old, old); err != nil {
		t.Fatal(err)
	}
	stray := filepath.Join(cfg, "commands", "stray.md")
	if err := os.WriteFile(stray, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := freshDeploy(root, cfg, false)
	if err != nil {
		t.Fatal(err)
	}
	if res.Written != 0 || res.Unchanged != 4 {
		t.Fatalf("second deploy written=%d unchanged=%d, want 0/4", res.Written, res.Unchanged)
	}
	if len(res.Removed) != 1 || res.Removed[0] != filepath.Join("commands", "stray.md") {
		t.Fatalf("removed = %v, want [commands/stray.md]", res.Removed)
	}
	if info, _ := os.Stat(agents); !info.ModTime().Equal(old) {
		t.Errorf("AGENTS.md was rewritten although identical")
	}
	if _, err := freshDeploy(root, filepath.Join(t.TempDir(), "notopencode"), false); err == nil {
		t.Error("expected refusal for a dir not named opencode")
	}
}

func TestWipeRefusesNonOpencodeDir(t *testing.T) {
	if _, err := wipeManagedConfig(t.TempDir()); err == nil {
		t.Fatal("expected refusal for a dir not named opencode")
	}
}

func TestGitExcludeAppendsOnlyMissing(t *testing.T) {
	project := t.TempDir()
	excl := filepath.Join(project, ".git", "info", "exclude")
	_ = os.MkdirAll(filepath.Dir(excl), 0o755)
	if err := os.WriteFile(excl, []byte("# comment\n.agent/"), 0o644); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := gitExclude(project, ".agent/", ".serena/"); err != nil {
			t.Fatal(err)
		}
	}
	if b, _ := os.ReadFile(excl); string(b) != "# comment\n.agent/\n.serena/\n" {
		t.Fatalf("exclude = %q", b)
	}
}
