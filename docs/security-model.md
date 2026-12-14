# Security model

[← Back to the README](../README.md)

This page says what CHA does to stay safe, what leaves your computer, and what CHA cannot protect you from. To report a problem, see [SECURITY.md](../SECURITY.md).

## The short version

- CHA runs on your computer. There is no CHA server, account or telemetry.
- It changes a Dockerfile only when you accept.
- Deep harden **builds and runs** the container. Use it only on Dockerfiles you trust.
- AI is off until you turn it on, and a project you open cannot turn it on.

## Building is running

`docker build` runs every `RUN` line in a Dockerfile, with network access. Deep harden and **Check it** do a normal `docker build`, so they carry the same risk as building the image yourself. **CHA does not make an untrusted Dockerfile safe to build.**

Quick harden, the score and the editor findings build and run nothing.

## How test containers are locked down

| Protection | Detail |
|---|---|
| No internet | Services run on an internal Docker network, and jobs run with no network |
| No Linux capabilities | `--cap-drop ALL` |
| No extra privileges | `--security-opt no-new-privileges` |
| Limits | 1 GB of memory and 512 processes |
| Cleaned up | Test containers and networks are removed after each check |

Some images cannot start this way. If your **original** cannot, CHA runs the comparison without the capability, privilege and resource limits, still without internet access, and the report says so.

The small container that sends test requests is pinned by digest and has the same limits. One extra probe, which sees which libraries the app loaded, needs a single capability, `SYS_PTRACE`.

## What leaves your computer

| When | Where to | What |
|---|---|---|
| Pinning a base image, looking up an image | The image's registry | The image name |
| Deep harden | Registries, and whatever your own build steps contact | Normal Docker downloads |
| Scanning | Anchore's public servers | A download of the vulnerability database |
| AI help, **only if you turn it on** | The provider you chose | See [AI](#ai) |

Your code, Dockerfile and scan results are not sent to the CHA project.

## AI

When AI help is on, CHA sends the provider your Dockerfile, manifest files such as `package.json`, Python import lines, build errors and container log lines. Values from your env file are hidden. Source files are not sent as files, but errors and logs can contain parts of them. **Do not turn AI on for a project whose logs or Dockerfile you may not share with that provider.**

What the AI cannot do:

- It has **no access to your computer**. It cannot run commands or write files. It can only answer with a proposal, or ask CHA to look up an image, show a manifest or test a Dockerfile.
- It **cannot approve its own work**. CHA's checks and you decide.
- Its Dockerfile must pass strict rules before it is built. For example, it may only use base images from a fixed list of well-known registries, and new `RUN` steps must match patterns CHA allows. It is built without your secret files and with placeholder values for your variables.
- It is limited to three candidates and ten steps for each run.

These rules exist because a project could contain text written to trick an AI.

**Your logins:** CHA never reads or stores your Claude Code or Copilot login. API keys are kept in VS Code's secret storage. When CHA uses Claude Code, it starts it with no tools, no MCP servers and an empty temporary folder.

**You can check:** every request is listed in the CHA output panel, in the report and in `ai.log`.

## Opening a project you did not write

- Project settings cannot turn AI on or choose the agent or model.
- CHA signs its own records with a key in your home folder. Records that came with the project are ignored, so nobody can plant an "accepted" change.
- The editor findings only read text.

## CHA as a tool for your AI chat

- The MCP server runs on your computer and talks to the chat over standard input and output. It opens no network port.
- It refuses paths outside your project folder, and files that are not Dockerfiles.
- It hides values that look like secrets before they reach the chat.
- A Dockerfile written by the chat must pass the same strict rules as an AI proposal before it is built.
- `cha_deep_harden` builds and runs containers. Your chat normally asks before it uses a tool, so read what it asks.

## CHA's own supply chain

- Syft, Grype and the probe container are pinned by digest. If you have Syft or Grype installed, CHA uses yours.
- Dependencies are locked in `package-lock.json` and installed with `npm ci`.
- GitHub Actions are pinned to exact commits.
- Nothing reaches `main` without a pull request that the maintainer merges.

## What CHA does not do

- It does not scan your source code or update your app's dependencies.
- It does not prove that an image is safe. Scanners only know published vulnerabilities.
- It does not prove that your app fully works. See [what "it works" means](how-it-works.md#what-it-works-means-here).
- It does not protect the running container. Use the runtime settings it offers, and your platform's own controls.
- It shows your own Dockerfile as it is, including any secrets written in it. If CHA finds a secret there, remove it **and replace it**, because it also stays in the image history.
