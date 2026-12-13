'use strict';
// Photos in a listen's notes: the sleeve, the turntable, the ticket stub.
// Pages shrink a photo before sending it (at most 2048 px, plus a 480 px
// thumbnail), so the diary Mac stores both as given, after checking they
// really are images. Files sit in <data folder>/photos/; deleting a listen
// deletes its photos.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 12 * 1024 * 1024;
const MAX_PER_LISTEN = 24;
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

// What the bytes are, whatever the sender says.
function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length > 6 && /^GIF8[79]a$/.test(buf.slice(0, 6).toString('ascii'))) return 'image/gif';
  return null;
}

// 'data:image/jpeg;base64,...' -> Buffer
function fromDataUrl(s) {
  const m = /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(s || ''));
  return m ? Buffer.from(m[2], 'base64') : null;
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

function dirFor(ctx) {
  if (!ctx.photosDir) ctx.photosDir = path.join(ctx.dataDir || path.join(os.tmpdir(), 'fermata-photos-' + process.pid), 'photos');
  fs.mkdirSync(ctx.photosDir, { recursive: true });
  return ctx.photosDir;
}

function list(db, listenId) {
  return db.prepare('SELECT id, listen_id, width, height, created_at FROM listen_photos WHERE listen_id = ? ORDER BY id').all(Number(listenId))
    .map(p => ({ ...p, url: `/photos/${p.id}`, thumb_url: `/photos/${p.id}/thumb` }));
}

// body: { image: dataURL, thumb: dataURL, width, height }
function add(ctx, listenId, body) {
  const db = ctx.db;
  const l = db.prepare('SELECT id FROM listens WHERE id = ?').get(Number(listenId));
  if (!l) throw httpError(404, 'no such listen');
  const n = db.prepare('SELECT COUNT(*) AS n FROM listen_photos WHERE listen_id = ?').get(l.id).n;
  if (n >= MAX_PER_LISTEN) throw httpError(400, `A listen can have up to ${MAX_PER_LISTEN} photos.`);
  const image = fromDataUrl(body && body.image);
  const thumb = fromDataUrl(body && body.thumb) || image;
  if (!image) throw httpError(400, 'send the photo as image: data URL');
  if (image.length > MAX_BYTES || thumb.length > MAX_BYTES) throw httpError(413, 'That photo is too large.');
  const mime = sniff(image), tmime = sniff(thumb);
  if (!mime || !tmime) throw httpError(415, 'That file isn’t a photo Fermata can show (JPEG, PNG, WebP or GIF).');
  const dir = dirFor(ctx);
  const key = `${l.id}-${crypto.randomBytes(8).toString('hex')}`;
  const file = `${key}.${TYPES[mime]}`, thumbFile = `${key}-thumb.${TYPES[tmime]}`;
  fs.writeFileSync(path.join(dir, file), image);
  fs.writeFileSync(path.join(dir, thumbFile), thumb);
  const dim = v => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 100000 ? Number(v) : null);
  const id = db.prepare('INSERT INTO listen_photos (listen_id, file, thumb, mime, width, height, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(l.id, file, thumbFile, mime, dim(body.width), dim(body.height), image.length).lastInsertRowid;
  return list(db, l.id).find(p => p.id === Number(id));
}

function remove(ctx, listenId, photoId) {
  const row = ctx.db.prepare('SELECT * FROM listen_photos WHERE id = ? AND listen_id = ?').get(Number(photoId), Number(listenId));
  if (!row) return false;
  ctx.db.prepare('DELETE FROM listen_photos WHERE id = ?').run(row.id);
  for (const f of [row.file, row.thumb]) { try { fs.unlinkSync(path.join(dirFor(ctx), f)); } catch { /* already gone */ } }
  return true;
}

// The file for /photos/:id (and /thumb), or null.
function fileFor(ctx, photoId, thumb = false) {
  const row = ctx.db.prepare('SELECT file, thumb, mime FROM listen_photos WHERE id = ?').get(Number(photoId));
  if (!row) return null;
  const f = thumb ? row.thumb : row.file;
  return { path: path.join(dirFor(ctx), f), mime: TYPES[row.mime] ? (sniffExt(f) || row.mime) : row.mime };
}
function sniffExt(f) { const e = path.extname(f).slice(1); return Object.keys(TYPES).find(k => TYPES[k] === e) || null; }

// Removes files no listen uses any more (e.g. after a listen was deleted).
function sweep(ctx) {
  let dir;
  try { dir = dirFor(ctx); } catch { return 0; }
  const used = new Set(ctx.db.prepare('SELECT file, thumb FROM listen_photos').all().flatMap(r => [r.file, r.thumb]));
  let n = 0;
  for (const f of fs.readdirSync(dir)) {
    if (used.has(f)) continue;
    try { fs.unlinkSync(path.join(dir, f)); n++; } catch { /* ignore */ }
  }
  return n;
}

module.exports = { add, list, remove, fileFor, sweep, sniff, MAX_PER_LISTEN };
