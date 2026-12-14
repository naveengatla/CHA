import type { Change } from './index';

const WEIGHT: Record<string, number> = { 'non-root': 20, 'multi-stage': 15, 'os-updates': 10, setuid: 5 };

/** 100 minus what Quick harden would still change; secrets and running as root count although CHA may not fix them. */
export function score(changes: Change[]): number {
  let lost = 0, pins = 0;
  for (const c of changes) {
    if (c.rule === 'secrets') lost += 15;
    // An unpinned FROM costs the same online (applied pin) and offline (suggestion); pin-refresh (already pinned) costs nothing.
    else if (c.rule === 'pin-base') pins = Math.min(10, pins + 5);
    else if (c.rule === 'pin-refresh') continue;
    // Running as root costs the same whether CHA can fix it or only suggest it.
    else if (!c.applied && c.rule !== 'non-root') continue;
    else lost += WEIGHT[c.rule] ?? 2;
  }
  return Math.max(0, 100 - lost - pins);
}
