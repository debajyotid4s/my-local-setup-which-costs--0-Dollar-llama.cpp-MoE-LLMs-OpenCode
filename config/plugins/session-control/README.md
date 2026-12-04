# session-control

`/stop` interrupts the running turn through `ctx.session.interrupt`, so it does not need the
double-Esc keystroke. See `docs/decisions.md` ADR-012 for why Esc is unreliable and the order
of fallbacks (`/stop`, then `scripts/llm-cancel.sh`, then restart).
