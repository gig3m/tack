// Isolated, time-limited child. Read only the document parts we need.
import { openPromise } from 'yauzl';
import { SaxesParser } from 'saxes';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [, , filename, kind] = process.argv;
const maxChars = 4_000_000;
const cutoff = new Error('Text limit exceeded');
let output = '';
function append(text) {
  if (output.length + text.length > maxChars) {
    output += text.slice(0, maxChars - output.length);
    throw cutoff;
  }
  output += text;
}

async function pdf() {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ url: pathToFileURL(filename), verbosity: VerbosityLevel.ERRORS,
    cMapUrl: fileURLToPath(new URL('./cmaps/', import.meta.resolve('pdfjs-dist/package.json'))),
    cMapPacked: true,
    useSystemFonts: false, isEvalSupported: false, disableFontFace: true });
  const doc = await task.promise;
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const text = await page.getTextContent();
      for (const item of text.items) if ('str' in item) append(item.str + (item.hasEOL ? '\n' : ' '));
      append('\n');
      page.cleanup();
    }
  } finally { await task.destroy(); }
}

async function office() {
  const patterns = {
    docx: /^word\/document\.xml$/,
    pptx: /^ppt\/slides\/slide\d+\.xml$/,
    xlsx: /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/,
  };
  const zip = await openPromise(filename, { lazyEntries: true, autoClose: false });
  try {
    if (zip.entryCount > 20000) throw Error('Too many entries');
    const parts = [];
    for await (const entry of zip.eachEntry()) if (patterns[kind].test(entry.fileName)) parts.push(entry);
    parts.sort((a, b) => a.fileName.localeCompare(b.fileName, 'en', { numeric: true }));
    const strings = [];
    let expanded = 0;
    for (const entry of parts) {
      const xml = new SaxesParser({ xmlns: true });
      const shared = entry.fileName === 'xl/sharedStrings.xml';
      if (kind === 'xlsx' && !shared) append('[' + entry.fileName.split('/').pop() + ']\n');
      let column = 0;
      let text = '', cellType = '', inText = false;
      xml.on('doctype', () => { throw Error('Unexpected doctype'); });
      xml.on('opentag', tag => {
        if (tag.local === 'row') column = 0;
        if (tag.local === 'c') {
          cellType = tag.attributes.t?.value;
          const letters = tag.attributes.r?.value.match(/^([A-Z]{1,3})\d+$/)?.[1];
          const index = letters ? [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) : column + 1;
          if (index <= column || index > 16384) throw Error('Bad cell reference');
          append('\t'.repeat(index - column - 1));
          column = index;
        }
        if (tag.local === 't' || tag.local === 'v') inText = true;
        if (tag.local === 'tab') append('\t');
        if (tag.local === 'br') append('\n');
      });
      xml.on('text', value => { if (inText) text += value; });
      xml.on('closetag', tag => {
        const name = tag.local;
        if (name === 't' || name === 'v') {
          inText = false;
          if (!shared) {
            append(cellType === 's' ? (strings[Number(text)] ?? '') : text);
            text = '';
          }
        }
        if (shared && name === 'si') { strings.push(text); text = ''; }
        if (!shared && name === 'c') append('\t');
        if (!shared && (name === 'p' || name === 'row')) append('\n');
      });
      const stream = await zip.openReadStreamPromise(entry);
      stream.setEncoding('utf8');
      for await (const chunk of stream) {
        expanded += chunk.length;
        if (expanded > 64 * 1024 * 1024) throw cutoff;
        xml.write(chunk);
      }
      xml.close();
      if (!shared) append('\n');
    }
  } finally { zip.close(); }
}

try {
  if (kind === 'pdf') await pdf(); else await office();
  process.stdout.write('0' + output.trimEnd());
} catch (error) {
  if (error === cutoff && output.length) process.stdout.write('1' + output.trimEnd());
  else process.exitCode = 1;
}
