import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createApp } from '../server.mjs';
import { isSafeStreamTarget, signStreamUrl, verifyStreamToken } from '../lib/hlsProxy.js';

test('HLS proxy enforces HMAC-SHA256 signatures, TTL, and blocks SSRF targets', () => {
  assert.equal(isSafeStreamTarget('https://s1.interkh.com/hls/master.m3u8'), true);
  assert.equal(isSafeStreamTarget('http://s1.interkh.com/hls/master.m3u8'), false);
  assert.equal(isSafeStreamTarget('https://127.0.0.1/master.m3u8'), false);
  assert.equal(isSafeStreamTarget('https://10.1.2.3/master.m3u8'), false);
  assert.equal(isSafeStreamTarget('https://192.168.1.1/master.m3u8'), false);
  assert.equal(isSafeStreamTarget('https://100.64.0.1/master.m3u8'), false);
  assert.equal(isSafeStreamTarget('https://localhost/master.m3u8'), false);
  assert.equal(isSafeStreamTarget('https://[::1]/master.m3u8'), false);

  const signed = signStreamUrl({
    origin: 'https://aniplay-lampa.onrender.com',
    secret: 'unit-secret',
    url: 'https://s1.interkh.com/hls/master.m3u8?hi=abc',
    referer: 'https://api.ortified.ws',
    audioNames: ['Дублированный', 'HDRezka Studio'],
    now: 1000,
  });
  const parsed = new URL(signed);
  assert.equal(parsed.pathname, '/api/stream/playlist.m3u8');
  const ok = verifyStreamToken({ p: parsed.searchParams.get('p'), s: parsed.searchParams.get('s'), secret: 'unit-secret', now: 2000 });
  assert.equal(ok.u, 'https://s1.interkh.com/hls/master.m3u8?hi=abc');
  assert.deepEqual(ok.a, ['Дублированный', 'HDRezka Studio']);

  assert.equal(verifyStreamToken({ p: parsed.searchParams.get('p'), s: parsed.searchParams.get('s') + 'x', secret: 'unit-secret', now: 2000 }), null);
  assert.equal(verifyStreamToken({ p: parsed.searchParams.get('p'), s: parsed.searchParams.get('s'), secret: 'wrong-secret', now: 2000 }), null);
  assert.equal(verifyStreamToken({ p: parsed.searchParams.get('p'), s: parsed.searchParams.get('s'), secret: 'unit-secret', now: 1000 + 7 * 3600 }), null);
});

test('proxy=1 enriches IMDb titles via Kinopoisk to unlock Collaps, rewrites HLS manifests + audio labels, and streams 206 segments', async () => {
  const seenHeaders = {};
  const app = createApp({
    apiKey: 'test',
    streamSecret: 'proxy-secret',
    read: async url => {
      if (url.includes('api.themoviedb.org/3/movie/603?')) {
        return JSON.stringify({ title: 'Матрица', original_title: 'The Matrix', release_date: '1999-03-30', imdb_id: 'tt0133093', original_language: 'en' });
      }
      if (url.includes('/api/players?imdb=tt0133093')) {
        return JSON.stringify([
          { type: 'Collaps', iframeUrl: null, translations: [] },
          { type: 'Veoveo', iframeUrl: 'https://player.shortener2.link/balancer-api/iframe?movie_id=77' },
        ]);
      }
      if (url.includes('kinobd.net/api/films/search/imdb_id?q=tt0133093')) {
        return JSON.stringify({ data: [{ kinopoisk_id: 301 }] });
      }
      if (url.includes('/api/players?kinopoisk=301')) {
        return JSON.stringify([
          { type: 'Collaps', iframeUrl: 'https://api.ortified.ws/embed/movie/301' },
        ]);
      }
      if (url.includes('api.ortified.ws/embed/movie/301')) {
        return `hls: "https://s1.interkh.com/content/301/master.m3u8?hi=iphash", audio: {"names":["Дублированный","Гаврилов"]}, cc: [{"label":"Русские","url":"https://s1.interkh.com/content/301/ru.vtt"}]`;
      }
      throw Error('Unexpected catalog read: ' + url);
    },
    streamFetch: async (url, opts) => {
      seenHeaders[url] = opts.headers;
      if (url === 'https://s1.interkh.com/content/301/master.m3u8?hi=iphash') {
        const m3u8 = [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="rus0",DEFAULT=YES,URI="https://s1.interkh.com/content/301/a1.m3u8"',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="rus1",DEFAULT=NO,URI="a2.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,AUDIO="audio"',
          'v1080/index.m3u8',
        ].join('\n');
        return new Response(m3u8, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }
      if (url === 'https://s1.interkh.com/content/301/v1080/index.m3u8') {
        const sub = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:6.0,', 'seg-001.ts', '#EXT-X-ENDLIST'].join('\n');
        return new Response(sub, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }
      if (url === 'https://s1.interkh.com/content/301/v1080/seg-001.ts') {
        return new Response(Uint8Array.from([0x47, 0x40, 0x11, 0x10]), {
          status: 206,
          headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/100', 'content-length': '4' }
        });
      }
      return new Response('not found', { status: 404 });
    }
  });

  const server = createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const sourcesRes = await (await fetch(`${base}/api/sources?id=603&type=movie&proxy=1`)).json();
    assert.match(sourcesRes.sources[0].id, /^Collaps/, 'Collaps is enriched via Kinopoisk ID and ranked #1 in proxy mode');
    assert.equal(sourcesRes.sources[0].proxyReady, true);

    const resolved = await (await fetch(`${base}/api/resolve?id=603&type=movie&proxy=1&source=${encodeURIComponent(sourcesRes.sources[0].id)}`)).json();
    assert.equal(resolved.proxied, true);
    assert.match(resolved.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/stream\/playlist\.m3u8\?/);
    assert.match(resolved.subtitles[0].url, /\/api\/stream\/subtitles\.vtt\?/);

    const masterRes = await fetch(resolved.url);
    assert.equal(masterRes.status, 200);
    const masterText = await masterRes.text();
    assert.match(masterText, /NAME="Дублированный"/);
    assert.match(masterText, /NAME="Гаврилов"/);
    assert.equal(seenHeaders['https://s1.interkh.com/content/301/master.m3u8?hi=iphash'].Referer, 'https://api.ortified.ws/');

    const lines = masterText.split('\n').map(l => l.trim()).filter(Boolean);
    const variantUrl = lines[lines.length - 1];
    assert.match(variantUrl, /\/api\/stream\/playlist\.m3u8\?/);

    const variantText = await (await fetch(variantUrl)).text();
    const segUrl = variantText.split('\n').find(l => l.includes('/api/stream/segment.ts?'));
    assert.ok(segUrl, 'segment URL rewritten to signed /api/stream/segment.ts');

    const segRes = await fetch(segUrl, { headers: { Range: 'bytes=0-3' } });
    assert.equal(segRes.status, 206);
    assert.equal(segRes.headers.get('content-range'), 'bytes 0-3/100');
    assert.equal(seenHeaders['https://s1.interkh.com/content/301/v1080/seg-001.ts'].Range, 'bytes=0-3');
    const bytes = new Uint8Array(await segRes.arrayBuffer());
    assert.deepEqual([...bytes], [0x47, 0x40, 0x11, 0x10]);

    const tampered = await fetch(segUrl + 'tamper');
    assert.equal(tampered.status, 403);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('LG webOS 3.0 (UH750, Chr0me/38) client plays Collaps and bridges Veoveo via GlobalSign edge + /api/sign-stream without hitting Let\'s Encrypt hosts', () => {
  let manifest, selection;
  const played = [], requestedUrls = [];
  const element = { on() { return this; }, eq() { return this; }, append() { return this; }, find() { return { length: 0 }; } };
  const Lampa = {
    Listener: { follow() {} },
    SettingsApi: { addComponent() {}, addParam() {} },
    Manifest: { set plugins(v) { manifest = v; } },
    Storage: { get(k, fb) { return fb; }, set() {}, field() { return ''; } },
    Controller: { toggle() {} },
    Noty: { show() {} },
    Modal: { open() {}, close() {} },
    Template: { get() { return ''; } },
    Select: { show(v) { selection = v; }, close() {} },
    Player: { play(p) { played.push(p); }, subtitles() {}, listener: { follow() {}, remove() {} } },
    PlayerVideo: { to() {}, listener: { follow() {}, remove() {} } }
  };

  class TvXHR {
    open(method, url) { this.url = url; requestedUrls.push(url); }
    setRequestHeader() {}
    abort() {}
    send() {
      this.status = 200;
      if (this.url.includes('/api/sources?')) {
        this.responseText = JSON.stringify({
          sources: [
            { id: 'Collaps_1', name: 'Collaps', supported: true, proxyReady: true },
            { id: 'Veoveo_1', name: 'Veoveo · 2 озвучек', supported: true, proxyReady: true },
          ],
          seasons: []
        });
      } else if (this.url.includes('/api/resolve?') && this.url.includes('Collaps_1')) {
        this.responseText = JSON.stringify({
          url: 'https://aniplay-lampa.onrender.com/api/stream/playlist.m3u8?p=abc&s=xyz',
          proxied: true,
          source: 'Collaps_1'
        });
      } else if (this.url.includes('/api/resolve?') && this.url.includes('Veoveo_1')) {
        this.responseText = JSON.stringify({
          iframeUrl: 'https://player.shortener2.link/balancer-api/iframe?movie_id=77',
          source: 'Veoveo_1'
        });
      } else if (this.url.startsWith('https://aniplay-web.vercel.app/veoveo-current/balancer-api/iframe?')) {
        this.responseText = "window.ENV_BASE_URL='https://player.shortener2.link/balancer-api/proxy/playlists';window.REQUEST_HEADERS={'DLE-API-TOKEN':'tok'};";
      } else if (this.url.startsWith('https://aniplay-web.vercel.app/veoveo-current/balancer-api/proxy/playlists/catalog-api/contents/77/available?')) {
        this.responseText = JSON.stringify({ available: true });
      } else if (this.url.startsWith('https://aniplay-web.vercel.app/veoveo-current/balancer-api/proxy/playlists/catalog-api/episodes?content-id=77')) {
        this.responseText = JSON.stringify([{
          episodeVariants: [
            { id: 1, title: 'Дубляж', filepath: 'https://player.shortener2.link/content-router/r/1/dub.m3u8' },
            { id: 2, title: 'Гоблин', filepath: 'https://player.shortener2.link/content-router/r/2/gob.m3u8' }
          ]
        }]);
      } else if (this.url.startsWith('https://aniplay-lampa.onrender.com/api/sign-stream?')) {
        const raw = new URL(this.url).searchParams.get('url');
        this.responseText = JSON.stringify({
          url: 'https://aniplay-lampa.onrender.com/api/stream/playlist.m3u8?signed=' + encodeURIComponent(raw),
          proxied: true
        });
      } else if (this.url.startsWith('https://aniplay-lampa.onrender.com/api/stream/playlist.m3u8')) {
        this.responseText = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nv.m3u8';
      } else {
        throw Error('Legacy TV must never hit Let\'s Encrypt URLs directly: ' + this.url);
      }
      this.onload?.();
    }
  }

  const lgUh750Ua = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) QtWebEngine/5.2.1 Chr0me/38.0.2125.122 Safari/537.36 LG Browser/8.00.00(LGE; 49UH750V-ZB)';
  const context = vm.createContext({
    window: { appready: true, navigator: { userAgent: lgUh750Ua } },
    document: { currentScript: { src: 'https://aniplay-lampa.onrender.com/aniplay.js' } },
    Lampa,
    $: () => element,
    XMLHttpRequest: TvXHR,
    setTimeout: () => 1,
    clearTimeout: () => {}
  });
  vm.runInContext(readFileSync(new URL('../public/aniplay.js', import.meta.url), 'utf8'), context);

  const movieCard = { id: 603, title: 'Матрица', media_type: 'movie', source: 'tmdb' };
  manifest.onContextLauch(movieCard);
  selection.onSelect(selection.items[0]); // Выбрать источник -> probes BOTH Collaps and Veoveo over GlobalSign hosts!
  assert.ok(requestedUrls.every(u => u.startsWith('https://aniplay-lampa.onrender.com/') || u.startsWith('https://aniplay-web.vercel.app/')));
  assert.match(selection.items[0].title, /Collaps · 1080p/);
  assert.match(selection.items[1].title, /Veoveo · 2 озвучек · 1080p/);

  // Pick Veoveo -> opens voiceover menu -> pick "Гоблин" -> signs Goblin URL on Render and plays!
  selection.onSelect(selection.items[1]);
  assert.equal(selection.items.length, 2);
  selection.onSelect(selection.items[1]); // Гоблин
  assert.equal(played.length, 1);
  assert.match(played[0].url, /^https:\/\/aniplay-lampa\.onrender\.com\/api\/stream\/playlist\.m3u8\?signed=.*gob\.m3u8/);
});

test('server unlocks Collaps directly via IMDb ID and Wikidata P2603 even when kinobd.net is down (523)', async () => {
  const app = createApp({
    apiKey: 'test',
    read: async url => {
      if (url.includes('api.themoviedb.org/3/movie/603?')) {
        return JSON.stringify({ title: 'Матрица', release_date: '1999-03-30', imdb_id: 'tt0133093', original_language: 'en' });
      }
      if (url.includes('/api/players?imdb=tt0133093')) {
        return JSON.stringify([{ type: 'Veoveo', iframeUrl: 'https://player.shortener2.link/balancer-api/iframe?movie_id=77' }]);
      }
      if (url.includes('kinobd.net')) throw Error('Источник ответил 523');
      if (url === 'https://api.ortified.ws/embed/imdb/tt0133093') {
        return `hls: "https://s1.interkh.com/301/master.m3u8", audio: {"names":["Рус. Дублированный","НТВ","Eng.Original"]}`;
      }
      if (url.includes('api.themoviedb.org/3/tv/7701/external_ids')) {
        return JSON.stringify({ imdb_id: null, wikidata_id: 'Q4316000' });
      }
      if (url.includes('api.themoviedb.org/3/tv/7701?')) {
        return JSON.stringify({ name: 'Бригада', original_language: 'ru', first_air_date: '2002-09-23', seasons: [{ season_number: 1, episode_count: 15 }] });
      }
      if (url.includes('www.wikidata.org/wiki/Special:EntityData/Q4316000.json')) {
        return JSON.stringify({ entities: { Q4316000: { claims: { P2603: [{ mainsnak: { datavalue: { value: '77039' } } }] } } } });
      }
      if (url.includes('/api/players?kinopoisk=77039')) return JSON.stringify([]);
      if (url === 'https://api.ortified.ws/embed/kp/77039') {
        return `seasons: [{"season":1,"episodes":[{"episode":1,"hls":"https://s1.interkh.com/77039/1-1.m3u8"}]}]`;
      }
      throw Error('Unexpected URL: ' + url);
    }
  });

  const server = createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const m = await (await fetch(`${base}/api/sources?id=603&type=movie&proxy=1`)).json();
    assert.match(m.sources[0].id, /^Collaps/);
    assert.match(m.sources[0].name, /2 озвучек/);
    assert.equal(m.sources[0].proxyReady, true);

    const ruSeries = await (await fetch(`${base}/api/sources?id=7701&type=tv&proxy=1`)).json();
    assert.match(ruSeries.sources[0].id, /^Collaps/);
    assert.equal(ruSeries.sources[0].proxyReady, true);
  } finally {
    await new Promise(r => server.close(r));
  }
});
