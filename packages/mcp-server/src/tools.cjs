'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Read-only tools: they look and propose; they never write to the developer's files.
const folder = { type: 'string', description: 'Absolute path of the project folder that holds the Dockerfile.' };
const dockerfile = { type: 'string', description: 'Dockerfile path relative to the folder, when there are several.' };
const context = {
  type: 'object', additionalProperties: false,
  description: 'What the owner knows about the app (replaces .cha/context.json next to the Dockerfile). Ask the developer; never guess.',
  properties: {
    needsShell: { type: 'boolean', description: 'The app runs shell commands at run time: no DHI or distroless candidates.' },
    needsPackageManager: { type: 'boolean', description: 'The app installs packages at run time: no DHI or distroless candidates.' },
    mustRunAsRoot: { type: 'boolean', description: 'Candidates keep the original user.' },
    check: {
      type: 'object', additionalProperties: false, required: ['method', 'path', 'expectStatus'],
      description: 'One HTTP request sent to every running image from CHA\'s locked-down probe container; a candidate must pass it when the original does.',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT'] }, path: { type: 'string', description: 'URL path starting with /.' },
        body: { type: 'string' }, contentType: { type: 'string' }, expectStatus: { type: 'integer' }, expectText: { type: 'string', description: 'Text the response must contain.' },
      },
    },
  },
};

const TOOLS = [
  {
    name: 'cha_guidance',
    description: 'CALL THIS BEFORE writing or editing any Dockerfile or container image. Returns CHA\'s hardening knowledge for the workload: which build and runtime base images to use (distroless / slim / Docker Hardened Images), version rules, what must never be removed, what is safe to remove, and the Dockerfile and runtime hardening rules with sources. Give the project folder (works even before a Dockerfile exists) or a stack name such as node, python, go, java, dotnet or pytorch. Instant, no Docker.',
    inputSchema: { type: 'object', properties: { folder: { ...folder, description: 'Absolute path of the project folder (a Dockerfile is not needed yet).' }, stack: { type: 'string', description: 'Stack name when there is no folder, e.g. node, python, go, java, dotnet, pytorch.' } }, required: [] },
  },
  {
    name: 'cha_quick_harden',
    description: 'Quick harden: check a Dockerfile against CHA\'s rules and propose a hardened version (seconds, no build): build/run stage split, slim runtime (never distroless or Docker Hardened Images), compatible pinned base, OS patches, non-root, cache cleanup. CALL THIS AFTER writing or editing a Dockerfile, passing your draft as dockerfileText, and apply the changes that fit the base image and the app. The proposal is NOT built or tested and is not written anywhere; show it to the developer to accept.',
    inputSchema: { type: 'object', properties: { folder, dockerfile, dockerfileText: { type: 'string', description: 'A draft Dockerfile to check instead of the file on disk (for a new or unsaved Dockerfile).' } }, required: ['folder'] },
  },
  {
    name: 'cha_deep_harden',
    description: 'Deep harden: build and scan the original, then build hardened candidates, run each next to the original (locked down, no outside network), compare behavior, scan, and recommend the best one with an evidence report. Takes about 2 to 12 minutes (measured: 2 min warm, 2 to 9 min cold for Node, Python, Go and Java, up to 11 min when a base image is pulled; ML images 10 to 25 min). If it is not done after 4 minutes it answers "still running": call it again with the same arguments to keep waiting. Sends progress notifications (step, total, message) when the client gives a progressToken, and stops and removes what it built when the request is cancelled. Writes only the report under .cha/runs/; never changes the Dockerfile — show the recommendation to the developer to accept.',
    inputSchema: { type: 'object', properties: { folder, dockerfile, healthPath: { type: 'string', description: 'Health check path such as /healthz, if the service has one.' }, distroless: { type: 'boolean', default: true, description: 'Try distroless runtimes.' }, tryAll: { type: 'boolean', default: false }, dhi: { type: 'boolean', default: false, description: 'Also try Docker Hardened Images (needs docker login dhi.io).' }, dockerfileText: { type: 'string', description: 'Check it: a Dockerfile (e.g. from cha_quick_harden) to build and test next to the original, as the only candidate. No other candidates are tried.' }, context }, required: ['folder'] },
  },
  {
    name: 'cha_lookup_image',
    description: 'Read-only registry check for a base image before you write it into a Dockerfile: does it exist (digest), and which tags its repository has (at most 30, near the requested tag or matching filter, newest first, with totalTags). Tags are read anonymously from Docker Hub, gcr.io and mcr.microsoft.com; for other registries (dhi.io too) the tag list needs login, while the digest check uses Docker\'s own login. Seconds, no build.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string', description: 'Image reference, e.g. node:22-slim or gcr.io/distroless/nodejs22-debian13:nonroot.' }, filter: { type: 'string', description: 'Only tags containing this text, e.g. "22-trixie-slim" or "3.12".' } }, required: ['ref'] },
  },
];

/** cha.cleanup.keep, passed by the extension as a JSON string array. Missing or invalid: undefined, so Deep skips its automatic cleanup. */
function cleanupKeep() {
  try {
    const keep = JSON.parse(process.env.CHA_CLEANUP_KEEP ?? '');
    return Array.isArray(keep) && keep.every(k => typeof k === 'string') ? keep : undefined;
  } catch { return undefined; }
}

/**
 * The Dockerfile an assistant names must be inside the folder (no "..", no absolute path, no symlink out), and a file read from disk
 * must be named like a Dockerfile: Quick echoes what it reads, so any other file (notes, SQL, keys) could leak through it.
 */
function checkDockerfile(core, args, readsFile) {
  if (typeof args.folder !== 'string' || !path.isAbsolute(args.folder)) throw new Error('Give the project folder as an absolute path.');
  const df = args.dockerfile;
  if (df === undefined) return;
  const outside = `The Dockerfile must be inside the folder, given relative to it (got "${df}").`;
  if (typeof df !== 'string' || path.isAbsolute(df) || /^[\\/]/.test(df) || df.replace(/\\/g, '/').split('/').includes('..')) throw new Error(outside);
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const dir = real(args.folder), file = real(path.join(args.folder, df));
  if (dir && file) { const rel = path.relative(dir, file); if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error(outside); }
  if (readsFile && !core.isDockerfile(path.basename(df))) throw new Error(`"${df}" is not named like a Dockerfile (Dockerfile, Dockerfile.*, *.Dockerfile or Containerfile), so CHA does not read it.`);
}

/** A draft must be real text of a sane size. */
function checkDraft(text) {
  if (text === undefined) return;
  if (typeof text !== 'string' || !text.trim()) throw new Error('dockerfileText is empty. Give the whole Dockerfile, or leave it out to use the file on disk.');
  if (text.length > 256 * 1024) throw new Error('dockerfileText is longer than 256 KB, so CHA does not read it.');
}

/** Text for the assistant: it goes to a model, so secret values in the Dockerfile are hidden. */
function shown(core, text) {
  const t = core.hideSecrets(text);
  return t === text ? t : `${t}\n\nSecret-looking values are shown as ***. Do not copy *** into the Dockerfile: keep the developer's own line, or better, pass the value at run time.`;
}

/** Deep runs not answered yet, by arguments and Dockerfile: a call made again joins its run instead of starting a second one. */
const deepRuns = new Map();
/** Many clients stop a tool call after 5 minutes; Deep can take 25. */
const DEEP_WAIT_MS = 240_000;

async function deep(core, args, progress, signal, waitMs) {
  let onDisk = '';
  try { onDisk = fs.readFileSync(path.join(args.folder, args.dockerfile ?? 'Dockerfile'), 'utf8'); } catch { /* thorough() reports it */ }
  const key = JSON.stringify([Object.entries(args).sort(([a], [b]) => (a < b ? -1 : 1)), onDisk]);
  let job = deepRuns.get(key);
  if (!job) {
    const ac = new AbortController();
    job = { ac, last: 'starting', progress, waiting: 0 };
    const r = core.thorough({ root: args.folder, dockerfile: args.dockerfile, healthPath: args.healthPath, only: args.dockerfileText ? { name: 'quick-harden', proposed: args.dockerfileText, changes: [], extraFiles: {}, untrusted: true } : undefined, context: args.context,
      progress: (msg, at) => { job.last = msg; job.progress?.(msg, at); }, signal: ac.signal,
      cleanupKeep: cleanupKeep(), settings: { preferDistroless: args.distroless !== false, tryAll: !!args.tryAll, dhi: !!args.dhi } });
    job.done = r.then(value => ({ value }), error => ({ error }));   // may settle while nobody waits: never an unhandled rejection
    deepRuns.set(key, job);
  }
  job.progress = progress;
  job.waiting++;
  const stop = () => { if (--job.waiting === 0) job.ac.abort(); };   // another caller still waits: keep going
  signal?.addEventListener('abort', stop, { once: true });
  let timer;
  const end = await Promise.race([job.done, new Promise(r => { timer = setTimeout(r, waitMs); })]);
  clearTimeout(timer);
  signal?.removeEventListener('abort', stop);
  if (!signal?.aborted) job.waiting--;
  if (!end) {
    job.progress = undefined;
    return `Deep harden is still running (now: ${job.last}). Nothing is wrong: call cha_deep_harden again with exactly the same arguments to keep waiting for the result. It does not start again.`;
  }
  deepRuns.delete(key);
  if (end.error) throw end.error;
  const lines = [core.summarizeThorough(end.value)];
  if (end.value.winner) lines.push('', 'Recommended Dockerfile:', end.value.winner.proposed);
  return shown(core, lines.join('\n'));
}

async function callTool(core, name, args, progress, signal, deepWaitMs = DEEP_WAIT_MS) {
  try {
    if (name === 'cha_guidance') {
      if (!args.folder && !args.stack) return { result: 'REJECTED', code: 'ERROR', text: 'Give a project folder or a stack name (node, python, go, java, dotnet, pytorch).' };
      return { result: 'OK', text: core.guidance({ root: args.folder, stack: args.stack }) };
    }
    if (name === 'cha_quick_harden') {
      checkDraft(args.dockerfileText);
      checkDockerfile(core, args, args.dockerfileText === undefined);
      const p = core.readProject({ root: args.folder, dockerfile: args.dockerfile, text: args.dockerfileText });
      const r = await core.fast(core.fastInput(p), { quick: true });
      return { result: 'OK', text: shown(core, core.formatFast(r)) };
    }
    if (name === 'cha_deep_harden') {
      checkDraft(args.dockerfileText);
      checkDockerfile(core, args, true);   // Deep always builds the file on disk, dockerfileText or not
      return { result: 'OK', text: await deep(core, args, progress, signal, deepWaitMs) };
    }
    if (name === 'cha_lookup_image') {
      if (typeof args.ref !== 'string' || !args.ref) return { result: 'REJECTED', code: 'ERROR', text: 'Give an image reference (ref).' };
      return { result: 'OK', text: JSON.stringify(await core.lookupImage(args.ref, undefined, undefined, signal, typeof args.filter === 'string' ? args.filter : undefined), null, 2) };
    }
    return { result: 'REJECTED', code: 'UNKNOWN_TOOL', text: `UNKNOWN_TOOL: no tool named ${name}` };
  } catch (e) {
    return { result: 'REJECTED', code: 'ERROR', text: e instanceof Error ? e.message : String(e) };
  }
}

module.exports = { TOOLS, callTool };
