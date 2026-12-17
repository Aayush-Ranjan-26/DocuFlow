// Offline test for the workflow's Code nodes and the commands they build (no n8n or Ollama needed).
// It runs each node's code from the workflow JSON with fake Ollama answers, in a temporary folder.
// Run: node tests/test-pipeline.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { execSync } = require('node:child_process');

const { createRunner } = require('./node-runner');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'docuflow-test-'));
const inbox = path.join(base, 'inbox');
fs.mkdirSync(inbox);
const runner = createRunner({ baseDir: base });
const { workflow, outputs } = runner;
const runCode = runner.run;
const out = (name) => outputs[name]?.[0]; // like $node['Name'].json in n8n
const processed = (row) => path.join(base, 'processed', row.category || 'Other', row.final_filename);

// n8n's Execute Command node runs commands through cmd.exe, which caps a command at 8191 characters.
function run(command) {
  assert(command.length < 8191, 'command too long for cmd.exe: ' + command.length);
  return execSync(command, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}
const log = path.join(base, 'logs', 'processing-log.csv');
const appendLog = (row) => fs.appendFileSync(log, row.logLine); // what "Append to Local Log" does
const { parseCsv } = require('../scripts/docuflow');
const readLog = () => parseCsv(fs.readFileSync(log, 'utf8'));
const ollama = (obj) => ({ response: typeof obj === 'string' ? obj : JSON.stringify(obj) });

// partAnswers: fake Ollama answers for each part of a long document (simulates Split -> Summarize Each Part -> Merge).
function processFile(filename, content, ollamaAnswer, text, partAnswers = null) {
  fs.writeFileSync(path.join(inbox, filename), content);
  const [prep] = runCode('Prepare Input', [{ path: path.join(inbox, filename) }]);
  const kept = runCode('Skip Duplicates', [{ stdout: run(prep.checkDuplicateCommand) }]);
  if (!kept.length) return null;
  runCode('Normalize Extracted Text', [{ text }]);
  delete outputs['Merge Part Notes'];
  delete outputs['Summarize Each Part'];
  if (partAnswers) {
    outputs['Summarize Each Part'] = partAnswers;
    runCode('Merge Part Notes', partAnswers);
  }
  const parsed = runCode('Parse Ollama Response', [{ ...ollama(ollamaAnswer), prompt_eval_count: 1000, eval_count: 200 }])[0];
  runCode('Add Summary Path', [{ stdout: run(parsed.moveCommand) }]);
  const [row] = runCode('Prepare Success Log', [{}]);
  appendLog(row);
  return row;
}

// 1. Ignored files
assert.deepStrictEqual(runCode('Prepare Input', [{ path: path.join(inbox, 'notes.xyz') }]), []);
assert.deepStrictEqual(runCode('Prepare Input', [{ path: path.join(inbox, '~$draft.docx') }]), []);

// 2. Normal file (apostrophe in the name checks shell quoting); creates folders and log header
const answer = { summary: ['Point one', 'Point two', 'Point three'], tags: ['Machine Learning', 'AI', 'data'] };
const first = processFile("Bob's Report.pdf", 'content A', answer, 'Some text. More text.');
assert.strictEqual(first.status, 'success');
assert.strictEqual(first.summary_source, 'ai');
assert.match(first.final_filename, /^\d{4}-\d{2}-\d{2}_machine-learning_ai_data_Bob's Report\.pdf$/);
assert(fs.existsSync(processed(first)));
assert(!fs.existsSync(path.join(inbox, "Bob's Report.pdf")));
assert(first.summary_file.endsWith(first.final_filename.replace(/\.pdf$/, '.md')));

// 3. Same name, different content: no overwrite, gets _1
const second = processFile("Bob's Report.pdf", 'content B', answer, 'Other text.');
assert.match(second.final_filename, /_Bob's Report_1\.pdf$/);
assert.strictEqual(fs.readFileSync(processed(first), 'utf8'), 'content A');

// 4. Same content again under a new name: detected as duplicate and moved to duplicates\
assert.strictEqual(processFile('copy.pdf', 'content A', answer, 'x'), null);
assert(!fs.existsSync(path.join(inbox, 'copy.pdf')));
assert.strictEqual(fs.readdirSync(path.join(base, 'duplicates')).length, 1);

// 5. Bad model answers are flagged instead of silently passing as AI output
assert.strictEqual(processFile('a.pdf', 'content C', '{}', 'First sentence. Second sentence. Third sentence.').summary_source, 'fallback');
assert.strictEqual(processFile('b.pdf', 'content D', 'just some prose', 'Alpha beta. Gamma delta.').summary_source, 'partial-ai');

// 6. Long text is split into parts, each small enough for the model
const long = Array.from({ length: 3000 }, (_, i) => `Sentence number ${i} talks about topic ${i % 7}.`).join(' ');
fs.writeFileSync(path.join(inbox, 'long.pdf'), 'content E');
runCode('Skip Duplicates', [{ stdout: run(runCode('Prepare Input', [{ path: path.join(inbox, 'long.pdf') }])[0].checkDuplicateCommand) }]);
const [normalized] = runCode('Normalize Extracted Text', [{ text: long }]);
assert.deepStrictEqual(runCode('Short Document Only', [normalized]), []);
const parts = runCode('Split Long Document', [normalized]);
assert(parts.length >= 2, 'expected several parts');
assert(parts.every((p) => p.text.length <= normalized.chunkChars));
assert.strictEqual(parts.map((p) => p.text).join(' ').replace(/\s+/g, ' '), long.replace(/\s+/g, ' '));
const merged = runCode('Merge Part Notes', parts.map((p) => ollama({ summary: ['note ' + p.chunkIndex] })))[0];
assert.strictEqual(merged.chunkCount, parts.length);
assert(merged.text.startsWith('- note 1'));
assert.throws(() => runCode('Merge Part Notes', [{ error: { message: 'timeout' } }]), /timeout/);
assert.strictEqual(runCode('Short Document Only', [{ text: 'short', chunkChars: 12000 }]).length, 1);

// 7. Failure path: file goes to failed\, and a missing file is reported honestly
runCode('Prepare Input', [{ path: path.join(inbox, 'long.pdf') }]);
const [failure] = runCode('Handle Failure', [{ error: { message: 'Ollama is not running' } }]);
let [failRow] = runCode('Prepare Failure Log', [{ stdout: run(failure.moveToFailedCommand) }]);
assert.strictEqual(failRow.status, 'failed');
assert(fs.existsSync(path.join(base, 'failed', failRow.final_filename)));
appendLog(failRow);
[failRow] = runCode('Prepare Failure Log', [{ stdout: run(runCode('Handle Failure', [{ error: { message: 'x' } }])[0].moveToFailedCommand) }]);
assert.strictEqual(failRow.final_filename, '');
assert.match(failRow.error_message, /no longer in the inbox/);

// 8. The CSV log opens cleanly (quotes, commas, apostrophes) and has one row per processed file
const rows = readLog();
assert.deepStrictEqual(rows.map((r) => r.status), ['success', 'success', 'success', 'success', 'failed']);
assert.strictEqual(rows[0].tags, 'Machine Learning, AI, data');
assert.strictEqual(rows[4].error_message, 'Ollama is not running');

// 9. "Process Existing Files" turns the folder listing into one item per file
assert.deepStrictEqual(runCode('One Item per File', [{ stdout: 'C:\\a.pdf\r\nC:\\b.docx\r\n' }]), [{ path: 'C:\\a.pdf' }, { path: 'C:\\b.docx' }]);

// 10. Richer summary: title, TL;DR, category folder, key facts, language, more points for longer text
const rich = {
  title: 'Office Lease', tldr: 'A two-year lease.', summary: ['a', 'b', 'c', 'd', 'e', 'f'], tags: ['lease', 'rent', 'office'],
  category: 'contract', key_facts: [{ Rent: '50,000 per month' }, 'Start: 2026-01-01'], language: 'English'
};
const lease = processFile('lease.docx', 'content F', rich, 'Clause. '.repeat(1000));
assert.strictEqual(lease.summary_source, 'ai');
assert(fs.existsSync(path.join(base, 'processed', 'Contract', lease.final_filename)), 'category folder uses the configured spelling');
const leaseDoc = out('Add Summary Path');
assert.strictEqual(leaseDoc.summaryPoints.length, 5, '8000 characters -> 5 points');
assert.deepStrictEqual(leaseDoc.keyFacts, ['Rent: 50,000 per month', 'Start: 2026-01-01']);
assert.match(leaseDoc.summaryMarkdown, /^# Office Lease\n\n> \*\*TL;DR:\*\* A two-year lease\./);
assert.match(leaseDoc.summaryMarkdown, /## Key facts\n- Rent: 50,000 per month/);
assert(!leaseDoc.summaryMarkdown.includes('summarized in parts'), '8000 characters is one part');
const partAnswers = [1, 2, 3].map((i) => ({ ...ollama({ summary: ['part ' + i] }), prompt_eval_count: 3000, eval_count: 50 }));
const longRow = processFile('long2.pdf', 'content H', rich, 'Long sentence here. '.repeat(1000), partAnswers);
assert.match(out('Parse Ollama Response').summaryMarkdown, /Long document: summarized in 3 parts/);
// Metrics: tokens of all 4 calls (3 parts + final), number of parts, text size, time, model
assert.strictEqual(longRow.prompt_tokens, 10000);
assert.strictEqual(longRow.output_tokens, 350);
assert.strictEqual(longRow.parts, 3);
assert.strictEqual(longRow.text_chars, 20000 - 1);
assert.match(longRow.duration_seconds, /^\d+\.\d$/);
assert.strictEqual(longRow.model, 'llama3.1:8b');
assert.strictEqual(leaseDoc.parts, 1);
assert.match(out('Normalize Extracted Text').summaryPrompt, /exactly one of: Invoice, Receipt, Contract/);
assert.strictEqual(processFile('odd.txt', 'content G', { ...rich, category: 'Shopping list' }, 'x').final_filename.length > 0, true);
assert.strictEqual(out('Parse Ollama Response').category, 'Other', 'unknown categories become Other');

// 11. Routing: text PDFs vs scanned PDFs vs other formats
assert.strictEqual(runCode('PDF Has Text', [{ text: 'word '.repeat(30), numpages: 1 }]).length, 1);
assert.strictEqual(runCode('Scanned PDF Only', [{ text: ' 1 ', numpages: 3 }]).length, 1);
assert.strictEqual(runCode('PDF Has Text', [{ text: '', numpages: 1 }]).length, 0);
assert.strictEqual(runCode('Other Formats Only', [{ extension: '.pptx' }]).length, 1);
assert.strictEqual(runCode('Other Formats Only', [{ extension: '.pdf' }]).length, 0);
const [txtPrep] = runCode('Prepare Input', [{ path: path.join(inbox, 'Tom & Jerry 100%.txt') }]);
fs.writeFileSync(txtPrep.sourcePath, 'Text with special characters & | < > ^ %');
assert.strictEqual(run(txtPrep.extractCommand), 'Text with special characters & | < > ^ %');

// 12. Search index: passages cover the whole text, vectors are stored, a failed embedding still writes the entry
outputs['Add Summary Path'] = [leaseDoc]; // index the lease document from test 10
const [toEmbed] = runCode('Prepare Search Index', [{}]);
assert(toEmbed.input.length >= 5 && toEmbed.input.every((p) => p.length <= 1500));
assert.strictEqual(toEmbed.input.join('').replace(/\s/g, ''), leaseDoc.text.replace(/\s/g, '').slice(0, toEmbed.input.join('').replace(/\s/g, '').length));
const [entry] = runCode('Build Index Entry', [{ embeddings: toEmbed.input.map(() => [0.123456, 0.5]) }]);
assert.strictEqual(entry.passages[0].vector[0], 0.1235);
assert.strictEqual(entry.category, 'Contract');
assert(entry.indexFile.endsWith('.json'));
const [noVectors] = runCode('Build Index Entry', [{ error: { message: 'model "nomic-embed-text" not found' } }]);
assert.match(noVectors.searchError, /not found/);
assert.strictEqual(noVectors.passages[0].vector, null);

// 13. Personal data is masked before Google Sheets
const [masked] = runCode('Mask Personal Data', [{
  original_filename: 'Resume - priya.sharma@gmail.com.pdf', final_filename: 'x', tags: 'ABCDE1234F', summary_file: '',
  error_message: 'Call +91 98765 43210 or 9876543210, card 4111 1111 1111 1111, Aadhaar 1234 5678 9012, SSN 123-45-6789, date 2026-12-17, total 5000'
}]);
assert.strictEqual(masked.original_filename, 'Resume - [email].pdf');
assert.strictEqual(masked.tags, '[PAN]');
assert.strictEqual(masked.error_message, 'Call [phone] or [phone], card [number], Aadhaar [number], SSN [SSN], date 2026-12-17, total 5000');

// 14. Notifications: a safe command for success and failure (quotes in names)
const [note] = runCode('Build Notification', [{ status: 'failed', original_filename: "Bob's \"file\" & 100%.pdf", error_message: 'boom' }]);
assert(note.notifyCommand.startsWith('node "') && note.notifyCommand.length < 8191);
const notifyLog = path.join(base, 'notifications.txt');
execSync(note.notifyCommand, { env: { ...process.env, DOCUFLOW_NOTIFY_LOG: notifyLog } });
assert.strictEqual(fs.readFileSync(notifyLog, 'utf8'), 'Document failed | Bob\'s "file" & 100%.pdf: boom\n');

// 15. Every $node['...'] reference in the workflow points to a node that exists and runs earlier
const names = new Set(workflow.nodes.map((n) => n.name));
for (const n of workflow.nodes) {
  for (const [, ref] of JSON.stringify(n.parameters).matchAll(/\$node\[\\?["'](.+?)\\?["']\]/g)) {
    assert(names.has(ref), `${n.name} refers to missing node "${ref}"`);
  }
}
for (const [from, { main }] of Object.entries(workflow.connections)) {
  for (const out of main) for (const t of out) assert(names.has(t.node) && names.has(from), `bad connection ${from} -> ${t.node}`);
}

// 16. A log written by an older version (9 columns) gets the new column names; old rows are kept
const oldBase = fs.mkdtempSync(path.join(os.tmpdir(), 'docuflow-test-'));
fs.mkdirSync(path.join(oldBase, 'logs'));
fs.mkdirSync(path.join(oldBase, 'inbox'));
const oldLog = path.join(oldBase, 'logs', 'processing-log.csv');
fs.writeFileSync(oldLog, '\uFEFFtimestamp,status,original_filename,final_filename,tags,summary_file,summary_source,sha256,error_message\r\n"2026-01-01","success","old.pdf","x.pdf","a","s.md","ai","HASH",""\r\n');
const oldRunner = createRunner({ baseDir: oldBase });
fs.writeFileSync(path.join(oldBase, 'inbox', 'new.pdf'), 'new content');
run(oldRunner.run('Prepare Input', [{ path: path.join(oldBase, 'inbox', 'new.pdf') }])[0].checkDuplicateCommand);
const upgraded = fs.readFileSync(oldLog, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
assert(upgraded[0].endsWith(',duration_seconds,text_chars,parts,prompt_tokens,output_tokens,model'), upgraded[0]);
assert.strictEqual(upgraded[1], '"2026-01-01","success","old.pdf","x.pdf","a","s.md","ai","HASH",""');
run(oldRunner.run('Prepare Input', [{ path: path.join(oldBase, 'inbox', 'new.pdf') }])[0].checkDuplicateCommand);
assert.strictEqual(fs.readFileSync(oldLog, 'utf8').split(/\r?\n/).filter(Boolean).length, 2, 'running again changes nothing');
fs.rmSync(oldBase, { recursive: true, force: true });

// 17. Works with macOS / Linux / Docker style paths (forward slashes) too
const slashBase = fs.mkdtempSync(path.join(os.tmpdir(), 'docuflow-test-')).replace(/\\/g, '/');
const slashRunner = createRunner({ baseDir: slashBase });
fs.mkdirSync(slashBase + '/inbox');
fs.writeFileSync(slashBase + '/inbox/plan.txt', 'unique slash content');
const [slashPrep] = slashRunner.run('Prepare Input', [{ path: slashBase + '/inbox/plan.txt' }]);
assert.strictEqual(slashPrep.sep, '/');
assert.strictEqual(slashPrep.logFile, slashBase + '/logs/processing-log.csv');
slashRunner.run('Skip Duplicates', [{ stdout: run(slashPrep.checkDuplicateCommand) }]);
slashRunner.run('Normalize Extracted Text', [{ text: run(slashPrep.extractCommand) }]);
const [slashParsed] = slashRunner.run('Parse Ollama Response', [ollama(answer)]);
const [slashDoc] = slashRunner.run('Add Summary Path', [{ stdout: run(slashParsed.moveCommand) }]);
assert(fs.existsSync(path.join(slashBase, 'processed', 'Other', slashDoc.finalFilename)));
slashRunner.run('Prepare Search Index', [{}]);
assert(slashRunner.run('Build Index Entry', [{ embeddings: null }])[0].indexFile.startsWith(slashBase + '/index/'));
fs.rmSync(slashBase, { recursive: true, force: true });

// 18. Settings filled in by `npm run configure`, and nothing Windows-only left in the workflow
const { configureWorkflow, load, MAIN, ERROR } = require('../scripts/configure');
const configured = configureWorkflow(load(MAIN), { dataDir: base, ollamaUrl: 'http://ollama:11434', notifications: false, polling: true });
const prepCode = configured.nodes.find((n) => n.name === 'Prepare Input').parameters.jsCode;
assert(prepCode.includes('const BASE_DIR = ' + JSON.stringify(base) + ';'));
assert(prepCode.includes('const OLLAMA_URL = "http://ollama:11434";') && prepCode.includes('const DESKTOP_NOTIFICATIONS = false;'));
const watch = configured.nodes.find((n) => n.name === 'Watch Inbox').parameters;
assert.strictEqual(watch.path, path.join(base, 'inbox'));
assert.strictEqual(watch.options.usePolling, true);
fs.writeFileSync(path.join(inbox, 'listed.txt'), 'x');
assert(run(configured.nodes.find((n) => n.name === 'List Inbox Files').parameters.command).split('\n').includes(path.join(inbox, 'listed.txt')));
assert(configureWorkflow(load(ERROR), { dataDir: base }).nodes.find((n) => n.name === 'Format Error').parameters.jsCode.includes(JSON.stringify(base)));
for (const file of [MAIN, ERROR]) assert(!/powershell|\.ps1/i.test(JSON.stringify(load(file))), file + ' still calls PowerShell');

fs.rmSync(base, { recursive: true, force: true });
console.log('All pipeline tests passed.');
