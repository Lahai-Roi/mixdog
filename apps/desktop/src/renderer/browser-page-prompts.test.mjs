import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';
import { BrowserPagePrompts } from './BrowserPagePrompts.tsx';
import { t } from './i18n.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function render(context) {
  const { dom } = installTestDom(null, {
    html: '<!doctype html><html><body><main></main></body></html>',
    expose: ['HTMLElement', 'Node'],
    actEnvironment: false,
  });
  const root = createRoot(document.querySelector('main'));
  context.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
  });
  return (props) => act(async () => root.render(React.createElement(BrowserPagePrompts, props)));
}

const chooser = (id, devices) => ({
  url: 'https://launcher.test/app',
  dialog: {
    id,
    type: 'permission',
    message: '',
    permission: { origin: 'https://launcher.test', keys: ['hid'], devices },
  },
});

test('a server that asks for a name and password gets them, or the refusal, from the card', async (context) => {
  const show = render(context);
  const sent = [];
  const control = async (action) => sent.push(action);
  const frame = (id) => ({
    url: 'about:blank',
    dialog: { id, type: 'sign-in', message: '', signIn: { host: '192.168.0.1:8080' } },
  });
  await show({ frame: frame('sign_in_1'), control });
  const field = (label) => document.querySelector(`input[aria-label="${label}"]`);
  assert.equal(document.querySelector('h3').textContent, t('Sign in to {{name}}', { name: '192.168.0.1:8080' }));
  assert.equal(document.activeElement, field(t('Username')));
  assert.equal(field(t('Password')).type, 'password');
  field(t('Username')).value = 'admin';
  field(t('Password')).value = 'pw';
  await act(async () => document.querySelector('footer .primary').click());
  assert.deepEqual(sent, [
    {
      ...{ type: 'answer-dialog', requestId: 'sign_in_1', accept: true, promptText: '' },
      ...{ username: 'admin', password: 'pw' },
    },
  ]);
  assert.equal(field(t('Password')).value, '', 'the password does not stay in the pane');
  await act(async () => document.querySelector('footer button:not(.primary)').click());
  assert.deepEqual(sent.at(-1), { type: 'answer-dialog', requestId: 'sign_in_1', accept: false });
});

test('the card says why a password is asked for again, that a proxy asks, and that others could read it', async (context) => {
  const show = render(context);
  const told = async (id, signIn) => {
    const dialog = { id, type: 'sign-in', message: '', signIn: { host: 'nas.lan', ...signIn } };
    await show({ frame: { url: 'about:blank', dialog }, control: async () => {} });
    return document.querySelector('.mx-dialog-body p')?.textContent;
  };
  assert.equal(await told('sign_in_1', {}), undefined);
  assert.equal(
    await told('sign_in_2', { refused: true, plain: true }),
    [
      t('The password was not accepted. Check it and try again.'),
      t('This connection is not encrypted. Others on the network could read the password.'),
    ].join('\n')
  );
  assert.equal(
    await told('sign_in_3', { proxy: true }),
    t('The proxy of your connection asks for this, not the site.')
  );
});

test('a HID chooser connects only the device a person picks', async (context) => {
  const show = render(context);
  const sent = [];
  const control = async (action) => sent.push(action);
  const devices = [
    { id: 'hid-1', name: 'Keyboard' },
    { id: 'hid-2', name: '' },
  ];
  await show({ frame: chooser('permission_1', devices), control });
  const connect = () => document.querySelector('footer .primary');
  const radios = () => [...document.querySelectorAll('.browser-device-list input[type="radio"]')];
  assert.equal(connect().textContent, t('Connect'));
  assert.equal(connect().disabled, true, 'nothing is connected before a pick');
  assert.deepEqual(
    radios().map((radio) => radio.closest('label').textContent),
    ['Keyboard', t('Unknown device')]
  );
  await act(async () => radios()[1].click());
  assert.equal(radios()[1].checked, true);
  assert.equal(connect().disabled, false);

  // The picked device was unplugged: the pick goes with it.
  await show({ frame: chooser('permission_1', devices.slice(0, 1)), control });
  assert.equal(connect().disabled, true);
  await act(async () => radios()[0].click());
  await act(async () => connect().click());
  assert.deepEqual(sent, [
    { type: 'answer-dialog', requestId: 'permission_1', accept: true, promptText: '', deviceId: 'hid-1' },
  ]);

  // A new chooser starts unpicked; with no devices it says how to add one.
  await show({ frame: chooser('permission_2', []), control });
  assert.equal(
    document.querySelector('.browser-device-empty').textContent,
    t('No devices to connect. Connect a device to this PC and it appears here.')
  );
  assert.equal(connect().disabled, true);
  await act(async () => document.querySelector('footer button:not(.primary)').click());
  assert.deepEqual(sent.at(-1), { type: 'answer-dialog', requestId: 'permission_2', accept: false });
});
