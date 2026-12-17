// Tests the evaluation script: the score formulas, and a full run against the fake Ollama.
// Run: node tests/test-eval.js
const assert = require('node:assert');
const fakeOllama = require('./fake-ollama');
const { evaluate, report, rouge1, rougeL, factFound } = require('../eval/evaluate');

const near = (a, b) => assert(Math.abs(a - b) < 0.001, `${a} != ${b}`);
near(rouge1('the cat sat', 'the cat ran'), 2 / 3);
near(rouge1('The CAT.', 'the cat'), 1);
near(rouge1('dog', 'the cat'), 0);
near(rougeL('a b c d', 'a c d'), (2 * 1 * 0.75) / 1.75);  // common words in order: a c d
near(rougeL('d c b a', 'a b c d'), 2 * 0.25 * 0.25 / 0.5); // same words, reversed order: only 1 in order
assert(factFound('4,720', 'Total: 4720 rupees'));
assert(factFound('20 January 2026|2026-01-20', 'Due 2026-01-20'));
assert(!factFound('94.1%', 'accuracy of 94%'));
assert(!factFound('12,000', 'Total budget: 1,200,000'), 'part of a bigger number is not a match');
assert(factFound('1,50,000|150,000', 'deposit of Rs 1,50,000.'));
assert(factFound('2.3', 'Version 2.3 is late'));
assert(!factFound('2.3', 'version 2.31'));

(async () => {
  const ollama = await fakeOllama.start(0);
  const url = 'http://127.0.0.1:' + ollama.address().port;
  const run = await evaluate({ models: ['llama3.1:8b', 'missing-model'], ollama: url });
  ollama.close();
  assert.strictEqual(run.results.length, 12);
  const good = run.results.filter((r) => r.model === 'llama3.1:8b');
  assert(good.every((r) => !r.error && r.validJson === true && r.rouge1 >= 0 && r.rouge1 <= 1 && r.seconds >= 0));
  assert.strictEqual(good.find((r) => r.file === 'research-abstract.txt').categoryCorrect, false, 'fake model always says Report');
  assert(run.results.filter((r) => r.model === 'missing-model').every((r) => /not found/.test(r.error)));
  const text = report(run);
  assert.match(text, /\| llama3\.1:8b \| 100% \|/);
  assert.match(text, /\| missing-model \| - \| - \| - \| - \| - \| - \| - \| 6 \|/);
  console.log('All evaluation tests passed.');
})().catch((e) => { console.error(e); process.exit(1); });
