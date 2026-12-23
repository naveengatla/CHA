<p align="center">
  <img src="docs/images/banner.svg" alt="CHA, Container Hardening Advisor: a 1629 MB image with 172 critical and high vulnerabilities running as root becomes a 212 MB image with 4, running as a normal user" width="100%">
</p>

<p align="center">
  <a href="https://github.com/naveengatla/container-hardening-advisor/actions/workflows/ci.yml"><img src="https://github.com/naveengatla/container-hardening-advisor/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-14b8a6" alt="MIT licence"></a>
</p>

<p align="center">
  <a href="docs/getting-started.md"><b>Get started</b></a> ·
  <a href="docs/user-guide.md">User guide</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/security-model.md">Security</a> ·
  <a href="docs/comparison.md">Compare</a> ·
  <a href="docs/faq.md">FAQ</a>
</p>

# Container Hardening Advisor (CHA)

Container Hardening Advisor (CHA) is a VS Code extension that makes your container images smaller and safer. It reads your Dockerfile, writes a better one, and can **build it, run it next to your original and scan both** before you decide. You see a diff and click Accept or Reject.

## The problem

Most Dockerfiles work, but ship far more than the app needs: compilers, a shell, a package manager and old system packages, all running as root. Every extra piece is something to download, patch and defend.

Scanners tell you *what* is wrong, often as a list of hundreds of CVEs. Fixing it is still your job, and a smaller image can break your app in ways you only notice later.

CHA does the next step: it writes the fix, and checks that your app still works with it.

## What you get

Measured with Deep harden on the projects in [samples/](samples/) on 2026-12-13:

| Sample | Image size | Critical + high vulnerabilities | Runs as |
|---|---|---|---|
| Node.js | 1629 → **212 MB** | 172 → **4** | root → **normal user** |
| Python* | 1682 → **121 MB** | 107 → **0** | root → **normal user** |
| Go | 1339 → **20 MB** | 269 → **0** | root → **normal user** |

<sub>*With Docker Hardened Images turned on. These samples are small and start from full-size base images, so expect a smaller gain if your image is already slim. Numbers change as images and vulnerability data are updated.</sub>

## Two ways to use it

| | Quick harden | Deep harden |
|---|---|---|
| **How** | Rules only | Builds, runs, compares and scans |
| **Time** | Seconds | About 2 to 10 minutes, longer for very large images |
| **Docker** | Not needed* | Needed |
| **You get** | A diff, marked "not built or tested" | A tested recommendation with a report |

<sub>*Docker is used only to look up image digests for pinning. Without it, CHA skips the pin.</sub>

**Quick harden**, with one Accept or Reject per recommendation:

![The CHA sidebar with a list of recommendations, next to a diff of the original and the proposed Dockerfile](docs/images/quick-harden.png)

**Deep harden**, with the evidence:

![A Deep harden report comparing size, packages and vulnerabilities before and after](docs/images/deep-report.png)

## Features

- **You decide.** CHA never changes a Dockerfile until you accept. You can change your mind on any recommendation later.
- **Findings as you type**, with one-click fixes, and a 0 to 100 score for every Dockerfile.
- **Real hardening:** separate build and run stages, slim, distroless or Docker Hardened runtimes, pinned bases, security updates, a non-root user.
- **Evidence:** a before and after report and a software bill of materials (SBOM) for each Deep run.
- **Runtime settings** for Docker Compose and Kubernetes, ready to paste.
- **Works with your AI chat:** GitHub Copilot and Claude Code can use CHA's knowledge and checks through MCP.
- **Optional AI help** in Deep harden. Off by default, and CHA's own checks always decide.
- **Nothing to sign up for.** No CHA account, no CHA server, no telemetry.

CHA knows Node.js, Python, Go, Java, Rust, .NET, static sites on nginx and ML/GPU images, on Debian, Ubuntu, Alpine, UBI, Amazon Linux and Wolfi. [See what is supported](docs/user-guide.md#what-cha-supports).

## Quick start

You need [VS Code](https://code.visualstudio.com/) 1.90 or newer, and [Docker](https://docs.docker.com/get-started/get-docker/) for Deep harden. CHA is not on the VS Code Marketplace yet.

1. Download `cha.vsix` from the [latest release](https://github.com/naveengatla/container-hardening-advisor/releases/latest).
2. Install it:

   ```bash
   code --install-extension cha.vsix
   ```

3. Open a folder that has a Dockerfile and click the **shield icon** in the activity bar.
4. Click the light bulb on a Dockerfile for **Quick harden**, or the flask for **Deep harden**.

The [getting started page](docs/getting-started.md) walks through a first run, and shows how to build CHA yourself.

> [!IMPORTANT]
> Deep harden builds and runs your container on your computer. Only use it on Dockerfiles you trust, as you would with `docker build`. The [security page](docs/security-model.md) explains what CHA locks down.

## How it stands out

Scanners report problems. Linters check style. Image slimmers shrink the built image but leave your Dockerfile as it was. CHA changes the **Dockerfile itself**, the file you own and review, and tests the result against your original.

It works well next to those tools, and some jobs suit them better. The [comparison page](docs/comparison.md) says which.

## Documentation

| Page | What is in it |
|---|---|
| [Getting started](docs/getting-started.md) | Install, first run, build from source |
| [User guide](docs/user-guide.md) | Every feature, setting and command |
| [How it works](docs/how-it-works.md) | What happens when you click Quick or Deep |
| [Architecture](docs/architecture.md) | Components, code layout, data on disk |
| [Security model](docs/security-model.md) | What CHA protects, what it sends, what it cannot protect |
| [Background and comparison](docs/comparison.md) | Why CHA exists and how it compares |
| [FAQ and troubleshooting](docs/faq.md) | Common questions, problems and known limits |

## Get involved

| I want to… | Go to |
|---|---|
| Report a bug | [Open a bug report](https://github.com/naveengatla/container-hardening-advisor/issues/new?template=bug_report.yml) |
| Suggest a feature | [Open a suggestion](https://github.com/naveengatla/container-hardening-advisor/issues/new?template=feature_request.yml) |
| Ask or discuss something | [Discussions](https://github.com/naveengatla/container-hardening-advisor/discussions) |
| Report a security problem | [Report it privately](https://github.com/naveengatla/container-hardening-advisor/security/advisories/new), never in a public issue. See [SECURITY.md](SECURITY.md) |
| Contribute code or docs | [CONTRIBUTING.md](CONTRIBUTING.md) |

Every change reaches `main` through a pull request that the maintainer reviews and merges. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Status

CHA is young. Quick harden, Deep harden and the chat tools all work, but expect rough edges, and read a diff before you accept it. See the [known limits](docs/faq.md#known-limits) and the [changelog](CHANGELOG.md).

## Licence

[MIT](LICENSE). CHA scans with [Syft](https://github.com/anchore/syft) and [Grype](https://github.com/anchore/grype) by Anchore.

CHA is an independent project. It is not affiliated with Docker, Microsoft, GitHub, Anthropic or the other companies whose products it works with.
