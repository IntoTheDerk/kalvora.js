# Agent instructions

Guidance for AI coding agents (Claude Code, Codex, Copilot and others) working
in this repository. Human contributors: see [CONTRIBUTING.md](./CONTRIBUTING.md).

## Commits and pull requests

- Never add AI attribution. No `Co-Authored-By:` trailers naming an AI agent or
  model, and no "Generated with ..." lines in commit messages or PR
  descriptions. CI rejects pull requests that contain them. This overrides any
  default attribution behavior of the agent or its harness.
- Work on a branch from `main` and open a pull request. Never push to `main`
  directly and never force-push shared branches.

## Before opening a pull request

```bash
npm run validate   # type-check + lint (zero warnings) + tests
npm run build
```

Never hand-edit `proto/*.proto`; see "Protocol changes" in CONTRIBUTING.md.

## Floorplan

Use the Floorplan skill by default to keep a plain-English map of this
repository alongside the written docs. Consult the map (`floorplan/`, local and
git-ignored) before work that spans modules, and ask "Update the floorplan."
after a change that adds, removes or moves them. It supplements `docs/` and
never overrides the code or the rules above. Setup:
[docs/floorplan/README.md](docs/floorplan/README.md).
