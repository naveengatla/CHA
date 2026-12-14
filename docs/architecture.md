# Architecture

[← Back to the README](../README.md)

All logic lives in one library, `core`. The extension, the MCP server and the command line are thin layers on top, so each of them gives the same answer.

```mermaid
flowchart TB
  subgraph You
    VS[VS Code extension]
    CHAT[Copilot or Claude Code chat]
    CLI[Command line]
  end
  CHAT -->|MCP over stdio| MCP[MCP server]
  VS --> CORE
  MCP --> CORE
  CLI --> CORE
  subgraph CORE[core library]
    U[understand] --> Q[fast: Quick harden]
    U --> T[thorough: Deep harden]
    K[(knowledge:<br/>profiles and rules)] --> Q
    K --> T
    Q --> D[decisions]
    T --> D
    T --> R[report]
  end
  T --> DOCKER[Docker]
  DOCKER --> S[Syft and Grype]
  T -. only if you turn it on .-> AI[Your AI provider]
```

## Packages

| Package | What it is |
|---|---|
| [`packages/core`](../packages/core) | All the logic, the knowledge files and the `cha` command line. Does not import VS Code |
| [`packages/vscode-extension`](../packages/vscode-extension) | Sidebar, diffs, editor findings, settings and API key storage |
| [`packages/mcp-server`](../packages/mcp-server) | The four tools an AI chat can call, over standard input and output |
| [`samples`](../samples) | Small apps for trying CHA and for end-to-end checks |

The code is TypeScript and plain Node.js. `core` has very few dependencies on purpose. The packaged extension contains the MCP server and the knowledge files, so there is nothing else to install.

## Inside `core`

| Folder or file | Job |
|---|---|
| `understand/` | Parses the Dockerfile and manifests, recognises the app, runs the scanners |
| `fast/` | Quick harden: rules, line fixes, the score, version choices, runtime settings |
| `thorough/` | Deep harden: candidates, running containers, comparing behaviour, trimming |
| `docker/` | Runs Docker commands, looks up image tags, handles Docker Hardened Images |
| `ai/` | The optional AI agent, its providers and the checks on what it proposes |
| `knowledge/` | Loads the profiles and rules and turns them into guidance |
| `report/` | Writes reports |
| `decisions.ts` | Remembers what you accepted and rebuilds the Dockerfile from it |
| `runproof.ts` | Signs CHA's own records |
| `cleanup.ts` | Finds and removes what CHA created, and nothing else |

## The knowledge files

What CHA knows about containers is data, not code:

- [`knowledge/profiles/*.json`](../packages/core/knowledge/profiles): one file for each kind of app. How to recognise it, which images to use, what can be removed and when that is unsafe, and what must always stay.
- [`knowledge/rules.json`](../packages/core/knowledge/rules.json): the general hardening rules, each with an id, a reason and a source.

Improving a profile is one of the easiest ways to [contribute](../CONTRIBUTING.md).

## Data on disk

| Where | What |
|---|---|
| `<project>/.cha/runs/` | Deep harden reports and SBOMs |
| `<project>/.cha/decisions/` | What you accepted and rejected, and the original Dockerfile text |
| `<project>/.cha/context.json` | Optional, written by you |
| `~/.cha/` | The key that signs CHA's records, and a scan cache |
| Docker volume `cha-grype-db` | The vulnerability database |
| VS Code secret storage | AI API keys, if you added any |

`context.json` is worth committing. `runs/` and `decisions/` are for your own computer, so add those two folders to your `.gitignore`.

## Design choices

- **The Dockerfile is always rebuilt** from your original plus the changes you accepted. That is why you can undo any decision later without a conflict.
- **No shell.** CHA starts Docker and other programs with a list of arguments, never with a command string, so text from a Dockerfile cannot become a command on your computer.
- **Checks decide, not the AI.** An AI proposal goes through the same build, run and scan steps as every other candidate, and through extra safety rules first.
- **The knowledge is plain JSON**, so people can review and correct it without reading the code.
