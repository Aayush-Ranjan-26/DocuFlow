// Tests text extraction (scripts/docuflow.js extract) on one small file of every supported type.
// The OCR checks need Windows (the test images are drawn with System.Drawing) and are skipped elsewhere.
// Run: node tests/test-extract.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const f = require('./fixtures');

const script = path.join(__dirname, '..', 'scripts', 'docuflow.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docuflow-extract-'));
// Called the same way as the workflow's "Extract Text" node does.
const extract = (file, ocr = false) => execFileSync(process.execPath,
  [script, 'extract', Buffer.from(JSON.stringify({ path: file, ocr })).toString('base64')],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const file = (name) => path.join(dir, name);
const results = [];
function check(name, make, expectations, ocr = false) {
  make(file(name));
  const text = extract(file(name), ocr);
  for (const e of expectations) assert(e instanceof RegExp ? e.test(text) : text.includes(e), `${name}: expected ${e} in:\n${text}`);
  results.push(`  ok  ${name}`);
}

check('notes.docx', (p) => f.makeZip(p, f.docx(['First paragraph.'], 'Cell in a table')), ['First paragraph.', 'Cell in a table']);

const slide = (t) => `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
check('deck.pptx', (p) => f.makeZip(p, { 'ppt/slides/slide1.xml': slide('Intro slide'), 'ppt/slides/slide2.xml': slide('Second'), 'ppt/slides/slide10.xml': slide('Tenth') }),
  [/Slide 1 ---\r?\nIntro slide[\s\S]*Slide 2 ---\r?\nSecond[\s\S]*Slide 3 ---\r?\nTenth/]);

const X = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
check('sheet.xlsx', (p) => f.makeZip(p, {
  'xl/sharedStrings.xml': `<sst ${X}><si><t>Item</t></si><si><t>Price</t></si><si><t>Laptop</t></si></sst>`,
  'xl/worksheets/sheet1.xml': `<worksheet ${X}><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c t="s"><v>2</v></c><c><v>999.5</v></c><c t="inlineStr"><is><t>new</t></is></c></row></sheetData></worksheet>`
}), ['Item\tPrice', 'Laptop\t999.5\tnew']);

check('plain.txt', (p) => fs.writeFileSync(p, 'Plain text with ünïcode.'), ['Plain text with ünïcode.']);
check('readme.md', (p) => fs.writeFileSync(p, '# Title\n\nSome *markdown*.'), ['# Title', 'Some *markdown*.']);
check('data.csv', (p) => fs.writeFileSync(p, 'name,amount\nRent,1200\n'), ['Rent,1200']);
check('page.html', (p) => fs.writeFileSync(p, '<html><head><title>T</title><style>p{color:red}</style></head><body><h1>Heading</h1><p>Tom &amp; Jerry</p><script>alert(1)</script></body></html>'),
  ['Heading', 'Tom & Jerry'], false);
assert(!extract(file('page.html')).includes('alert'), 'script text must be removed');
assert(!extract(file('page.html')).includes('color:red'), 'style text must be removed');

check('mail.eml', (p) => fs.writeFileSync(p, [
  'From: Asha <asha@example.com>', 'To: team@example.com', 'Subject: Invoice reminder', 'Date: Mon, 1 Dec 2025 10:00:00 +0530',
  'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="b1"', '',
  '--b1', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '',
  'Please pay invoice 42 by Friday. Total =E2=82=B9 5,000.', '',
  '--b1', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
  Buffer.from('<p>Please pay invoice 42</p>').toString('base64'), '--b1--', ''].join('\r\n')),
  ['Subject: Invoice reminder', 'Please pay invoice 42 by Friday.', '₹ 5,000']);

check('quoted.docx', (p) => f.makeZip(p, { 'word/document.xml': '<w:document xmlns:w="w"><w:body><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t xml:space="preserve">Tom &amp; Jerry </w:t></w:r><w:r><w:t>&#8377;50</w:t></w:r></w:p><w:p/></w:body></w:document>' }),
  ['Tom & Jerry ₹50']);
check('encoded-subject.eml', (p) => fs.writeFileSync(p, 'Subject: =?UTF-8?B?' + Buffer.from('Résumé attached').toString('base64') + '?=\r\nContent-Type: text/html\r\n\r\n<p>Hello&nbsp;there</p>\r\n'),
  ['Subject: Résumé attached', 'Hello there']);

if (process.platform !== 'win32') {
  results.push('  skipped OCR checks (test images can only be drawn on Windows)');
} else {
check('scan.png', (p) => f.makeTextImage(p, 'Invoice total 4500 rupees'), [/Invoice total 4500/i]);

check('scanned.pdf', (p) => {
  const jpg = file('scan.jpg');
  const { width, height } = f.makeTextImage(jpg, 'Scanned contract page one', 'Jpeg');
  f.makePdf(p, { jpeg: fs.readFileSync(jpg), width, height });
}, [/Page 1 ---/, /Scanned contract page one/i], true);
}

assert.throws(() => extract(file('nothing.docx')), 'missing file must fail');
fs.writeFileSync(file('odd.xyz'), 'x');
assert.throws(() => extract(file('odd.xyz')), 'unsupported type must fail');

fs.rmSync(dir, { recursive: true, force: true });
console.log(results.join('\n') + '\nAll extraction tests passed.');
