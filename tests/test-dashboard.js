// Tests the dashboard server (listing, file access rules, retry, questions) against a fake Ollama.
// Run: node tests/test-dashboard.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const fakeOllama = require('./fake-ollama');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'docuflow-dash-'));
for (const d of ['inbox', 'failed', 'logs', 'index', 'summary', 'processed/Contract']) fs.mkdirSync(path.join(base, d), { recursive: true });
const csv = (r) => r.map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(',');
fs.writeFileSync(path.join(base, 'logs', 'processing-log.csv'), '\uFEFFtimestamp,status,original_filename,final_filename,tags,summary_file,summary_source,sha256,error_message\r\n' + [
  ['2026-12-01T10:00:00Z', 'success', 'lease.pdf', 'lease_x.pdf', 'lease, rent', path.join(base, 'summary', 'lease_x.md'), 'ai', 'A1', ''],
  ['2026-12-02T10:00:00Z', 'failed', 'scan, "v2".pdf', '1700000000000_scan.pdf', '', '', '', '', 'No text could be extracted'],
  ['2026-12-03T10:00:00Z', 'success', 'notes.txt', 'notes_x.txt', 'garden', path.join(base, 'summary', 'notes_x.md'), 'fallback', 'B2', '']
].map(csv).join('\r\n') + '\r\n');
fs.writeFileSync(path.join(base, 'summary', 'lease_x.md'), '# Lease');
fs.writeFileSync(path.join(base, 'failed', '1700000000000_scan.pdf'), 'pdf');
const entry = (file, title, category, texts) => fs.writeFileSync(path.join(base, 'index', file.replace(/\.\w+$/, '.json')), JSON.stringify({
  title, category, finalFilename: file, processedPath: path.join(base, 'processed', category, file), summary: ['s'], keyFacts: ['Rent: 50,000'],
  embedModel: 'nomic-embed-text', passages: texts.map((text) => ({ text, vector: fakeOllama.fakeVector(text) }))
}));
entry('lease_x.pdf', 'Office Lease', 'Contract', ['The monthly rent is 50,000 and is due on the fifth day of each month.', 'Parking is included for two cars.']);
entry('notes_x.txt', 'Garden Notes', 'Notes', ['Water the tomatoes every morning.']);
fs.writeFileSync(path.join(base, 'index', 'broken.json'), '{not json'); // must be skipped, not crash
fs.writeFileSync(path.join(base, 'logs', 'errors.log'), '2026-12-01T10:00:00Z | DocuFlow | Prepare Input | Old crash | \r\n2026-12-05T10:00:00Z | DocuFlow | Check for Duplicate | Disk full | http://localhost:5678/x\r\n');

const { createServer } = require('../dashboard/server');

function request(port, method, url, { body, type = 'application/json', host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method, path: url, headers: { 'Content-Type': type, ...(host ? { Host: host } : {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], text: data, json: () => JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

(async () => {
  const ollama = await fakeOllama.start(0);
  const server = createServer(base, 'http://127.0.0.1:1'); // nothing listens on port 1: "Ollama not running"
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const live = createServer(base, 'http://127.0.0.1:' + ollama.address().port);
  await new Promise((r) => live.listen(0, '127.0.0.1', r));
  const askPort = live.address().port;

  // Page and listing
  const page = await request(port, 'GET', '/');
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /Ask your documents/);
  const { documents, crashes } = (await request(port, 'GET', '/api/documents')).json();
  assert.deepStrictEqual(crashes.map((c) => c.message), ['Disk full', 'Old crash'], 'crashes, newest first');
  assert.strictEqual(crashes[0].node, 'Check for Duplicate');
  assert.deepStrictEqual(documents.map((d) => d.original_filename), ['notes.txt', 'scan, "v2".pdf', 'lease.pdf'], 'newest first, CSV quotes parsed');
  assert.strictEqual(documents[2].details.title, 'Office Lease');
  assert.strictEqual(documents[2].details.searchable, true);
  assert.strictEqual(documents[1].canRetry, true);

  // Security: other hosts, files outside the folder, non-JSON posts
  assert.strictEqual((await request(port, 'GET', '/api/documents', { host: 'evil.example:3000' })).status, 403);
  assert.strictEqual((await request(port, 'GET', '/files?path=' + encodeURIComponent(path.join(base, 'summary', 'lease_x.md')))).text, '# Lease');
  assert.strictEqual((await request(port, 'GET', '/files?path=' + encodeURIComponent(path.join(base, '..', 'secret.txt')))).status, 404);
  assert.strictEqual((await request(port, 'GET', '/files?path=' + encodeURIComponent('C:\\Windows\\win.ini'))).status, 404);
  assert.strictEqual((await request(port, 'POST', '/api/retry', { body: '{"file":"1700000000000_scan.pdf"}', type: 'text/plain' })).status, 415);

  // Retry
  assert.match((await request(port, 'POST', '/api/retry', { body: { file: '..\\..\\x.pdf' } })).json().error, /Invalid file name/);
  const moved = await request(port, 'POST', '/api/retry', { body: { file: '1700000000000_scan.pdf' } });
  assert.strictEqual(moved.status, 200);
  assert(fs.existsSync(path.join(base, 'inbox', 'scan.pdf')), 'retried file is back in the inbox without the timestamp');
  assert.match((await request(port, 'POST', '/api/retry', { body: { file: '1700000000000_scan.pdf' } })).json().error, /no longer in the failed folder/);

  // Questions: the passage about rent ranks first and is cited
  const asked = (await request(askPort, 'POST', '/api/ask', { body: { question: 'When is the monthly rent due?' } })).json();
  assert.strictEqual(asked.answer, 'Fake answer based on [1].');
  assert.match(asked.sources[0].excerpt, /monthly rent/);
  assert.strictEqual(asked.sources[0].title, 'Office Lease');
  assert.match((await request(askPort, 'POST', '/api/ask', { body: { question: '  ' } })).json().error, /Type a question/);
  // Ollama not running: a clear message instead of a crash
  const down = (await request(port, 'POST', '/api/ask', { body: { question: 'rent?' } })).json();
  assert.match(down.error, /Ollama is not reachable/);

  server.close(); live.close(); ollama.close();
  fs.rmSync(base, { recursive: true, force: true });
  console.log('All dashboard tests passed.');
})().catch((e) => { console.error(e); process.exit(1); });
