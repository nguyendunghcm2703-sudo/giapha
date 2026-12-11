import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
const worker = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const person = (id, extra = {}) => ({
  id, name: id, sex: 'm', note: '', bd: null, bm: null, by: null,
  dead: false, death: null, spouse: null, isSpouse: false, parent: null, ...extra
});
const root = (personId, id = 'root-1') => ({
  id, name: 'Nhánh', clan: '', branch: '', desc: '', gen: 1, personId
});

test('diagnostics reads and validates KV without writes or Durable Object access', async () => {
  let reads = 0, writes = 0, doAccesses = 0;
  const record = { version: 3, updatedAt: 12345, tree: { roots: [root('p1')], people: [person('p1')] } };
  const env = {
    DIAGNOSTICS_TOKEN: 'test-diagnostics-token',
    GP_KV: {
      get: async key => { reads++; assert.equal(key, 'tree'); return JSON.stringify(record); },
      put: async () => { writes++; throw new Error('must remain read-only'); }
    }
  };
  Object.defineProperty(env, 'GP_DO', { get() { doAccesses++; throw new Error('must not access DO'); } });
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

test('diagnostics reports corrupt JSON without revealing its contents', async () => {
  const env = { DIAGNOSTICS_TOKEN: 'test-diagnostics-token', GP_KV: { get: async () => '{private-data}' } };
  const response = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree', {
    headers: { 'X-Diagnostics-Token': 'test-diagnostics-token' }
  }), env);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.migrationReady, false);
  assert.equal(result.reason, 'invalid_json');
  assert.equal(JSON.stringify(result).includes('private-data'), false);
});

test('diagnostics requires a dedicated token and GET method', async () => {
  const env = { DIAGNOSTICS_TOKEN: 'test-diagnostics-token', GP_KV: { get: async () => null } };
  const denied = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree'), env);
  assert.equal(denied.status, 401);
  const wrongMethod = await worker.default.fetch(new Request('https://example.test/api/diagnostics/tree', {
    method: 'POST', headers: { 'X-Diagnostics-Token': 'test-diagnostics-token' }
  }), env);
  assert.equal(wrongMethod.status, 405);
});
