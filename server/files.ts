import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { linkedActor, type Actor } from './auth.ts';
import { issueLink } from './file-links.ts';
import { checkSize, limits, MB } from './limits.ts';
import { addInline, attachmentFile } from './services.ts';
import { bad, int, notFound, oneOf, optInt, optStr, str } from './util.ts';

type Args = Record<string, unknown>;

function info(a: Args, fallback: string) {
  const filename = Buffer.from(str(a, 'filename', { max: 255 })).toString();
  const mime = optStr(a, 'mime', { max: 150 }) || fallback;
  if (!/^[\w.+-]+\/[\w.+-]+(?:;[ -~]*)?$/.test(mime)) throw bad('Invalid MIME type');
  return { filename, mime };
}

export function attach(actor: Actor, a: Args, binary: boolean) {
  const { filename, mime } = info(a, binary ? 'application/octet-stream' : 'text/plain');
  const value = binary ? a.base64 : a.content;
  if (typeof value !== 'string') throw bad(binary ? 'Expected base64' : 'Expected text content');
  const bytes = Buffer.from(value, binary ? 'base64' : 'utf8');
  if (binary && bytes.toString('base64') !== value) throw bad('Use standard padded base64');
  return addInline(actor, int(a, 'card_id'), filename, bytes, mime);
}

export function uploadLink(actor: Actor, a: Args, origin: string | undefined) {
  const { filename, mime } = info(a, 'application/octet-stream');
  return issueLink(actor, origin, int(a, 'card_id'), null, filename, mime);
}

// Keep a small process-local cache of extracted UTF-8. Never persist it in
// backups. Random storage names identify immutable files, not reusable row IDs.
const cache = new Map<string, { data: Buffer; truncated: boolean; until: number }>();
let running = 0;
async function extract(file: string, kind: string) {
  const hit = cache.get(file);
  if (hit && hit.until > Date.now()) return hit;
  if (running >= 2) throw bad('Document readers busy. Retry shortly or request a link.');
  running++;
  try {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--max-old-space-size=256', fileURLToPath(new URL('./extract.mjs', import.meta.url)), file, kind],
      { timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 16 * MB, encoding: 'buffer', env: { NODE_NO_WARNINGS: '1' } });
    if (cache.size >= 4) cache.delete(cache.keys().next().value!);
    const result = { data: stdout.subarray(1), truncated: stdout[0] === 49, until: Date.now() + 300000 };
    cache.set(file, result);
    return result;
  } catch {
    return null;
  } finally { running--; }
}

export async function read(actor: Actor, a: Args, origin: string | undefined) {
  const f = attachmentFile(actor, int(a, 'attachment_id'));
  const mode = oneOf(a, 'mode', ['auto', 'text', 'file', 'link'] as const) ?? 'auto';
  const offset = optInt(a, 'offset') ?? 0;
  const max = optInt(a, 'max_chars') ?? 20000;
  if (!Number.isSafeInteger(offset) || offset < 0 || max < 1 || max > 50000) throw bad('Use a nonnegative byte offset and 1–50000 characters');
  if (!fs.existsSync(f.path)) throw notFound('File missing from storage');
  const meta = { id: f.id, filename: f.filename, mime: f.mime, size: f.size };
  const small = f.size <= limits().inline_mb * MB;
  const types = new Map([
    ['application/pdf', 'pdf'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ]);
  const kind = f.filename.match(/\.(pdf|docx|xlsx|pptx)$/i)?.[1]?.toLowerCase() || types.get(f.mime.split(';')[0].toLowerCase()) || '';
  const plain = !kind && !/openxmlformats/i.test(f.mime) && (/^text\/|json|xml|yaml|csv|javascript|markdown|x-sh|x-diff|x-patch/.test(f.mime) || /\.(md|txt|log|csv|json|ya?ml|diff|patch|[jt]sx?|py|rs|go|sh)$/i.test(f.filename));
  const methods = [...(kind || plain ? ['text'] : []), ...(small ? ['file'] : []), ...(origin ? ['link'] : [])];
  if (mode === 'link') return { ...meta, ...issueLink(actor, origin, f.card_id, f.id, f.filename, f.mime) };
  if (mode === 'file') {
    checkSize(f.size, true);
    return { content: [{ type: 'text', text: JSON.stringify(meta) }, { type: 'resource', resource: {
      uri: 'tack://attachment/' + f.id, mimeType: f.mime, blob: fs.readFileSync(f.path).toString('base64'),
    } }] };
  }
  if (mode === 'auto' && !offset && a.max_chars === undefined) {
    if (plain && f.size <= MB / 2) return { content: [{ type: 'text', text: fs.readFileSync(f.path, 'utf8') }] };
    if (f.mime.startsWith('image/') && f.size <= 5 * MB && small) {
      return { content: [{ type: 'text', text: JSON.stringify(meta) }, { type: 'image', data: fs.readFileSync(f.path).toString('base64'), mimeType: f.mime }] };
    }
  }
  if (!plain && !kind) return { ...meta, methods, note: 'No text reader for this type. Request an available original-file method.' };
  // PDF.js allocates an ArrayBuffer for the entire file outside the JS heap.
  if (kind === 'pdf' && f.size > 32 * MB) return { ...meta, methods: methods.filter(m => m !== 'text'),
    note: 'PDF exceeds the 32 MB text extraction limit. Request the original file.' };
  const result = kind ? await extract(f.path, kind) : undefined;
  const data = result?.data;
  if (kind) {
    const current = attachmentFile(linkedActor(actor.tokenId!), f.id);
    if (current.path !== f.path) throw notFound();
    if (!data?.length) return { ...meta, methods: methods.filter(m => m !== 'text'),
      note: data ? 'No readable text layer. Scans need OCR.' : 'Extraction failed or exceeded limits. Request the original file.' };
  }
  const size = data?.length ?? f.size;
  if (offset > size) throw bad('Offset exceeds text length');
  // Limit reads even for multi-gigabyte logs. next_offset is a UTF-8 byte
  // position in the text, so later pages need no rescanning.
  const length = Math.min(size - offset, max * 4);
  let bytes: Buffer;
  if (data) bytes = data.subarray(offset, offset + length);
  else {
    const fd = fs.openSync(f.path, 'r');
    try {
      bytes = Buffer.alloc(length);
      bytes = bytes.subarray(0, fs.readSync(fd, bytes, 0, length, offset));
    } finally { fs.closeSync(fd); }
  }
  let end = 0;
  for (let count = 0; end < bytes.length && count < max; count++) {
    const b = bytes[end];
    end += b >= 240 ? 4 : b >= 224 ? 3 : b >= 192 ? 2 : 1;
  }
  const next = offset + Math.min(end, bytes.length);
  return { ...meta, methods, ...(result?.truncated && { truncated: true, note: 'Only a prefix was extracted. Request the original for the remainder.' }), text: bytes.toString('utf8', 0, end), next_offset: next < size ? next : null };
}
