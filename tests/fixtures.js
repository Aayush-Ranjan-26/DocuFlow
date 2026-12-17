// Builds small test documents (PDF, DOCX, ...) without any extra packages.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

function powershell(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";

// Minimal valid PDF. lines: text lines (real text layer), or jpeg: Buffer for an image-only ("scanned") page.
function makePdf(file, { lines = [], jpeg = null, width = 0, height = 0 } = {}) {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>' + (jpeg ? '/XObject<</Im1 6 0 R>>' : '') + '>>>>'
  ];
  const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c);
  const content = jpeg
    ? 'q 540 0 0 ' + Math.round((540 * height) / width) + ' 36 300 cm /Im1 Do Q'
    : 'BT /F1 12 Tf 14 TL 72 720 Td ' + lines.map((l) => '(' + esc(l) + ') Tj T*').join(' ') + ' ET';
  objects.push(Buffer.concat([Buffer.from('<</Length ' + Buffer.byteLength(content) + '>>stream\n' + content + '\nendstream')]));
  objects.push('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>');
  if (jpeg) {
    objects.push(Buffer.concat([
      Buffer.from(`<</Type/XObject/Subtype/Image/Width ${width}/Height ${height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpeg.length}>>stream\n`),
      jpeg,
      Buffer.from('\nendstream')
    ]));
  }
  const parts = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  let size = parts[0].length;
  objects.forEach((obj, i) => {
    const buf = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.isBuffer(obj) ? obj : Buffer.from(obj), Buffer.from('\nendobj\n')]);
    offsets.push(size);
    parts.push(buf);
    size += buf.length;
  });
  const xref = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' +
    offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<</Size ' + (objects.length + 1) + '/Root 1 0 R>>\nstartxref\n' + size + '\n%%EOF\n';
  parts.push(Buffer.from(xref));
  fs.writeFileSync(file, Buffer.concat(parts));
}

// Zip file (Office files are zips of XML), compressed like real ones. entries: { 'word/document.xml': '<xml...>' }
function makeZip(file, entries) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text), packed = zlib.deflateRawSync(data), nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(packed.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(nameBuf.length, 28); dir.writeUInt32LE(offset, 42);
    local.push(head, nameBuf, packed);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const centralBuf = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...local, centralBuf, end]));
}

// Renders text into an image (for OCR tests). format: 'Png' or 'Jpeg'. Returns { width, height }.\n// shortcut: uses Windows' System.Drawing, so the OCR test files can only be made on Windows.
function makeTextImage(file, text, format = 'Png') {
  powershell([
    'Add-Type -AssemblyName System.Drawing',
    '$bmp = New-Object System.Drawing.Bitmap 1400, 400',
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    '$g.Clear([System.Drawing.Color]::White)',
    "$g.TextRenderingHint = 'AntiAlias'",
    "$font = New-Object System.Drawing.Font 'Arial', 36",
    '$g.DrawString(' + psq(text) + ', $font, [System.Drawing.Brushes]::Black, 40, 60)',
    '$bmp.Save(' + psq(file) + ', [System.Drawing.Imaging.ImageFormat]::' + format + ')',
    '$g.Dispose(); $bmp.Dispose()'
  ].join('; '));
  return { width: 1400, height: 400 };
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docx = (paragraphs, tableCell) => ({
  'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>` +
    paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('') +
    (tableCell ? `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>${tableCell}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` : '') +
    '</w:body></w:document>'
});

const longText = Array.from({ length: 400 }, (_, i) => `Section ${i} explains the budget plan for team ${i % 9} in detail.`);

// Files dropped in the inbox for the end-to-end run, and the status each should end with.
const inbox = {
  'Budget Report.pdf': { status: 'success', make: (f) => makePdf(f, { lines: ['Quarterly budget report.', 'Revenue grew 10 percent.', 'Costs stayed flat.'] }) },
  // A text file, because the minimal PDF writer puts everything on one page and text past the page edge is cut off.
  'Long Plan.txt': { status: 'success', make: (f) => fs.writeFileSync(f, longText.join('\n')) },
  'Meeting Notes.docx': { status: 'success', make: (f) => makeZip(f, docx(['Meeting notes for the budget review.', 'Action items were agreed.'], 'Owner: Priya')) },
  'broken.pdf': { status: 'failed', make: (f) => fs.writeFileSync(f, 'this is not really a pdf') },
  'copy of Budget Report.pdf': { status: 'duplicate', make: (f) => makePdf(f, { lines: ['Quarterly budget report.', 'Revenue grew 10 percent.', 'Costs stayed flat.'] }) },
  'Slides.pptx': { status: 'success', make: (f) => makeZip(f, { 'ppt/slides/slide1.xml': '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Budget overview slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>' }) },
  'Costs.xlsx': { status: 'success', make: (f) => makeZip(f, { 'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c t="inlineStr"><is><t>Rent</t></is></c><c><v>1200</v></c></row></sheetData></worksheet>' }) },
  'todo.txt': { status: 'success', make: (f) => fs.writeFileSync(f, 'Pay the electricity bill by Friday & renew insurance.') },
  'page.html': { status: 'success', make: (f) => fs.writeFileSync(f, '<html><body><h1>Team update</h1><p>The budget was approved.</p></body></html>') },
  'mail.eml': { status: 'success', make: (f) => fs.writeFileSync(f, 'From: a@example.com\r\nSubject: Budget approved\r\nContent-Type: text/plain\r\n\r\nThe budget was approved today.\r\n') },
  'receipt.png': { status: 'success', make: (f) => makeTextImage(f, 'Receipt total 450 rupees') },
  'Scanned Letter.pdf': { status: 'success', make: (f) => {
    const { width, height } = makeTextImage(f + '.jpg', 'Dear customer, your account is active.', 'Jpeg');
    makePdf(f, { jpeg: fs.readFileSync(f + '.jpg'), width, height });
    fs.rmSync(f + '.jpg');
  } },
  'ignored.xyz': { status: 'none', make: (f) => fs.writeFileSync(f, 'unsupported type') }
};

const { parseCsv } = require('../scripts/docuflow');
const readCsv = (file) => (fs.existsSync(file) ? parseCsv(fs.readFileSync(file, 'utf8')) : []);

function findFile(dir, name) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { const hit = findFile(full, name); if (hit) return hit; }
    else if (entry.name === name) return full;
  }
  return null;
}

module.exports = {
  makePdf, makeZip, makeTextImage, docx, powershell, readCsv, findFile,
  inboxFiles: () => Object.fromEntries(Object.entries(inbox).map(([k, v]) => [k, v.make])),
  expectedStatus: (name) => inbox[name].status,
  extraChecks(base, rows, problems, notifications) {
    const ok = rows.filter((r) => r.status === 'success');
    for (const r of ok) {
      const indexFile = path.join(base, 'index', r.final_filename.replace(/\.[^.]+$/, '.json'));
      if (!fs.existsSync(indexFile)) { problems.push(r.original_filename + ': no index file'); continue; }
      const entry = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      if (!entry.passages.length || !entry.passages.every((p) => Array.isArray(p.vector))) problems.push(r.original_filename + ': index has no vectors');
      if (!findFile(path.join(base, 'processed', 'Report'), r.final_filename)) problems.push(r.original_filename + ': not filed under processed\\Report');
      const md = fs.readFileSync(r.summary_file, 'utf8');
      if (!md.includes('## Key facts') || !md.startsWith('# Quarterly Budget Report')) problems.push(r.original_filename + ': summary is missing title or key facts');
    }
    const long = ok.find((r) => r.original_filename === 'Long Plan.txt');
    if (long && !fs.readFileSync(long.summary_file, 'utf8').includes('summarized in')) problems.push('Long Plan.txt: was not split into parts');
    if (!fs.existsSync(path.join(base, 'duplicates')) || fs.readdirSync(path.join(base, 'duplicates')).length !== 1) problems.push('duplicate was not moved to duplicates\\');
    if (notifications.length !== rows.length) problems.push(`expected ${rows.length} notifications, got ${notifications.length}`);
  }
};
