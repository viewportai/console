## What and why

<!-- What changes, and the problem it solves. Link the issue or the DESIGN.md section. -->

## How it was tested

<!-- The tests you added or ran. For UI changes, a screenshot. -->

## Checklist

- [ ] `make check` passes (lint, types, tests with coverage, build, examples, docs, e2e)
- [ ] Every behavior change has a test; anything security relevant has a deny-path test
- [ ] Untrusted input (daemon, gate, results directory) is validated and never rendered as HTML
- [ ] Docs, DESIGN.md and the CHANGELOG are updated where behavior changed
- [ ] Conventional commit messages, no em dashes
