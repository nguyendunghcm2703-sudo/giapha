import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
const worker = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const { validTree, GiaPhaStorage } = worker;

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
  const object = new GiaPhaStorage(ctx, { GP_KV: { get: async () => null } });
  await object.ready;
  const attempts = [];
  for (let i = 0; i < 9; i++) {
    const response = await object.fetch(new Request('https://storage/rate/attempt?ip=test', { method: 'POST' }));
    attempts.push(await response.json());
  }
  assert.equal(attempts[7].locked, false);
  assert.equal(attempts[8].locked, true);
});
