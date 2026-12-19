import test from 'node:test';
import assert from 'node:assert/strict';
import api from '../js/reveal-ux.js';

function setup(t, options = {}) {
  const keys = new Map([[70, () => actions.push('native fullscreen')]]);
  const listeners = [];
  const actions = [];
  const guide = { setAttribute() {} };
  const browser = {
    location: { search: '', pathname: '/talk/' },
    open: url => actions.push(url),
    Reveal: {
      addEventListener() {},
      addKeyBinding(binding, fn) { keys.set(binding.keyCode ?? binding, fn); },
      getConfig: () => ({}),
    },
  };
  const doc = {
    body: { appendChild() {} },
    createElement: () => guide,
    addEventListener(event, fn) { if (event === 'keydown') listeners.push(fn); },
    getElementById: () => ({ classList: { toggle: name => actions.push(name) } }),
    documentElement: { requestFullscreen: () => actions.push('fullscreen') },
  };
  globalThis.window = browser;
  globalThis.document = doc;
  t.after(() => { delete globalThis.window; delete globalThis.document; });

  const ux = new api.RevealUX({ wheelNavigate: false, instantHash: false, ...options });
  ux._adaptToScrollView = ux._keepScrollViewDeepLink = () => {};
  ux.init();
  function press(key) {
    keys.get(key.toUpperCase().charCodeAt(0))?.({ key });
    for (const listener of listeners) listener({ key });
  }
  return { press, actions, help: guide.innerHTML };
}

test('QR size defaults to C and leaves X alone', t => {
  const { press, actions, help } = setup(t);
  press('x');
  press('c');
  assert.deepEqual(actions, ['qr-large']);
  assert.match(help, /<kbd>C<\/kbd><span>Enlarge/);
});

test('custom shortcuts and the overview use the same keys', t => {
  const { press, actions, help } = setup(t, {
    qrToggleKey: 'C', qrSizeKey: 'q', printKey: 'W', fullscreenKey: 'e',
  });
  for (const key of ['f', 'c', 'Q', 'w', 'e']) press(key);
  assert.deepEqual(actions, ['rux-hidden', 'qr-large', '/talk/?print-pdf', 'fullscreen']);
  assert.match(help, /<kbd>C<\/kbd><span>Show/);
  assert.match(help, /<kbd>Q<\/kbd><span>Enlarge/);
  assert.match(help, /<kbd>W<\/kbd><span>Print/);
  assert.match(help, /<kbd>E<\/kbd><span>Fullscreen/);
});

test('disabled shortcuts have no actions or overview hints', t => {
  const { press, actions, help } = setup(t, {
    qrToggleKey: false, qrSizeKey: false, printKey: null, fullscreenKey: false,
  });
  for (const key of ['q', 'c', 'e', 'f']) press(key);
  assert.deepEqual(actions, []);
  assert.doesNotMatch(help, /QR code|Print|Fullscreen/);
});

test('fullscreenToggle false preserves Reveal’s native F binding', t => {
  const { press, actions, help } = setup(t, { fullscreenToggle: false });
  press('f');
  assert.deepEqual(actions, ['native fullscreen']);
  assert.doesNotMatch(help, /Fullscreen on/);
});
