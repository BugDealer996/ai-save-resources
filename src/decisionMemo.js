/*
 * decisionMemo.js — short-lived memory of "what the user decided" for one
 * piece of content. Shared by the file-upload gate and the send-time check.
 *
 * Why this exists: one user action (picking a file / sending a message)
 * produces SEVERAL DOM events (input + change, fetch + XHR, plus framework
 * re-dispatches). Without a memo, each event is treated as a fresh duplicate
 * and opens the dialog again — the user sees "continue" get intercepted over
 * and over. The memo makes one decision cover the whole burst of events.
 *
 * Pure logic, no DOM, no chrome APIs, easily unit-tested.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DSR_DECISION_MEMO = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_TTL_MS = 20000;

  /**
   * @param {Number} ttlMs how long a decision stays valid
   * @param {Function} keyOf (text) -> stable key
   */
  function createMemo(ttlMs, keyOf) {
    ttlMs = ttlMs || DEFAULT_TTL_MS;
    var store = new Map(); // key -> { action, at, ttl }

    function key(text) {
      try { return keyOf ? keyOf(text) : String(text || ''); }
      catch (e) { return String(text || ''); }
    }

    function expired(rec, now) {
      return now - rec.at > (rec.ttl || ttlMs);
    }

    /** Returns the remembered action for this content, or '' if none. */
    function get(text) {
      var k = key(text);
      if (!k) return '';
      var rec = store.get(k);
      if (!rec) return '';
      if (expired(rec, Date.now())) {
        store.delete(k);
        return '';
      }
      return rec.action;
    }

    /**
     * @param {String} text content key
     * @param {String} action continue | cancel | cache
     * @param {Number} [customTtlMs] per-decision lifetime. "continue" only
     *        needs to cover one event burst; "cancel" must stay longer so a
     *        stopped message is not re-opened by a framework re-dispatch.
     */
    function set(text, action, customTtlMs) {
      var k = key(text);
      if (!k) return;
      store.set(k, {
        action: action,
        at: Date.now(),
        ttl: customTtlMs > 0 ? customTtlMs : ttlMs
      });
      if (store.size > 200) prune();
    }

    function prune() {
      var now = Date.now();
      store.forEach(function (rec, k) {
        if (expired(rec, now)) store.delete(k);
      });
    }

    function clear() { store.clear(); }

    return { get: get, set: set, prune: prune, clear: clear, size: function () { return store.size; } };
  }

  return { createMemo: createMemo, DEFAULT_TTL_MS: DEFAULT_TTL_MS };
});
