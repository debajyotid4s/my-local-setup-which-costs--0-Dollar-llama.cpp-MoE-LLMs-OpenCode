package main

// setup.go: the install pipeline, ported from scripts/00..06.
//   deps      01-install-deps.sh        system packages, hf CLI, OpenCode; driver/CUDA sanity
//   build     02-build-llama-cpp.sh     llama.cpp for the detected CUDA arch (sm_70 needs CUDA 12.x)
//   download  03-download-model.sh      Qwen4-35B-A3B UD-IQ4_XS, both shards
//   deploy    04-install-opencode-config.sh   config/ -> ~/.config/opencode (one .bak per file)
//   init      05-init-project.sh        per-project memory files and agents
//   clean     00-clean-old-setup.sh     archive an old setup (dry run by default; never deletes)
//   isolation 06-install-docker-isolation.sh + docker-isolated.sh

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
)

// pluginVersion pins @opencode/plugin to the installed OpenCode 2.x minor.
const pluginVersion = "2.4.2"

var nvccReleaseRe = regexp.MustCompile(`release (\d+)\.`)

func cudaMajor(nvcc string) string {
	out, _ := output(nvcc, "--version")
	if m := nvccReleaseRe.FindStringSubmatch(out); m != nil {
		return m[1]
	}
	return ""
}

func findNVCC() string {
	if p, err := exec.LookPath("nvcc"); err == nil {
		return p
	}
	if fileExists("/usr/local/cuda/bin/nvcc") {
		return "/usr/local/cuda/bin/nvcc"
	}
	return ""
}

func isVolta(gpuName string) bool {
	u := strings.ToUpper(gpuName)
	return strings.Contains(u, "V100") || strings.Contains(u, "GV100") ||
		(strings.Contains(u, "TITAN") && strings.Contains(u, " V"))
}

// ── deps ─────────────────────────────────────────────────────────────────────

func cmdDeps(args []string) error {
	if _, err := exec.LookPath("apt-get"); err != nil {
		return fmt.Errorf("apt-get not found. This targets Debian/Ubuntu; install the equivalent packages manually")
	}
	say("Installing build dependencies")
	if err := run("", "sudo", "apt-get", "update"); err != nil {
		warnf("apt-get update reported errors (often a third-party repo); continuing with existing package lists.")
	}
	if err := run("", "sudo", "apt-get", "install", "-y", "build-essential", "cmake", "git", "curl", "wget",
		"pkg-config", "libcurl4-openssl-dev", "python3", "python3-pip", "pipx", "pciutils", "jq"); err != nil {
		return err
	}

	say("Checking the NVIDIA driver and GPU")
	if _, err := exec.LookPath("nvidia-smi"); err != nil {
		return fmt.Errorf("nvidia-smi not found. Install the NVIDIA driver first")
	}
	gpu, _ := output("nvidia-smi", "--query-gpu=name", "--format=csv,noheader")
	gpu = strings.TrimSpace(firstLine(gpu))
	drv, _ := output("nvidia-smi", "--query-gpu=driver_version", "--format=csv,noheader")
	fmt.Printf("GPU: %s | Driver: %s\n", gpu, firstLine(drv))

	say("Checking the CUDA toolkit")
	nvcc := findNVCC()
	if nvcc == "" {
		return fmt.Errorf("nvcc not found. Install a CUDA toolkit and add its bin directory to PATH")
	}
	major := cudaMajor(nvcc)
	fmt.Printf("nvcc: %s (CUDA major version: %s)\n", nvcc, major)
	// CUDA 13 dropped offline Volta (sm_70) support: V100 needs 12.x.
	if isVolta(gpu) && major != "12" {
		return fmt.Errorf("%s is Volta (sm_70) and needs CUDA 12.x; found CUDA %s", gpu, major)
	}
	if major != "12" && major != "13" {
		return fmt.Errorf("CUDA %s is not supported. Install CUDA 12.x (Volta) or 12.x/13.x", major)
	}
	fmt.Printf("CUDA %s: OK for this GPU.\n", major)

	say("Installing the Hugging Face CLI (via pipx)")
	_ = exec.Command("pipx", "ensurepath").Run()
	os.Setenv("PATH", filepath.Join(homeDir(), ".local", "bin")+":"+os.Getenv("PATH"))
	if p, ok := lookPath("hf"); ok {
		fmt.Println("hf already installed:", p)
	} else if err := run("", "pipx", "install", "huggingface_hub[cli]"); err != nil {
		if err := run("", "pipx", "install", "huggingface_hub"); err != nil {
			return err
		}
	}
	if _, ok := lookPath("hf"); !ok {
		warnf("'hf' not on PATH yet. Open a new shell (or export PATH=\"$HOME/.local/bin:$PATH\").")
	}

	if os.Getenv("SKIP_OPENCODE") != "1" {
		say("Installing OpenCode")
		if _, err := exec.LookPath("opencode"); err == nil {
			ver, _ := output("opencode", "--version")
			if m := regexp.MustCompile(`^v?(\d+)`).FindStringSubmatch(strings.TrimPrefix(firstLine(ver), "opencode ")); m != nil && atoiOr(m[1], 0) < 2 {
				return fmt.Errorf("OpenCode %s is too old; this bundle needs 2.x. Remove it and rerun", ver)
			}
			fmt.Println("opencode already installed:", firstLine(ver))
		} else if err := run("", "bash", "-c", "curl -fsSL https://opencode.ai/install | bash"); err != nil {
			return err
		}
	}
	say("Done")
	fmt.Println("Next: wakeupdas build")
	return nil
}

// ── build ────────────────────────────────────────────────────────────────────

// resolveCUDA picks the nvcc for arch: Volta (70) must use CUDA 12.x; when PATH points at a newer
// toolkit, an installed /usr/local/cuda-12.* is preferred automatically.
func resolveCUDA(arch string) (string, string, error) {
	nvcc := findNVCC()
	if nvcc == "" {
		return "", "", fmt.Errorf("nvcc not found. Install a CUDA toolkit and add its bin directory to PATH")
	}
	major := cudaMajor(nvcc)
	if major == "" {
		return "", "", fmt.Errorf("could not read the CUDA version from nvcc")
	}
	if arch == "70" && major != "12" {
		cands, _ := filepath.Glob("/usr/local/cuda-12.*/bin/nvcc")
		sort.Sort(sort.Reverse(sort.StringSlice(cands)))
		cands = append(cands, "/usr/local/cuda-12/bin/nvcc")
		for _, c := range cands {
			if fileExists(c) && cudaMajor(c) == "12" {
				warnf("PATH nvcc is CUDA %s; using %s (CUDA 12) for sm_70.", major, c)
				nvcc, major = c, "12"
				break
			}
		}
	}
	if atoiOr(major, 0) < 12 {
		return "", "", fmt.Errorf("CUDA %s found; CUDA 12 or newer is required", major)
	}
	if arch == "70" && major != "12" {
		return "", "", fmt.Errorf("Volta (sm_70) needs CUDA 12.x; CUDA %s is installed and no 12.x toolkit was found under /usr/local", major)
	}
	return nvcc, major, nil
}

// staleCMakeCache reports why an existing CMakeCache.txt must be reconfigured: CMake caches the
// CUDA compiler and toolkit from the first configure, and a 13.x toolkit links libcublas 13,
// which fails on sm_70 at the first decode.
func staleCMakeCache(cache []byte, nvcc string) string {
	real := func(p string) string {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return r
		}
		return p
	}
	want := real(nvcc)
	for _, key := range []string{"CMAKE_CUDA_COMPILER", "CUDAToolkit_NVCC_EXECUTABLE"} {
		m := regexp.MustCompile(`(?m)^` + key + `:[A-Z_]*=(.*)$`).FindSubmatch(cache)
		if m != nil && len(m[1]) > 0 && real(string(m[1])) != want {
			label := "compiler"
			if key != "CMAKE_CUDA_COMPILER" {
				label = "toolkit"
			}
			return label + " " + string(m[1])
		}
	}
	return ""
}

func cmdBuild(args []string) error {
	dir := expandHome(envDefault("LLAMA_DIR", filepath.Join(homeDir(), "llama.cpp")))
	ref := os.Getenv("LLAMA_REF")
	arch := os.Getenv("CMAKE_CUDA_ARCHITECTURES")
	if arch == "" {
		out, _ := output("nvidia-smi", "--query-gpu=compute_cap", "--format=csv,noheader")
		arch = strings.NewReplacer(".", "", " ", "").Replace(firstLine(out))
		if !reUint.MatchString(arch) {
			warnf("Could not detect compute capability; defaulting to 70 (V100). Set CMAKE_CUDA_ARCHITECTURES to override.")
			arch = "70"
		}
	}
	nvcc, _, err := resolveCUDA(arch)
	if err != nil {
		return err
	}
	// Compile and link must use the SAME toolkit.
	cudaRoot := strings.TrimSuffix(nvcc, "/bin/nvcc")
	os.Setenv("CUDACXX", nvcc)
	os.Setenv("CUDAToolkit_ROOT", cudaRoot)

	say("Fetching llama.cpp into %s", dir)
	if fileExistsDir(filepath.Join(dir, ".git")) {
		if err := run("", "git", "-C", dir, "fetch", "--tags", "origin"); err != nil {
			return err
		}
		if err := run("", "git", "-C", dir, "pull", "--ff-only"); err != nil {
			warnf("Could not fast-forward (detached HEAD or local changes?). Building what is checked out.")
		}
	} else if err := run("", "git", "clone", "https://github.com/ggml-org/llama.cpp", dir); err != nil {
		return err
	}
	if ref != "" {
		if err := run("", "git", "-C", dir, "checkout", ref); err != nil {
			return err
		}
	}
	head, _ := output("git", "-C", dir, "rev-parse", "--short", "HEAD")
	fmt.Println("Building commit:", head)

	build := filepath.Join(dir, "build")
	var fresh []string
	if cache, err := os.ReadFile(filepath.Join(build, "CMakeCache.txt")); err == nil {
		if why := staleCMakeCache(cache, nvcc); why != "" {
			warnf("CMake cache uses %s; reconfiguring with %s (fresh configure).", why, nvcc)
			if h, _ := output("cmake", "--help"); strings.Contains(h, "--fresh") {
				fresh = []string{"--fresh"}
			} else {
				os.Remove(filepath.Join(build, "CMakeCache.txt"))
			}
		}
	}
	say("Configuring (CUDA on, architecture %s)", arch)
	cfg := append([]string{"-S", dir, "-B", build}, fresh...)
	cfg = append(cfg, "-DGGML_CUDA=ON", "-DCMAKE_CUDA_ARCHITECTURES="+arch, "-DCUDAToolkit_ROOT="+cudaRoot,
		"-DGGML_CUDA_FORCE_MMQ=ON", "-DGGML_CUDA_FA_QUANTS=q4_0-q4_0;q8_0-q8_0", "-DCMAKE_BUILD_TYPE=Release")
	if err := run("", "cmake", cfg...); err != nil {
		return err
	}
	say("Compiling (this can take several minutes)")
	_, logical := cpuCounts()
	if err := run("", "cmake", "--build", build, fmt.Sprintf("-j%d", logical),
		"--target", "llama-server", "llama-cli", "llama-bench"); err != nil {
		return err
	}
	server := filepath.Join(build, "bin", "llama-server")
	if !fileExists(server) {
		return fmt.Errorf("build finished but %s is missing", server)
	}
	say("Build OK. Flags available in this build:")
	help, _ := output(server, "--help")
	for _, f := range []string{"--n-cpu-moe", "--fit", "--flash-attn", "--jinja", "--ctx-checkpoints",
		"--checkpoint-min-step", "--checkpoint-every-n-tokens", "--reasoning-budget", "--chat-template-kwargs",
		"--kv-unified-per-slot", "--no-cache-idle-slots", "--slot-save-path"} {
		mark := "[ ]"
		if strings.Contains(help, f) {
			mark = "[x]"
		}
		fmt.Printf("  %s %s\n", mark, f)
	}
	fmt.Println("\nNext: wakeupdas download")
	return nil
}

func fileExistsDir(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// ── download ─────────────────────────────────────────────────────────────────

func cmdDownload(args []string) error {
	os.Setenv("PATH", filepath.Join(homeDir(), ".local", "bin")+":"+os.Getenv("PATH"))
	hf, ok := lookPath("hf")
	if !ok {
		return fmt.Errorf("'hf' not found. Run `wakeupdas deps` first (or open a new shell)")
	}
	repo := envDefault("MODEL_REPO", "unsloth/Qwen4-35B-A3B-GGUF")
	quant := envDefault("MODEL_QUANT", "UD-IQ4_XS")
	dir := expandHome(envDefault("MODEL_DIR", filepath.Join(homeDir(), "models", "qwen4")))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err == nil {
		// hf resumes partial downloads, so count what is already there toward the 31 GB.
		have := int64(0)
		_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() && strings.Contains(d.Name(), quant) {
				if i, e := d.Info(); e == nil {
					have += i.Size()
				}
			}
			return nil
		})
		avail := int64(st.Bavail) * int64(st.Bsize)
		if (avail+have)>>30 < 31 {
			return fmt.Errorf("only %d GB free in %s; need roughly 31 GB. Free up space or set MODEL_DIR", avail>>30, dir)
		}
	}
	say("Downloading %s (*%s*) to %s", repo, quant, dir)
	if err := run("", hf, "download", repo, "--include", "*"+quant+"*", "--local-dir", dir); err != nil {
		return err
	}
	say("Downloaded files")
	var files []string
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.Contains(d.Name(), quant) && strings.HasSuffix(d.Name(), ".gguf") {
			files = append(files, p)
		}
		return nil
	})
	sort.Strings(files)
	if len(files) == 0 {
		return fmt.Errorf("no *%s*.gguf under %s. Check the repo's file list", quant, dir)
	}
	model := files[0]
	for _, f := range files {
		if i, err := os.Stat(f); err == nil {
			fmt.Printf("  %6.2f GiB  %s\n", float64(i.Size())/(1<<30), f)
		}
		if strings.Contains(f, "00001-of-") {
			model = f
		}
	}
	fmt.Printf("\nStart the server with: LLM_MODEL=%s wakeupdas up\nNext: wakeupdas deploy\n", model)
	return nil
}

// ── deploy ───────────────────────────────────────────────────────────────────

// installFile copies src to dst; a differing dst is backed up once as dst.bak (older
// dst.bak.<timestamp> copies from earlier installers are removed).
func installFile(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return fmt.Errorf("missing source file: %s", src)
	}
	old, _ := filepath.Glob(dst + ".bak.[0-9]*")
	for _, o := range old {
		os.Remove(o)
	}
	if cur, err := os.ReadFile(dst); err == nil && !bytes.Equal(cur, data) {
		if err := os.WriteFile(dst+".bak", cur, 0o644); err != nil {
			return err
		}
		fmt.Printf("  backed up existing file -> %s.bak\n", dst)
	}
	if err := copyFileMode(src, dst, 0o644); err != nil {
		return err
	}
	fmt.Printf("  installed %s\n", dst)
	return nil
}

// deployPairs is the full install list. configPairs (drift check) is its core subset.
func deployPairs(root, cfg string, extras bool) [][2]string {
	pairs := configPairs(root, cfg)
	if extras {
		for _, plugin := range []string{"deliberate", "decision-gate", "session-control"} {
			src := filepath.Join(root, "config", "plugins", plugin)
			entries, _ := os.ReadDir(src)
			for _, e := range entries {
				if e.IsDir() || strings.HasSuffix(e.Name(), ".test.ts") {
					continue
				}
				pairs = append(pairs, [2]string{filepath.Join(src, e.Name()), filepath.Join(cfg, "plugins", plugin, e.Name())})
			}
		}
	}
	return pairs
}

// managedConfig lists what the repo ships into the OpenCode config dir. A fresh deploy deletes
// these (plus stray backups and alternative config files) and nothing else: node_modules,
// package*.json (the plugin SDK), service.json (service password) and cli.json (TUI
// preferences) belong to OpenCode or the user and are kept.
var managedConfig = []string{"opencode.json", "opencode.jsonc", "config.json", "AGENTS.md", "commands", "agents", "plugins"}

// deployResult reports what a fresh deploy changed in the config dir.
type deployResult struct {
	Written   int      // files created or rewritten because their bytes differed
	Unchanged int      // files already byte-identical to the repo (left untouched)
	Removed   []string // stale entries deleted (relative to cfg)
	Changed   []string // the written files (relative to cfg)
}

// wipeManagedConfig removes managedConfig entries and *.bak* files directly under cfg.
func wipeManagedConfig(cfg string) ([]string, error) {
	if filepath.Base(cfg) != "opencode" {
		return nil, fmt.Errorf("refusing to wipe %s: not an opencode config dir", cfg)
	}
	return pruneManagedConfig(cfg, nil)
}

// pruneManagedConfig deletes every file under the managed entries that is not in keep
// (absolute paths), then empty directories, then *.bak* files directly under cfg.
func pruneManagedConfig(cfg string, keep map[string]bool) ([]string, error) {
	var removed []string
	for _, name := range managedConfig {
		top := filepath.Join(cfg, name)
		info, err := os.Lstat(top)
		if err != nil {
			continue
		}
		if !info.IsDir() || keep == nil {
			if keep[top] {
				continue
			}
			if err := os.RemoveAll(top); err != nil {
				return removed, err
			}
			removed = append(removed, name)
			continue
		}
		var dirs []string
		err = filepath.WalkDir(top, func(p string, d os.DirEntry, werr error) error {
			if werr != nil {
				return werr
			}
			if d.IsDir() {
				dirs = append(dirs, p)
				return nil
			}
			if keep[p] {
				return nil
			}
			rel, _ := filepath.Rel(cfg, p)
			removed = append(removed, rel)
			return os.Remove(p)
		})
		if err != nil {
			return removed, err
		}
		for i := len(dirs) - 1; i >= 0; i-- { // deepest first; Remove fails on non-empty dirs
			if os.Remove(dirs[i]) == nil {
				rel, _ := filepath.Rel(cfg, dirs[i])
				removed = append(removed, rel+"/")
			}
		}
	}
	baks, _ := filepath.Glob(filepath.Join(cfg, "*.bak*"))
	for _, b := range baks {
		if err := os.RemoveAll(b); err != nil {
			return removed, err
		}
		removed = append(removed, filepath.Base(b))
	}
	return removed, nil
}

// freshDeploy makes the managed part of cfg an exact mirror of the repo, without backups:
// anything the repo does not ship (old files, removed plugins, backups, opencode.jsonc) is
// deleted, and every shipped file is written unless it is already byte-identical. The end
// state equals delete-and-copy, but identical files are not touched: the background
// `opencode serve --service` watches these files, and rewriting them makes it reload
// instructions into live sessions (which also invalidates slot 0's prompt cache).
func freshDeploy(root, cfg string, extras bool) (deployResult, error) {
	var res deployResult
	if err := validateRepoConfig(root); err != nil {
		return res, err
	}
	if filepath.Base(cfg) != "opencode" {
		return res, fmt.Errorf("refusing to deploy into %s: not an opencode config dir", cfg)
	}
	pairs := deployPairs(root, cfg, extras)
	keep := make(map[string]bool, len(pairs))
	for _, p := range pairs {
		keep[p[1]] = true
	}
	removed, err := pruneManagedConfig(cfg, keep)
	res.Removed = removed
	if err != nil {
		return res, err
	}
	for _, p := range pairs {
		want, err := os.ReadFile(p[0])
		if err != nil {
			return res, fmt.Errorf("read %s: %w", p[0], err)
		}
		if have, err := os.ReadFile(p[1]); err == nil && bytes.Equal(have, want) {
			if info, err := os.Stat(p[1]); err == nil && info.Mode().Perm() != 0o644 {
				_ = os.Chmod(p[1], 0o644)
			}
			res.Unchanged++
			continue
		}
		if err := copyFileMode(p[0], p[1], 0o644); err != nil {
			return res, fmt.Errorf("copy %s: %w", p[0], err)
		}
		res.Written++
		rel, _ := filepath.Rel(cfg, p[1])
		res.Changed = append(res.Changed, rel)
	}
	return res, nil
}

// summary is the one-line report `up` and `deploy --fresh` print.
func (r deployResult) summary() string {
	s := fmt.Sprintf("%d files in sync (%d written, %d unchanged)", r.Written+r.Unchanged, r.Written, r.Unchanged)
	if len(r.Removed) > 0 {
		s += fmt.Sprintf("; removed %d stale: %s", len(r.Removed), strings.Join(r.Removed, ", "))
	}
	return s
}

func validateRepoConfig(root string) error {
	raw, err := os.ReadFile(filepath.Join(root, "config", "opencode.json"))
	if err != nil {
		return err
	}
	var probe any
	if err := json.Unmarshal(raw, &probe); err != nil {
		return fmt.Errorf("config/opencode.json is not valid JSON: %w", err)
	}
	return nil
}

// ensurePluginSDK keeps @opencode/plugin on the installed CLI's minor.
func ensurePluginSDK(cfg string) error {
	installed := ""
	var pkg struct {
		Version string `json:"version"`
	}
	if b, err := os.ReadFile(filepath.Join(cfg, "node_modules", "@opencode", "plugin", "package.json")); err == nil &&
		json.Unmarshal(b, &pkg) == nil {
		installed = pkg.Version
	}
	if installed == pluginVersion {
		return nil
	}
	if _, err := exec.LookPath("npm"); err != nil {
		warnf("@opencode/plugin is missing or outdated and npm is unavailable.\n      Install it manually: cd %s && npm install @opencode/plugin@%s", cfg, pluginVersion)
		return nil
	}
	fmt.Printf("Installing @opencode/plugin@%s into %s ...\n", pluginVersion, cfg)
	return run(cfg, "npm", "install", "--no-fund", "--no-audit", "--save", "@opencode/plugin@"+pluginVersion)
}

// cmdDeploy installs the repo config. Default: copy, backing up each differing file once.
// --fresh: delete everything the repo ships (no backups) and copy it again; `up` does this.
func cmdDeploy(args []string) error {
	fresh := false
	for _, a := range args {
		switch a {
		case "--fresh":
			fresh = true
		default:
			return fmt.Errorf("unknown deploy option %q", a)
		}
	}
	root, err := findRoot()
	if err != nil {
		return err
	}
	cfg := opencodeConfigDir()
	// Opt-in plugins (OPENCODE_EXTRAS=1): deliberate needs LLM_PARALLEL>1 (ADR-013/014).
	extras := os.Getenv("OPENCODE_EXTRAS") == "1"
	if fresh {
		fmt.Println("Fresh install of OpenCode files into", cfg)
		res, err := freshDeploy(root, cfg, extras)
		if err != nil {
			return err
		}
		fmt.Println("  " + res.summary())
	} else {
		if err := validateRepoConfig(root); err != nil {
			return err
		}
		fmt.Println("Installing OpenCode files into", cfg)
		for _, p := range deployPairs(root, cfg, extras) {
			if err := installFile(p[0], p[1]); err != nil {
				return err
			}
		}
		// The V1 plugin used the old @opencode-ai/plugin API and cannot load in V2.
		if v1 := filepath.Join(cfg, "plugins", "better-compaction.ts"); fileExists(v1) {
			os.Remove(v1)
			fmt.Println("  removed V1 plugin", v1, "(cannot load in V2)")
		}
	}
	if err := ensurePluginSDK(cfg); err != nil {
		return err
	}
	fmt.Println("\nDone. Next: `wakeupdas up`, then `wakeupdas init /path/to/project` for each project.")
	return nil
}

// ── init ─────────────────────────────────────────────────────────────────────

func cmdInit(args []string) error {
	if len(args) != 1 {
		return fmt.Errorf("usage: wakeupdas init /path/to/project")
	}
	root, err := findRoot()
	if err != nil {
		return err
	}
	return initProject(filepath.Join(root, "config", "project-templates"), args[0])
}

// initProject prepares a project for the "no re-teaching" workflow. Existing files are never
// overwritten: .agent/HANDOFF.md (auto-loaded memory), SCRATCH.md (append-only journal),
// PLAN.md (task ledger), opencode.json, AGENTS.md and a read-only reviewer agent.
func initProject(tpl, project string) error {
	if err := os.MkdirAll(filepath.Join(project, ".agent"), 0o755); err != nil {
		return err
	}
	project, _ = filepath.Abs(project)
	place := func(rel, src, created, kept string) error {
		dst := filepath.Join(project, rel)
		if fileExists(dst) {
			fmt.Println(kept)
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		var data []byte
		if src != "" {
			var err error
			if data, err = os.ReadFile(filepath.Join(tpl, src)); err != nil {
				return err
			}
		}
		if err := os.WriteFile(dst, data, 0o644); err != nil {
			return err
		}
		fmt.Println(created)
		return nil
	}
	steps := [][4]string{
		{".agent/HANDOFF.md", "HANDOFF.md", "created .agent/HANDOFF.md", "kept existing .agent/HANDOFF.md"},
		{".agent/SCRATCH.md", "", "created .agent/SCRATCH.md", "kept existing .agent/SCRATCH.md"},
		{".agent/PLAN.md", "PLAN.md", "created .agent/PLAN.md (task ledger for /plan and /verify; NOT auto-loaded)", "kept existing .agent/PLAN.md"},
	}
	for _, s := range steps {
		if err := place(s[0], s[1], s[2], s[3]); err != nil {
			return err
		}
	}
	if fileExists(filepath.Join(project, "opencode.json")) {
		fmt.Printf("\nNOTE: %s/opencode.json already exists. Merge this key into it yourself:\n  \"instructions\": [\".agent/HANDOFF.md\"]\n", project)
	} else if err := place("opencode.json", "opencode.project.json", "created opencode.json", ""); err != nil {
		return err
	}
	if err := place("AGENTS.md", "AGENTS.project.md", "created AGENTS.md skeleton (fill it in, or run /init in OpenCode to improve it)", "kept existing AGENTS.md"); err != nil {
		return err
	}
	if err := place(".opencode/agents/reviewer.md", "reviewer.md", "created .opencode/agents/reviewer.md", "kept existing reviewer agent"); err != nil {
		return err
	}
	// Keep the agent's memory files (.agent/) and Serena's per-project index (.serena/,
	// created by the serena MCP server on first use) out of git without touching tracked files.
	if fileExistsDir(filepath.Join(project, ".git")) {
		if err := gitExclude(project, ".agent/", ".serena/"); err != nil {
			return err
		}
	}
	fmt.Printf("\nProject ready: %s\nStart the model server (wakeupdas up), then run 'opencode' inside the project.\n", project)
	return nil
}

// gitExclude appends each pattern missing from <project>/.git/info/exclude.
func gitExclude(project string, patterns ...string) error {
	excl := filepath.Join(project, ".git", "info", "exclude")
	if err := os.MkdirAll(filepath.Dir(excl), 0o755); err != nil {
		return err
	}
	cur, _ := os.ReadFile(excl)
	have := map[string]bool{}
	for _, l := range strings.Split(string(cur), "\n") {
		have[strings.TrimSpace(l)] = true
	}
	var add []string
	for _, p := range patterns {
		if !have[p] {
			add = append(add, p)
		}
	}
	if len(add) == 0 {
		return nil
	}
	f, err := os.OpenFile(excl, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	if len(cur) > 0 && !bytes.HasSuffix(cur, []byte("\n")) {
		f.WriteString("\n")
	}
	f.WriteString(strings.Join(add, "\n") + "\n")
	fmt.Printf("added %s to .git/info/exclude\n", strings.Join(add, " "))
	return nil
}

// ── clean ────────────────────────────────────────────────────────────────────

type cleanItem struct{ label, path string }

// holdsModels: true when moving path could take model files with it.
func holdsModels(path, modelDir string) bool {
	rp, rm := realPath(path), realPath(modelDir)
	if rm == rp || strings.HasPrefix(rm, rp+"/") {
		return true
	}
	found := false
	_ = filepath.WalkDir(path, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.HasSuffix(d.Name(), ".gguf") {
			found = true
			return fs.SkipAll
		}
		return nil
	})
	return found
}

func realPath(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		if a, err := filepath.Abs(r); err == nil {
			return a
		}
		return r
	}
	return p
}

func dirSizeHuman(p string) string {
	var n int64
	_ = filepath.WalkDir(p, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if i, e := d.Info(); e == nil {
				n += i.Size()
			}
		}
		return nil
	})
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1fG", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1fM", float64(n)/(1<<20))
	default:
		return fmt.Sprintf("%dK", n>>10)
	}
}

func processRunning(name string) bool {
	return exec.Command("pgrep", "-x", name).Run() == nil
}

// cmdClean retires a previous OpenCode + llama.cpp setup. Nothing is deleted: items are MOVED
// into ~/old-setup-archive-<time>/. Model files are never touched; programs are not touched;
// shell rc files, systemd units and per-project files are only reported.
func cmdClean(args []string) error {
	apply, keepAuth, system, llama := false, false, false, "keep"
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--apply":
			apply = true
		case "--keep-auth":
			keepAuth = true
		case "--system":
			system = true
		case "--llama":
			if i+1 < len(args) {
				llama = args[i+1]
				i++
			}
		default:
			return fmt.Errorf("usage: wakeupdas clean [--apply] [--llama keep|build|all] [--keep-auth] [--system]")
		}
	}
	if llama != "keep" && llama != "build" && llama != "all" {
		return fmt.Errorf("--llama must be keep, build or all")
	}
	home := homeDir()
	archive := filepath.Join(home, "old-setup-archive-"+time.Now().Format("20060102-150405"))
	llamaDir := expandHome(envDefault("LLAMA_DIR", filepath.Join(home, "llama.cpp")))
	modelFile := envDefault("LLM_MODEL", filepath.Join(home, "models", "qwen4", "Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf"))
	modelDir := expandHome(envDefault("MODEL_DIR", filepath.Dir(modelFile)))
	xdg := func(k, def string) string { return envDefault(k, filepath.Join(home, def)) }
	dataHome := xdg("XDG_DATA_HOME", ".local/share")

	var items []cleanItem
	add := func(label, p string) {
		if _, err := os.Lstat(p); err == nil {
			items = append(items, cleanItem{label, p})
		}
	}
	add("opencode-config", filepath.Join(xdg("XDG_CONFIG_HOME", ".config"), "opencode"))
	add("opencode-data", filepath.Join(dataHome, "opencode"))
	add("opencode-state", filepath.Join(xdg("XDG_STATE_HOME", ".local/state"), "opencode"))
	add("opencode-cache", filepath.Join(xdg("XDG_CACHE_HOME", ".cache"), "opencode"))
	logs, _ := filepath.Glob(filepath.Join(home, "llm-server.log*"))
	for _, l := range logs {
		add("llm-log-"+filepath.Base(l), l)
	}
	switch llama {
	case "build":
		add("llama-build", filepath.Join(llamaDir, "build"))
	case "all":
		add("llama-all", llamaDir)
	}

	showModels := func() {
		fmt.Printf("Model files in %s:\n", modelDir)
		ms, _ := filepath.Glob(filepath.Join(modelDir, "*.gguf"))
		for _, m := range ms {
			if i, err := os.Stat(m); err == nil {
				fmt.Printf("  %.1fG  %s\n", float64(i.Size())/(1<<30), m)
			}
		}
		if len(ms) == 0 {
			fmt.Println("  (none found: check MODEL_DIR / LLM_MODEL before doing anything)")
		}
	}
	mode := "DRY RUN, nothing changes"
	if apply {
		mode = "APPLY"
	}
	fmt.Printf("== Plan (%s)\n", mode)
	showModels()
	fmt.Println()
	if len(items) == 0 {
		fmt.Println("No old user-level setup files found.")
	}
	for _, it := range items {
		if holdsModels(it.path, modelDir) {
			fmt.Printf("SKIP  %s: %s  (contains model files; never moved)\n", it.label, it.path)
		} else {
			fmt.Printf("MOVE  %s: %s  (%s) -> %s/%s\n", it.label, it.path, dirSizeHuman(it.path), archive, it.label)
		}
	}
	if llama == "keep" && fileExistsDir(llamaDir) {
		fmt.Printf("KEEP  llama.cpp: %s  (use --llama build or --llama all to retire it)\n", llamaDir)
		if st, _ := output("git", "-C", llamaDir, "status", "--short"); st != "" {
			fmt.Println("      note: it has uncommitted changes; --llama all would archive them")
		}
	}
	sysFiles := []string{"/usr/local/bin/opencode-isolated", "/etc/sudoers.d/opencode-isolated"}
	if system {
		for _, f := range sysFiles {
			if _, err := os.Lstat(f); err == nil {
				fmt.Printf("SUDO  remove %s (copy kept in the archive)\n", f)
			}
		}
	}
	fmt.Println("\n== Only reported, never edited")
	rcRe := regexp.MustCompile(`LLM_|LLAMA|opencode|OPENCODE`)
	for _, rc := range []string{".bashrc", ".zshrc", ".profile"} {
		data, err := os.ReadFile(filepath.Join(home, rc))
		if err != nil {
			continue
		}
		for n, l := range strings.Split(string(data), "\n") {
			if rcRe.MatchString(l) {
				fmt.Printf("  %s:%d:%s\n", filepath.Join(home, rc), n+1, l)
			}
		}
	}
	if out, err := exec.Command("systemctl", "--user", "list-units", "--all", "--no-legend").Output(); err == nil {
		unitRe := regexp.MustCompile(`(?i)llm|llama|opencode`)
		for _, l := range strings.Split(string(out), "\n") {
			if unitRe.MatchString(l) {
				fmt.Println("  user unit:", strings.TrimSpace(l))
			}
		}
	}
	fmt.Println("  per-project leftovers (remove by hand if you want a clean slate): <project>/opencode.json,")
	fmt.Println("  <project>/.opencode/, <project>/.agent/. `wakeupdas init` keeps files that already exist.")
	if !apply {
		fmt.Println("\nDry run only. Re-run with --apply to move the items above.")
		return nil
	}

	if processRunning("opencode") {
		return fmt.Errorf("opencode is running. Quit it (including the VS Code extension's terminal) and run again")
	}
	if processRunning("llama-server") {
		fmt.Println("Stopping llama-server (graceful) ...")
		_ = exec.Command("pkill", "-TERM", "-x", "llama-server").Run()
		for w := 0; processRunning("llama-server") && w < 30; w++ {
			time.Sleep(time.Second)
		}
		if processRunning("llama-server") {
			return fmt.Errorf("llama-server did not exit within 30 s. Stop it yourself (wakeupdas stop --force) and run again")
		}
	}
	if err := os.MkdirAll(archive, 0o755); err != nil {
		return err
	}
	moved := 0
	for _, it := range items {
		if holdsModels(it.path, modelDir) {
			continue
		}
		if err := os.Rename(it.path, filepath.Join(archive, it.label)); err != nil {
			if err := run("", "mv", "--", it.path, filepath.Join(archive, it.label)); err != nil {
				return err
			}
		}
		fmt.Println("moved", it.path)
		moved++
	}
	if auth := filepath.Join(archive, "opencode-data", "auth.json"); keepAuth && fileExists(auth) {
		if err := copyFileMode(auth, filepath.Join(dataHome, "opencode", "auth.json"), 0o600); err != nil {
			return err
		}
		fmt.Println("kept auth.json in place (also copied in the archive)")
	}
	if system {
		_ = os.MkdirAll(filepath.Join(archive, "system"), 0o755)
		for _, f := range sysFiles {
			if _, err := os.Lstat(f); err == nil {
				if run("", "sudo", "cp", "-a", f, filepath.Join(archive, "system")+"/") == nil &&
					run("", "sudo", "rm", "-f", f) == nil {
					fmt.Println("removed", f)
				}
			}
		}
	}
	fmt.Printf("\nDone: %d item(s) moved to %s\n", moved, archive)
	fmt.Println("The archive may contain provider logins (auth.json) and old sessions.")
	fmt.Printf("When you are sure you do not need it:  rm -rf '%s'   (wakeupdas never does that for you)\n\n", archive)
	showModels()
	return nil
}

// ── isolation ────────────────────────────────────────────────────────────────

const (
	isolatedWrapper = "/usr/local/bin/opencode-isolated"
	isolatedSudoers = "/etc/sudoers.d/opencode-isolated"
)

// runIsolated is the root-side executor for untrusted code: the wakeupdas binary installed as
// /usr/local/bin/opencode-isolated (root-owned) runs this when invoked under that name.
// Called as: sudo -n /usr/local/bin/opencode-isolated <command> [args...]
func runIsolated(args []string) error {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: opencode-isolated <command> [args...]")
		os.Exit(2)
	}
	image := envDefault("ISOLATED_IMAGE", "alpine:3.20")
	wd, err := os.Getwd()
	if err != nil {
		return err
	}
	wd = realPath(wd)
	docker, err := exec.LookPath("docker")
	if err != nil {
		return fmt.Errorf("docker CLI not found")
	}
	argv := append([]string{"docker", "run", "--rm", "--network", "none",
		"-v", wd + ":/workspace:ro", "-w", "/workspace", image}, args...)
	return syscall.Exec(docker, argv, os.Environ())
}

// cmdIsolation is the one-time privileged setup: root-owned wrapper + a sudoers rule for that
// exact path only + the alpine image + a smoke test. Prompts once for sudo.
func cmdIsolation(args []string) error {
	if _, err := exec.LookPath("docker"); err != nil {
		return fmt.Errorf("docker CLI not found")
	}
	if st, err := os.Stat("/var/run/docker.sock"); err != nil || st.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("Docker daemon socket missing; start it with: sudo systemctl start docker")
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	fmt.Println("Installing root-owned wrapper to", isolatedWrapper)
	if err := run("", "sudo", "install", "-o", "root", "-g", "root", "-m", "755", self, isolatedWrapper); err != nil {
		return err
	}
	user, _ := output("id", "-un")
	rule := fmt.Sprintf("Cmnd_Alias OPENCODE_ISOLATED = %s\n%s ALL=(root) NOPASSWD: OPENCODE_ISOLATED\n", isolatedWrapper, user)
	fmt.Println("Installing passwordless sudo rule for that exact wrapper only")
	tee := exec.Command("sudo", "tee", isolatedSudoers)
	tee.Stdin = strings.NewReader(rule)
	if err := tee.Run(); err != nil {
		return err
	}
	if err := run("", "sudo", "chmod", "440", isolatedSudoers); err != nil {
		return err
	}
	if err := run("", "sudo", "visudo", "-cf", isolatedSudoers); err != nil {
		return err
	}
	if exec.Command("sudo", "docker", "image", "inspect", "alpine:3.20").Run() != nil {
		fmt.Println("Pulling alpine:3.20")
		if err := run("", "sudo", "docker", "pull", "alpine:3.20"); err != nil {
			return err
		}
	}
	fmt.Println("Verifying isolation")
	if err := run("", "sudo", "-n", isolatedWrapper, "echo", "isolated-ok"); err != nil {
		return err
	}
	fmt.Printf("Done. Agent command: sudo -n %s <command> [args...]\n", isolatedWrapper)
	return nil
}
