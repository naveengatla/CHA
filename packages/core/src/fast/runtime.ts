/**
 * runtimeSnippet options for a Quick result: the final stage's VOLUME folders, and whether Quick gave the app user its folder
 * (a split writes every runtime COPY itself, so a non-root --chown there is Quick's).
 */
export function quickRuntimeOpts(r: { proposed: string; changes: { rule: string; applied: boolean }[] }): { volumes: string[]; writesAppFolder: boolean } {
  const last = r.proposed.split(/^FROM /m).pop() ?? '';
  const volumes = [...last.matchAll(/^VOLUME\s+(.+)$/gm)].flatMap(m => {
    const a = m[1].trim();
    try { return a.startsWith('[') ? JSON.parse(a) as string[] : a.split(/\s+/); } catch { return []; }
  });
  const split = r.changes.some(c => c.rule === 'multi-stage' && c.applied);
  return { volumes, writesAppFolder: split && /^(COPY|ADD)\s[^\n]*--chown=(?!root\b|0\b)/m.test(last) };
}

/** Run-time settings (Compose and Kubernetes) that match a hardened Dockerfile: non-root UID, read-only root, no extra privileges. */
export function runtimeSnippet(proposed: string, opts: { writable?: string[]; tested?: boolean; appDir?: string; writesAppFolder?: boolean; volumes?: string[] } = {}): string {
  const lines = proposed.split(/\r?\n/);
  let from = 0;
  lines.forEach((l, i) => { if (/^\s*FROM\s/i.test(l)) from = i; });
  const stage = lines.slice(from);
  const base = /^\s*FROM\s+(?:--\S+\s+)*(\S+)/i.exec(stage[0] ?? '')?.[1] ?? '';
  const user = stage.map(l => /^\s*USER\s+(\S+)/i.exec(l)?.[1]).filter(Boolean).pop();
  const ports = [...new Set(stage.flatMap(l => /^\s*EXPOSE\s+(.+)/i.exec(l)?.[1].split(/\s+/) ?? []).map(p => parseInt(p, 10)).filter(p => p > 0 && p < 65536))];
  const distrolessLike = /distroless|dhi\.io|nonroot/i.test(base);
  const name = user?.split(':')[0];
  let uid: string | undefined = name && /^\d+$/.test(name) ? name : undefined;
  if (!uid && (name === 'nonroot' || (!name && /nonroot/i.test(base))) && distrolessLike) uid = '65532';
  // The node user of the official node images is 1000; .NET 8+ images set $APP_UID to their app user, 1654.
  if (!uid && name === 'node') uid = '1000';
  if (!uid && (name === '$APP_UID' || name === '${APP_UID}')) uid = '1654';
  const uidNote = uid ? '' : name ? `# USER ${name} is a name: use the numeric UID of ${name} here (runAsUser).` : '# No USER in the Dockerfile: set runAsUser to a numeric non-root UID.';
  const low = ports.some(p => p < 1024);
  const volumes = opts.volumes ?? [];
  const dirs = ['/tmp', ...(opts.writable ?? []).filter(d => d !== '/tmp' && !volumes.includes(d))];
  const vol = (d: string) => 'vol' + d.replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-+|-+$/g, '');
  const appNote = `# The app writes into ${opts.appDir ?? 'its own folder'} itself; move its writes to a separate folder (e.g. ${opts.appDir ?? '/app'}/data) to run with a read-only root filesystem.`;
  const hidden = '# Each folder below (except /tmp) starts empty: files the image puts there are hidden.';
  const measured = opts.writesAppFolder ? 'the app wrote into its own folder.' : opts.writable?.length ? `folders under ${opts.appDir ?? 'the app folder'} the app wrote to during its run.` : 'the app wrote no folders.';
  const out = [opts.tested ? `# Measured by Deep harden: ${measured}`
    : '# Starting point, not tested — Deep harden measures what the app writes.', '',
    '# docker compose', 'services:', '  app:', '    image: your-image'];
  if (uid) out.push(`    user: "${uid}"`); else out.push(`    ${uidNote}`);
  if (opts.writesAppFolder) out.push(`    ${appNote}`); else out.push('    read_only: true');
  out.push('    cap_drop: [ALL]');
  if (low) out.push('    cap_add: [NET_BIND_SERVICE]   # EXPOSE below 1024 needs this to bind the port');
  out.push('    security_opt: ["no-new-privileges:true"]', ...(dirs.length > 1 ? [`    ${hidden}`] : []), `    tmpfs: [${dirs.join(', ')}]`);
  if (volumes.length) out.push('    # VOLUME folders of the image: give each a named volume to keep its data.', '    volumes:', ...volumes.map(d => `      - ${d}`));
  if (ports.length) out.push('    ports:', ...ports.map(p => `      - "${p}:${p}"`));
  out.push('', '# Kubernetes (pod spec)', 'containers:', '  - name: app', '    image: your-image');
  if (ports.length) out.push('    ports:', ...ports.map(p => `      - containerPort: ${p}`));
  out.push('    securityContext:', '      runAsNonRoot: true');
  if (uid) out.push(`      runAsUser: ${uid}`); else out.push(`      ${uidNote}`);
  out.push(...(opts.writesAppFolder ? [`      ${appNote}`, '      readOnlyRootFilesystem: false'] : ['      readOnlyRootFilesystem: true']), '      allowPrivilegeEscalation: false', '      capabilities:', '        drop: [ALL]');
  if (low) out.push('        add: [NET_BIND_SERVICE]   # EXPOSE below 1024 needs this to bind the port');
  out.push('      seccompProfile:', '        type: RuntimeDefault', '    volumeMounts:', ...dirs.flatMap(d => [`      - { name: ${vol(d)}, mountPath: ${d} }${d === '/tmp' ? '' : '   # starts empty: files the image puts here are hidden'}`]),
    ...volumes.map(d => `      - { name: ${vol(d)}, mountPath: ${d} }   # a VOLUME of the image`),
    'volumes:', ...dirs.map(d => `  - { name: ${vol(d)}, emptyDir: {} }`),
    ...volumes.map(d => `  - { name: ${vol(d)}, emptyDir: {} }   # use a PersistentVolumeClaim to keep the data`));
  return out.join('\n');
}
