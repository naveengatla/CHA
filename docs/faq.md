# FAQ and troubleshooting

[← Back to the README](../README.md)

## Questions

**Does it cost anything?** No. CHA is free and open source. Docker, Docker Hardened Images and AI providers have their own terms.

**Does it send my code anywhere?** Not unless you turn on AI help. See [what leaves your computer](security-model.md#what-leaves-your-computer).

**Do I need AI?** No. Every feature except AI help works without it.

**Is Quick harden safe to accept?** It is careful, but not tested. Use **Check it** or your own build and tests before you ship it.

**Is the result ready for production?** It is a good start. Read the diff and run your own tests, as with any change.

**Why is the score 100 when there are still vulnerabilities?** The score measures how the Dockerfile is written. Vulnerabilities are in the Deep harden report.

**Can CHA fix vulnerabilities in my npm or pip packages?** It reports them but does not change your app's dependencies.

**How do I uninstall it?** Run **CHA: Clean up** first, then uninstall the extension. You can also delete `.cha/` in your projects, `~/.cha/` in your home folder, and the Docker volume `cha-grype-db`.

## Troubleshooting

### "Behavior NOT verified"

The original app did not start or stay up in the test. Usually it needs a variable: add a [`.env.example`](user-guide.md#apps-that-need-environment-variables). If it needs a database or another service, CHA cannot supply one yet, so test the proposed version yourself.

### Docker is not found or not running

Start Docker and wait until it is ready. `docker info` in a terminal should work.

### Docker Hardened Images are skipped

Run `docker login dhi.io`, check that **Deep: Docker Hardened Images** is on, and read the reason in the report. Not every language version has a hardened image.

### Deep harden is slow

The first run downloads images and the vulnerability database. Later runs are faster. Keep **try every candidate** off, and use a `.dockerignore` so the build context stays small.

### The image works in CHA but not in my environment

The app probably needs something that the test never used, such as a shell for a start script, or a folder it can write to. Set `needsShell` in [`.cha/context.json`](user-guide.md#telling-cha-about-your-app), or add a `check` that covers that part, and run Deep harden again. If it looks like CHA's mistake, please report it.

### Claude Code is not found

Install it, run `claude auth login` in a terminal, then reload the VS Code window.

### My AI chat does not see CHA

Start a new chat after connecting. In Claude Code, approve the `cha` server when it asks.

## Known limits

- CHA is not on the VS Code Marketplace yet.
- macOS has not been tested.
- Private and company-approved registries are not supported.
- Apps that need other services, such as a database, can be hardened but not fully compared.
- A .NET Dockerfile that only uses the SDK image is not split into two stages, and the message wrongly says that the workload was not recognised.
- Copilot's command line tool cannot be used as Deep harden's AI. Copilot in VS Code can.

Something else? [Open a bug report](https://github.com/naveengatla/container-hardening-advisor/issues/new?template=bug_report.yml) or [ask in Discussions](https://github.com/naveengatla/container-hardening-advisor/discussions).
