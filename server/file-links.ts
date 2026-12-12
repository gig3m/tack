import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Express, Request } from 'express';
import { type Actor, linkedActor, sha256 } from './auth.ts';
import { get, run, UPLOAD_DIR } from './db.ts';
import { checkSize, limits } from './limits.ts';
import { addAttachment, assertCardRole, attachmentFile } from './services.ts';
import { bad, notFound } from './util.ts';

const origins = (process.env.TACK_PUBLIC_URLS || process.env.TACK_PUBLIC_URL || '')
  .split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const u = new URL(s);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash)
      throw Error('Tack public URLs must be HTTP(S) origins without credentials or paths');
    return u.origin;
  });
export const canonical = origins[0];

export function fileOrigin(req: Request) {
  const origin = req.protocol + '://' + req.get('host')?.toLowerCase();
  return origins.includes(origin) ? origin : canonical;
}

type Link = { token_id: number; card_id: number; attachment_id: number | null; filename: string; mime: string; expires: number };

export function issueLink(actor: Actor, origin: string | undefined, card: number, attachment: number | null, filename: string, mime: string) {
  if (!origin) throw bad('Configure TACK_PUBLIC_URLS to issue file links');
  if (!actor.tokenId) throw notFound();
  assertCardRole(actor, card, attachment === null ? 'member' : 'observer');
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = Date.now() + limits().link_minutes * 60000;
  run('DELETE FROM file_links WHERE expires <= ?', Date.now());
  run(`INSERT INTO file_links(hash,token_id,card_id,attachment_id,filename,mime,expires)
    VALUES(?,?,?,?,?,?,?)`, sha256(token), actor.tokenId, card, attachment, filename, mime, expires);
  return { url: origin + (attachment === null ? '/files/u/' : '/files/d/') + token,
    method: attachment === null ? 'PUT' : 'GET', expires_at: new Date(expires).toISOString(), ...limits() };
}

function resolveLink(hash: string, upload: boolean) {
  const row = get<Link>('SELECT * FROM file_links WHERE hash=? AND expires>?', hash, Date.now());
  if (!row || (row.attachment_id === null) !== upload) throw notFound();
  const actor = linkedActor(row.token_id);
  assertCardRole(actor, row.card_id, upload ? 'member' : 'observer');
  return { row, actor };
}

export function installFileRoutes(app: Express) {
  app.use('/files', (_req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    next();
  });
  app.get('/files/d/:token', (req, res) => {
    const { actor, row } = resolveLink(sha256(req.params.token), false);
    const f = attachmentFile(actor, row.attachment_id!);
    if (!fs.existsSync(f.path)) throw notFound();
    res.attachment(f.filename).type('application/octet-stream');
    res.sendFile(f.path, { dotfiles: 'allow', cacheControl: false });
  });

  // Raw body, before JSON middleware. Claim before any await, then check
  // token validity, expiry and board access again after the transfer.
  app.put('/files/u/:token', async (req, res) => {
    const hash = sha256(req.params.token);
    resolveLink(hash, true);
    if (!run('UPDATE file_links SET claimed=1 WHERE hash=? AND claimed=0', hash).changes) throw notFound();
    const stored = crypto.randomUUID();
    const target = path.join(UPLOAD_DIR, stored);
    let size = 0;
    let saved = false;
    try {
      const max = limits().upload_mb * 1048576;
      checkSize(Number(req.get('content-length') || 0));
      async function* body() {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > max) checkSize(size);
          yield chunk;
        }
      }
      await pipeline(body(), fs.createWriteStream(target, { flags: 'wx' }));
      if (!req.complete) throw bad('Incomplete upload');
      const { actor, row } = resolveLink(hash, true);
      const file = addAttachment(actor, row.card_id, { originalname: row.filename, mimetype: row.mime, size, filename: stored });
      saved = true;
      res.status(201).json(file);
    } finally {
      run('DELETE FROM file_links WHERE hash=?', hash);
      if (!saved) {
        req.resume();
        await fs.promises.rm(target, { force: true });
      }
    }
  });
  app.use('/files', (_req, res) => { res.status(404).json({ error: 'Not found' }); });
}
