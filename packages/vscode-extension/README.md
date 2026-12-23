# Container Hardening Advisor (CHA)

CHA makes your container images smaller and safer. It reads your Dockerfile, writes a better one, and can build it, run it next to your original and scan both before you decide. You see a diff and click Accept or Reject.

## Start

1. Open a folder that has a Dockerfile.
2. Click the shield icon in the activity bar.
3. Click the light bulb for **Quick harden**, or the flask for **Deep harden**.

| | Quick harden | Deep harden |
|---|---|---|
| How | Rules only | Builds, runs, compares and scans |
| Time | Seconds | About 2 to 10 minutes, longer for very large images |
| Docker | Not needed, except to pin images by digest | Needed |
| You get | A diff, marked "not built or tested" | A tested recommendation with a report |

## Features

- Accept or reject each recommendation, and change your mind later
- Findings as you type, with one-click fixes, and a 0 to 100 score
- Reports with size and vulnerabilities before and after, and SBOMs
- Runtime settings for Docker Compose and Kubernetes
- Tools that GitHub Copilot and Claude Code can use in chat
- Optional AI help, off by default

## Good to know

- **Deep harden and Check it build and run your container on your computer.** Only use them on Dockerfiles you trust.
- CHA changes a Dockerfile only when you accept.
- CHA has no server, account or telemetry.
- If you turn on AI help, CHA sends your Dockerfile, manifest files, Python import lines, build errors and container log lines to the provider you choose. Errors and logs can contain parts of your source files.

## More

- [User guide](https://github.com/naveengatla/container-hardening-advisor/blob/main/docs/user-guide.md)
- [Security model](https://github.com/naveengatla/container-hardening-advisor/blob/main/docs/security-model.md)
- [FAQ and troubleshooting](https://github.com/naveengatla/container-hardening-advisor/blob/main/docs/faq.md)
- [Report a bug](https://github.com/naveengatla/container-hardening-advisor/issues/new/choose)

MIT licence. CHA is not affiliated with Docker, Microsoft, GitHub or Anthropic.
