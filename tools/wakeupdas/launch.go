package main

// launch.go is the Go port of scripts/qwen4-35b-a3b/llm-up.sh. It turns the
// LLM_* environment into a validated llama-server command line. The flags,
// defaults and validations match the shell launcher exactly (ADR-023/024/025).
// `wakeupdas up` runs the plan; `wakeupdas up --print` shows it without starting.
//
// Hardware/runtime notes (moved from llm-up.sh):
//   - Hybrid MoE: 40 layers (30 Gated DeltaNet + 10 QSA), 256 routed experts (top-8 + 1 shared),
//     ~20.5B n-gram Engram/PLE table, 1 MTP layer. Native context 1,048,576 tokens. Only the 10
//     QSA layers keep a growing KV cache.
//   - Two GGUF shards in one directory: main (~20.5 GB) + Engram table (~11.5 GB).
//     --lazy-mode on -ot per_layer_token_embd=CPU keeps the table mmap'd from SSD on demand
//     (LLM_ENGRAM=0 disables both).
//   - --n-cpu-moe keeps the first N layers' routed experts in RAM. For CUDA OOM raise LLM_NCMOE
//     or lower LLM_MOE_CACHE_MIB; lower LLM_NCMOE only if RAM is pressured.
//   - KV on the 10 QSA layers: Q4_0 ~5,760 bytes/token -> 256K ~1.40 GiB.
//   - Keep mmap enabled. No --mlock, no restrictive MemoryMax on a 16 GB host.
//   - V100 is sm_70: build with CUDA 12.x (13.0 dropped Volta). Qwen4 needs llama.cpp b12969+.
//
// Environment (defaults in brackets):
//   LLM_MODEL [~/models/qwen4/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf]
//   LLM_SERVER [~/llama.cpp/build/bin/llama-server]  LLM_HOST [127.0.0.1]  LLM_PORT [8080]
//   LLM_CTX [262144]  LLM_NCMOE [22]  LLM_N_GPU_LAYERS [auto]  LLM_FIT [off]  LLM_FIT_TARGET [1536]
//   LLM_MOE_CACHE_MIB [512]  LLM_CACHE_RAM [1536]  LLM_BATCH [2048]  LLM_UBATCH [1024]
//   LLM_OFFLOAD_MIN_BATCH  LLM_CTX_CHECKPOINTS  LLM_CHECKPOINT_EVERY
//   LLM_KV_K / LLM_KV_V [q4_0]  LLM_ENGRAM [1]  LLM_PARALLEL [2]  LLM_SIDE_CTX [131072]
//   LLM_SLOT_PERSIST [1]  LLM_SLOT_DIR [~/.cache/llama-slots]  LLM_THREADS  LLM_THREADS_BATCH
//   LLM_THINKING [1]  LLM_TEMP/TOP_P/TOP_K/MIN_P/PRESENCE_PENALTY (mode-dependent defaults)
//   LLM_REASONING_BUDGET [2048]  LLM_REASONING_BUDGET_MESSAGE  LLM_COMPACTION_AT [7/8 of LLM_CTX]
//   LLM_MMPROJ  LLM_USE_MTP [0]  LLM_LOG_FILE [~/llm-server.log; empty disables]

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const defaultBudgetMessage = "Reasoning budget reached. Stop analysing and act: answer, or make the next tool call."

// launchCfg is the parsed, validated LLM_* environment.
type launchCfg struct {
	Model, Server, Host, Port                  string
	Ctx, NCMoE, FitTarget, MoECache, CacheRAM  int
	Batch, UBatch, SideCtx, Parallel, TopK     int
	CompactionAt, ReasoningBudget              int
	NGPULayers, Fit, KVK, KVV                  string
	OffloadMinBatch, CtxCheckpoints, CkptEvery string
	Engram, SlotPersist, Thinking, UseMTP      bool
	SlotDir, Threads, ThreadsBatch             string
	Temp, TopP, MinP, PresencePenalty          string
	BudgetMessage, MMProj                      string
	Warnings                                   []string
}

var (
	reUint  = regexp.MustCompile(`^[0-9]+$`)
	rePos   = regexp.MustCompile(`^[1-9][0-9]*$`)
	reFloat = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?$`)
	kvTypes = map[string]bool{"q8_0": true, "q4_0": true, "q4_1": true, "iq4_nl": true, "q5_0": true,
		"q5_1": true, "f16": true, "bf16": true, "f8_e4m3": true}
)

func bool01(name, v string) (bool, error) {
	switch v {
	case "0":
		return false, nil
	case "1":
		return true, nil
	}
	return false, fmt.Errorf("%s must be 0 or 1 (got '%s')", name, v)
}

// parseLaunchEnv reads and validates the launcher environment. getenv is
// injectable for tests; it must behave like os.LookupEnv.
func parseLaunchEnv(lookup func(string) (string, bool)) (*launchCfg, error) {
	get := func(k, def string) string { // ${K:-def}
		if v, ok := lookup(k); ok && v != "" {
			return v
		}
		return def
	}
	home := homeDir()
	c := &launchCfg{
		Model:           get("LLM_MODEL", home+"/models/qwen4/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf"),
		Server:          get("LLM_SERVER", home+"/llama.cpp/build/bin/llama-server"),
		Host:            get("LLM_HOST", "127.0.0.1"),
		Port:            get("LLM_PORT", "8080"),
		NGPULayers:      get("LLM_N_GPU_LAYERS", "auto"),
		Fit:             get("LLM_FIT", "off"),
		KVK:             get("LLM_KV_K", "q4_0"),
		KVV:             get("LLM_KV_V", "q4_0"),
		OffloadMinBatch: get("LLM_OFFLOAD_MIN_BATCH", ""),
		CtxCheckpoints:  get("LLM_CTX_CHECKPOINTS", ""),
		CkptEvery:       get("LLM_CHECKPOINT_EVERY", ""),
		SlotDir:         expandHome(get("LLM_SLOT_DIR", home+"/.cache/llama-slots")),
		Threads:         get("LLM_THREADS", ""),
		ThreadsBatch:    get("LLM_THREADS_BATCH", ""),
		BudgetMessage:   get("LLM_REASONING_BUDGET_MESSAGE", defaultBudgetMessage),
		MMProj:          get("LLM_MMPROJ", ""),
	}
	var err error
	if c.Thinking, err = bool01("LLM_THINKING", get("LLM_THINKING", "1")); err != nil {
		return nil, err
	}
	// Qwen4 model card sampling: thinking temp=1.0 top_p=0.95; non-thinking temp=0.7 top_p=0.8 pp=1.5.
	if c.Thinking {
		c.Temp, c.TopP, c.PresencePenalty = get("LLM_TEMP", "1.0"), get("LLM_TOP_P", "0.95"), get("LLM_PRESENCE_PENALTY", "0")
	} else {
		c.Temp, c.TopP, c.PresencePenalty = get("LLM_TEMP", "0.7"), get("LLM_TOP_P", "0.8"), get("LLM_PRESENCE_PENALTY", "1.5")
	}
	c.MinP = get("LLM_MIN_P", "0.0")

	ints := []struct {
		name, key, def string
		dst            *int
	}{
		{"CTX", "LLM_CTX", "262144", &c.Ctx},
		{"SIDE_CTX", "LLM_SIDE_CTX", "131072", &c.SideCtx},
		{"NCMOE", "LLM_NCMOE", "22", &c.NCMoE},
		{"FIT_TARGET", "LLM_FIT_TARGET", "1536", &c.FitTarget},
		{"MOE_CACHE_MIB", "LLM_MOE_CACHE_MIB", "512", &c.MoECache},
		{"CACHE_RAM", "LLM_CACHE_RAM", "1536", &c.CacheRAM},
		{"BATCH", "LLM_BATCH", "2048", &c.Batch},
		{"UBATCH", "LLM_UBATCH", "1024", &c.UBatch},
		{"TOP_K", "LLM_TOP_K", "20", &c.TopK},
		{"REASONING_BUDGET", "LLM_REASONING_BUDGET", "2048", &c.ReasoningBudget},
	}
	for _, it := range ints {
		v := get(it.key, it.def)
		if !reUint.MatchString(v) {
			return nil, fmt.Errorf("%s must be a non-negative integer (got '%s')", it.name, v)
		}
		*it.dst, _ = strconv.Atoi(v)
	}
	ca := get("LLM_COMPACTION_AT", strconv.Itoa(c.Ctx*7/8))
	if !reUint.MatchString(ca) {
		return nil, fmt.Errorf("COMPACTION_AT must be a non-negative integer (got '%s')", ca)
	}
	c.CompactionAt, _ = strconv.Atoi(ca)

	if p, perr := strconv.Atoi(c.Port); perr != nil || !reUint.MatchString(c.Port) || p < 1 || p > 65535 {
		return nil, fmt.Errorf("LLM_PORT must be an integer from 1 to 65535 (got '%s')", c.Port)
	}
	par := get("LLM_PARALLEL", "2")
	if !rePos.MatchString(par) || atoiOr(par, 99) > 8 {
		return nil, fmt.Errorf("LLM_PARALLEL must be an integer from 1 to 8 (got '%s')", par)
	}
	c.Parallel, _ = strconv.Atoi(par)
	if c.Ctx < 1 || c.Ctx > 1048576 {
		return nil, fmt.Errorf("CTX must be between 1 and the model's 1048576 native context (default 262144)")
	}
	if c.NCMoE > 40 {
		return nil, fmt.Errorf("NCMOE cannot exceed this model's 40 text layers")
	}
	if c.Batch < 1 || c.UBatch < 1 || c.UBatch > c.Batch {
		return nil, fmt.Errorf("require BATCH >= UBATCH >= 1")
	}
	if c.FitTarget < 256 {
		return nil, fmt.Errorf("FIT_TARGET should be at least 256 MiB")
	}
	if c.UseMTP, err = bool01("LLM_USE_MTP", get("LLM_USE_MTP", "0")); err != nil {
		return nil, err
	}
	if c.Engram, err = bool01("LLM_ENGRAM", get("LLM_ENGRAM", "1")); err != nil {
		return nil, err
	}
	if c.SlotPersist, err = bool01("LLM_SLOT_PERSIST", get("LLM_SLOT_PERSIST", "1")); err != nil {
		return nil, err
	}
	if c.OffloadMinBatch != "" && !reUint.MatchString(c.OffloadMinBatch) {
		return nil, fmt.Errorf("LLM_OFFLOAD_MIN_BATCH must be a non-negative integer when set (got '%s')", c.OffloadMinBatch)
	}
	for name, v := range map[string]string{"LLM_CTX_CHECKPOINTS": c.CtxCheckpoints, "LLM_CHECKPOINT_EVERY": c.CkptEvery} {
		if v != "" && !rePos.MatchString(v) {
			return nil, fmt.Errorf("%s must be a positive integer when set (got '%s'); 0/-1 would disable checkpoints and force full prompt re-processing on this hybrid model", name, v)
		}
	}
	if c.CtxCheckpoints != "" {
		if n := atoiOr(c.CtxCheckpoints, 0); n*64+c.CacheRAM > 4096 {
			c.Warnings = append(c.Warnings, fmt.Sprintf("LLM_CTX_CHECKPOINTS=%d needs roughly %d MiB of host RAM (about 64 MiB each) on top of --cache-ram %d MiB. On a 16 GB host that also holds CPU-resident experts, this risks paging.", n, n*64, c.CacheRAM))
		}
	}
	// Prompt-state estimate: 13 KiB/token (conservative upper bound). Lanes never evict the main session.
	if est := c.Ctx * 13 / 1024; c.Parallel == 1 && est > c.CacheRAM {
		c.Warnings = append(c.Warnings, fmt.Sprintf("Estimated full-window prompt state is %d MiB, above LLM_CACHE_RAM=%d MiB. llama.cpp will skip saving it; long sessions will re-prefill from zero. Lower LLM_CTX or raise LLM_CACHE_RAM.", est, c.CacheRAM))
	}
	for name, v := range map[string]string{"TEMP": c.Temp, "TOP_P": c.TopP, "MIN_P": c.MinP} {
		if !reFloat.MatchString(v) {
			return nil, fmt.Errorf("%s must be a non-negative number (e.g. 0.6, 1, 0.0) (got '%s')", name, v)
		}
	}
	if c.CompactionAt >= c.Ctx {
		c.Warnings = append(c.Warnings, fmt.Sprintf("COMPACTION_AT (%d) >= CTX (%d); the deferred-compaction threshold will never be reached. Set LLM_COMPACTION_AT below %d.", c.CompactionAt, c.Ctx, c.Ctx))
	}
	if c.Fit != "on" && c.Fit != "off" {
		return nil, fmt.Errorf("LLM_FIT must be 'on' or 'off' (got '%s')", c.Fit)
	}
	if c.Fit == "on" && c.NCMoE > 0 {
		c.Warnings = append(c.Warnings, fmt.Sprintf("LLM_FIT=on with LLM_NCMOE=%d: llama.cpp aborts auto-fit when --n-cpu-moe already sets tensor overrides, so fit would do nothing. Use LLM_FIT=off (default) or set LLM_NCMOE=0.", c.NCMoE))
	}
	if !kvTypes[c.KVK] {
		return nil, fmt.Errorf("unsupported LLM_KV_K: %s", c.KVK)
	}
	if !kvTypes[c.KVV] {
		return nil, fmt.Errorf("unsupported LLM_KV_V: %s", c.KVV)
	}
	return c, nil
}

// hasOption reports whether llama-server --help advertises opt.
func hasOption(help, opt string) bool {
	re := regexp.MustCompile(`(?m)(^|[\s,])` + regexp.QuoteMeta(opt) + `([\s,=]|$)`)
	return re.MatchString(help)
}

// requiredOptions: --no-context-shift is required, not optional. deferred-compaction relies on the
// server refusing a full context instead of silently truncating history.
var requiredOptions = []string{
	"--model", "--alias", "--n-gpu-layers", "--n-cpu-moe", "--fit", "--fit-target", "--ctx-size",
	"--parallel", "--flash-attn", "--cache-type-k", "--cache-type-v", "--batch-size", "--ubatch-size",
	"--jinja", "--reasoning", "--no-context-shift", "--temp", "--top-p", "--top-k", "--min-p",
	"--threads", "--threads-batch", "--host", "--port",
}

// launchPlan is a ready-to-run llama-server invocation.
type launchPlan struct {
	Server  string
	Args    []string
	Env     []string // extra KEY=VAL for the child
	Restore bool     // restore slot 0 from SlotDir/main.slot after /health
	Summary []string // launch summary lines (WARN: lines included)
	PoolCtx int
}

// buildServerArgs is the pure part of the launcher: cfg + the binary's --help
// text → argv. threads/threadsBatch are already resolved.
func buildServerArgs(c *launchCfg, help string, threads, threadsBatch int) (*launchPlan, error) {
	p := &launchPlan{Server: c.Server}
	warn := func(s string) { p.Summary = append(p.Summary, "WARN:  "+s) }
	for _, w := range c.Warnings {
		warn(w)
	}
	for _, opt := range requiredOptions {
		if !hasOption(help, opt) {
			return nil, fmt.Errorf("this llama-server does not advertise '%s'. Update llama.cpp", opt)
		}
	}
	reasoning := "off"
	if c.Thinking {
		reasoning = "on"
	}
	var extra []string
	if hasOption(help, "--moe-cache-mib") {
		extra = append(extra, "--moe-cache-mib", strconv.Itoa(c.MoECache))
	} else {
		warn("--moe-cache-mib is unavailable; CPU expert GPU cache disabled.")
	}
	// Fallback ceiling for requests the plugin never rewrites (ADR-023). Plugin budgets stay authoritative.
	if hasOption(help, "--reasoning-budget") {
		extra = append(extra, "--reasoning-budget", strconv.Itoa(c.ReasoningBudget))
	} else {
		warn("--reasoning-budget is unavailable; requests without a budget stay unbounded. Update llama.cpp.")
	}
	if hasOption(help, "--reasoning-budget-message") {
		extra = append(extra, "--reasoning-budget-message", c.BudgetMessage)
	} else {
		warn("--reasoning-budget-message is unavailable; the fallback will cut thinking without a wrap-up instruction.")
	}
	if hasOption(help, "--cache-ram") {
		extra = append(extra, "--cache-ram", strconv.Itoa(c.CacheRAM))
	} else {
		warn("--cache-ram is unavailable; llama.cpp's default prompt-cache RAM policy applies.")
	}
	if c.CtxCheckpoints != "" {
		if hasOption(help, "--ctx-checkpoints") {
			extra = append(extra, "--ctx-checkpoints", c.CtxCheckpoints)
		} else {
			warn("--ctx-checkpoints is unavailable; LLM_CTX_CHECKPOINTS ignored.")
		}
	}
	if c.CkptEvery != "" {
		if hasOption(help, "--checkpoint-every-n-tokens") {
			extra = append(extra, "--checkpoint-every-n-tokens", c.CkptEvery)
		} else {
			warn("--checkpoint-every-n-tokens is unavailable; LLM_CHECKPOINT_EVERY ignored.")
		}
	}
	// Lanes (ADR-025): unified pool LLM_CTX + LLM_SIDE_CTX, per-slot cap LLM_CTX, and
	// --no-cache-idle-slots (otherwise every idle slot, including the main lane, is cleared).
	p.PoolCtx = c.Ctx
	var parallelArgs []string
	if c.Parallel > 1 {
		for _, opt := range []string{"--kv-unified", "--no-cache-idle-slots"} {
			if !hasOption(help, opt) {
				return nil, fmt.Errorf("this llama-server does not advertise '%s'. Update llama.cpp", opt)
			}
		}
		p.PoolCtx = c.Ctx + c.SideCtx
		parallelArgs = append(parallelArgs, "--kv-unified", "--no-cache-idle-slots")
		if hasOption(help, "--kv-unified-per-slot") {
			parallelArgs = append(parallelArgs, "--kv-unified-per-slot", strconv.Itoa(c.Ctx))
		} else {
			warn(fmt.Sprintf("--kv-unified-per-slot is unavailable: every slot may grow to the whole %d-token pool.", p.PoolCtx))
		}
	}
	if c.UseMTP {
		for _, opt := range []string{"--spec-type", "--spec-draft-n-max"} {
			if !hasOption(help, opt) {
				return nil, fmt.Errorf("this llama-server does not advertise '%s' (LLM_USE_MTP=1)", opt)
			}
		}
		extra = append(extra, "--spec-type", "draft-mtp", "--spec-draft-n-max", "2")
	}
	if c.MMProj != "" {
		if !fileExists(c.MMProj) {
			return nil, fmt.Errorf("LLM_MMPROJ was set but file does not exist: %s", c.MMProj)
		}
		if !hasOption(help, "--mmproj") {
			return nil, fmt.Errorf("this llama-server does not advertise '--mmproj'")
		}
		extra = append(extra, "--mmproj", c.MMProj)
	}
	if c.OffloadMinBatch != "" {
		p.Env = append(p.Env, "GGML_OP_OFFLOAD_MIN_BATCH="+c.OffloadMinBatch)
	}

	args := []string{
		"--model", c.Model,
		"--alias", "qwen4-35b-a3b-ud-iq4-xs",
		"--n-gpu-layers", c.NGPULayers,
		"--fit", c.Fit,
		"--ctx-size", strconv.Itoa(p.PoolCtx),
		"--parallel", strconv.Itoa(c.Parallel),
		"--flash-attn", "on",
		"--cache-type-k", c.KVK,
		"--cache-type-v", c.KVV,
		"--batch-size", strconv.Itoa(c.Batch),
		"--ubatch-size", strconv.Itoa(c.UBatch),
		"--jinja",
		"--reasoning", reasoning,
		"--no-context-shift",
		"--temp", c.Temp,
		"--top-p", c.TopP,
		"--top-k", strconv.Itoa(c.TopK),
		"--min-p", c.MinP,
		"--presence-penalty", c.PresencePenalty,
		"--threads", strconv.Itoa(threads),
		"--threads-batch", strconv.Itoa(threadsBatch),
		"--host", c.Host,
		"--port", c.Port,
	}
	// --n-cpu-moe only when > 0 so LLM_NCMOE=0 leaves --fit free to place experts.
	if c.NCMoE > 0 {
		args = append(args, "--n-cpu-moe", strconv.Itoa(c.NCMoE))
	}
	if c.Fit == "on" {
		args = append(args, "--fit-target", strconv.Itoa(c.FitTarget))
	}
	if c.Engram {
		args = append(args, "--lazy-mode", "on", "--override-tensor", "per_layer_token_embd=CPU")
	}
	args = append(args, parallelArgs...)
	args = append(args, extra...)
	// Slot persistence (ADR-025): `wakeupdas stop` saves slot 0 as main.slot; restored after /health.
	if c.SlotPersist && hasOption(help, "--slot-save-path") {
		args = append(args, "--slot-save-path", c.SlotDir)
		if st, err := os.Stat(c.SlotDir + "/main.slot"); err == nil && st.Size() > 0 {
			p.Restore = true
		}
	}
	p.Args = args
	return p, nil
}

// cpuCounts returns (physical cores, logical CPUs) like the launcher's lscpu/nproc probe.
func cpuCounts() (int, int) {
	logical := runtime.NumCPU()
	if out, err := output("nproc", "--all"); err == nil {
		logical = atoiOr(out, logical)
	}
	phys := 0
	if out, err := exec.Command("lscpu", "-p=CORE,SOCKET").Output(); err == nil {
		seen := map[string]bool{}
		for _, l := range strings.Split(string(out), "\n") {
			if l == "" || strings.HasPrefix(l, "#") || seen[l] {
				continue
			}
			seen[l] = true
			phys++
		}
	}
	if phys < 1 {
		phys = 1
		if logical > 1 {
			phys = logical / 2
		}
	}
	return phys, logical
}

// planLaunch probes the machine and the binary and returns the full plan.
// extraArgs are appended verbatim (wakeupdas up -- <llama-server flags>).
func planLaunch(extraArgs []string, dryRun bool) (*launchPlan, error) {
	c, err := parseLaunchEnv(os.LookupEnv)
	if err != nil {
		return nil, err
	}
	if st, err := os.Stat(c.Server); err != nil || st.Mode()&0o111 == 0 {
		return nil, fmt.Errorf("llama-server not executable: %s\nbuild it with `wakeupdas build`", c.Server)
	}
	if !fileExists(c.Model) {
		return nil, fmt.Errorf("model not found: %s (run `wakeupdas download`)", c.Model)
	}
	var pre []string
	warn := func(s string) { pre = append(pre, "WARN:  "+s) }

	modelGiB := "unknown"
	if st, err := os.Stat(c.Model); err == nil {
		modelGiB = fmt.Sprintf("%.2f", float64(st.Size())/(1<<30))
		if st.Size() < 19_000_000_000 {
			warn(fmt.Sprintf("Model file is %s GiB; expected approximately 19.09 GiB (20.5 GB). Verify the download.", modelGiB))
		}
	}
	phys, logical := cpuCounts()
	threads, threadsBatch := phys, logical
	if c.Threads != "" {
		if threads = atoiOr(c.Threads, 0); threads < 1 {
			return nil, fmt.Errorf("LLM_THREADS must be a positive integer")
		}
	}
	if c.ThreadsBatch != "" {
		if threadsBatch = atoiOr(c.ThreadsBatch, 0); threadsBatch < 1 {
			return nil, fmt.Errorf("LLM_THREADS_BATCH must be a positive integer")
		}
	}
	if kb := memAvailableKB(); kb > 0 && kb < 8_000_000 {
		warn("MemAvailable is below 8 GiB before model load. Close other applications; CPU-resident experts need host RAM.")
	}
	if _, ok := lookPath("nvidia-smi"); ok {
		info, _ := output("nvidia-smi", "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader")
		info = firstLine(info)
		if info != "" {
			pre = append(pre, "GPU:       "+info)
			if !strings.Contains(strings.ToUpper(info), "V100") {
				warn("Detected GPU is not named V100; this setup is tuned for Tesla V100 16 GB.")
			}
		} else {
			warn("nvidia-smi could not query a GPU; check the NVIDIA driver.")
		}
	} else {
		warn("nvidia-smi is unavailable; cannot verify GPU state.")
	}
	version, _ := output(c.Server, "--version")
	help, _ := output(c.Server, "--help")
	if help == "" {
		return nil, fmt.Errorf("could not read help output from %s", c.Server)
	}
	if hasOption(help, "--list-devices") {
		devs, _ := output(c.Server, "--list-devices")
		pre = append(pre, "llama.cpp devices:")
		pre = append(pre, strings.Split(devs, "\n")...)
		if !strings.Contains(strings.ToUpper(devs), "CUDA") {
			return nil, fmt.Errorf("llama-server does not list a CUDA device; rebuild with GGML_CUDA=ON and sm_70 support")
		}
	} else {
		warn("This build has no --list-devices option; CUDA offload cannot be verified before launch.")
	}
	if conn, err := net.DialTimeout("tcp", net.JoinHostPort(c.Host, c.Port), time.Second); err == nil {
		conn.Close()
		if !dryRun {
			return nil, fmt.Errorf("TCP port %s is already listening. Stop that server or set LLM_PORT", c.Port)
		}
		c.Warnings = append(c.Warnings, fmt.Sprintf("TCP port %s is already listening (a server is running); this plan is for the next start.", c.Port))
	}

	p, err := buildServerArgs(c, help, threads, threadsBatch)
	if err != nil {
		return nil, fmt.Errorf("%w (version: %s)", err, firstLine(version))
	}
	p.Args = append(p.Args, extraArgs...)
	if c.SlotPersist && hasOption(help, "--slot-save-path") {
		if err := os.MkdirAll(c.SlotDir, 0o755); err != nil {
			return nil, err
		}
	}
	if c.Parallel > 1 {
		p.Summary = append(p.Summary, fmt.Sprintf("WARN:  LLM_PARALLEL=%d: after load, check free VRAM (wakeupdas status) and run `wakeupdas bench parallel`. If VRAM is tight raise LLM_NCMOE or lower LLM_MOE_CACHE_MIB.", c.Parallel))
	}
	p.Summary = append(pre, p.Summary...)
	p.Summary = append(p.Summary, launchSummary(c, p, version, modelGiB, phys, logical, threads, threadsBatch)...)
	return p, nil
}

func memAvailableKB() int {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(l, "MemAvailable:") {
			f := strings.Fields(l)
			if len(f) >= 2 {
				return atoiOr(f[1], 0)
			}
		}
	}
	return 0
}

func launchSummary(c *launchCfg, p *launchPlan, version, modelGiB string, phys, logical, threads, threadsBatch int) []string {
	or := func(s, def string) string {
		if s == "" {
			return def
		}
		return s
	}
	var s []string
	add := func(f string, a ...any) { s = append(s, fmt.Sprintf(f, a...)) }
	add("llama-server: %s", firstLine(version))
	add("Binary:      %s", c.Server)
	add("Model:       %s (%s GiB on disk)", c.Model, modelGiB)
	if c.Parallel > 1 {
		add("Context:     main lane %d + side lanes %d = %d-token pool, %d slots (slot 0 = main) | KV K=%s V=%s", c.Ctx, c.SideCtx, p.PoolCtx, c.Parallel, c.KVK, c.KVV)
	} else {
		add("Context:     %d tokens | one slot | KV K=%s V=%s", c.Ctx, c.KVK, c.KVV)
	}
	add("CPU MoE:     first %d of 40 layers kept in host RAM", c.NCMoE)
	if c.Fit == "on" {
		add("GPU layers:  %s | auto-fit ON, target %d MiB", c.NGPULayers, c.FitTarget)
	} else {
		add("GPU layers:  %s | auto-fit OFF (placement is manual: NCMOE=%d)", c.NGPULayers, c.NCMoE)
	}
	add("MoE cache:   %d MiB (if supported)", c.MoECache)
	add("Think bound: fallback budget %d tokens for requests without their own (plugin budgets stay authoritative)", c.ReasoningBudget)
	add("Prompt cache: ~%d MiB estimated full-window state | cap %d MiB", c.Ctx*13/1024, c.CacheRAM)
	add("Checkpoints: max %s per slot | every %s tokens (~63 MiB host RAM each)", or(c.CtxCheckpoints, "server default"), or(c.CkptEvery, "server default"))
	add("Batches:     batch=%d | ubatch=%d | GPU-offload min batch=%s", c.Batch, c.UBatch, or(c.OffloadMinBatch, "default(32)"))
	add("If startup fails with CUDA OOM: LLM_UBATCH=256, or LLM_NCMOE=%d, or LLM_MOE_CACHE_MIB=256", c.NCMoE+1)
	add("Threads:     decode=%d (physical=%d) | batch=%d (logical=%d)", threads, phys, threadsBatch, logical)
	add("Sampling:    temp=%s top_p=%s top_k=%d min_p=%s", c.Temp, c.TopP, c.TopK, c.MinP)
	if c.Thinking {
		add("Thinking:    ENABLED (--reasoning on); reasoning tokens count toward the context")
	} else {
		add("Thinking:    disabled (--reasoning off)")
	}
	add("Ctx-shift:   disabled (--no-context-shift); client must compact before the context limit")
	add("Compaction:  client threshold ~%d tokens (87.5%% of %d); server does not summarize history", c.CompactionAt, c.Ctx)
	add("MTP:         %v | Vision: %s", c.UseMTP, or(c.MMProj, "disabled"))
	add("Server:      http://%s:%s", c.Host, c.Port)
	add("RAM policy:  mmap/default loading; no mlock, swap policy, or cgroup MemoryMax applied")
	if p.Restore {
		add("Slots:       will restore slot 0 from %s/main.slot after startup", c.SlotDir)
	}
	return s
}

// restoreMainSlot restores slot 0 from main.slot (saved by `wakeupdas stop`).
func restoreMainSlot(base string) string {
	var out map[string]any
	if err := httpJSON("POST", base+"/slots/0?action=restore", map[string]string{"filename": "main.slot"}, 600*time.Second, &out); err != nil {
		return "WARN:  slot 0 restore failed (stale or incompatible file); starting cold: " + err.Error()
	}
	return fmt.Sprintf("Slots:       restored slot 0: %v", out)
}
