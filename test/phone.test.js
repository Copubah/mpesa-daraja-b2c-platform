const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeKenyanPhone } = require('../src/utils/phone');

test('normalizes Kenyan mobile formats', () => {
  assert.equal(normalizeKenyanPhone('0712345678'), '254712345678');
  assert.equal(normalizeKenyanPhone('0112345678'), '254112345678');
  assert.equal(normalizeKenyanPhone('+254712345678'), '254712345678');
  assert.equal(normalizeKenyanPhone('254112345678'), '254112345678');
});

test('rejects invalid phone numbers', () => {
  assert.throws(() => normalizeKenyanPhone('12345'), /Kenyan mobile number/);
  assert.throws(() => normalizeKenyanPhone('254812345678'), /Kenyan mobile number/);
});
