# Getting started

[← Back to the README](../README.md)

## What you need

| For | You need |
|---|---|
| Quick harden | VS Code 1.90 or newer |
| Deep harden | VS Code, plus Docker installed and running, and a few GB of free disk space |
| Building CHA yourself | Node.js 22 or newer, and Git |

CHA's tests pass on Windows and Linux. macOS should work but has not been tested.

## Install

CHA is not on the VS Code Marketplace yet.

### From a release

1. Download `cha.vsix` from the [latest release](https://github.com/naveengatla/container-hardening-advisor/releases/latest).
2. Run `code --install-extension cha.vsix`, or in VS Code open **Extensions**, the **…** menu, then **Install from VSIX…**.
3. Run **Developer: Reload Window** from the Command Palette.

### From source

```bash
git clone https://github.com/naveengatla/container-hardening-advisor.git
cd container-hardening-advisor
npm ci
npm run build
npm run package -w cha-vscode
code --install-extension packages/vscode-extension/cha.vsix --force
```

## Your first Quick harden

Use your own project, or open the [samples/](../samples/) folder from this repository.

1. Click the **shield icon** in the activity bar. CHA lists every Dockerfile in the folder with its score.
2. Hover a Dockerfile and click the **light bulb**. After a few seconds you see a diff.
3. Read it. Then accept or reject everything at once, or decide one recommendation at a time in the sidebar.
4. If you accepted, build your image as usual and check your app.

Quick harden uses rules and does **not** build anything. To have CHA test the proposal, click **Check it** instead.

## Your first Deep harden

1. Start Docker.
2. Hover the Dockerfile in the sidebar and click the **flask**.
3. CHA asks for a health path, such as `/healthz`. Enter one if your app has it, or leave it empty.
4. Wait. Most runs take 2 to 10 minutes. The first one is slower because it downloads images and scanner data. You can cancel at any time.
5. Read the report, look at the diff, and accept or reject it.

If the report says **Behavior NOT verified**, CHA could not see your app working, so check that version yourself. The most common cause is a missing environment variable: [here is how to fix it](user-guide.md#apps-that-need-environment-variables).

## Next

- [User guide](user-guide.md): every feature and setting
- [How it works](how-it-works.md): what CHA does in those minutes
- [FAQ and troubleshooting](faq.md): if something went wrong
