import type { ThoroughResult } from '../thorough';
import type { Finding } from '../understand/scan';
import type { ImageChecks } from '../thorough/imagefiles';
import { runtimeSnippet } from '../fast/runtime';
import { countBySeverity, mb, summarizeUnderstand } from './text';

// Text from the image, the build, the container or the model is untrusted: the preview must not turn it into HTML, links or code.
/** Untrusted text as plain markdown. */
const esc = (s: string) => s.replace(/[\\`<>[\]]/g, '\\$&');
const longest = (s: string) => Math.max(0, ...[...s.matchAll(/`+/g)].map(m => m[0].length));
/** A fenced block its content cannot close: the fence is longer than any backtick run inside. */
const fence = (s: string, lang = '') => { const f = '`'.repeat(Math.max(3, longest(s) + 1)); return `${f}${lang}\n${s}\n${f}`; };
/** An inline code span its content cannot close. */
const code = (s: string) => { const f = '`'.repeat(longest(s) + 1), pad = /^`|`$/.test(s) ? ' ' : ''; return `${f}${pad}${s}${pad}${f}`; };

const newer = (a: string, b: string) => {
  const x = a.split(/[.\-+]/).map(n => parseInt(n, 10) || 0), y = b.split(/[.\-+]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** Rule G: "upgrade X from v to w", one line per package, w fixing every listed vulnerability. Never applied. */
export function fixList(app: Finding[]): string[] {
  // One line per package (two vulnerable versions of the same package are one upgrade).
  const by = new Map<string, { pkg: string; versions: Set<string>; to: string; ids: Set<string> }>();
  for (const f of app.filter(f => f.fixedIn.length)) {
    const e = by.get(f.pkg) ?? { pkg: f.pkg, versions: new Set<string>(), to: f.fixedIn[0], ids: new Set<string>() };
    if (newer(f.fixedIn[0], e.to)) e.to = f.fixedIn[0];
    e.versions.add(f.version);
    e.ids.add(f.id);
    by.set(f.pkg, e);
  }
  return [...by.values()].map(e => {
    const ids = [...e.ids];
    return esc(`- upgrade ${e.pkg} from ${[...e.versions].join(', ')} to ${e.to} (fixes ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ` and ${ids.length - 5} more` : ''})`);
  });
}

const CHECKS: [string, keyof ImageChecks][] = [['Setuid/setgid programs', 'setuid'], ['World-writable folders', 'worldWritable'],
  ['Secret-looking files (by name only)', 'secrets'], ['Package caches left behind', 'caches'], ['Files over 100 MB', 'large']];

function imageChecks(r: ThoroughResult): string[] {
  const o = r.imageChecks?.original, w = r.imageChecks?.winner;
  if (!o) return [];
  const out = ['## Image checks', '', w ? '| Check | Original | Recommended |' : '| Check | Original |', w ? '|---|---|---|' : '|---|---|'];
  for (const [title, k] of CHECKS) out.push(`| ${title} | ${o[k].length} |${w ? ` ${w[k].length} |` : ''}`);
  out.push('');
  const list = (c: ImageChecks, k: keyof ImageChecks) => (c[k] as (string | { path: string; bytes: number })[])
    .map(x => (typeof x === 'string' ? x : `${x.path} (${mb(x.bytes)})`));
  for (const [who, c] of [['Original', o], ['Recommended', w]] as const) {
    if (!c) continue;
    for (const [title, k] of CHECKS) {
      const items = list(c, k);
      if (items.length) out.push(`- ${who}, ${title.toLowerCase()}: ${items.slice(0, 10).map(code).join(', ')}${items.length > 10 ? ` and ${items.length - 10} more` : ''}`);
    }
  }
  out.push('', 'Setuid bits and package caches are removed by CHA\'s rules where the runtime has a shell; secrets must leave the image (pass them at run time).', '');
  return out;
}

/** The evidence report: what was measured, and just as plainly, what was not. */
export function renderReport(r: ThoroughResult): string {
  const u = r.understand, o = r.original, w = r.winner;
  const out: string[] = ['# CHA Deep harden report', '', `Project: \`${u.dockerfilePath ?? u.image.ref}\`  `, `Workload: ${u.profile ? u.profile.title : 'not recognised'}`, '', `**${r.message}**`, ''];
  for (const n of r.notes ?? []) out.push(`> ${esc(n)}`, '');
  if (r.purpose) out.push(`What this container seems to be for (AI guess): ${esc(r.purpose)}`, '');
  // with a recommendation, only what it still ships: build tools (Maven's own jars, say) never reach it.
  const shipped = w?.findings ? new Set(w.findings.map(f => f.pkg)) : null;
  const app = shipped ? u.findings.app.filter(f => shipped.has(f.pkg)) : u.findings.app;
  const fixes = fixList(app), buildOnly = new Set(u.findings.app.filter(f => f.fixedIn.length && !app.includes(f)).map(f => f.pkg));
  if (fixes.length) out.push('## Fix list for app dependencies', '', 'Upgrade these in your own dependency files (CHA never changes them):', '', ...fixes, '');
  if (buildOnly.size) out.push(`Not listed: ${esc([...buildOnly].join(', '))} — vulnerable only in the build stage (not in the recommended image).`, '');

  if (w) {
    out.push('## Before and after', '', '| | Original | Recommended |', '|---|---|---|',
      `| Image size | ${mb(o.sizeBytes)} | ${mb(w.sizeBytes)} |`,
      `| Vulnerabilities | ${countBySeverity(o.findings)} | ${countBySeverity(w.findings ?? [])} |`,
      `| Runs as | ${esc(u.image.user)} | ${esc(w.user || '?')} |`, '',
      `The recommended image is kept as \`${w.image}\` so you can try it (\`docker run ${w.image}\`). Remove it when done: \`docker image rm ${w.image}\`.`, '');
    if (!r.behaviorVerified) out.push('> **Behavior not verified.** The original image did not start here, so CHA could not compare behavior. The candidate built and was scanned, but test it yourself before using it.', '');
  }

  out.push(...imageChecks(r));
  out.push('## Candidates tried', '', '| Candidate | Built | Behavior | Vulnerabilities | Size | Result |', '|---|---|---|---|---|---|');
  for (const c of r.candidates) {
    out.push(`| ${c.name} | ${c.built ? 'yes' : 'no'} | ${c.comparison ? c.comparison.verdict : '—'} | ${c.findings ? countBySeverity(c.findings) : '—'} | ${mb(c.sizeBytes)} | ${c.accepted ? (c === w ? '**recommended**' : 'acceptable') : c.rejectedBecause ?? 'not tried'} |`);
  }
  out.push('');
  for (const c of r.candidates) {
    if (c.buildError) out.push(`<details><summary>${c.name}: build error</summary>\n\n${fence(c.buildError)}\n</details>`, '');
    if (c.comparison?.notes.length) out.push(`- ${c.name}: ${esc(c.comparison.notes.join(' '))}`);
  }

  out.push('', '## What was checked', '',
    `- Each image ran ${u.image.ports.length ? `until its port${u.image.ports.length > 1 ? 's' : ''} answered (up to ${r.observedSeconds} seconds${o.behaviour.readySeconds !== undefined ? `; the original took ${o.behaviour.readySeconds} s` : ''}), then 5 seconds more` : `for about ${r.observedSeconds} seconds`}${r.lockedDown ? ' with all capabilities dropped, no privilege escalation, and memory/process limits' : ' (the original only started with the lock-down relaxed, so candidates ran the same way)'}, on a network with no outside access.`,
    `- Whether it started and kept running${u.image.ports.length ? `, whether port${u.image.ports.length > 1 ? 's' : ''} ${u.image.ports.join(', ')} answered` : ', and its exit code'}${r.healthPath ? `, and what \`${r.healthPath}\` returned` : ''}.`,
    ...(r.owner?.check ? [`- The owner's check: \`${r.owner.check.method} ${r.owner.check.path}\` expecting ${r.owner.check.expectStatus}${r.owner.check.expectText ? ` and the text "${esc(r.owner.check.expectText)}"` : ''}, sent from the probe container.`] : []),
    '- Known vulnerabilities in both images (Syft + Grype).',
    '- Files in the original and the recommended image (setuid programs, world-writable folders, secret-looking file names, caches, large files), read from `docker export` headers only.',
    `- Evidence in this folder: report.md, report.json, sbom-original.json${w ? ', Dockerfile.proposed and sbom-winner.json' : ' (no recommendation, so no Dockerfile.proposed or sbom-winner.json)'}.`, '',
    '## What was not checked', '',
    '- Your test suite, rarely used routes, scheduled jobs, and anything that needs outside network, a database or real secrets.',
    '- Whether a vulnerability is actually exploitable in your app.',
    `- Your app's own dependencies were not changed.${u.findings.app.length ? ' Their vulnerabilities are listed below for you to fix.' : ''}`, '');

  if (r.ai?.steps.length) {
    const short = (s: string) => { const one = s.replace(/\s+/g, ' ').trim(); return one.length > 160 ? one.slice(0, 160) + '…' : one; };
    out.push('## AI in this run', '', `Model: ${r.ai.model}  `, `Sent to the model: ${r.ai.sent.join(', ')}. Your source files are not sent as files. Build errors and container log lines can show parts of them, or of any file the app prints. Values from the env file are masked. CHA alone accepted or rejected each AI candidate.`, '');
    r.ai.tasks.forEach((t, k) => out.push(`<details><summary>Task ${k + 1}: ${short(t.goal).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</summary>\n\n${fence(t.goal, 'text')}\n\nStarting Dockerfile:\n\n${fence(t.dockerfile.trimEnd(), 'dockerfile')}\n</details>`, ''));
    out.push(...r.ai.steps.map(s => `${s.n}. ${code(s.tool)} (${s.seconds} s)${s.input && s.input !== '{}' ? ` ${esc(short(s.input))}` : ''} → ${esc(short(s.output))}`), '', 'Every task and step in full: `ai.log` in this folder.', '');
  }
  out.push('## What is inside', '', fence(summarizeUnderstand(u), 'text'), '');
  if (u.findings.app.length) {
    out.push('## App dependency vulnerabilities (reported only)', '', countBySeverity(u.findings.app), '');
    const worst = u.findings.app.filter(f => f.severity === 'critical' || f.severity === 'high');
    const seen = new Set<string>();
    for (const f of worst) {
      const key = `${f.id} ${f.pkg}`;
      if (seen.has(key) || seen.size >= 30) continue;
      seen.add(key);
      out.push(esc(`- ${f.id} (${f.severity}) in ${f.pkg} ${f.version}${f.fixedIn.length ? `, fixed in ${f.fixedIn.join(', ')}` : ', no fix yet'}`));
    }
    if (worst.length) out.push('');
  }
  if (w) {
    out.push('## Changes in the recommended Dockerfile', '', ...w.changes.map(c => `- ${c.applied ? '' : '(suggested, not applied) '}**${esc(c.title)}** — ${esc(c.reason)}`), '',
      '## Recommended Dockerfile', '', fence(w.proposed.trimEnd(), 'dockerfile'), '',
      '## Run it with these settings', '', ...(r.writesAppFolder ? [`The original wrote into its own folder (${r.appDir}) itself, so the root filesystem below is not read-only: move those writes to a separate folder first.`, ''] : []),
      fence(runtimeSnippet(w.proposed, { writable: r.writable, appDir: r.appDir, writesAppFolder: r.writesAppFolder, tested: r.writable !== undefined || !!r.writesAppFolder }), 'yaml'), '');
  }
  return out.join('\n');
}
