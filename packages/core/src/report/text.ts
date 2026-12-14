import type { UnderstandResult } from '../understand';
import type { Finding, Severity } from '../understand/scan';
import type { ThoroughResult } from '../thorough';

const ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'negligible', 'unknown'];

export function countBySeverity(findings: Finding[]): string {
  if (findings.length === 0) return 'none';
  // One CVE in curl, libcurl4 and libcurl3-gnutls is one vulnerability, not three: count unique IDs.
  const unique = (s: Severity) => new Set(findings.filter(f => f.severity === s).map(f => f.id)).size;
  const parts = ORDER.map(s => [s, unique(s)] as const).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`);
  const total = new Set(findings.map(f => f.id)).size;
  const fixable = new Set(findings.filter(f => f.fixedIn.length > 0).map(f => f.id)).size;
  return `${parts.join(', ')} (${total < findings.length ? `${findings.length} package matches, ` : ''}${fixable} fixable)`;
}

/** Decimal megabytes, the unit docker image ls uses. */
export const mb = (b?: number) => (b === undefined ? '?' : `${Math.round(b / 1_000_000)} MB`);

const ch = (f: Finding[]) => ['critical', 'high'].map(s => new Set(f.filter(x => x.severity === s).map(x => x.id)).size).join('/');

/** Short Thorough result for chat and the terminal: the verdict, the before/after numbers and every candidate. */
export function summarizeThorough(r: ThoroughResult): string {
  const w = r.winner, o = r.original;
  const lines = [r.message];
  if (w) lines.push(`Size: ${mb(o.sizeBytes)} → ${mb(w.sizeBytes)}`, `Critical/high: ${ch(o.findings)} → ${ch(w.findings ?? [])}`, `Runs as: ${r.understand.image.user} → ${w.user || '?'}`);
  if (w && !r.behaviorVerified) lines.push('Behavior NOT verified: the original did not start here. Test before use.');
  const ic = r.imageChecks;
  if (ic?.original) {
    const n = (k: 'setuid' | 'worldWritable' | 'secrets' | 'caches' | 'large') => `${ic.original![k].length}${ic.winner ? ` → ${ic.winner[k].length}` : ''}`;
    lines.push(`Image checks${ic.winner ? ' (original → recommended)' : ''}: setuid ${n('setuid')}, world-writable ${n('worldWritable')}, secret-looking files ${n('secrets')}, caches ${n('caches')}, files over 100 MB ${n('large')}`);
  }
  // secrets are worth a line here, not only in the report.
  const secrets = [...new Set(r.candidates.flatMap(c => (c.changes ?? []).filter(x => x.rule === 'secrets').map(x => x.title)))];
  if (secrets.length) lines.push(`Secrets: ${secrets.join('; ')}. Pass them at run time or with RUN --mount=type=secret; they stay in the image history otherwise.`);
  const shipped = w?.findings ? new Set(w.findings.map(f => f.pkg)) : null;
  const fixes = new Set(r.understand.findings.app.filter(f => f.fixedIn.length && (!shipped || shipped.has(f.pkg))).map(f => f.pkg)).size;
  if (fixes) lines.push(`App dependencies to upgrade: ${fixes} (fix list at the top of the report)`);
  for (const n of r.notes) lines.push(`Note: ${n}`);
  lines.push('Candidates:', ...r.candidates.map(c => `  ${c === w ? '*' : c.accepted ? '+' : '-'} ${c.name}: ${c.accepted ? 'ok' : c.rejectedBecause ?? 'not tried'}`));
  lines.push(`Report: ${r.workDir}/report.md`);
  return lines.join('\n');
}

export function summarizeUnderstand(u: UnderstandResult): string {
  const i = u.image;
  const os = u.packages.filter(p => ['deb', 'apk', 'rpm', 'alpm'].includes(p.type)).length;
  const lines = [
    `Image: ${i.ref} (${i.os}/${i.arch}, ${mb(i.sizeBytes)}, ${i.layers} layers)`,
    `Base image: ${u.finalBase ?? (u.dockerfile ? 'built from an earlier stage' : 'unknown (the image does not name its base)')}`,
    `Workload: ${u.profile ? `${u.profile.title} (${u.profile.stance})` : 'not recognised — CHA will only patch and harden, not remove anything'}`,
    `Looks like: ${u.kind === 'service' ? `a service listening on port${i.ports.length > 1 ? 's' : ''} ${i.ports.join(', ')}` : `a job or command-line tool${i.ports.length ? '' : ' (no ports exposed)'}`}`,
    `Runs as: ${i.user}`,
    `Packages: ${u.packages.length} (${os} operating-system, ${u.packages.length - os} language and other)`,
    `Image vulnerabilities: ${countBySeverity(u.findings.os)}`,
    `App dependency vulnerabilities: ${countBySeverity(u.findings.app)}${u.findings.app.length ? ' — reported only; CHA does not change your dependencies' : ''}`,
  ];
  if (u.warnings.length) lines.push('', 'Warnings:', ...u.warnings.map(w => `  - ${w}`));
  return lines.join('\n');
}
