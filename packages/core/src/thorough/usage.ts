import type { Pkg } from '../understand/scan';

/**
 * Run inside a busybox probe that shares the app's PID namespace: print the memory maps of every process but the probe's own shell.
 * Builtins only (no fork), so no probe process shows up; the app image needs no shell.
 */
export const USAGE_SCRIPT = 'for d in /proc/[0-9]*; do [ "${d#/proc/}" = "$$" ] && continue; while read -r l; do echo "$l"; done < "$d/maps"; done 2>/dev/null; true';

/** Files mapped into memory (executables and shared libraries), from /proc/<pid>/maps text. */
export function parseMaps(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\S+\s+\S+\s+\S+\s+\S+\s+\d+\s+(\/.*?)(?: \(deleted\))?\s*$/.exec(line);
    if (m) out.add(m[1]);
  }
  return [...out];
}

// Debian merged /usr: /lib/x.so and /usr/lib/x.so are the same file, and the kernel reports the /usr one.
const norm = (p: string) => p.replace(/^\/(bin|sbin|lib|lib32|lib64|libx32)\//, '/usr/$1/');

/** Names of the packages that own at least one loaded file (from Syft's per-package file lists). */
export function usedPackages(loaded: string[], packages: Pkg[]): Set<string> {
  const seen = new Set(loaded.map(norm));
  return new Set(packages.filter(p => p.files?.some(f => seen.has(norm(f)))).map(p => p.name));
}
