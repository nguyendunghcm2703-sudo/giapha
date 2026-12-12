import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
const worker = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const { validTree, GiaPhaStorage, GiaPhaRateLimiter } = worker;

const person = (id, extra = {}) => ({
  id, name: id, sex: 'm', note: '', bd: null, bm: null, by: null,
  dead: false, death: null, spouse: null, isSpouse: false, parent: null, ...extra
});
const root = (personId, id = 'root-1') => ({
  id, name: 'Nhánh', clan: '', branch: '', desc: '', gen: 1, personId
});

test('accepts a minimal valid family tree', () => {
  assert.equal(validTree({ roots: [root('p1')], people: [person('p1')] }), true);
});
test('rejects duplicate person IDs and missing root people', () => {
  assert.equal(validTree({ roots: [root('p1')], people: [person('p1'), person('p1')] }), false);
  assert.equal(validTree({ roots: [root('missing')], people: [] }), false);
});
test('rejects missing parent references and ancestry cycles', () => {
  assert.equal(validTree({ roots: [root('p1')], people: [person('p1', { parent: 'missing' })] }), false);
  const people = [person('p1'), person('p2', { parent: 'p1' })];
  people[0].parent = 'p2';
  assert.equal(validTree({ roots: [], people }), false);
});
test('requires reciprocal spouse links', () => {
  const people = [person('p1', { spouse: 'p2' }), person('p2', { spouse: 'p1', isSpouse: true })];
  assert.equal(validTree({ roots: [root('p1')], people }), true);
  people[1].spouse = null;
  assert.equal(validTree({ roots: [root('p1')], people }), false);
});
test('rejects malformed dates and oversized trees', () => {
  assert.equal(validTree({ roots: [root('p1')], people: [person('p1', { bd: 40 })] }), false);
  assert.equal(validTree({ roots: [], people: Array.from({ length: 5001 }, (_, i) => person(String(i))) }), false);
});

test('serializes concurrent writes and rejects the stale version', async () => {
  const values = new Map();
  let queue = Promise.resolve();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    transaction: fn => {
      const run = queue.then(() => fn({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value)
      }));
      queue = run.catch(() => {});
      return run;
    }
  };
  const ctx = {
    storage,
    blockConcurrencyWhile: fn => fn()
  };
  const env = { GP_KV: { get: async () => null } };
  const object = new GiaPhaStorage(ctx, env);
  await object.ready;
  const body = JSON.stringify({ base: 0, tree: { roots: [root('p1')], people: [person('p1')] } });
  const [first, second] = await Promise.all([
    object.fetch(new Request('https://storage/tree', { method: 'PUT', body })),
    object.fetch(new Request('https://storage/tree', { method: 'PUT', body }))
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
});

test('fails closed when legacy KV contains corrupt JSON', async () => {
  const values = new Map();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    transaction: async fn => fn({ get: async key => values.get(key), put: async (key, value) => values.set(key, value) })
  };
  const ctx = { storage, blockConcurrencyWhile: fn => fn() };
  const object = new GiaPhaStorage(ctx, { GP_KV: { get: async () => '{broken-json' } });
  await assert.rejects(object.ready, /invalid JSON/);
  assert.equal(values.has('record'), false);
});

test('fails closed when legacy KV key exists but is empty', async () => {
  const values = new Map();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    transaction: async fn => fn({ get: async key => values.get(key), put: async (key, value) => values.set(key, value) })
  };
  const object = new GiaPhaStorage({ storage, blockConcurrencyWhile: fn => fn() }, {
    GP_KV: { get: async () => '' }
  });
  await assert.rejects(object.ready, /invalid JSON/);
  assert.equal(values.has('record'), false);
});

test('rate limiting blocks attempts atomically at the configured threshold', async () => {
  const values = new Map();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    transaction: async fn => fn({
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value)
    })
  };
  const ctx = { storage, blockConcurrencyWhile: fn => fn() };
  const object = new GiaPhaRateLimiter(ctx);
  const attempts = [];
  for (let i = 0; i < 9; i++) {
    const response = await object.fetch(new Request('https://storage/rate/attempt?ip=test', { method: 'POST' }));
    attempts.push(await response.json());
  }
  assert.equal(attempts[7].locked, false);
  assert.equal(attempts[8].locked, true);
});


test('read-only diagnostics validates KV without touching Durable Objects or writing KV', async () => {
  let writes = 0, reads = 0, doAccesses = 0;
  const tree = { roots: [root('p1')], people: [person('p1')] };
  const record = { version: 7, updatedAt: 123456, tree };
  const env = {
    DIAGNOSTICS_TOKEN: 'test-diagnostics-token',
    GP_KV: {
      get: async key => { reads++; assert.equal(key, 'tree'); return JSON.stringify(record); },
      put: async () => { writes++; throw new Error('diagnostics must not write'); }
    }
  };
  Object.defineProperty(env, 'GP_DO', { get() { doAccesses++; throw new Error('diagnostics must not access DO'); } });
  const response = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree', {
    headers: { 'X-Diagnostics-Token': encodeURIComponent('test-diagnostics-token') }
  }), env);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.readOnly, true);
  assert.equal(result.migrationReady, true);
  assert.equal(result.peopleCount, 1);
  assert.equal(result.rootsCount, 1);
  assert.equal('tree' in result, false);
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.equal(doAccesses, 0);
});

test('read-only diagnostics marks missing and empty KV records as not migration-ready', async () => {
  for (const [raw, reason] of [[null, 'missing_record'], ['', 'invalid_json']]) {
    const env = {
      DIAGNOSTICS_TOKEN: 'test-diagnostics-token',
      GP_KV: { get: async () => raw }
    };
    const response = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree', {
      headers: { 'X-Diagnostics-Token': 'test-diagnostics-token' }
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.recordFound, raw !== null);
    assert.equal(result.migrationReady, false);
    assert.equal(result.reason, reason);
    assert.equal('tree' in result, false);
  }
});

test('read-only diagnostics rejects invalid KV data without exposing its contents', async () => {
  const env = {
    DIAGNOSTICS_TOKEN: 'test-diagnostics-token',
    GP_KV: { get: async () => '{not-json-secret}' }
  };
  const response = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree', {
    headers: { 'X-Diagnostics-Token': 'test-diagnostics-token' }
  }), env);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.migrationReady, false);
  assert.equal(result.reason, 'invalid_json');
  assert.equal(JSON.stringify(result).includes('not-json-secret'), false);
});

test('read-only diagnostics requires diagnostics token and GET method', async () => {
  const env = {
    DIAGNOSTICS_TOKEN: 'test-diagnostics-token',
    GP_KV: { get: async () => null }
  };
  const denied = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree'), env);
  assert.equal(denied.status, 401);
  const wrongMethod = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree', {
    method: 'POST', headers: { 'X-Diagnostics-Token': 'test-diagnostics-token' }
  }), env);
  assert.equal(wrongMethod.status, 405);
});


test('rate limiter never reads or migrates genealogy KV', async () => {
  const values = new Map();
  const storage = {
    get: async key => values.get(key), put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    transaction: async fn => fn({ get: async key => values.get(key), put: async (key, value) => values.set(key, value) })
  };
  const object = new GiaPhaRateLimiter({ storage });
  const response = await object.fetch(new Request('https://rate/rate/attempt?ip=test', { method: 'POST' }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).fails, 1);
});

test('failed authentication never accesses migration-capable GP_DO', async () => {
  let rateCalls = 0, doAccesses = 0;
  const rateValues = new Map();
  const rateStorage = {
    get: async key => rateValues.get(key), put: async (key, value) => rateValues.set(key, value),
    delete: async key => rateValues.delete(key),
    transaction: async fn => fn({ get: async key => rateValues.get(key), put: async (key, value) => rateValues.set(key, value) })
  };
  const rate = new GiaPhaRateLimiter({ storage: rateStorage });
  const env = {
    VIEW_PASSWORD: 'view-secret', EDIT_PASSWORD: 'edit-secret', GP_KV: { get: async () => null },
    GP_RATE: { idFromName: () => 'rate-id', get: () => ({ fetch: async (url, init) => { rateCalls++; return rate.fetch(new Request(url, init)); } }) }
  };
  Object.defineProperty(env, 'GP_DO', { get() { doAccesses++; throw new Error('must not initialize genealogy DO'); } });
  const response = await worker.default.fetch(new Request('https://example.test/api/auth', {
    method: 'POST', headers: { 'X-Password': 'wrong-password' }
  }), env);
  assert.equal(response.status, 401);
  assert.equal(rateCalls, 1);
  assert.equal(doAccesses, 0);
});


function createMemoryStorage() {
  const values = new Map();
  const tx = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key)
  };
  return {
    values,
    get: tx.get, put: tx.put, delete: tx.delete,
    transaction: async fn => fn(tx)
  };
}

test('backup snapshot lease can be renewed only by its active token', async () => {
  const storage = createMemoryStorage();
  const record = { version: 4, updatedAt: 456, tree: { roots: [root('p1')], people: [person('p1')] } };
  const object = new GiaPhaStorage({ storage, blockConcurrencyWhile: fn => fn() }, {
    GP_KV: { get: async () => JSON.stringify(record) }
  });
  await object.ready;
  const token = 'backup-token-renew-123456789';
  const lock = await object.fetch(new Request('https://storage/backup/lock', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
  }));
  assert.equal(lock.status, 200);
  const originalExpiry = Date.now() + 1000;
  storage.values.set('backupLock', { token, expiresAt: originalExpiry });

  const denied = await object.fetch(new Request('https://storage/backup/renew', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'wrong-backup-token-123456789' })
  }));
  assert.equal(denied.status, 409);

  const renewed = await object.fetch(new Request('https://storage/backup/renew', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
  }));
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).renewed, true);
  assert.ok(storage.values.get('backupLock').expiresAt > originalExpiry);
});

test('backup snapshot lock pauses writes and can be released', async () => {
  const storage = createMemoryStorage();
  const record = { version: 4, updatedAt: 456, tree: { roots: [root('p1')], people: [person('p1')] } };
  const object = new GiaPhaStorage({ storage, blockConcurrencyWhile: fn => fn() }, {
    GP_KV: { get: async () => JSON.stringify(record) }
  });
  await object.ready;
  const lock = await object.fetch(new Request('https://storage/backup/lock', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'backup-token-123456789' })
  }));
  assert.equal(lock.status, 200);
  const put = await object.fetch(new Request('https://storage/tree', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ base: 4, tree: { roots: [root('p1')], people: [person('p1')] } })
  }));
  assert.equal(put.status, 423);
  const unlock = await object.fetch(new Request('https://storage/backup/unlock', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'backup-token-123456789' })
  }));
  assert.equal((await unlock.json()).released, true);
  const after = await object.fetch(new Request('https://storage/tree', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ base: 4, tree: { roots: [root('p1')], people: [person('p1')] } })
  }));
  assert.equal(after.status, 200);
});

test('authenticated rollback snapshot copies latest DO record to KV without returning family data', async () => {
  const record = { version: 9, updatedAt: 987654, tree: { roots: [root('p1')], people: [person('p1')] } };
  const kv = { value: JSON.stringify(record), writes: 0,
    get: async () => kv.value,
    put: async (key, value) => { assert.equal(key, 'tree'); kv.value = value; kv.writes++; }
  };
  const doStorage = createMemoryStorage();
  const familyDO = new GiaPhaStorage({ storage: doStorage, blockConcurrencyWhile: fn => fn() }, { GP_KV: kv });
  await familyDO.ready;
  const latestTree = { roots: [root('p1')], people: [person('p1'), person('p2', { parent: 'p1' })] };
  const saved = await familyDO.fetch(new Request('https://storage/tree', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ base: 9, tree: latestTree })
  }));
  assert.equal(saved.status, 200);
  const rate = new GiaPhaRateLimiter({ storage: createMemoryStorage() });
  const env = {
    VIEW_PASSWORD: 'view-secret', EDIT_PASSWORD: 'edit-secret', GP_KV: kv,
    GP_RATE: { idFromName: () => 'rate', get: () => ({ fetch: (url, init) => rate.fetch(new Request(url, init)) }) },
    GP_DO: { idFromName: () => 'family', get: () => ({ fetch: (url, init) => familyDO.fetch(new Request(url, init)) }) }
  };
  const response = await worker.default.fetch(new Request('https://app.test/api/admin/backup-to-kv', {
    method: 'POST', headers: { 'X-Password': 'edit-secret' }
  }), env);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.version, 10);
  assert.equal(result.peopleCount, 2);
  assert.equal('tree' in result, false);
  assert.equal(kv.writes, 1);
  assert.equal(JSON.parse(kv.value).version, 10);
  assert.deepEqual(JSON.parse(kv.value).tree, latestTree);
  assert.equal(doStorage.values.has('backupLock'), false);
});

test('rollback snapshot endpoint rejects view-only role and does not write KV', async () => {
  const kv = { writes: 0, get: async () => null, put: async () => { kv.writes++; } };
  const rate = new GiaPhaRateLimiter({ storage: createMemoryStorage() });
  let doAccesses = 0;
  const env = {
    VIEW_PASSWORD: 'view-secret', EDIT_PASSWORD: 'edit-secret', GP_KV: kv,
    GP_RATE: { idFromName: () => 'rate', get: () => ({ fetch: (url, init) => rate.fetch(new Request(url, init)) }) },
    GP_DO: { idFromName: () => 'family', get: () => { doAccesses++; return { fetch: async () => new Response('{}') }; } }
  };
  const response = await worker.default.fetch(new Request('https://app.test/api/admin/backup-to-kv', {
    method: 'POST', headers: { 'X-Password': 'view-secret' }
  }), env);
  assert.equal(response.status, 403);
  assert.equal(kv.writes, 0);
  assert.equal(doAccesses, 1);
});
