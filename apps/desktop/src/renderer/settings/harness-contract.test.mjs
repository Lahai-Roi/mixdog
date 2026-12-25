import assert from 'node:assert/strict';
import test from 'node:test';

const {
  checkRuleBody,
  draftSections,
  editDefault,
  editedAssignment,
  editRole,
  harnessPin,
  INHERITED,
  lineDiff,
  markerTools,
  parseHarnessActive,
  parseHarnessListing,
  parseHarnessPreset,
  parseHarnessRule,
  parseRequestSnapshot,
  presetAppliesToRole,
  presetCarriesLeadIdentity,
  presetIdFor,
  prunedRoleOverrides,
  rebaseEdits,
  revisionDrift,
  savedAssignment,
  settledEdits,
} = await import('./harness-contract.ts');

const LIST = [
  { group: 'delegation', id: 'none', label: 'Solo', body: 'x', revision: 'r' },
  { group: 'harness', id: 'active', presetId: 'freedog', revision: 'act-1' },
  {
    group: 'harness',
    id: 'freedog',
    label: 'Freedog',
    shipped: true,
    readOnly: true,
    active: false,
    base: 'mixdog',
    mode: 'replace',
    disabled: ['shared/25-plan'],
    appliesTo: { roles: ['lead'] },
    inertKeys: ['tools', 'skills'],
    revision: 'fd-1',
    contentRevision: 'fd-c1',
  },
  { group: 'harness', id: 'mixdog', label: 'Mixdog 기본', shipped: true, mode: 'none', disabled: [], revision: 'm-1' },
  {
    group: 'harness',
    id: 'my-lite',
    label: 'My Lite',
    base: 'freedog',
    mode: 'replace',
    revision: 'ml-1',
    problem: 'invalid',
    diagnostics: ['bad key'],
  },
];

test('the listing keeps only harness items, marks the active preset, and is empty for an older core', () => {
  const listing = parseHarnessListing(LIST);
  assert.equal(listing.active.presetId, 'freedog');
  assert.equal(listing.active.revision, 'act-1');
  assert.deepEqual(
    listing.presets.map((preset) => [preset.id, preset.active, preset.readOnly]),
    [
      ['freedog', true, true],
      ['mixdog', false, true],
      ['my-lite', false, false],
    ]
  );
  assert.equal(listing.presets[2].problem, 'invalid');
  assert.deepEqual(listing.presets[2].diagnostics, ['bad key']);
  assert.deepEqual(parseHarnessListing(LIST.slice(0, 1)), { active: undefined, presets: [], archivedIds: [] });
  assert.deepEqual(parseHarnessListing(undefined), { active: undefined, presets: [], archivedIds: [] });
  assert.deepEqual(parseHarnessListing({ error: 'boom' }), { active: undefined, presets: [], archivedIds: [] });
});

test('role overrides parse only on a core that reports them; preset items carry their assigned roles', () => {
  const legacy = parseHarnessActive({ group: 'harness', id: 'active', presetId: 'freedog', revision: 'a' });
  assert.equal('roleOverrides' in legacy, false, 'an older core leaves the field out');
  const none = parseHarnessActive({ group: 'harness', id: 'active', presetId: 'freedog', roleOverrides: {} });
  assert.deepEqual(none.roleOverrides, {});
  const some = parseHarnessActive({
    group: 'harness',
    id: 'active',
    presetId: 'freedog',
    roleOverrides: { worker: 'my-lite', reviewer: '', 'custom-role': 'freedog', bad: 3 },
  });
  assert.deepEqual(some.roleOverrides, { worker: 'my-lite', 'custom-role': 'freedog' });
  assert.deepEqual(parseHarnessPreset({ ...LIST[2], activeRoles: ['worker', 7] }).activeRoles, ['worker']);
  assert.equal('activeRoles' in parseHarnessPreset(LIST[2]), false);
});

test('a preset steers a role it lists; @assigned takes delegated roles only by explicit override; mixdog takes all', () => {
  const preset = (roles) => parseHarnessPreset({ group: 'harness', id: 'p', ...(roles && { appliesTo: { roles } }) });
  const assigned = preset(['lead', '@assigned']);
  assert.equal(presetAppliesToRole(assigned, 'lead', false), true);
  assert.equal(presetAppliesToRole(assigned, 'worker', false), false, 'a default preset stays Lead-only');
  assert.equal(presetAppliesToRole(assigned, 'worker', true), true);
  assert.equal(presetAppliesToRole(preset(['@assigned']), 'lead', true), false, '@assigned never takes the Lead');
  const listed = preset(['lead', 'reviewer']);
  assert.equal(presetAppliesToRole(listed, 'reviewer', false), true);
  assert.equal(presetAppliesToRole(listed, 'worker', true), false);
  assert.equal(presetAppliesToRole(preset(), 'lead', false), true, 'no roles listed is Lead-only');
  assert.equal(presetAppliesToRole(preset(), 'worker', true), false);
  const mixdog = parseHarnessPreset({ group: 'harness', id: 'mixdog', appliesTo: { roles: [] } });
  assert.equal(presetAppliesToRole(mixdog, 'worker', false), true);
  assert.deepEqual(prunedRoleOverrides({ worker: 'freedog', reviewer: '', lead: undefined }), { worker: 'freedog' });
  const broken = parseHarnessPreset({ group: 'harness', id: 'broken', appliesTo: { roles: ['lead'] } });
  assert.equal(presetAppliesToRole(broken, 'lead', false), true);
  assert.equal(presetAppliesToRole(broken, 'lead', false), true, 'the cached role set answers again');
});

test('assignment edits record what they replaced, settle away when they match, and rebase onto a newer save', () => {
  const saved = savedAssignment(
    parseHarnessActive({ group: 'harness', id: 'active', presetId: 'freedog', roleOverrides: { reviewer: 'my-lite' } })
  );
  assert.deepEqual(savedAssignment(undefined), { presetId: 'mixdog', overrides: {} });
  let edits = editRole(undefined, saved, 'worker', 'freedog');
  edits = editRole(edits, saved, 'reviewer', INHERITED);
  edits = editRole(edits, saved, 'lead', 'my-lite');
  edits = editDefault(edits, saved, 'my-lite');
  assert.deepEqual(edits.roles.reviewer, { to: INHERITED, from: 'my-lite' });
  assert.deepEqual(editedAssignment(saved, edits), {
    presetId: 'my-lite',
    overrides: { worker: 'freedog', lead: 'my-lite' },
  });
  assert.equal(settledEdits(editRole(undefined, saved, 'reviewer', 'my-lite'), saved), undefined, 'no-op edit');
  assert.equal(settledEdits(editDefault(undefined, saved, 'freedog'), saved), undefined);
  assert.equal(editRole(edits, saved, 'worker', 'my-lite').roles.worker.from, INHERITED, 'the first replaced value stays');

  // Another device set the Lead to Freedog, the default to Mixdog, and dropped the reviewer override meanwhile.
  const latest = { presetId: 'mixdog', overrides: { lead: 'freedog' } };
  const { edits: rebased, clashes } = rebaseEdits(edits, latest);
  assert.deepEqual(clashes, { presetId: true, roles: ['lead'] });
  assert.deepEqual(editedAssignment(latest, rebased), {
    presetId: 'mixdog',
    overrides: { lead: 'freedog', worker: 'freedog' },
  });
  assert.deepEqual(Object.keys(rebased.roles), ['worker'], 'a field both sides agree on is settled, not a clash');
  assert.deepEqual(rebaseEdits(undefined, latest), { edits: undefined, clashes: { presetId: false, roles: [] } });
});

test('a preset answer carries its blocks; malformed entries are dropped, fields default safely', () => {
  const preset = parseHarnessPreset({
    ...LIST[2],
    blocks: [
      { id: 'shared/00-core', dir: 'shared', source: 'preset', bytes: 1234, tools: ['agent', 3] },
      { id: 'lead/LEAD', locked: true, bytes: 'x' },
      null,
      { dir: 'shared' },
    ],
  });
  assert.equal(preset.blocks.length, 2);
  assert.deepEqual(preset.blocks[0].tools, ['agent']);
  assert.equal(preset.blocks[1].dir, 'lead');
  assert.equal(preset.blocks[1].locked, true);
  assert.equal(preset.blocks[1].bytes, 0);
  assert.equal(parseHarnessPreset({ group: 'harness', id: 'active' }), undefined);
  assert.equal(parseHarnessPreset({ group: 'rule', id: 'x' }), undefined);
});

test('a rule answer parses, deriving preset and block from its id when absent', () => {
  const rule = parseHarnessRule({
    group: 'rule',
    id: 'my-lite/shared/00-core',
    body: 'a',
    defaultBody: 'b',
    revision: 'r1',
  });
  assert.equal(rule.presetId, 'my-lite');
  assert.equal(rule.blockId, 'shared/00-core');
  assert.equal(rule.label, 'shared/00-core');
  assert.equal(parseHarnessRule({ group: 'harness', id: 'x' }), undefined);
});

test('a clone id follows the core grammar, avoids reserved and taken ids', () => {
  assert.equal(presetIdFor('My Lite', []), 'my-lite');
  assert.equal(presetIdFor('My Lite', ['my-lite']), 'my-lite-2');
  assert.equal(presetIdFor('내 프리셋', []), 'preset-1');
  assert.equal(presetIdFor('내 프리셋', ['preset-1']), 'preset-2');
  assert.equal(presetIdFor('Freedog', []), 'freedog-2');
  assert.equal(presetIdFor('Active', []), 'active-2');
  assert.match(presetIdFor('x'.repeat(80), []), /^[a-z0-9][a-z0-9-]{0,31}$/);
  assert.equal(presetIdFor('con', []), 'con-2', 'Windows reserves the name: such a preset could not be exported');
  const { archivedIds } = parseHarnessListing([{ ...LIST[1], archivedIds: ['preset-1'] }]);
  assert.equal(presetIdFor('내 프리셋', archivedIds), 'preset-2', 'an archived id is not given again');
  assert.equal(presetIdFor('--Über  Fast!!--', []), 'uber-fast');
});

test('marker lines parse like the core: names trimmed and lower-cased', () => {
  assert.deepEqual(markerTools('<!-- tools: recall, Memory -->'), ['recall', 'memory']);
  assert.deepEqual(markerTools('  <!--tools:agent-->  '), ['agent']);
  assert.equal(markerTools('<!-- tools: agent --> trailing'), null);
  assert.equal(markerTools('- plain line'), null);
});

test('the client checks refuse a LEAD without its identity line and a broken marker, and warn on a dropped tool', () => {
  const lead = '# Lead\n\n- You are Mixdog, a coding agent.\n- More.\n<!-- tools: agent -->\n- Delegate.';
  assert.deepEqual(checkRuleBody('lead/LEAD', lead, lead), { errors: [], missingTools: [] });
  assert.deepEqual(checkRuleBody('lead/LEAD', lead.replace('- You are Mixdog, a coding agent.\n', ''), lead).errors, [
    { kind: 'identity' },
  ]);
  assert.deepEqual(checkRuleBody('lead/LEAD', '- You are Mixdog, a coding agent.', lead).errors, [
    { kind: 'identity' },
  ]);
  assert.deepEqual(checkRuleBody('shared/00-core', 'no identity needed', '').errors, []);
  assert.deepEqual(checkRuleBody('shared/00-core', 'a\n<!-- tools: agent\nb', '').errors, [
    { kind: 'marker', line: 2, text: '<!-- tools: agent' },
  ]);
  assert.deepEqual(checkRuleBody('shared/00-core', '  \n', '').errors, [{ kind: 'empty' }]);
  assert.deepEqual(checkRuleBody('shared/00-core', 'a\0b', '').errors, [{ kind: 'nul' }]);
});

// harness.rs `rule_body_problems`: the trimmed body for the identity line; a line that opens with `<!--` and
// mentions "tools" in any case must be a well-formed marker; the empty and NUL checks stand alone.
test('the client checks mirror the core: marker detection, identity on the trimmed body, CRLF lines', () => {
  const marker = (text) => checkRuleBody('shared/00-core', text, '').errors;
  assert.deepEqual(marker('a\n<!-- tools agent -->'), [{ kind: 'marker', line: 2, text: '<!-- tools agent -->' }]);
  assert.deepEqual(marker('<!-- TOOLS: agent -->'), [{ kind: 'marker', line: 1, text: '<!-- TOOLS: agent -->' }]);
  assert.deepEqual(marker('  <!-- Tools list: agent -->\r\nb'), [
    { kind: 'marker', line: 1, text: '<!-- Tools list: agent -->' },
  ]);
  assert.deepEqual(marker('a <!-- tools: x --> b'), [], 'a line that does not open with <!-- is plain text');
  assert.deepEqual(marker('<!-- a note -->'), [], 'a comment without "tools" is plain text');
  assert.deepEqual(marker('<!-- tools: a, b -->\r\nText.'), []);
  const lead = (text) => checkRuleBody('lead/LEAD', text, '').errors;
  assert.deepEqual(lead('- You are Mixdog, a coding agent.\n'), [{ kind: 'identity' }], 'nothing after it');
  assert.deepEqual(lead('- You are Mixdog, a coding agent.\n   \n'), [{ kind: 'identity' }]);
  assert.deepEqual(lead('# Lead\r\n\r\n- You are Mixdog, a coding agent.\r\n- More.'), []);
  assert.deepEqual(lead('\n\n- You are Mixdog, a coding agent.\n- More.\n\n'), []);
  assert.deepEqual(lead('\0- You are Mixdog, a coding agent.\n- More.'), [{ kind: 'nul' }], 'NUL alone');
  assert.deepEqual(lead(' \n '), [{ kind: 'empty' }], 'empty alone');
  const base = '<!-- tools: recall, memory -->\n- Recall.\n<!-- tools: visualize -->\n- Show.';
  assert.deepEqual(checkRuleBody('shared/80-memory', '<!-- tools: memory -->\n- Recall.', base).missingTools, [
    'recall',
    'visualize',
  ]);
});

// harness.rs `composes_lead_identity`: an enabled `lead/identity` block with text carries the identity for the whole
// composition, as Mixdog default's clones do in v1.5.8; then `lead/LEAD` need not repeat the line.
test('an enabled lead/identity block lifts the identity line from LEAD; without one the line is still required', () => {
  const lead = '# Lead\n\n- Delegate.';
  assert.deepEqual(checkRuleBody('lead/LEAD', lead, lead, { leadIdentityProvided: true }).errors, []);
  assert.deepEqual(checkRuleBody('lead/LEAD', lead, lead, { leadIdentityProvided: false }).errors, [
    { kind: 'identity' },
  ]);
  assert.deepEqual(checkRuleBody('lead/LEAD', lead, lead).errors, [{ kind: 'identity' }], 'off by default');
  assert.deepEqual(
    checkRuleBody('lead/LEAD', '  \n', lead, { leadIdentityProvided: true }).errors,
    [{ kind: 'empty' }],
    'the other checks still apply'
  );
  assert.deepEqual(checkRuleBody('lead/LEAD', 'a\n<!-- tools: agent', lead, { leadIdentityProvided: true }).errors, [
    { kind: 'marker', line: 2, text: '<!-- tools: agent' },
  ]);

  const block = (id, extra = {}) => ({ id, dir: id.split('/')[0], disabled: false, bytes: 40, ...extra });
  assert.equal(presetCarriesLeadIdentity([block('lead/identity'), block('lead/LEAD')]), true);
  assert.equal(presetCarriesLeadIdentity([block('lead/identity', { disabled: true }), block('lead/LEAD')]), false);
  assert.equal(presetCarriesLeadIdentity([block('lead/identity', { bytes: 0 })]), false, 'an empty file carries none');
  assert.equal(presetCarriesLeadIdentity([block('lead/LEAD'), block('shared/00-core')]), false);
});

test('the draft preview joins enabled bodies per directory in file-name order with a blank line', () => {
  const blocks = [
    { id: 'lead/LEAD', dir: 'lead', disabled: false },
    { id: 'shared/10-b', dir: 'shared', disabled: false },
    { id: 'shared/10-b-x', dir: 'shared', disabled: false },
    { id: 'shared/00-a', dir: 'shared', disabled: false },
    { id: 'shared/25-plan', dir: 'shared', disabled: true },
    { id: 'shared/30-empty', dir: 'shared', disabled: false },
    { id: 'routes/x', dir: 'routes', disabled: false },
  ];
  const bodies = {
    'lead/LEAD': 'L',
    'shared/10-b': 'B',
    'shared/10-b-x': 'BX',
    'shared/00-a': 'A',
    'shared/25-plan': 'P',
    'shared/30-empty': '',
  };
  assert.deepEqual(draftSections(blocks, bodies), [
    // "10-b-x.md" sorts before "10-b.md": '-' (0x2D) < '.' (0x2E), as the core sorts file names.
    { dir: 'shared', blockIds: ['shared/00-a', 'shared/10-b-x', 'shared/10-b'], text: 'A\n\nBX\n\nB' },
    { dir: 'routes', blockIds: [], text: '' },
    { dir: 'lead', blockIds: ['lead/LEAD'], text: 'L' },
  ]);
});

test('the line diff marks removed and added lines around common ones', () => {
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nx\nc\nd'), [
    { kind: 'same', text: 'a' },
    { kind: 'del', text: 'b' },
    { kind: 'add', text: 'x' },
    { kind: 'same', text: 'c' },
    { kind: 'add', text: 'd' },
  ]);
  assert.deepEqual(lineDiff('same', 'same'), [{ kind: 'same', text: 'same' }]);
});

test('the live snapshot reads system texts and tools; the pin reads header fields and the drift compares revisions', () => {
  assert.deepEqual(
    parseRequestSnapshot({
      tools: [],
      requestSnapshot: {
        provider: 'anthropic',
        model: 'm',
        system: ['rules', 7, 'env'],
        tools: [{ name: 'read', description: 'Read a file', inputSchema: {} }, { description: 'nameless' }],
      },
    }),
    {
      provider: 'anthropic',
      model: 'm',
      system: ['rules', 'env'],
      tools: [{ name: 'read', description: 'Read a file' }],
    }
  );
  assert.equal(parseRequestSnapshot({ tools: [] }), undefined);
  const pin = harnessPin(null, { harnessPresetId: 'freedog', harnessRevision: 'c1' }, { harnessAppliedRevision: 'c2' });
  assert.deepEqual(pin, { presetId: 'freedog', revision: 'c1', appliedRevision: 'c2' });
  assert.equal(revisionDrift(pin, 'c2'), 'current');
  assert.equal(revisionDrift(pin, 'c3'), 'behind');
  assert.equal(revisionDrift({ revision: 'c1' }, 'c1'), 'current');
  assert.equal(revisionDrift({}, 'c1'), 'unknown');
  assert.equal(revisionDrift(pin, ''), 'unknown');
});
