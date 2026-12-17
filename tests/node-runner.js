// Runs a Code node from the workflow JSON outside n8n, with the same $json / $input / $node / $('Name') helpers.
// Used by the tests and by eval/evaluate.js, so both always use the workflow's real code.
const fs = require('node:fs');
const path = require('node:path');
const { configureWorkflow } = require('../scripts/configure');

const WORKFLOW_FILE = path.join(__dirname, '..', 'workflows', 'docuflow.json');

function createRunner({ baseDir, projectDir = path.join(__dirname, '..'), workflowFile = WORKFLOW_FILE } = {}) {
  // Same settings step users run (npm run configure): data folder and project folder filled in.
  const workflow = configureWorkflow(JSON.parse(fs.readFileSync(workflowFile, 'utf8')), { dataDir: baseDir, projectDir });
  const outputs = {}; // node name -> all output items (json), like a finished n8n run

  function run(name, inputs) {
    const node = workflow.nodes.find((n) => n.name === name);
    if (!node) throw new Error('node not found: ' + name);
    const src = node.parameters.jsCode;
    const items = inputs.map((json) => ({ json }));
    const $node = new Proxy({}, { get: (_, key) => ({ json: outputs[key]?.[0] }) });
    const $ = (key) => ({
      isExecuted: key in outputs,
      first: () => ({ json: outputs[key]?.[0] }),
      all: () => (outputs[key] || []).map((json) => ({ json }))
    });
    const result = new Function('$json', '$input', '$node', '$', 'Buffer', src)(items[0]?.json, { all: () => items }, $node, $, Buffer);
    outputs[name] = result.map((r) => r.json);
    return outputs[name];
  }
  return { workflow, outputs, run };
}

module.exports = { createRunner, WORKFLOW_FILE };
