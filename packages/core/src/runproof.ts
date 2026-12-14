import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { cacheDir } from './understand/scan';

const KEY_BYTES = 32;

/**
 * This computer's key for signing Deep runs and decisions records, outside every project: `~/.cha/run-key`, next to the shared scan cache
 * (never in it, so pruning the cache can never touch it). A report.json or record added to a repo (a pull request, say) cannot carry a
 * valid signature, so CHA never takes it as its own.
 */
function key(): Buffer {
  const f = path.join(path.dirname(cacheDir()), 'run-key');
  const checked = (k: Buffer) => {
    if (k.length < KEY_BYTES) throw new Error(`CHA's run key ${f} is damaged (shorter than ${KEY_BYTES} bytes). Delete it, and CHA makes a new one; earlier Deep runs then show as not confirmed.`);
    return k;
  };
  try { return checked(fs.readFileSync(f)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  fs.mkdirSync(path.dirname(f), { recursive: true });
  // Older CHA kept the key inside the scan cache: it moves here (a hard link, else the copy below), so runs signed before still check.
  const old = path.join(cacheDir(), 'run-key');
  try { fs.linkSync(old, f); } catch { /* no old key, a key already at f (a race: it wins), or no hard links here */ }
  if (!fs.existsSync(f)) {
    // The old key's bytes when there is one, else a new key. Written whole to a temporary file, then linked into place:
    // a racing reader never sees an empty or partial key, and the first key wins.
    let bytes: Buffer;
    try { bytes = fs.readFileSync(old); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; bytes = randomBytes(KEY_BYTES); }
    const tmp = `${f}.${process.pid}.${randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    try { fs.linkSync(tmp, f); }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') { try { fs.writeFileSync(f, fs.readFileSync(tmp), { flag: 'wx', mode: 0o600 }); } catch (w) { if ((w as NodeJS.ErrnoException).code !== 'EEXIST') throw w; } }
    } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* a stray temp file only */ } }
  }
  const k = checked(fs.readFileSync(f));
  // The old copy goes only once ~/.cha holds the same key; if it cannot be removed it just stays behind (the cache prune never reads it).
  try { if (fs.readFileSync(old).equals(k)) fs.rmSync(old); } catch { /* no old key, or in use */ }
  return k;
}

/** Throws a clear error when the key cannot be read or made: Deep checks this before it builds anything. */
export function checkKey(): void { key(); }

/** HMAC-SHA256 of data (JSON) with this computer's key. */
export const sign = (data: unknown): string => createHmac('sha256', key()).update(JSON.stringify(data)).digest('hex');

/** The proof for what decisions read from a run's report.json (parsed): its id, Dockerfile, text, user, winner, owner and writable folders. */
export function runProof(id: string, report: any): string {
  const u = report?.understand ?? {};
  return sign([id, u.dockerfilePath ?? null, u.dockerfileText ?? null, u.image?.user ?? null, report?.winner ?? null, report?.owner ?? null, report?.writable ?? null]);
}
