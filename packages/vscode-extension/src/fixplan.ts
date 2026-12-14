/** What the editor shows and fixes for one Dockerfile: diagnostics and the pin fix on click. Pure: no vscode import. */
import * as path from 'path';
import { resolveLineFixes } from '@cha/core';
import type { Change, Decision, LineFix } from '@cha/core';

/** The workspace folder a file is in (the innermost, as VS Code's getWorkspaceFolder), else the file's own folder; and the path relative to it. */
export function ownRoot(file: string, folders: string[]): { root: string; rel: string } {
  const inside = (f: string) => { const r = path.relative(f, file); return !!r && r.split(path.sep)[0] !== '..' && !path.isAbsolute(r); };
  const root = folders.filter(inside).sort((a, b) => b.length - a.length)[0] ?? path.dirname(file);
  return { root, rel: path.relative(root, file).split(path.sep).join('/') };
}

export interface Finding { line: number; endLine: number; severity: 'warning' | 'info' | 'hint'; message: string; kind: 'line' | 'structural' | 'suggestion'; change: Change }

/**
 * The editor's change list: every line fix of the original (`lineFixes`, digest pins included, waiting for a lookup) then
 * offline Quick's other changes. Offline Quick reports an unpinned FROM as a "Pin … by digest" suggestion; the pin line fix replaces it.
 * A change the developer rejected is left out (no squiggle, no code action).
 */
export function editorChanges(lineFixes: Change[], fastChanges: Change[], decided: Record<string, Decision> = {}): Change[] {
  const pins = new Set(lineFixes.filter(c => c.fix?.lookup).map(c => c.title));
  return [...lineFixes, ...fastChanges.filter(c => !c.fix && !(c.rule === 'pin-base' && pins.has(c.title)))].filter(c => !c.key || decided[c.key] !== 'rejected');
}

/**
 * Line fixes on a Dockerfile with a decisions record. A rebuild uses the record's pins only, so each digest it lacks is looked up first and
 * stored (`storePins`). A pin whose lookup fails is neither written nor decided. Returns the fixes decided and the images that could not be
 * looked up; null when `decide` refused (nothing written).
 */
export async function decideLineFixes(fixes: Change[], stored: Record<string, string>, resolve: (ref: string) => Promise<string | null>,
  storePins: (pins: Record<string, string>) => void, decide: (keys: string[]) => Promise<boolean>): Promise<{ written: Change[]; failed: string[] } | null> {
  const pins: Record<string, string> = {}, failed = new Set<string>();
  for (const ref of new Set(fixes.flatMap(c => c.fix?.lookup && !stored[c.fix.lookup] ? [c.fix.lookup] : []))) {
    const d = await resolve(ref);
    if (d) pins[ref] = d; else failed.add(ref);
  }
  if (Object.keys(pins).length) storePins(pins);
  const written = fixes.filter(c => !c.fix?.lookup || !failed.has(c.fix.lookup));
  const keys = [...new Set(written.flatMap(c => c.key ? [c.key] : []))];
  if (keys.length && !await decide(keys)) return null;
  return { written, failed: [...failed] };
}

/** The changes a Quick proposal shows and its Accept / Reject decides: every applied change, minus the ones already rejected. */
export function proposalKeys(changes: Change[], decided: Record<string, Decision> = {}): string[] {
  return [...new Set(changes.filter(c => c.applied && c.key && decided[c.key] !== 'rejected').map(c => c.key!))];
}

/** One diagnostic per change: line fixes at their lines, structural changes at the final FROM, suggestions at the line they name or the FROM. */
export function diagnosticsFor(changes: Change[], finalFromLine: number): Finding[] {
  return changes.map(change => {
    const message = `CHA: ${change.title} — ${change.reason}`;
    if (change.fix) {
      // An insertion (endLine < line) is shown on the line it goes after.
      const at = Math.max(0, Math.min(change.fix.line, change.fix.endLine));
      return { line: at, endLine: Math.max(at, change.fix.endLine), severity: 'warning', message, kind: 'line', change };
    }
    if (change.applied) return { line: finalFromLine, endLine: finalFromLine, severity: 'info', message, kind: 'structural', change };
    const named = /\bline (\d+)\b/.exec(change.title);
    const at = named ? +named[1] - 1 : finalFromLine;
    return { line: at, endLine: at, severity: 'hint', message, kind: 'suggestion', change };
  });
}

/** The edit a clicked line fix makes; a digest pin looks its digest up first and, when that fails, changes nothing. */
export async function clickedFix(change: Change, resolve: (ref: string) => Promise<string | null>): Promise<{ fix: LineFix } | { error: string }> {
  const [done] = await resolveLineFixes([change], resolve);
  return done?.fix ? { fix: done.fix } : { error: `CHA: could not look up ${change.fix?.lookup}; nothing changed` };
}

/** The smallest single replacement (character offsets in `before`) that turns `before` into `after`. */
export function minimalEdit(before: string, after: string): { start: number; end: number; text: string } {
  let start = 0, tail = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  while (tail < before.length - start && tail < after.length - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { start, end: before.length - tail, text: after.slice(start, after.length - tail) };
}
