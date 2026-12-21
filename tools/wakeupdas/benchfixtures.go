package main

// Fixtures for the t1 and t2 bench tasks, written out at run time so the repo
// carries no sample code files of its own. Python is the task language the
// model is asked to work in; nothing in the setup itself runs Python.

import (
	"os"
	"path/filepath"
)

// t1: a buggy implementation the model must fix without touching the test.
const t1Stats = `def mean(xs):
    # BUG: the offset must not be here
    return sum(xs) / len(xs) + 1


def median(xs):
    s = sorted(xs)
    n = len(s)
    mid = n // 2
    if n % 2:
        return s[mid]
    return (s[mid - 1] + s[mid]) / 2
`

const t1Test = `from stats import mean, median

assert mean([1, 2, 3]) == 2.0, f"mean([1,2,3]) = {mean([1, 2, 3])}"
assert mean([5]) == 5.0, f"mean([5]) = {mean([5])}"
assert mean([-2, 2]) == 0.0, f"mean([-2,2]) = {mean([-2, 2])}"
assert median([1, 3, 2]) == 2, f"median([1,3,2]) = {median([1, 3, 2])}"
assert median([1, 2, 3, 4]) == 2.5, f"median([1,2,3,4]) = {median([1, 2, 3, 4])}"
print("all tests passed")
`

// t1Verify is the independent check: the CODE must be fixed, not the test.
const t1Verify = `from stats import mean, median
assert mean([1, 2, 3]) == 2.0, mean([1, 2, 3])
assert mean([0, 0]) == 0.0, mean([0, 0])
assert mean([10]) == 10.0, mean([10])
assert median([1, 2, 3]) == 2, median([1, 2, 3])
assert median([4, 1, 3, 2]) == 2.5, median([4, 1, 3, 2])`

// t2Verify imports slugify from the scratch dir given as argv[1].
const t2Verify = `import sys

sys.path.insert(0, sys.argv[1])
from slugify import slugify  # noqa: E402

cases = [
    ("Hello World", "hello-world"),
    ("  --Weird__  ", "weird"),
    ("a--b", "a-b"),
    ("", ""),
    ("\u00dcn\u00efc\u00f6d\u00e9 Test", "n-c-d-test"),
    ("Already-Good", "already-good"),
    ("2026 rocks!", "2026-rocks"),
]
for raw, want in cases:
    got = slugify(raw)
    assert got == want, f"slugify({raw!r}) = {got!r}, want {want!r}"
print(f"slugify: {len(cases)} cases ok")
`

func writeT1Fixtures(scratch string) error {
	if err := os.WriteFile(filepath.Join(scratch, "stats.py"), []byte(t1Stats), 0o644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(scratch, "test_stats.py"), []byte(t1Test), 0o644)
}
