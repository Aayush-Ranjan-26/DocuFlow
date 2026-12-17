// File and text helpers for the DocuFlow workflow. Runs anywhere Node.js runs (Windows, macOS, Linux, Docker),
// and needs no npm packages. The workflow's "Execute Command" nodes call it like this:
//
//   node docuflow.js <command> <arguments as base64 JSON>
//
// Arguments are base64 so that file names with quotes, spaces, & or % pass safely through cmd.exe and sh.
// Commands: check-duplicate, move-processed, move-failed, list-inbox <folder>, extract, notify.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

// ---------- CSV log ----------
function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const [header, ...data] = rows;
  return data.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

// Creates the folders and the log on first run, hashes the file, and moves it to duplicates/ if the same
// content was already processed successfully.
function checkDuplicate({ src, dirs, logFile, header }) {
  if (!fs.existsSync(src)) return { status: 'missing' };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  // BOM so Excel opens the UTF-8 log correctly.
  if (!fs.existsSync(logFile)) fs.writeFileSync(logFile, '\uFEFF' + header + '\r\n');
  let log = fs.readFileSync(logFile, 'utf8').replace(/^\uFEFF/, '');
  const firstLine = log.split(/\r?\n/, 1)[0];
  if (firstLine !== header) {
    // A log from an older version has fewer columns: add the new ones to its header (existing rows stay as they are).
    log = header + log.slice(firstLine.length);
    fs.writeFileSync(logFile, '\uFEFF' + log);
  }
  const hash = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex').toUpperCase();
  const seen = parseCsv(log).find((r) => r.sha256.toUpperCase() === hash && r.status === 'success');
  if (!seen) return { status: 'new', sha256: hash };
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  moveFile(src, path.join(dirs.duplicatesDir, stamp + '_' + path.basename(src)));
  return { status: 'duplicate', sha256: hash, duplicateOf: seen.final_filename };
}

// rename() fails across drives or Docker volumes; copy + delete works everywhere.
function moveFile(from, to) {
  try { fs.renameSync(from, to); } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(from);
  }
}

// Moves the file to processed/<category>/ and picks the summary file name, adding _1, _2... if either
// name is already taken (never overwrites).
function moveProcessed({ src, processedDir, summaryDir, stem, ext }) {
  fs.mkdirSync(processedDir, { recursive: true });
  let name = stem;
  for (let i = 1; fs.existsSync(path.join(processedDir, name + ext)) || fs.existsSync(path.join(summaryDir, name + '.md')); i++) name = stem + '_' + i;
  const processedPath = path.join(processedDir, name + ext);
  moveFile(src, processedPath);
  return { finalFilename: name + ext, processedPath, summaryFile: path.join(summaryDir, name + '.md') };
}

function moveFailed({ src, failedDir, failedFilename }) {
  fs.mkdirSync(failedDir, { recursive: true });
  if (!fs.existsSync(src)) return 'missing';
  moveFile(src, path.join(failedDir, failedFilename));
  return 'moved';
}

const listInbox = ({ dir }) => fs.readdirSync(dir, { withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.join(dir, e.name)).join('\n');

// ---------- Text extraction ----------
// Reads all files of a .zip (docx, pptx and xlsx are zip files of XML) using its central directory.
function readZip(file) {
  const buf = fs.readFileSync(file);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('Not a valid Office file (zip directory not found).');
  const files = {};
  let p = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    files[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { names: Object.keys(files), text: (name) => files[name]?.toString('utf8') ?? null };
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', euro: '€', pound: '£', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…' };
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : NAMED[e.toLowerCase()] ?? m);

// Text of every <tag>…</tag> inside an XML fragment, joined (e.g. all <w:t> runs of a paragraph).
const xmlTexts = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => decodeEntities(m[1])).join('');
// Paragraphs (or rows) as a list; matches <w:p> and <w:p attr> but not <w:pPr>.
const xmlBlocks = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);
// Entries like ppt/slides/slide10.xml, sorted by their number (slide2 before slide10).
const numbered = (zip, re) => zip.names.filter((n) => re.test(n)).sort((a, b) => a.match(/(\d+)\.xml$/)[1] - b.match(/(\d+)\.xml$/)[1]);

function docxText(file) {
  const xml = readZip(file).text('word/document.xml');
  if (xml == null) throw new Error('word/document.xml was not found in the DOCX file.');
  // Paragraphs inside tables are <w:p> too, so table text is included.
  return xmlBlocks(xml, 'w:p').map((p) => xmlTexts(p, 'w:t').trim()).filter(Boolean).join('\n');
}

function pptxText(file) {
  const zip = readZip(file);
  return numbered(zip, /^ppt\/slides\/slide\d+\.xml$/).map((name, i) =>
    [`--- Slide ${i + 1} ---`, ...xmlBlocks(zip.text(name), 'a:p').map((p) => xmlTexts(p, 'a:t').trim()).filter(Boolean)].join('\n')).join('\n');
}

function xlsxText(file) {
  const zip = readZip(file);
  // Text cells point into one shared list of strings.
  const shared = xmlBlocks(zip.text('xl/sharedStrings.xml') || '', 'si').map((si) => xmlTexts(si, 't'));
  return numbered(zip, /^xl\/worksheets\/sheet\d+\.xml$/).map((name, i) => {
    const lines = [`--- Sheet ${i + 1} ---`];
    const rows = xmlBlocks(zip.text(name), 'row');
    for (const row of rows.slice(0, 2000)) { // shortcut: big sheets are cut at 2000 rows
      const cells = [...row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(([, attrs, inner = '']) => {
        const type = (attrs.match(/\bt="(\w+)"/) || [])[1];
        const value = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        if (type === 's' && value != null) return shared[Number(value)];
        if (type === 'inlineStr') return xmlTexts(inner, 't');
        return value != null ? decodeEntities(value) : '';
      });
      const line = cells.filter((v) => v != null && v !== '').join('\t');
      if (line) lines.push(line);
    }
    if (rows.length > 2000) lines.push('(more rows not included)');
    return lines.join('\n');
  }).join('\n');
}

function htmlText(html) {
  html = html.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|title)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(html).split('\n').map((l) => l.replace(/[ \t ]+/g, ' ').trim()).filter(Boolean).join('\n');
}

// ---------- Email (.eml): MIME parts, base64, quoted-printable, =?utf-8?B?...?= headers ----------
const decodeBytes = (bytes, charset = 'utf-8') => {
  try { return new TextDecoder(charset.toLowerCase()).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
};
const quotedPrintable = (s) => {
  const bytes = [];
  s = s.replace(/=\r?\n/g, '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-F]{2}$/i.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(...Buffer.from(s[i], 'latin1'));
  }
  return Buffer.from(bytes);
};
const decodeHeader = (v) => v.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, cs, enc, data) =>
  decodeBytes(enc.toUpperCase() === 'B' ? Buffer.from(data, 'base64') : quotedPrintable(data.replace(/_/g, ' ')), cs));

function parseMime(raw) {
  const split = raw.search(/\r?\n\r?\n/);
  const head = (split < 0 ? raw : raw.slice(0, split)).replace(/\r?\n[ \t]+/g, ' ');
  const body = split < 0 ? '' : raw.slice(split).replace(/^\r?\n\r?\n/, '');
  const headers = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { headers, body };
}

// Returns { plain, html } of the first text parts found.
function mimeText(part, found = {}) {
  const type = (part.headers['content-type'] || 'text/plain').toLowerCase();
  const boundary = (part.headers['content-type'] || '').match(/boundary="?([^";]+)"?/i);
  if (type.startsWith('multipart/') && boundary) {
    for (const piece of part.body.split('--' + boundary[1]).slice(1)) {
      if (piece.startsWith('--')) break;
      mimeText(parseMime(piece.replace(/^\r?\n/, '')), found);
    }
    return found;
  }
  const kind = type.startsWith('text/html') ? 'html' : type.startsWith('text/plain') ? 'plain' : null;
  if (!kind || found[kind]) return found;
  const encoding = (part.headers['content-transfer-encoding'] || '').toLowerCase();
  const bytes = encoding === 'base64' ? Buffer.from(part.body.replace(/\s+/g, ''), 'base64')
    : encoding === 'quoted-printable' ? quotedPrintable(part.body) : Buffer.from(part.body, 'latin1');
  found[kind] = decodeBytes(bytes, (type.match(/charset="?([\w-]+)"?/) || [])[1]);
  return found;
}

function emlText(file) {
  const mail = parseMime(fs.readFileSync(file, 'latin1'));
  const { plain, html } = mimeText(mail);
  const h = (name) => decodeHeader(mail.headers[name] || '');
  return [`Subject: ${h('subject')}`, `From: ${h('from')}`, `To: ${h('to')}`, `Date: ${h('date')}`, '', plain ? plain.trim() : html ? htmlText(html) : ''].join('\n');
}

// ---------- OCR ----------
// Windows: the OCR engine built into Windows 10/11 (scripts/ocr-windows.ps1, nothing to install).
// macOS / Linux / Docker: Tesseract, plus pdftoppm (poppler) to turn scanned PDF pages into images.
const MAX_OCR_PAGES = 30; // shortcut: OCR stops after 30 pages (slow on long scans); raise if you need more

function run(cmd, args) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }); } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`OCR needs "${cmd}", which is not installed. Install Tesseract and Poppler (Ubuntu: sudo apt install tesseract-ocr poppler-utils; macOS: brew install tesseract poppler).`);
    throw new Error(`${cmd} failed: ${String(err.stderr || err.message).trim().slice(0, 500)}`);
  }
}

function ocrText(file) {
  if (process.platform === 'win32') {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'ocr-windows.ps1'), '-Path', file, '-MaxPages', String(MAX_OCR_PAGES)]);
  }
  if (path.extname(file).toLowerCase() !== '.pdf') return run('tesseract', [file, 'stdout']).trim();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'docuflow-ocr-'));
  try {
    const pageCount = Number((run('pdfinfo', [file]).match(/^Pages:\s+(\d+)/m) || [])[1] || 0);
    run('pdftoppm', ['-r', '200', '-l', String(MAX_OCR_PAGES), '-png', file, path.join(temp, 'page')]);
    const pages = fs.readdirSync(temp).sort((a, b) => a.match(/(\d+)\.png$/)[1] - b.match(/(\d+)\.png$/)[1]);
    const text = pages.map((page, i) => `--- Page ${i + 1} ---\n` + run('tesseract', [path.join(temp, page), 'stdout']).trim());
    if (pageCount > MAX_OCR_PAGES) text.push(`(only the first ${MAX_OCR_PAGES} of ${pageCount} pages were read)`);
    return text.join('\n');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

const IMAGES = ['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff'];
function extract({ path: file, ocr = false }) {
  if (!fs.existsSync(file)) throw new Error('File not found: ' + file);
  const ext = path.extname(file).toLowerCase();
  if (ocr || IMAGES.includes(ext)) return ocrText(file);
  if (ext === '.docx') return docxText(file);
  if (ext === '.pptx') return pptxText(file);
  if (ext === '.xlsx') return xlsxText(file);
  if (['.txt', '.md', '.csv'].includes(ext)) return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (['.html', '.htm'].includes(ext)) return htmlText(fs.readFileSync(file, 'utf8'));
  if (ext === '.eml') return emlText(file);
  throw new Error('Unsupported file type: ' + ext);
}

// ---------- Desktop notification ----------
// Never fails the workflow: on a server or in Docker there is no desktop, so it just does nothing.
function notify({ title, message }) {
  if (process.env.DOCUFLOW_NOTIFY_LOG) { // used by the tests instead of a real pop-up
    fs.appendFileSync(process.env.DOCUFLOW_NOTIFY_LOG, title + ' | ' + message + '\n');
    return 'logged';
  }
  try {
    if (process.platform === 'win32') {
      const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
      const script = `& ${q(path.join(__dirname, 'notify.ps1'))} -Title ${q(title)} -Message ${q(message)}`;
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'ignore' });
    } else if (process.platform === 'darwin') {
      execFileSync('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, message], { stdio: 'ignore' });
    } else {
      execFileSync('notify-send', [title, message], { stdio: 'ignore' });
    }
    return 'shown';
  } catch {
    return 'skipped (no desktop notifications available)';
  }
}

const COMMANDS = {
  'check-duplicate': (a) => JSON.stringify(checkDuplicate(a)),
  'move-processed': (a) => JSON.stringify(moveProcessed(a)),
  'move-failed': moveFailed,
  'list-inbox': listInbox,
  extract,
  notify
};

if (require.main === module) {
  const [command, encoded] = process.argv.slice(2);
  try {
    if (!COMMANDS[command]) throw new Error('Unknown command: ' + command + '. Use one of: ' + Object.keys(COMMANDS).join(', '));
    // list-inbox takes a plain folder path, so it is easy to edit in the "List Inbox Files" node.
    const args = command === 'list-inbox' ? { dir: encoded } : JSON.parse(Buffer.from(encoded || '', 'base64').toString('utf8') || '{}');
    process.stdout.write(String(COMMANDS[command](args)));
  } catch (err) {
    process.stderr.write(err.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = { parseCsv, checkDuplicate, moveProcessed, moveFailed, listInbox, extract, notify, readZip };
