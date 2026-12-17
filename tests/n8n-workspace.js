// Shared setup for the n8n end-to-end tests: a temp data folder, a throwaway n8n profile,
// and test copies of the workflows pointing at them (no real paths, no Google Sheets, no pop-ups).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exec } = require('node:child_process');
const { promisify } = require('node:util');

const { configureWorkflow, load, MAIN, ERROR } = require('../scripts/configure');

function createWorkspace(prefix, extraEnv = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const base = path.join(temp, 'files');
  const inbox = path.join(base, 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  // scripts/docuflow.js writes notifications to this file instead of showing pop-ups.
  const notifyLog = path.join(temp, 'notifications.txt');

  // A workflow with the same settings step users run (npm run configure), pointed at the temp folder.
  function loadWorkflow(file) {
    const workflow = configureWorkflow(load(file), { dataDir: base });
    const sheets = workflow.nodes.find((n) => n.name === 'Log to Google Sheets');
    if (sheets) sheets.disabled = true; // no credentials in tests
    if (JSON.stringify(workflow).includes('YOUR_WINDOWS_USERNAME')) throw new Error('a placeholder was not replaced in ' + file);
    return workflow;
  }
  function saveWorkflow(workflow) {
    const file = path.join(temp, workflow.id + '.json');
    fs.writeFileSync(file, JSON.stringify(workflow));
    return file;
  }

  const env = {
    ...process.env,
    N8N_USER_FOLDER: path.join(temp, 'n8n'),
    NODES_EXCLUDE: '[]',
    N8N_RESTRICT_FILE_ACCESS_TO: base,
    N8N_DIAGNOSTICS_ENABLED: 'false',
    N8N_LOG_LEVEL: 'warn',
    DB_SQLITE_POOL_SIZE: '1',
    DOCUFLOW_NOTIFY_LOG: notifyLog,
    ...extraEnv
  };
  // Async on purpose: the fake Ollama runs in the test's own process and must keep answering while n8n runs.
  const n8n = async (args) => (await promisify(exec)('n8n ' + args, { env, encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const notifications = () => (fs.existsSync(notifyLog) ? fs.readFileSync(notifyLog, 'utf8').trim().split(/\r?\n/) : []);

  return { temp, base, inbox, env, n8n, loadWorkflow, saveWorkflow, notifications };
}

module.exports = { createWorkspace, MAIN_WORKFLOW: MAIN, ERROR_WORKFLOW: ERROR };
