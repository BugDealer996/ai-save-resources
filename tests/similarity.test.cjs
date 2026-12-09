const test = require('node:test');
const assert = require('node:assert/strict');
const sim = require('../src/similarity.js');

test('exact repeated question is above 90%', () => {
  assert.ok(sim.similarity('1+1等于几？', '1+1 等于几') >= 0.9);
});

test('unrelated short question stays below 90%', () => {
  assert.ok(sim.similarity('1+1等于几', '今天天气怎么样') < 0.9);
});

test('findSimilar only accepts duplicates at or above 0.9', () => {
  const entries = [
    { prompt: '1+1等于几' },
    { prompt: '请总结这段代码的复杂度' }
  ];
  assert.equal(sim.findSimilar('1+1等于几', entries, 0.9).entry, entries[0]);
  assert.equal(sim.findSimilar('帮我写一首诗', entries, 0.9).entry, null);
});

test('signature keeps a compact fingerprint, not the full text', () => {
  const long = 'a'.repeat(5000);
  const sig = sim.signature(long, 1600);
  assert.equal(sig.text.length, 1600);
  assert.equal(sig.len, 5000);
});

test('similarity stays within 0..1 even when features repeat heavily', () => {
  const repeated = 'word '.repeat(500);
  const score = sim.similarity(repeated, repeated);
  assert.ok(score >= 0 && score <= 1, 'score=' + score);
  assert.ok(score >= 0.9, 'identical text must score >= 0.9, got ' + score);
});

test('a long document compared with its own equal-length fingerprint reaches 90%', () => {
  const doc = Array.from({ length: 400 }, (_, i) =>
    'Section ' + i + ' discusses machine learning and data cleaning.'
  ).join('\n');
  const fp = sim.signature(doc, 1600).text;
  assert.ok(sim.similarity(fp, fp) >= 0.9);
});

test('documents sharing only a long cover page stay below 90%', () => {
  const cover = 'Coursework 2026 Student ID 269368 Word Count '.repeat(30);
  const a = cover + '\n' + 'Alpha discussion of neural networks and gradients. '.repeat(200);
  const b = cover + '\n' + 'Beta discussion of database indexes and joins. '.repeat(200);
  const score = sim.similarity(sim.signature(a, 1600).text, sim.signature(b, 1600).text);
  assert.ok(score < 0.9, 'different bodies must not be treated as duplicates, got ' + score);
});

test('signature samples head, middle and tail of long text', () => {
  const body = Array.from({ length: 300 }, (_, i) => 'block' + i).join(' ');
  const sig = sim.signature(body, 1600);
  assert.ok(sig.text.startsWith('block0'));
  assert.ok(sig.text.endsWith('block299'));
});

test('core match catches rephrased questions that share real content', () => {
  assert.ok(sim.coreMatch('告诉我1+1等于几', '我想知道1+1等于几') >= 0.9);
  assert.ok(sim.coreMatch('你好，请问1+1等于几？谢谢', '1+1等于几吗') >= 0.9);
});

test('sharing only numbers but no words is NOT a duplicate', () => {
  // 旧版用「数字序列相同 → 直接 100%」来抓改写，结果把所有含相同数字的
  // 文档都拦了。用户明确要求只有 ≥90% 相似才拦截，因此这类只有数字相同、
  // 但没有算式意图的句子必须放行。
  assert.ok(sim.coreMatch('编号是A-1的文档', '编号是B-1的文档') < 0.9);
  // 而真正问同一个算式（哪怕换说法）应该拦——这是用户后来补充的需求。
  assert.ok(sim.coreMatch('1+1？你知道答案吗？', '告诉我1+1等于几') >= 0.9);
});

test('core match does not catch different numbers or unrelated topics', () => {
  assert.ok(sim.coreMatch('我想知道1+1等于几', '1+2等于几') < 0.9);
  assert.ok(sim.coreMatch('今天天气怎么样', '明天天气怎么样') < 0.9);
  assert.ok(sim.coreMatch('总结这段代码的时间复杂度', '优化这段代码的算法') < 0.9);
});

test('cleanNoise strips greetings, particles and filler question phrases', () => {
  assert.equal(
    sim.cleanNoise('你好，请问1+1等于几？谢谢'),
    sim.cleanNoise('1+1等于几吗')
  );
  assert.equal(
    sim.cleanNoise('我想知道，你可以告诉我吗，1+1等于几'),
    sim.cleanNoise('你可以给我说吗 1+1等于几嘛')
  );
});

test('rephrased questions with filler are still caught after cleaning', () => {
  assert.ok(sim.coreMatch('你好，请问1+1等于几？谢谢', '1+1等于几吗') >= 0.9);
  assert.ok(sim.coreMatch('你能告诉我吗 1+2等于几', '你好，1+2等于几') >= 0.9);
});

test('Chinese numerals are canonicalized to Arabic digits for comparison only', () => {
  assert.equal(sim.canonicalizeNumerals('一加一等于几'), '1加1等于几');
  assert.equal(sim.canonicalizeNumerals('二十三'), '23');
  assert.equal(sim.canonicalizeNumerals('二〇二六'), '2026');
  assert.equal(sim.canonicalizeNumerals('十一'), '11');
  // 替换只发生在查重函数里，导出给发送优化的文本不会被改写。
  assert.equal(sim.optimizeForSend('你好，请问一加一等于几？谢谢'), '一加一等于几');
});

test('core match catches Arabic digits written as Chinese numerals', () => {
  assert.ok(sim.coreMatch('1+1等于几', '一加一等于几') >= 0.9);
  assert.ok(sim.coreMatch('告诉我1+1等于几', '我想知道一加一等于几') >= 0.9);
  const entries = [{ prompt: '1+1等于几' }];
  assert.equal(sim.findCoreMatch('一加一等于几', entries, 0.9).entry, entries[0]);
});

test('different Chinese numerals are not treated as a duplicate', () => {
  assert.ok(sim.coreMatch('1+1等于几', '一加二等于几') < 0.9);
  assert.ok(sim.coreMatch('2026年', '二〇二五年') < 0.9);
});

test('sharing only a number must NOT be treated as a duplicate (over-blocking regression)', () => {
  assert.ok(sim.coreMatch('合同编号A-1', '发票编号B-1') < 0.9, 'same digit, different documents');
  assert.ok(sim.coreMatch('report 2026 page 1', 'invoice 2026 page 1') < 0.9, 'same year and page, different docs');
  assert.ok(sim.coreMatch('第1章讲什么', '方案1怎么样') < 0.9, 'same digit, different question');
  assert.ok(sim.coreMatch('2026年总结', '2026年计划') < 0.9);
  const entries = [
    { prompt: '合同编号A-1' },
    { prompt: '2026年总结' }
  ];
  assert.equal(sim.findCoreMatch('发票编号B-1', entries, 0.9).entry, null);
  assert.equal(sim.findCoreMatch('2026年计划', entries, 0.9).entry, null);
});

test('meaning-bearing words are kept so distinct questions stay distinct', () => {
  // 之前 FILLER 删掉了「这个/那个/帮我/我/你/的」，两句被压成同一个「文件」而误拦。
  assert.notEqual(sim.cleanNoise('帮我看看这个文件'), sim.cleanNoise('帮我看看那个文件'));
  assert.ok(sim.similarity('帮我看看这个文件', '帮我看看那个文件') < 0.9);
  assert.ok(sim.similarity('合同中甲方的责任', '合同中乙方的责任') < 0.9);
});

test('math intent catch: reworded arithmetic questions are duplicates', () => {
  // 用户报的 bug：问过「1+1=?」再问「你知道1加上等于几吗？可以告诉我吗」没拦。
  assert.ok(sim.coreMatch('1+1=?', '你知道1加上等于几吗？可以告诉我吗') >= 0.9);
  assert.ok(sim.coreMatch('1+1等于几', '1加1的结果是多少') >= 0.9);
  const entries = [{ prompt: '1+1=?' }];
  assert.equal(sim.findCoreMatch('你知道1加上等于几吗', entries, 0.9).entry, entries[0]);
});

test('math intent does not over-block different calculations', () => {
  assert.ok(sim.coreMatch('1+1=?', '1+2=?') < 0.9, 'different operand');
  assert.ok(sim.coreMatch('1+1=?', '2+2=?') < 0.9, 'different numbers');
  assert.ok(sim.coreMatch('1+1=?', '1-1=?') < 0.9, 'different operator');
  assert.ok(sim.coreMatch('2026年总结', '2026年计划') < 0.9, 'no calculation intent');
  assert.equal(sim.mathIntent('2026年总结'), null, 'no seeking + operator => not math');
  assert.equal(sim.mathIntent('合同编号A-1'), null);
});

test('English math intent catches rephrased arithmetic questions', () => {
  // Literal similarity is only ~0.16 here; the shared (operator, numbers)
  // signature is what makes these the same question.
  assert.ok(sim.coreMatch('what is 1+1?', 'what is the sum of one and one?') >= 0.9);
  assert.ok(sim.coreMatch('what is one plus one?', 'could you please tell me what is the sum of one and one') >= 0.9);
  assert.ok(sim.coreMatch('What is 12 times 3?', 'please calculate 12 multiplied by 3') >= 0.9);
  const entries = [{ prompt: 'what is 1+1?' }];
  assert.equal(sim.findCoreMatch('what is the sum of one and one?', entries, 0.9).entry, entries[0]);
});

test('English math intent does not over-block different calculations', () => {
  assert.ok(sim.coreMatch('what is 1+1?', 'what is 1+2?') < 0.9, 'different operand');
  assert.ok(sim.coreMatch('what is 1+1?', 'what is 1-1?') < 0.9, 'different operator');
  assert.ok(sim.coreMatch('what is 1+1?', 'what is 12 times 3?') < 0.9, 'different operator and numbers');
  assert.equal(sim.mathIntent('How do I sort a list in Python?'), null, 'no seeking + operator => not math');
  assert.ok(sim.coreMatch('report 2026 page 1', 'invoice 2026 page 1') < 0.9);
});
