import { get, run } from './db.ts';
import { bad, HttpError, int, obj } from './util.ts';

export const MB = 1024 * 1024;
type Limits = { upload_mb: number; inline_mb: number; link_minutes: number };

export function limits() {
  return get<Limits>('SELECT upload_mb, inline_mb, link_minutes FROM file_settings WHERE id=1')!;
}

export function setLimits(input: unknown) {
  const body = obj(input);
  const upload = int(body, 'upload_mb'), inline = int(body, 'inline_mb'), minutes = int(body, 'link_minutes');
  if (upload < 1 || upload > 102400) throw bad('Upload limit must be 1–102400 MB');
  if (inline < 1 || inline > 100 || inline > upload) throw bad('Inline limit must be 1–100 MB and no larger than the upload limit');
  if (minutes < 1 || minutes > 1440) throw bad('Link lifetime must be 1–1440 minutes');
  run('UPDATE file_settings SET upload_mb=?, inline_mb=?, link_minutes=? WHERE id=1', upload, inline, minutes);
  return limits();
}

export function tooLarge() {
  const l = limits();
  return new HttpError(413, 'File too large. Upload limit ' + l.upload_mb + ' MB, MCP inline limit ' + l.inline_mb + ' MB, links valid for ' + l.link_minutes + ' minutes');
}

export function checkSize(size: number, inline = false) {
  const l = limits();
  if (size > MB * (inline ? l.inline_mb : l.upload_mb)) throw tooLarge();
}

if (process.env.TACK_MAX_UPLOAD_MB !== undefined) console.warn('TACK_MAX_UPLOAD_MB is ignored. Configure attachment limits in Admin.');
