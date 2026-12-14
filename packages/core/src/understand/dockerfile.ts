import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface Instruction { keyword: string; args: string; line: number; endLine: number }
export interface Stage {
  index: number;
  name?: string;
  base: string;          // as written
  baseResolved: string;  // with global ARG defaults substituted
  unresolved: boolean;   // still contains a variable we could not resolve
  fromStage: boolean;    // FROM refers to an earlier stage
  platform?: string;
  instructions: Instruction[];
}
export interface ParsedDockerfile { args: Record<string, string | undefined>; stages: Stage[] }

// Line-based parser for the common Dockerfile subset: comments, `\` continuations, FROM/ARG.
// A custom `# escape=` directive is not handled (rare in app Dockerfiles; the AI gate refuses it).
// Lines join as BuildKit joins them (parser.go): a single `\` (not `\\`) then spaces or tabs continues, and comment or blank lines
// inside are skipped. RUN, COPY and ADD heredoc bodies belong to their instruction (endLine is the last terminator); `args` is the
// opening line only.
const CONTINUES = /(^|[^\\])\\[ \t]*$/;
/** Plain heredoc openers (`<<EOF`, `<<-'EOF'`, `2<<"X"`); a body ends at a line equal to the name (leading tabs removed for `<<-`). */
export const HEREDOC = /(?:^|\s)\d*<<(-?)(["']?)([^\s"'<]+)\2(?=\s|$)/g;
export function instructions(text: string): Instruction[] {
  const lines = text.split(/\r?\n/), out: Instruction[] = [];
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i].trim();
    if (!first || first.startsWith('#')) continue;
    let more = CONTINUES.test(first), body = first.replace(CONTINUES, '$1'), end = i;
    while (more && end + 1 < lines.length) {
      const next = lines[++end];
      if (!next.trim() || next.trim().startsWith('#')) continue;
      more = CONTINUES.test(next);
      body += next.replace(CONTINUES, '$1');
    }
    const m = /^(\S+)\s*(.*)$/s.exec(body);
    if (m && /^(RUN|COPY|ADD)$/i.test(m[1]) && !m[2].trimStart().startsWith('['))
      for (const [, chomp, , name] of m[2].matchAll(HEREDOC))
        while (end + 1 < lines.length) { const l = lines[++end]; if ((chomp ? l.replace(/^\t+/, '') : l) === name) break; }
    if (m) out.push({ keyword: m[1].toUpperCase(), args: m[2].trim(), line: i, endLine: end });
    i = end;
  }
  return out;
}

export function substitute(s: string, args: Record<string, string | undefined>): string {
  return s.replace(/\$\{(\w+)(?::-([^}]*))?\}|\$(\w+)/g, (whole, a, def, b) => {
    const v = args[a ?? b];
    return v !== undefined && v !== '' ? v : def !== undefined ? def : whole;
  });
}

/** Words as Docker's lexer reads an ENV/ARG line: quotes and backslash escapes removed (`'PIP_INDEX'_URL` is PIP_INDEX_URL). */
export function lexWords(s: string): string[] {
  const out: string[] = [];
  let w = '', started = false, q = '';
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (q === "'") { if (c === "'") q = ''; else w += c; continue; }
    if (q === '"') { if (c === '"') q = ''; else if (c === '\\' && k + 1 < s.length) w += s[++k]; else w += c; continue; }
    if (c === "'" || c === '"') { q = c; started = true; continue; }
    if (c === '\\' && k + 1 < s.length) { w += s[++k]; started = true; continue; }
    if (/\s/.test(c)) { if (started) out.push(w); w = ''; started = false; continue; }
    w += c; started = true;
  }
  if (started) out.push(w);
  return out;
}
/** Key/value pairs an ENV or ARG line sets, as BuildKit's parseArg/parseEnv read them (several per line, the old `ENV KEY value` form; ARG without a default: null). */
export function envPairs(keyword: string, args: string): [string, string | null][] {
  const ws = lexWords(args);
  if (keyword === 'ENV' && ws.length && !ws[0].includes('=')) return [[ws[0], ws.slice(1).join(' ')]];
  return ws.map((w): [string, string | null] => { const e = w.indexOf('='); return e < 0 ? [w, null] : [w.slice(0, e), w.slice(e + 1)]; });
}

export function parseDockerfile(text: string): ParsedDockerfile {
  const args: Record<string, string | undefined> = {};
  const stages: Stage[] = [];
  for (const ins of instructions(text)) {
    if (ins.keyword === 'ARG' && stages.length === 0) {
      // Every pair, as Docker reads it: `ARG PORT=1 HOST=x` sets both (reading only the first let a FROM ${HOST} slip past the registry check).
      for (const [k, v] of envPairs('ARG', ins.args)) args[k] = v === null ? args[k] : substitute(v, args);
      continue;
    }
    if (ins.keyword === 'FROM') {
      const words = ins.args.split(/\s+/);
      let platform: string | undefined;
      while (words[0]?.startsWith('--')) {
        const flag = words.shift()!;
        if (flag.startsWith('--platform=')) platform = flag.slice('--platform='.length);
      }
      const base = words[0] ?? '';
      const name = words[1]?.toUpperCase() === 'AS' ? words[2] : undefined;
      const baseResolved = substitute(base, args);
      stages.push({
        index: stages.length, name, base, baseResolved, platform, instructions: [ins],
        unresolved: /\$/.test(baseResolved),
        fromStage: stages.some(s => s.name?.toLowerCase() === base.toLowerCase()),
      });
      continue;
    }
    stages[stages.length - 1]?.instructions.push(ins);
  }
  return { args, stages };
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor', '.cha', '.venv', 'venv']);
// "Dockerfile", "Dockerfile.prod", "web.Dockerfile" — but not source/doc files like "dockerfile.ts".
const NOT_DOCKERFILE = /\.(ts|js|cjs|mjs|md|txt|json|ya?ml|py|go|java|sh|ps1|dockerignore)$/i;
export const isDockerfile = (f: string) => !NOT_DOCKERFILE.test(f) && (/^(dockerfile|containerfile)(\..+)?$/i.test(f) || /\.dockerfile$/i.test(f));

/** Dockerfiles under root (relative, forward slashes, sorted), up to 4 folders deep. Folders named like a Dockerfile are added to `folders` when given. */
export function findDockerfiles(root: string, depth = 4, folders?: string[]): string[] {
  const found: string[] = [];
  const walk = (dir: string, rel: string, d: number) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (isDockerfile(e.name)) folders?.push(rel + e.name); if (d < depth && !SKIP.has(e.name)) walk(path.join(dir, e.name), rel + e.name + '/', d + 1); }
      else if (e.isFile() && isDockerfile(e.name)) found.push(rel + e.name);
    }
  };
  walk(root, '', 0);
  return found.sort();
}

/** A key name that usually holds a secret. */
export const SECRETISH = /(secret|token|passw|passphrase|(?:^|[_-])pass$|(?:api|access|private)[_-]?key|credential)/i;
/** Secret-looking KEY=value and `ENV KEY value` values, and passwords in URLs, as ***. Names, $VARIABLES and everything else stay. */
export const hideSecrets = (text: string): string => text
  .replace(/([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'=]\S*)/g, (m, k: string, v: string) => SECRETISH.test(k) && !/^["']?\$|^(true|false)$/i.test(v) ? `${k}=***` : m)
  .replace(/^(\s*ENV\s+([A-Za-z_][\w.-]*)[ \t]+)\S.*$/gim, (m, head: string, k: string) => SECRETISH.test(k) ? `${head}***` : m)
  .replace(/(:\/\/[^\s:/@]*:)[^\s/@]+@/g, '$1***@');
/** hideSecrets undone for whole lines of `original`: a model that kept such a line gets the developer's own line back. Any other *** stays. */
export function restoreSecrets(text: string, original: string): string {
  const own = new Map<string, string[]>();
  for (const l of original.split(/\r?\n/)) { const h = hideSecrets(l); if (h !== l) own.set(h.trim(), [...(own.get(h.trim()) ?? []), l]); }
  return text.split('\n').map(l => { const o = own.get(l.trim()); return o ? (o.length > 1 ? o.shift()! : o[0]) : l; }).join('\n');
}

/** A BuildKit parser directive (# syntax=, # check=, # escape=): `# syntax` picks the frontend image that runs the build. */
export const DIRECTIVE = /^\s*#\s*(syntax|check|escape)\s*=/i;
const dirKey = (l: string) => l.replace(/\s+/g, '').toLowerCase();
/** Directive lines of `text` that `trusted` (the user's saved Dockerfile) does not have. */
export const foreignDirectives = (text: string, trusted: string): string[] => {
  const own = new Set(trusted.split(/\r?\n/).filter(l => DIRECTIVE.test(l)).map(dirKey));
  return text.split(/\r?\n/).filter(l => DIRECTIVE.test(l) && !own.has(dirKey(l)));
};
/** `text` without the directive lines `trusted` does not have. */
export const keepOwnDirectives = (text: string, trusted: string): string => {
  const foreign = new Set(foreignDirectives(text, trusted));
  return foreign.size ? text.split('\n').filter(l => !foreign.has(l.replace(/\r$/, ''))).join('\n') : text;
};

/** Line-ending-proof hash of a Dockerfile's text (the sidebar matches the last run to the file on disk). */
export const textHash = (t: string) => createHash('sha256').update(t.replace(/\r\n/g, '\n')).digest('hex');
