/**
 * similarity.js — 纯本地文本相似度（零依赖、零 API）
 * 用途：判断新问题是否与缓存中的旧问题"类似"，从而弹窗让用户确认。
 * 中文用字级 bigram，英文用单词，取加权 Jaccard + 包含度综合分。
 */
(function (root) {
  'use strict';

  var CN_DIGITS = {
    '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9
  };
  var CN_NUM_RE = /[零〇一二两三四五六七八九十百千万亿]+/g;

  /** 把连续汉字数字转成阿拉伯数字，仅用于查重，不用于改写发送请求。 */
  function cnRunToArabic(run) {
    if (!run) return run;
    var digitOnly = /^[零〇一二两三四五六七八九]+$/.test(run);
    if (digitOnly && run.length > 1) {
      return run.split('').map(function (c) { return String(CN_DIGITS[c]); }).join('');
    }
    var total = 0;
    var section = 0;
    var number = 0;
    for (var i = 0; i < run.length; i += 1) {
      var c = run.charAt(i);
      if (CN_DIGITS[c] !== undefined) {
        number = CN_DIGITS[c];
      } else if (c === '十' || c === '百' || c === '千') {
        var unit = c === '十' ? 10 : (c === '百' ? 100 : 1000);
        section += (number || 1) * unit;
        number = 0;
      } else if (c === '万' || c === '亿') {
        var big = c === '万' ? 10000 : 100000000;
        total += (section + number) * big;
        section = 0;
        number = 0;
      }
    }
    return String(total + section + number);
  }

  function canonicalizeNumerals(text) {
    return String(text || '').replace(CN_NUM_RE, function (run) {
      return cnRunToArabic(run);
    });
  }

  function normalize(text) {
    return canonicalizeNumerals(text)
      .toLowerCase()
      .replace(/[\s\u3000]+/g, ' ')
      .replace(/[，。！？、；：""''《》（）\[\]{}<>,.!?;:'"\/\\|~`@#$%^&*+=_-]/g, ' ')
      .trim();
  }

  /** 生成特征集合：中文单字 + 相邻 bigram；英文/数字单词 */
  function features(text) {
    var s = normalize(text);
    var set = Object.create(null);
    var total = 0;
    var words = s.match(/[a-z0-9]+/g) || [];
    words.forEach(function (w) {
      if (w.length >= 1) { set['w:' + w] = (set['w:' + w] || 0) + 1; total += 1; }
    });
    var zh = (s.match(/[\u4e00-\u9fa5]+/g) || []).join('');
    for (var i = 0; i < zh.length; i++) {
      set['c:' + zh.charAt(i)] = (set['c:' + zh.charAt(i)] || 0) + 1;
      total += 1;
      if (i + 1 < zh.length) {
        set['b:' + zh.slice(i, i + 2)] = (set['b:' + zh.slice(i, i + 2)] || 0) + 1;
        total += 1;
      }
    }
    return { set: set, len: s.length, total: total };
  }

  /**
   * 返回 0~1 的相似度。
   * 综合：Jaccard（双向重叠）+ 短文本包含度（避免长问题被稀释）。
   */
  function similarity(a, b) {
    var A = features(a), B = features(b);
    var ka = Object.keys(A.set), kb = Object.keys(B.set);
    if (!ka.length || !kb.length) return 0;
    var inter = 0, minCount = 0;
    for (var i = 0; i < ka.length; i++) {
      if (B.set[ka[i]] !== undefined) {
        inter++;
        minCount += Math.min(A.set[ka[i]], B.set[ka[i]]);
      }
    }
    var union = ka.length + kb.length - inter;
    var jaccard = union ? inter / union : 0;
    // containment 必须是 0~1：分母用「特征出现总次数」，不能用唯一特征数，
    // 否则一个词重复 100 次就会算出远大于 1 的分数。
    var containment = minCount / Math.max(1, Math.min(A.total, B.total));
    // 长度差异惩罚：问题长度相差过大时降低分数
    var lenRatio = Math.min(A.len, B.len) / Math.max(1, Math.max(A.len, B.len));
    var lengthPenalty = lenRatio < 0.5 ? lenRatio : 1;
    var score = Math.max(jaccard, containment * 0.9) * lengthPenalty;
    return score > 1 ? 1 : (score < 0 ? 0 : score);
  }

  /**
   * Compact fingerprint: enough to compare ≥90% similarity without storing full text.
   * For long documents we sample head + middle + tail instead of only the head,
   * so two different PDFs with the same cover page are not treated as identical.
   */
  function signature(text, maxChars) {
    var normalized = normalize(text);
    var limit = maxChars || 1600;
    if (normalized.length <= limit) return { text: normalized, len: normalized.length };
    var head = Math.floor(limit * 0.5);
    var tail = Math.floor(limit * 0.25);
    var mid = limit - head - tail;
    var midStart = Math.floor((normalized.length - mid) / 2);
    return {
      text: normalized.slice(0, head) +
            normalized.slice(midStart, midStart + mid) +
            normalized.slice(-tail),
      len: normalized.length
    };
  }

  /**
   * 在记录列表中找与当前文本最相似的条目，返回 {entry, score}
   * raw=true 时不做 cleanNoise —— 给文件内容用：文件里没有寒暄客套，
   * 反而含大量实义字，清洗会把不同文件压成同一串导致误判。
   */
  function findSimilar(prompt, entries, threshold, raw) {
    // 用户要求：相似度 ≥90% 才拦截。
    threshold = threshold || 0.9;
    var best = null, bestScore = 0;
    if (!prompt || !Array.isArray(entries)) return { entry: null, score: 0 };
    var probe = raw ? normalize(prompt) : cleanNoise(prompt);
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e) continue;
      var candidate = e.fingerprint && e.fingerprint.text ? e.fingerprint.text : e.prompt;
      if (!candidate) continue;
      var score = similarity(probe, raw ? normalize(candidate) : cleanNoise(candidate));
      if (score > bestScore) { bestScore = score; best = e; }
    }
    return bestScore >= threshold ? { entry: best, score: bestScore } : { entry: null, score: bestScore };
  }

  /**
   * 对「AI 生成答案毫无意义」的寒暄、语气、礼貌词，按长度从长到短删除。
   * 只用于雷同判断，不改动用户实际发送的消息。
   */
  // 只删「对答案毫无影响」的客套/引导/语气词。
  // 注意：这里绝对不能删指代词（这个/那个）、人称（我/你）、结构助词（的/了）
  // 或动词（帮我/给我/看看）——它们会改变问题含义，删掉后两个不同的问题
  // 会被压成同一个字符串，导致 ≥90% 误判、什么都拦截。
  var FILLER = [
    // 寒暄 / 礼貌
    '不客气', '多谢了', '非常感谢', '谢谢您', '谢谢', '感谢', '多谢', '您好',
    '你好', '麻烦了', '拜托了', '再见', '拜拜',
    // 纯引导句式（本身不携带问题内容）
    '你可以给我说吗', '你可以告诉我吗', '你能给我说吗', '你能告诉我吗',
    '可以给我说吗', '可以告诉我吗',
    '我想知道', '我想请教', '我想了解', '我想问',
    '告诉我', '请问一下', '请教一下', '请问', '请教', '问下', '问一下',
    // 句末语气词
    '吗', '嘛', '呢', '啊', '吧', '呀', '哦', '嗯', '咯', '啦', '哈'
  ].sort(function (a, b) { return b.length - a.length; });

  /** 清洗垃圾词：先做基础归一化，再逐条剔除无意义词。 */
  function cleanNoise(text) {
    var cleaned = normalize(text);
    FILLER.forEach(function (w) { cleaned = cleaned.split(w).join(''); });
    return cleaned.replace(/\s+/g, ' ').trim();
  }

  /** 提取核心特征：数字序列（强特征）+ 清洗后剩下的中文/英文实义字。 */
  function coreFeatures(text) {
    var raw = canonicalizeNumerals(String(text || ''));
    var numbers = raw.match(/\d+/g) || [];
    var cleaned = cleanNoise(raw);
    var tokens = Object.create(null);
    numbers.forEach(function (n) { tokens['n:' + n] = true; });
    var words = cleaned.toLowerCase().match(/[a-z0-9]+/g) || [];
    words.forEach(function (w) { if (!/^\d+$/.test(w)) tokens['w:' + w] = true; });
    var zh = (cleaned.match(/[\u4e00-\u9fa5]+/g) || []).join('');
    for (var i = 0; i < zh.length; i += 1) {
      tokens['c:' + zh.charAt(i)] = true;
      if (i + 1 < zh.length) tokens['b:' + zh.slice(i, i + 2)] = true;
    }
    return { tokens: tokens, numbers: numbers.join(','), keys: Object.keys(tokens) };
  }

  /**
   * 核心特征匹配：换说法但问同一件事也能识别。
   *
   * 之前只要两段文字的数字序列相同就直接判 100%，导致
   * 「合同编号A-1」和「发票编号B-1」、「2026年总结」和「2026年计划」
   * 全被当成重复而拦截。用户明确要求「只有相似度 ≥90% 才拦截」。
   * 现在数字只是普通特征，参与整体打分，不再有任何一票命中的捷径。
   */
  // English number words used by the same kind of arithmetic questions.
  // Only single words are mapped: "one plus one" -> "1 plus 1". Longer forms
  // like "twenty one" become 20 and 1, which still compares consistently
  // between two phrasings of the same question.
  var EN_NUMBER_WORDS = {
    zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
    six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
    eleven: '11', twelve: '12', thirteen: '13', fourteen: '14',
    fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18',
    nineteen: '19', twenty: '20', thirty: '30', forty: '40',
    fifty: '50', sixty: '60', seventy: '70', eighty: '80', ninety: '90',
    hundred: '100', thousand: '1000'
  };
  var EN_NUMBER_RE = new RegExp('\\b(' + Object.keys(EN_NUMBER_WORDS).join('|') + ')\\b', 'g');

  /**
   * English counterpart of the Chinese arithmetic intent below.
   * "what is one plus one?" and "could you tell me the sum of one and one"
   * share the same signature (a|1,1) even though their literal similarity is
   * only ~0.16. A seeking verb, an operator and at least one number are all
   * required, so ordinary English questions never enter this fast path.
   */
  function englishMathIntent(text) {
    var s = String(text || '').toLowerCase();
    var seeking = /\b(?:what(?:'s| is)?|how much is|how many|calculate|compute|evaluate|solve|find|result|equals?|equal to|sum|product|difference)\b/.test(s) ||
      /[=＝]\s*[?？?]/.test(s);
    if (!seeking) return null;

    var withDigits = s.replace(EN_NUMBER_RE, function (w) { return EN_NUMBER_WORDS[w]; });
    var nums = (withDigits.match(/\d+/g) || []).map(function (n) {
      var v = parseInt(n, 10);
      return isNaN(v) ? n : String(v);
    });
    if (!nums.length) return null;

    // "and" alone is a weak addition hint (the sum of one and one), but must
    // not turn "the difference between 5 and 2" into addition.
    var add = /\+/.test(s) || /\b(?:plus|add|added|addition|sum|total|combined)\b/.test(s);
    var sub = /-/.test(s) || /\b(?:minus|subtract|subtracted|subtraction|difference|less)\b/.test(s);
    var mul = /[×*＊]/.test(s) || /\b(?:times|multiply|multiplied|multiplication|product)\b/.test(s);
    var div = /[÷/／]/.test(s) || /\b(?:divided|divide|division|quotient)\b/.test(s);
    var ops = (add ? 'a' : '') + (sub ? 's' : '') + (mul ? 'm' : '') + (div ? 'd' : '');
    if (!ops && /\band\b/.test(s)) ops = 'a';
    if (!ops) return null;

    var uniq = [];
    nums.forEach(function (n) { if (uniq.indexOf(n) < 0) uniq.push(n); });
    uniq.sort(function (a, b) {
      var na = Number(a), nb = Number(b);
      return (isNaN(na) || isNaN(nb)) ? String(a).localeCompare(String(b)) : na - nb;
    });
    return ops + '|' + uniq.join(',');
  }

  /**
   * 数学/算式类提问的“意图签名”（中文 + 英文）。
   *
   * 「1+1=?」「你知道1加上等于几吗？可以告诉我吗」这类换说法其实是同一个
   * 问题，但清洗后字面几乎不重合（「1 1」 vs 「你知道1加上等于几」），
   * 纯字符相似度识别不了。英文同理：「what is 1+1?」与「what is the sum
   * of one and one」。这里提取三个稳定信号：
   *   1. 是不是在“求结果”（=? / 等于几 / what is / calculate…）
   *   2. 用了哪种运算（加减乘除，含中文“加/加上”、英文 plus/sum/times）
   *   3. 参与的数字集合（去重排序，中文数字与英文 number words 均归一）
   * 三者都一致才判等价，缺一不可——所以「2026年总结」和「2026年计划」
   * 「合同A-1」和「发票B-1」这类只有数字相同的文本不会被误伤。
   */
  function mathIntent(text) {
    var s = canonicalizeNumerals(String(text || ''));
    var seeking = /(?:[=＝]\s*[?？?])|等于几|等于多少|是几|是多少|结果是|答案|求出|求$|几[?？?]?$|多少[?？?]?$/.test(s);
    if (!seeking) return englishMathIntent(s);
    var ops = '';
    if (/[+＋]/.test(s) || /加/.test(s)) ops += 'a';
    if (/[-－﹣]/.test(s) || /减/.test(s)) ops += 's';
    if (/[×*＊]/.test(s) || /乘/.test(s)) ops += 'm';
    if (/[÷/／]/.test(s) || /除/.test(s)) ops += 'd';
    if (!ops) return null;
    var nums = (s.match(/\d+/g) || []).map(function (n) {
      var v = parseInt(n, 10);
      return isNaN(v) ? n : String(v);
    });
    var uniq = [];
    nums.forEach(function (n) { if (uniq.indexOf(n) < 0) uniq.push(n); });
    if (!uniq.length) return null;
    uniq.sort(function (x, y) {
      var nx = Number(x), ny = Number(y);
      return (isNaN(nx) || isNaN(ny)) ? String(x).localeCompare(String(y)) : nx - ny;
    });
    return ops + '|' + uniq.join(',');
  }

  function coreMatch(a, b) {
    var ia = mathIntent(a), ib = mathIntent(b);
    // 两句都是算式题时只认意图签名。因为 normalize 会把 + - = 都压成空格，
    // 「1+1」和「1-1」清洗后都是「1 1」，靠字符相似度会把不同算式误判成重复。
    if (ia && ib) return ia === ib ? 1 : 0;
    var ca = cleanNoise(a), cb = cleanNoise(b);
    if (!ca || !cb) return 0;
    return similarity(ca, cb);
  }

  /** 找出核心特征达到阈值的最佳条目。 */
  function findCoreMatch(prompt, entries, threshold) {
    threshold = threshold || 0.9;
    var best = null, bestScore = 0;
    if (!prompt || !Array.isArray(entries)) return { entry: null, score: 0 };
    for (var i = 0; i < entries.length; i += 1) {
      var e = entries[i];
      if (!e) continue;
      var candidate = e.prompt || (e.fingerprint && e.fingerprint.text) || '';
      if (!candidate) continue;
      var score = coreMatch(prompt, candidate);
      if (score > bestScore) { bestScore = score; best = e; }
    }
    return bestScore >= threshold ? { entry: best, score: bestScore } : { entry: null, score: bestScore };
  }

  /**
   * 发送时优化：只删对答案无意义的寒暄/废话，保留正文的语法词和原意。
   * 与 cleanNoise（专供雷同判断的激进归一化）不同，这里的结果会真的发给 AI，
   * 所以规则更保守：只动句首引导、句尾客套、句末语气词。
   */
  var SEND_LEAD = [
    '你可以给我说一下吗', '你可以告诉我一下吗', '你能给我说一下吗', '你能告诉我一下吗',
    '你可以给我说吗', '你可以告诉我吗', '你能给我说吗', '你能告诉我吗',
    '可以给我说一下', '可以告诉我一下', '可以给我说', '可以告诉我',
    '我想知道一下', '我想请教一下', '我想了解一下', '麻烦帮我看一下',
    '帮我看一下', '帮我看看', '给我说一下', '给我讲一下',
    '我想知道', '我想请教', '我想了解', '我想问', '请问一下', '请教一下',
    '告诉我', '谁知道', '哪知道', '请问', '请教', '问一下', '问下',
    '麻烦你', '麻烦帮我', '请帮我', '帮我', '我想', '给我'
  ].sort(function (a, b) { return b.length - a.length; });

  var SEND_TAIL = ['谢谢你', '非常感谢', '多谢了', '谢谢您', '谢谢', '感谢', '多谢', '麻烦了', '辛苦了'];
  var SEND_PARTICLE = /[吗嘛呢啊吧呀哦嗯咯啦]+$/;
  var SEND_GREETING = /^(?:你好|您好|hi|hello|hey)[，,！!。.\s]*/i;

  function optimizeForSend(text) {
    var out = String(text || '');
    var original = out;
    // 句首寒暄（可连续多个，如「你好，谢谢」）
    for (var g = 0; g < 3; g += 1) {
      var gre = out.match(SEND_GREETING);
      if (!gre || !gre[0]) break;
      out = out.slice(gre[0].length);
    }
    // 句首废话引导（可连续删多个，长句优先；后面可直接跟正文，不一定有标点）
    for (var pass = 0; pass < 4; pass += 1) {
      var removed = false;
      for (var i = 0; i < SEND_LEAD.length; i += 1) {
        var lead = SEND_LEAD[i];
        if (out.slice(0, lead.length) === lead) {
          var rest = out.slice(lead.length);
          rest = rest.replace(/^[，,：:\s　？?！!。.、]+/, '');
          out = rest;
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
    // 句尾客套（可连续多个，如「谢谢，麻烦了」；整句只有客套词时删到空再回退原文）
    for (var pass2 = 0; pass2 < 3; pass2 += 1) {
      var removedTail = false;
      for (var t = 0; t < SEND_TAIL.length; t += 1) {
        var tail = SEND_TAIL[t];
        if (out.length >= tail.length && out.slice(-tail.length) === tail) {
          out = out.slice(0, -tail.length).replace(/[，,。！!？?\s　]+$/, '');
          removedTail = true;
          break;
        }
      }
      if (!removedTail) break;
    }
    // 句末语气词
    out = out.replace(SEND_PARTICLE, '').replace(/[，,。！!？?\s　]+$/, '');
    // 空白收敛
    out = out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    // 优化后过短或为空，回退原文，绝不让用户发出空消息
    if (!out || out.length < 2) return original;
    return out;
  }

  var api = {
    similarity: similarity, findSimilar: findSimilar, normalize: normalize,
    canonicalizeNumerals: canonicalizeNumerals,
    cleanNoise: cleanNoise, signature: signature,
    coreMatch: coreMatch, findCoreMatch: findCoreMatch, mathIntent: mathIntent,
    optimizeForSend: optimizeForSend
  };
  root.DSR_SIMILARITY = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
