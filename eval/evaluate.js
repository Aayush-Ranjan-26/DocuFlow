// Measures summary quality and speed, and compares models, on the sample documents in eval/samples.
// It uses the workflow's own prompt ("Normalize Extracted Text") and parser ("Parse Ollama Response"),
// so the scores describe exactly what the workflow produces.
//
// Run:  node eval/evaluate.js                                  (model from the workflow settings)
//       node eval/evaluate.js --models llama3.1:8b,qwen2.5:7b,gemma2:9b
// Each model must be pulled first (ollama pull <model>). A report is saved in eval/results/.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunner } = require('../tests/node-runner');

// ---- Scores ----
const words = (text) => String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const f1 = (overlap, candidate, reference) => {
  if (!overlap) return 0;
  const p = overlap / candidate, r = overlap / reference;
  return (2 * p * r) / (p + r);
};
// ROUGE-1: how many words the summary shares with the reference summary.
function rouge1(candidate, reference) {
  const c = words(candidate), r = words(reference);
  const counts = {};
  r.forEach((w) => (counts[w] = (counts[w] || 0) + 1));
  let overlap = 0;
  c.forEach((w) => { if (counts[w] > 0) { overlap++; counts[w]--; } });
  return f1(overlap, c.length, r.length);
}
// ROUGE-L: the longest run of words in the same order (longest common subsequence).
function rougeL(candidate, reference) {
  const c = words(candidate), r = words(reference);
  let prev = new Array(r.length + 1).fill(0);
  for (const cw of c) {
    const row = [0];
    for (let j = 0; j < r.length; j++) row.push(cw === r[j] ? prev[j] + 1 : Math.max(prev[j + 1], row[j]));
    prev = row;
  }
  return f1(prev[r.length], c.length, r.length);
}
// A fact counts as found if any of its spellings ("a|b") appears in the output as a whole word or number
// (case and thousands separators ignored, so "4,720" matches "4720" but "12,000" does not match "1,200,000").
const normalize = (s) => String(s).toLowerCase().replace(/(\d),(?=\d)/g, '$1').replace(/\s+/g, ' ');
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const factFound = (fact, text) => fact.split('|').some((option) =>
  new RegExp('(^|[^\\p{L}\\p{N}])' + escapeRegex(normalize(option)) + '($|[^\\p{L}\\p{N}])', 'u').test(normalize(text)));

async function evaluate({ models, ollama = 'http://127.0.0.1:11434', samplesDir = path.join(__dirname, 'samples'), references = require('./references.json') } = {}) {
  const runner = createRunner({ baseDir: os.tmpdir() });
  const settings = runner.run('Prepare Input', [{ path: path.join(samplesDir, references[0].file) }])[0];
  models = models?.length ? models : [settings.model];
  const results = [];

  for (const model of models) {
    for (const ref of references) {
      const text = fs.readFileSync(path.join(samplesDir, ref.file), 'utf8');
      const [prepared] = runner.run('Prepare Input', [{ path: path.join(samplesDir, ref.file) }]);
      runner.outputs['Skip Duplicates'] = [{ ...prepared, sha256: 'eval' }];
      const [normalized] = runner.run('Normalize Extracted Text', [{ text }]);
      const row = { model, file: ref.file };
      const started = Date.now();
      try {
        // Same request as the "Summarize with Ollama" node.
        const res = await fetch(ollama + '/api/generate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, stream: false, format: 'json', options: { temperature: 0.1, num_ctx: 8192, num_predict: 900 }, prompt: normalized.summaryPrompt + normalized.text })
        });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || 'HTTP ' + res.status);
        row.seconds = (Date.now() - started) / 1000;
        row.tokensPerSecond = body.eval_count && body.eval_duration ? body.eval_count / (body.eval_duration / 1e9) : null;
        try { row.validJson = Array.isArray(JSON.parse(body.response).summary); } catch { row.validJson = false; }

        delete runner.outputs['Merge Part Notes'];
        const [parsed] = runner.run('Parse Ollama Response', [body]);
        const summary = parsed.summaryPoints.join(' ');
        const everything = [parsed.title, parsed.tldr, summary, ...parsed.keyFacts].join(' ');
        row.category = parsed.category;
        row.categoryCorrect = parsed.category === ref.category;
        row.factsFound = ref.facts.filter((f) => factFound(f, everything)).length / ref.facts.length;
        row.rouge1 = rouge1(summary, ref.summary.join(' '));
        row.rougeL = rougeL(summary, ref.summary.join(' '));
        row.summarySource = parsed.summarySource;
      } catch (err) {
        row.error = err.message.includes('fetch failed') ? `Ollama is not reachable at ${ollama}` : err.message;
      }
      results.push(row);
      console.log(`  ${model}  ${ref.file}  ${row.error ? 'ERROR ' + row.error : `${row.seconds.toFixed(1)} s, ROUGE-1 ${row.rouge1.toFixed(2)}, facts ${Math.round(row.factsFound * 100)}%`}`);
    }
  }
  return { models, results };
}

const pct = (v) => (v == null ? '-' : Math.round(v * 100) + '%');
const dec = (v, n = 2) => (v == null ? '-' : v.toFixed(n));
const mean = (rows, key) => {
  const values = rows.map((r) => (typeof r[key] === 'boolean' ? Number(r[key]) : r[key])).filter((v) => typeof v === 'number');
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
};

function report({ models, results }) {
  const lines = ['# DocuFlow evaluation', '', `Run: ${new Date().toISOString()}. Samples: ${new Set(results.map((r) => r.file)).size}.`, '',
    'Higher is better, except seconds. ROUGE compares the summary words with a hand-written reference summary;',
    '"Key facts" is the share of important values (amounts, dates, names) that appear anywhere in the output.', '',
    '## By model', '',
    '| Model | Valid JSON | Category correct | Key facts found | ROUGE-1 | ROUGE-L | Seconds per document | Tokens per second | Errors |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
  for (const model of models) {
    const rows = results.filter((r) => r.model === model);
    const ok = rows.filter((r) => !r.error);
    lines.push(`| ${model} | ${pct(mean(ok, 'validJson'))} | ${pct(mean(ok, 'categoryCorrect'))} | ${pct(mean(ok, 'factsFound'))} | ${dec(mean(ok, 'rouge1'))} | ${dec(mean(ok, 'rougeL'))} | ${dec(mean(ok, 'seconds'), 1)} | ${dec(mean(ok, 'tokensPerSecond'), 1)} | ${rows.length - ok.length} |`);
  }
  lines.push('', '## By document', '', '| Model | Document | Category | Key facts | ROUGE-1 | Seconds | Note |', '| :--- | :--- | :--- | ---: | ---: | ---: | :--- |');
  for (const r of results) {
    lines.push(r.error
      ? `| ${r.model} | ${r.file} | - | - | - | - | ${r.error.replace(/\|/g, '/')} |`
      : `| ${r.model} | ${r.file} | ${r.category}${r.categoryCorrect ? '' : ' (wrong)'} | ${pct(r.factsFound)} | ${dec(r.rouge1)} | ${dec(r.seconds, 1)} | ${r.summarySource === 'ai' ? '' : r.summarySource} |`);
  }
  return lines.join('\n') + '\n';
}

if (require.main === module) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const models = (arg('--models') || '').split(',').map((m) => m.trim()).filter(Boolean);
  const ollama = (arg('--ollama') || process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  evaluate({ models, ollama }).then((run) => {
    const text = report(run);
    const dir = path.join(__dirname, 'results');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'report-' + new Date().toISOString().replace(/[:.]/g, '-') + '.md');
    fs.writeFileSync(file, text);
    console.log('\n' + text + '\nSaved: ' + file);
    if (run.results.every((r) => r.error)) process.exit(1);
  });
}

module.exports = { evaluate, report, rouge1, rougeL, factFound };
