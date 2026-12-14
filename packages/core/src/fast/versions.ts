import { run, Runner } from '../docker/run';
import { loadProfiles } from '../knowledge/profiles';

export interface ImageRef { repo: string; tag?: string; digest?: string }

export function parseImageRef(ref: string): ImageRef {
  const [nameTag, digest] = ref.split('@');
  const slash = nameTag.lastIndexOf('/'), colon = nameTag.lastIndexOf(':');
  const hasTag = colon > slash;
  return {
    repo: hasTag ? nameTag.slice(0, colon) : nameTag,
    ...(hasTag ? { tag: nameTag.slice(colon + 1) } : {}),
    ...(digest ? { digest } : {}),
  };
}

/**
 * The floating tag that stays compatible: "22.3.0-bookworm-slim" → "22-bookworm-slim" (major),
 * "3.12.4-slim" → "3.12-slim" (minor). Null for tags that aren't versions ("latest", "nonroot").
 */
export function compatibleTag(tag: string | undefined, rule: 'major' | 'minor'): string | null {
  const m = tag ? /^(\d+)(?:\.(\d+))?(?:\.\d+)*((?:-.*)?)$/.exec(tag) : null;   // suffix must be a "-variant"
  if (!m) return null;
  const [, major, minor, suffix] = m;
  if (rule === 'major') return major + suffix;
  return minor !== undefined ? `${major}.${minor}${suffix}` : null;
}

/** Read-only digest lookup through Docker (uses the developer's registry access). Null when unavailable. */
export async function resolveDigest(ref: string, runner: Runner = run, timeoutMs = 30_000): Promise<string | null> {
  if (ref.startsWith('-')) return null;   // docker would read it as an option
  const r = await runner('docker', ['buildx', 'imagetools', 'inspect', ref], { timeoutMs });
  if (r.code !== 0) return null;
  return /^Digest:\s+(sha256:[a-f0-9]{64})/m.exec(r.stdout)?.[1] ?? null;
}

export const withDigest = (ref: string, digest: string) => `${ref.split('@')[0]}@${digest}`;

/** The Node major CHA moves an end-of-life Node to; Quick's suggestion and the guidance both say it. */
export const NODE_LTS_TARGET = loadProfiles().find(p => p.id === 'node-web')!.defaultVersion!;
