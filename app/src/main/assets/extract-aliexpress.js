/*
 * Rezi-Check – reading script for AliExpress.
 * Runs in the hidden WebView, like extract.js for Amazon, and stores its result in window.__RC_RESULT
 * in the same shape, so the analysis and the result screen work for both stores.
 *
 * window.__RC_OPTS = {
 *   store: 'aliexpress',
 *   phase: 'product' | 'item',
 *   productId, maxPages, lang ('de' | 'en'), aeLang ('de_DE' | 'en_US'), country ('DE', …)
 * }
 *
 * phase 'product': the page is AliExpress' public review list (feedback.aliexpress.com/pc/searchEvaluation.do,
 *   JSON). Page 1 is what the app loaded; further pages are fetched from the same address.
 * phase 'item': the product page itself, only for the product name, the shop and, for short links, the product id.
 */
(function () {
  'use strict';
  var OPTS = window.__RC_OPTS || { phase: 'product' };
  if (window.__RC_STATE === 'running') return 'already-running';
  window.__RC_STATE = 'running';
  window.__RC_RESULT = null;
  window.__RC_PROGRESS = '';

  var L = OPTS.lang === 'en'
    ? { reviews: 'Loading reviews', reading: 'Reading product page …' }
    : { reviews: 'Lade Bewertungen', reading: 'Lese Produktseite …' };
  var T0 = Date.now();

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function rand(a, b) { return Math.round(a + Math.random() * (b - a)); }
  function progress(t) { window.__RC_PROGRESS = t; }
  function clean(s) {
    return String(s == null ? '' : s)
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
      .replace(/[\u00a0\u202f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function q(root, sel) { try { return root.querySelector(sel); } catch (e) { return null; } }
  async function waitFor(cond, maxMs, grace) {
    var start = Date.now(), doneAt = 0;
    while (Date.now() - start < maxMs) {
      if (cond()) return true;
      if (document.readyState === 'complete') {
        if (!doneAt) doneAt = Date.now();
        else if (Date.now() - doneAt > grace) break;
      }
      await sleep(200);
    }
    return !!cond();
  }

  /* ---------- Security check ("punish" slider) ---------- */
  var BLOCK_RE = /unusual traffic|slide to verify|please slide|verify you are human|ungewöhnlichen datenverkehr|schieben sie|zum überprüfen schieben|captcha/i;
  function isBlocked(doc, url) {
    url = url || location.href;
    if (/punish|_____tmd_____|\/captcha/i.test(url)) return true;
    if (q(doc, '#nc_1_n1z, #nocaptcha, .nc-container, #baxia-punish, iframe[src*="punish"]')) return true;
    var body = doc.body ? clean(doc.body.textContent).slice(0, 3000) : '';
    return body.charAt(0) !== '{' && BLOCK_RE.test(body);
  }

  /* ---------- Dates: "27 Feb 2026", "26 Dez. 2025", "13 Juli 2026", "Mar 5, 2026" ---------- */
  var MON = [
    [/^(jan|jän)/, 1], [/^feb/, 2], [/^(mar|mär|maer)/, 3], [/^apr/, 4], [/^(may|mai)/, 5], [/^jun/, 6],
    [/^jul/, 7], [/^aug/, 8], [/^sep/, 9], [/^(oct|okt)/, 10], [/^nov/, 11], [/^(dec|dez)/, 12]
  ];
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function parseDate(s) {
    var t = clean(s).toLowerCase();
    if (!t) return null;
    var m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return m[1] + '-' + pad(+m[2]) + '-' + pad(+m[3]);
    m = t.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/);
    if (m) return m[3] + '-' + pad(+m[2]) + '-' + pad(+m[1]);
    var toks = t.match(/\d+|[a-zäöüé]+/g) || [];
    var y = null, mo = null, d = null;
    toks.forEach(function (k) {
      if (/^\d{4}$/.test(k)) { y = +k; return; }
      if (/^\d{1,2}$/.test(k)) { if (d === null && +k >= 1 && +k <= 31) d = +k; return; }
      if (mo === null) for (var i = 0; i < MON.length; i++) if (MON[i][0].test(k)) { mo = MON[i][1]; break; }
    });
    if (!y || !mo || !d) return null;
    return y + '-' + pad(mo) + '-' + pad(d);
  }

  /* ---------- Review list (JSON) ---------- */
  function listUrl(page) {
    var u = new URL(location.href);
    if (!/searchEvaluation/i.test(u.pathname)) {
      u = new URL('https://feedback.aliexpress.com/pc/searchEvaluation.do');
      u.searchParams.set('productId', String(OPTS.productId || ''));
      u.searchParams.set('lang', OPTS.aeLang || 'en_US');
      u.searchParams.set('country', OPTS.country || 'DE');
      u.searchParams.set('filter', 'all');
      u.searchParams.set('sort', 'complex_default');
    }
    u.searchParams.set('page', String(page));
    u.searchParams.set('pageSize', '50');
    return u.href;
  }

  function jsonFromDom() {
    var pre = q(document, 'pre');
    var txt = pre ? pre.textContent : (document.body ? document.body.textContent : '');
    var a = txt.indexOf('{'), b = txt.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(txt.slice(a, b + 1)); } catch (e) { return null; }
  }
  async function fetchJson(url) {
    var res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json, text/plain, */*' } });
    var txt = await res.text();
    try { return { json: JSON.parse(txt) }; } catch (e) {
      var d = new DOMParser().parseFromString(txt, 'text/html');
      return { json: null, blocked: isBlocked(d, res.url), status: res.status, head: txt.slice(0, 300) };
    }
  }

  /* A buyer's later addition ("additional feedback"): AliExpress names the fields differently over time,
     so every text field whose name says "add" or "append" counts, the translation preferred. */
  function followUpOf(r) {
    var text = '', orig = '';
    Object.keys(r).forEach(function (k) {
      if (!/add|append|follow/i.test(k) || /days|date|time|images?|thumb|pic|count|num/i.test(k)) return;
      var v = r[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        var inner = v.content || v.feedback || v.translation || v.buyerFeedback || v.text || '';
        v = typeof inner === 'string' ? inner : '';
      }
      if (typeof v !== 'string' || !clean(v)) return;
      if (/transl/i.test(k)) text = clean(v); else if (!orig) orig = clean(v);
    });
    var t = text || orig;
    if (!t) return null;
    var days = parseInt(r.buyerAddFbDays, 10);
    return { text: t.slice(0, 2000), days: isNaN(days) ? null : days };
  }

  function parseReview(r) {
    if (!r || typeof r !== 'object') return null;
    var ev = parseInt(r.buyerEval, 10);
    var stars = isNaN(ev) ? null : Math.max(1, Math.min(5, Math.round(ev / 20)));
    var orig = clean(r.buyerFeedback);
    var trans = clean(r.buyerTranslationFeedback);
    var body = trans || orig;
    var id = String(r.evaluationIdStr || r.evaluationId || '') ||
      ('A' + (r.buyerName || '') + (r.evalDate || '') + body.slice(0, 40));
    var imgs = Array.isArray(r.images) ? r.images.length : 0;
    return {
      id: 'AE' + id,
      stars: stars,
      title: '',
      body: body.slice(0, 4000),
      original: trans && orig && trans !== orig ? orig.slice(0, 600) : '',
      dateRaw: clean(r.evalDate),
      date: parseDate(r.evalDate),
      country: clean(r.buyerCountry).toUpperCase(),
      verified: null,                      // AliExpress: only buyers can review, so there is no badge
      vine: false,
      helpful: parseInt(r.upVoteCount, 10) || 0,
      variant: clean(r.skuInfo).slice(0, 160),
      images: imgs,
      video: false,
      name: clean(r.buyerName).slice(0, 80),
      profile: '',
      followUp: followUpOf(r),
      aigc: r.aigc === true,
      anonymous: r.anonymous === true
    };
  }

  function statOf(data) {
    var s = data && data.productEvaluationStatistic;
    if (!s) return { avg: null, total: null, histogram: null };
    var keys = { 5: 'five', 4: 'four', 3: 'three', 2: 'two', 1: 'one' };
    var nums = {}, total = 0;
    for (var k = 1; k <= 5; k++) { nums[k] = parseInt(s[keys[k] + 'StarNum'], 10) || 0; total += nums[k]; }
    var h = null;
    if (total > 0) {
      h = {}; var sum = 0;
      for (k = 1; k <= 5; k++) {
        var rate = parseFloat(s[keys[k] + 'StarRate']);
        h[k] = Math.round(isNaN(rate) ? 100 * nums[k] / total : rate);
        sum += h[k];
      }
      h.sum = sum;
    }
    var avg = parseFloat(s.evarageStar != null ? s.evarageStar : s.averageStar);
    var t = parseInt(s.totalNum, 10);
    return { avg: isNaN(avg) ? null : avg, total: isNaN(t) ? total || null : t, histogram: h };
  }

  function diag(extra) {
    var d = { url: location.href, title: document.title, ua: navigator.userAgent };
    for (var k in extra) d[k] = extra[k];
    return d;
  }

  async function productPhase() {
    progress(L.reviews + ' …');
    await waitFor(function () { return jsonFromDom() !== null || isBlocked(document); }, 15000, 1500);
    if (isBlocked(document)) return { phase: 'product', blocks: { captcha: true }, diag: diag({ blocked: true }) };

    var first = jsonFromDom();
    if (!first || !first.data) {
      var f = await fetchJson(listUrl(1));
      if (f.blocked) return { phase: 'product', blocks: { captcha: true }, diag: diag({ blocked: true }) };
      first = f.json;
    }
    if (!first || !first.data) {
      return { phase: 'product', blocks: { notProduct: true }, diag: diag({ head: (document.body ? document.body.textContent : '').slice(0, 300) }) };
    }
    var data = first.data;
    var stat = statOf(data);
    var listTotal = parseInt(data.totalNum, 10) || 0;
    var totalPages = parseInt(data.totalPage, 10) || 1;
    var maxPages = Math.max(1, OPTS.maxPages || 2);

    var seen = {}, list = [], blocks = {};
    function take(arr) {
      var n = 0;
      (arr || []).forEach(function (raw) {
        var r = null;
        try { r = parseReview(raw); } catch (e) { r = null; }
        if (r && !seen[r.id]) { seen[r.id] = 1; list.push(r); n++; }
      });
      return n;
    }
    take(data.evaViewList);
    var pages = 1;
    for (var p = 2; p <= Math.min(totalPages, maxPages); p++) {
      await sleep(rand(700, 1400));
      progress(L.reviews + ' (' + list.length + ') …');
      var res;
      try { res = await fetchJson(listUrl(p)); } catch (e) { blocks.limited = true; break; }
      if (!res.json || !res.json.data) { blocks.limited = true; break; }
      if (take(res.json.data.evaViewList) === 0) break;
      pages++;
    }

    // The list is in AliExpress' own order, not by date. When it covers most of the reviews,
    // the newest 30 of them are the newest reviews of the product.
    var recentIds = [];
    if (list.length >= 15 && listTotal > 0 && list.length >= 0.6 * listTotal) {
      recentIds = list.filter(function (r) { return r.date; })
        .sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; })
        .slice(0, 30).map(function (r) { return r.id; });
    }

    var pid = String(OPTS.productId || new URL(location.href).searchParams.get('productId') || '');
    return {
      phase: 'product',
      ok: true,
      blocks: blocks,
      product: {
        store: 'aliexpress',
        url: 'https://www.aliexpress.com/item/' + pid + '.html',
        origin: 'https://www.aliexpress.com',
        domain: 'aliexpress.com',
        id: pid,
        asin: '',
        title: OPTS.title || '',
        brand: OPTS.shop || '',
        seller: '',
        avg: stat.avg,
        total: stat.total,
        histogram: stat.histogram,
        listTotal: listTotal,
        bought: null,
        firstAvailable: null,
        hasVariations: list.some(function (r) { return r.variant; })
      },
      reviews: list,
      recentIds: recentIds,
      pages: pages,
      diag: diag({ pages: pages, totalPages: totalPages, listTotal: listTotal, reviews: list.length })
    };
  }

  /* ---------- Product page: name, shop, and the id behind a short link ---------- */
  function idFrom(s) {
    s = String(s || '');
    try { s = decodeURIComponent(s); } catch (e) { /* keep as is */ }
    var m = s.match(/\/(?:item|i)\/(\d{6,})\.html/i) || s.match(/[?&](?:productId|itemId|item_id)=(\d{6,})/i);
    return m ? m[1] : '';
  }
  function meta(name) {
    var el = q(document, 'meta[property="' + name + '"], meta[name="' + name + '"]');
    return el ? clean(el.getAttribute('content')) : '';
  }
  function runParam(path) {
    try {
      var o = window.runParams && window.runParams.data;
      path.split('.').forEach(function (k) { o = o ? o[k] : undefined; });
      return typeof o === 'string' ? clean(o) : '';
    } catch (e) { return ''; }
  }
  function cleanTitle(t) {
    return clean(t).replace(/\s*[-–|]\s*AliExpress(\s*\d+)?\s*$/i, '').replace(/^AliExpress\s*[-–|:]\s*/i, '');
  }
  function titleNow() {
    var h1 = q(document, 'h1[data-pl="product-title"], [data-pl="product-title"], h1[class*="title--wrap"], .product-title-text, h1');
    return cleanTitle((h1 && h1.textContent) || runParam('productInfoComponent.subject') || runParam('titleModule.subject') ||
      meta('og:title') || '');
  }
  function shopNow() {
    var el = q(document, '[data-pl="store-name"], a[class*="storeName"], [class*="store-detail--storeName"], [class*="store-info--name"], .shop-name a, .store-name');
    return clean((el && el.textContent) || runParam('storeModule.storeName') || runParam('sellerComponent.storeName')).slice(0, 80);
  }

  async function itemPhase() {
    progress(L.reading);
    await waitFor(function () {
      if (isBlocked(document)) return true;
      var t = titleNow();
      return !!t && t.length > 8 && !/^aliexpress$/i.test(t);
    }, 15000, 3000);
    if (isBlocked(document)) return { phase: 'item', blocks: { captcha: true }, diag: diag({ blocked: true }) };
    var canon = q(document, 'link[rel="canonical"]');
    var pid = idFrom(location.href) || idFrom(canon && canon.getAttribute('href')) || idFrom(meta('og:url')) ||
      String(runParam('productInfoComponent.id') || runParam('productInfoComponent.idStr') || '');
    var title = titleNow();
    if (!title || /^aliexpress$/i.test(title)) title = cleanTitle(document.title);
    return {
      phase: 'item',
      ok: !!pid,
      blocks: pid ? {} : { notProduct: true },
      product: { store: 'aliexpress', productId: pid, title: title.slice(0, 300), shop: shopNow(), url: location.href },
      diag: diag({ productId: pid })
    };
  }

  (async function () {
    try {
      var res = OPTS.phase === 'item' ? await itemPhase() : await productPhase();
      if (res) res.ms = Date.now() - T0;
      window.__RC_RESULT = res;
    } catch (e) {
      window.__RC_RESULT = { phase: OPTS.phase, error: String((e && (e.stack || e.message)) || e), diag: diag({}) };
    } finally {
      window.__RC_STATE = 'done';
    }
  })();
  return 'started';
})();
