# How it works

[← Back to the README](../README.md)

## The idea in one minute

A container image is a box with your app and everything else that was put in with it. Most boxes hold a whole workshop: compilers, tools, a shell, a package manager. Your app needs almost none of it once it is built, but every item can have a security problem, and an attacker who gets in can use the tools.

CHA builds in one box, then ships only what the app needs in a second, smaller box. It runs both side by side to check that they behave the same, and shows you the difference.

```mermaid
flowchart LR
  A[Your Dockerfile] --> B[Understand it]
  B --> C[Quick harden<br/>rules, seconds]
  B --> D[Deep harden<br/>build, run, scan]
  C --> E[Diff]
  C -. Check it .-> D
  D --> F[Diff and report]
  E --> G{You decide}
  F --> G
  G -->|Accept| H[Dockerfile updated]
  G -->|Reject| I[Nothing changes]
```

## Understand

CHA reads the Dockerfile and the project files next to it, such as `package.json`, `requirements.txt`, `go.mod` or `pom.xml`. From those it works out what kind of app it is, which base image it uses, which user it runs as, which ports it opens and how it starts.

It then loads the matching **workload profile**: a file that says what this kind of app needs, what is safe to remove, and what must never be removed.

## Quick harden

Quick harden applies rules to the Dockerfile text. Nothing is built, so it takes seconds. Three principles keep it careful:

- **Match, don't guess.** If CHA does not recognise something, it leaves it alone or says what it could not do.
- **Stay compatible.** Alpine apps stay on Alpine and Debian apps on Debian, and CHA does not move you to a new major version of your language.
- **Advice is not action.** Anything that could change how your app behaves is shown as advice for you to apply.

Because nothing was built, Quick harden never proposes distroless or Docker Hardened Images. Those need proof that your app still works.

## Deep harden

```mermaid
flowchart TD
  A[Build and scan the original] --> B[Run it and record what it does]
  B --> C[Build the next candidate]
  C --> D[Run it the same way]
  D --> E{Same behaviour?}
  E -->|No| C
  E -->|Yes| F[Scan and compare]
  F --> G[Report, SBOMs and diff]
  G --> H{You decide}
```

### 1. The baseline

CHA builds your original image, lists its packages with Syft and checks them for known vulnerabilities with Grype. Then it runs the container and records whether it starts, stays up, answers on its ports and answers the health path. For a job that runs and stops, it records the exit code and last lines of output.

### 2. The candidates

CHA tries hardened versions in this order and skips those that cannot fit your app:

| Candidate | What it is |
|---|---|
| Docker Hardened Image | Docker's own minimal image. Only if you turned it on |
| Distroless | Only the language runtime: no shell, no package manager |
| Slim runtime | A small standard image |
| Trimmed slim | The slim image without packages that are known to be removable and were not seen in use |
| Same base, patched | Your own base image with updates and hardening. The safe fallback |

Go apps also get a version built with the newest Go, because many Go vulnerabilities are in the standard library.

By default CHA stops at the first candidate that works and improves on the original. With **try every candidate** it tests all of them and picks the best.

### 3. The comparison

Each candidate runs in the same way as the original. It must do everything the original was seen doing. If it stops, loses a port, or answers the health check or your own check differently, it fails and the report says why.

If the *original* does not work in the test, for example because it needs a database, there is nothing to compare with. The report then says **Behavior NOT verified**.

### 4. The result

You get a diff and a run folder in `.cha/runs/`:

| File | Contents |
|---|---|
| `report.md`, `report.json` | The full comparison |
| `Dockerfile.proposed` | The recommended Dockerfile |
| `sbom-original.json`, `sbom-winner.json` | Every package found before and after |
| `ai.log` | Each AI request, if AI help was used |

## What "it works" means here

CHA checks that your app starts, stays up and gives the expected answers. It does **not** run your test suite or click through your app. Code paths that were never used in the test could still miss something that was removed.

So treat the result like a pull request from a careful colleague: read it, then run your own tests. A [check in `.cha/context.json`](user-guide.md#telling-cha-about-your-app) that touches a real part of your app makes the result stronger.

Fewer reported vulnerabilities also does not mean no risk. Scanners only know published problems, and CHA does not fix your own code or your app's dependencies.

## Where AI fits

Nowhere, unless you turn it on. Then it can do two things in Deep harden: suggest a Dockerfile when CHA has no distroless or hardened option of its own, and repair a candidate that failed. It gets at most three candidates and ten steps.

The AI only proposes text. CHA checks it against strict rules, then builds, runs and scans it like every other candidate. See the [security model](security-model.md#ai).
