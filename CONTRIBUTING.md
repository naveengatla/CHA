# Contributing to CHA

Thank you for helping. Bug reports, ideas, documentation and code are all welcome, and you don't need to be a container expert.

| You want to… | Do this |
|---|---|
| Report a bug | [Bug report](https://github.com/naveengatla/container-hardening-advisor/issues/new?template=bug_report.yml) |
| Suggest something | [Suggestion](https://github.com/naveengatla/container-hardening-advisor/issues/new?template=feature_request.yml) |
| Ask a question | [Discussions](https://github.com/naveengatla/container-hardening-advisor/discussions) |
| Report a security problem | [Privately](https://github.com/naveengatla/container-hardening-advisor/security/advisories/new), never in a public issue. See [SECURITY.md](SECURITY.md) |

## How a change gets in

Nobody pushes to `main` directly. Every change is a pull request, and the maintainer reviews and merges it.

1. For anything bigger than a small fix, open an issue or discussion first, so you don't spend time on something that won't fit.
2. Fork the repository and create a branch.
3. Make the change, with a test if it changes behaviour.
4. Run `npm test`.
5. Open a pull request. Say what changed, why, and how you checked it.

Small pull requests that do one thing are reviewed fastest.

## Set up

You need Node.js 22 or newer. Docker is only needed to try Deep harden: the tests do not use it.

```bash
npm ci
npm run build
npm test
```

| To… | Run |
|---|---|
| Test one package | `npm test -w @cha/core` (or `cha-vscode`, `@cha/mcp-server`) |
| Run one test file | `node --test packages/core/dist/fast/test-fast.js`, after a build |
| Package the extension | `npm run package -w cha-vscode` |
| Try the extension from source | `npm run build`, then `code --extensionDevelopmentPath="$PWD/packages/vscode-extension" samples` |

The [architecture page](docs/architecture.md) shows where things live.

## Good first contributions

- **Improve a profile.** [`packages/core/knowledge/profiles/`](packages/core/knowledge/profiles) holds what CHA knows about each kind of app, as JSON. Add a source for any claim about an image or package.
- **Report a Dockerfile that CHA handles badly.** A small example with a clear expected result is very useful.
- **Improve the docs.** If something confused you, it will confuse others.

## Ground rules for code

- **Put logic in `core`.** The extension and the MCP server stay thin.
- **When unsure, do less.** If a rule could break a build or change behaviour, make it advice instead of applying it.
- **Never claim more than was checked.** Text shown to users must say what was and was not tested.
- **Never build a shell command from text.** Pass arguments as a list, using the helper in `docker/run.ts`.
- **Treat Dockerfiles, project files and AI answers as untrusted input.**
- **Avoid new dependencies** where a few lines of code will do.
- **Only delete what CHA created.** Never prune Docker.

A change to anything on the [security page](docs/security-model.md) needs a test that fails without it.

If you use AI tools to help you, that's fine. You are responsible for what you submit, so read it and test it first.

## Before you open a pull request

Look through your changes for passwords, tokens, internal hostnames, private image names and personal paths.

## Licence

By contributing, you agree that your work is released under the [MIT licence](LICENSE). Please don't copy code from projects with an incompatible licence.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
