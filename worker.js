/* Gia phả PWA — API Worker + Durable Object.
 * KV chỉ là nguồn dữ liệu legacy để migrate đúng một lần.
 * Durable Object là nguồn dữ liệu chuẩn, tuần tự hoá mọi lần ghi.
 */
const enc = new TextEncoder();
const MAX_BODY = 2 * 1024 * 1024;
const MAX_PEOPLE = 5000;
const MAX_ROOTS = 200;
const FAIL_LIMIT = 8;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const BACKUP_LOCK_TTL_MS = 5 * 60 * 1000;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const emptyTree = () => ({ roots: [], people: [] });

export function validTree(t) {
  if (!t || !Array.isArray(t.roots) || !Array.isArray(t.people) ||
      t.people.length > MAX_PEOPLE || t.roots.length > MAX_ROOTS) return false;

  const people = new Map();
  for (const p of t.people) {
    if (!p || typeof p.id !== 'string' || !p.id.trim() || p.id.length > 60 ||
        typeof p.name !== 'string' || !p.name.trim() || p.name.length > 60 ||
        !['m', 'f'].includes(p.sex) || typeof p.note !== 'string' || p.note.length > 60 ||
        typeof p.isSpouse !== 'boolean' || typeof p.dead !== 'boolean') return false;
    if (people.has(p.id)) return false;
    for (const k of ['bd', 'bm', 'by']) {
      const v = p[k];
      if (v !== null && v !== undefined && !Number.isInteger(v)) return false;
    }
    if (p.bd != null && (p.bd < 1 || p.bd > 31)) return false;
    if (p.bm != null && (p.bm < 1 || p.bm > 12)) return false;
    if (p.by != null && (p.by < 1000 || p.by > 2199)) return false;
    if (p.parent != null && (typeof p.parent !== 'string' || p.parent.length > 60)) return false;
    if (p.spouse != null && (typeof p.spouse !== 'string' || p.spouse.length > 60)) return false;
    if (p.dead) {
      if (!p.death || typeof p.death !== 'object') return false;
      const d = p.death;
      for (const [k, lo, hi] of [['d', 1, 31], ['m', 1, 12], ['y', 1000, 2199],
        ['gd', 1, 30], ['gm', 1, 12], ['tho', 1, 130], ['duong', 1, 130]]) {
        if (d[k] != null && (!Number.isInteger(d[k]) || d[k] < lo || d[k] > hi)) return false;
      }
    } else if (p.death != null) return false;
    people.set(p.id, p);
  }

  const rootIds = new Set(), rootPeople = new Set();
  for (const r of t.roots) {
    if (!r || typeof r.id !== 'string' || !r.id.trim() || r.id.length > 60 ||
        typeof r.personId !== 'string' || typeof r.name !== 'string' || r.name.length > 30 ||
        typeof r.clan !== 'string' || r.clan.length > 30 ||
        typeof r.branch !== 'string' || r.branch.length > 30 ||
        typeof r.desc !== 'string' || r.desc.length > 200 ||
        !Number.isInteger(r.gen) || r.gen < 1 || r.gen > 99) return false;
    if (rootIds.has(r.id) || rootPeople.has(r.personId)) return false;
    const person = people.get(r.personId);
    if (!person || person.isSpouse || person.parent != null) return false;
    rootIds.add(r.id);
    rootPeople.add(r.personId);
  }

  for (const p of people.values()) {
    if (p.parent != null) {
      const parent = people.get(p.parent);
      if (!parent || parent.isSpouse || parent.id === p.id || p.isSpouse) return false;
    }
    if (p.spouse != null) {
      const spouse = people.get(p.spouse);
      if (!spouse || spouse.id === p.id || spouse.spouse !== p.id || spouse.isSpouse === p.isSpouse) return false;
    }
    if (p.isSpouse && (!p.spouse || p.parent != null)) return false;
  }

  // Ngăn vòng lặp phả hệ do parent tham chiếu ngược hoặc tự tham chiếu.
  const done = new Set();
  for (const p of people.values()) {
    let cur = p, path = new Set();
    while (cur && cur.parent) {
      if (path.has(cur.id)) return false;
      if (done.has(cur.id)) break;
      path.add(cur.id);
      cur = people.get(cur.parent);
    }
    for (const id of path) done.add(id);
  }
  return true;
}

async function same(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readBoundedBody(request) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY) return { error: 'too_big' };
  if (!request.body) return { error: 'bad_json' };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        return { error: 'too_big' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return { body: JSON.parse(new TextDecoder().decode(bytes)) }; }
  catch { return { error: 'bad_json' }; }
}

export class GiaPhaStorage {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const existing = await ctx.storage.get('record');
      if (existing !== undefined) {
        if (!existing || !Number.isInteger(existing.version) || existing.version < 0 ||
            !Number.isFinite(existing.updatedAt) || !validTree(existing.tree)) {
          throw new Error('Stored Durable Object record is invalid');
        }
        return;
      }
      // Migration one-time KV -> DO. Corrupt legacy data is a hard error:
      // never silently replace a family tree with an empty tree.
      if (!env.GP_KV) throw new Error('Missing legacy GP_KV binding');
      const raw = await env.GP_KV.get('tree');
      let record = { version: 0, updatedAt: 0, tree: emptyTree() };
      if (raw !== null) {
        let parsed;
        try { parsed = JSON.parse(raw); }
        catch { throw new Error('Legacy KV tree contains invalid JSON; restore a backup before migration'); }
        if (!parsed || !Number.isInteger(parsed.version) || parsed.version < 0 ||
            !Number.isFinite(parsed.updatedAt) || !validTree(parsed.tree)) {
          throw new Error('Legacy KV tree failed integrity validation; restore a backup before migration');
        }
        record = parsed;
      }
      await ctx.storage.put('record', record);
      await ctx.storage.put('migration', { from: 'GP_KV', migratedAt: Date.now() });
    });
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === '/rate/attempt' && request.method === 'POST') {
      const ip = url.searchParams.get('ip') || 'unknown';
      const key = 'fail:' + ip;
      const result = await this.ctx.storage.transaction(async tx => {
        const item = await tx.get(key);
        const current = item && Date.now() - item.startedAt < FAIL_WINDOW_MS
          ? item : { count: 0, startedAt: Date.now() };
        if (current.count >= FAIL_LIMIT) return { locked: true, fails: current.count };
        const next = { count: current.count + 1, startedAt: current.startedAt };
        await tx.put(key, next);
        return { locked: false, fails: next.count };
      });
      return json(result);
    }
    if (url.pathname === '/rate/reset' && request.method === 'POST') {
      const ip = url.searchParams.get('ip') || 'unknown';
      await this.ctx.storage.delete('fail:' + ip);
      return json({ ok: true });
    }
    if (url.pathname === '/backup/lock' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
      if (!body || typeof body.token !== 'string' || body.token.length < 20 || body.token.length > 100) {
        return json({ error: 'bad_token' }, 400);
      }
      const result = await this.ctx.storage.transaction(async tx => {
        const currentLock = await tx.get('backupLock');
        if (currentLock && currentLock.expiresAt > Date.now()) return { busy: true };
        const record = await tx.get('record');
        await tx.put('backupLock', { token: body.token, expiresAt: Date.now() + BACKUP_LOCK_TTL_MS });
        return { busy: false, record };
      });
      return result.busy ? json({ error: 'backup_in_progress' }, 409) : json({ record: result.record });
    }
    if (url.pathname === '/backup/renew' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
      if (!body || typeof body.token !== 'string' || body.token.length < 20 || body.token.length > 100) {
        return json({ error: 'bad_token' }, 400);
      }
      const renewed = await this.ctx.storage.transaction(async tx => {
        const currentLock = await tx.get('backupLock');
        if (!currentLock || currentLock.token !== body.token || currentLock.expiresAt <= Date.now()) return false;
        await tx.put('backupLock', { token: body.token, expiresAt: Date.now() + BACKUP_LOCK_TTL_MS });
        return true;
      });
      return renewed ? json({ renewed: true }) : json({ error: 'backup_lock_lost' }, 409);
    }
    if (url.pathname === '/backup/unlock' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
      const released = await this.ctx.storage.transaction(async tx => {
        const currentLock = await tx.get('backupLock');
        if (!currentLock || currentLock.token !== body?.token) return false;
        await tx.delete('backupLock');
        return true;
      });
      return json({ released });
    }
    if (url.pathname !== '/tree') return json({ error: 'not_found' }, 404);

    if (request.method === 'GET') {
      const cur = await this.ctx.storage.get('record');
      if (url.searchParams.get('v') === String(cur.version)) {
        return json({ version: cur.version, unchanged: true });
      }
      return json(cur);
    }
    if (request.method === 'PUT') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
      if (!body || !Number.isInteger(body.base) || !validTree(body.tree)) {
        return json({ error: 'bad_data' }, 400);
      }
      const result = await this.ctx.storage.transaction(async tx => {
        const backupLock = await tx.get('backupLock');
        if (backupLock && backupLock.expiresAt > Date.now()) return { backupLocked: true };
        const cur = await tx.get('record');
        if (cur.version !== body.base) {
          return { conflict: true, version: cur.version, tree: cur.tree };
        }
        const next = { version: cur.version + 1, updatedAt: Date.now(), tree: body.tree };
        await tx.put('record', next);
        return { version: next.version, updatedAt: next.updatedAt };
      });
      if (result.backupLocked) return json({ error: 'backup_in_progress' }, 423);
      return result.conflict ? json({ error: 'conflict', version: result.version, tree: result.tree }, 409) : json(result);
    }
    return json({ error: 'method' }, 405);
  }
}


/** Isolated login throttling: deliberately has no access to genealogy KV. */
export class GiaPhaRateLimiter {
  constructor(ctx) { this.ctx = ctx; }
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    const ip = url.searchParams.get('ip') || 'unknown';
    const key = 'fail:' + ip;
    if (url.pathname === '/rate/attempt') {
      const result = await this.ctx.storage.transaction(async tx => {
        const item = await tx.get(key);
        const current = item && Date.now() - item.startedAt < FAIL_WINDOW_MS
          ? item : { count: 0, startedAt: Date.now() };
        if (current.count >= FAIL_LIMIT) return { locked: true, fails: current.count };
        const next = { count: current.count + 1, startedAt: current.startedAt };
        await tx.put(key, next);
        return { locked: false, fails: next.count };
      });
      return json(result);
    }
    if (url.pathname === '/rate/reset') {
      await this.ctx.storage.delete(key);
      return json({ ok: true });
    }
    return json({ error: 'not_found' }, 404);
  }
}

async function authenticate(request, env) {
  if (!env.VIEW_PASSWORD || !env.EDIT_PASSWORD || !env.GP_RATE || !env.GP_KV) {
    return { error: json({ error: 'config' }, 503) };
  }
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateId = env.GP_RATE.idFromName('giapha-login-rate-v1');
  const rateStub = env.GP_RATE.get(rateId);
  let attempt;
  try {
    const response = await rateStub.fetch('https://rate/rate/attempt?ip=' + encodeURIComponent(ip), { method: 'POST' });
    attempt = await response.json();
  } catch { return { error: json({ error: 'rate_storage' }, 503) }; }
  if (attempt.locked) return { error: json({ error: 'locked' }, 429) };

  let pw = request.headers.get('X-Password') || '';
  try { pw = decodeURIComponent(pw); } catch { /* keep raw value */ }
  const edit = pw && await same(pw, env.EDIT_PASSWORD);
  const view = !edit && pw && await same(pw, env.VIEW_PASSWORD);
  if (!edit && !view) {
    await sleep(350);
    return { error: json({ error: 'password' }, 401) };
  }

  // Only authenticated requests may initialize the migration-capable storage DO.
  let stub;
  try {
    const id = env.GP_DO.idFromName('giapha-global-v1');
    stub = env.GP_DO.get(id);
    await rateStub.fetch('https://rate/rate/reset?ip=' + encodeURIComponent(ip), { method: 'POST' });
  } catch { return { error: json({ error: 'storage' }, 503) }; }
  return { role: edit ? 'edit' : 'view', stub };
}


async function handleTreeDiagnostics(request, env) {
  // Read-only endpoint: deliberately does not call GP_DO or write to KV.
  if (request.method !== 'GET') return json({ error: 'method' }, 405);
  if (!env.DIAGNOSTICS_TOKEN || !env.GP_KV) return json({ error: 'config' }, 503);

  let password = request.headers.get('X-Diagnostics-Token') || '';
  try { password = decodeURIComponent(password); } catch { /* keep raw value */ }
  if (!password || !(await same(password, env.DIAGNOSTICS_TOKEN))) {
    await sleep(400);
    return json({ error: 'password' }, 401);
  }

  const raw = await env.GP_KV.get('tree');
  if (raw === null) {
    return json({
      readOnly: true, source: 'GP_KV', recordFound: false, jsonValid: true,
      treeShapeValid: false, recordMetadataValid: false, migrationReady: false,
      version: null, updatedAt: null, peopleCount: null, rootsCount: null,
      validator: 'not_run', reason: 'missing_record'
    });
  }

  let record;
  try { record = JSON.parse(raw); }
  catch {
    return json({
      readOnly: true, source: 'GP_KV', recordFound: true, jsonValid: false,
      treeShapeValid: false, recordMetadataValid: false, migrationReady: false,
      validator: 'not_run', reason: 'invalid_json'
    });
  }

  const tree = record && record.tree;
  const treeShapeValid = !!tree && Array.isArray(tree.people) && Array.isArray(tree.roots);
  const peopleCount = treeShapeValid ? tree.people.length : null;
  const rootsCount = treeShapeValid ? tree.roots.length : null;
  const recordMetadataValid = !!record && Number.isInteger(record.version) &&
    record.version >= 0 && Number.isFinite(record.updatedAt);
  const validatorPass = treeShapeValid && validTree(tree);
  const migrationReady = recordMetadataValid && validatorPass;

  return json({
    readOnly: true, source: 'GP_KV', recordFound: true, jsonValid: true,
    treeShapeValid, recordMetadataValid, migrationReady,
    version: recordMetadataValid ? record.version : null,
    updatedAt: recordMetadataValid ? record.updatedAt : null,
    peopleCount, rootsCount,
    validator: validatorPass ? 'pass' : 'fail',
    reason: migrationReady ? null : (!recordMetadataValid ? 'invalid_record_metadata' : 'tree_validation_failed')
  });
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  if (path === '/api/diagnostics/tree') return handleTreeDiagnostics(request, env);
  const isBackup = path === '/api/admin/backup-to-kv';
  if (path !== '/api/tree' && path !== '/api/auth' && !isBackup) return json({ error: 'not_found' }, 404);
  if ((path === '/api/auth' || isBackup) && request.method !== 'POST') return json({ error: 'method' }, 405);
  if (path === '/api/tree' && !['GET', 'PUT'].includes(request.method)) return json({ error: 'method' }, 405);
  const auth = await authenticate(request, env);
  if (auth.error) return auth.error;
  if (path === '/api/auth') return json({ role: auth.role });
  if (isBackup) {
    if (auth.role !== 'edit') return json({ error: 'forbidden' }, 403);
    const token = crypto.randomUUID();
    let locked = false;
    let result;
    try {
      const lockResponse = await auth.stub.fetch('https://storage/backup/lock', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
      });
      const lockData = await lockResponse.json();
      if (lockResponse.status === 409) return json({ error: 'backup_in_progress' }, 409);
      if (!lockResponse.ok || !lockData.record) throw new Error('backup_lock_failed');
      locked = true;
      const record = lockData.record;
      if (!Number.isInteger(record.version) || record.version < 0 ||
          !Number.isFinite(record.updatedAt) || !validTree(record.tree)) {
        throw new Error('invalid_snapshot');
      }
      const serialized = JSON.stringify(record);
      if (enc.encode(serialized).byteLength > 25 * 1024 * 1024) {
        throw new Error('snapshot_too_large');
      }
      const renewResponse = await auth.stub.fetch('https://storage/backup/renew', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
      });
      if (!renewResponse.ok) throw new Error('backup_lock_lost');
      await env.GP_KV.put('tree', serialized);
      result = json({
        ok: true, destination: 'GP_KV', source: 'GiaPhaStorage',
        version: record.version, updatedAt: record.updatedAt,
        peopleCount: record.tree.people.length, rootsCount: record.tree.roots.length
      });
    } catch (error) {
      result = json({ error: error.message === 'snapshot_too_large' ? 'snapshot_too_large' : 'backup_failed' }, 503);
    } finally {
      if (locked) {
        try {
          const release = await auth.stub.fetch('https://storage/backup/unlock', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
          });
          if (!release.ok || !(await release.json()).released) result = json({ error: 'backup_lock_release_failed' }, 503);
        } catch { result = json({ error: 'backup_lock_release_failed' }, 503); }
      }
    }
    return result;
  }
  if (request.method === 'GET') {
    const response = await auth.stub.fetch('https://storage/tree' + url.search);
    const data = await response.json();
    return json({ ...data, role: auth.role }, response.status);
  }
  if (auth.role !== 'edit') return json({ error: 'forbidden' }, 403);
  const parsed = await readBoundedBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.error === 'too_big' ? 413 : 400);
  const response = await auth.stub.fetch('https://storage/tree', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parsed.body)
  });
  return new Response(await response.text(), {
    status: response.status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(request, env, url); }
      catch (error) { return json({ error: 'server' }, 500); }
    }
    return env.ASSETS.fetch(request);
  }
};
