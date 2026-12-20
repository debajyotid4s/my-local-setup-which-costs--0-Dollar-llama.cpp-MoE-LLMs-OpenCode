// wakeupdas — the single CLI for the local Qwen4 + llama.cpp + OpenCode setup.
//
// It replaced every shell script in the repo: install pipeline (deps, build, download,
// deploy, init, clean, isolation), launcher (up/stop/cancel/status) and benchmarks.
// OpenCode plugins stay TypeScript. See docs/decisions.md ADR-019 and ADR-026.
package main

import (
	"fmt"
	"os"
	"path/filepath"
)

func usage() {
	fmt.Print(`wakeupdas — wake the local Qwen4 LLM for OpenCode (all-in-one, terminal-first)

Daily:
  wakeupdas up [--raw] [--print] [--no-fix] [--no-deploy] [-- llama-args]
                             fresh OpenCode config (delete + recopy) + auto-check + auto-fix
                             + start the LLM, simple logs (--raw: full llama.cpp stream;
                             --print: launch plan only; --no-deploy: keep the deployed config)
  wakeupdas stop [--force]   gracefully stop the LLM (saves the main slot; never Ctrl+C)
  wakeupdas status [-w]      health, model, context, slots, OpenCode wiring, VRAM (-w: live)
  wakeupdas cancel           drop the client connections so the server aborts a stuck request
  wakeupdas diagnose-cancel  prove that a client disconnect aborts generation

Setup (in order; "install" runs only the steps whose checks fail):
  wakeupdas check [--json]   preflight: model, llama.cpp build, deps, config, port
  wakeupdas install [--dry-run]
  wakeupdas deps             apt packages, hf CLI, OpenCode; driver/CUDA sanity
  wakeupdas build            llama.cpp for this GPU (sm_70 needs CUDA 12.x)
  wakeupdas download         Qwen4-35B-A3B UD-IQ4_XS into ~/models/qwen4
  wakeupdas deploy [--fresh] config/ -> ~/.config/opencode (OPENCODE_EXTRAS=1 adds opt-in plugins;
                             --fresh deletes the shipped files first, no backups)
  wakeupdas init <project>   per-project AGENTS.md, .agent/ memory, reviewer agent
  wakeupdas clean [--apply] [--llama keep|build|all] [--keep-auth] [--system]
                             archive an old setup (dry run by default; never deletes)
  wakeupdas isolation        root-owned docker sandbox wrapper (opencode-isolated)

Benchmarks (long; run in the background):
  wakeupdas bench parallel [N] | context [sizes...] | agents [tasks...]

Environment: every launcher knob is an LLM_* variable (see README). Also
  WAKEUPDAS_ROOT  repo root override (default: auto-detect from cwd, then binary source)
  LLM_MODEL_DIR   model directory (default: ~/models/qwen4)
  LLM_PORT        server port (default: 8080)
  LLM_SERVER      llama-server binary (default: ~/llama.cpp/build/bin/llama-server)
  LLM_LOG_FILE    full server log (default: ~/llm-server.log; empty disables)
`)
}

func main() {
	// Installed as /usr/local/bin/opencode-isolated, the binary is the sandbox executor.
	if filepath.Base(os.Args[0]) == "opencode-isolated" {
		if err := runIsolated(os.Args[1:]); err != nil {
			fmt.Fprintln(os.Stderr, "opencode-isolated:", err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) < 2 {
		usage()
		os.Exit(0) // bare `wakeupdas` = menu, not an error
	}
	cmds := map[string]func([]string) error{
		"check": cmdCheck, "install": cmdInstall, "up": cmdUp, "stop": cmdStop, "status": cmdStatus,
		"cancel": cmdCancel, "diagnose-cancel": cmdDiagnoseCancel,
		"deps": cmdDeps, "build": cmdBuild, "download": cmdDownload, "deploy": cmdDeploy,
		"init": cmdInit, "clean": cmdClean, "isolation": cmdIsolation, "bench": cmdBench,
	}
	cmd, rest := os.Args[1], os.Args[2:]
	switch cmd {
	case "help", "-h", "--help":
		usage()
		return
	}
	f, ok := cmds[cmd]
	if !ok {
		fmt.Fprintf(os.Stderr, "wakeupdas: unknown command %q\n\n", cmd)
		usage()
		os.Exit(2)
	}
	if err := f(rest); err != nil {
		fmt.Fprintln(os.Stderr, "wakeupdas:", err)
		os.Exit(1)
	}
}
