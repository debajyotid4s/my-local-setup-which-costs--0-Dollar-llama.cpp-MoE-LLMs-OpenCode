import sys

sys.path.insert(0, sys.argv[1])
from slugify import slugify  # noqa: E402

cases = [
    ("Hello World", "hello-world"),
    ("  --Weird__  ", "weird"),
    ("a--b", "a-b"),
    ("", ""),
    ("Ünïcödé Test", "n-c-d-test"),   # accented chars are outside [a-z0-9] -> separators
    ("Already-Good", "already-good"),
    ("2026 rocks!", "2026-rocks"),
]
for raw, want in cases:
    got = slugify(raw)
    assert got == want, f"slugify({raw!r}) = {got!r}, want {want!r}"
print(f"slugify: {len(cases)} cases ok")
