/** What the progress popup says while Deep harden runs. Pure: no vscode import. */
export interface Step { step: number; total?: number }

const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** "2:40 · step 5 of 7 · Candidate 1 of 2 (slim-runtime): running next to the original" */
export const progressText = (elapsedMs: number, message: string, at?: Step) =>
  `${clock(elapsedMs)} · ${at?.total ? `step ${at.step} of ${at.total} · ` : ''}${message}`;

/** Percent done for the bar, from step/total; never goes back. */
export const percentDone = (at: Step | undefined, before: number) =>
  at?.total ? Math.max(before, Math.min(100, Math.round((at.step / at.total) * 100))) : before;

/** "CHA Deep harden · Python web app · AI: Sonnet via Claude Code · about 2 to 9 minutes" */
export const deepTitle = (workloadName: string | undefined, aiLabel: string | undefined, est: string) =>
  ['CHA Deep harden', workloadName, aiLabel && `AI: ${aiLabel}`, est].filter(Boolean).join(' · ');

/** The model a "AI model" name picks from the editor's models: first match on id, family or name; no name = the first model. */
export function pickModel<M extends { id: string; family: string; name: string }>(models: M[], want?: string): M | undefined {
  if (!want) return models[0];
  const w = want.toLowerCase();
  return models.find(m => [m.id, m.family, m.name].some(s => s.toLowerCase() === w))
    ?? models.find(m => [m.id, m.family, m.name].some(s => s.toLowerCase().includes(w)));
}

/** The editor model CHA asks: the chosen one, or the first when it is gone from the editor's list. */
export const editorModel = <M extends { id: string; family: string; name: string }>(models: M[], want?: string): M | undefined =>
  pickModel(models, want) ?? models[0];
