// A tiny stand-in for Ollama (same URLs, canned answers) so the workflow and dashboard can be tested without a real model.
// Run standalone: node tests/fake-ollama.js [port]
const http = require('node:http');

function fakeVector(text) {
  // Same words -> similar vectors, so search results are predictable in tests.
  const v = new Array(16).fill(0);
  for (const word of String(text).toLowerCase().match(/[a-z]+/g) || []) {
    let h = 0;
    for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) % 16;
    v[h] += 1;
  }
  const len = Math.hypot(...v) || 1;
  return v.map((x) => x / len);
}

function answer(body) {
  const prompt = String(body.prompt || '');
  if (prompt.includes('of a longer document')) {
    return { summary: ['Part note about ' + (prompt.match(/This is part (\d+)/)?.[1] || '?')] };
  }
  if (prompt.includes('Answer the question')) return 'Fake answer based on [1].';
  return {
    title: 'Quarterly Budget Report',
    tldr: 'The budget grew by 10 percent.',
    summary: ['Revenue grew 10 percent.', 'Costs stayed flat.', 'Hiring is planned for Q3.'],
    tags: ['Budget', 'Finance', 'Q3 Report'],
    category: 'Report',
    key_facts: ['Total budget: 1,200,000', 'Deadline: 2026-03-31'],
    language: 'English'
  };
}

// failFirst: answer the first N generate requests with an error (to test the workflow's retries).
function start(port = 11434, { failFirst = 0 } = {}) {
  let failuresLeft = failFirst;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [] }));
      if (req.url === '/api/embed') {
        const input = Array.isArray(body.input) ? body.input : [body.input];
        return res.end(JSON.stringify({ model: body.model, embeddings: input.map(fakeVector) }));
      }
      if (req.url === '/api/generate') {
        if (body.model === 'missing-model') {
          res.statusCode = 404;
          return res.end(JSON.stringify({ error: `model '${body.model}' not found` }));
        }
        if (failuresLeft > 0) {
          failuresLeft--;
          server.failedRequests++;
          res.statusCode = 503;
          return res.end('{"error":"model is loading, try again"}');
        }
        const a = answer(body);
        const response = typeof a === 'string' ? a : JSON.stringify(a);
        return res.end(JSON.stringify({
          model: body.model, response, done: true,
          prompt_eval_count: Math.ceil(String(body.prompt).length / 4), eval_count: Math.ceil(response.length / 4),
          eval_duration: 2e9, total_duration: 3e9
        }));
      }
      res.statusCode = 404;
      res.end('{"error":"not found"}');
    });
  });
  server.failedRequests = 0;
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (require.main === module) {
  const port = Number(process.argv[2] || 11434);
  start(port, { failFirst: Number(process.argv[3] || 0) }).then(() => console.log('Fake Ollama listening on http://127.0.0.1:' + port));
}
module.exports = { start, fakeVector };
