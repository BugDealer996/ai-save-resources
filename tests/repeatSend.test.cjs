const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Drives the real content.js with a stubbed background and dialog so we can
 * assert that "continue" is scoped to one send burst, while "cancel" is not.
 */
function createContent() {
  const seen = new Map();
  const outbound = [];
  const messageHandlers = [];
  let dialogCalls = 0;
  let currentDecision = 'continue';

  function background(type, msg) {
    switch (type) {
      case 'GET_STATE':
        return {
          ok: true,
          settings: {
            enabled: true, cacheEnabled: true, compressEnabled: true,
            optimizeSend: true, keepRecent: 2, compressRatio: 0.25
          }
        };
      case 'CACHE_LOOKUP': return { ok: true, hit: false, entry: null };
      case 'FIND_DUPLICATE':
        if (seen.has(msg.hash)) {
          return {
            ok: true, hit: true, exact: true, score: 1,
            entry: { preview: 'previous question', prompt: msg.text, tokens: 0 }
          };
        }
        return { ok: true, hit: false, exact: false, score: 0, entry: null };
      case 'RECORD_SEEN':
        seen.set(msg.hash, { hash: msg.hash, text: msg.text, scope: msg.scope });
        return { ok: true };
      default:
        return { ok: true };
    }
  }

  const documentStub = {
    body: { appendChild() {} },
    documentElement: { appendChild() {} },
    getElementById() { return null; },
    createElement() {
      return {
        className: '', innerHTML: '', title: '',
        classList: { add() {}, remove() {} },
        appendChild() {}
      };
    }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    TextEncoder,
    crypto: crypto.webcrypto,
    location: { href: 'https://chat.deepseek.com/a/chat/s/s1' },
    document: documentStub,
    chrome: {
      runtime: {
        sendMessage(msg, cb) {
          Promise.resolve().then(() => cb && cb(background(msg.type, msg)));
        },
        onMessage: { addListener() {} }
      },
      storage: { onChanged: { addListener() {} } }
    },
    DSR_SIMILARITY: require(path.join(ROOT, 'src', 'similarity.js')),
    DSR_DECISION_MEMO: require(path.join(ROOT, 'src', 'decisionMemo.js')),
    DSR_I18N: { t: k => k, lang: 'zh' },
    DSR_SITES: {
      match: () => ({ id: 'deepseek', name: 'DeepSeek' }),
      scope: () => 'deepseek|s1',
      conversationId: () => 's1',
      looksLikeChat: () => true
    },
    DSR_CONFIRM_DIALOG: {
      ask() {
        dialogCalls += 1;
        return Promise.resolve(currentDecision);
      },
      isOpen: () => false
    },
    addEventListener(type, fn) {
      if (type === 'message') messageHandlers.push(fn);
    },
    postMessage(data) { outbound.push(data); }
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const windowRef = vm.runInContext('window', sandbox); // contextified global proxy
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'content.js'), 'utf8'), sandbox);

  async function waitResult(id) {
    const start = Date.now();
    while (Date.now() - start < 3000) {
      const r = outbound.find(m => m && m.type === 'DSR_FETCH_RESULT' && m.id === id);
      if (r) return r;
      await sleep(5);
    }
    throw new Error('no DSR_FETCH_RESULT for ' + id);
  }

  let seq = 0;
  return {
    get dialogCalls() { return dialogCalls; },
    async send(text, decision) {
      currentDecision = decision;
      const id = 'send-' + (++seq);
      const data = {
        __dsr: true,
        type: 'DSR_INTERCEPT',
        id,
        body: { prompt: text },
        url: 'https://chat.deepseek.com/api/chat/completions'
      };
      messageHandlers.forEach(fn => fn({ source: windowRef, data }));
      return waitResult(id);
    }
  };
}

test('continue is remembered only for one burst; a later resend asks again', async () => {
  const h = createContent();
  // First send: no baseline yet, so it passes without a dialog.
  assert.equal((await h.send('1+1=?', 'continue')).action, 'pass');
  assert.equal(h.dialogCalls, 0);

  // Second send: baseline exists -> dialog -> continue.
  assert.equal((await h.send('1+1=?', 'continue')).action, 'pass');
  assert.equal(h.dialogCalls, 1, 'a duplicate must open the dialog');

  // A deliberate resend after the short burst window must be checked again.
  await sleep(1100);
  assert.equal((await h.send('1+1=?', 'continue')).action, 'pass');
  assert.equal(h.dialogCalls, 2, 'repeated send must not silently reuse "continue"');
});

test('cancel still suppresses re-dispatched events inside its 20s window', async () => {
  const h = createContent();
  await h.send('2+2=?', 'continue');       // baseline
  const cancelled = await h.send('2+2=?', 'cancel');
  assert.equal(cancelled.action, 'cancel');
  assert.equal(h.dialogCalls, 1);

  const replay = await h.send('2+2=?', 'continue');
  assert.equal(replay.action, 'cancel', 'the earlier cancel must still block the burst');
  assert.equal(h.dialogCalls, 1, 'no second dialog for the same stopped send');
});
