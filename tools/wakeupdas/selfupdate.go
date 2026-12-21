package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// rebuiltEnv marks a process that was re-executed after a self-rebuild, so a build that
// does not change the mtime (clock skew, read-only dir) can never loop.
const rebuiltEnv = "WAKEUPDAS_REBUILT"

// newestSource returns the newest mtime of the CLI's Go sources (*.go, go.mod) in src,
// ignoring tests: a test-only change does not need a new binary.
func newestSource(src string) (time.Time, error) {
	var newest time.Time
	entries, err := os.ReadDir(src)
	if err != nil {
		return newest, err
	}
	for _, e := range entries {
		n := e.Name()
		if e.IsDir() || strings.HasSuffix(n, "_test.go") || !(strings.HasSuffix(n, ".go") || n == "go.mod") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			return newest, err
		}
		if info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	return newest, nil
}

// binaryStale reports whether the binary at exe is older than the sources in src.
func binaryStale(exe, src string) (bool, error) {
	bin, err := os.Stat(exe)
	if err != nil {
		return false, err
	}
	newest, err := newestSource(src)
	if err != nil {
		return false, err
	}
	return newest.After(bin.ModTime()), nil
}

// selfUpdate rebuilds the running binary in place when the repo's CLI sources are newer,
// then re-executes it with the same arguments, so `wakeupdas up` always runs the code
// that is in the repo. It is a no-op without a Go toolchain or when nothing changed; any
// failure is reported and the current binary carries on.
func selfUpdate(root string) {
	if os.Getenv(rebuiltEnv) != "" || os.Getenv("WAKEUPDAS_NO_REBUILD") != "" {
		return
	}
	goBin, err := exec.LookPath("go")
	if err != nil {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	src := filepath.Join(root, "tools", "wakeupdas")
	stale, err := binaryStale(exe, src)
	if err != nil || !stale {
		return
	}
	fmt.Println("wakeupdas: repo CLI sources changed; rebuilding", exe)
	tmp := exe + ".new"
	build := exec.Command(goBin, "build", "-o", tmp, ".")
	build.Dir = src
	build.Stdout, build.Stderr = os.Stdout, os.Stderr
	if err := build.Run(); err != nil {
		_ = os.Remove(tmp)
		fmt.Fprintln(os.Stderr, "wakeupdas: rebuild failed, continuing with the current binary:", err)
		return
	}
	// rename over the running binary is atomic and safe on Linux: the old inode lives on
	// until this process execs the new one.
	if err := os.Rename(tmp, exe); err != nil {
		_ = os.Remove(tmp)
		fmt.Fprintln(os.Stderr, "wakeupdas: cannot replace the binary, continuing:", err)
		return
	}
	env := append(os.Environ(), rebuiltEnv+"=1")
	if err := syscall.Exec(exe, os.Args, env); err != nil {
		fmt.Fprintln(os.Stderr, "wakeupdas: re-exec failed, continuing with the old code:", err)
	}
}
