# Background and comparison

[← Back to the README](../README.md)

## Why CHA exists

Teams are asked to ship small, patched, non-root images. The advice is public and well known, but applying it is slow:

1. A scanner reports a few hundred vulnerabilities, most of them in packages the app never uses.
2. Someone has to work out which base image to use, how to split the build and what is safe to delete.
3. Nobody is sure that the smaller image still works, so the change waits.

CHA puts those steps in the editor. It proposes the change, tests it when you ask, and leaves the decision to the person who owns the Dockerfile.

## How it compares

These are good tools that solve different parts of the problem. Facts checked on 2026-12-13; please [open an issue](https://github.com/naveengatla/container-hardening-advisor/issues) if something is wrong or out of date.

| Tool | What it does | Compared with CHA |
|---|---|---|
| **Scanners**, such as [Grype](https://github.com/anchore/grype) and [Trivy](https://github.com/aquasecurity/trivy) | List known vulnerabilities in an image | CHA uses Grype for this, then writes and tests a Dockerfile with fewer of them |
| [**hadolint**](https://github.com/hadolint/hadolint) | Checks a Dockerfile against best-practice rules, including its shell commands | CHA has fewer lint rules, but rewrites the Dockerfile and can test the result |
| [**MinT**](https://github.com/mintoolkit/mint) (formerly DockerSlim) | Watches an app run and makes a smaller image from what it used | CHA changes the Dockerfile, so every later build is smaller too, and you can review why |
| [**Copacetic**](https://project-copacetic.github.io/copacetic/website/) | Patches system packages in an existing image without a rebuild | Copacetic is for images you cannot rebuild. CHA is for those you can |
| [**Docker Hardened Images**](https://docs.docker.com/dhi/) | Minimal base images maintained by Docker. Docker's assistant, Gordon, can [migrate a Dockerfile](https://docs.docker.com/dhi/migration/migrate-with-ai/) to them | CHA can try them too, and compares them with distroless and slim images against your original |

## What is different about CHA

- **It changes the source, not only the image.** The result is a normal Dockerfile with no dependency on CHA.
- **It compares behaviour.** A version that stops answering where the original answered is rejected, however small it is.
- **It says what it does not know.** Quick results are marked as not tested, and Deep results say when behaviour could not be verified.
- **It works without AI.** AI is an optional helper, and its work goes through the same checks.

## When another tool is the better choice

- You need a gate in CI today: use a scanner or a linter. CHA's command line works, but CHA is made for the editor.
- You cannot rebuild the image, for example because a vendor supplies it: look at Copacetic.
- You want the smallest possible image and accept that unused files disappear: look at MinT.
- You need guaranteed patch times or support contracts: look at commercial hardened images.
