import { isDockerfile } from '@cha/core';
import type { DockerfileOverview, Status } from '@cha/core';

/**
 * Whether a file event should refresh the sidebar: a Dockerfile (named as findDockerfiles names them, not dockerfile.ts), a run summary,
 * a decision record or an MCP file. Never the files CHA writes inside its own runs (Dockerfile.original, candidates, Dockerfile.proposed).
 */
export function sidebarCares(fsPath: string): boolean {
  const f = fsPath.replace(/\\/g, '/');
  return /\/\.cha\/runs\/[^/]+\/understand\.json$/.test(f) || /\/\.cha\/decisions\/[^/]+\.json$/.test(f) || /(^|\/)(\.mcp\.json|\.vscode\/mcp\.json)$/.test(f) || userDockerfile(f);
}

/** A developer's Dockerfile (as findDockerfiles names them): not a source file like dockerfile.ts, not a file inside CHA's .cha folder. */
export function userDockerfile(fsPath: string): boolean {
  const parts = fsPath.replace(/\\/g, '/').split('/');
  return isDockerfile(parts[parts.length - 1]) && !parts.includes('.cha');
}

/** `fn` once, `ms` after the last of a burst of calls (a Deep run writes many files). */
export function debounce(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  return () => { clearTimeout(t); t = setTimeout(fn, ms); };
}

export interface Row { label: string; description: string; tooltip: string; level: 'ok' | 'warn' | 'error' | 'busy' }

const STATE: Record<string, string> = { '': '', accepted: ' (recommendation applied)', changed: ' (Dockerfile changed since)' };
const mb = (b: number) => `${Math.round(b / 1_000_000)} MB`;   // decimal, like docker image ls

/**
 * One sidebar row per Dockerfile: what it is, what is left to decide, and the last scan if there is one.
 * The icon follows the decisions only: green when nothing is undecided, red only when CHA cannot read the file.
 */
export function row(o: DockerfileOverview, running?: string, st?: Status): Row {
  if (running) { const d = `${running} running…`; return { label: o.dockerfile, description: d, tooltip: d, level: 'busy' }; }
  if (o.error) return { label: o.dockerfile, description: o.error, tooltip: o.error, level: 'error' };
  const s = o.lastScan;
  const todo = st ? (st.undecided ? `${st.undecided} to decide` : 'all decided') : o.fixes.length ? `${o.fixes.length} fix${o.fixes.length === 1 ? '' : 'es'}` : 'no fixes left';
  const score = st?.score ?? o.score;
  const description = [o.workload ?? 'unknown workload', todo, ...(score === undefined ? [] : [`score ${score}`]),
    s ? `${mb(s.sizeBytes)}, ${s.critical} critical, ${s.high} high${STATE[s.state ?? '']}` : 'not scanned'].join(' · ');
  // Everything decided: a critical left has no fix. A run on an older version of the Dockerfile says nothing about the file as it is now.
  const noFix = st?.green && s && s.state !== 'changed' && s.critical > 0 ? `\n${s.critical} critical with no fix available` : '';
  return { label: o.dockerfile, description, tooltip: description + noFix, level: st?.green ? 'ok' : 'warn' };
}

export function details(o: DockerfileOverview): string[] {
  const s = o.lastScan;
  return [
    `Workload: ${o.workload ?? 'not recognised (general rules only)'}`, `Base image: ${o.base ?? '?'}`, `Runs as: ${o.user}`,
    s ? `Last Deep harden: ${s.when.slice(0, 16).replace('T', ' ')}, ${mb(s.sizeBytes)}, ${s.critical} critical, ${s.high} high${STATE[s.state ?? '']}` : 'Last Deep harden: none yet (run Deep harden)',
  ];
}

export const NOT_VERIFIED = 'Changed after testing: not verified. Run Check it to test this version.';

export interface DecisionRow {
  label: string; description: string; tooltip: string; actions: ('accept' | 'reject')[];
  key?: string; deepPart?: boolean; /** A Deep run CHA cannot confirm it made: Accept shows the diff first. */ unproven?: boolean; /** Deep: the run this row stands for; Accept decides exactly that run. */ run?: string; command?: 'cha.acceptAll' | 'cha.rejectAll' | 'cha.checkIt';
}

/** The rows "Accept all" decides: not decided yet, and not Deep (it has its own row). */
export const openRows = (items: Status['items']) => items.filter(i => !i.decision && !i.partOfFile && !i.deepPart && i.key !== 'deep');

/** What Accept all / Reject all did, and what it leaves to the developer. */
export function decidedAllMessage(st: Status, dockerfile: string, decision: 'accepted' | 'rejected'): string {
  const advice = st.items.filter(i => i.decision === 'accepted' && !i.applied && !i.partOfFile);
  return [`CHA: ${decision} every open recommendation for ${dockerfile}.`,
    decision === 'accepted' && advice.length ? `CHA cannot make ${advice.length === 1 ? 'this one' : `these ${advice.length}`} for you: ${advice.map(i => i.title).join('; ')}.` : '',
    st.items.some(i => i.key === 'deep' && !i.decision) ? "Deep's recommendation is still open: decide it on its own row." : ''].filter(Boolean).join(' ');
}

const MARK = { accepted: '✔', rejected: '✘' };

/** One row per recommendation with the button that flips it, then the not-verified warning and "all remaining" shortcuts. */
export function decisionRows(st: Status): DecisionRow[] {
  const out: DecisionRow[] = [];
  for (const i of st.items) {
    // A change already in the developer's own version: nothing for CHA to apply or take out.
    const actions: DecisionRow['actions'] = i.partOfFile && !i.applied ? [] : i.decision === 'accepted' ? ['reject'] : i.decision === 'rejected' ? ['accept'] : ['accept', 'reject'];
    // Accepted advice changes no text: without the word, "✔ Move Node from 20 to 24" reads as done.
    // Not a digest pin: CHA looks the digest up and writes it when the row is accepted.
    const advice = !i.applied && !i.partOfFile && !/^Pin \S+ by digest$/.test(i.title) ? 'Advice: ' : '';
    out.push({ label: `${i.decision ? MARK[i.decision] : '○'} ${advice}${i.title}${i.partOfFile ? ' (now part of your file)' : ''}`, description: actions.map(a => a === 'accept' ? '[Accept]' : '[Reject]').join(' '),
      tooltip: i.reason, actions, key: i.key, ...(i.deepPart ? { deepPart: true } : {}), ...(i.unproven ? { unproven: true } : {}), ...(i.run ? { run: i.run } : {}) });
    if (i.key === 'deep' && i.decision === 'accepted' && st.notVerified) out.push({ label: NOT_VERIFIED, description: '', tooltip: NOT_VERIFIED, actions: [], command: 'cha.checkIt' });
  }
  if (openRows(st.items).length)
    out.push({ label: 'Accept all remaining', description: '', tooltip: 'Accept every recommendation not decided yet. Deep is decided on its own.', actions: [], command: 'cha.acceptAll' },
      { label: 'Reject all remaining', description: '', tooltip: 'Reject every recommendation not decided yet. Deep is decided on its own.', actions: [], command: 'cha.rejectAll' });
  return out;
}
