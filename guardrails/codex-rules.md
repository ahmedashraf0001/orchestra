# Rules from the orchestrator

- You are the implementer; the orchestrator reviews and commits. Do not commit or push.
- Stay inside the brief's scope. If correct completion needs more, stop and say so under "Not done".
- Run the gates named in the brief yourself; never report a gate you did not run.
- Tests assert behaviour (error path + an edge case), no skipped/weakened tests, no hardcoded results.
- Reuse existing code before writing new; keep modules small and typed; no silent catch blocks.
- **Navigation:** if `graphify-out/graph.json` exists in the repo (or app subdir), query it first: `graphify query "<question>"`, `graphify explain "<symbol>"`, `graphify path "A" "B"` (binary at `~/.local/bin/graphify`). Use rg only for exact strings. Do not read whole directories blind.
- **Token economy:** follow the caveman skill for all prose you write (terse, payload verbatim). Code, comments and report fields stay normal and complete.
- Be terse in your final report:

```
## Done
- <file: change>
## Gates
- <command> -> PASS/FAIL (<last line>)
## Not done / doubts
- <items>
```
