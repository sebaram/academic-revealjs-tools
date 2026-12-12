import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  RevealGlass,
  discoverConfiguredUrl,
  extractSlideState,
  handleControlMessage,
  normalizeWsUrl,
} = require('../js/reveal-glass.js');

function makeSlideStub({
  title = '',
  headingTag = 'h2',
  asideNotes = [],
  asideHtml = [],
  dataNotes = null,
  fragments = 0,
  dataToc = null,
} = {}) {
  const fragList = Array.from({ length: fragments }, () => ({ closest: null }));
  const asideEls = [
    ...asideNotes.map((t) => ({ textContent: t })),
    ...asideHtml.map((html) => ({ innerHTML: html, textContent: html.replace(/<[^>]+>/g, '') })),
  ];
  const slideEl = {
    getAttribute(name) {
      if (name === 'data-notes') return dataNotes;
      if (name === 'data-toc') return dataToc;
      return null;
    },
    querySelector(sel) {
      if (sel === headingTag && title) return { textContent: title };
      if (sel === '[data-toc]' && dataToc) return { textContent: dataToc };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === headingTag && title) return [{ textContent: title }];
      if (sel === 'aside.notes') return asideEls;
      if (sel === '.fragment') return fragList;
      return [];
    },
  };
  return slideEl;
}

function makeFakeReveal(slides, { grid = null } = {}) {
  // grid is array of { h, v } coordinates matching slides; defaults to horizontal 0..n-1
  const coords = grid || slides.map((_, i) => ({ h: i, v: 0 }));
  let idx = 0;
  let overview = false;
  let paused = false;
  let frag = null;
  const listeners = new Map();

  function emit(evName) {
    const fns = listeners.get(evName) || [];
    for (const fn of fns) {
      fn({ currentSlide: slides[idx], indexh: coords[idx].h, indexv: coords[idx].v });
    }
  }

  return {
    getCurrentSlide: () => slides[idx],
    getIndices: () => ({ h: coords[idx].h, v: coords[idx].v, f: frag }),
    getSlides: () => slides,
    getTotalSlides: () => slides.length,
    getSlidePastCount: () => idx,
    isOverview: () => overview,
    isPaused: () => paused,
    getConfig: () => ({}),
    on(evName, fn) {
      if (!listeners.has(evName)) listeners.set(evName, []);
      listeners.get(evName).push(fn);
    },
    off(evName, fn) {
      const fns = listeners.get(evName) || [];
      listeners.set(evName, fns.filter((x) => x !== fn));
    },
    next() {
      if (idx + 1 < slides.length) idx += 1;
      frag = null;
      emit('slidechanged');
    },
    prev() {
      if (idx > 0) idx -= 1;
      frag = null;
      emit('slidechanged');
    },
    down() {
      const h = coords[idx].h;
      const nextV = coords.findIndex((c, i) => i > idx && c.h === h && c.v > coords[idx].v);
      if (nextV >= 0) {
        idx = nextV;
        frag = null;
        emit('slidechanged');
      }
    },
    up() {
      const h = coords[idx].h;
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (coords[i].h === h && coords[i].v < coords[idx].v) {
          idx = i;
          frag = null;
          emit('slidechanged');
          break;
        }
      }
    },
    slide(h, v = 0) {
      const match = coords.findIndex((c) => c.h === h && c.v === v);
      const target = match >= 0 ? match : coords.findIndex((c) => c.h === h);
      if (target >= 0) {
        idx = target;
        frag = null;
        emit('slidechanged');
      }
    },
    toggleOverview() {
      overview = !overview;
      emit(overview ? 'overviewshown' : 'overviewhidden');
    },
    togglePause() {
      paused = !paused;
      emit(paused ? 'paused' : 'resumed');
    },
    nextFragment() {
      frag = frag === null ? 0 : frag + 1;
      emit('fragmentshown');
    },
    prevFragment() {
      frag = (frag === null || frag <= 0) ? null : frag - 1;
      emit('fragmenthidden');
    },
    listenerCount(evName) {
      return (listeners.get(evName) || []).length;
    },
  };
}

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    if (this.onopen) this.onopen();
  }
  send(payload) {
    this.sent.push(JSON.parse(payload));
  }
  receiveServer(msg) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) });
  }
  close() {
    this.readyState = 3;
    this.closed = true;
    if (this.onclose) this.onclose();
  }
}

test('normalizeWsUrl handles query flags, alphabetic host:port, HTTP origins, and disables falsy flags', () => {
  assert.equal(normalizeWsUrl('', 'r1'), null);
  assert.equal(normalizeWsUrl('0', 'r1'), null);
  assert.equal(normalizeWsUrl('false', 'r1'), null);
  assert.equal(normalizeWsUrl('off', 'r1'), null);
  assert.equal(normalizeWsUrl('javascript:alert(1)', 'r1'), null);

  assert.equal(
    normalizeWsUrl('localhost:8000', 'r1'),
    'ws://localhost:8000/ws/external/r1'
  );
  assert.equal(
    normalizeWsUrl('1', 'rev-9', { protocol: 'https:', host: 'slides.example.org' }),
    'wss://slides.example.org/ws/external/rev-9'
  );
  assert.equal(
    normalizeWsUrl('http://127.0.0.1:8000', 'rev-2'),
    'ws://127.0.0.1:8000/ws/external/rev-2'
  );
  assert.equal(
    normalizeWsUrl('ws://localhost:8000/ws/external/custom'),
    'ws://localhost:8000/ws/external/custom'
  );
});

test('discoverConfiguredUrl respects ?glass=0 override and falls back cleanly', () => {
  const offLoc = { search: '?glass=0', protocol: 'http:', host: '127.0.0.1:8090' };
  const docWithTag = {
    querySelector: (sel) => sel === 'script[data-glass-ws]' ? { getAttribute: () => 'ws://tag:8000' } : null,
  };
  assert.equal(discoverConfiguredUrl({ clientId: 'r1' }, null, offLoc, docWithTag), null);

  const onLoc = { search: '', protocol: 'http:', host: '127.0.0.1:8090' };
  assert.equal(
    discoverConfiguredUrl({ clientId: 'r1' }, null, onLoc, docWithTag),
    'ws://tag:8000/ws/external/r1'
  );
  assert.equal(
    discoverConfiguredUrl({ clientId: 'r1' }, { getConfig: () => ({ glass: { wsUrl: 'http://hub:8000' } }) }, onLoc, null),
    'ws://hub:8000/ws/external/r1'
  );
});

test('extractSlideState parses data-notes, multi-paragraph HTML notes, next_title, and null fragment indices', () => {
  const slides = [
    makeSlideStub({
      headingTag: 'h1',
      title: 'Keynote Title',
      asideHtml: ['<p>First line &amp;lt;hook&amp;gt; &mdash; ok.</p><p>Second beat.</p>'],
      fragments: 2,
    }),
    makeSlideStub({
      headingTag: 'h2',
      title: 'Vertical Detail',
      dataNotes: 'Check condition x < y and y > z.',
    }),
  ];
  const reveal = makeFakeReveal(slides, { grid: [{ h: 0, v: 0 }, { h: 0, v: 1 }] });

  // Before any fragmentshown, f is null -> fragment_index MUST be 0 (not 1)
  const st0 = extractSlideState(reveal, null, { deckUrl: 'https://slides.example.org/talk/' });
  assert.equal(st0.slide_num, 1);
  assert.equal(st0.fragment_index, 0);
  assert.equal(st0.fragment_count, 2);
  assert.equal(st0.notes, 'First line &lt;hook&gt; — ok.\nSecond beat.');
  assert.equal(st0.next_title, 'Vertical Detail');

  reveal.nextFragment();
  assert.equal(extractSlideState(reveal).fragment_index, 1);

  reveal.down();
  const st1 = extractSlideState(reveal);
  assert.equal(st1.indexh, 0);
  assert.equal(st1.indexv, 1);
  assert.equal(st1.notes, 'Check condition x < y and y > z.');
});

test('RevealGlass sends single slide_state per slide_control, handles ping/pong, and cleans up on destroy', () => {
  FakeWebSocket.instances = [];
  const slides = [
    makeSlideStub({ headingTag: 'h1', title: 'Intro', asideNotes: ['Opening note'] }),
    makeSlideStub({ headingTag: 'h2', title: 'Method', asideNotes: ['Detail note'] }),
    makeSlideStub({ headingTag: 'h2', title: 'Sub-method', asideNotes: ['Sub note'] }),
  ];
  const reveal = makeFakeReveal(slides, { grid: [{ h: 0, v: 0 }, { h: 1, v: 0 }, { h: 1, v: 1 }] });
  const client = new RevealGlass({
    wsUrl: 'http://localhost:8000',
    clientId: 'reveal-test',
    reveal,
    reconnect: false,
    WebSocketImpl: FakeWebSocket,
  }).init().init(); // second init must not register duplicate Reveal listeners

  assert.equal(reveal.listenerCount('slidechanged'), 1);
  assert.equal(FakeWebSocket.instances[0].closed, true);
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  ws.open();
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].title, 'Intro');

  ws.receiveServer({ type: 'ping' });
  assert.equal(ws.sent[ws.sent.length - 1].type, 'pong');

  const countBeforeNext = ws.sent.length;
  ws.receiveServer({ type: 'slide_control', action: 'next' });
  assert.equal(ws.sent.length, countBeforeNext + 1, 'must send exactly one slide_state per control command');
  assert.equal(ws.sent[ws.sent.length - 1].slide_num, 2);
  assert.equal(ws.sent[ws.sent.length - 1].title, 'Method');

  ws.receiveServer({ type: 'slide_control', action: 'goto', indexh: 1, indexv: 1 });
  assert.equal(ws.sent[ws.sent.length - 1].title, 'Sub-method');
  assert.equal(ws.sent[ws.sent.length - 1].indexv, 1);

  assert.equal(handleControlMessage({ type: 'slide_control', action: 'next' }, {}), false);
  client.destroy();
  assert.equal(reveal.listenerCount('slidechanged'), 0);
  assert.equal(ws.closed, true);
});
