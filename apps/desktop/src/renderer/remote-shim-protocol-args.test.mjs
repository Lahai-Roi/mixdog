// The page's arguments reach every adapter as Node's PC received them: Node's relay wrote each call's frame with JSON.stringify on the page
// and read it with JSON.parse on the PC (remote-shim-protocol.ts `relayed`), so the router applies that round trip, once, for calls and for
// fires alike, and nothing else.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createProtocolRouter } from './remote-shim-protocol.ts';

// The router arms a per-call deadline on the page's window timers; nothing here waits for one.
globalThis.window ??= { setTimeout: () => 0, clearTimeout() {} };

/** A router over one adapter whose calls and fires report the arguments they were given. */
function routerSeeing() {
  const seen = [];
  const fired = [];
  let firedNext;
  const adapter = {
    group: 'probe',
    calls: {
      echo: (params) => {
        seen.push(params);
        return null;
      },
      // A coalesced read (Node's COALESCED_READS): identical reads share one request.
      readSettings: (params) => {
        seen.push(params);
        return { settings: true };
      },
    },
    fires: {
      ping: (params) => {
        fired.push(params);
        firedNext?.();
      },
    },
  };
  const ready = Promise.resolve();
  const host = { ctx: {}, client: () => ({}), declareLane() {} };
  const router = createProtocolRouter([adapter], {
    host,
    started: () => ready,
    synced: () => ready,
    probe() {},
    silentSince: () => false,
  });
  const nextFire = () => new Promise((resolve) => (firedNext = resolve));
  return { router, seen, fired, nextFire };
}

// What the page passes when the app leaves things out or hands over values JSON cannot keep as they are.
const pageArguments = () => [
  '/repo',
  undefined,
  { kept: 1, gone: undefined, when: new Date(0), nested: [undefined, Number.NaN] },
  -0,
  () => 1,
];

test("a call reaches its adapter with the arguments as the relay's JSON carried them", async () => {
  const { router, seen } = routerSeeing();
  await router.call('echo', pageArguments());
  assert.deepEqual(seen, [JSON.parse(JSON.stringify(pageArguments()))]);
  // The array's undefined is null, the object's undefined property is gone, as the PC's parse made them.
  assert.equal(seen[0][1], null);
  assert.equal(Object.hasOwn(seen[0][2], 'gone'), false);
});

test("a fire reaches its adapter with the arguments as the relay's JSON carried them", async () => {
  const { router, fired, nextFire } = routerSeeing();
  const reached = nextFire();
  router.fire('ping', pageArguments());
  await reached;
  assert.deepEqual(fired, [JSON.parse(JSON.stringify(pageArguments()))]);
});

test('a call whose arguments JSON cannot write fails without reaching its adapter, and such a fire is dropped', async () => {
  const { router, seen, fired } = routerSeeing();
  await assert.rejects(router.call('echo', [1n]), TypeError);
  assert.doesNotThrow(() => router.fire('ping', [1n]));
  assert.deepEqual([seen, fired], [[], []]);
});

test("identical coalesced reads still share one request: the read key is the same before and after the relay's JSON", async () => {
  const { router, seen } = routerSeeing();
  // Node's key was JSON.stringify of the page's arguments (remote-shim-calls.ts coalescedReadKey): `[undefined]` and `[null]` are one key.
  const first = router.call('readSettings', [undefined]);
  const second = router.call('readSettings', [null]);
  assert.equal(second, first);
  assert.deepEqual(await first, { settings: true });
  assert.deepEqual(seen, [[null]]);
});

test('L6: relayed normalizes arguments without JSON.stringify/JSON.parse round-trips while isolating caller mutations and rejecting cycles', async () => {
  const { router, seen, fired, nextFire } = routerSeeing();
  const largeText = 'A'.repeat(128 * 1024);
  const inputObj = { text: largeText, keep: 1, drop: undefined, nested: [undefined, -0, Number.POSITIVE_INFINITY] };
  const origStringify = JSON.stringify;
  const origParse = JSON.parse;
  let stringifyCalls = 0;
  let parseCalls = 0;
  JSON.stringify = (...args) => {
    stringifyCalls += 1;
    return origStringify(...args);
  };
  JSON.parse = (...args) => {
    parseCalls += 1;
    return origParse(...args);
  };
  try {
    await router.call('echo', [inputObj]);
    inputObj.keep = 999;
    const firedDone = nextFire();
    router.fire('ping', [inputObj]);
    await firedDone;
  } finally {
    JSON.stringify = origStringify;
    JSON.parse = origParse;
  }
  assert.equal(stringifyCalls, 0, 'relayed must not call JSON.stringify');
  assert.equal(parseCalls, 0, 'relayed must not call JSON.parse');
  assert.equal(seen[0][0].keep, 1, 'caller mutation after dispatch does not leak');
  assert.equal(seen[0][0].text, largeText);
  assert.equal(Object.hasOwn(seen[0][0], 'drop'), false);
  assert.deepEqual(seen[0][0].nested, [null, 0, null]);
  assert.equal(fired[0][0].keep, 999);

  const cycle = {};
  cycle.self = cycle;
  await assert.rejects(router.call('echo', [cycle]), TypeError);
  assert.doesNotThrow(() => router.fire('ping', [cycle]));

  // An own __proto__ property must remain an own enumerable property just as JSON.parse(JSON.stringify()) keeps it.
  const withProto = {};
  Object.defineProperty(withProto, '__proto__', { value: { marker: 7 }, enumerable: true });
  await router.call('echo', [withProto]);
  const echoedProto = seen[seen.length - 1][0];
  assert.equal(Object.hasOwn(echoedProto, '__proto__'), true, 'own __proto__ key is preserved');
  assert.deepEqual(Object.getOwnPropertyDescriptor(echoedProto, '__proto__')?.value, { marker: 7 });
  assert.equal(Object.getPrototypeOf(echoedProto), Object.prototype);
});
