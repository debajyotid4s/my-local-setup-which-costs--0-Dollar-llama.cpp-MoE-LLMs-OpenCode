// wakeupdas — preflight and lifecycle CLI for the homelab agentic setup.
//
// It wraps the repository's shell scripts, which stay the single source of
// truth: `check` reports what is missing, `install` runs only the matching
// script, `up`/`stop` delegate to the launcher. See docs/decisions.md ADR-019.
package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

func usage() {
	fmt.Print(`wakeupdas — wake the local Qwen4 LLM for OpenCode (all-in-one, terminal-first)

Usage:
  wakeupdas                  show this menu
  wakeupdas up [--raw]       auto-check + auto-fix + start the LLM, simple logs
                             (--raw: pass the full llama.cpp stream through)
  wakeupdas stop [--force]   gracefully stop the LLM (run in any other terminal)
  wakeupdas status           health, model, context, OpenCode wiring, VRAM
  wakeupdas check [--json]   preflight: model, llama.cpp build, deps, config, port
  wakeupdas install [--dry-run]  run only the scripts needed to fix failures

Daily flow:
  terminal 1:  wakeupdas up        # loads the model, then shows simple logs
  terminal 2:  wakeupdas stop      # shuts it down when you are done
  OpenCode picks the server up automatically (config is checked by "up").

Environment:
  WAKEUPDAS_ROOT  repo root override (default: auto-detect from cwd, then binary source)
  LLM_MODEL_DIR   model directory (default: ~/models/qwen4)
  LLM_PORT        server port (default: 8080)
  LLM_SERVER      llama-server binary (default: ~/llama.cpp/build/bin/llama-server)
  LLM_LOG_FILE    full server log (default: ~/llm-server.log; empty disables)
`)
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(0) // bare `wakeupdas` = menu, not an error
	}
	cmd, rest := os.Args[1], os.Args[2:]
	var err error
	switch cmd {
	case "check":
		err = cmdCheck(rest) // exits with its own code
	case "install":
		err = cmdInstall(rest)
	case "up":
		err = cmdUp(rest)
	case "stop":
		err = cmdStop(rest)
	case "status":
		err = cmdStatus(rest)
	case "help", "-h", "--help":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "wakeupdas: unknown command %q\n\n", cmd)
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "wakeupdas:", err)
		os.Exit(1)
	}
}

// runScript runs a repo script with inherited stdio, cwd = repo root.
func runScript(root, script string, args ...string) error {
	path := filepath.Join(root, "scripts", script)
	if _, err := os.Stat(path); err != nil {
		return fmt.Errorf("script not found: %s", path)
	}
	c := exec.Command("bash", append([]string{path}, args...)...)
	c.Dir = root
	c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := c.Run(); err != nil {
		return fmt.Errorf("scripts/%s failed: %w", script, err)
	}
	return nil
}
