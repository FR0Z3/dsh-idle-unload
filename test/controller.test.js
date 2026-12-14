import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Exercise the shipped, build-free loader artifact. The test-only probe captures the
// controller behind the slots without rendering React or interacting with a real page.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const anchor = 'const runtime = install(ctx);';
assert.equal(source.split(anchor).length, 2);
const script = new vm.Script(source.replace(anchor, `${anchor} Object.assign(probe, { runtime, readPreview, requestPreview });`));
const prefix = 'dsh-idle-unload:';
const panelId = prefix + 'sleep';

function store(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { value = next; for (const fn of listeners) fn(); },
    patch(diff) { this.set({ ...value, ...diff }); },
    size: () => listeners.size,
  };
}
function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}
function fixture({ action, initiallyHidden = true, sessionStorage = storage(), minutes = '0.1' } = {}) {
  let now = 0;
  const probe = {}, disposers = [], slots = new Map(), changes = [], reads = [], navigations = [];
  const timers = new Map();
  let seq = 0, reloads = 0, obstructed = false, factory, dictionaries;
  const localStorage = storage();
  if (minutes) localStorage.setItem(prefix + 'minutes', minutes);
  if (action) localStorage.setItem(prefix + 'mode', action);
  const schedule = (callback, ms, repeat) => {
    const key = ++seq;
    timers.set(key, { callback, at: now + ms, repeat });
    return key;
  };
  const advance = ms => {
    const until = now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      now = timer.at;
      if (timer.repeat) timer.at += timer.repeat;
      else timers.delete(id);
      timer.callback();
    }
    now = until;
  };
  const win = Object.assign(new EventTarget(), {
    __ModuleLoader__: { load(entry) { assert.equal(entry.id, 'dsh-idle-unload'); factory = entry.factory; } },
    localStorage, sessionStorage,
    setInterval: (fn, ms) => schedule(fn, ms, ms), setTimeout: (fn, ms) => schedule(fn, ms, 0),
    clearInterval: key => timers.delete(key), clearTimeout: key => timers.delete(key),
    location: { reload: () => { reloads++; } },
  });
  win.addEventListener(prefix + 'change', e => changes.push(e.detail));
  const doc = Object.assign(new EventTarget(), {
    visibilityState: initiallyHidden ? 'hidden' : 'visible', querySelector: () => obstructed ? {} : null,
  });
  const inbox = store({ 'next-turn': [], 'next-step': [] });
  const session = store({ sessionId: 'a', removed: false, openState: 'open', historyLoadStatus: 'idle', loadingOlder: false,
    promptError: null, running: false, awaitingFirstTurn: false, pendingSubmissions: [] });
  session.projections = { faceOf(key) { assert.equal(key, 'inbox'); return inbox; } };
  const input = store({ phase: 'plain', draft: 'secret draft', attachmentIds: [], queue: [] });
  const scope = { get(name) {
    assert.equal(name, 'conversation');
    return { input: { for(s) { assert.equal(s, scope); return { state: input }; } } };
  } };
  const binding = { ctx: scope, session };
  const byId = {
    a: { id: 'a', running: false, retainedBy: { mainView: 1 } },
    b: { id: 'b', running: false, retainedBy: {} },
  };
  const list = store({ phase: 'ready', ids: ['a', 'b'], byId, projectionsBySession: {} });
  const statuses = store(new Map([['a', { running: false }], ['b', { running: false }]]));
  const panelInfo = store({ activePanelId: null });
  const generation = store({ id: 1 });
  const ctx = {
    sessions: { list, binding: id => id === 'a' ? binding : undefined },
    uiSession: { sessionStatus: statuses }, connection: { generation },
    layout: { panelInfo, selectPanel(id) { navigations.push(id); panelInfo.set({ activePanelId: id }); } },
    remote: { session: { projections: async ({ sessionId }, signal) => { reads.push([sessionId, signal]); return { ok: false }; } } },
    locale: { register(_id, dict) { dictionaries = dict; return () => {}; } },
    slots: {
      inject(_key, register) { disposers.push(register()); },
      register(opts) { assert(!slots.has(opts.name)); slots.set(opts.name, opts); return () => slots.delete(opts.name); },
    },
    effect(setup) { disposers.push(setup()); },
  };
  script.runInNewContext({ window: win, document: doc, probe, CustomEvent, AbortController, queueMicrotask,
    Date: class extends Date { static now() { return now; } } });
  const plugin = factory(name => { assert.equal(name, 'react'); return {}; });
  plugin.apply(ctx);
  const runtime = probe.runtime;
  const unmount = runtime.dock('a');
  const api = win.dshIdleUnload;
  return { ctx, slots, win, doc, session, input, inbox, panelInfo, statuses, list, byId, binding, generation,
    request: receive => probe.requestPreview(ctx, 'b', receive),
    api, advance, runtime, unmount, navigations, changes, timers, reads, dictionaries, sessionStorage,
    dispose: () => { while (disposers.length) disposers.pop()(); }, reapply: () => plugin.apply(ctx),
    reloads: () => reloads, set: (key, value) => localStorage.setItem(prefix + key, value),
    obstruct: () => { obstructed = true; }, preview: (signal = new AbortController().signal) => probe.readPreview(ctx, 'b', signal),
    visibility(state) { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); },
    phase: () => api.status().phase,
    subscriptions: () => [list, statuses, panelInfo, session, input, inbox, generation].reduce((n, s) => n + s.size(), 0),
  };
}

test('one install, additive slots and parity of locale keys', () => {
  const f = fixture();
  f.reapply();
  assert.equal(f.timers.size, 1);
  assert.equal(f.slots.get('main').key, panelId);
  for (const name of ['settings.general.item', 'shell.overlay', 'conversation.composer.dock', 'sidebar.workspaces.session.menu.item']) {
    assert.match(f.slots.get(name).id, /^dsh-idle-unload/);
  }
  assert.deepEqual(Object.keys(f.dictionaries.zh).sort(), Object.keys(f.dictionaries.en).sort());
  f.dispose();
  assert.equal(f.slots.size, 0);
  assert.equal(f.win.dshIdleUnload, undefined);
  assert.equal(f.timers.size, 0);
});

test('default threshold is hidden time, not time since last visible interaction; checkNow never acts', () => {
  const f = fixture({ initiallyHidden: false, minutes: null });
  f.advance(2_000_000);
  assert.equal(f.api.minutes(), 15);
  assert.equal(f.api.checkNow(true), 'visible');
  f.visibility('hidden');
  f.advance(899_999);
  assert.equal(f.api.checkNow(true), 'active');
  f.advance(1);
  assert.equal(f.api.checkNow(true), 'ready');
  assert.equal(f.phase(), 'awake');
  assert.equal(f.subscriptions(), 0);
  assert.deepEqual(f.navigations, []);
  assert.equal(f.reloads(), 0);
});

test('light sleep unmounts only the view, wakes on visibility, diagnoses remount and never reloads', () => {
  const f = fixture();
  f.advance(19_999);
  assert.equal(f.phase(), 'armed');
  assert.deepEqual(f.navigations, []);
  f.advance(1);
  f.unmount();
  f.advance(90_000);
  assert.equal(f.phase(), 'sleeping');
  assert.deepEqual(f.navigations, [panelId]);
  assert.equal(f.api.draftImages(), null);
  f.visibility('visible');
  f.advance(75);
  f.runtime.dock('a');
  assert.equal(f.api.events().at(-1).delayMs, 75);
  assert.equal(f.subscriptions(), 0);
  assert.deepEqual(f.navigations, [panelId, null]);
  assert.equal(f.reloads(), 0);
  assert.deepEqual(f.changes.map(c => c.phase), ['awake', 'armed', 'sleeping', 'awake']);
});

const guards = {
  'off preference': f => f.set('enabled', '0'),
  'missing composer': f => f.unmount(),
  'connection lost': f => f.generation.set(undefined),
  'not ready': f => f.list.patch({ phase: 'pending' }),
  'no baseline': f => f.statuses.set(new Map()),
  'another panel': f => f.panelInfo.patch({ activePanelId: 'plugins' }),
  'new selection': f => { f.byId.b.retainedBy = { mainView: 1 }; },
  'binding generation': f => { f.ctx.sessions.binding = () => undefined; },
  'status running': f => f.statuses.set(new Map([['a', { running: false }], ['b', { running: true }]])),
  'catalog running': f => { f.byId.b.running = true; },
  'background approval': f => f.statuses.set(new Map([...f.statuses.getSnapshot(), ['b', { running: false, pendingInteraction: { kind: 'approval' } }]])),
  'question outside list': f => f.statuses.set(new Map([...f.statuses.getSnapshot(), ['child', { pendingInteraction: { kind: 'question' } }]])),
  'editor queue': f => f.input.patch({ queue: [{}] }),
  'next step': f => f.inbox.patch({ 'next-step': [{}] }),
  'other queued': f => f.list.patch({ projectionsBySession: { b: { values: { inbox: { 'next-turn': [{}] } } } } }),
  'unknown inbox': f => f.inbox.set(undefined),
  'image or file': f => f.input.patch({ attachmentIds: ['file'] }),
  'unknown attachments': f => f.input.patch({ attachmentIds: undefined }),
  'turn start': f => f.session.patch({ awaitingFirstTurn: true }),
  'accepted prompt': f => f.session.patch({ pendingSubmissions: [{}] }),
  'running': f => f.session.patch({ running: true }),
  'removed': f => f.session.patch({ removed: true }),
  'not open': f => f.session.patch({ openState: 'loading' }),
  'old history': f => f.session.patch({ historyLoadStatus: 'pendingConsumption' }),
  'blocking dialog': f => f.obstruct(),
  'programmatic edit': f => f.input.patch({ draftRev: 1 }),
  'activity': f => f.win.dispatchEvent(new Event('keydown')),
  'visibility': f => f.visibility('visible'),
  'preview': f => f.runtime.preview('b'),
  'storage disabled': f => { f.win.sessionStorage.getItem = () => { throw Error(); }; },
  'cannot mark reload': f => { f.win.sessionStorage.setItem = () => { throw Error(); }; },
  'another retained editor': f => { f.byId.b.retainedBy = { gateway: 1 }; },
  'changed preference': f => f.set('mode', 'sleep'),
  'changed interval': f => f.set('minutes', '1'),
};
for (const phase of ['adjudicating', 'claimed', 'submitting', 'sending']) guards[phase] = f => f.input.patch({ phase });
for (const [reason, intervene] of Object.entries(guards)) {
  test(`reload final recheck veto: ${reason}`, () => {
    const f = fixture({ action: 'reload' });
    f.advance(19_999);
    assert.equal(f.phase(), 'armed');
    intervene(f);
    f.advance(1);
    assert.equal(f.phase(), 'awake');
    assert.equal(f.subscriptions(), 0);
    assert.equal(f.reloads(), 0);
    assert.deepEqual(f.navigations, []);
  });
}

for (const reason of ['background approval', 'status running', 'next step', 'image or file', 'connection lost']) {
  test(`sleeping without mounted dock wakes on ${reason}`, async () => {
    const f = fixture();
    f.advance(20_000);
    f.unmount();
    guards[reason](f);
    await Promise.resolve();
    assert.deepEqual(f.navigations, [panelId, null]);
    assert.equal(f.subscriptions(), 0);
  });
}

test('panel changed by another plugin is never stolen, even on dispose', () => {
  const f = fixture();
  f.advance(20_000);
  f.panelInfo.patch({ activePanelId: 'plugins' });
  f.visibility('visible');
  f.dispose();
  assert.deepEqual(f.navigations, [panelId]);
  assert.equal(f.panelInfo.getSnapshot().activePanelId, 'plugins');
});

test('grace is cancelled even by transient unsafe state; no leftover timers or handlers on dispose', () => {
  const f = fixture();
  f.advance(15_000);
  f.input.patch({ phase: 'sending' });
  f.input.patch({ phase: 'plain' });
  f.advance(5_000);
  assert.deepEqual(f.navigations, []);
  f.advance(10_000);
  assert.equal(f.phase(), 'armed');
  f.dispose();
  f.advance(90_000);
  f.visibility('visible');
  assert.equal(f.changes.at(-1).phase, 'disposed');
  assert.deepEqual(f.navigations, []);
  assert.equal(f.subscriptions(), 0);
  assert.equal(f.timers.size, 0);
});

test('one reload per hidden interval survives controller recreation; visible reset permits another', () => {
  const f = fixture({ action: 'reload' });
  f.advance(15_000);
  assert.equal(f.api.checkNow(true), 'ready');
  assert.equal(f.reloads(), 0);
  f.advance(80_000);
  assert.equal(f.reloads(), 1);
  assert.deepEqual(f.navigations, []);
  f.dispose();
  const g = fixture({ action: 'reload', sessionStorage: f.sessionStorage });
  g.advance(90_000);
  assert.equal(g.api.checkNow(), 'already reloaded');
  assert.equal(g.reloads(), 0);
  g.visibility('visible');
  g.visibility('hidden');
  g.advance(90_000);
  assert.equal(g.reloads(), 1);
});

test('no automatic escalation when sleep unavailable or changed to reload while sleeping', async () => {
  const f = fixture();
  f.ctx.layout.selectPanel = () => { throw Error('missing slot'); };
  f.advance(20_000);
  assert.equal(f.phase(), 'awake');
  assert.equal(f.reloads(), 0);
  const g = fixture();
  g.advance(20_000);
  g.unmount();
  g.set('mode', 'reload');
  g.advance(10_000);
  await Promise.resolve();
  g.runtime.dock('a');
  g.advance(80_000);
  assert.equal(g.api.checkNow(), 'slept this interval');
  assert.equal(g.reloads(), 0);
  assert.deepEqual(g.navigations, [panelId, null]);
});

const outline = Array.from({ length: 5 }, (_, i) => ({ turn: i + 1, prompt: 'secret question', response: 'secret answer', unused: 'metadata' }));
test('no prefetch; cached preview returns only last three pairs without opening or retaining', async () => {
  const f = fixture();
  f.list.patch({ projectionsBySession: { b: { values: { turnOutline: outline } } } });
  f.runtime.preview('b');
  const result = await f.preview();
  assert.equal(result.state, 'ready');
  assert.deepEqual(Array.from(result.turns, row => row.turn), [3, 4, 5]);
  assert.deepEqual(Object.keys(result.turns[0]), ['turn', 'prompt', 'response']);
  assert.deepEqual(f.reads, []);
  f.advance(75_000);
  assert.deepEqual(f.navigations, []);
  assert.equal(f.api.status().previewOpen, true);
  f.runtime.preview(null);
  assert.equal(f.api.status().previewOpen, false);
  assert(!JSON.stringify([f.changes, f.api.events()]).includes('secret'));
});

test('cold preview forwards cancellation and handles error, missing, empty, migration and success', async () => {
  const f = fixture();
  const { signal } = new AbortController();
  assert.equal((await f.preview(signal)).state, 'failed');
  assert.deepEqual(f.reads, [['b', signal]]);
  for (const [value, state] of [[null, 'unavailable'], [{ kind: 'migration-required' }, 'migration'],
    [{ kind: 'sequenced', values: {} }, 'unavailable'], [{ kind: 'sequenced', values: { turnOutline: [] } }, 'empty'],
    [{ kind: 'sequenced', values: { turnOutline: outline } }, 'ready']]) {
    f.ctx.remote.session.projections = async () => ({ ok: true, value });
    assert.equal((await f.preview()).state, state);
  }
  f.byId.b.formatStatus = 'migration-required';
  f.ctx.remote.session.projections = () => assert.fail('must not read');
  assert.equal((await f.preview()).state, 'migration');
  assert.deepEqual(f.navigations, []);
});

test('diagnostics recover from invalid data, stay bounded, omit ids and drafts', () => {
  const f = fixture();
  f.set('events', '{');
  f.set('minutes', 'NaN');
  assert.equal(f.api.minutes(), 15);
  f.set('minutes', '0.1');
  for (let i = 0; i < 40; ++i) {
    f.advance(15_000);
    f.win.dispatchEvent(new Event('keydown'));
  }
  assert.equal(f.api.events().length, 50);
  assert(!JSON.stringify(f.api.events()).includes('secret'));
  for (const state of f.changes) {
    assert(Object.isFrozen(state));
    assert.deepEqual(Object.keys(state).sort(), ['mode', 'phase', 'previewOpen', 'version']);
  }
});


test('a replacement mainView can finish navigation before any wake calls selectPanel', async () => {
  const f = fixture();
  f.advance(20_000);
  f.unmount();
  f.byId.b.retainedBy = { mainView: 1 };
  f.list.patch({ byId: f.byId });
  assert.deepEqual(f.navigations, [panelId]);
  f.byId.a.retainedBy = {};
  f.panelInfo.set({ activePanelId: null });
  await Promise.resolve();
  assert.equal(f.phase(), 'awake');
  assert.deepEqual(f.navigations, [panelId]);
  assert.equal(f.subscriptions(), 0);
});

test('fallback subagent rows lacking a Host baseline do not block; known running is respected', () => {
  const f = fixture();
  f.byId.child = { id: 'child', retainedBy: {}, origin: 'subagent', running: false };
  f.statuses.set(new Map([...f.statuses.getSnapshot(), ['child', { running: undefined }]]));
  f.advance(15_000);
  assert.equal(f.phase(), 'armed');
  f.byId.child.running = true;
  f.advance(5_000);
  assert.equal(f.phase(), 'awake');
  assert.deepEqual(f.navigations, []);
});

test('reload failure ends the armed phase without repeating the reload', () => {
  const f = fixture({ action: 'reload' });
  let count = 0;
  f.win.location.reload = () => { count++; throw Error('denied'); };
  f.advance(300_000);
  assert.equal(count, 1);
  assert.equal(f.changes.at(-1).phase, 'awake');
  assert(f.api.events().some(e => e.reason === 'reload failed'));
});

test('storage policy fails closed and manual recovery only leaves our panel', () => {
  const f = fixture();
  f.win.localStorage.getItem = () => { throw Error('denied'); };
  f.advance(30_000);
  assert.equal(f.api.status().mode, 'off');
  f.panelInfo.set({ activePanelId: 'plugins' });
  f.runtime.resume();
  assert.deepEqual(f.navigations, []);
  f.panelInfo.set({ activePanelId: panelId });
  f.runtime.resume();
  assert.deepEqual(f.navigations, [null]);
});

for (const finish of ['dismiss', 'timeout', 'success']) {
  test(`request lifetime: ${finish} clears deadline, ignores late results`, async () => {
    const f = fixture();
    const received = [];
    const pending = Promise.withResolvers();
    let signal;
    f.ctx.remote.session.projections = (_request, s) => { signal = s; return pending.promise; };
    const dispose = f.request(value => received.push(value.state));
    if (finish === 'dismiss') dispose();
    if (finish === 'timeout') f.advance(15_000);
    assert.equal(signal.aborted, finish !== 'success');
    pending.resolve({ ok: true, value: { kind: 'sequenced', values: { turnOutline: outline } } });
    await new Promise(resolve => setImmediate(resolve));
    f.advance(30_000);
    assert.deepEqual(received, finish === 'dismiss' ? [] : [finish === 'success' ? 'ready' : 'failed']);
    dispose();
    f.dispose();
    assert.equal(f.timers.size, 0);
  });
}


test('an embedded composer blocks action without displacing the original guard after unmount', () => {
  const f = fixture({ action: 'reload' });
  f.advance(15_000);
  const remove = f.runtime.dock('b');
  f.advance(30_000);
  assert.equal(f.api.checkNow(), 'no composer');
  remove();
  f.input.patch({ attachmentIds: ['local'] });
  f.advance(30_000);
  assert.equal(f.api.checkNow(), 'draft has attachments');
  assert.equal(f.reloads(), 0);
  f.input.patch({ attachmentIds: [] });
  f.advance(30_000);
  assert.equal(f.reloads(), 1);
});

test('disposing during sleep restores only the owned panel and detaches every source', () => {
  const f = fixture();
  f.advance(20_000);
  f.unmount();
  f.dispose();
  assert.deepEqual(f.navigations, [panelId, null]);
  assert.equal(f.subscriptions(), 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.changes.at(-1).phase, 'disposed');
});
