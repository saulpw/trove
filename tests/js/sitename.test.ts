import './domstub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { siteName } from '../../src/sitename';

test('site name is the hostname less its TLD', () => {
  assert.equal(siteName('goodlinks.pw'), 'goodlinks');
  assert.equal(siteName('trove.saul.pw'), 'trove.saul');
  assert.equal(siteName('localhost'), 'trove');
  assert.equal(siteName('127.0.0.1'), 'trove');
});
