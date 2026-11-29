import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { flattenPlayerProviders } from './lib/playerSources.js';
import { isCollapsUrl, parseCollapsPlayback } from './lib/streamExtractor.js';
import { isVeoveoUrl, resolveVeoveo } from './lib/veoveoData.js';
import { isSignableClientStream, proxyStreamRequest, requestOrigin, signStreamUrl, STREAM_CORS_HEADERS } from './lib/hlsProxy.js';

export const VERSION = '1.4.2';

export function identity(query) {
  const id = query.get('id'), type = query.get('type');
  if (!/^\d{1,10}$/.test(id || '') || !['tv', 'movie'].includes(type)) throw Error('Нужны ID и категория TMDb');
  return { id, type, key: `${type}:${id}` };
}
export function positive(value) {
  if (!/^[1-9]\d{0,3}$/.test(String(value))) throw Error('Неверный номер сезона или серии');
  return Number(value);
}
export async function remote(url, headers = {}, redirects = 0) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') ||
      !(['api.themoviedb.org', 'p2.ddbb.lol', 'a.ddbb.live', 'kinobd.net', 'www.wikidata.org'].includes(u.hostname) || isCollapsUrl(url) || isVeoveoUrl(url))) throw Error('Недопустимый источник');
  const mergedHeaders = {
    'User-Agent': 'AniPlayLampa/1.4 (+https://github.com/lacost2001/aniplay-lampa)',
    ...headers,
  };
  const response = await fetch(u, { headers: mergedHeaders, redirect: 'manual', signal: AbortSignal.timeout(12000) });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    if (redirects >= 3) throw Error('Слишком много перенаправлений');
    const location = response.headers.get('location');
    if (!location) throw Error('Некорректное перенаправление');
    const target = new URL(location, u);
    if (target.origin !== u.origin) throw Error('Перенаправление на другой сервер запрещено');
    await response.body?.cancel();
    return remote(target.href, headers, redirects + 1);
  }
  if (!response.ok) throw Error(`Источник ответил ${response.status}`);
  const reader = response.body.getReader(); let size = 0; const chunks = [];
  try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 4 * 1024 * 1024) throw Error('Ответ слишком большой'); chunks.push(Buffer.from(value)); } }
  finally { await reader.cancel(); }
  return Buffer.concat(chunks).toString('utf8');
}

function cleanTitle(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
}
function isSeriesFilm(type) {
  return /series|serial|tv|mini/i.test(String(type || ''));
}
function filterProvidersForTv(providers, originalLanguage = '') {
  const filtered = [];
  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!provider || typeof provider !== 'object') continue;
    const hasMeta = (Array.isArray(provider.translations) && provider.translations.length > 0) || Boolean(provider.language || provider.lang);
    const entries = flattenPlayerProviders([provider], { russianOnly: hasMeta, originalLanguage });
    filtered.push(...entries);
  }
  return [...new Map(filtered.map(s => [s.key, s])).values()];
}
function hasCollapsEntry(entries) {
  return entries.some(entry => isCollapsUrl(entry.iframeUrl));
}
function cloudProxyRank(url, type) {
  if (isCollapsUrl(url)) return 3;
  if (type === 'movie' && /\.(m3u8|mp4|webm)(?:[?#]|$)/i.test(url)) return 2;
  if (isVeoveoUrl(url)) return 1;
  return 0;
}

// Sources whose direct stream we can extract play in the Lampa player (works with a TV remote).
export function playable(url, type) { return isCollapsUrl(url) || isVeoveoUrl(url) || (type === 'movie' && /\.(m3u8|mp4|webm)(?:[?#]|$)/i.test(url)); }

export function createApp({ read = remote, streamFetch = fetch, apiKey = process.env.TMDB_API_KEY, streamSecret = process.env.STREAM_SECRET || apiKey || 'aniplay-lampa' } = {}) {
  const cache = new Map();
  async function tmdb(route) {
    if (!apiKey) throw Error('На сервере не задан TMDB_API_KEY');
    return JSON.parse(await read(`https://api.themoviedb.org/3/${route}?api_key=${encodeURIComponent(apiKey)}&language=ru-RU`));
  }
  async function fetchDdbb(param, value) {
    const results = await Promise.allSettled(['https://p2.ddbb.lol', 'https://a.ddbb.live'].map(async base => {
      const data = JSON.parse(await read(`${base}/api/players?${param}=${encodeURIComponent(value)}`));
      return data.data || data.results || (Array.isArray(data) ? data : []);
    }));
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  }
  async function mapKinopoiskId(details, item, imdb, wikidataId) {
    if (/^Q\d+$/.test(wikidataId || '')) {
      try {
        const wd = JSON.parse(await read(`https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(wikidataId)}.json`));
        const kp = wd?.entities?.[wikidataId]?.claims?.P2603?.[0]?.mainsnak?.datavalue?.value;
        if (/^\d+$/.test(String(kp || ''))) return String(kp);
      } catch { /* fall through to kinobd */ }
    }
    if (/^tt\d+$/.test(imdb || '')) {
      try {
        const mapped = JSON.parse(await read(`https://kinobd.net/api/films/search/imdb_id?q=${encodeURIComponent(imdb)}`));
        const films = mapped?.data || (Array.isArray(mapped) ? mapped : []);
        const kp = films[0]?.kinopoisk_id || films[0]?.kp_id || films[0]?.id;
        if (/^\d+$/.test(String(kp || ''))) return String(kp);
      } catch { /* kinobd imdb_id route may be unavailable; continue to title search */ }
    }
    try {
      const query = details.title || details.name || details.original_title || details.original_name || '';
      const year = String(details.release_date || details.first_air_date || '').slice(0, 4);
      if (!query || !year) return '';
      const searched = JSON.parse(await read(`https://kinobd.net/api/films/search/title?q=${encodeURIComponent(query)}`));
      const candidates = searched?.data || (Array.isArray(searched) ? searched : []);
      const targets = new Set([details.title, details.name, details.original_title, details.original_name].map(cleanTitle).filter(Boolean));
      const hit = candidates.find(film => {
        const filmYear = String(film?.year || film?.year_start || '').slice(0, 4);
        const sameType = film?.type ? isSeriesFilm(film.type) === (item.type === 'tv') : true;
        return filmYear === year && sameType && [film?.name_russian, film?.name_original].map(cleanTitle).some(t => targets.has(t));
      });
      const kp = hit?.kinopoisk_id || hit?.kp_id || hit?.id;
      return /^\d+$/.test(String(kp || '')) ? String(kp) : '';
    } catch { return ''; }
  }
  async function probeDirectCollaps(imdb, kpId, originalLanguage = '') {
    const slug = imdb ? `imdb/${encodeURIComponent(imdb)}` : kpId ? `kp/${encodeURIComponent(kpId)}` : '';
    if (!slug) return [];
    const embedUrl = `https://api.ortified.ws/embed/${slug}`;
    try {
      const html = await read(embedUrl);
      const parsed = parseCollapsPlayback(html, 1, 1);
      if (!parsed?.hlsUrl && !/\bseasons\s*:\s*\[/.test(html)) return [];
      const names = Array.isArray(parsed?.audioNames) ? parsed.audioNames : [];
      const provider = names.length
        ? { type: 'Collaps', iframeUrl: embedUrl, translations: names.map((name, i) => ({ id: i + 1, name, iframeUrl: embedUrl })) }
        : { type: 'Collaps', iframeUrl: embedUrl, language: originalLanguage === 'ru' ? 'ru' : undefined };
      return filterProvidersForTv([provider], originalLanguage).filter(s => /^https:\/\//.test(s.iframeUrl));
    } catch {
      return [];
    }
  }
  async function loadTitleBundle(item) {
    const cached = cache.get(item.key);
    if (cached && cached.expires > Date.now()) return cached;
    const details = await tmdb(`${item.type}/${item.id}`);
    const seasons = (details.seasons || []).filter(s => s.season_number > 0).map(s => ({ number: s.season_number, count: s.episode_count }));
    let imdb = details.imdb_id || details.external_ids?.imdb_id;
    let wikidataId = details.external_ids?.wikidata_id || '';
    if (!imdb) {
      try {
        const ext = await tmdb(`${item.type}/${item.id}/external_ids`);
        imdb = ext.imdb_id;
        wikidataId = ext.wikidata_id || wikidataId;
      } catch { /* Optional if Kinopoisk mapping succeeds. */ }
    }
    const validImdb = /^tt\d+$/.test(imdb || '') ? imdb : '';
    let rawProviders = validImdb ? await fetchDdbb('imdb', validImdb) : [];
    let list = filterProvidersForTv(rawProviders, details.original_language || '').filter(s => /^https:\/\//.test(s.iframeUrl));
    let kpId = '';
    if (!hasCollapsEntry(list)) {
      kpId = await mapKinopoiskId(details, item, validImdb, wikidataId);
      if (!validImdb && !kpId) throw Error('У тайтла нет IMDb ID: поиск по одному названию небезопасен');
      if (kpId) {
        rawProviders = [...rawProviders, ...(await fetchDdbb('kinopoisk', kpId))];
        list = filterProvidersForTv(rawProviders, details.original_language || '').filter(s => /^https:\/\//.test(s.iframeUrl));
      }
    }
    // Direct Collaps fallback via verified IMDb or Kinopoisk ID when aggregators or kinobd are down.
    if (!hasCollapsEntry(list) && (validImdb || kpId)) {
      const directCollaps = await probeDirectCollaps(validImdb, kpId, details.original_language || '');
      if (directCollaps.length) {
        list = [...new Map([...list, ...directCollaps].map(s => [s.key, s])).values()];
      }
    }
    list.sort((a, b) => Number(playable(b.iframeUrl, item.type)) - Number(playable(a.iframeUrl, item.type)));
    const entry = {
      title: details.title || details.name || '',
      year: String(details.release_date || details.first_air_date || '').slice(0, 4),
      seasons,
      sources: list,
      expires: Date.now() + 120000,
    };
    if (cache.size >= 100) cache.delete(cache.keys().next().value);
    if (list.length) cache.set(item.key, entry);
    return entry;
  }
  return async function app(req, res) {
    for (const [h, v] of Object.entries(STREAM_CORS_HEADERS)) res.setHeader(h, v);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/stream/')) {
      return proxyStreamRequest(req, res, { query: url.searchParams, secret: streamSecret, fetchImpl: streamFetch });
    }
    const json = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
    try {
      if (url.pathname === '/health') return json(200, { ok: true, version: VERSION, configured: !!apiKey, streamProxy: true });
      if (url.pathname === '/aniplay.js') { res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.end(await readFile(new URL('./public/aniplay.js', import.meta.url))); return; }
      if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(await readFile(new URL('./public/index.html', import.meta.url))); return; }
      if (url.pathname === '/api/sign-stream') {
        const rawTarget = url.searchParams.get('url') || '';
        if (!isSignableClientStream(rawTarget)) return json(400, { error: 'Недопустимый поток для подписи' });
        const rawRef = url.searchParams.get('referer') || '';
        let referer = '';
        try {
          const refUrl = rawRef ? new URL(rawRef) : null;
          if (refUrl && refUrl.protocol === 'https:' && (isCollapsUrl(refUrl.href) || isVeoveoUrl(refUrl.href))) referer = refUrl.origin;
        } catch { /* optional */ }
        const isDirectVideoFile = /\.(mp4|webm)(?:[?#]|$)/i.test(rawTarget);
        const signed = signStreamUrl({ origin: requestOrigin(req), secret: streamSecret, url: rawTarget, referer, kind: isDirectVideoFile ? undefined : 'playlist' });
        return json(200, { url: signed, proxied: true });
      }
      if (!['/api/details', '/api/sources', '/api/resolve'].includes(url.pathname)) return json(404, { error: 'Не найдено' });
      const item = identity(url.searchParams);
      if (url.pathname === '/api/details') {
        const detail = await tmdb(`${item.type}/${item.id}`);
        return json(200, {
          title: detail.title || detail.name,
          year: String(detail.release_date || detail.first_air_date || '').slice(0, 4),
          seasons: (detail.seasons || []).filter(s => s.season_number > 0).map(s => ({ number: s.season_number, count: s.episode_count })),
        });
      }
      const bundle = await loadTitleBundle(item);
      const useProxy = url.searchParams.get('proxy') === '1';
      const list = useProxy
        ? [...bundle.sources].sort((a, b) => cloudProxyRank(b.iframeUrl, item.type) - cloudProxyRank(a.iframeUrl, item.type))
        : bundle.sources;
      if (url.pathname === '/api/sources') return json(200, {
        sources: list.map(s => ({
          id: s.key,
          name: s.label,
          provider: s.provider,
          supported: playable(s.iframeUrl, item.type),
          proxyReady: playable(s.iframeUrl, item.type),
        })),
        seasons: bundle.seasons,
      });
      const source = bundle.sources.find(s => s.key === url.searchParams.get('source'));
      if (!source) return json(404, { error: 'Источник исчез. Обновите список.' });
      const season = positive(url.searchParams.get('season') || '1'), episode = positive(url.searchParams.get('episode') || '1');
      const requestedVariant = url.searchParams.get('variant') || undefined;
      let stream, reason, refererOrigin = '';
      if (isCollapsUrl(source.iframeUrl)) {
        const frame = new URL(source.iframeUrl); frame.searchParams.set('season', season); frame.searchParams.set('episode', episode);
        refererOrigin = frame.origin;
        try { stream = parseCollapsPlayback(await read(frame.href), season, episode); } catch { reason = 'collaps_unreachable'; }
      } else if (isVeoveoUrl(source.iframeUrl)) {
        refererOrigin = new URL(source.iframeUrl).origin;
        try {
          stream = await resolveVeoveo(source.iframeUrl, { isSeries: item.type === 'tv', season, episode, variant: requestedVariant, onUnavailable: value => { reason = value; } }, async (targetUrl, headers) => ({ data: await read(targetUrl, headers) }));
        } catch { reason = 'veoveo_unreachable'; }
      } else if (item.type === 'movie' && /\.(m3u8|mp4|webm)(?:[?#]|$)/i.test(source.iframeUrl)) {
        stream = { hlsUrl: source.iframeUrl };
      }
      if (!stream?.hlsUrl) {
        const frame = new URL(source.iframeUrl);
        if (frame.protocol !== 'https:') return json(422, { error: 'Источник недоступен' });
        frame.searchParams.set('season', season); frame.searchParams.set('episode', episode);
        return json(200, { iframeUrl: frame.href, source: source.key, reason });
      }
      const origin = requestOrigin(req);
      const isDirectVideoFile = /\.(mp4|webm)(?:[?#]|$)/i.test(stream.hlsUrl);
      const outUrl = useProxy && stream.hlsUrl.startsWith('https://')
        ? signStreamUrl({ origin, secret: streamSecret, url: stream.hlsUrl, referer: refererOrigin, audioNames: stream.audioNames, kind: isDirectVideoFile ? undefined : 'playlist' })
        : stream.hlsUrl;
      const subtitles = Array.isArray(stream.subtitles)
        ? stream.subtitles.filter(t => t?.url).map((t, i) => ({
            label: t.label || t.name || t.lang || `Субтитры ${i + 1}`,
            url: useProxy && String(t.url).startsWith('https://') ? signStreamUrl({ origin, secret: streamSecret, url: t.url, referer: refererOrigin, kind: 'subtitles' }) : t.url,
          }))
        : undefined;
      const variants = Array.isArray(stream.variants) && stream.variants.length > 1
        ? stream.variants.map(v => ({
            ...v,
            hlsUrl: useProxy && String(v.hlsUrl).startsWith('https://') ? signStreamUrl({ origin, secret: streamSecret, url: v.hlsUrl, referer: refererOrigin, kind: 'playlist' }) : v.hlsUrl,
          }))
        : undefined;
      return json(200, {
        url: outUrl,
        proxied: Boolean(useProxy && outUrl !== stream.hlsUrl),
        source: source.key,
        ...(stream.notice ? { notice: stream.notice } : {}),
        ...(subtitles?.length ? { subtitles } : {}),
        ...(stream.audioNames?.length ? { audioNames: stream.audioNames } : {}),
        ...(variants ? { variants } : {}),
      });
    } catch (error) { return json(400, { error: error.message.includes('api_key') ? 'Ошибка каталога' : error.message }); }
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer(createApp()).listen(Number(process.env.PORT) || 3000, '0.0.0.0', () => console.log(`AniPlay Lampa server ${VERSION} started`));
}
