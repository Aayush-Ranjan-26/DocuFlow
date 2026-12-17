// Live test: starts n8n for real (throwaway profile, ports 5690/5691), with the folder watcher, retries and the
// error workflow switched on, then drops files into the inbox like a user would.
// Needs n8n installed and port 11434 free (stop the real Ollama first). Takes about 2 minutes.
// Run: node tests/e2e-watch.js
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execSync } = require('node:child_process');
const fakeOllama = require('./fake-ollama');
const { parseCsv } = require('../dashboard/server');
const { createWorkspace, MAIN_WORKFLOW, ERROR_WORKFLOW } = require('./n8n-workspace');

const PORT = 5690;
// Log level info: the test waits for n8n's "Activated workflow" message before dropping files.
const ws = createWorkspace('docuflow-watch-', { N8N_PORT: String(PORT), N8N_RUNNERS_BROKER_PORT: '5691', N8N_CONCURRENCY_PRODUCTION_LIMIT: '1', N8N_LOG_LEVEL: 'info' });
const main = ws.loadWorkflow(MAIN_WORKFLOW);
main.id = 'docuflowWatchTst';
// A file named crash-test makes "Prepare Input" throw, to check that the error workflow catches crashes.
const prepare = main.nodes.find((n) => n.name === 'Prepare Input').parameters;
prepare.jsCode = "if (String($json.path || '').includes('crash-test')) throw new Error('Simulated crash for the test');\n" + prepare.jsCode;
const errorWorkflow = ws.loadWorkflow(ERROR_WORKFLOW);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, check, seconds) {
  for (let i = 0; i < seconds; i++) {
    if (await check()) return;
    await sleep(1000);
  }
  throw new Error('Timed out waiting for: ' + what);
}
const logRows = () => {
  const file = path.join(ws.base, 'logs', 'processing-log.csv');
  return fs.existsSync(file) ? parseCsv(fs.readFileSync(file, 'utf8')) : [];
};
const errorLog = () => {
  const file = path.join(ws.base, 'logs', 'errors.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};

(async () => {
  await ws.n8n(`import:workflow --input="${ws.saveWorkflow(errorWorkflow)}"`);
  await ws.n8n(`import:workflow --input="${ws.saveWorkflow(main)}"`);
  await ws.n8n('publish:workflow --id=' + main.id);
  await ws.n8n('publish:workflow --id=' + errorWorkflow.id); // n8n 2.x only calls an error workflow that is published
  // The first Ollama request fails like a model that is still loading: the workflow must retry and succeed.
  const ollama = await fakeOllama.start(11434, { failFirst: 1 });
  const server = spawn('n8n start', { env: ws.env, shell: true });
  let output = '';
  server.stdout.on('data', (d) => (output += d));
  server.stderr.on('data', (d) => (output += d));
  try {
    await waitFor('n8n to activate the workflow', () => /Activated workflow|Editor is now accessible/i.test(output), 180);
    await sleep(5000); // let the folder watcher start

    fs.writeFileSync(path.join(ws.inbox, 'dropped note.txt'), 'The landlord confirmed the rent of 50,000 is due on the 5th of each month.');
    await waitFor('the dropped file to be logged', () => logRows().some((r) => r.original_filename === 'dropped note.txt'), 120);
    const row = logRows().find((r) => r.original_filename === 'dropped note.txt');
    if (row.status !== 'success') throw new Error('dropped file failed: ' + row.error_message);
    if (ollama.failedRequests !== 1) throw new Error('the fake Ollama failure did not happen');
    if (!(Number(row.prompt_tokens) > 0 && Number(row.duration_seconds) >= 5)) throw new Error('metrics missing (or no 5 s retry wait): ' + JSON.stringify(row));
    console.log('  ok  folder watcher picked up a new file');
    console.log('  ok  Ollama failed once, the retry succeeded (took ' + row.duration_seconds + ' s)');
    console.log('  ok  metrics logged: ' + row.prompt_tokens + ' prompt tokens, ' + row.output_tokens + ' output tokens');

    fs.writeFileSync(path.join(ws.inbox, 'crash-test.txt'), 'x');
    await waitFor('the crash to reach errors.log', () => errorLog().includes('Simulated crash for the test'), 90);
    if (!errorLog().includes('Prepare Input')) throw new Error('errors.log does not name the node: ' + errorLog());
    await waitFor('the crash notification', () => ws.notifications().some((n) => n.startsWith('DocuFlow crashed')), 15);
    console.log('  ok  a crash was caught by the error workflow, logged and notified');
    if (!ws.notifications().some((n) => n.startsWith('Document summarized'))) throw new Error('no success notification');

    console.log('\nLive n8n test passed.');
  } catch (err) {
    console.error('\nFAILED: ' + err.message + '\nn8n output (end):\n' + output.slice(-3000) + '\nTemp folder kept: ' + ws.temp);
    process.exitCode = 1;
  } finally {
    execSync(`taskkill /PID ${server.pid} /T /F`, { stdio: 'ignore' }); // stops the n8n this test started
    ollama.close();
  }
  if (!process.exitCode) fs.rmSync(ws.temp, { recursive: true, force: true });
})();
