/* Worker cho app Gia phả.
 * - Mật khẩu là 2 SECRET đặt trong Cloudflare (không nằm trong code hay repo):
 *     VIEW_PASSWORD = mật khẩu để XEM gia phả
 *     EDIT_PASSWORD = mật khẩu để SỬA gia phả (cũng xem được)
 * - Dữ liệu gia phả nằm trong KV (binding GP_KV), khoá "tree".
 * - Các đường dẫn /api/* do Worker xử lý; mọi đường dẫn khác trả về file tĩnh của app (binding ASSETS).
 * Mật khẩu gửi qua header X-Password (không đưa lên URL). */

const enc = new TextEncoder();
const MAX_BODY = 2 * 1024 * 1024;   // 2 MB
const MAX_PEOPLE = 5000;
const MAX_ROOTS = 200;
const FAIL_LIMIT = 8;               // sai quá số lần này trong 10 phút thì tạm khoá theo địa chỉ IP
const FAIL_WINDOW = 600;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });

// So sánh không lộ độ dài hay vị trí ký tự khác nhau (so băm SHA-256 của hai chuỗi)
async function same(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Trả về { role: 'edit' | 'view' } hoặc { error: Response }
async function authenticate(request, env) {
  if (!env.VIEW_PASSWORD || !env.EDIT_PASSWORD) return { error: json({ error: 'config' }, 503) };
  if (!env.GP_KV) return { error: json({ error: 'kv' }, 503) };
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const failKey = 'fail:' + ip;
  let fails = 0;
  try { fails = parseInt((await env.GP_KV.get(failKey)) || '0', 10) || 0; } catch (e) { /* bỏ qua */ }
  if (fails >= FAIL_LIMIT) return { error: json({ error: 'locked' }, 429) };

  let pw = request.headers.get('X-Password') || '';
  try { pw = decodeURIComponent(pw); } catch (e) { /* giữ nguyên */ }
  if (pw && (await same(pw, env.EDIT_PASSWORD))) return { role: 'edit' };
  if (pw && (await same(pw, env.VIEW_PASSWORD))) return { role: 'view' };

  await sleep(400); // làm chậm việc đoán mật khẩu
  try { await env.GP_KV.put(failKey, String(fails + 1), { expirationTtl: FAIL_WINDOW }); } catch (e) { /* hết hạn mức ghi: bỏ qua */ }
  return { error: json({ error: 'password' }, 401) };
}

const emptyTree = () => ({ roots: [], people: [] });
async function load(env) {
  const raw = await env.GP_KV.get('tree');
  if (!raw) return { version: 0, updatedAt: 0, tree: emptyTree() };
  try { return JSON.parse(raw); } catch (e) { return { version: 0, updatedAt: 0, tree: emptyTree() }; }
}

function validTree(t) {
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


async function handleTreeDiagnostics(request, env) {
  // Temporary read-only route. It intentionally bypasses authenticate(), which writes KV rate-limit counters.
  if (request.method !== 'GET') return json({ error: 'method' }, 405);
  if (!env.DIAGNOSTICS_TOKEN || !env.GP_KV) return json({ error: 'config' }, 503);

  let token = request.headers.get('X-Diagnostics-Token') || '';
  try { token = decodeURIComponent(token); } catch (e) { /* keep raw value */ }
  if (!token || !(await same(token, env.DIAGNOSTICS_TOKEN))) {
    await sleep(400);
    return json({ error: 'password' }, 401);
  }

  const raw = await env.GP_KV.get('tree');
  if (!raw) {
    return json({
      readOnly: true, source: 'GP_KV', recordFound: false, jsonValid: true,
      treeShapeValid: true, recordMetadataValid: true, migrationReady: true,
      version: 0, updatedAt: 0, peopleCount: 0, rootsCount: 0, validator: 'pass'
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
  if (path !== '/api/tree' && path !== '/api/auth') return json({ error: 'not_found' }, 404);
  const auth = await authenticate(request, env);
  if (auth.error) return auth.error;

  if (path === '/api/auth') {
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    return json({ role: auth.role });
  }

  if (request.method === 'GET') {
    const cur = await load(env);
    if (url.searchParams.get('v') === String(cur.version)) return json({ version: cur.version, role: auth.role, unchanged: true });
    return json({ version: cur.version, role: auth.role, updatedAt: cur.updatedAt, tree: cur.tree });
  }

  if (request.method === 'PUT') {
    if (auth.role !== 'edit') return json({ error: 'forbidden' }, 403);
    const len = parseInt(request.headers.get('content-length') || '0', 10);
    if (len > MAX_BODY) return json({ error: 'too_big' }, 413);
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
    if (!body || !validTree(body.tree) || !Number.isInteger(body.base)) return json({ error: 'bad_data' }, 400);
    const cur = await load(env);
    if (cur.version !== body.base) return json({ error: 'conflict', version: cur.version, tree: cur.tree }, 409);
    const next = { version: cur.version + 1, updatedAt: Date.now(), tree: body.tree };
    await env.GP_KV.put('tree', JSON.stringify(next));
    return json({ version: next.version, updatedAt: next.updatedAt });
  }
  return json({ error: 'method' }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(request, env, url); } catch (e) { return json({ error: 'server' }, 500); }
    }
    return env.ASSETS.fetch(request);
  }
};
