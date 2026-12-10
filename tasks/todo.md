# Sibyl — Phase 1 todo

Plan: `docs/superpowers/plans/2026-12-08-sibyl-phase1.md` · Spec: `docs/superpowers/specs/2026-12-08-sibyl-design.md`

- [x] 1. Spike: verify CLI fork/resume/schema behavior (go/no-go)
- [x] 2. Scaffold, paths, config
- [x] 3. Index store (SQLite + FTS5)
- [x] 4. Transcripts and current session
- [x] 5. Secret scan and redaction
- [x] 6. Claude CLI runtime
- [x] 7. Broker (open / ask / release / attach / sweep)
- [x] 8. Registration (begin / confirm / cancel)
- [x] 9. Matcher and hook
- [x] 10. MCP server
- [x] 11. Plugin packaging, skill, /ctx command
- [x] 12. Live end-to-end verification

## After Phase 1 (Rick, 2026-12-08)

- [x] 12a. Manual checks with Rick (docs/phase1-verification.md): interactive register/open/ask/release; local-marketplace install
- [x] 12b. Rename agenthub -> Sibyl (plugin, SIBYL_* env, ~/.sibyl, /sibyl:ctx, repo dir, docs)
- [ ] P2. Phase 2: spikes S1–S3, jobs, distill, recovery, recipes (spec: 2026-12-08-sibyl-phases-2-4-design.md)
- [ ] P3. Phase 3: save on release, versions, budgets/split, matcher check
- [ ] P4. Phase 4: static + dynamic workers, sandbox, queues, checkpoints
- [x] 13. Detailed README with illustrations (house SVG guidelines), incl. "Why the name" section
- [x] 14. Publish as a public GitHub repo under AGPL-3.0 (most restrictive GPL-family license): published as rhoulihan/sibyl

## Phase 2

Plan: `docs/superpowers/plans/2026-12-08-sibyl-phase2.md` · Spec: `docs/superpowers/specs/2026-12-08-sibyl-phases-2-4-design.md`

> Phase 2 paused 2026-12-09 after the value review. Tasks 1–4 and 3b shipped as Phase 1
> hardening (0.1.1); Task 5 onward is not started.

- [x] 1. Permission rules: parse and lint
- [x] 2. Isolation environment for child sessions
- [x] 3. Runtime on the isolation layer: copies never compact, fresh sessions, judge calls
- [x] 3b. Live-harness home isolation, guards, runtime placeholder net (incident 2026-12-09)
- [x] 4. Judge (S3)
- [ ] 5. Window kinds, saving, archive, and the registration source snapshot
- [ ] 6. Generic two-step operations: `confirm` / `cancel`
- [ ] 7. Job runner core
- [ ] 8. Job service and job tools
- [ ] 9. Completion notices in the prompt hook
- [ ] 10. Distill
- [ ] 11. Recovery distill
- [ ] 12. Recipes and the build job
- [ ] 13. Refresh
- [ ] 14. Authoring tools, `/sibyl:ctx` commands, skill, README
- [ ] 15. Live end-to-end verification

## Bench 1

Plan: `docs/superpowers/plans/2026-12-09-sibyl-bench-1.md` · Write-up: `docs/experiments/bench-1.md`

Stage 1, the bench (offline; no `claude` child runs):

- [x] 1. Scaffold, seeded RNG, token estimate, core types
- [x] 2. World model and fact registry
- [x] 3. KB composer, and the Performance and Data KBs
- [x] 4. Reliability and Integrations KBs
- [x] 5. Fixture repo and tools
- [x] 6. Coordinator tasks with hidden tests
- [x] 7. Questions and specialist scripts
- [x] 8. Generate, corpus files, lock, and whole-corpus checks
- [x] 9. Live harness: persistent home, extra live dirs, bench scan
- [x] 10. Run layout, scope, state, workspaces, transcript tools
- [x] 11. Launch layer: benchSpawn, metering, runtimes, the MCP server entry
- [x] 12. Build step: specialists and the generalist
- [x] 13. Register windows and arm A0
- [x] 14. Arms B, C and D (questions)
- [x] 15. Arm A coordinator
- [x] 16. Task runner and sandboxed grading
- [x] 17. Scoring: R ground truth, calibration and judging
- [x] 18. Metrics, verdict and report
- [x] 19. Live entry, the write-up skeleton, todo

- [x] Stage 2, pilot: `pilot-1` (2026-12-09), PILOT SIGNAL: FAIL; spot check (4 entries) accepted
      by the owner. Its consult cost exposed the cache bug fixed in Sibyl 0.1.2 before the full run.
- [x] Stage 3, full run: `full-1` abandoned on a safeguard refusal (prompts reworded, corpus
      re-locked); `full-2` (2026-12-10) formal verdict **FAIL**; spot check (10 entries) reviewed
      and confirmed by the owner.
- [x] Stage 4, write-up: `docs/experiments/bench-1.md`, the reports in `docs/experiments/results/`,
      and the README's Results section.
