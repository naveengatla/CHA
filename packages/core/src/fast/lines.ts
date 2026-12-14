import type { Change, FastInput } from './index';
import type { Instruction, Stage } from '../understand/dockerfile';
import { repoName } from '../knowledge/profiles';
import { distroOf, isKubeflow, Distro } from './distro';
import { parseImageRef } from './versions';

export interface LineFix { line: number; endLine: number; text: string; /** image ref to resolve; text contains "@{digest}" to fill */ lookup?: string }
type Resolve = (ref: string) => Promise<string | null>;
interface Step { rule: string; title: string; reason: string }

/**
 * A change's decision key: rule, stage role, then `:<subject>` (the image repo for pins, the sorted names for secrets).
 * The role is `@build` or `@runtime` only when the ORIGINAL Dockerfile has more than one stage: the last stage (and whole-file
 * changes) is `@runtime`, the others `@build`. A single-stage original gets no role, whether fast() splits it or hardens it in
 * place, so the same change keeps its key on both paths.
 */
export const changeKey = (rule: string, role: string, subject = '') => rule + role + (subject ? ':' + subject : '');
export const stageRole = (stages: Stage[], s: Stage) => stages.length < 2 ? '' : s === stages[stages.length - 1] ? '@runtime' : '@build';

/**
 * Runs `fn` on `t` with quoted strings and continuation comment lines swapped for opaque tokens, then puts them back,
 * so rewrites never touch quoted text and `&&` inside quotes is not a command separator.
 */
function outsideQuotes(t: string, fn: (t: string) => string): string {
  const saved: string[] = [];
  const masked = t.replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'|^[ \t]*#.*$/gm, m => `\u0000${saved.push(m) - 1}\u0000`);
  return fn(masked).replace(/\u0000(\d+)\u0000/g, (_, n) => saved[+n]);
}

const append = (t: string, cmd: string) => t.replace(/\s*$/, ` && ${cmd}`);

/** `keepLists`: a later RUN of the stage installs without its own apt-get update, so it still needs these lists. */
function cleanMasked(text: string, keepLists = false): string {
  let t = text.replace(/apt-get install(?![^&;|]*--no-install-recommends)/g, 'apt-get install --no-install-recommends');
  t = t.replace(/apt-get install --no-install-recommends(\s+)-y/g, 'apt-get install$1-y --no-install-recommends');
  if (!keepLists && /apt-get install/.test(t) && !/rm -rf \/var\/lib\/apt\/lists/.test(t)) t = append(t, 'rm -rf /var/lib/apt/lists/*');
  return t.replace(/pip3? install(?![^&;|]*--no-cache-dir)/g, m => m + ' --no-cache-dir');
}

/** Cache cleanup inside one RUN: --no-install-recommends, apt lists removal, pip --no-cache-dir. Quoted text is left alone. */
export const cleanRun = (text: string) => outsideQuotes(text, cleanMasked);

const YES = /(^|\s)(-[a-zA-Z]*y[a-zA-Z]*|-qq+|--yes|--assume-?yes|--no-confirm|-n|--non-interactive)(?=\s|$)/;
const PM_INSTALL = /\b(apt-get|dnf|yum|microdnf|zypper)((?:\s+-[\w=-]+)*)\s+(install|in)\b([^&;|]*)/g;
const installs = (t: string, pm: string) => new RegExp(`\\b${pm}(?:\\s+-\\S+)*\\s+(?:install${pm === 'zypper' ? '|in' : ''})\\b`).test(t);

/** RUN rewrites, applied in order on the masked text; each that changes it is one step of the line's fix. */
const stripSudoCalls = (t: string) => t.replace(/((?:^\s*RUN\s+(?:--\S+\s+)*|&&|\|\||;)(?:\s|\\\n)*)sudo\s+(?=[^-\s])/gi, '$1');
/** Takes sudo out of package install lists; kept when it is the only package (an install of nothing fails, e.g. apk add). */
function dropSudoPackage(t: string): string {
  const y = t.replace(/\b(?:(?:apt-get|apt|dnf|yum|microdnf|zypper)(?:\s+-\S+)*\s+install|apk add)\b[^&;|]*/g, seg => {
    const r = seg.replace(/(\s)sudo(?:[ \t]+\\\n\s*|[ \t]+|(?=\n|$))/g, '$1');
    return r.split(/\s+/).slice(2).some(w => w && !w.startsWith('-') && w !== '\\' && w !== 'install') ? r : seg;
  });
  return y === t ? t : y.replace(/\s*\\\n\s*$|\s+$/, '');   // sudo was last: no dangling continuation
}

const RUN_RULES: (Step & { fn: (t: string, keepLists: boolean, dropSudo: boolean) => string })[] = [
  { rule: 'no-sudo', title: 'Drop sudo: the build already runs as root', reason: 'sudo is not needed while the stage runs as root, and it should not be installed in an image.',
    fn: stripSudoCalls },
  { rule: 'no-sudo', title: 'Do not install sudo in the image that ships', reason: 'sudo is a way back to root for a break-in, and the setuid strip makes it useless anyway.',
    fn: (t, _k, dropSudo) => dropSudo ? dropSudoPackage(t) : t },
  { rule: 'apt-get', title: 'Use apt-get instead of apt', reason: 'apt is meant for people at a terminal and warns that its interface is unstable in scripts.',
    fn: t => t.replace(/\bapt (install|update)\b/g, 'apt-get $1') },
  { rule: 'assume-yes', title: 'Add -y to the package install', reason: 'Without -y the install waits for an answer and the build fails.',
    fn: t => t.replace(PM_INSTALL, (m, pm, flags, verb, rest) => (verb === 'in' && pm !== 'zypper') || YES.test(flags) || YES.test(rest) ? m : `${pm}${flags} ${verb} -y${rest}`) },
  { rule: 'cache-cleanup', title: 'Leave package caches out of the image', reason: 'Smaller image; nothing the app uses.', fn: (t, keepLists) => cleanMasked(t, keepLists) },
  { rule: 'apk-no-cache', title: 'Use apk add --no-cache', reason: 'Keeps the apk index out of the image, so a separate apk update is not needed.',
    fn: t => /\bapk add\b/.test(t) ? t.replace(/\bapk add\b(?![^&;|]*--no-cache)/g, 'apk add --no-cache').replace(/\bapk update\s*&&\s*(?:\\\n\s*)?(?=apk add\b)/g, '') : t },
  { rule: 'pm-clean', title: 'Clean the package manager cache after installing', reason: 'dnf, yum and microdnf leave their metadata and package cache in the layer.',
    fn: t => ['dnf', 'yum', 'microdnf'].reduce((x, pm) => installs(x, pm) && !new RegExp(`\\b${pm}(?:\\s+-\\S+)*\\s+clean\\s+all\\b`).test(x) ? append(x, `${pm} clean all`) : x, t) },
  { rule: 'zypper-clean', title: 'Clean the zypper cache after installing', reason: 'zypper leaves its package cache in the layer.',
    fn: t => installs(t, 'zypper') && !/\bzypper(?:\s+-\S+)*\s+(?:clean|cc)\b/.test(t) ? append(t, 'zypper clean -a') : t },
  { rule: 'go-trimpath', title: 'Build Go with -trimpath', reason: 'Keeps the build machine\'s file paths out of the binary and makes builds repeatable.',
    fn: t => t.replace(/\bgo build\b(?![^&;|]*\s-trimpath\b)/g, 'go build -trimpath') },
  { rule: 'useradd-no-log-init', title: 'Add -l to useradd', reason: 'Without -l, useradd writes a huge sparse lastlog file for a large UID, bloating the layer.',
    fn: t => t.replace(/\buseradd\b(?![^&;|]*(?:\s-[a-zA-Z]*l[a-zA-Z]*\b|--no-log-init))/g, 'useradd -l') },
];

// ADD sources that do more than copy: downloads, git, and archives (ADD extracts them).
const ADD_ONLY = /:\/\/|^git@|\.git$|\.(tar(\.\w+)?|tgz|tbz2?|txz|gz|bz2|xz|zst|zip)$|\$/i;
const ROOT_RUN = new Set<Distro['family']>(['debian', 'ubuntu', 'alpine', 'ubi', 'ubi-minimal', 'ubi-micro', 'al2023', 'al2023-minimal', 'wolfi-dev']);
const isRoot =(u: string) => /^(root|0)(:|$)/.test(u.trim());
const APT_INSTALL = /\bapt(?:-get)?(?:\s+-\S+)*\s+install\b/, APT_UPDATE = /\bapt(?:-get)?(?:\s+-\S+)*\s+update\b/;

/**
 * Line fixes on the original text: each Change replaces lines `fix.line`..`fix.endLine` (0-based) with `fix.text`
 * ("" deletes them; `endLine === line - 1` inserts `text` before `line`). Several rules on one instruction merge into one Change.
 */
export function lineFixes(input: FastInput): Change[] {
  const lines = input.dockerfileText.split(/\r?\n/);
  const stages = input.dockerfile.stages, final = stages[stages.length - 1], out: Change[] = [];
  for (const s of stages) {
    const role = stageRole(stages, s);
    const last = new Map<string, Instruction>();
    for (const i of s.instructions) if (['CMD', 'ENTRYPOINT', 'HEALTHCHECK'].includes(i.keyword)) last.set(i.keyword, i);
    // sudo is only dropped where the base is known to start as root (Kubeflow images start as jovyan).
    let nonRoot = s.fromStage || !ROOT_RUN.has(distroOf(s.baseResolved).family) || isKubeflow(s.baseResolved);
    // Indexes of RUNs that apt-get install without their own apt-get update (they rely on lists an earlier RUN fetched).
    const reliesOnLists = s.instructions.flatMap((i, n) => i.keyword === 'RUN' && APT_INSTALL.test(i.args) && !APT_UPDATE.test(i.args) ? [n] : []);
    // The sudo package goes only from the shipped stage, and only when no sudo is left in it once both sudo rules have run
    // (decided on the fixed text, so a second pass finds nothing more to do).
    let asUser = nonRoot;
    const dropSudo = s === final && !s.instructions.some(i => {
      const t = lines.slice(i.line, i.endLine + 1).join('\n');
      const left = i.keyword === 'RUN' && !asUser && !i.args.startsWith('[') && !i.args.includes('<<') ? outsideQuotes(t, x => dropSudoPackage(stripSudoCalls(x))) : t;
      if (i.keyword === 'USER' && !isRoot(i.args)) asUser = true;
      return /\bsudo\b/.test(left);
    });
    for (const [n, i] of s.instructions.entries()) {
      const keepLists = reliesOnLists.some(m => m > n);
      const orig = lines.slice(i.line, i.endLine + 1).join('\n'), steps: Step[] = [];
      let text = orig, lookup: string | undefined;
      const step = (r: Step, next: string) => { if (next !== text) { steps.push(r); text = next; } };
      if (i.keyword === 'RUN' && !i.args.startsWith('[') && !i.args.includes('<<'))
        text = outsideQuotes(orig, t => RUN_RULES.reduce((x, r) => {
          if (r.rule === 'no-sudo' && nonRoot) return x;
          const y = r.fn(x, keepLists, dropSudo);
          if (y !== x) steps.push(r);
          return y;
        }, t));
      else if (last.has(i.keyword) && last.get(i.keyword) !== i)
        step({ rule: 'duplicate-start', title: `Remove the earlier ${i.keyword}`, reason: `Only the last ${i.keyword} of a stage takes effect; the earlier one only misleads readers.` }, '');
      else if (i.keyword === 'MAINTAINER')
        step({ rule: 'maintainer-label', title: 'Replace MAINTAINER with a label', reason: 'MAINTAINER is deprecated; the OCI authors label carries the same information.' },
          `LABEL org.opencontainers.image.authors=${JSON.stringify(i.args)}`);
      else if (i.keyword === 'ADD') {
        const words = i.args.startsWith('[') ? null : i.args.split(/\s+/);
        if (words && !words.some(w => w.startsWith('--checksum') || w.startsWith('--keep-git-dir')) && !words.filter(w => !w.startsWith('--')).slice(0, -1).some(w => ADD_ONLY.test(w)))
          step({ rule: 'add-to-copy', title: 'Use COPY instead of ADD for local files', reason: 'ADD also downloads URLs and unpacks archives; COPY only copies, so nothing unexpected happens.' },
            text.replace(/^(\s*)ADD\b/i, '$1COPY'));
      } else if (i.keyword === 'FROM') {
        // A FROM with a build arg is never pinned: a digest would silently override --build-arg.
        // Untagged or latest: Quick's pin() asks to choose a version instead, so no digest pin here either.
        const tag = parseImageRef(s.baseResolved).tag;
        if (!s.fromStage && !s.unresolved && s.base.toLowerCase() !== 'scratch' && !s.base.includes('@') && !s.base.includes('$') && tag && tag !== 'latest') {
          step({ rule: 'pin-base', title: `Pin ${s.base} by digest`, reason: 'Pinned so builds are repeatable. Update the digest regularly to get patches.' }, text.replace(s.base, `${s.base}@{digest}`));
          lookup = s.baseResolved;
        }
        // Its own insertion after the FROM, so it never depends on the pin's digest lookup.
        if (s === final && !s.fromStage && repoName(s.baseResolved) === 'python' && !s.instructions.some(x => x.keyword === 'ENV' && /\bPYTHON(DONTWRITEBYTECODE|UNBUFFERED)\b/.test(x.args)))
          out.push({ rule: 'python-env', title: 'Set PYTHONDONTWRITEBYTECODE and PYTHONUNBUFFERED', reason: 'No .pyc files written at runtime, and logs reach docker logs at once instead of sitting in a buffer.',
            tested: false, applied: true, key: changeKey('python-env', role), fix: { line: i.endLine + 1, endLine: i.endLine, text: 'ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1' } });
      }
      if (i.keyword === 'USER' && !isRoot(i.args)) nonRoot = true;
      if (!steps.length) continue;
      out.push({ rule: steps[0].rule, title: steps.map(x => x.title).join('; '), reason: steps.map(x => x.reason).join(' '), tested: false, applied: true,
        key: changeKey(steps[0].rule, role, steps[0].rule === 'pin-base' ? parseImageRef(s.baseResolved).repo : ''),
        fix: { line: i.line, endLine: i.endLine, text, ...(lookup ? { lookup } : {}) } });
    }
  }
  return out;
}

/** Applies line fixes bottom-up, keeping the file's line endings. Fixes still waiting for a digest (`lookup`) are skipped. */
export function applyLineFixes(text: string, fixes: Change[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n', lines = text.split(/\r?\n/);
  // Bottom-up; at the same line a replacement goes before an insertion, so the insertion lands above it untouched.
  for (const f of fixes.map(c => c.fix!).filter(f => f && !f.lookup).sort((a, b) => b.line - a.line || b.endLine - a.endLine))
    lines.splice(f.line, f.endLine - f.line + 1, ...(f.text === '' ? [] : f.text.split('\n')));
  return lines.join(eol);
}

/** Fills each pin's digest (one lookup per distinct image); a fix whose lookup fails is dropped. */
export async function resolveLineFixes(fixes: Change[], resolve: Resolve): Promise<Change[]> {
  const seen = new Map<string, Promise<string | null>>();
  const out: Change[] = [];
  for (const c of fixes) {
    const ref = c.fix?.lookup;
    if (!ref) { out.push(c); continue; }
    if (!seen.has(ref)) seen.set(ref, resolve(ref));
    const digest = await seen.get(ref)!;
    if (digest) out.push({ ...c, fix: { line: c.fix!.line, endLine: c.fix!.endLine, text: c.fix!.text.replace('@{digest}', `@${digest}`) } });
  }
  return out;
}
