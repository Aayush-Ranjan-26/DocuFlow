// Writes copies of the two workflows with your settings filled in, ready to import into n8n.
// Saves editing the folder in "Prepare Input", "Watch Inbox", "List Inbox Files" and "Format Error" by hand.
//
//   npm run configure                                   (data in .n8n-files in your home folder)
//   npm run configure -- --data-dir D:\docs\docuflow --model qwen2.5:7b --ollama-url http://127.0.0.1:11434 --no-notifications
//
// The configured files are written to configured/ (import both, then activate both).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MAIN = 'workflows/docuflow.json';
const ERROR = 'workflows/docuflow-error-handler.json';

// Replaces `const NAME = ...;` in a Code node's settings block. JSON.stringify writes a valid JS literal.
function setConst(code, name, value) {
  const re = new RegExp(`^const ${name} = [^\\n;]*;`, 'm');
  return re.test(code) ? code.replace(re, () => `const ${name} = ${JSON.stringify(value)};`) : code;
}

// options: dataDir, projectDir, ollamaUrl, model, notifications (true/false), polling (watch the folder by polling, needed in Docker)
function configureWorkflow(workflow, { dataDir, projectDir = ROOT, ollamaUrl, model, notifications, polling } = {}) {
  workflow = JSON.parse(JSON.stringify(workflow));
  for (const node of workflow.nodes) {
    const p = node.parameters;
    if (p.jsCode) {
      if (dataDir) p.jsCode = setConst(p.jsCode, 'BASE_DIR', dataDir);
      if (projectDir) p.jsCode = setConst(p.jsCode, 'PROJECT_DIR', projectDir);
      if (ollamaUrl) p.jsCode = setConst(p.jsCode, 'OLLAMA_URL', ollamaUrl);
      if (model) p.jsCode = setConst(p.jsCode, 'MODEL', model);
      if (notifications !== undefined) p.jsCode = setConst(p.jsCode, 'DESKTOP_NOTIFICATIONS', notifications);
    }
    if (node.name === 'Watch Inbox') {
      if (dataDir) p.path = path.join(dataDir, 'inbox');
      if (polling !== undefined) p.options = { ...p.options, usePolling: polling };
    }
    if (node.name === 'List Inbox Files' && dataDir) {
      p.command = `node "${path.join(projectDir, 'scripts', 'docuflow.js')}" list-inbox "${path.join(dataDir, 'inbox')}"`;
    }
  }
  return workflow;
}

const load = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

if (require.main === module) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const dataDir = path.resolve(arg('--data-dir') || process.env.DOCUFLOW_DIR || path.join(os.homedir(), '.n8n-files'));
  const options = {
    dataDir,
    ollamaUrl: arg('--ollama-url') || process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
    model: arg('--model'),
    notifications: !process.argv.includes('--no-notifications'),
    polling: process.argv.includes('--polling')
  };
  const out = path.resolve(arg('--out') || path.join(ROOT, 'configured'));
  fs.mkdirSync(path.join(dataDir, 'inbox'), { recursive: true });
  fs.mkdirSync(out, { recursive: true });
  for (const file of [MAIN, ERROR]) fs.writeFileSync(path.join(out, path.basename(file)), JSON.stringify(configureWorkflow(load(file), options), null, 2));
  console.log(`Data folder: ${dataDir}\nOllama:      ${options.ollamaUrl}\nWritten:     ${path.join(out, path.basename(MAIN))}\n             ${path.join(out, path.basename(ERROR))}\nImport both into n8n and switch both to Active.`);
}

module.exports = { configureWorkflow, load, MAIN, ERROR };
