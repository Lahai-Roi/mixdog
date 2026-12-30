import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { ASSETS, asset } from './page-assets.test-helper.mjs';
import { APPROVAL_RULES, approvalInspectExpression } from './approval-inspect.ts';
import { BROWSER_FRAME_HAS_TRANSFORM } from './frame-transform.ts';
import {
  PAYMENT_PROCESSOR_FRAME_HOSTS,
  paymentEvidenceExpression,
  paymentEvidenceRefFunction,
} from './payment-evidence.ts';
import { BROWSER_STABLE_RECT } from './stable-rect.ts';

/** A file holding several sources starts each with a `//@@ <export name>` line. */
function sections(name) {
  const parts = asset(name).split(/^\/\/@@ (\S+)\n/m);
  assert.equal(parts[0], '', `${name} starts with a section marker`);
  const result = {};
  for (let index = 1; index < parts.length; index += 2) result[parts[index]] = parts[index + 1].replace(/\n$/, '');
  return result;
}

function fill(text, values) {
  let result = text;
  for (const [placeholder, value] of Object.entries(values)) {
    assert.ok(result.includes(placeholder), `placeholder ${placeholder} is used`);
    result = result.split(placeholder).join(value);
  }
  assert.equal(/__MIXDOG_[A-Z_]+__/.test(result), false, 'no placeholder is left unfilled');
  return result;
}

// ref-point-probe.ts keeps its source private: read it out of the file.
function refPointProbeSource() {
  const text = fs.readFileSync(new URL('./ref-point-probe.ts', import.meta.url), 'utf8');
  const match = text.match(/const REF_POINT_PROBE = `([\s\S]*?)`;\n\nasync function/);
  assert.ok(match, 'REF_POINT_PROBE is found');
  return new Function('BROWSER_STABLE_RECT', 'BROWSER_FRAME_HAS_TRANSFORM', `return \`${match[1]}\``)(
    BROWSER_STABLE_RECT,
    BROWSER_FRAME_HAS_TRANSFORM
  );
}

test('payment-evidence asset equals the frame expressions and the ref function', () => {
  const filled = (mode) =>
    fill(asset('payment-evidence.js'), {
      __MIXDOG_ACCNAME__: asset('accessible-name.js'),
      __MIXDOG_HOSTS__: JSON.stringify(PAYMENT_PROCESSOR_FRAME_HOSTS),
      __MIXDOG_COMMIT_LABEL__: JSON.stringify(APPROVAL_RULES.commitControlLabel),
      __MIXDOG_CARD_PAGE_PAY_LABEL__: JSON.stringify(APPROVAL_RULES.cardPagePayLabel),
      __MIXDOG_PAY_BUTTON_LABEL__: JSON.stringify(APPROVAL_RULES.payButtonLabel),
      __MIXDOG_CHECKOUT_ENTRY_LABEL__: JSON.stringify(APPROVAL_RULES.checkoutEntryLabel),
      __MIXDOG_TARGET__: mode,
    });
  assert.equal(filled('null'), paymentEvidenceExpression(true));
  assert.equal(filled("'__page_card__'"), paymentEvidenceExpression(false));
  assert.equal(`function() { return ${filled("'__this__'")}; }`, paymentEvidenceRefFunction());
});

test('every asset parses as page JavaScript once its placeholders are filled', () => {
  // custom-control.js and accessible-name.js are shared statement heads spliced in at
  // __MIXDOG_CUSTOM_CONTROL__ and __MIXDOG_ACCNAME__: they parse as part of their host scripts, not standalone.
  const head = asset('custom-control.js');
  const accname = asset('accessible-name.js');
  const filled = (text) =>
    text
      .replace(/__MIXDOG_CUSTOM_CONTROL__/g, () => head)
      .replace(/__MIXDOG_ACCNAME__/g, () => accname)
      .replace(/__MIXDOG_[A-Z_]+__/g, '(function() {})');
  const files = fs.readdirSync(ASSETS).filter((name) => name.endsWith('.js'));
  assert.equal(files.length, 19);
  for (const name of files.filter((file) => file !== 'custom-control.js' && file !== 'accessible-name.js')) {
    const bodies = asset(name).includes('//@@ ') ? Object.values(sections(name)) : [asset(name)];
    for (const body of bodies) {
      assert.doesNotThrow(() => new vm.Script(`(async () => (${filled(body)}))`), `${name} parses`);
    }
  }
});
