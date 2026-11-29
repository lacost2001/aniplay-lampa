import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';

const STREAM_TTL_SECONDS = 6 * 3600;

export const STREAM_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type, Accept, Origin',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
};

function deriveKey(secretSeed) {
  return createHash('sha256').update(`aniplay-lampa-stream-v1:${secretSeed || 'default-dev-seed'}`).digest();
}

export function isSafeStreamTarget(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.startsWith('[')) return false;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
      if (a === 169 && b === 254) return false;
      if (a === 172 && b >= 16 && b <= 31) return false;
      if (a === 192 && b === 168) return false;
      if (a === 100 && b >= 64 && b <= 127) return false;
    }
    return true;
  } catch { return false; }
}

export function isSignableClientStream(value) {
  if (!isSafeStreamTarget(value)) return false;
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase();
    if (['geralovod.link', 'tazaromikaz.link', 'player.shortener2.link', 'kurolesya.link'].includes(host)) {
      return u.pathname.includes('/content-router/') || /\.m3u8$/i.test(u.pathname);
    }
    return /^[a-z0-9-]+\.(mvapspdmpg\.com|interkh\.com|bazon\.site|voidboost\.cc)$/i.test(host)
      && /\.(m3u8|vtt|srt|mp4|webm)$/i.test(u.pathname);
  } catch { return false; }
}

function streamKindPath(targetUrl, explicitKind) {
  if (explicitKind === 'playlist') return '/api/stream/playlist.m3u8';
  if (explicitKind === 'subtitles') return '/api/stream/subtitles.vtt';
  try {
    const p = new URL(targetUrl).pathname.toLowerCase();
    if (p.endsWith('.m3u8') || p.includes('/content-router/')) return '/api/stream/playlist.m3u8';
    if (p.endsWith('.vtt') || p.endsWith('.srt')) return '/api/stream/subtitles.vtt';
    if (p.endsWith('.mp4')) return '/api/stream/video.mp4';
    if (p.endsWith('.webm')) return '/api/stream/video.webm';
  } catch { /* fallback below */ }
  return '/api/stream/segment.ts';
}

export function signStreamUrl({ origin, secret, url, referer = '', audioNames, kind, now = Math.floor(Date.now() / 1000) }) {
  if (!isSafeStreamTarget(url)) throw Error('Недопустимый поток');
  const resolvedPath = streamKindPath(url, kind);
  const payloadObj = { u: url, exp: now + STREAM_TTL_SECONDS };
  if (referer) payloadObj.r = referer;
  if (resolvedPath.endsWith('.m3u8')) payloadObj.k = 'p';
  if (Array.isArray(audioNames) && audioNames.length) payloadObj.a = audioNames.slice(0, 24).map(n => String(n || '').slice(0, 80));
  const p = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const s = createHmac('sha256', deriveKey(secret)).update(p).digest('base64url');
  return `${origin.replace(/\/$/, '')}${resolvedPath}?p=${encodeURIComponent(p)}&s=${encodeURIComponent(s)}`;
}

export function verifyStreamToken({ p, s, secret, now = Math.floor(Date.now() / 1000) }) {
  if (!p || !s || typeof p !== 'string' || typeof s !== 'string' || p.length > 8192 || s.length > 128) return null;
  const expected = createHmac('sha256', deriveKey(secret)).update(p).digest();
  let actual;
  try { actual = Buffer.from(s, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (!data || typeof data.exp !== 'number' || data.exp < now || !isSafeStreamTarget(data.u)) return null;
    return data;
  } catch { return null; }
}

export function rewriteHlsManifest(manifestText, { baseUrl, origin, secret, referer = '', audioNames }) {
  let audioIndex = 0;
  let expectVariantPlaylist = false;
  return String(manifestText || '').split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      expectVariantPlaylist = /^#EXT-X-STREAM-INF:/i.test(trimmed);
      let updated = line;
      if (/^#EXT-X-MEDIA:/i.test(trimmed) && /TYPE=AUDIO/i.test(trimmed) && Array.isArray(audioNames)) {
        const readable = String(audioNames[audioIndex++] || '').replace(/["\r\n]/g, '').trim();
        if (readable) {
          updated = updated.replace(/NAME="[^"]*"/i, `NAME="${readable}"`);
        }
      }
      return updated.replace(/URI="([^"]+)"/gi, (full, rawUri) => {
        try {
          const resolved = new URL(rawUri, baseUrl).href;
          if (!isSafeStreamTarget(resolved)) return full;
          const isSubPlaylist = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/i.test(trimmed) || /\.m3u8(?:[?#]|$)/i.test(resolved);
          const proxied = signStreamUrl({ origin, secret, url: resolved, referer, kind: isSubPlaylist ? 'playlist' : undefined });
          return `URI="${proxied}"`;
        } catch { return full; }
      });
    }
    const isVariant = expectVariantPlaylist;
    expectVariantPlaylist = false;
    try {
      const resolved = new URL(trimmed, baseUrl).href;
      if (!isSafeStreamTarget(resolved)) return line;
      const isPlaylist = isVariant || /\.m3u8(?:[?#]|$)/i.test(resolved);
      return signStreamUrl({ origin, secret, url: resolved, referer, kind: isPlaylist ? 'playlist' : undefined });
    } catch { return line; }
  }).join('\n');
}

export function requestOrigin(req) {
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost').split(',')[0].trim();
  const protoRaw = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoRaw === 'https' || protoRaw === 'http'
    ? protoRaw
    : (/\.onrender\.com(?::\d+)?$/i.test(host) ? 'https' : 'http');
  return `${proto}://${host}`;
}

export async function proxyStreamRequest(req, res, { query, secret, fetchImpl = fetch }) {
  const verified = verifyStreamToken({ p: query.get('p'), s: query.get('s'), secret });
  if (!verified) {
    res.writeHead(403, { ...STREAM_CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Недействительный или истёкший токен потока' }));
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  const onClose = () => controller.abort();
  req.on?.('close', onClose);
  try {
    let target = verified.u;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    if (verified.r) {
      headers.Referer = verified.r.endsWith('/') ? verified.r : `${verified.r}/`;
      headers.Origin = verified.r.replace(/\/$/, '');
    }
    if (req.headers?.range) headers.Range = req.headers.range;

    let response;
    for (let hop = 0; hop <= 3; hop++) {
      if (!isSafeStreamTarget(target)) throw Error('Недопустимый редирект потока');
      response = await fetchImpl(target, { headers, redirect: 'manual', signal: controller.signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const loc = response.headers.get('location');
        await response.body?.cancel();
        if (!loc || hop === 3) throw Error('Ошибка перенаправления потока');
        target = new URL(loc, target).href;
        continue;
      }
      break;
    }
    if (!response || (!response.ok && response.status !== 206)) {
      await response?.body?.cancel();
      res.writeHead(response?.status === 404 ? 404 : 502, { ...STREAM_CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Поток недоступен (${response?.status || 0})` }));
      return;
    }

    const contentType = response.headers.get('content-type') || '';
    const pathname = new URL(target).pathname.toLowerCase();
    const isPlaylist = verified.k === 'p' || /mpegurl|x-mpegurl/i.test(contentType) || pathname.endsWith('.m3u8');

    if (isPlaylist) {
      const reader = response.body.getReader();
      let size = 0;
      const chunks = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 2 * 1024 * 1024) throw Error('Плейлист слишком большой');
          chunks.push(Buffer.from(value));
        }
      } finally { await reader.cancel(); }
      const rawText = Buffer.concat(chunks).toString('utf8');
      const origin = requestOrigin(req);
      const body = rawText.trimStart().startsWith('#EXTM3U')
        ? rewriteHlsManifest(rawText, { baseUrl: target, origin, secret, referer: verified.r, audioNames: verified.a })
        : rawText;
      clearTimeout(timer);
      res.writeHead(200, {
        ...STREAM_CORS_HEADERS,
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    clearTimeout(timer);
    const outHeaders = {
      ...STREAM_CORS_HEADERS,
      'Content-Type': pathname.endsWith('.vtt')
        ? 'text/vtt; charset=utf-8'
        : (contentType && !/text\/html/i.test(contentType) ? contentType : 'video/mp2t'),
      'Cache-Control': 'public, max-age=300',
    };
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      const val = response.headers.get(h);
      if (val) outHeaders[h] = val;
    }
    res.writeHead(response.status, outHeaders);
    if (!response.body) { res.end(); return; }
    const nodeStream = Readable.fromWeb(response.body);
    nodeStream.on('error', () => { if (!res.writableEnded) res.end(); });
    nodeStream.pipe(res);
  } catch {
    clearTimeout(timer);
    if (!res.headersSent) {
      res.writeHead(502, { ...STREAM_CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Не удалось проксировать сегмент потока' }));
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    req.off?.('close', onClose);
  }
}
