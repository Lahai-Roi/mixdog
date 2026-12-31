import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

const { restore } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
});
after(restore);

const {
  appearsIn,
  applyPreset,
  DEFAULT_CONTEXT_FACE,
  DEFAULT_USAGE_FACE,
  editUsageFace,
  getComposerLayout,
  hidingOrder,
  moveInHiding,
  hasFirstPlaces,
  moveItem,
  PRESET_IDS,
  phoneLook,
  placeOf,
  presetOf,
  SCENE_PRESETS,
  setComposerLayout,
  usageFaceOf,
} = await import('./composer-layout.ts');
const { composerView, SESSION_CONTEXT } = await import('./composer-surface-layout.ts');

const KEY = 'mixdog.desktop.composer-layout.v1';
const store = (value, key = KEY) =>
  window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
const stored = (key = KEY) => JSON.parse(window.localStorage.getItem(key));
const detail = () => applyPreset(getComposerLayout(), 'detail');
const at = (layout, place) => layout.places[place].map((capsule) => capsule.join(' '));

const drawn = (layout) => Object.fromEntries(Object.entries(layout.places).filter(([, capsules]) => capsules.length));

beforeEach(() => window.localStorage.clear());

const ISLAND = ['goal', 'agents', 'shells', 'line:1', 'branch', 'files', 'git'];
const CONTROLS = ['route', 'line:2', 'model'];
const STATUS = ['tokens', 'dot:1', 'speed', 'dot:2', 'cache', 'context'];
const PICKERS = ['project', 'route', 'branch'];
const FREEDOG = [
  {
    scene: 'conversation',
    phone: false,
    key: KEY,
    places: { 'island-mid': [ISLAND], 'composer-right': [CONTROLS], 'below-right': [STATUS] },
  },
  {
    scene: 'conversation',
    phone: true,
    key: 'mixdog.desktop.phone-composer-layout.v1',
    places: { 'island-mid': [ISLAND], 'composer-left': [CONTROLS], 'below-right': [STATUS] },
  },
  {
    scene: 'new-task',
    phone: false,
    key: 'mixdog.desktop.new-task-composer-layout.v1',
    places: { 'composer-right': [['model']], 'below-left': [PICKERS], 'below-right': [['context']] },
  },
  {
    scene: 'new-task',
    phone: true,
    key: 'mixdog.desktop.phone-new-task-composer-layout.v1',
    places: { 'island-start': [PICKERS], 'composer-left': [['model']] },
  },
];

for (const { scene, phone, key, places } of FREEDOG) {
  test(`freedog is the first layout of a ${phone ? 'phone' : 'PC'}'s ${scene} and reads back by its name`, () => {
    // The style an earlier version stored no longer decides.
    window.localStorage.setItem('mixdog.desktop.composer-style.v1', 'simple');
    const first = getComposerLayout(scene, phone);
    assert.deepEqual(drawn(first), places);
    assert.equal(hasFirstPlaces(first, scene, phone), true);
    assert.equal(presetOf(first, scene, phone), 'freedog');
    assert.equal(phoneLook(first, scene), null);
    assert.equal(getComposerLayout(scene, phone), first);

    const other = applyPreset(first, 'two', scene, phone);
    setComposerLayout(other, scene, phone);
    assert.equal(presetOf(getComposerLayout(scene, phone), scene, phone), 'two');
    assert.equal(hasFirstPlaces(other, scene, phone), false);

    setComposerLayout(applyPreset(other, 'freedog', scene, phone), scene, phone);
    assert.equal(stored(key).preset, 'freedog');
    assert.equal(stored(key).places, undefined);
    assert.deepEqual(getComposerLayout(scene, phone), first);

    setComposerLayout(moveItem(first, 'model', null), scene, phone);
    assert.equal(stored(key).preset, undefined);
    assert.equal(presetOf(getComposerLayout(scene, phone), scene, phone), null);
  });
}

test('each scene offers freedog first, and every preset is told from the others in both forms', () => {
  assert.deepEqual(SCENE_PRESETS, {
    conversation: ['freedog', 'simple', 'basic', 'detail', 'two'],
    'new-task': ['freedog', 'basic', 'two'],
  });
  for (const scene of ['conversation', 'new-task'])
    for (const phone of [false, true])
      for (const preset of SCENE_PRESETS[scene])
        assert.equal(presetOf(applyPreset(getComposerLayout(), preset, scene, phone), scene, phone), preset);
});

test('the project and branch lead the line under the field in every look but simple, on a PC and on a phone', () => {
  for (const phone of [false, true]) {
    const below = (layout, surface = {}) =>
      at(composerView(layout, { phone, sessionContext: true, ...surface }).layout, 'below-left');
    const first = getComposerLayout('conversation', phone);
    assert.deepEqual(below(first), [SESSION_CONTEXT]);
    for (const preset of PRESET_IDS) {
      const [line = ''] = below(applyPreset(first, preset, 'conversation', phone));
      assert.equal(line.startsWith(SESSION_CONTEXT), preset !== 'simple', `${preset}, phone ${phone}`);
    }
    assert.deepEqual(below(first, { chat: true }), []);
  }
});

test("a phone's route and model keep each other company in the field until the user orders what hides there", () => {
  const phone = getComposerLayout('conversation', true);
  const view = (layout, surface = { phone: true }) => {
    const { keep, shares } = composerView(layout, surface);
    return { keep, shares };
  };
  const apart = { keep: [], shares: false };
  assert.deepEqual(view(phone), { keep: ['route', 'model'], shares: true });
  assert.deepEqual(view(getComposerLayout(), {}), apart);
  assert.deepEqual(view(moveInHiding(phone, 'composer', 'model', 0)), apart);
  assert.deepEqual(view(moveItem(phone, 'context', { place: 'composer-right', beside: 0 })), apart);
  assert.deepEqual(view(moveItem(phone, 'route', { place: 'composer-right', beside: 0 })), apart);
  assert.deepEqual(view(phone, { phone: true, chat: true }), apart);
});

test('a preset is stored by name until its places change, and what is stored reads back the same', () => {
  setComposerLayout(editUsageFace(detail(), 'claude', { reset: 'clock', limits: 'most' }));
  assert.equal(usageFaceOf(getComposerLayout(), 'claude').limits, 'most');
  assert.equal(stored().preset, 'detail');
  assert.equal(stored().places, undefined);
  let own = moveItem(getComposerLayout(), 'cost', { place: 'island-end', beside: 0 });
  own = { ...moveInHiding(own, 'island', 'goal', 0), hideIslandBesidePanel: true };
  assert.equal(setComposerLayout(own), true);
  assert.equal(stored().preset, undefined);
  assert.deepEqual(getComposerLayout(), own);
  assert.equal(getComposerLayout(), getComposerLayout());
});

test('ids this version does not know are kept through reading, editing and storing', () => {
  store({ places: { 'island-mid': [['goal', 'line:1', 'weather'], ['moon']] }, hiding: { island: ['moon', 'goal'] } });
  const read = getComposerLayout();
  assert.deepEqual(at(read, 'island-mid'), ['goal line:1 weather', 'moon']);
  assert.deepEqual(hidingOrder(read, 'island'), ['goal']);
  setComposerLayout(moveItem(read, 'git', { place: 'island-mid', capsule: 0, index: 1 }));
  assert.deepEqual(stored().places['island-mid'], [['goal', 'git', 'line:1', 'weather'], ['moon']]);
  assert.deepEqual(stored().hiding.island, ['moon', 'goal']);
});

test('a layout stored before schedules and Studio had elements reads as it was, and takes them where they are put', () => {
  const places = { 'island-mid': [['goal', 'others']], 'below-left': [['time', 'cost']] };
  store({ places, hiding: { island: ['others', 'goal'] } });
  const read = getComposerLayout();
  assert.deepEqual([at(read, 'island-mid'), at(read, 'below-left')], [['goal others'], ['time cost']]);
  assert.deepEqual(hidingOrder(read, 'island'), ['others', 'goal']);
  let own = moveItem(read, 'schedule', { place: 'island-end', beside: 0 });
  own = moveItem(own, 'studio', { place: 'below-left', capsule: 0, index: 1 });
  setComposerLayout(own);
  const next = getComposerLayout();
  assert.deepEqual([at(next, 'island-end'), at(next, 'below-left')], [['schedule'], ['time studio cost']]);
  assert.deepEqual(hidingOrder(next, 'below'), ['cost', 'time', 'studio']);
  assert.deepEqual(hidingOrder(next, 'island'), ['schedule', 'others', 'goal']);
  assert.deepEqual(stored().places['island-end'], [['schedule']]);
  for (const id of ['schedule', 'studio']) {
    assert.ok(appearsIn(id, 'new-task'), id);
    for (const preset of PRESET_IDS)
      assert.equal(placeOf(applyPreset(read, preset), id), null, `${preset} has no ${id}`);
  }
});

test('broken data reads as the nearest sound layout', () => {
  for (const broken of ['{', '[]', '7', '{"preset":"gone"}', '{"places":[]}']) {
    store(broken);
    assert.deepEqual(getComposerLayout(), applyPreset(detail(), 'freedog'), broken);
  }
  store({
    places: {
      'island-mid': [['goal', 'goal', 4, ''], 'git', ['line:1'], ['git']],
      'below-left': [['git', 'model'], ['cost']],
      nowhere: [['time']],
    },
    hiding: { island: 'goal' },
    usage: { claude: { graph: 'spiral', amount: null, limits: [], order: ['reset', 'tail', 'logo'] }, codex: 1 },
    context: { graph: null },
    hideIslandBesidePanel: 'no',
  });
  const layout = getComposerLayout();
  assert.deepEqual(at(layout, 'island-mid'), ['goal', 'git']);
  assert.deepEqual(at(layout, 'below-left'), ['model cost']);
  assert.equal(placeOf(layout, 'time'), null);
  assert.deepEqual(layout.hiding, {});
  assert.deepEqual(layout.usage, {
    claude: { ...DEFAULT_USAGE_FACE, amount: null, order: ['reset', 'logo', 'name', 'graph', 'amount'] },
    codex: DEFAULT_USAGE_FACE,
  });
  assert.deepEqual(layout.context, DEFAULT_CONTEXT_FACE);
  assert.equal(layout.hideIslandBesidePanel, false);
});
