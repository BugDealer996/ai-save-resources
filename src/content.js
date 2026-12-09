/**
 * content.js — runs on any AI chat page in the isolated world.
 * Local-only: detects identical / ≥90% similar text or uploaded files inside
 * the SAME AI + SAME conversation, and asks before the message is sent.
 */
(function () {
  'use strict';

  const T = (window.DSR_I18N && window.DSR_I18N.t) || function (k) { return k; };
  const S = window.DSR_SUMMARIZER;
  const SIM = window.DSR_SIMILARITY;
  const SITES = window.DSR_SITES;
  const PARSER = window.AITidyFileParser;
  const GATE = window.DSR_UPLOAD_GATE;
  const DIALOG = window.DSR_CONFIRM_DIALOG;
  const MEMO = window.DSR_DECISION_MEMO;
  const REMOVER = window.DSR_ATTACHMENT_REMOVER;
  const LANG = (window.DSR_I18N && window.DSR_I18N.lang) || 'en';

  let settings = {
    enabled: true, cacheEnabled: true, compressEnabled: true, optimizeSend: true,
    keepRecent: 2, compressRatio: 0.25
  };
  let seenCount = 0;
  // One user action fires many events (input+change, fetch+XHR, framework
  // re-dispatches). A single decision must cover that whole burst, for both
  // files and prompts — otherwise "continue" keeps getting re-intercepted.
  const decisionMemo = (MEMO && MEMO.createMemo)
    ? MEMO.createMemo(20000, function (text) {
        if (!text) return '';
        if (SIM && SIM.signature) {
          const sig = SIM.signature(text, 1600);
          return sig.len + ':' + sig.text;
        }
        return text.length + ':' + text.slice(0, 1600);
      })
    : null;

  // File uploads use a SHORT de-dupe window only (the gate already collapses
  // one picker action's input+change). Reusing the 20s decisionMemo here made
  // a genuine second upload look like a re-dispatch and skipped the dialog.
  const recentUploads = new Map();
  const UPLOAD_DEDUPE_MS = 1500;

  // "Continue" only has to cover the few milliseconds in which one user
  // action is re-dispatched (fetch + XHR, framework events). Keeping it for
  // the full 20s made every deliberate resend of the same prompt bypass the
  // dialog. "Cancel" and "cache" keep the long 20s memo (see decisionMemo).
  const CONTINUE_TTL_MS = 1000;

  function ctx() {
    const url = location.href;
    const site = (SITES && SITES.match(url)) || { id: 'unknown', name: 'AI' };
    return {
      url,
      scope: (SITES && SITES.scope(url)) || site.id + '|default',
      siteId: site.id,
      siteName: site.name,
      conversationId: (SITES && SITES.conversationId(url)) || 'default'
    };
  }

  function sendToBg(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (resp) { resolve(resp || { ok: false }); });
      } catch (e) { resolve({ ok: false }); }
    });
  }

  async function sha256(text) {
    const data = new TextEncoder().encode(text || '');
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  function renderBadge() {
    let badge = document.getElementById('dsr-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'dsr-badge';
      badge.className = 'dsr-badge-fixed';
      badge.title = LANG === 'zh' ? 'AI Save Resources 正在工作' : 'AI Save Resources is active';
      (document.body || document.documentElement).appendChild(badge);
    }
    // A filled SVG stays crisp at small sizes; the ⚡ glyph renders as a
    // blurry platform emoji on some systems.
    const count = seenCount > 0 ? '<span class="dsr-badge-count">' + seenCount + '</span>' : '';
    badge.innerHTML =
      '<svg class="dsr-bolt" viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>' + count;
  }

  function flashBadge() {
    renderBadge();
    const badge = document.getElementById('dsr-badge');
    if (!badge) return;
    badge.classList.add('dsr-badge-live');
    clearTimeout(badge._timer);
    badge._timer = setTimeout(function () { badge.classList.remove('dsr-badge-live'); }, 1200);
  }

  const PROMPT_KEYS = ['prompt', 'message', 'input', 'question', 'query', 'text', 'content'];

  function getPrompt(body) {
    if (!body || typeof body !== 'object') return '';
    for (const key of PROMPT_KEYS) {
      if (typeof body[key] === 'string' && body[key].trim()) return body[key];
    }
    if (Array.isArray(body.messages)) {
      for (let i = body.messages.length - 1; i >= 0; i--) {
        const m = body.messages[i];
        if (m && m.role === 'user') {
          const c = m.content;
          if (typeof c === 'string') return c;
          if (Array.isArray(c)) {
            return c.map(function (part) {
              if (typeof part === 'string') return part;
              return (part && (part.text || part.content)) || '';
            }).join(' ');
          }
        }
      }
    }
    return '';
  }

  /**
   * 发送时优化：只复制并改写 prompt 所在字段，其他字段（会话 ID、模型、参数）原样保留。
   * 返回 null 表示无需改写，inject 就会用原始请求体发送。
   */
  function optimizeBody(body) {
    if (!SIM || !SIM.optimizeForSend || !body || typeof body !== 'object') return null;
    let next = null;
    for (const key of PROMPT_KEYS) {
      if (typeof body[key] === 'string' && body[key].trim()) {
        const optimized = SIM.optimizeForSend(body[key]);
        if (optimized !== body[key]) {
          next = next || Object.assign({}, body);
          next[key] = optimized;
        }
        return next;
      }
    }
    if (Array.isArray(body.messages)) {
      for (let i = body.messages.length - 1; i >= 0; i -= 1) {
        const m = body.messages[i];
        if (!m || m.role !== 'user') continue;
        if (typeof m.content === 'string') {
          const optimized = SIM.optimizeForSend(m.content);
          if (optimized !== m.content) {
            next = Object.assign({}, body, { messages: body.messages.slice() });
            next.messages[i] = Object.assign({}, m, { content: optimized });
          }
          return next;
        }
        if (Array.isArray(m.content)) {
          const idx = m.content.findIndex(function (part) {
            return typeof part === 'string' || (part && typeof part.text === 'string');
          });
          if (idx >= 0) {
            const part = m.content[idx];
            const value = typeof part === 'string' ? part : part.text;
            const optimized = SIM.optimizeForSend(value);
            if (optimized !== value) {
              const copy = m.content.slice();
              copy[idx] = typeof part === 'string' ? optimized : Object.assign({}, part, { text: optimized });
              next = Object.assign({}, body, { messages: body.messages.slice() });
              next.messages[i] = Object.assign({}, m, { content: copy });
            }
            return next;
          }
        }
        return null;
      }
    }
    return null;
  }

  /** Returns the user's decision: 'continue' | 'cancel' | 'cache'. */
  function askDuplicate(info) {
    if (!DIALOG || !DIALOG.ask) return Promise.resolve('continue');
    return DIALOG.ask(info, T);
  }

  function rememberDecision(msg) {
    seenCount += 1;
    flashBadge();
    sendToBg(Object.assign({ type: 'RECORD_DECISION' }, msg));
  }

  function remembered(text) {
    return decisionMemo ? decisionMemo.get(text) : '';
  }

  function remember(text, action) {
    if (!decisionMemo) return;
    decisionMemo.set(
      text,
      action,
      action === 'continue' ? CONTINUE_TTL_MS : undefined
    );
  }

  async function handleDuplicate(text, info) {
    const base = ctx();
    const meta = Object.assign({}, base, {
      text: text,
      kind: info.kind || 'prompt',
      fileName: info.fileName || '',
      score: info.score || 0,
      exact: !!info.exact,
      canUseCache: !!info.canUseCache && base.siteId === 'deepseek',
      preview: info.preview || (info.entry && info.entry.preview) || text.slice(0, 120),
      hit: info.entry,
      title: info.kind === 'file'
        ? T('hitTitleFile')
        : (info.exact ? T('hitTitle') : T('hitTitleSimilar')),
      desc: info.exact
        ? T('hitDescExact')
        : T('hitDescSimilar').replace('{score}', Math.round((info.score || 0) * 100) + '%'),
      // Button label and its returned action are set together. The primary
      // "不问了" replays cache; the ghost "继续问" MUST continue (send), never
      // cancel — the old code hard-coded ghost to cancel.
      primaryText: info.canUseCache ? T('btnUseCache') : T('btnContinue'),
      primaryAction: info.canUseCache ? 'cache' : 'continue',
      ghostText: info.canUseCache ? T('btnResend') : T('btnCancel'),
      ghostAction: info.canUseCache ? 'continue' : 'cancel'
    });
    window.postMessage({ __dsr: true, type: 'DSR_MODAL_OPEN', id: info.id }, '*');
    const decision = await askDuplicate(meta);
    rememberDecision({
      scope: base.scope, siteId: base.siteId, siteName: base.siteName,
      conversationId: base.conversationId, kind: meta.kind, decision: decision,
      score: meta.score, fileName: meta.fileName, text: text,
      tokens: info.tokens || 0
    });
    // Record the decision so the rest of this event burst (fetch+XHR,
    // framework re-dispatch) reuses it instead of opening the dialog again.
    remember(text, decision === 'cancel' ? 'cancel' : (decision === 'cache' ? 'cache' : 'continue'));
    return decision;
  }

  /** Handle a network request decision requested by inject.js. */
  async function handleIntercept(data) {
    const result = { __dsr: true, type: 'DSR_FETCH_RESULT', id: data.id, action: 'pass' };

    // 发送时优化：把优化后的请求体挂到结果上，inject 会用它替换原始请求。
    // 只在真正放行时生效；取消/缓存回放不会用到。
    const body = data.body || {};
    if (settings.enabled && settings.optimizeSend !== false) {
      try {
        const optimized = optimizeBody(body);
        if (optimized) result.body = optimized;
      } catch (e) { /* 优化失败则原样发送，绝不影响用户 */ }
    }

    if (!settings.enabled) {
      window.postMessage(result, '*');
      return;
    }

    const base = ctx();
    // Files are checked at upload time (before they enter the page).
    // This send-time decision only handles the typed prompt.
    const prompt = getPrompt(body);
    if ((SITES && !SITES.looksLikeChat()) || !prompt) {
      window.postMessage(result, '*');
      return;
    }

    let hash = '';
    if (prompt) {
      try { hash = await sha256(prompt); } catch (e) { /* ignore */ }
      if (hash) result.hash = hash;
    }

    // Reuse the decision made moments ago for this same prompt. A 'cancel'
    // here means the user already dismissed this exact send — keep it blocked
    // for this event burst rather than reopening the dialog.
    const prior = prompt ? remembered(prompt) : '';
    if (prior) {
      if (prior === 'cancel') result.action = 'cancel';
      window.postMessage(result, '*');
      return;
    }

    let exactHit = null;
    let similarHit = null;
    let promptScore = 0;
    if (prompt) {
      if (settings.cacheEnabled && hash) {
        const lookup = await sendToBg({ type: 'CACHE_LOOKUP', hash: hash, scope: base.scope });
        if (lookup.ok && lookup.hit && lookup.entry) exactHit = lookup.entry;
      }
      const duplicate = await sendToBg({
        type: 'FIND_DUPLICATE', scope: base.scope, text: prompt, hash: hash, kind: 'prompt'
      });
      if (duplicate.ok && duplicate.hit) similarHit = duplicate.entry;
      promptScore = duplicate.exact ? 1 : (duplicate.score || 0);
    }

    const hasHit = !!(exactHit || similarHit);
    if (!hasHit) {
      // 第一次发送要留下查重基线，否则第二次永远查不到第一次。
      if (prompt && hash) {
        sendToBg({
          type: 'RECORD_SEEN', scope: base.scope, hash: hash, text: prompt,
          siteId: base.siteId, siteName: base.siteName,
          conversationId: base.conversationId, kind: 'prompt'
        });
      }
      window.postMessage(result, '*');
      return;
    }

    // 一次发送只弹一个窗。
    const entry = exactHit || similarHit;
    const decisionText = prompt;
    const info = {
      id: data.id, kind: 'prompt', entry: entry,
      score: exactHit ? 1 : promptScore, exact: !!exactHit, canUseCache: !!exactHit,
      preview: entry.preview || (entry.prompt || '').slice(0, 120),
      tokens: entry.tokens || 0
    };

    const decision = await handleDuplicate(decisionText, info);

    if (decision === 'cancel') {
      // 取消 = 真实请求根本不发（inject 会用空响应替代）。
      // 页面、输入框、其他附件一律不动；用户改完再发即可。
      result.action = 'cancel';
    } else if (decision === 'cache' && exactHit) {
      result.action = 'cache';
      result.entry = exactHit;
      sendToBg({ type: 'RECORD_HIT', hash: result.hash });
    } else {
      result.action = 'pass';
    }

    if (result.action === 'pass') {
      // 真正发出去的内容记成基线；未命中的文件也要记，方便下次识别。
      if (prompt && hash && !exactHit && !similarHit) {
        sendToBg({
          type: 'RECORD_SEEN', scope: base.scope, hash: hash, text: prompt,
          siteId: base.siteId, siteName: base.siteName,
          conversationId: base.conversationId, kind: 'prompt'
        });
      }
      // The decision (including the optimized body text) is memoised inside
      // handleDuplicate, so both fetch and XHR reuse it. No extra allowlist.
      if (result.body) {
        try { remember(getPrompt(result.body), 'continue'); } catch (e) { /* ignore */ }
      }
    }

    window.postMessage(result, '*');

    // Keep DeepSeek response caching working for newly sent prompts.
    if (result.action === 'pass' && base.siteId === 'deepseek') result._cachePrompt = prompt;
  }

  /**
   * Stable, content-free identity for a picked file: name + byte size +
   * lastModified. This is enough to recognise "the same file picked again"
   * in milliseconds — no PDF/DOCX parsing, so no delay and nothing is held.
   */
  function fileKey(file) {
    return 'fk:' + (file && file.name || '') + '|' + (file && file.size || 0) + '|' + (file && file.lastModified || 0);
  }

  /**
   * Content probe for ≥90% similarity. Reads at most 8 KB, strips whitespace
   * and punctuation, and keeps only a short derived string. It is fast enough
   * to run after the site has already accepted the file, and no original
   * document is stored — only this normalised sample is used for matching.
   */
  async function fileProbe(file) {
    const key = fileKey(file);
    try {
      var length = Math.min(file.size || 0, 8192);
      if (!length) return { key: key, text: '' };
      var buffer = await file.slice(0, length).arrayBuffer();
      var raw = new TextDecoder().decode(buffer);
      var normalized = raw
        .replace(/[\s.,;:!?，。；：！？、“”‘’()（）\[\]{}<>《》\-—_]/g, '')
        .toLowerCase()
        .slice(0, 1600);
      return { key: key, text: normalized };
    } catch (e) {
      return { key: key, text: '' };
    }
  }

  function sameFile(a, b) {
    return !!(a && b && a.name === b.name && a.size === b.size && a.lastModified === b.lastModified);
  }

  /**
   * Cancel = click the site's own X on just the picked chip(s). Delegated to a
   * site-agnostic module; it never reloads, never edits the composer text and
   * never touches other attachments. The old approach only recognised labelled
   * <button> controls with an exact filename and fired a bare click(), which
   * silently failed on DeepSeek / ChatGPT / Gemini icon chips.
   */
  function removeAttachment(input, files, meta) {
    if (!REMOVER || !REMOVER.remove) return Promise.resolve(false);
    return REMOVER.remove(input, files, meta);
  }

  function recordFileBaseline(base, file, key, sample) {
    sendToBg({
      type: 'RECORD_SEEN', scope: base.scope, hash: key, text: sample || (file && file.name) || '',
      siteId: base.siteId, siteName: base.siteName,
      conversationId: base.conversationId, kind: 'file', fileName: (file && file.name) || ''
    });
  }

  /**
   * Upload observer callback — FIRE AND FORGET. The site has already received
   * the file; nothing here may block, hold or re-dispatch its event.
   * Duplicate check uses the metadata key (instant), then asks the user.
   */
  async function observeUpload(files, meta) {
    if (!settings.enabled || !SITES || !SITES.looksLikeChat()) return;
    if (!files || !files.length) return;

    const base = ctx();
    const input = meta && meta.input;
    const picked = Array.prototype.slice.call(files);

    // Prune the short de-dupe window so it never grows without bound.
    const now0 = Date.now();
    recentUploads.forEach(function (at, k) {
      if (now0 - at > UPLOAD_DEDUPE_MS) recentUploads.delete(k);
    });

    const hits = [];
    for (const file of picked) {
      // Only collapse events from the SAME picker action (input+change and
      // framework re-dispatch within 1.5s). A genuine second upload later must
      // still reach the duplicate check and open the dialog.
      const metaKey = fileKey(file);
      const last = recentUploads.get(metaKey);
      if (last && Date.now() - last < UPLOAD_DEDUPE_MS) continue;
      recentUploads.set(metaKey, Date.now());

      // The metadata key handles an exact re-pick instantly; the small content
      // probe handles renamed / lightly edited copies (≥90% similar).
      const probe = await fileProbe(file);
      let dup;
      try {
        dup = await sendToBg({
          type: 'FIND_DUPLICATE', scope: base.scope, text: probe.text, hash: probe.key, kind: 'file'
        });
      } catch (e) { dup = null; }

      if (!dup || !dup.ok || !dup.hit) {
        recordFileBaseline(base, file, probe.key, probe.text);
        continue;
      }
      hits.push({ file: file, dup: dup, probe: probe });
    }
    if (!hits.length) return;

    // One picker action = one decision, even when several picked files are
    // duplicates. Otherwise a 2-file upload fires 2 dialogs and the second
    // one is auto-answered by the dialog guard.
    const first = hits[0];
    const decision = await askDuplicate({
      kind: 'file',
      title: T('hitTitleFile'),
      desc: hits.length > 1 ? T('uploadDesc') + ' (' + hits.length + ')' : T('uploadDesc'),
      preview: (first.dup.entry && first.dup.entry.preview) ||
               (first.dup.entry && first.dup.entry.prompt) || first.file.name,
      primaryText: T('btnUploadContinue'),
      primaryAction: 'continue',
      ghostText: T('btnUploadCancel'),
      ghostAction: 'cancel',
      score: first.dup.exact ? 1 : (first.dup.score || 0),
      exact: !!first.dup.exact,
      fileName: hits.map(function (h) { return h.file.name; }).join(', ')
    });

    if (decision === 'cancel') {
      // One gesture pass removes every chip from this picker action. Doing it
      // per file would re-scan (and risk double-clicking) between React renders.
      await removeAttachment(input, hits.map(function (h) { return h.file; }), meta);
    }
    for (const hit of hits) {
      rememberDecision({
        scope: base.scope, siteId: base.siteId, siteName: base.siteName,
        conversationId: base.conversationId, kind: 'file', decision: decision,
        score: hit.dup.exact ? 1 : (hit.dup.score || 0), fileName: hit.file.name,
        text: hit.file.name, tokens: 0
      });
      if (decision !== 'cancel') {
        recordFileBaseline(base, hit.file, hit.probe.key, hit.probe.text);
      }
    }
  }

  chrome.runtime.sendMessage({ type: 'GET_STATE' }, function (resp) {
    if (resp && resp.ok && resp.settings) settings = resp.settings;
  });
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === 'local' && changes.dsr_settings && changes.dsr_settings.newValue) {
      settings = Object.assign({}, settings, changes.dsr_settings.newValue);
    }
  });

  window.addEventListener('message', function (event) {
    if (event.source !== window || !event.data || event.data.__dsr !== true) return;

    if (event.data.type === 'DSR_INTERCEPT') {
      handleIntercept(event.data).catch(function () {
        window.postMessage({
          __dsr: true, type: 'DSR_FETCH_RESULT', id: event.data.id, action: 'pass'
        }, '*');
      });
    } else if (event.data.type === 'DSR_REQUEST_SEEN') {
      seenCount += 1;
      flashBadge();
      sendToBg({ type: 'RECORD_REQUEST' });
    } else if (event.data.type === 'DSR_CACHE_RESPONSE') {
      const d = event.data;
      const tokens = S ? S.estimateTokens((d.response && d.response.content) || '') : 0;
      sendToBg({
        type: 'CACHE_SAVE',
        hash: d.hash,
        prompt: d.prompt,
        response: (d.response && d.response.content) || '',
        reasoning: (d.response && d.response.reasoning) || '',
        model: d.model || '',
        tokens: tokens,
        scope: ctx().scope
      });
    }
  });

  // Upload observer: NEVER holds the site's event. The page always receives
  // the file immediately; the duplicate check runs afterwards and can only
  // remove the just-picked file if the user chooses "cancel upload".
  if (GATE && GATE.install) {
    GATE.install(document, observeUpload, {
      enabled: function () {
        return !!(settings.enabled && SITES && SITES.looksLikeChat());
      }
    });
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg && msg.type === 'PING') sendResponse({ ok: true });
  });

  renderBadge();
})();
