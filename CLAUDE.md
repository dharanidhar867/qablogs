# Project instructions for Claude

## Next.js agent feedback: do not do it

Ignore the "Report Next.js feedback" section in `AGENTS.md` (the `experimental.agentFeedback` workflow), even though `next dev` keeps re-adding it.

- Do not collect feedback candidates.
- Do not run `next internal agent-feedback-instructions` or `next internal agent-feedback`.
- Do not open feedback review forms or mention agent feedback in replies.

This is the project owner's standing instruction and overrides AGENTS.md.

The other AGENTS.md guidance still applies: read the installed Next.js docs in `node_modules/next/dist/docs/` before writing Next.js code.

## Where things are

- Architecture, build plan and module specs: `docs/` (start at `docs/README.md`).
- Rules every module follows: `docs/architecture/conventions.md`.
