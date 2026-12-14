# User guide

[← Back to the README](../README.md)

- [The sidebar](#the-sidebar)
- [Findings in the editor](#findings-in-the-editor)
- [Quick harden](#quick-harden)
- [Deciding: Accept and Reject](#deciding-accept-and-reject)
- [Deep harden](#deep-harden)
- [Telling CHA about your app](#telling-cha-about-your-app)
- [AI help in Deep harden](#ai-help-in-deep-harden)
- [CHA in your AI chat](#cha-in-your-ai-chat)
- [Settings](#settings)
- [Clean up](#clean-up)
- [Command line](#command-line)
- [What CHA supports](#what-cha-supports)

## The sidebar

Click the shield icon. There are three sections:

- **Dockerfiles**: each Dockerfile with its workload, score and how many recommendations are left to decide. Open a row for the details.
- **Use CHA in your AI chat**: connects Copilot or Claude Code to CHA.
- **Settings**: every CHA setting. Click one to change it.

The **score** goes from 0 to 100 and says how hardened a Dockerfile is by CHA's rules. It is not a vulnerability count. Secrets in `ENV` or `ARG` keep it below 100 until you remove them.

## Findings in the editor

CHA underlines findings while you edit a Dockerfile. This works offline.

Press <kbd>Ctrl</kbd>+<kbd>.</kbd> on a finding to apply a one-line fix, fix all line issues in the file, or open the full Quick harden diff. Undo works as usual.

## Quick harden

Quick harden proposes changes from rules, in seconds. Among other things it can:

- split one stage into a build stage and a small runtime stage
- pin base images by digest and apply security updates
- run the app as a normal user instead of root
- remove setuid bits and package caches, and add a `.dockerignore`
- start the app directly instead of through `npm start`

The result is marked **not built or tested**. From there you can accept it, reject it, **Check it** (CHA builds and tests exactly that version), or **Copy runtime settings** for Docker Compose and Kubernetes.

Changes that could break a build or change how your app behaves are shown as **Advice** and are not applied.

## Deciding: Accept and Reject

Each recommendation has its own **Accept** and **Reject** in the sidebar. A green tick appears when all of them are decided. You can change a decision at any time, and the Dockerfile follows.

- If you edited the Dockerfile by hand, CHA asks before it overwrites. **Use my version** keeps your edit and continues from there.
- The **wrench** at the top of the sidebar accepts every open Quick recommendation in every Dockerfile, after you confirm. It skips files with unsaved changes.
- Accepting an **Advice** row records that you dealt with it. CHA does not change the file.

## Deep harden

Deep harden builds your original image, then builds and tests hardened versions against it. [How it works](how-it-works.md#deep-harden) explains each step. You get a diff and a report that shows:

- size, packages and vulnerabilities before and after
- which versions were tried, and why the others were not chosen
- what CHA checked, and what it could not check
- runtime settings based on what the app was seen doing

Everything is saved in `.cha/runs/` in your project, including one SBOM for the original and one for the recommended image.

### Apps that need environment variables

If your app does not start without a variable, CHA cannot compare its behaviour. Put a `.env.example` file with harmless example values next to the Dockerfile, and the extension uses it automatically:

```ini
DATABASE_URL=postgres://example
```

On the command line, use `--env-file <file>`.

### Docker Hardened Images

Docker Hardened Images (DHI) are small images maintained by Docker. To let CHA try them, turn on **Deep: Docker Hardened Images** and sign in with a free Docker account:

```bash
docker login dhi.io
```

Docker keeps the login. CHA does not see or store it.

## Telling CHA about your app

Optional. Put a `.cha/context.json` next to the Dockerfile:

```json
{
  "needsShell": false,
  "needsPackageManager": false,
  "mustRunAsRoot": false,
  "check": {
    "method": "GET",
    "path": "/healthz",
    "expectStatus": 200,
    "expectText": "ok"
  }
}
```

- Set one of the first three to `true` and Deep harden skips the versions that would break your app. The report says why.
- `check` is one HTTP request that the original and every candidate must answer correctly. `method` is `GET`, `POST` or `PUT`; `body`, `contentType` and `expectText` are optional.

## AI help in Deep harden

Off by default. CHA works without it.

When it is on, an AI model can suggest a Dockerfile if CHA has no distroless or Docker Hardened option of its own, or repair a version that failed. CHA then checks, builds, runs and scans the suggestion like any other, and you still decide.

To turn it on, run **CHA: Choose AI agent** and pick one:

| Agent | What it uses |
|---|---|
| Claude Code | The `claude` command on your computer, signed in by you |
| Copilot (VS Code) | Your Copilot models in VS Code |
| API key | Your own Anthropic, Google or NVIDIA key |

**CHA: Choose AI model** changes the model. Your usual provider limits and costs apply.

**What is sent:** your Dockerfile, manifest files such as `package.json`, Python import lines, build errors and container log lines. Values from your env file are hidden. Source files are not sent as files, but errors and logs can contain parts of them. Every request is listed in the CHA output panel, in the report and in `ai.log`. More on the [security page](security-model.md#ai).

## CHA in your AI chat

This is separate from the AI help above. It lets the chat you already use ask CHA for advice.

In the sidebar, click **GitHub Copilot** or **Claude Code**. CHA adds itself to `.vscode/mcp.json` or `.mcp.json` in your project; start a new chat after that. Click again to disconnect.

| Tool | What it does |
|---|---|
| `cha_guidance` | Gives the hardening rules for your kind of app |
| `cha_quick_harden` | Runs Quick harden on a Dockerfile or a draft |
| `cha_deep_harden` | Runs Deep harden |
| `cha_lookup_image` | Checks that an image exists and which tags it has |

Things to ask:

> Use CHA to check this Dockerfile and tell me what to improve.

> Write a Dockerfile for this app, using CHA's guidance.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `cha.quick.inlineDiagnostics` | on | Underline findings in the editor |
| `cha.deep.distroless` | on | Try distroless runtimes |
| `cha.deep.dhi` | off | Try Docker Hardened Images |
| `cha.deep.tryAll` | off | Test every candidate and keep the best, instead of the first that works. Slower |
| `cha.deep.healthPath` | empty | Health path, such as `/healthz` |
| `cha.ai.allowExternal` | off | Allow AI help |
| `cha.ai.agent` | `off` | Which AI Deep harden asks |
| `cha.ai.model` | empty | Which model. Empty means the agent's default |
| `cha.ai.provider` | `anthropic` | Whose API key it is, when the agent is an API key |
| `cha.cleanup.keep` | empty | Images CHA must never remove |

`cha.ai.allowExternal`, `cha.ai.agent` and `cha.ai.model` can only be set in your own user settings, so a project you open cannot turn AI on.

## Clean up

Deep harden leaves images and run folders behind. **CHA: Clean up** lists them with their sizes and removes nothing until you press **Remove**.

After a Deep run, CHA also removes its own older runs of the same Dockerfile and keeps the newest five. It never removes versions you accepted, images in `cha.cleanup.keep`, or images it did not make, and it never runs `docker prune`.

## Command line

After [building from source](getting-started.md#from-source):

```bash
# Propose changes (add --write to apply them)
node packages/core/dist/cli.js quick path/to/project

# Line fixes in every Dockerfile below a folder
node packages/core/dist/cli.js quick path/to/folder --all

# Build, run, compare and scan
node packages/core/dist/cli.js deep path/to/project --health /healthz
```

| Option | For | What it does |
|---|---|---|
| `--dockerfile <path>` | both | Use this Dockerfile |
| `--json` | both | Print JSON |
| `--write` | quick | Write the changes |
| `--all` | quick | Line fixes only, in every Dockerfile |
| `--health <path>` | deep | Health path |
| `--env-file <file>` | deep | Environment variables for the app |
| `--context <file>` | deep | Use this context file |
| `--dhi` | deep | Try Docker Hardened Images |
| `--no-distroless` | deep | Skip distroless |
| `--try-all` | deep | Test every candidate |

Git Bash on Windows changes `/healthz` into a Windows path. Write `//healthz` there.

## What CHA supports

**Apps:** Node.js, Python, Go, Java, Rust, .NET web apps and workers, static sites on nginx, and ML/GPU images. For ML/GPU images CHA only patches and hardens, because removing parts of them is risky.

**Base images:** Debian, Ubuntu, Alpine, Red Hat UBI 9, Amazon Linux 2023, and Wolfi/Chainguard. CHA keeps Alpine apps on Alpine and Debian apps on Debian, because mixing them can break compiled packages.

**Not supported yet:** private or company-approved registries, Windows containers, and building several services together from a Compose file.

CHA reports vulnerabilities in your app's own packages but does not change `package.json`, `requirements.txt` or similar files.
