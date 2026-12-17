// Container start-up for n8n: on the first start it imports both workflows with the Docker settings filled in
// and activates them, then it runs n8n. Later starts keep whatever you changed in the n8n editor.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { configureWorkflow, load, MAIN, ERROR } = require('../scripts/configure');

const DATA_DIR = process.env.DOCUFLOW_DIR || '/data';
const n8nFolder = path.join(process.env.N8N_USER_FOLDER || os.homedir(), '.n8n');
const marker = path.join(n8nFolder, 'docuflow-imported');
fs.mkdirSync(path.join(DATA_DIR, 'inbox'), { recursive: true });
// On Windows n8n is a .cmd file, which needs a shell (only used when trying this script outside Docker).
const shell = process.platform === 'win32';

if (!fs.existsSync(marker)) {
  const settings = {
    dataDir: DATA_DIR,
    projectDir: path.join(__dirname, '..'),
    ollamaUrl: process.env.OLLAMA_URL || 'http://ollama:11434',
    model: process.env.DOCUFLOW_MODEL,
    notifications: false, // no desktop inside a container
    polling: true         // file events from the host don't reach the container; check the folder every few seconds instead
  };
  const n8n = (...args) => execFileSync('n8n', args, { stdio: 'inherit', shell });
  const ids = { [MAIN]: 'docuflowMainWf01', [ERROR]: 'docuflowErrorWf1' };
  for (const file of [ERROR, MAIN]) {
    const workflow = configureWorkflow(load(file), settings);
    workflow.id = ids[file];
    // Google Sheets needs your own credentials: enable the node in the editor after adding them.
    const sheets = workflow.nodes.find((n) => n.name === 'Log to Google Sheets');
    if (sheets) sheets.disabled = true;
    const tmp = path.join(os.tmpdir(), workflow.id + '.json');
    fs.writeFileSync(tmp, JSON.stringify(workflow));
    n8n('import:workflow', '--input=' + tmp);
    n8n('publish:workflow', '--id=' + workflow.id);
    fs.rmSync(tmp);
  }
  fs.mkdirSync(n8nFolder, { recursive: true });
  fs.writeFileSync(marker, new Date().toISOString() + '\n');
  console.log('DocuFlow workflows imported and activated.');
}

const child = spawn('n8n', ['start'], { stdio: 'inherit', shell });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('exit', (code) => process.exit(code ?? 0));
