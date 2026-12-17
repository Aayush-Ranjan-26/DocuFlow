// DocuFlow dashboard: lists processed documents, answers questions about them, and retries failed files.
// No packages needed. Run: node dashboard/server.js   then open http://localhost:3000
//
// Settings (environment variables, all optional):
//   DOCUFLOW_DIR   folder used by the workflow (default: .n8n-files in your home folder)
//   OLLAMA_URL     default http://127.0.0.1:11434
//   DOCUFLOW_MODEL model that writes answers (default llama3.1:8b)
//   PORT           default 3000
//   HOST           default 127.0.0.1 (only this computer); Docker sets 0.0.0.0 inside the container
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseCsv } = require('../scripts/docuflow');

const BASE = path.resolve(process.env.DOCUFLOW_DIR || path.join(os.homedir(), '.n8n-files'));
const OLLAMA = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
const MODEL = process.env.DOCUFLOW_MODEL || 'llama3.1:8b';
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const inside = (file, dir) => {
  const rel = path.relative(dir, path.resolve(file));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function readLog(base) {
  const file = path.join(base, 'logs', 'processing-log.csv');
  return fs.existsSync(file) ? parseCsv(fs.readFileSync(file, 'utf8')) : [];
}

// shortcut: reads every index file on each request; fine for a few thousand documents, add a cache beyond that
function readIndex(base) {
  const dir = path.join(base, 'index');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
    try { return [JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))]; } catch { return []; }
  });
}

function listDocuments(base) {
  const index = Object.fromEntries(readIndex(base).map((d) => [d.finalFilename, d]));
  return readLog(base).reverse().map((row) => {
    const doc = index[row.final_filename];
    return {
      ...row,
      canRetry: row.status === 'failed' && !!row.final_filename && fs.existsSync(path.join(base, 'failed', row.final_filename)),
      details: doc && {
        title: doc.title, tldr: doc.tldr, category: doc.category, language: doc.language, summary: doc.summary,
        keyFacts: doc.keyFacts, processedPath: doc.processedPath,
        searchable: !!doc.embedModel && doc.passages.some((p) => p.vector), searchError: doc.searchError
      }
    };
  });
}

// Crashes recorded by the "DocuFlow - Error Handler" workflow, newest first.
function readCrashes(base) {
  const file = path.join(base, 'logs', 'errors.log');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).reverse().map((line) => {
    const [timestamp, workflow, node, message, url] = line.split(' | ');
    return { timestamp, workflow, node, message, url };
  });
}

async function callOllama(ollama, endpoint, body) {
  let res;
  try {
    res = await fetch(ollama + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new Error(`Ollama is not reachable at ${ollama}. Start Ollama and try again.`);
  }
  if (!res.ok) throw new Error(`Ollama ${endpoint} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const cosine = (a, b) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na * nb) || 1);
};

async function ask(base, ollama, question) {
  const docs = readIndex(base).filter((d) => d.embedModel && d.passages?.some((p) => p.vector));
  if (!docs.length) return { answer: 'No documents are searchable yet. Process a document with Ollama running and the embedding model installed (ollama pull nomic-embed-text).', sources: [] };

  // Embed the question with the same model(s) the documents were indexed with.
  const questionVectors = {};
  for (const model of new Set(docs.map((d) => d.embedModel))) {
    questionVectors[model] = (await callOllama(ollama, '/api/embed', { model, input: [question] })).embeddings[0];
  }
  const hits = docs
    .flatMap((d) => d.passages.filter((p) => p.vector).map((p) => ({ doc: d, text: p.text, score: cosine(questionVectors[d.embedModel], p.vector) })))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  const prompt = 'Answer the question using only the numbered excerpts below. Cite the excerpts you used like [1]. ' +
    'If the answer is not in them, say that you could not find it in the documents.\n\n' +
    hits.map((h, i) => `[${i + 1}] From "${h.doc.title}" (${h.doc.finalFilename}):\n${h.text}`).join('\n\n') +
    `\n\nQuestion: ${question}\nAnswer:`;
  const result = await callOllama(ollama, '/api/generate', { model: MODEL, prompt, stream: false, options: { temperature: 0.2, num_ctx: 8192 } });
  return {
    answer: String(result.response || '').trim(),
    sources: hits.map((h, i) => ({ number: i + 1, title: h.doc.title, file: h.doc.finalFilename, processedPath: h.doc.processedPath, excerpt: h.text.slice(0, 400), score: Math.round(h.score * 100) / 100 }))
  };
}

// Moves a failed file back into the inbox; the workflow's folder watcher then processes it again.
function retry(base, name) {
  if (typeof name !== 'string' || !name || name !== path.basename(name)) throw new Error('Invalid file name.');
  const from = path.join(base, 'failed', name);
  if (!fs.existsSync(from)) throw new Error('That file is no longer in the failed folder.');
  const to = path.join(base, 'inbox', name.replace(/^\d+_/, ''));
  if (fs.existsSync(to)) throw new Error('A file with that name is already waiting in the inbox.');
  fs.renameSync(from, to);
  return { movedTo: to };
}

const TYPES = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8' };

function createServer(base = BASE, ollama = OLLAMA) {
  return http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
      res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
    };
    // Only answer requests addressed to this computer (blocks other websites reaching it via DNS rebinding).
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '')) return send(403, { error: 'Forbidden' });
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        return send(200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/api/documents') {
        return send(200, { baseDir: base, documents: listDocuments(base), crashes: readCrashes(base) });
      }
      if (req.method === 'GET' && url.pathname === '/files') {
        const file = url.searchParams.get('path') || '';
        if (!inside(file, base) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(404, { error: 'File not found.' });
        const type = TYPES[path.extname(file).toLowerCase()];
        res.writeHead(200, {
          'Content-Type': type || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': (type ? 'inline' : 'attachment') + '; filename="' + encodeURIComponent(path.basename(file)) + '"'
        });
        return fs.createReadStream(file).pipe(res);
      }
      if (req.method === 'POST' && (url.pathname === '/api/ask' || url.pathname === '/api/retry')) {
        // JSON only: browsers cannot send this from other websites without permission (CORS preflight).
        if (!String(req.headers['content-type']).startsWith('application/json')) return send(415, { error: 'Send JSON.' });
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 10000) return send(413, { error: 'Request too large.' }); }
        const body = JSON.parse(raw || '{}');
        if (url.pathname === '/api/retry') return send(200, retry(base, body.file));
        const question = String(body.question || '').trim();
        if (!question) return send(400, { error: 'Type a question first.' });
        return send(200, await ask(base, ollama, question.slice(0, 1000)));
      }
      send(404, { error: 'Not found.' });
    } catch (err) {
      send(400, { error: err.message });
    }
  });
}

if (require.main === module) {
  createServer().listen(PORT, HOST, () => {
    console.log(`DocuFlow dashboard: http://localhost:${PORT}  (documents folder: ${BASE})`);
  });
}
module.exports = { createServer, parseCsv };
