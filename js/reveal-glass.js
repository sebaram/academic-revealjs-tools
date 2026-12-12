/* reveal-glass.js — bidirectional smartglasses presenter-note mirror & watch
   slide-control bridge for Reveal.js. Zero dependencies. Works with
   smartglasses-ai (/ws/external/reveal-<id>), or fails silently when offline.

   Activation options (in priority order):
     1. new window.RevealGlass.RevealGlass({ wsUrl: "ws://..." }).init()
     2. URL query parameter: ?glass=ws://127.0.0.1:8000 (or ?glass=1 for same-host; ?glass=0 disables)
     3. Script attribute: <script src=".../reveal-glass.js" data-glass-ws="ws://...">
     4. Reveal config: Reveal.initialize({ glass: { wsUrl: "ws://..." } })
*/
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.RevealGlass = api;
  }
})(this, function () {
  'use strict';

  const VALID_CONTROL_ACTIONS = new Set([
    'next', 'prev', 'up', 'down', 'goto', 'first',
    'overview', 'blackout', 'fragment_next', 'fragment_prev',
  ]);

  const REVEAL_EVENTS = [
    'ready',
    'slidechanged',
    'fragmentshown',
    'fragmenthidden',
    'overviewshown',
    'overviewhidden',
    'paused',
    'resumed',
  ];

  const DISABLED_VALUES = new Set(['0', 'false', 'off', 'null', 'no']);
  const AUTO_VALUES = new Set(['1', 'true', 'auto']);

  // Captured synchronously while this <script> is executing.
  const CURRENT_SCRIPT_WS = (typeof document !== 'undefined' && document.currentScript)
    ? document.currentScript.getAttribute('data-glass-ws')
    : null;

  function makeClientId() {
    return 'reveal-' + Math.random().toString(36).slice(2, 8);
  }

  function isDisabledFlag(raw) {
    return raw !== undefined && raw !== null && DISABLED_VALUES.has(String(raw).trim().toLowerCase());
  }

  /**
   * Normalize a ?glass=... / data-glass-ws value into a WebSocket URL targeting
   * /ws/external/<clientId>, or return null for empty/disabled/unsafe values.
   */
  function normalizeWsUrl(raw, clientId, locationObj) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    const low = trimmed.toLowerCase();
    if (DISABLED_VALUES.has(low)) return null;

    const cid = clientId || 'reveal-1';
    const loc = locationObj || (typeof location !== 'undefined' ? location : null);

    if (AUTO_VALUES.has(low)) {
      const proto = (loc && loc.protocol === 'https:') ? 'wss:' : 'ws:';
      const host = (loc && loc.host) ? loc.host : '127.0.0.1:8000';
      return proto + '//' + host + '/ws/external/' + encodeURIComponent(cid);
    }

    let candidate = trimmed;
    const hasSchemeWithSlashes = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate);
    const bareHostPort = /^[a-zA-Z0-9.-]+:\d+(?:[/?#]|$)/.test(candidate);
    const anyScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate);

    if (bareHostPort) {
      candidate = 'ws://' + candidate;
    } else if (!hasSchemeWithSlashes && !anyScheme) {
      if (candidate.startsWith('//')) {
        candidate = ((loc && loc.protocol === 'https:') ? 'wss:' : 'ws:') + candidate;
      } else {
        candidate = 'ws://' + candidate;
      }
    }

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch (_err) {
      return null;
    }

    if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    else if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;

    if (!parsed.hostname) return null;
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/ws/external/' + encodeURIComponent(cid);
    }
    return parsed.toString();
  }

  function cleanText(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(function (line) { return line.replace(/[ \t]+/g, ' ').trim(); })
      .filter(function (line, idx, arr) { return line !== '' || (idx > 0 && arr[idx - 1] !== ''); })
      .join('\n')
      .trim();
  }

  function decodeHtmlAndStripTags(htmlOrText) {
    const s = String(htmlOrText || '');
    if (s.indexOf('<') === -1 && s.indexOf('&') === -1) return cleanText(s);
    const withBreaks = s
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\/\s*(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n')
      .replace(/<[^>]+>/g, '');
    const decoded = withBreaks
      .replace(/&nbsp;/gi, ' ')
      .replace(/&mdash;/gi, '—')
      .replace(/&ndash;/gi, '–')
      .replace(/&hellip;/gi, '…')
      .replace(/&ldquo;/gi, '“')
      .replace(/&rdquo;/gi, '”')
      .replace(/&#(\d+);/g, function (_m, n) {
        const cp = Number(n);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : _m;
      })
      .replace(/&#x([0-9a-fA-F]+);/g, function (_m, h) {
        const cp = parseInt(h, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : _m;
      })
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&amp;/gi, '&');
    return cleanText(decoded);
  }

  function readNodeTextPreserveBreaks(node) {
    if (!node) return '';
    if (typeof node.innerHTML === 'string' && node.innerHTML.indexOf('<') !== -1) {
      return decodeHtmlAndStripTags(node.innerHTML);
    }
    const raw = node.innerText !== undefined ? node.innerText : node.textContent;
    return cleanText(raw);
  }

  function belongsToSlide(node, slideEl) {
    if (!node || !slideEl || typeof node.closest !== 'function') return true;
    if (node.closest('aside.notes')) return false;
    const owner = node.closest('section');
    return !owner || owner === slideEl;
  }

  function extractTitle(slideEl, slideNum) {
    if (!slideEl || typeof slideEl.querySelector !== 'function') {
      return slideNum ? ('Slide ' + slideNum) : '';
    }
    const selectors = ['h1', 'h2', 'h3', '[data-toc]', '.title'];
    for (let i = 0; i < selectors.length; i += 1) {
      const candidates = typeof slideEl.querySelectorAll === 'function'
        ? slideEl.querySelectorAll(selectors[i])
        : [slideEl.querySelector(selectors[i])];
      for (let j = 0; j < candidates.length; j += 1) {
        const el = candidates[j];
        if (el && belongsToSlide(el, slideEl) && el.textContent && el.textContent.trim()) {
          return el.textContent.replace(/\s+/g, ' ').trim();
        }
      }
    }
    if (typeof slideEl.getAttribute === 'function') {
      const toc = slideEl.getAttribute('data-toc');
      if (toc && toc.trim()) return toc.trim();
    }
    return slideNum ? ('Slide ' + slideNum) : '';
  }

  function extractNotes(slideEl, revealApi) {
    if (slideEl) {
      if (typeof slideEl.getAttribute === 'function') {
        const attrNotes = slideEl.getAttribute('data-notes');
        if (attrNotes && attrNotes.trim()) return cleanText(attrNotes);
      }
      if (typeof slideEl.querySelectorAll === 'function') {
        const asides = slideEl.querySelectorAll('aside.notes');
        if (asides && asides.length) {
          const parts = [];
          for (let i = 0; i < asides.length; i += 1) {
            const node = asides[i];
            if (typeof node.closest === 'function') {
              const owner = node.closest('section');
              if (owner && owner !== slideEl) continue;
            }
            const txt = readNodeTextPreserveBreaks(node);
            if (txt) parts.push(txt);
          }
          if (parts.length) return parts.join('\n');
        }
      }
    }
    if (revealApi && typeof revealApi.getSlideNotes === 'function') {
      try {
        const fromApi = revealApi.getSlideNotes(slideEl);
        if (fromApi) return decodeHtmlAndStripTags(fromApi);
      } catch (_err) { /* ignore pre-init or missing slide */ }
    }
    return '';
  }

  function safeCall(api, methodName, arg) {
    if (!api || typeof api[methodName] !== 'function') return undefined;
    try {
      return arg !== undefined ? api[methodName](arg) : api[methodName]();
    } catch (_err) {
      return undefined;
    }
  }

  function parseNonNegIntOrDefault(val, fallback) {
    if (val === undefined || val === null || val === '' || typeof val === 'boolean') return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
  }

  function extractSlideState(revealApi, explicitSlide, opts) {
    const api = revealApi || {};
    const slideEl = explicitSlide || safeCall(api, 'getCurrentSlide') || null;
    const indices = safeCall(api, 'getIndices') || {};
    const indexh = parseNonNegIntOrDefault(indices.h, 0);
    const indexv = parseNonNegIntOrDefault(indices.v, 0);

    const rawSlides = safeCall(api, 'getSlides');
    const allSlides = rawSlides ? Array.prototype.slice.call(rawSlides) : [];
    const totalFromApi = Number(safeCall(api, 'getTotalSlides'));
    const slideTotal = Number.isFinite(totalFromApi) && totalFromApi > 0
      ? Math.trunc(totalFromApi)
      : allSlides.length;

    let slideNum = indexh + 1;
    const pastRaw = Number(safeCall(api, 'getSlidePastCount', slideEl));
    if (Number.isFinite(pastRaw) && pastRaw >= 0) {
      slideNum = Math.trunc(pastRaw) + 1;
    } else if (allSlides.length && slideEl) {
      const idx = allSlides.indexOf(slideEl);
      if (idx >= 0) slideNum = idx + 1;
    }

    const title = extractTitle(slideEl, slideNum);
    const notes = extractNotes(slideEl, api);

    let nextTitle = '';
    if (allSlides.length && slideEl) {
      const curIdx = allSlides.indexOf(slideEl);
      if (curIdx >= 0 && curIdx + 1 < allSlides.length) {
        nextTitle = extractTitle(allSlides[curIdx + 1], curIdx + 2);
      }
    }

    let fragmentCount = 0;
    if (slideEl && typeof slideEl.querySelectorAll === 'function') {
      const fragEls = slideEl.querySelectorAll('.fragment');
      for (let i = 0; i < fragEls.length; i += 1) {
        if (belongsToSlide(fragEls[i], slideEl)) fragmentCount += 1;
      }
    }

    let fragmentIndex = 0;
    if (indices.f !== undefined && indices.f !== null && indices.f !== '' && typeof indices.f !== 'boolean') {
      const fNum = Number(indices.f);
      if (Number.isFinite(fNum) && fNum >= 0) fragmentIndex = Math.trunc(fNum) + 1;
    }

    const overview = Boolean(safeCall(api, 'isOverview'));
    const blackout = Boolean(safeCall(api, 'isPaused'));
    const deckUrl = (opts && opts.deckUrl)
      || (typeof location !== 'undefined' && location.href ? location.href.split('#')[0] : '');

    return {
      type: 'slide_state',
      indexh: indexh,
      indexv: indexv,
      slide_num: slideNum,
      slide_total: slideTotal,
      title: title,
      notes: notes,
      next_title: nextTitle,
      overview: overview,
      blackout: blackout,
      fragment_index: fragmentIndex,
      fragment_count: fragmentCount,
      deck_url: deckUrl,
    };
  }

  function handleControlMessage(msg, revealApi) {
    if (!msg || typeof msg !== 'object' || msg.type !== 'slide_control') return false;
    const api = revealApi;
    if (!api) return false;
    const action = String(msg.action || '').trim().toLowerCase();
    if (!VALID_CONTROL_ACTIONS.has(action)) return false;

    switch (action) {
      case 'next':
        if (typeof api.next !== 'function') return false;
        api.next();
        return true;
      case 'prev':
        if (typeof api.prev !== 'function') return false;
        api.prev();
        return true;
      case 'up':
        if (typeof api.up !== 'function') return false;
        api.up();
        return true;
      case 'down':
        if (typeof api.down !== 'function') return false;
        api.down();
        return true;
      case 'first':
        if (typeof api.slide !== 'function') return false;
        api.slide(0, 0);
        return true;
      case 'goto': {
        if (typeof api.slide !== 'function') return false;
        const h = parseNonNegIntOrDefault(msg.indexh, 0);
        const v = parseNonNegIntOrDefault(msg.indexv, 0);
        api.slide(h, v);
        return true;
      }
      case 'overview':
        if (typeof api.toggleOverview !== 'function') return false;
        api.toggleOverview();
        return true;
      case 'blackout':
        if (typeof api.togglePause !== 'function') return false;
        api.togglePause();
        return true;
      case 'fragment_next':
        if (typeof api.nextFragment === 'function') { api.nextFragment(); return true; }
        if (typeof api.next === 'function') { api.next(); return true; }
        return false;
      case 'fragment_prev':
        if (typeof api.prevFragment === 'function') { api.prevFragment(); return true; }
        if (typeof api.prev === 'function') { api.prev(); return true; }
        return false;
      default:
        return false;
    }
  }

  function discoverConfiguredUrl(opts, revealApi, locationObj, docObj) {
    const loc = locationObj || (typeof location !== 'undefined' ? location : null);
    const doc = docObj || (typeof document !== 'undefined' ? document : null);
    const clientId = (opts && opts.clientId) || makeClientId();

    if (opts && opts.wsUrl !== undefined && opts.wsUrl !== null) {
      return normalizeWsUrl(opts.wsUrl, clientId, loc);
    }
    if (loc && loc.search) {
      try {
        const params = new URLSearchParams(loc.search);
        if (params.has('glass')) {
          const q = params.get('glass');
          if (isDisabledFlag(q)) return null;
          if (q === '' || AUTO_VALUES.has(String(q).trim().toLowerCase())) {
            return normalizeWsUrl('1', clientId, loc);
          }
          return normalizeWsUrl(q, clientId, loc);
        }
      } catch (_err) { /* ignore */ }
    }
    if (CURRENT_SCRIPT_WS !== null) {
      if (isDisabledFlag(CURRENT_SCRIPT_WS)) return null;
      return normalizeWsUrl(CURRENT_SCRIPT_WS, clientId, loc);
    }
    if (doc && typeof doc.querySelector === 'function') {
      const tag = doc.querySelector('script[data-glass-ws]');
      if (tag) {
        const attr = tag.getAttribute('data-glass-ws');
        if (isDisabledFlag(attr)) return null;
        if (attr) return normalizeWsUrl(attr, clientId, loc);
      }
    }
    const cfg = safeCall(revealApi, 'getConfig');
    if (cfg && cfg.glass) {
      const raw = typeof cfg.glass === 'string' ? cfg.glass : cfg.glass.wsUrl;
      if (isDisabledFlag(raw)) return null;
      if (raw) return normalizeWsUrl(raw, clientId, loc);
    }
    return null;
  }

  function RevealGlass(options) {
    this.opts = Object.assign({
      wsUrl: null,
      clientId: makeClientId(),
      reveal: null,
      autoConnect: true,
      reconnect: true,
      minRetryMs: 1000,
      maxRetryMs: 15000,
      WebSocketImpl: null,
      deckUrl: null,
      location: null,
      document: null,
      onState: null,
      onControl: null,
      onStatus: null,
    }, options || {});

    this._ws = null;
    this._retryTimer = null;
    this._retryAttempt = 0;
    this._destroyed = false;
    this._activeWsUrl = null;
    this._boundListeners = [];
    this._revealApi = null;
    this._stateCounter = 0;
  }

  RevealGlass.prototype._getReveal = function () {
    if (this.opts.reveal) return this.opts.reveal;
    if (typeof window !== 'undefined' && window.Reveal) return window.Reveal;
    return null;
  };

  RevealGlass.prototype._getWsCtor = function () {
    if (this.opts.WebSocketImpl) return this.opts.WebSocketImpl;
    if (typeof WebSocket !== 'undefined') return WebSocket;
    return null;
  };

  RevealGlass.prototype.init = function () {
    this._unbindRevealEvents();
    this._destroyed = false;
    const revealApi = this._getReveal();
    this._revealApi = revealApi;
    if (revealApi) {
      this._bindRevealEvents(revealApi);
    }
    const url = discoverConfiguredUrl(this.opts, revealApi, this.opts.location, this.opts.document);
    if (url && this.opts.autoConnect) {
      this.connect(url);
    }
    return this;
  };

  RevealGlass.prototype._bindRevealEvents = function (revealApi) {
    const self = this;
    const onFn = revealApi.on || revealApi.addEventListener;
    if (typeof onFn !== 'function') return;

    REVEAL_EVENTS.forEach(function (evName) {
      const handler = function (ev) {
        const slideEl = ev && ev.currentSlide ? ev.currentSlide : null;
        self.sendCurrentState(slideEl);
      };
      try {
        onFn.call(revealApi, evName, handler);
        self._boundListeners.push({ evName: evName, handler: handler });
      } catch (_err) {
        // Ignore if Reveal DOM wrapper is not yet initialized; ready/load retry handles it.
      }
    });
  };

  RevealGlass.prototype._unbindRevealEvents = function () {
    const revealApi = this._revealApi;
    if (revealApi && this._boundListeners.length) {
      const offFn = revealApi.off || revealApi.removeEventListener;
      if (typeof offFn === 'function') {
        this._boundListeners.forEach(function (entry) {
          try { offFn.call(revealApi, entry.evName, entry.handler); } catch (_e) {}
        });
      }
    }
    this._boundListeners = [];
  };

  RevealGlass.prototype._notifyStatus = function (status, detail) {
    if (typeof this.opts.onStatus === 'function') {
      try { this.opts.onStatus(status, detail); } catch (_err) { /* ignore */ }
    }
  };

  RevealGlass.prototype.connect = function (rawUrl) {
    if (this._destroyed) return false;
    const loc = this.opts.location || (typeof location !== 'undefined' ? location : null);
    const url = normalizeWsUrl(rawUrl, this.opts.clientId, loc);
    if (!url) return false;
    const WsCtor = this._getWsCtor();
    if (!WsCtor) return false;

    this._clearRetry();
    this._closeSocket();
    this._activeWsUrl = url;

    let ws;
    try {
      ws = new WsCtor(url);
    } catch (_err) {
      this._scheduleReconnect();
      return false;
    }

    this._ws = ws;
    const self = this;

    ws.onopen = function () {
      if (self._ws !== ws || self._destroyed) return;
      self._retryAttempt = 0;
      self._notifyStatus('connected', url);
      if (self._ws !== ws || self._destroyed) return;
      self.sendCurrentState();
    };

    ws.onmessage = function (ev) {
      if (self._ws !== ws || self._destroyed) return;
      let msg;
      try {
        msg = JSON.parse(ev && ev.data ? ev.data : '{}');
      } catch (_err) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ping') {
        self._sendJson({ type: 'pong' });
        return;
      }
      if (msg.type === 'slide_control') {
        const revealApi = self._getReveal();
        const beforeCount = self._stateCounter;
        const applied = handleControlMessage(msg, revealApi);
        if (typeof self.opts.onControl === 'function') {
          try { self.opts.onControl(msg, applied); } catch (_err) { /* ignore */ }
        }
        if (applied && !self._destroyed && self._stateCounter === beforeCount) {
          self.sendCurrentState();
        }
      }
    };

    ws.onerror = function () {
      if (self._ws !== ws || self._destroyed) return;
      self._notifyStatus('error', url);
    };

    ws.onclose = function () {
      if (self._ws !== ws) return;
      self._ws = null;
      if (!self._destroyed) {
        self._notifyStatus('disconnected', url);
        self._scheduleReconnect();
      }
    };

    return true;
  };

  RevealGlass.prototype._sendJson = function (obj) {
    if (!this._ws || this._ws.readyState !== 1) return false;
    try {
      this._ws.send(JSON.stringify(obj));
      return true;
    } catch (_err) {
      return false;
    }
  };

  RevealGlass.prototype.sendCurrentState = function (explicitSlide) {
    if (this._destroyed) return null;
    this._stateCounter += 1;
    const revealApi = this._getReveal();
    const state = extractSlideState(revealApi, explicitSlide, { deckUrl: this.opts.deckUrl });
    if (typeof this.opts.onState === 'function') {
      try { this.opts.onState(state); } catch (_err) { /* ignore */ }
    }
    this._sendJson(state);
    return state;
  };

  RevealGlass.prototype._clearRetry = function () {
    if (this._retryTimer !== null) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
  };

  RevealGlass.prototype._scheduleReconnect = function () {
    if (this._destroyed || !this.opts.reconnect || !this._activeWsUrl) return;
    if (this._retryTimer !== null) return;
    const self = this;
    const delay = Math.min(
      this.opts.maxRetryMs,
      Math.round(this.opts.minRetryMs * Math.pow(1.5, this._retryAttempt))
    );
    this._retryAttempt += 1;
    this._retryTimer = setTimeout(function () {
      self._retryTimer = null;
      if (!self._destroyed && self._activeWsUrl) {
        self.connect(self._activeWsUrl);
      }
    }, delay);
  };

  RevealGlass.prototype._closeSocket = function () {
    if (!this._ws) return;
    const old = this._ws;
    this._ws = null;
    try { old.onopen = null; old.onmessage = null; old.onerror = null; old.onclose = null; } catch (_e) {}
    try { old.close(); } catch (_e) {}
  };

  RevealGlass.prototype.destroy = function () {
    this._destroyed = true;
    this._clearRetry();
    this._closeSocket();
    this._unbindRevealEvents();
  };

  function connect(wsUrl, options) {
    const instance = new RevealGlass(Object.assign({}, options || {}, { wsUrl: wsUrl, autoConnect: true }));
    instance.init();
    return instance;
  }

  // Browser auto-activation when configured via ?glass=..., script[data-glass-ws],
  // or Reveal.getConfig().glass. Retries on window load if Reveal was initialized late.
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const bootIfConfigured = function () {
      const existing = window.__revealGlassAutoInstance;
      const revealApi = window.Reveal || null;
      if (existing) {
        if (revealApi && !existing._boundListeners.length) {
          existing._revealApi = revealApi;
          existing._bindRevealEvents(revealApi);
          existing.sendCurrentState();
        }
        return;
      }
      const url = discoverConfiguredUrl(null, revealApi, window.location, document);
      if (url) {
        window.__revealGlassAutoInstance = new RevealGlass().init();
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootIfConfigured);
    } else {
      bootIfConfigured();
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('load', bootIfConfigured);
    }
  }

  return {
    RevealGlass: RevealGlass,
    connect: connect,
    extractSlideState: extractSlideState,
    handleControlMessage: handleControlMessage,
    normalizeWsUrl: normalizeWsUrl,
    discoverConfiguredUrl: discoverConfiguredUrl,
  };
});
