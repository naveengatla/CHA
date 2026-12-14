import { repoName } from '../knowledge/profiles';

export interface Distro {
  family: 'debian' | 'ubuntu' | 'alpine' | 'ubi' | 'ubi-minimal' | 'ubi-micro' | 'al2023' | 'al2023-minimal' | 'wolfi-dev' | 'none' | 'unknown';
  /** OS patch step, or null when the base has none (or CHA does not know it). */
  update: string | null;
  /** Package-cache cleanup to end an install with, or null when the install leaves none. */
  clean: string | null;
  /** RUN line adding user 10001, or null when the base lacks useradd/adduser: then numeric `USER 10001` alone (needs no passwd entry). */
  addUser: string | null;
  hasShell: boolean;
  hasFind: boolean;
  libc: 'glibc' | 'musl' | 'unknown';
}

// Only bases known to be Debian/Ubuntu (apt). Anything unlisted is 'unknown' and left alone.
const APT_REPOS = new Set(['node', 'python', 'golang', 'debian', 'ubuntu', 'eclipse-temurin', 'openjdk', 'maven', 'gradle', 'ruby', 'php', 'rust', 'buildpack-deps', 'pytorch', 'tensorflow', 'cuda']);
export const isKubeflow = (base: string) => /kubeflownotebookswg|notebook-servers/i.test(base);

const APT = 'RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*';
const USERADD = 'RUN useradd -l --uid 10001 --no-create-home --shell /usr/sbin/nologin app';
const ADDUSER = 'RUN addgroup -S -g 10001 app && adduser -S -D -H -u 10001 -G app app';
const DNF = 'RUN dnf -y upgrade && dnf clean all';

const row = (family: Distro['family'], update: string | null, clean: string | null, addUser: string | null, hasShell: boolean, hasFind: boolean, libc: Distro['libc']): Distro =>
  ({ family, update, clean, addUser, hasShell, hasFind, libc });

export function distroOf(base: string): Distro {
  const b = base.toLowerCase();
  const repo = repoName(b);
  // Only the root-run base images: Chainguard/Red Hat language images (node:latest-dev, ubi9/python-311) start as a non-root user, so a patch RUN would fail.
  if (repo === 'wolfi-base') return row('wolfi-dev', 'RUN apk upgrade --no-cache', null, ADDUSER, true, true, 'glibc');
  if (/(chainguard|cgr\.dev\/|wolfi)[^@]*[:-]dev(@|$)/.test(b)) return row('unknown', null, null, null, true, true, 'unknown');
  if (/distroless|chiseled|chainguard|cgr\.dev\/|^dhi\.io\/|wolfi|^scratch/.test(b)) return row('none', null, null, null, false, false, 'unknown');
  const ubi = /^ubi\d*(-minimal|-micro|-init)?$/.exec(repo);
  if (ubi?.[1] === '-micro') return row('ubi-micro', null, null, null, false, false, 'glibc');
  if (ubi?.[1] === '-minimal') return row('ubi-minimal', 'RUN microdnf -y upgrade && microdnf clean all', 'microdnf clean all', null, true, false, 'glibc');
  if (ubi) return row('ubi', DNF, 'dnf clean all', USERADD, true, true, 'glibc');
  if (repo === 'amazonlinux' && /:2023/.test(b)) return row(/minimal/.test(b) ? 'al2023-minimal' : 'al2023', DNF, 'dnf clean all', null, true, false, 'glibc');
  if (/alpine/.test(b)) return row('alpine', 'RUN apk upgrade --no-cache', null, ADDUSER, true, true, 'musl');
  // Microsoft .NET images: Debian by default, Ubuntu from .NET 10 or with a -noble/-jammy tag (chiseled and -alpine are caught above).
  const dotnet = /^mcr\.microsoft\.com\/dotnet\/(runtime|aspnet|sdk|runtime-deps)(:(\d+))?/.exec(b);
  // Azure Linux / CBL-Mariner (tdnf) and Windows tags have no apt: leave them alone.
  if (dotnet && /azurelinux|mariner|nanoserver|windowsservercore/.test(b)) return row('unknown', null, null, null, true, true, 'unknown');
  if (dotnet && Number(dotnet[3]) >= 10) return row('ubuntu', APT, 'rm -rf /var/lib/apt/lists/*', USERADD, true, true, 'glibc');
  if (repo === 'ubuntu' || /jammy|noble|focal/.test(b)) return row('ubuntu', APT, 'rm -rf /var/lib/apt/lists/*', USERADD, true, true, 'glibc');
  if (APT_REPOS.has(repo) || dotnet || isKubeflow(b) || /bookworm|trixie|bullseye|debian/.test(b)) return row('debian', APT, 'rm -rf /var/lib/apt/lists/*', USERADD, true, true, 'glibc');
  // Unknown (busybox, Amazon Linux 2…): no patch step or user line, but today's setuid strip still applies.
  return row('unknown', null, null, null, true, true, 'unknown');
}
