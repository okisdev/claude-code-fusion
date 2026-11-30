# claude-code-fusion

Claude Code plugins for multi model orchestration; CONTRIBUTING.md holds the full conventions, the rules release checklist, and the release steps.

## Commands

- `npm test -- tests/<name>.test.mjs`: runs only the test files a change reaches while iterating.
- `npm test`: the full suite, once before a pull request; a pass is recorded by tree content, so a rerun on an unchanged tree exits at once, and `npm test -- tests/*.test.mjs` forces every file.
- `node shared/sync.mjs`: run after editing `shared/companion`, because CI fails when the vendored plugin copies drift.
- `node plugins/fusion/scripts/generate-rules-manifest.mjs`: run after editing `plugins/fusion/rules/`, then follow the rules release checklist in CONTRIBUTING.md.
