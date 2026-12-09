const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const MOD = require(path.join(__dirname, '..', 'src', 'decisionMemo.js'));

test('repeated identical content reuses the same decision', () => {
  const memo = MOD.createMemo(20000, t => String(t));
  memo.set('report.pdf:text', 'continue');
  assert.equal(memo.get('report.pdf:text'), 'continue');
  assert.equal(memo.get('other'), '');
});

test('a cancel decision is remembered so follow-up events stay cancelled', () => {
  const memo = MOD.createMemo(20000, t => String(t));
  memo.set('1+1等于几', 'cancel');
  assert.equal(memo.get('1+1等于几'), 'cancel');
});

test('decisions expire after the TTL', async () => {
  const memo = MOD.createMemo(30, t => String(t));
  memo.set('x', 'continue');
  assert.equal(memo.get('x'), 'continue');
  await new Promise(r => setTimeout(r, 45));
  assert.equal(memo.get('x'), '');
});

test('optimized prompt text gets its own memo entry', () => {
  const memo = MOD.createMemo(20000, t => String(t));
  memo.set('请问1+1等于几', 'continue');
  memo.set('1+1等于几', 'continue');
  assert.equal(memo.get('请问1+1等于几'), 'continue');
  assert.equal(memo.get('1+1等于几'), 'continue');
});

test('a per-decision TTL expires independently of the default window', async () => {
  const memo = MOD.createMemo(20000, t => String(t));
  memo.set('short', 'continue', 40);
  memo.set('long', 'cancel');
  assert.equal(memo.get('short'), 'continue');
  assert.equal(memo.get('long'), 'cancel');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(memo.get('short'), '', 'continue must not linger beyond one event burst');
  assert.equal(memo.get('long'), 'cancel', 'cancel keeps the 20s window');
});
