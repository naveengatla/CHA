/** Test data for the per-tool lock-file installs: shared by test-fast.ts and the FIXTURES list in test-lines.ts. */
export interface LockCase { name: string; manifest: string; lock: string; extra?: Record<string, string>; install: string; want: RegExp; applied: boolean; from: string; run?: string }

const node = (install: string, manifest = 'package.json') => `FROM node:22\nWORKDIR /app\nCOPY ${manifest} ./\nRUN ${install}\nCOPY . .\nCMD ["node", "server.js"]\n`;
const py = (install: string) => `FROM python:3.12\nWORKDIR /app\nCOPY pyproject.toml ./\nRUN ${install}\nCOPY . .\nCMD ["python", "app.py"]\n`;

export const LOCK_CASES: (LockCase & { df: string })[] = [
  { name: 'pnpm', manifest: 'package.json', lock: 'pnpm-lock.yaml', install: 'pnpm install', want: /RUN pnpm install --frozen-lockfile\n/, applied: true, from: 'COPY package.json ./', run: 'RUN pnpm install' },
  { name: 'yarn v1', manifest: 'package.json', lock: 'yarn.lock', install: 'yarn install', want: /RUN yarn install --frozen-lockfile\n/, applied: true, from: 'COPY package.json ./', run: 'RUN yarn install' },
  { name: 'yarn Berry', manifest: 'package.json', lock: 'yarn.lock', extra: { '.yarnrc.yml': 'nodeLinker: node-modules' }, install: 'yarn install', want: /RUN yarn install --immutable\n/, applied: true, from: 'COPY package.json ./', run: 'RUN yarn install' },
  { name: 'uv', manifest: 'pyproject.toml', lock: 'uv.lock', install: 'uv sync', want: /RUN uv sync --locked\n/, applied: true, from: 'COPY pyproject.toml ./', run: 'RUN uv sync' },
  { name: 'Poetry', manifest: 'pyproject.toml', lock: 'poetry.lock', install: 'poetry install', want: /COPY pyproject\.toml \.\/\nRUN poetry install\n/, applied: false, from: 'COPY pyproject.toml ./', run: 'RUN poetry install' },
  { name: 'Bundler', manifest: 'Gemfile', lock: 'Gemfile.lock', install: 'bundle install', want: /WORKDIR \/app\nCOPY Gemfile \.\/\nRUN bundle install\n/, applied: false, from: 'COPY Gemfile ./', run: 'RUN bundle install' },
].map(c => ({
  ...c,
  df: c.manifest === 'package.json' ? node(c.install) : c.manifest === 'Gemfile' ? `FROM ruby:3.3\nWORKDIR /app\nCOPY Gemfile ./\nRUN ${c.install}\nCOPY . .\nCMD ["ruby", "app.rb"]\n` : py(c.install),
}));

/** The same Dockerfile with a COPY that never brings the lock file. */
export const withoutLockCopy = (c: LockCase & { df: string }) => c.df.replace(c.from, 'COPY app.js ./');
