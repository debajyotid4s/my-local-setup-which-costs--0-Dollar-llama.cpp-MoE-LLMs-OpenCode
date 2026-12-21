package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBinaryStaleIgnoresTestsAndTracksSources(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src")
	if err := os.Mkdir(src, 0o755); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "wakeupdas")
	write := func(p string, at time.Time) {
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	base := time.Now().Add(-time.Hour)
	write(filepath.Join(src, "main.go"), base)
	write(filepath.Join(src, "go.mod"), base)
	write(bin, base.Add(time.Minute))

	if stale, err := binaryStale(bin, src); err != nil || stale {
		t.Fatalf("fresh binary: stale=%v err=%v", stale, err)
	}
	write(filepath.Join(src, "main_test.go"), base.Add(2*time.Minute))
	write(filepath.Join(src, "notes.md"), base.Add(2*time.Minute))
	if stale, _ := binaryStale(bin, src); stale {
		t.Fatal("a test or non-Go file must not mark the binary stale")
	}
	write(filepath.Join(src, "up.go"), base.Add(3*time.Minute))
	if stale, _ := binaryStale(bin, src); !stale {
		t.Fatal("a newer source file must mark the binary stale")
	}
}
