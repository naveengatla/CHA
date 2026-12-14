import fs from 'node:fs';
import path from 'node:path';

// App-level manifests: read to recognise the workload, never changed by CHA.
export const MANIFESTS = ['package.json', 'package-lock.json', 'go.mod', 'requirements.txt', 'pyproject.toml',
  'Pipfile', 'setup.py', 'environment.yml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'global.json', '.nvmrc', '.python-version', 'Cargo.toml'];
const PROJECT_FILES = /\.(csproj|fsproj)$/i;   // named after the project: listed as "*.csproj"
const CAP = 200_000;

/**
 * Manifest files and their text (lowercased). Top-level Python files add their import lines,
 * so a trainer whose framework comes from the base image (import torch) is still recognised.
 */
export function readManifests(dir: string): { files: string[]; text: string } {
  const files = MANIFESTS.filter(f => fs.existsSync(path.join(dir, f)));
  const texts = files.map(f => fs.readFileSync(path.join(dir, f), 'utf8').slice(0, CAP));
  let entries: string[] = [];
  try { entries = fs.readdirSync(dir); } catch { /* folder not there yet */ }
  for (const f of entries.filter(f => PROJECT_FILES.test(f)).slice(0, 5)) {
    const star = `*${path.extname(f).toLowerCase()}`;
    if (!files.includes(star)) files.push(star);
    texts.push(fs.readFileSync(path.join(dir, f), 'utf8').slice(0, CAP));
  }
  for (const f of entries.filter(f => f.endsWith('.py')).slice(0, 20)) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 20_000);
    texts.push(src.split(/\r?\n/).filter(l => /^\s*(import|from)\s+\w/.test(l)).join('\n'));
  }
  return { files, text: texts.join('\n').toLowerCase().slice(0, CAP) };
}
