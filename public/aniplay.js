(function () {
  // No 'use strict': old webOS engines (Chromium 38) reject legal ES2015 patterns in strict mode.
  if (window.aniplay_lampa_ready) return;
  window.aniplay_lampa_ready = true;
  var VERSION = '1.4.2';
  var LEGACY_VEOVEO_EDGE = 'https://aniplay-web.vercel.app';
  // Some TV builds of Lampa inject plugins without document.currentScript.
  function pluginSrc() {
    if (document.currentScript && document.currentScript.src) return document.currentScript.src;
    var list = document.getElementsByTagName('script');
    for (var i = list.length - 1; i >= 0; i--) if (/\/aniplay\.js(?:\?|$)/.test(list[i].src || '')) return list[i].src;
    return '';
  }
  var defaultServer = pluginSrc().replace(/\/aniplay\.js(?:\?.*)?$/, '');
  var generation = 0, activeRequest;
  var seasonsCache = {}, qualityCache = {}, resolveCache = {};

  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function safe(value) { return String(value || '').replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function key(card) { return (card.media_type === 'tv' || card.first_air_date || card.name ? 'tv' : 'movie') + ':' + card.id; }
  function settingBool(name, fallback) {
    if (!Lampa.Storage || typeof Lampa.Storage.field !== 'function') return fallback;
    var v = Lampa.Storage.field(name);
    if (v === undefined || v === null || v === '') return fallback;
    return v !== false && v !== 'false';
  }
  function useStreamProxy() {
    return settingBool('aniplay_proxy_streams', true);
  }
  function needsLegacyTls() {
    var ua = (window.navigator && window.navigator.userAgent) || '';
    var cm = /Chrome\/(\d+)/.exec(ua);
    if (cm && Number(cm[1]) > 0 && Number(cm[1]) < 68) return true;
    return /Web0S|webOS|NetCast|Tizen\s*[1-4]\.|SmartTV.*Safari\/53/i.test(ua);
  }
  function serverBase() {
    var s = (Lampa.Storage && typeof Lampa.Storage.field === 'function' && Lampa.Storage.field('aniplay_server')) || defaultServer;
    return String(s || '').replace(/\/$/, '');
  }
  function back() { generation++; if (activeRequest) activeRequest.abort(); if (Lampa.Controller) Lampa.Controller.toggle('content'); }

  function request(route, args, done, attempt) {
    attempt = attempt || 0;
    var server = serverBase();
    if (!/^https?:\/\/[^/]+(?:\/[^?#]*)?$/.test(server)) { Lampa.Noty.show('Укажите адрес сервера AniPlay в настройках'); return; }
    var token = ++generation, xhr = new XMLHttpRequest(); activeRequest = xhr;
    var query = Object.keys(args).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(args[k]); }).join('&');
    if (attempt) Lampa.Modal.close();
    Lampa.Modal.open({ title: 'AniPlay — загрузка', html: Lampa.Template.get('modal_loading'), size: 'small', onBack: function () { Lampa.Modal.close(); back(); } });
    function finish(error, data) { if (token !== generation) return; activeRequest = null; Lampa.Modal.close(); if (error) { Lampa.Noty.show(error); back(); } else done(data); }
    // Free Render instances sleep: the first request can fail while the server wakes up.
    function retry(error) {
      if (token !== generation) return;
      if (attempt < 2) {
        activeRequest = null;
        Lampa.Noty.show('Сервер AniPlay просыпается, повтор…');
        setTimeout(function () { if (token === generation) request(route, args, done, attempt + 1); }, 3000);
      } else finish(error);
    }
    xhr.open('GET', server + route + '?' + query); xhr.timeout = 60000;
    xhr.onload = function () { try { var data = JSON.parse(xhr.responseText); finish(xhr.status === 200 ? null : (data.error || 'Ошибка сервера'), data); } catch (e) { finish('Сервер вернул неверный ответ'); } };
    xhr.onerror = function () { retry('Сервер недоступен. Проверьте адрес и подключение.'); };
    xhr.ontimeout = function () { retry('Сервер не успел ответить. Повторите попытку.'); };
    xhr.send();
  }

  function choose(title, items, onSelect, onBack) {
    var selecting = false;
    Lampa.Select.show({
      title: title, items: items, nohide: true,
      onSelect: function (item) { selecting = true; Lampa.Select.close(); onSelect(item); },
      onBack: function () { if (!selecting) (onBack || back)(); }
    });
  }
  function args(card, withProxy) {
    var base = { id: card.id, type: key(card).split(':')[0] };
    if (withProxy && useStreamProxy()) base.proxy = '1';
    return base;
  }
  function state() { return Lampa.Storage.get('aniplay_lampa_history', {}); }

  function storeSeasons(card, list) {
    if (!list || !list.length) return;
    seasonsCache[key(card)] = list;
  }
  function knownSeasons(card) {
    var id = key(card);
    if (seasonsCache[id] && seasonsCache[id].length) return seasonsCache[id];
    var saved = state()[id];
    return (saved && saved.seasons) || [];
  }
  function nextEpisodeOf(seasonsList, season, episode) {
    if (!seasonsList || !seasonsList.length) return null;
    var sNum = Number(season), eNum = Number(episode), i, cur = null;
    var sorted = seasonsList.slice().sort(function (a, b) { return Number(a.number) - Number(b.number); });
    for (i = 0; i < sorted.length; i++) if (Number(sorted[i].number) === sNum) { cur = sorted[i]; break; }
    if (cur && eNum < Number(cur.count)) return { season: sNum, episode: eNum + 1 };
    for (i = 0; i < sorted.length; i++) if (Number(sorted[i].number) > sNum && Number(sorted[i].count) > 0) return { season: Number(sorted[i].number), episode: 1 };
    return null;
  }

  function remember(card, source, season, episode, time, duration, extra) {
    var records = state(), id = key(card), previous = records[id] || {};
    var episodeKey = season + ':' + episode, progress = previous.progress || {};
    var prevEp = progress[episodeKey] || {};
    var cleanTime = isNum(time) ? time : (prevEp.time || 0);
    var cleanDur = isNum(duration) && duration > 0 ? duration : (prevEp.duration || 0);
    progress[episodeKey] = {
      time: cleanTime,
      duration: cleanDur,
      completed: Boolean(prevEp.completed || (cleanDur > 0 && cleanTime / cleanDur >= 0.65))
    };
    var episodeKeys = Object.keys(progress); while (episodeKeys.length > 300) delete progress[episodeKeys.shift()];
    records[id] = {
      card: { id: card.id, title: card.title, name: card.name, original_title: card.original_title, original_name: card.original_name, media_type: card.media_type, first_air_date: card.first_air_date, release_date: card.release_date, poster_path: card.poster_path, source: card.source || 'tmdb' },
      source: source,
      season: Number(season) || 1,
      episode: Number(episode) || 1,
      variant: (extra && extra.variant !== undefined) ? extra.variant : (previous.variant || ''),
      seasons: knownSeasons(card).length ? knownSeasons(card) : (previous.seasons || []),
      progress: progress,
      updatedAt: Date.now()
    };
    var ordered = Object.keys(records).sort(function (a, b) { return records[b].updatedAt - records[a].updatedAt; });
    ordered.slice(100).forEach(function (k) { delete records[k]; });
    Lampa.Storage.set('aniplay_lampa_history', records);
  }

  // Veoveo and Collaps extractors on TV: read only literal config, never run provider JS.
  var VEOVEO = /^https:\/\/(geralovod\.link|tazaromikaz\.link|player\.shortener2\.link|kurolesya\.link)(\/|$)/;
  var COLLAPS = /^https:\/\/([a-z0-9-]+\.)*(ortified\.ws|collaps\.me|collaps\.org|namy\.ws|kinogram\.best|luxembd\.ws)(\/|$)/i;

  function veoveoEdgeUrl(url) {
    if (!needsLegacyTls()) return url;
    return String(url || '')
      .replace(/^https:\/\/player\.shortener2\.link(?=\/|$)/, LEGACY_VEOVEO_EDGE + '/veoveo-current')
      .replace(/^https:\/\/tazaromikaz\.link(?=\/|$)/, LEGACY_VEOVEO_EDGE + '/veoveo-alt')
      .replace(/^https:\/\/geralovod\.link(?=\/|$)/, LEGACY_VEOVEO_EDGE + '/veoveo-player')
      .replace(/^https:\/\/kurolesya\.link(?=\/|$)/, LEGACY_VEOVEO_EDGE + '/veoveo-legacy');
  }

  function xget(url, headers, done, timeoutMs) {
    var xhr = new XMLHttpRequest(), finished = false;
    function end(error, text) { if (finished) return; finished = true; done(error, text); }
    try { xhr.open('GET', url); for (var h in headers) if (headers.hasOwnProperty(h)) xhr.setRequestHeader(h, headers[h]); } catch (e) { end(e); return null; }
    xhr.timeout = timeoutMs || 15000;
    xhr.onload = function () { if (xhr.status === 200) end(null, xhr.responseText); else end(Error('HTTP ' + xhr.status)); };
    xhr.onerror = xhr.ontimeout = function () { end(Error('network')); };
    xhr.send();
    return xhr;
  }
  function param(url, name) { var m = String(url || '').match(new RegExp('[?&]' + name + '=([^&#]*)')); return m ? decodeURIComponent(m[1]) : ''; }

  function isRussianVoiceLabel(title, lang) {
    var raw = String(title || '');
    if (/субтитр|\bsubs?\b|subtitles/i.test(raw)) return false;
    var l = String(lang || '').toLowerCase().replace(/^\s+|\s+$/g, '');
    if (l && !/^(und|unknown)$/.test(l)) return /^(ru|rus|russian|русский)([-_].*)?$/.test(l);
    var s = raw.toLowerCase();
    if (/\b(en|eng|uk|ukr|ua|de|deu|ger|fr|fra|fre|es|spa|it|ita|pl|pol|ja|jpn|ko|kor|zh|zho|chi|tr|tur|pt|por|hi|hin|ar|ara|he|heb)\b|україн|украин|белорус|казах|узбек|грузин|армян|румын|венгер|чешск|польск|немец|француз|испан|итальян|япон|корей|китай|турец|португал|англий|english|german|french|spanish|italian|polish|japanese|korean|chinese|turkish|original|default/i.test(s)) return false;
    return /русск|\b(ru|rus|russian)\b|рус\.|дубл|многоголос|двухголос|одноголос|закадров|пифагор|гоблин|пучков|гланц|корол[её]ва|гаврилов|живов|визгунов|есарев|дольский|кашкин|нтв|lostfilm|tvshows|newstudio|кубик в кубе|амедиа|кравец|alexfilm|jaskier|hdrezka|red head sound|anilibria|aniliberty|anidub|animevost|shiza|dream cast|studio band/i.test(s);
  }

  function veoveoPick(episodes, isSeries, season, episode, linkedId, preferredVariant) {
    if (Object.prototype.toString.call(episodes) !== '[object Array]') return null;
    var selected = null, linkedTitle = '', i, j;
    if (linkedId) {
      for (i = 0; i < episodes.length && !linkedTitle; i++) {
        var vars = (episodes[i] && episodes[i].episodeVariants) || [];
        for (j = 0; j < vars.length; j++) if (vars[j] && String(vars[j].id) === String(linkedId)) { linkedTitle = vars[j].title || ''; break; }
      }
    }
    if (isSeries) {
      for (i = 0; i < episodes.length; i++) {
        var e = episodes[i];
        if (e && e.season && String(e.season.order) === String(season) && String(e.order) === String(episode)) { selected = e; break; }
      }
    } else if (episodes.length === 1) selected = episodes[0];
    if (!selected || selected.blocked) return null;
    var playable = [], russian = [], all = selected.episodeVariants || [];
    for (i = 0; i < all.length; i++) if (all[i] && VEOVEO.test(all[i].filepath || '')) playable.push(all[i]);
    for (i = 0; i < playable.length; i++) if (isRussianVoiceLabel(playable[i].title, playable[i].language)) russian.push(playable[i]);
    var list = russian.length ? russian : playable;
    if (!list.length) return null;
    var target = preferredVariant || linkedTitle, chosen = null, notice = '';
    if (target) {
      for (i = 0; i < list.length; i++) if (list[i].title === target || String(list[i].id) === String(target)) { chosen = list[i]; break; }
    }
    if (!chosen && linkedId) {
      for (i = 0; i < list.length; i++) if (String(list[i].id) === String(linkedId)) { chosen = list[i]; break; }
    }
    if (!chosen) {
      chosen = list[0];
      if (target) notice = 'У этой серии нет выбранной озвучки. Включена: ' + (chosen.title || 'доступная озвучка');
    }
    var variants = [];
    for (i = 0; i < list.length; i++) variants.push({ id: String(list[i].id), name: list[i].title || ('Озвучка ' + (i + 1)), hlsUrl: list[i].filepath });
    return { url: chosen.filepath, variant: chosen.title || '', variants: variants, notice: notice };
  }

  function veoveoOnTv(url, isSeries, season, episode, preferredVariant, done) {
    xget(veoveoEdgeUrl(url), {}, function (error, html) {
      if (error) return done(null);
      var base = (html.match(/window\.ENV_BASE_URL\s*=\s*['"]([^'"]+)/) || [])[1] || '', movieId = param(url, 'movie_id');
      if (!VEOVEO.test(base) || !/\/balancer-api\/proxy\/playlists$/.test(base) || !/^\d+$/.test(movieId)) return done(null);
      var raw = (html.match(/window\.REQUEST_HEADERS\s*=\s*({[^;]+})/) || [])[1] || '', headers = {}, re = /['"]([^'"]+)['"]\s*:\s*['"]([^'"]*)['"]/g, m;
      while ((m = re.exec(raw))) if (m[1] === 'DLE-API-TOKEN' || m[1] === 'Iframe-Request-Id') headers[m[1]] = m[2];
      if (!headers['DLE-API-TOKEN']) return done(null);
      var fetchBase = veoveoEdgeUrl(base);
      var q = 'domain=' + encodeURIComponent(url) + '&locale=ru-RU&tz=UTC&referrer_host=' + encodeURIComponent('http://localhost');
      xget(fetchBase + '/catalog-api/contents/' + movieId + '/available?' + q, headers, function (error2, text) {
        try { if (error2 || JSON.parse(text).available !== true) return done(null); } catch (e) { return done(null); }
        xget(fetchBase + '/catalog-api/episodes?content-id=' + movieId, headers, function (error3, text2) {
          var picked = null;
          try { if (!error3) picked = veoveoPick(JSON.parse(text2), isSeries, season, episode, param(url, 'episode_variant_id'), preferredVariant); } catch (e) {}
          done(picked);
        });
      });
    });
  }

  function jsonField(html, field) {
    var match = new RegExp('\\b' + field + '\\s*:\\s*([\\[{])').exec(html);
    if (!match) return null;
    var start = match.index + match[0].length - 1, stack = [], quoted = false, escaped = false, i;
    for (i = start; i < html.length; i++) {
      var ch = html.charAt(i);
      if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
      if (ch === '"') quoted = true;
      else if (ch === '[' || ch === '{') stack.push(ch);
      else if (ch === ']' || ch === '}') {
        var open = stack.pop();
        if ((ch === ']' && open !== '[') || (ch === '}' && open !== '{')) return null;
        if (!stack.length) { try { return JSON.parse(html.slice(start, i + 1)); } catch (e) { return null; } }
      }
    }
    return null;
  }
  function collapsPick(html, season, episode) {
    var seasons = jsonField(html, 'seasons'), entry = null, i, j;
    if (Object.prototype.toString.call(seasons) === '[object Array]') {
      for (i = 0; i < seasons.length; i++) {
        if (seasons[i] && String(seasons[i].season) === String(season) && !seasons[i].blocked) {
          var eps = seasons[i].episodes || [];
          for (j = 0; j < eps.length; j++) if (eps[j] && String(eps[j].episode) === String(episode) && !eps[j].blocked) { entry = eps[j]; break; }
          break;
        }
      }
      if (!entry) return null;
    } else {
      var m = /\bhls\s*:\s*("(?:\\.|[^"\\])*")/.exec(html);
      if (m) { try { entry = { hls: JSON.parse(m[1]), cc: jsonField(html, 'cc') }; } catch (e) { return null; } }
    }
    if (!entry || !/^https?:\/\//i.test(entry.hls || '')) return null;
    var subs = [], cc = entry.cc || [];
    for (i = 0; i < cc.length; i++) if (cc[i] && /^https?:\/\//i.test(cc[i].url || '')) subs.push({ label: cc[i].label || cc[i].name || ('Субтитры ' + (i + 1)), url: cc[i].url });
    return { url: entry.hls, subtitles: subs };
  }
  function collapsOnTv(url, season, episode, done) {
    xget(url, {}, function (error, html) {
      if (error || !html) return done(null);
      done(collapsPick(html, season, episode));
    }, 8000);
  }

  function cacheKey(card, source, season, episode, variant) {
    return key(card) + '|' + source + '|' + season + ':' + episode + '|' + (variant || '') + (useStreamProxy() ? '|p1' : '|p0');
  }
  function putResolved(id, data) {
    resolveCache[id] = { data: data, expires: Date.now() + 60000 };
  }
  function getResolved(id) {
    var hit = resolveCache[id];
    if (hit && hit.expires > Date.now()) return hit.data;
    return null;
  }

  function signOnServer(streamUrl, referer, done) {
    var server = serverBase();
    if (!useStreamProxy() || !needsLegacyTls() || !server || !/^https:\/\//i.test(streamUrl || '') || streamUrl.indexOf(server + '/api/stream/') === 0) {
      return done(streamUrl);
    }
    var q = 'url=' + encodeURIComponent(streamUrl) + (referer ? '&referer=' + encodeURIComponent(referer) : '');
    xget(server + '/api/sign-stream?' + q, {}, function (err, text) {
      try {
        var parsed = !err && text && JSON.parse(text);
        if (parsed && parsed.url) return done(parsed.url);
      } catch (e) {}
      done(streamUrl);
    }, 6000);
  }

  function enrichOnTv(raw, isSeries, season, episode, preferredVariant, done) {
    if (raw.url) return done(raw);
    if (raw.iframeUrl && VEOVEO.test(raw.iframeUrl)) {
      veoveoOnTv(raw.iframeUrl, isSeries, season, episode, preferredVariant, function (picked) {
        if (picked && picked.url) {
          signOnServer(picked.url, raw.iframeUrl, function (signedUrl) {
            done({ url: signedUrl, source: raw.source, variant: picked.variant, variants: picked.variants, notice: picked.notice || raw.notice });
          });
        } else done(raw);
      });
      return;
    }
    if (raw.iframeUrl && COLLAPS.test(raw.iframeUrl) && !needsLegacyTls()) {
      collapsOnTv(raw.iframeUrl, season, episode, function (picked) {
        if (picked && picked.url) {
          done({ url: picked.url, source: raw.source, subtitles: picked.subtitles, notice: raw.notice });
        } else done(raw);
      });
      return;
    }
    done(raw);
  }

  // Lampa uses hls.js only when the URL contains ".m3u8". Veoveo HLS links have no
  // extension, so old TV engines (no native HLS) silently failed to play them.
  function hlsHint(url) { return /\.(m3u8|mp4|mkv|webm|mpd|avi|mov)(\?|#|$)/i.test(url) ? url : url + '#.m3u8'; }

  function play(card, source, season, episode, chosenVariant, customStreamUrl) {
    var savedRec = state()[key(card)];
    var preferredVariant = chosenVariant !== undefined ? chosenVariant : (savedRec && savedRec.source === source ? savedRec.variant || '' : '');
    var query = args(card, true); query.source = source; query.season = season; query.episode = episode;
    if (preferredVariant) query.variant = preferredVariant;
    var cKey = cacheKey(card, source, season, episode, preferredVariant);

    if (customStreamUrl) {
      signOnServer(customStreamUrl, '', function (signedCustom) {
        launch({ url: signedCustom, source: source, variant: preferredVariant });
      });
      return;
    }
    var cached = getResolved(cKey);
    if (cached && cached.url) {
      if (cached.notice) Lampa.Noty.show(cached.notice);
      launch(cached);
      return;
    }

    request('/api/resolve', query, function (data) {
      if (data.iframeUrl && (VEOVEO.test(data.iframeUrl) || COLLAPS.test(data.iframeUrl))) {
        var token = ++generation;
        Lampa.Modal.open({ title: 'AniPlay — поиск потока', html: Lampa.Template.get('modal_loading'), size: 'small', onBack: function () { Lampa.Modal.close(); back(); } });
        enrichOnTv(data, query.type === 'tv', season, episode, preferredVariant, function (finalData) {
          if (token !== generation) return;
          Lampa.Modal.close();
          if (!finalData.url && needsLegacyTls()) {
            Lampa.Noty.show('Этот источник требует новый SSL на ТВ — выберите источник Collaps');
            sources(card, season, episode);
            return;
          }
          if (finalData.url) putResolved(cKey, finalData);
          if (finalData.notice) Lampa.Noty.show(finalData.notice);
          launch(finalData);
        });
        return;
      }
      if (data.url) putResolved(cKey, data);
      if (data.notice) Lampa.Noty.show(data.notice);
      launch(data);
    });

    function launch(data) {
      if (data.iframeUrl && !data.url) {
        var previous = state()[key(card)], progress = previous && previous.progress[season + ':' + episode];
        remember(card, source, season, episode, progress ? progress.time : 0, progress ? progress.duration : 0, { variant: preferredVariant });
        var box = $('<div></div>');
        $('<div></div>').text('Внешний плеер. Серии и озвучка переключаются внутри него; прогресс с Lampa не синхронизируется. Назад — закрыть.').css({ fontSize: '0.8em', marginBottom: '0.5em' }).appendTo(box);
        $('<iframe></iframe>').attr({ src: data.iframeUrl, allow: 'autoplay; fullscreen; encrypted-media', allowfullscreen: '', referrerpolicy: 'no-referrer', title: 'AniPlay — внешний плеер' }).css({ width: '100%', height: '70vh', border: 0, background: '#000' }).appendTo(box);
        var frameClosed = false;
        var closeFrame = function () { if (frameClosed) return; frameClosed = true; box.find('iframe').attr('src', 'about:blank'); Lampa.Modal.close(); back(); };
        Lampa.Modal.open({ title: 'AniPlay · внешний плеер', html: box, size: 'full', buttons: [{ name: 'Закрыть плеер', onSelect: closeFrame }], onBack: closeFrame });
        return;
      }
      var saved = state()[key(card)], prior = saved && saved.progress[season + ':' + episode];
      var time = prior ? prior.time : 0, duration = prior ? prior.duration : 0, lastWrite = 0, alive = true, advancing = false;
      var activeVariant = data.variant || preferredVariant || '';
      var save = function () { remember(card, source, season, episode, time, duration, { variant: activeVariant }); lastWrite = Date.now(); };
      var cleanup = function () {
        if (!alive) return;
        alive = false;
        Lampa.PlayerVideo.listener.remove('timeupdate', tick);
        Lampa.PlayerVideo.listener.remove('canplay', ready);
        Lampa.PlayerVideo.listener.remove('ended', ended);
        Lampa.Player.listener.remove('destroy', destroy);
      };
      var tick = function (e) {
        if (!alive) return;
        if (isNum(e.current)) time = e.current;
        if (isNum(e.duration) && e.duration > 0) duration = e.duration;
        if (Date.now() - lastWrite >= 60000) save();
      };
      var ready = function () {
        Lampa.PlayerVideo.listener.remove('canplay', ready);
        if (time > 0 && (!duration || time / duration < 0.95)) Lampa.PlayerVideo.to(time);
      };
      var ended = function () {
        if (!alive) return;
        if (duration > 0) time = duration;
        save();
        if (query.type === 'tv' && settingBool('aniplay_autoplay_next', true)) {
          var next = nextEpisodeOf(knownSeasons(card), season, episode);
          if (next) {
            advancing = true;
            cleanup();
            Lampa.Noty.show('AniPlay: серия ' + next.season + '×' + next.episode);
            setTimeout(function () { play(card, source, next.season, next.episode, activeVariant); }, 250);
          }
        }
      };
      var destroy = function () {
        if (!alive) return;
        if (!advancing) save();
        cleanup();
      };
      var playPayload = {
        url: hlsHint(data.url),
        hls_type: 'hlsjs',
        title: (card.title || card.name) + (query.type === 'tv' ? ' · ' + season + '×' + episode : '') + (activeVariant ? ' · ' + activeVariant : ''),
        movie: card
      };
      if (data.subtitles && data.subtitles.length) playPayload.subtitles = data.subtitles;
      Lampa.Player.play(playPayload);
      if (data.subtitles && data.subtitles.length && Lampa.Player.subtitles) {
        step('subtitles', function () { Lampa.Player.subtitles(data.subtitles); });
      }
      Lampa.PlayerVideo.listener.follow('timeupdate', tick);
      Lampa.PlayerVideo.listener.follow('canplay', ready);
      Lampa.PlayerVideo.listener.follow('ended', ended);
      Lampa.Player.listener.follow('destroy', destroy);
      save();
    }
  }

  // Max quality from an HLS master playlist (RESOLUTION=WxH); '' when unknown (mp4, no data).
  function qualityLabel(width) { return width >= 3800 ? '4K' : width >= 2500 ? '2K' : width >= 1900 ? '1080p' : width >= 1260 ? '720p' : width ? '480p' : ''; }
  function hlsQuality(url, done) {
    if (!/\.m3u8|content-router\/r\/\d/.test(url) || /\.mp4(\?|$)/i.test(url)) return done('');
    xget(url, {}, function (error, text) {
      var best = 0, re = /RESOLUTION=(\d+)x(\d+)/g, m;
      if (!error && text) while ((m = re.exec(text))) best = Math.max(best, Number(m[1]));
      done(qualityLabel(best));
    }, 3500);
  }
  function probeQuality(card, source, season, episode, done) {
    var qId = key(card) + '|' + source + '|' + season + ':' + episode + (useStreamProxy() ? '|p1' : '|p0');
    if (qualityCache.hasOwnProperty(qId)) return done(qualityCache[qId]);
    function finish(label) { qualityCache[qId] = label; done(label); }
    var query = args(card, true), server = serverBase();
    if (!server) return finish('');
    query.source = source; query.season = season; query.episode = episode;
    var q = Object.keys(query).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]); }).join('&');
    xget(server + '/api/resolve?' + q, {}, function (error, text) {
      var data; try { data = JSON.parse(text); } catch (e) { return finish(''); }
      if (error || !data) return finish('');
      enrichOnTv(data, query.type === 'tv', season, episode, '', function (resolved) {
        if (resolved && resolved.url) {
          putResolved(cacheKey(card, source, season, episode, ''), resolved);
          hlsQuality(resolved.url, finish);
        } else finish('');
      });
    }, 4000);
  }

  function pickSourceOrVariant(card, sourceId, season, episode) {
    var cached = getResolved(cacheKey(card, sourceId, season, episode, ''));
    if (cached && cached.variants && cached.variants.length > 1) {
      choose('AniPlay · озвучка', cached.variants.map(function (v) {
        return { title: safe(v.name), subtitle: 'Плеер Lampa', variantName: v.name, url: v.hlsUrl };
      }), function (v) {
        play(card, sourceId, season, episode, v.variantName, v.url);
      }, function () { sources(card, season, episode); });
      return;
    }
    play(card, sourceId, season, episode);
  }

  function sources(card, season, episode) {
    var proxiedMode = useStreamProxy();
    request('/api/sources', args(card, true), function (data) {
      if (data.seasons && data.seasons.length) storeSeasons(card, data.seasons);
      var saved = state()[key(card)], entries = data.sources || [];
      entries.sort(function (a, b) { return Number(b.id === (saved || {}).source) - Number(a.id === (saved || {}).source); });
      if (!entries.length) { Lampa.Noty.show('Провайдеры пока не предоставили источников для этого тайтла'); back(); return; }
      var shouldProbe = settingBool('aniplay_probe_quality', true);
      var probe = shouldProbe ? entries.filter(function (s) { return s.supported; }).slice(0, 4) : [];
      var quality = {}, left = probe.length, shown = false, token = ++generation;
      function show() {
        if (shown || token !== generation) return;
        shown = true; Lampa.Modal.close();
        choose('AniPlay · источник', entries.map(function (s) {
          var q = quality[s.id];
          var modeNote = s.supported
            ? ('Плеер Lampa' + (proxiedMode && s.proxyReady ? ' · облако' : '') + (q ? ', до ' + q : ''))
            : 'Внешний плеер · качество выбирается в нём';
          return {
            title: safe(s.name) + (q ? ' · ' + q : ''),
            subtitle: (s.id === (saved || {}).source ? 'Последний выбранный · ' : '') + modeNote,
            id: s.id
          };
        }), function (s) { pickSourceOrVariant(card, s.id, season, episode); }, function () { open(card); });
      }
      if (!left) return show();
      Lampa.Modal.open({ title: 'AniPlay — проверка качества', html: Lampa.Template.get('modal_loading'), size: 'small', onBack: function () { shown = true; Lampa.Modal.close(); back(); } });
      setTimeout(show, 4500);
      probe.forEach(function (s) { probeQuality(card, s.id, season, episode, function (label) { quality[s.id] = label; if (--left === 0) show(); }); });
    });
  }

  function seasons(card) {
    request('/api/details', args(card), function (data) {
      if (!data.seasons || !data.seasons.length) { Lampa.Noty.show('Список серий пока недоступен'); back(); return; }
      storeSeasons(card, data.seasons);
      choose('Сезон', data.seasons.map(function (s) { return { title: 'Сезон ' + s.number, subtitle: s.count ? (s.count + ' сер.') : '', number: s.number, count: s.count }; }), function (s) {
        var episodes = [], saved = state()[key(card)];
        for (var i = 1; i <= Math.min(s.count, 1000); i++) {
          var p = saved && saved.progress && saved.progress[s.number + ':' + i];
          episodes.push({
            title: 'Серия ' + i,
            subtitle: p && p.completed ? 'Просмотрено' : p && p.time >= 60 ? 'Продолжить с ' + Math.floor(p.time / 60) + ' мин' : p && p.time > 0 ? 'Начато' : '',
            episode: i
          });
        }
        if (!episodes.length) { Lampa.Noty.show('Серий ещё нет'); back(); return; }
        choose('Сезон ' + s.number, episodes, function (e) { sources(card, s.number, e.episode); }, function () { seasons(card); });
      }, function () { open(card); });
    });
  }

  function open(card) {
    if (!card || !/^\d+$/.test(String(card.id)) || (card.source && card.source !== 'tmdb' && card.source !== 'cub')) { Lampa.Noty.show('Откройте карточку из каталога TMDb'); return; }
    var isTv = key(card).indexOf('tv:') === 0;
    var saved = state()[key(card)], items = [];
    if (saved && saved.source) {
      var curProg = saved.progress && saved.progress[saved.season + ':' + saved.episode];
      var nextEp = isTv && curProg && curProg.completed ? nextEpisodeOf(knownSeasons(card), saved.season, saved.episode) : null;
      if (nextEp) {
        items.push({ title: 'Следующая серия ' + nextEp.season + '×' + nextEp.episode, subtitle: saved.variant ? ('Озвучка: ' + safe(saved.variant)) : 'В последнем выбранном источнике', action: 'next', next: nextEp });
      }
      var minLabel = curProg && curProg.time >= 60 && !curProg.completed ? ' (с ' + Math.floor(curProg.time / 60) + ' мин)' : '';
      items.push({
        title: (curProg && curProg.completed ? 'Повторить ' : 'Продолжить ') + (isTv ? saved.season + '×' + saved.episode : 'просмотр') + minLabel,
        subtitle: saved.variant ? ('Озвучка: ' + safe(saved.variant)) : '',
        action: 'resume'
      });
      items.push({
        title: 'Сменить источник' + (isTv ? ' (' + saved.season + '×' + saved.episode + ')' : ''),
        action: 'switch_source'
      });
    }
    items.push({ title: isTv ? 'Выбрать сезон и серию' : 'Выбрать источник', action: 'choose' });
    choose('AniPlay · ' + safe(card.title || card.name), items, function (item) {
      if (item.action === 'next') play(card, saved.source, item.next.season, item.next.episode, saved.variant || '');
      else if (item.action === 'resume') play(card, saved.source, saved.season, saved.episode, saved.variant || '');
      else if (item.action === 'switch_source') sources(card, saved.season || 1, saved.episode || 1);
      else if (isTv) seasons(card);
      else sources(card, 1, 1);
    });
  }

  function history() {
    var records = state();
    var ids = Object.keys(records).sort(function (a, b) { return records[b].updatedAt - records[a].updatedAt; });
    if (!ids.length) { Lampa.Noty.show('Откройте карточку, нажмите AniPlay или удерживайте ОК'); return; }
    var items = ids.map(function (id) {
      var r = records[id], ep = r.progress && r.progress[r.season + ':' + r.episode];
      var status = ep && ep.completed ? ' · Просмотрено' : ep && ep.time >= 60 ? ' · ' + Math.floor(ep.time / 60) + ' мин' : '';
      return {
        title: safe(r.card.title || r.card.name || 'Без названия'),
        subtitle: (id.indexOf('tv:') === 0 ? 'Сезон ' + r.season + ' · серия ' + r.episode : 'Фильм') + status,
        card: r.card
      };
    });
    items.push({ title: 'Очистить историю AniPlay', subtitle: 'Удалить сохранённые позиции на этом устройстве', clear: true });
    choose('AniPlay · история', items, function (item) {
      if (item.clear) {
        Lampa.Storage.set('aniplay_lampa_history', {});
        Lampa.Noty.show('История AniPlay очищена');
        back();
      } else open(item.card);
    });
  }

  // Each step is independent: an API missing in an older TV build of Lampa must not hide the others.
  function step(name, fn) { try { fn(); return true; } catch (e) { if (window.console) console.log('AniPlay: ' + name + ' failed', e); return false; } }
  function addWatchButton(body, movie) {
    // New Lampa uses .full-start-new__buttons; older TV builds still use .full-start__buttons.
    var buttons = $(body).find('.full-start-new__buttons'); if (!buttons.length) buttons = $(body).find('.full-start__buttons');
    if (!buttons.length || buttons.find('.aniplay-watch').length) return;
    $('<div class="full-start__button selector aniplay-watch"><svg viewBox="0 0 24 24" width="24" height="24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg><span>AniPlay</span></div>').on('hover:enter', function () { open(movie); }).prependTo(buttons);
    // Current Lampa lists source plugins from the hidden .buttons--container in its «Смотреть» menu.
    var sourcesBox = $(body).find('.buttons--container');
    if (sourcesBox.length && !sourcesBox.find('.aniplay-source').length) $('<div class="full-start__button selector aniplay-source"><svg><use xlink:href="#sprite-play"></use></svg><span>AniPlay</span></div>').on('hover:enter', function () { open(movie); }).appendTo(sourcesBox);
  }
  function init() {
    var ok = step('card button', function () {
      Lampa.Listener.follow('full', function (e) {
        if (e.type !== 'complite' || !e.data || !e.data.movie) return;
        var body = e.body || (e.object && e.object.activity && e.object.activity.render());
        if (body) addWatchButton(body, e.data.movie);
      });
    });
    step('settings', function () {
      Lampa.SettingsApi.addComponent({ component: 'aniplay', name: 'AniPlay', icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>' });
      Lampa.SettingsApi.addParam({ component: 'aniplay', param: { name: 'aniplay_autoplay_next', type: 'trigger', default: true }, field: { name: 'Автопереход к следующей серии', description: 'Автоматически включать следующую серию в конце эпизода' } });
      Lampa.SettingsApi.addParam({ component: 'aniplay', param: { name: 'aniplay_probe_quality', type: 'trigger', default: true }, field: { name: 'Проверять качество потоков', description: 'Показывать 4K / 1080p / 720p в списке источников' } });
      Lampa.SettingsApi.addParam({ component: 'aniplay', param: { name: 'aniplay_proxy_streams', type: 'trigger', default: true }, field: { name: 'Проксировать потоки через облако', description: 'Для старых ТВ LG webOS / Samsung (без ISRG Root X1) и привязанных к IP потоков' } });
      Lampa.SettingsApi.addParam({ component: 'aniplay', param: { name: 'aniplay_server', type: 'input', values: '', default: defaultServer, placeholder: 'https://your-service.onrender.com' }, field: { name: 'Адрес сервера AniPlay', description: 'Сервер из репозитория aniplay-lampa' } });
    });
    ok = step('context menu', function () { Lampa.Manifest.plugins = { type: 'video', version: VERSION, name: 'AniPlay', description: 'Источники, озвучки и история AniPlay для Lampa', onContextMenu: function () { return { name: 'Смотреть через AniPlay', description: 'Выбор источника, озвучки, сезона и серии' }; }, onContextLauch: open }; }) || ok;
    ok = step('side menu', function () { var button = $('<li class="menu__item selector"><div class="menu__ico"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></div><div class="menu__text">AniPlay</div></li>'); button.on('hover:enter', history); $('.menu .menu__list').eq(0).append(button); }) || ok;
    step('notice', function () { Lampa.Noty.show(ok ? ('AniPlay ' + VERSION + ' подключён') : 'AniPlay: эта версия Lampa не поддерживается'); });
  }
  if (window.appready) init(); else Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') init(); });
})();
