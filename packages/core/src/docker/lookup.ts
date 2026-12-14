import { run, Runner } from './run';
import { resolveDigest } from '../fast/versions';

export interface ImageLookup { exists: boolean; digest?: string; tags?: string[]; /** All tags in the repository; only the relevant ones are returned. */ totalTags?: number; error?: string }

const MAX_TAGS = 30;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ARCH = /^(amd64|arm64|arm64v8|arm32v\d|armv\d|s390x|ppc64le|riscv64|i386|mips64le|windowsservercore|nanoserver|ltsc\d*|sha256)$/i;
/** Windows, other-architecture and hash-suffixed tags: nobody picks them from a list of tags for a Linux x64 Dockerfile. */
const noise = (t: string) => t.split(/[-.]/).some(w => ARCH.test(w) || (/^[0-9a-f]{6,}$/i.test(w) && /\d/.test(w) && /[a-f]/i.test(w)));
/**
 * The tags worth showing for a reference, newest first, at most 30. A filter matches at the start of a tag or right after "-" or ".";
 * a filter that starts with a version ("22-trixie-slim") also matches later versions of that line ("22.11-trixie-slim").
 * Without a filter: the requested tag's version line (3.12 for 3.12-slim), tags with its variant (slim) first.
 */
export function relevantTags(all: string[], ref: string, filter?: string): string[] {
  const tag = /:([^/:@]+)(@|$)/.exec(ref)?.[1] ?? '';
  const [, ver, variant] = /^(v?\d+(?:\.\d+)*)(.*)$/.exec(tag) ?? [];
  const keep = all.filter(t => !noise(t));
  const fv = filter ? /^(\d+(?:\.\d+)*)(.*)$/.exec(filter) : null;
  const wanted = (t: string) => t === ver || t.startsWith(ver + '.') || t.startsWith(ver + '-');
  const pick = filter ? keep.filter(t => fv ? new RegExp(`^${esc(fv[1])}(\\.\\d+)*${esc(fv[2])}${fv[2] ? '' : '(?=$|[-.])'}`).test(t) : new RegExp(`(^|[-.])${esc(filter)}`).test(t))
    : ver ? keep.filter(wanted)
    : tag ? keep.filter(t => t.includes(tag)) : keep;
  const newest = (a: string, b: string) => b.localeCompare(a, 'en', { numeric: true });
  const rank = (t: string) => (variant && t.includes(variant.replace(/^-/, '')) ? 0 : 1);
  return (pick.length ? pick : keep).slice().sort((a, b) => rank(a) - rank(b) || newest(a, b)).slice(0, MAX_TAGS);
}

/** Registries whose tag list CHA reads anonymously: registry name → API host. */
const ANONYMOUS: Record<string, string> = { 'docker.io': 'registry-1.docker.io', 'gcr.io': 'gcr.io', 'mcr.microsoft.com': 'mcr.microsoft.com' };
const REF = /^[a-z0-9][a-z0-9._\-\/:@]{0,254}$/i;

/** Registry and repository of an image reference ("node:22" → docker.io, library/node). */
export function splitRef(ref: string): { registry: string; repo: string } {
  const name = ref.split('@')[0].replace(/:[^/:]*$/, '');
  const first = name.split('/')[0];
  const hasRegistry = name.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
  const registry = hasRegistry ? first : 'docker.io';
  const repo = hasRegistry ? name.slice(first.length + 1) : name;
  return { registry, repo: registry === 'docker.io' && !repo.includes('/') ? `library/${repo}` : repo };
}

/** Tag list over the registry HTTP API, anonymously (no credentials are ever sent), with the bearer-token flow. */
async function tagList(ref: string, fetchFn: typeof fetch, signal?: AbortSignal): Promise<{ tags?: string[]; error?: string }> {
  const { registry, repo } = splitRef(ref);
  const host = ANONYMOUS[registry];
  if (!host) return { error: 'tag list needs login' };
  const opts = () => ({ signal: signal ? AbortSignal.any([AbortSignal.timeout(10_000), signal]) : AbortSignal.timeout(10_000) });
  try {
    const url = `https://${host}/v2/${repo}/tags/list`;
    let r = await fetchFn(url, opts());
    if (r.status === 401) {
      const h = r.headers.get('www-authenticate') ?? '';
      const realm = /realm="([^"]+)"/.exec(h)?.[1], service = /service="([^"]+)"/.exec(h)?.[1];
      if (!realm || !realm.startsWith('https://')) return { error: 'tag list needs login' };
      const t = new URL(realm);
      if (service) t.searchParams.set('service', service);
      t.searchParams.set('scope', `repository:${repo}:pull`);
      const tr = await fetchFn(t.toString(), opts());
      const token = tr.ok ? ((await tr.json()) as { token?: string; access_token?: string }) : {};
      const bearer = token.token ?? token.access_token;
      if (!bearer) return { error: 'tag list needs login' };
      r = await fetchFn(url, { ...opts(), headers: { Authorization: `Bearer ${bearer}` } });
    }
    if (r.status === 401 || r.status === 403) return { error: 'tag list needs login' };
    if (!r.ok) return { error: `tag list unavailable (HTTP ${r.status})` };
    // shortcut: no Link-header paging; one page is enough for the version lines CHA looks at. Follow `Link` if a registry pages short.
    return { tags: ((await r.json()) as { tags?: string[] }).tags ?? [] };
  } catch (e) {
    return { error: `tag list unavailable (${e instanceof Error ? e.message : String(e)})` };
  }
}

/** No private hosts: an IP address, localhost or a port could point docker at a service on the developer's network. */
function allowedHost(ref: string): boolean {
  if (!ref.includes('/')) return true;
  const first = ref.split('/')[0].toLowerCase().replace(/\.$/, '');
  // Short (127.1), plain (2130706433) and hex (0x7f000001) forms reach an IP too.
  return !(first.includes(':') || first.startsWith('[') || first === 'localhost' || first.endsWith('.localhost') || /^[\d.]+$/.test(first) || /^0x/i.test(first));
}

/** Read-only registry check: does the image exist (digest), and the repository's tags near the requested one. */
export async function lookupImage(ref: string, runner: Runner = run, fetchFn: typeof fetch = fetch, signal?: AbortSignal, filter?: string): Promise<ImageLookup> {
  // Passed to docker as an argument: never let it look like an option.
  if (!allowedHost(ref)) return { exists: false, error: 'registry not allowed (IP address, localhost or port)' };
  if (!REF.test(ref)) return { exists: false, error: 'not an image reference' };
  const [digest, t] = await Promise.all([resolveDigest(ref, runner, 10_000), tagList(ref, fetchFn, signal)]);
  const tags = t.tags ? { tags: relevantTags(t.tags, ref, filter), totalTags: t.tags.length } : {};
  return { exists: !!digest, ...(digest ? { digest } : {}), ...(t.error ? { error: t.error } : {}), ...tags };
}
