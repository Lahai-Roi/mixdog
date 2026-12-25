// The build swaps the protocol client's method table for a compact one: both must answer the same.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as table from '../../../packages/protocol-client/src/method-table.ts';
import { compactProtocolMethodTable } from './compact-method-table.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const TARGET = fileURLToPath(new URL('../../../packages/protocol-client/src/method-table.ts', import.meta.url));
const SCHEMA = new URL('../../../native/core/crates/mixdog-app-protocol/schema/method_table.json', import.meta.url);

test('the compact method table answers every question as the source does', async () => {
  const plugin = compactProtocolMethodTable(REPO);
  assert.equal(plugin.transform('', TARGET.replace('method-table', 'client')), null);
  const { code } = plugin.transform('', TARGET);
  const obj = pathToFileURL(TARGET.replace(/method-table\.ts$/, 'obj.ts')).href;
  const compact = await import(
    `data:text/javascript,${encodeURIComponent(code.replace("'./obj.ts'", JSON.stringify(obj)))}`
  );
  assert.deepEqual(Object.keys(compact).sort(), Object.keys(table).sort());

  const schema = JSON.parse(readFileSync(SCHEMA, 'utf8'));
  const names = [...schema.clientMethods, ...schema.serverNotifications, ...schema.serverRequests].map(
    (row) => row.method
  );
  assert.ok(names.length > 100);
  const fields = [...new Set(schema.clientMethods.map((row) => row.opScope.field).filter(Boolean))];
  const nested = (field, value) => field.split('.').reduceRight((inner, key) => ({ [key]: inner }), value);
  const params = [undefined, {}, ...fields.flatMap((field) => [nested(field, 't1'), nested(field, 7)])];
  for (const method of [...names, 'no/such']) {
    for (const ask of ['isScopedMethod', 'isKnownNotification', 'isOfferedRequest', 'isSectionMethod'])
      assert.equal(compact[ask](method), table[ask](method), `${ask}(${method})`);
    const [mine, theirs] = [compact.methodInfo(method), table.methodInfo(method)];
    assert.deepEqual([mine?.class, mine?.mutation], [theirs?.class, theirs?.mutation], method);
    for (const value of params) assert.equal(mine?.opScope(value), theirs?.opScope(value), method);
  }
});
