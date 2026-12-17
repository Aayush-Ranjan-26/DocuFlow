// End-to-end test: runs the real workflow in n8n (separate, throwaway n8n profile) against a fake Ollama.
// Needs n8n installed (npm install -g n8n). Port 11434 must be free (stop the real Ollama first).
// Run: node tests/e2e-n8n.js
const fs = require('node:fs');
const path = require('node:path');
const fakeOllama = require('./fake-ollama');
const fixtures = require('./fixtures');
const { createWorkspace, MAIN_WORKFLOW } = require('./n8n-workspace');

const { temp, base, inbox, n8n, loadWorkflow, saveWorkflow, notifications: readNotifications } = createWorkspace('docuflow-e2e-');

// 1. Test copy of the workflow
const workflow = loadWorkflow(MAIN_WORKFLOW);
workflow.id = 'docuflowE2Etest1';
delete workflow.settings.errorWorkflow; // the error workflow is tested in e2e-watch.js
// The CLI starts from the first trigger it finds; remove the folder watcher so it starts from "Process Existing Files".
workflow.nodes = workflow.nodes.filter((n) => n.name !== 'Watch Inbox');
delete workflow.connections['Watch Inbox'];
const testWorkflowFile = saveWorkflow(workflow);

// 2. Test documents
for (const [name, make] of Object.entries(fixtures.inboxFiles())) make(path.join(inbox, name));
const expected = Object.keys(fixtures.inboxFiles());

(async () => {
  const ollama = await fakeOllama.start(11434);
  let output = '';
  try {
    await n8n(`import:workflow --input="${testWorkflowFile}"`);
    // n8n 2.x only runs a workflow as a sub-workflow (used by "Process Existing Files") once it is published/active.
    await n8n("publish:workflow --id=" + workflow.id);
    // Runs the "Process Existing Files" path, which runs the full pipeline once per file in the inbox.
    output = await n8n('execute --id=' + workflow.id);
  } catch (err) {
    output = String(err.stdout || '') + String(err.stderr || '');
    console.error(output.slice(-4000));
    throw err;
  } finally {
    ollama.close();
  }
  fs.writeFileSync(path.join(temp, 'n8n-output.txt'), output);

  const rows = fixtures.readCsv(path.join(base, 'logs', 'processing-log.csv'));
  const byName = Object.fromEntries(rows.map((r) => [r.original_filename, r]));
  const problems = [];
  for (const name of expected) {
    const row = byName[name];
    const want = fixtures.expectedStatus(name);
    if (want === 'none' || want === 'duplicate') { if (row) problems.push(`${name}: should have been skipped (${want})`); }
    else if (!row) problems.push(`${name}: no log row`);
    else if (row.status !== want) problems.push(`${name}: status ${row.status}, expected ${want} (${row.error_message})`);
  }
  for (const row of rows.filter((r) => r.status === 'success')) {
    if (!fs.existsSync(row.summary_file)) problems.push(`${row.original_filename}: summary missing`);
    const processed = fixtures.findFile(path.join(base, 'processed'), row.final_filename);
    if (!processed) problems.push(`${row.original_filename}: processed file missing`);
  }
  fixtures.extraChecks(base, rows, problems, readNotifications());

  console.log(rows.map((r) => `  ${r.status.padEnd(8)} ${r.original_filename} -> ${r.final_filename || r.error_message}`).join('\n'));
  if (problems.length) {
    console.error('\nPROBLEMS:\n  ' + problems.join('\n  ') + '\nn8n output saved in ' + temp);
    process.exit(1);
  }
  fs.rmSync(temp, { recursive: true, force: true });
  console.log('\nEnd-to-end test passed (' + rows.length + ' files).');
})().catch((e) => { console.error(e); console.error('Temp folder kept: ' + temp); process.exit(1); });
