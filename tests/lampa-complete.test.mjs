import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createApp } from '../server.mjs';

function call(app, path) {
  return new Promise(resolve => {
    const res = {
      setHeader() {},
      writeHead(code) { this.code = code; },
      end(body) { resolve({ code: this.code ?? 200, body: String(body || '') }); }
    };
    app({ method: 'GET', url: path }, res);
  });
}

test('aniplay.js stays pure ES5 for old webOS/Tizen TV engines', () => {
  const code = readFileSync(new URL('../public/aniplay.js', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /\b(?:const|let)\s+/);
  assert.doesNotMatch(code, /=>/);
  assert.doesNotMatch(code, /`/);
  assert.doesNotMatch(code, /Number\.isFinite/);
});

test('server resolves Russian titles without IMDb ID via strict Kinopoisk title+year+type match and keeps Russian original audio', async () => {
  const app = createApp({
    apiKey: 'test',
    read: async url => {
      if (url.includes('/tv/9901/external_ids')) return JSON.stringify({ imdb_id: null });
      if (url.includes('/tv/9901?')) return JSON.stringify({
        name: 'Невский',
        original_name: 'Невский',
        original_language: 'ru',
        first_air_date: '2016-04-11',
        seasons: [{ season_number: 1, episode_count: 30 }]
      });
      if (url.includes('kinobd.net/api/films/search/title?')) return JSON.stringify({
        data: [
          { kinopoisk_id: 111, name_russian: 'Невский', year: 2020, type: 'film' },
          { kinopoisk_id: 841277, name_russian: 'Невский', year: 2016, type: 'series' },
        ]
      });
      if (url.includes('/api/players?kinopoisk=841277')) return JSON.stringify([
        {
          type: 'Alloha',
          translations: [
            { id: 82, name: 'Не требуется', iframeUrl: 'https://alloha.example/embed?tr=82' },
            { id: 79, name: 'Субтитры', iframeUrl: 'https://alloha.example/embed?tr=79' },
            { id: 12, name: 'English', language: 'en', iframeUrl: 'https://alloha.example/embed?tr=12' },
          ]
        }
      ]);
      throw Error('Unexpected URL: ' + url);
    }
  });
  const res = await call(app, '/api/sources?id=9901&type=tv');
  assert.equal(res.code, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.sources.length, 1);
  assert.match(data.sources[0].name, /Русский оригинал/);
  assert.deepEqual(data.seasons, [{ number: 1, count: 30 }]);
});

test('server falls back toiframeUrl instead of 400 when Collaps blocks datacenter IP, and forwards subtitles when reachable', async () => {
  let blocked = true;
  const app = createApp({
    apiKey: 'test',
    read: async url => {
      if (url.includes('api.themoviedb.org/3/movie/550?')) return JSON.stringify({ title: 'Fight Club', imdb_id: 'tt0137523', original_language: 'en' });
      if (url.includes('/api/players?imdb=tt0137523')) return JSON.stringify([
        { type: 'Collaps', iframeUrl: 'https://api.ortified.ws/embed/movie/550' }
      ]);
      if (url.includes('api.ortified.ws')) {
        if (blocked) throw Error('Источник ответил 403');
        return `hls: "https://cdn.example/master.m3u8", cc: [{"label":"Русские","url":"https://cdn.example/ru.vtt"}]`;
      }
      throw Error('Unexpected URL: ' + url);
    }
  });
  const list = JSON.parse((await call(app, '/api/sources?id=550&type=movie')).body);
  const src = encodeURIComponent(list.sources[0].id);

  const fallback = JSON.parse((await call(app, `/api/resolve?id=550&type=movie&source=${src}`)).body);
  assert.match(fallback.iframeUrl, /^https:\/\/api\.ortified\.ws\/embed\/movie\/550/);
  assert.equal(fallback.reason, 'collaps_unreachable');

  blocked = false;
  const direct = JSON.parse((await call(app, `/api/resolve?id=550&type=movie&source=${src}`)).body);
  assert.equal(direct.url, 'https://cdn.example/master.m3u8');
  assert.deepEqual(direct.subtitles, [{ label: 'Русские', url: 'https://cdn.example/ru.vtt' }]);
});

test('TV client preserves studio across Veoveo episodes, extracts Collaps on TV fallback, and auto-advances to next episode', async () => {
  let manifest, selection, played = [], timers = [];
  const store = {};
  const videoListeners = {}, playerListeners = {};
  const element = { on() { return this; }, eq() { return this; }, append() { return this; }, find() { return { length: 0 }; } };

  const Lampa = {
    Listener: { follow() {} },
    SettingsApi: { addComponent() {}, addParam() {} },
    Manifest: { set plugins(v) { manifest = v; } },
    Storage: {
      get(k, fb) { return store[k] !== undefined ? store[k] : fb; },
      set(k, v) { store[k] = v; },
      field(k) { return k === 'aniplay_probe_quality' ? false : ''; }
    },
    Controller: { toggle() {} },
    Noty: { show() {} },
    Modal: { open() {}, close() {} },
    Template: { get() { return ''; } },
    Select: { show(v) { selection = v; }, close() {} },
    Player: {
      play(payload) { played.push(payload); },
      subtitles() {},
      listener: {
        follow(ev, fn) { playerListeners[ev] = fn; },
        remove(ev) { delete playerListeners[ev]; }
      }
    },
    PlayerVideo: {
      to() {},
      listener: {
        follow(ev, fn) { videoListeners[ev] = fn; },
        remove(ev) { delete videoListeners[ev]; }
      }
    }
  };

  class FakeXHR {
    open(method, url) { this.url = url; this.headers = {}; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    abort() {}
    send() {
      this.status = 200;
      if (this.url.includes('/api/sources?')) {
        this.responseText = JSON.stringify({
          sources: [{ id: 'Veoveo_1', name: 'LostFilm (Veoveo)', supported: true }],
          seasons: [{ number: 1, count: 2 }, { number: 2, count: 5 }]
        });
      } else if (this.url.includes('/api/resolve?')) {
        const ep = new URL(this.url).searchParams.get('episode');
        this.responseText = JSON.stringify({
          iframeUrl: `https://player.shortener2.link/balancer-api/iframe?movie_id=77&episode_variant_id=101&season=1&episode=${ep}`,
          source: 'Veoveo_1'
        });
      } else if (this.url.includes('/balancer-api/iframe?')) {
        this.responseText = `window.ENV_BASE_URL='https://player.shortener2.link/balancer-api/proxy/playlists';window.REQUEST_HEADERS={'DLE-API-TOKEN':'tok'};`;
      } else if (this.url.includes('/available?')) {
        this.responseText = JSON.stringify({ available: true });
      } else if (this.url.includes('/catalog-api/episodes?')) {
        this.responseText = JSON.stringify([
          {
            order: 1, season: { order: 1 },
            episodeVariants: [
              { id: 100, title: 'English', filepath: 'https://player.shortener2.link/r/1-en' },
              { id: 101, title: 'LostFilm', filepath: 'https://player.shortener2.link/r/1-lf' }
            ]
          },
          {
            order: 2, season: { order: 1 },
            episodeVariants: [
              { id: 200, title: 'English', filepath: 'https://player.shortener2.link/r/2-en' },
              { id: 201, title: 'TVShows', filepath: 'https://player.shortener2.link/r/2-tvs' },
              { id: 202, title: 'LostFilm', filepath: 'https://player.shortener2.link/r/2-lf' }
            ]
          }
        ]);
      }
      this.onload?.();
    }
  }

  const context = vm.createContext({
    window: { appready: true },
    document: { currentScript: { src: 'https://aniplay.example/aniplay.js' } },
    Lampa,
    $: () => element,
    XMLHttpRequest: FakeXHR,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {}
  });
  vm.runInContext(readFileSync(new URL('../public/aniplay.js', import.meta.url), 'utf8'), context);

  // Open TV card -> pre-populate episode 1 selection via sources -> play 1x1
  const tvCard = { id: 1622, name: 'Supernatural', media_type: 'tv', source: 'tmdb' };
  store.aniplay_lampa_history = {
    'tv:1622': { card: tvCard, source: 'Veoveo_1', season: 1, episode: 1, seasons: [{ number: 1, count: 2 }, { number: 2, count: 5 }], progress: { '1:1': { time: 120, duration: 2400, completed: false } }, updatedAt: 1 }
  };
  manifest.onContextLauch(tvCard);
  // Resume 1x1
  selection.onSelect(selection.items.find(i => i.action === 'resume'));
  assert.equal(played.length, 1);
  assert.equal(played[0].url, 'https://player.shortener2.link/r/1-lf#.m3u8');

  // Simulate episode 1 ending -> auto-advances to 1x2 and keeps LostFilm (id 202, NOT English 200 or TVShows 201!)
  videoListeners.timeupdate({ current: 2390, duration: 2400 });
  videoListeners.ended();
  assert.ok(timers.length > 0, 'scheduled next episode transition');
  timers.pop()();
  assert.equal(played.length, 2);
  assert.equal(played[1].url, 'https://player.shortener2.link/r/2-lf#.m3u8');
  assert.match(played[1].title, /1×2 · LostFilm/);

  // Simulate 1x2 ending -> opening card offers "Следующая серия 2×1" across season boundary!
  videoListeners.timeupdate({ current: 2400, duration: 2400 });
  videoListeners.ended();
  manifest.onContextLauch(tvCard);
  assert.equal(selection.items[0].action, 'next');
  assert.match(selection.items[0].title, /Следующая серия 2×1/);
});
