package main

// Shared helpers for the ported scripts: console output, env parsing,
// subprocess calls and the llama-server HTTP API. Stdlib only.

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func say(format string, a ...any) { fmt.Printf("\n\033[1m==> %s\033[0m\n", fmt.Sprintf(format, a...)) }
func warnf(format string, a ...any) {
	fmt.Fprintf(os.Stderr, "WARN:  %s\n", fmt.Sprintf(format, a...))
}

// envDefault mirrors bash ${VAR:-default}: unset or empty → default.
func envDefault(key, def string) string { return envOr(key, def) }

// envSetOr mirrors bash ${VAR-default}: only unset → default (empty is kept).
func envSetOr(key, def string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return def
}

func expandHome(p string) string {
	if p == "~" {
		return homeDir()
	}
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(homeDir(), p[2:])
	}
	return p
}

// run runs a command with inherited stdio.
func run(dir, name string, args ...string) error {
	c := exec.Command(name, args...)
	c.Dir = dir
	c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := c.Run(); err != nil {
		return fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return nil
}

// output runs a command and returns trimmed combined output (errors ignored by callers that only probe).
func output(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func baseURL() string {
	return "http://" + envDefault("LLM_HOST", "127.0.0.1") + ":" + serverPort()
}

// httpJSON sends body (nil → GET) and decodes the JSON reply into out (may be nil).
func httpJSON(method, url string, body any, timeout time.Duration, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, rd)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("%s %s: HTTP %d: %s", method, url, resp.StatusCode, firstLine(string(data)))
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

// liveSlot is the subset of /slots this tool reads.
type liveSlot struct {
	ID           int  `json:"id"`
	NCtx         int  `json:"n_ctx"`
	IsProcessing bool `json:"is_processing"`
	NPromptTok   int  `json:"n_prompt_tokens"`
	NPast        int  `json:"n_past"`
}

func fetchSlots(base string) ([]liveSlot, error) {
	var s []liveSlot
	err := httpJSON("GET", base+"/slots", nil, 5*time.Second, &s)
	return s, err
}

func anyBusy(base string) (bool, error) {
	s, err := fetchSlots(base)
	if err != nil {
		return true, err
	}
	for _, x := range s {
		if x.IsProcessing {
			return true, nil
		}
	}
	return false, nil
}

// waitIdle polls /slots until no slot is processing (or the limit passes).
func waitIdle(base string, limit time.Duration) bool {
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		if busy, err := anyBusy(base); err == nil && !busy {
			return true
		}
		time.Sleep(2 * time.Second)
	}
	return false
}

func healthy(base string) bool {
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Get(base + "/health")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == 200
}

func atoiOr(s string, def int) int {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil {
		return def
	}
	return n
}

// lastLineMatching returns the last line of path that contains needle.
func lastLineMatching(path, needle string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	last := ""
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		if strings.Contains(sc.Text(), needle) {
			last = sc.Text()
		}
	}
	return last
}

// copyFileMode copies src to dst with mode, creating parent dirs.
func copyFileMode(src, dst string, mode os.FileMode) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := dst + ".tmp-wakeupdas"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}
