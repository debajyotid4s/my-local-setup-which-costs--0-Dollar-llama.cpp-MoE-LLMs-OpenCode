package main

// bench.go: ports of bench-parallel.sh, bench-context.sh and bench-agents.sh (including the
// per-task verify.sh checks). Results are spliced into docs/benchmarks.md between the
// bench:context:rows / bench:agents:rows markers.
//
//   wakeupdas bench parallel [N]          aggregate decode tok/s for 1..N concurrent requests
//   wakeupdas bench context [sizes...]    TTFT, prefill/decode, peak VRAM/RAM, cache reuse, needle
//   wakeupdas bench agents [tasks...]     adaptive-reasoning ON vs OFF on the scripts/bench-tasks set
//
// Long runs: start them in the background (the agent's shell tool with background: true, or
// `nohup wakeupdas bench context &`); context at full window takes ~1 h.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func cmdBench(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: wakeupdas bench parallel|context|agents [args]")
	}
	switch args[0] {
	case "parallel":
		return benchParallel(args[1:])
	case "context":
		return benchContext(args[1:])
	case "agents":
		return benchAgents(args[1:])
	}
	return fmt.Errorf("unknown bench %q (parallel|context|agents)", args[0])
}

// noThink are the request fields that turn thinking off for a benchmark request.
func noThink(m map[string]any) map[string]any {
	m["reasoning_effort"] = "none"
	m["chat_template_kwargs"] = map[string]any{"enable_thinking": false}
	if s := os.Getenv("BENCH_SLOT"); s != "" {
		m["id_slot"] = atoiOr(s, -1)
	}
	return m
}

// ── parallel ─────────────────────────────────────────────────────────────────

func benchParallel(args []string) error {
	base := baseURL()
	tokens := atoiOr(envDefault("BENCH_TOKENS", "200"), 200)
	if !healthy(base) {
		return fmt.Errorf("server not healthy at %s", base)
	}
	slots, err := fetchSlots(base)
	if err != nil {
		return err
	}
	max := len(slots)
	if len(args) > 0 {
		if n := atoiOr(args[0], max); n < max {
			max = n
		}
	}
	fmt.Printf("slots on server: %d | tokens per request: %d\n", len(slots), tokens)
	fmt.Printf("%-12s %-10s %-14s %s\n", "concurrent", "wall_s", "total_tokens", "agg_tok_per_s")
	for n := 1; n <= max; n++ {
		var wg sync.WaitGroup
		counts := make([]int, n)
		t0 := time.Now()
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				body := map[string]any{
					"messages":             []map[string]string{{"role": "user", "content": fmt.Sprintf("Write a long story about robot number %d %d.", i, rand.Intn(32768))}},
					"max_tokens":           tokens,
					"temperature":          0.7,
					"id_slot":              i,
					"chat_template_kwargs": map[string]any{"enable_thinking": false},
				}
				var out struct {
					Usage struct {
						CompletionTokens int `json:"completion_tokens"`
					} `json:"usage"`
				}
				if httpJSON("POST", base+"/v1/chat/completions", body, 10*time.Minute, &out) == nil {
					counts[i] = out.Usage.CompletionTokens
				}
			}(i)
		}
		wg.Wait()
		wall := time.Since(t0).Seconds()
		total := 0
		for _, c := range counts {
			total += c
		}
		rate := 0.0
		if wall > 0 {
			rate = float64(total) / wall
		}
		fmt.Printf("%-12d %-10.1f %-14d %.1f\n", n, wall, total, rate)
	}
	return nil
}

// ── context ──────────────────────────────────────────────────────────────────

const benchNeedle = "INC-4471"

func tokenizeCount(base, content string) (int, error) {
	var out struct {
		Tokens []json.RawMessage `json:"tokens"`
	}
	err := httpJSON("POST", base+"/tokenize", map[string]string{"content": content}, 300*time.Second, &out)
	return len(out.Tokens), err
}

// buildNeedlePrompt lands a prompt within tolerance of target tokens: run-id first (forces a cold
// prefill), needle at ~50% depth, question last. Boring fact phrasing, not a "secret" (refusals).
func buildNeedlePrompt(base, filler, runID string, target int) (string, int, error) {
	chars := target * 5297 / 1000
	if chars < 4096 {
		chars = 4096
	}
	last := 0
	for i := 0; i < 8; i++ {
		if chars > len(filler) {
			return "", 0, fmt.Errorf("filler has %d bytes; %d tokens need ~%d", len(filler), target, chars)
		}
		half := chars / 2
		p := fmt.Sprintf("Session: %s. ", runID) + filler[:half] +
			fmt.Sprintf(" NOTE: The incident ticket reference is %s. ", benchNeedle) + filler[half:chars] +
			"\n\nQuestion: what is the incident ticket reference? Reply with the ticket number, then write exactly 50 words about why the sea is salty."
		n, err := tokenizeCount(base, p)
		if err != nil || n <= 0 {
			return "", 0, fmt.Errorf("tokenize failed: %v", err)
		}
		last = n
		diff := n - target
		if diff < 0 {
			diff = -diff
		}
		tol := target / 500
		if tol < 8 {
			tol = 8
		}
		if diff <= tol {
			return p, n, nil
		}
		chars = chars * target / n
		if chars < 4096 {
			chars = 4096
		}
	}
	return "", 0, fmt.Errorf("could not land prompt on %d tokens (last: %d)", target, last)
}

// peakSampler records peak GPU memory used and host RAM used (MemTotal-MemAvailable) once a second.
type peakSampler struct {
	stop       chan struct{}
	done       chan struct{}
	vram, host int
}

func startSampler() *peakSampler {
	s := &peakSampler{stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(s.done)
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			if out, err := output("nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"); err == nil {
				if v := atoiOr(firstLine(out), 0); v > s.vram {
					s.vram = v
				}
			}
			if used := hostUsedMiB(); used > s.host {
				s.host = used
			}
			select {
			case <-s.stop:
				return
			case <-t.C:
			}
		}
	}()
	return s
}

func (s *peakSampler) finish() (int, int) {
	close(s.stop)
	<-s.done
	return s.vram, s.host
}

func hostUsedMiB() int {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	var total, avail int
	for _, l := range strings.Split(string(data), "\n") {
		f := strings.Fields(l)
		if len(f) < 2 {
			continue
		}
		switch f[0] {
		case "MemTotal:":
			total = atoiOr(f[1], 0)
		case "MemAvailable:":
			avail = atoiOr(f[1], 0)
		}
	}
	return (total - avail) / 1024
}

type ctxTimings struct {
	PromptN         float64 `json:"prompt_n"`
	PromptMS        float64 `json:"prompt_ms"`
	PromptPerSecond float64 `json:"prompt_per_second"`
	PredictedPerSec float64 `json:"predicted_per_second"`
}

// streamOnce sends a streamed request and returns TTFT (first content/reasoning delta), the last
// timings, and the concatenated content.
func streamOnce(base string, body map[string]any, timeout time.Duration) (ttft time.Duration, tim *ctxTimings, content string, err error) {
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", base+"/v1/chat/completions", strings.NewReader(string(b)))
	req.Header.Set("Content-Type", "application/json")
	t0 := time.Now()
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return 0, nil, "", err
	}
	defer resp.Body.Close()
	var sb strings.Builder
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data: ") || line == "data: [DONE]" {
			continue
		}
		var ev struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					Reasoning string `json:"reasoning_content"`
				} `json:"delta"`
			} `json:"choices"`
			Timings *ctxTimings `json:"timings"`
		}
		if json.Unmarshal([]byte(line[6:]), &ev) != nil {
			continue
		}
		for _, c := range ev.Choices {
			if ttft == 0 && (c.Delta.Content != "" || c.Delta.Reasoning != "") {
				ttft = time.Since(t0)
			}
			sb.WriteString(c.Delta.Content)
		}
		if ev.Timings != nil {
			tim = ev.Timings
		}
	}
	return ttft, tim, sb.String(), sc.Err()
}

func benchContext(args []string) error {
	base := baseURL()
	root, err := findRoot()
	if err != nil {
		return err
	}
	out := filepath.Join(root, "docs", "benchmarks.md")
	fillerPath := envDefault("BENCH_FILLER", "/tmp/opencode/filler.txt")
	timeout := time.Duration(atoiOr(envDefault("BENCH_REQUEST_TIMEOUT", "5400"), 5400)) * time.Second
	if !healthy(base) {
		return fmt.Errorf("server not healthy at %s", base)
	}
	fb, err := os.ReadFile(fillerPath)
	if err != nil {
		return fmt.Errorf("filler not readable: %s (set BENCH_FILLER)", fillerPath)
	}
	filler := string(fb)
	// Max content: the per-slot window minus ~35 template tokens and the 200-token answer
	// (--no-context-shift rejects anything larger).
	maxContent := 524000
	if slots, err := fetchSlots(base); err == nil && len(slots) > 0 && slots[0].NCtx > 0 {
		maxContent = slots[0].NCtx - 288
	}
	sizes := []int{4096, 32768, 131072, 229376, maxContent}
	if len(args) > 0 {
		sizes = nil
		for _, a := range args {
			n, err := strconv.Atoi(a)
			if err != nil || n <= 0 {
				return fmt.Errorf("bad size: %s", a)
			}
			sizes = append(sizes, n)
		}
	}
	runID := strconv.FormatInt(time.Now().Unix(), 10)

	// Warm-ups: the first completion after boot pays CUDA-graph/sampler init, and the first sizeable
	// prefill pays prefill-path graph capture. A salted run-id keeps the warm prompt from priming
	// the measured 4096 one.
	_ = httpJSON("POST", base+"/v1/chat/completions", noThink(map[string]any{
		"messages": []map[string]string{{"role": "user", "content": "Say OK."}}, "max_tokens": 8, "temperature": 0,
	}), 120*time.Second, nil)
	fmt.Println("[warmup] 4K prefill…")
	if wp, _, err := buildNeedlePrompt(base, filler, runID+"w", 4096); err == nil {
		_ = httpJSON("POST", base+"/v1/chat/completions", noThink(map[string]any{
			"messages": []map[string]string{{"role": "user", "content": wp}}, "max_tokens": 8, "temperature": 0,
		}), 300*time.Second, nil)
	} else {
		warnf("prefill warm-up failed (proceeding): %v", err)
	}

	fmtN := func(v float64, ok bool) string {
		if !ok {
			return "—"
		}
		return fmt.Sprintf("%.0f", v)
	}
	var rows []string
	var measured []int
	for _, size := range sizes {
		if size > maxContent {
			size = maxContent
		}
		measured = append(measured, size)
		fmt.Printf("[%d] building prompt…\n", size)
		if !waitIdle(base, 120*time.Second) {
			warnf("slot still busy after 120s; timings may be queued")
		}
		prompt, _, err := buildNeedlePrompt(base, filler, runID, size)
		if err != nil {
			return err
		}
		msg := []map[string]string{{"role": "user", "content": prompt}}
		smp := startSampler()
		ttft, tim, content, serr := streamOnce(base, noThink(map[string]any{
			"messages": msg, "max_tokens": 200, "temperature": 0, "stream": true,
			"stream_options": map[string]any{"include_usage": true},
		}), timeout)
		var r2 struct {
			Timings struct {
				PromptMS float64 `json:"prompt_ms"`
			} `json:"timings"`
			Usage struct {
				Details struct {
					Cached *int `json:"cached_tokens"`
				} `json:"prompt_tokens_details"`
			} `json:"usage"`
		}
		r2err := httpJSON("POST", base+"/v1/chat/completions", noThink(map[string]any{
			"messages": msg, "max_tokens": 200, "temperature": 0,
		}), timeout, &r2)
		vram, host := smp.finish()

		needle := "✗"
		if strings.Contains(content, benchNeedle) {
			needle = "✓"
		}
		note := ""
		if serr != nil {
			note += fmt.Sprintf(" (stream error: %v)", serr)
		}
		if tim == nil && r2err != nil {
			note += " NO TIMINGS"
		}
		if needle == "✗" {
			a := content
			if len(a) > 60 {
				a = a[:60]
			}
			note += " answer: " + a
		}
		ttftS := "NA"
		if ttft > 0 {
			ttftS = strconv.FormatInt(ttft.Milliseconds(), 10)
		}
		cached := "n/a"
		if r2.Usage.Details.Cached != nil {
			cached = strconv.Itoa(*r2.Usage.Details.Cached)
		}
		n := float64(size)
		var pms, ptps, dtps float64
		if tim != nil {
			n, pms, ptps, dtps = tim.PromptN, tim.PromptMS, tim.PromptPerSecond, tim.PredictedPerSec
		}
		rows = append(rows, fmt.Sprintf("| %.0f | %s | %s | %s | %s | %d | %d | %s%s | %s | %s |",
			n, ttftS, fmtN(pms, tim != nil), fmtN(ptps, tim != nil), fmtN(dtps, tim != nil), vram, host,
			needle, note, fmtN(r2.Timings.PromptMS, r2err == nil), cached))
		fmt.Printf("[%d] TTFT=%sms prompt=%sms prefill=%stok/s decode=%stok/s needle=%s vram_peak=%dMiB\n",
			size, ttftS, fmtN(pms, tim != nil), fmtN(ptps, tim != nil), fmtN(dtps, tim != nil), needle, vram)
	}
	header := []string{
		"| size | TTFT ms | prompt ms | prefill tok/s | decode tok/s | peak VRAM MiB | peak host MiB | needle | R2 prompt ms | R2 cached tok |",
		"|---:|---:|---:|---:|---:|---:|---:|:---:|---:|---:|",
	}
	if err := spliceRows(out, "bench:context:rows", header, mergeSizeRows(out, rows, measured)); err != nil {
		return err
	}
	fmt.Println("rows written to", out)
	return nil
}

var sizeRowRe = regexp.MustCompile(`^\| (\d+) \|`)

// mergeSizeRows keeps earlier rows for sizes this run did not measure, sorted by size.
func mergeSizeRows(doc string, rows []string, measured []int) []string {
	data, _ := os.ReadFile(doc)
	got := map[int]bool{}
	for _, m := range measured {
		got[m] = true
	}
	in := false
	all := append([]string{}, rows...)
	for _, l := range strings.Split(string(data), "\n") {
		switch {
		case strings.Contains(l, "<!-- bench:context:rows -->"):
			in = true
		case strings.Contains(l, "<!-- /bench:context:rows -->"):
			in = false
		case in:
			if m := sizeRowRe.FindStringSubmatch(l); m != nil && !got[atoiOr(m[1], 0)] {
				all = append(all, l)
			}
		}
	}
	key := func(l string) int {
		if m := sizeRowRe.FindStringSubmatch(l); m != nil {
			return atoiOr(m[1], 0)
		}
		return 0
	}
	sort.SliceStable(all, func(i, j int) bool { return key(all[i]) < key(all[j]) })
	return all
}

// spliceRows replaces everything between <!-- marker --> and <!-- /marker --> in doc.
func spliceRows(doc, marker string, header, rows []string) error {
	data, err := os.ReadFile(doc)
	if err != nil {
		return fmt.Errorf("cannot read %s: %w", doc, err)
	}
	open, close := "<!-- "+marker+" -->", "<!-- /"+marker+" -->"
	var out []string
	skip := false
	found := false
	for _, l := range strings.Split(string(data), "\n") {
		switch {
		case strings.Contains(l, open):
			out = append(out, l)
			out = append(out, header...)
			out = append(out, rows...)
			skip, found = true, true
		case strings.Contains(l, close):
			skip = false
			out = append(out, l)
		case !skip:
			out = append(out, l)
		}
	}
	if !found {
		return fmt.Errorf("marker %s not found in %s", open, doc)
	}
	tmp := doc + ".tmp"
	if err := os.WriteFile(tmp, []byte(strings.Join(out, "\n")), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, doc)
}

// ── agents ───────────────────────────────────────────────────────────────────

var benchTasks = []string{"t1-bugfix", "t2-feature", "t3-longctx", "t4-testreport", "t5-trivial"}

func setupTask(root, task, scratch, filler string) error {
	os.RemoveAll(scratch)
	if err := os.MkdirAll(scratch, 0o755); err != nil {
		return err
	}
	src := filepath.Join(root, "scripts", "bench-tasks", task)
	switch task {
	case "t1-bugfix":
		for _, f := range []string{"stats.py", "test_stats.py"} {
			if err := copyFileMode(filepath.Join(src, f), filepath.Join(scratch, f), 0o644); err != nil {
				return err
			}
		}
	case "t3-longctx":
		// ~23K tokens of filler with the fact planted at 60% depth, log-styled.
		fb, err := os.ReadFile(filler)
		if err != nil {
			return fmt.Errorf("filler not readable: %s", filler)
		}
		total := 120000
		if len(fb) < total {
			return fmt.Errorf("filler too small (%d bytes, need %d)", len(fb), total)
		}
		cut := total * 3 / 5
		body := string(fb[:cut]) +
			"\nSCHED ingress: maintenance window for the ingest cluster confirmed for 2027-04-19 at 03:17 UTC (ref MW-8841).\n" +
			string(fb[cut:total])
		return os.WriteFile(filepath.Join(scratch, "context.txt"), []byte(body), 0o644)
	case "t4-testreport":
		return run("", "cp", "-r", filepath.Join(root, "config", "plugins"), filepath.Join(scratch, "plugins"))
	case "t2-feature", "t5-trivial":
	default:
		return fmt.Errorf("no setup rule for %s", task)
	}
	return nil
}

// verifyTask is the independent check per task (formerly bench-tasks/*/verify.sh).
func verifyTask(root, task, scratch, answer string) error {
	src := filepath.Join(root, "scripts", "bench-tasks", task)
	py := func(dir string, args ...string) error {
		c := exec.Command("python3", args...)
		c.Dir = dir
		out, err := c.CombinedOutput()
		if err != nil {
			return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	switch task {
	case "t1-bugfix":
		// The CODE must be fixed, not the test; the original test must still pass.
		if err := py(scratch, "-c", `from stats import mean, median
assert mean([1, 2, 3]) == 2.0, mean([1, 2, 3])
assert mean([0, 0]) == 0.0, mean([0, 0])
assert mean([10]) == 10.0, mean([10])
assert median([1, 2, 3]) == 2, median([1, 2, 3])
assert median([4, 1, 3, 2]) == 2.5, median([4, 1, 3, 2])`); err != nil {
			return err
		}
		return py(scratch, "test_stats.py")
	case "t2-feature":
		return py(scratch, filepath.Join(src, "verify_slugify.py"), scratch)
	case "t3-longctx":
		if !strings.Contains(answer, "03:17") {
			return fmt.Errorf("no 03:17 in answer")
		}
		if !regexp.MustCompile(`2027-04-19|April 19(,)? 2027`).MatchString(answer) {
			return fmt.Errorf("no 2027-04-19 in answer")
		}
	case "t4-testreport":
		head := answer
		if len(head) > 200 {
			head = head[:200]
		}
		if !regexp.MustCompile(`pass[^0-9]*10|10[^0-9]*pass`).MatchString(answer) {
			return fmt.Errorf("answer does not report 10 passed: %s", head)
		}
		if !regexp.MustCompile(`fail[^0-9]*0|0[^0-9]*fail`).MatchString(answer) {
			return fmt.Errorf("answer does not report 0 failed: %s", head)
		}
		// node:test prints "# pass N" (TAP) or "ℹ pass N" (spec reporter) depending on version.
		c := exec.Command("npx", "-y", "tsx", "decision-gate.test.ts")
		c.Dir = filepath.Join(scratch, "plugins", "decision-gate")
		out, _ := c.CombinedOutput()
		if !regexp.MustCompile(`(?m)^(#|ℹ) pass 10\b`).Match(out) {
			return fmt.Errorf("suite no longer passes 10")
		}
		if !regexp.MustCompile(`(?m)^(#|ℹ) fail 0\b`).Match(out) {
			return fmt.Errorf("suite no longer reports 0 fails")
		}
	case "t5-trivial":
		if !strings.Contains(answer, "391") {
			return fmt.Errorf("no 391 in answer")
		}
	default:
		return fmt.Errorf("unknown task %s", task)
	}
	return nil
}

func countLines(p string) int {
	f, err := os.Open(p)
	if err != nil {
		return 0
	}
	defer f.Close()
	n := 0
	buf := make([]byte, 64*1024)
	for {
		k, err := f.Read(buf)
		n += strings.Count(string(buf[:k]), "\n")
		if err == io.EOF || err != nil {
			return n
		}
	}
}

// parseRunJSONL reads `opencode run --format json` output: text parts form the answer; tool parts
// with an error, error events and error envelopes count as tool errors.
func parseRunJSONL(data []byte) (answer string, toolErrors int) {
	var sb strings.Builder
	parsed := false
	for _, l := range strings.Split(string(data), "\n") {
		var ev map[string]any
		if json.Unmarshal([]byte(l), &ev) != nil {
			continue
		}
		parsed = true
		part, _ := ev["part"].(map[string]any)
		switch ev["type"] {
		case "text":
			if t, ok := part["text"].(string); ok {
				sb.WriteString(t)
			}
		case "tool_use":
			if part != nil && part["error"] != nil {
				toolErrors++
			}
		case "error":
			toolErrors++
			continue
		}
		if _, has := ev["error"]; has {
			toolErrors++
		}
	}
	if !parsed {
		return string(data), 0
	}
	return sb.String(), toolErrors
}

func benchAgents(args []string) error {
	root, err := findRoot()
	if err != nil {
		return err
	}
	base := baseURL()
	filler := envDefault("BENCH_FILLER", "/tmp/opencode/filler.txt")
	work := envDefault("BENCH_AB_WORK", "/tmp/opencode/ab_agents")
	repeats := atoiOr(envDefault("BENCH_AB_REPEATS", "1"), 1)
	runTimeout := time.Duration(atoiOr(envDefault("BENCH_AB_TIMEOUT_S", "1800"), 1800)) * time.Second
	out := filepath.Join(root, "docs", "benchmarks.md")
	if _, err := exec.LookPath("opencode"); err != nil {
		return fmt.Errorf("opencode required")
	}
	if !healthy(base) {
		return fmt.Errorf("server not healthy at %s", base)
	}
	tasks := benchTasks
	if len(args) > 0 {
		tasks = args
	}
	for _, t := range tasks {
		if !fileExistsDir(filepath.Join(root, "scripts", "bench-tasks", t)) {
			return fmt.Errorf("unknown task: %s", t)
		}
	}
	logPath := filepath.Join(homeDir(), ".local", "share", "opencode", "adaptive-reasoning.log")
	var rows []string
	for _, task := range tasks {
		promptB, err := os.ReadFile(filepath.Join(root, "scripts", "bench-tasks", task, "prompt.txt"))
		if err != nil {
			return err
		}
		for rep := 1; rep <= repeats; rep++ {
			for _, cond := range []string{"on", "off"} {
				if !waitIdle(base, 180*time.Second) {
					warnf("slot busy after 180s; starting anyway")
				}
				scratch := filepath.Join(work, fmt.Sprintf("%s_%s_%d", task, cond, rep))
				if err := setupTask(root, task, scratch, filler); err != nil {
					return err
				}
				before := countLines(logPath)
				fmt.Printf("[%s/%s#%d] running…\n", task, cond, rep)
				// --standalone: a private server, so per-run env (ADAPTIVE_REASONING_DISABLE) applies.
				c := exec.Command("timeout", strconv.Itoa(int(runTimeout.Seconds())),
					"opencode", "run", "--standalone", "--auto", "--format", "json", string(promptB))
				c.Dir = scratch
				if cond == "off" {
					c.Env = append(os.Environ(), "ADAPTIVE_REASONING_DISABLE=1")
				}
				stdout, _ := os.Create(filepath.Join(scratch, "run.out"))
				stderr, _ := os.Create(filepath.Join(scratch, "run.err"))
				c.Stdout, c.Stderr = stdout, stderr
				t0 := time.Now()
				rc := exitCode(c.Run())
				wall := int(time.Since(t0).Seconds())
				stdout.Close()
				stderr.Close()

				raw, _ := os.ReadFile(filepath.Join(scratch, "run.out"))
				answer, toolErrors := parseRunJSONL(raw)
				_ = os.WriteFile(filepath.Join(scratch, "answer.txt"), []byte(answer), 0o644)
				verify, vmsg := "✓", ""
				if err := verifyTask(root, task, scratch, answer); err != nil {
					verify = "✗"
					m := err.Error()
					if len(m) > 80 {
						m = m[:80]
					}
					vmsg = " " + m
				}
				if rc == 124 {
					vmsg = fmt.Sprintf(" TIMEOUT(%ds)%s", int(runTimeout.Seconds()), vmsg)
				}
				newLog := countLines(logPath) - before
				rows = append(rows, fmt.Sprintf("| %s | %s | %d | %d | %s%s | %d | %d |", task, cond, wall, rc, verify, vmsg, toolErrors, newLog))
				fmt.Printf("[%s/%s#%d] wall=%ds rc=%d verify=%s tool_errors=%d new_log=%d\n", task, cond, rep, wall, rc, verify, toolErrors, newLog)
			}
		}
	}
	header := []string{
		"| task | condition | wall s | exit | verify | tool errors | new plugin log lines |",
		"|---|---|---:|---:|:---:|---:|---:|",
	}
	if err := spliceRows(out, "bench:agents:rows", header, rows); err != nil {
		return err
	}
	fmt.Println("rows written to", out)
	return nil
}
