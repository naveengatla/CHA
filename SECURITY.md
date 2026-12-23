# Security policy

## Report a vulnerability

Please **do not open a public issue**. Use GitHub's private form instead:

**[Report a vulnerability](https://github.com/naveengatla/container-hardening-advisor/security/advisories/new)**

Only you and the maintainer can see it. Please include:

- what an attacker could do
- the steps to reproduce it, ideally with a small Dockerfile
- your CHA version, operating system and Docker version

Remove real secrets and private names from anything you attach.

## What happens next

CHA is maintained by one person in their spare time, so these are goals, not guarantees:

- a first reply within 7 days
- an assessment within 14 days
- a fix as soon as possible, depending on how serious it is

You will be credited in the release notes if you want to be. Please give the maintainer a chance to release a fix before you publish details.

## Supported versions

Only the latest release gets security fixes.

## What counts

Examples of what we want to know about:

- a project or Dockerfile that makes CHA run something on your computer just by being opened, or during Quick harden
- an AI answer or chat request that gets past CHA's checks
- secrets sent to an AI provider or shown in a chat when CHA says they are hidden
- a way to plant an accepted decision or a fake report that CHA trusts
- CHA deleting something it did not create

These are not CHA vulnerabilities:

- **A Dockerfile you chose to build runs its own `RUN` commands.** That is how `docker build` works. See the [security model](docs/security-model.md#building-is-running).
- **Vulnerabilities in your image or base image.** Report those to whoever maintains them.
- **A scanner result you disagree with.** That is a normal [bug report](https://github.com/naveengatla/container-hardening-advisor/issues/new?template=bug_report.yml).
