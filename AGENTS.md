# Notes for coding agents

CHA (Container Hardening Advisor) proposes smaller, safer Dockerfiles. Quick harden applies rules in seconds without Docker. Deep harden builds the candidates, runs each one beside the original, checks that it behaves the same and scans it with Syft and Grype.

## Map

| Path | What it holds |
|---|---|
| `packages/core/src/` | All the logic and the `cha` command line (`cli.ts`). Never imports `vscode` |
| `packages/core/src/understand/` | Dockerfile parser, workload detection, scanners |
| `packages/core/src/fast/` | Quick harden: rules, line fixes, score, advice rows |
| `packages/core/src/thorough/` | Deep harden: candidates, running and comparing containers (`behavior.ts`), trimming |
| `packages/core/src/docker/` | Docker commands (`run.ts`), registry lookups, Docker Hardened Images |
| `packages/core/src/ai/` | Optional AI agent and the checks on what it proposes. Off by default |
| `packages/core/src/decisions.ts` | Accept and reject decisions, and rebuilding the Dockerfile from them |
| `packages/core/knowledge/` | Profiles and rules as JSON data, not code |
| `packages/vscode-extension/src/` | Sidebar (`tree.ts`, `rows.ts`), commands (`extension.ts`), settings |
| `packages/mcp-server/` | The four MCP tools, over stdio |
| `samples/` | Small apps for end-to-end checks |

More detail: [docs/architecture.md](docs/architecture.md), [docs/how-it-works.md](docs/how-it-works.md) and [docs/security-model.md](docs/security-model.md).

## Commands

Node 22 or newer. Docker is not needed for tests.

```bash
npm ci
npm run build
npm test                          # all packages
npm test -w @cha/core             # one package
node --test packages/core/dist/fast/test-fast.js   # one file, after a build
npm run package -w cha-vscode     # builds cha.vsix
```

Tests use `node:test` and run on the compiled `dist/` folder, so build before running one file. Test files are named `test-*.ts` and sit next to the code.

## Rules

- Put logic in `core`. The extension and the MCP server stay thin.
- Never build a shell command from text, and never pass Dockerfile text through a shell. Pass arguments as a list through `docker/run.ts`.
- Treat Dockerfiles, project files, registry answers and AI answers as untrusted input.
- If a rule could break a build or change behaviour, make it advice (not applied) instead.
- Text shown to users says what was tested and what was not.
- Only delete Docker images and containers that CHA created. Never prune.
- No telemetry. The only network calls go to image registries, the Grype database and an AI provider the user turned on.
- Avoid new dependencies. `core` has one runtime dependency.
- A change to anything on the security page needs a test that fails without it.

See [CONTRIBUTING.md](CONTRIBUTING.md) for how changes get in.
