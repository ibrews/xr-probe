import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { collectCapabilities, copyReport, createProbe } from '../probe.mjs';

const vr = 'immersive-vr';
const ar = 'immersive-ar';
const markup = '<em>"XR" & inputs</em>\n</textarea>';
const display = { width: 1280, height: 720 };

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

// Sealing the fixture makes an accidental write to an HTML sink fail the test.
function element() {
  return Object.seal({
    textContent: '', value: '', dataset: {}, hidden: false, disabled: false,
    selected: false, select() { this.selected = true; },
  });
}

function setup(options = {}) {
  const dom = Object.fromEntries(['enter', 'secondary', 'copy', 'json', 'readout', 'error'].map(name => [name, element()]));
  const classes = new Set();
  const body = { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } };
  const draws = [];
  const placements = [];
  const app = createProbe({
    xr: { requestSession: async () => new Session() },
    capabilities: { immersiveVR: true, immersiveAR: true, userAgent: markup },
    attach: () => ({ textureWidth: 1024, textureHeight: 512 }),
    drawPanel: text => draws.push(text), positionPanel: () => placements.push(true),
    dom, body, ...options,
  });
  return { ...app, dom, body, classes, draws, placements };
}

class Session extends EventTarget {
  inputSources = [];
  ended = 0;
  requestReferenceSpace(type) { return { type }; }
  async end() { this.ended++; this.dispatchEvent(new Event('end')); }
  select(source) { this.dispatchEvent(Object.assign(new Event('select'), { inputSource: source })); }
}

function frame(session) {
  return { session, getViewerPose: () => null, getPose: () => ({}) };
}

test('absent XR, WebGL, GPU and UA hints yield an exportable capability report', async () => {
  const caps = await collectCapabilities({ userAgent: markup }, display, 2, null);
  assert.deepEqual(caps, {
    userAgent: markup, userAgentDataBrands: null, navigatorXR: false, immersiveVR: false, immersiveAR: false,
    supportErrors: {}, navigatorGPU: false, webGL2: { available: false }, devicePixelRatio: 2,
    screen: { ...display, refreshRate: null },
  });
  const { dom } = setup({ capabilities: caps });
  assert.equal(dom.enter.disabled, true);
  assert.equal(dom.secondary.hidden, true);
  assert.deepEqual(JSON.parse(dom.readout.textContent), { capabilities: caps });
  assert.equal(dom.readout.textContent, dom.json.value);
});

test('each support check handles rejection, synchronous errors and missing APIs independently', async () => {
  const failures = [
    () => Promise.reject(new Error(markup)),
    () => { throw new Error(markup); },
  ];
  for (const fail of failures) {
    const xr = { isSessionSupported: mode => mode === vr ? fail() : true, requestSession() {} };
    const caps = await collectCapabilities({ xr }, display, 1, null);
    assert.equal(caps.immersiveVR, false);
    assert.equal(caps.immersiveAR, true);
    assert.match(caps.supportErrors[vr], /XR/);
    const { dom } = setup({ capabilities: caps, xr });
    assert.equal(dom.enter.dataset.mode, ar);
    assert.equal(dom.enter.disabled, false);
    assert.equal(dom.secondary.hidden, true);
  }
  const caps = await collectCapabilities({ xr: {} }, display, 1);
  assert.equal(caps.immersiveVR, false);
  assert.equal(caps.immersiveAR, false);
  assert.deepEqual(Object.keys(caps.supportErrors).sort(), [ar, vr]);
});

test('WebGL vendor reporting handles masked and unmasked parameters', async () => {
  for (const debug of [null, { UNMASKED_VENDOR_WEBGL: 'vendor!', UNMASKED_RENDERER_WEBGL: 'renderer!' }]) {
    const gl = { VENDOR: 'vendor', RENDERER: 'renderer', getParameter: key => key, getExtension: () => debug };
    const caps = await collectCapabilities({ gpu: {} }, display, 2, gl);
    assert.deepEqual(caps.webGL2, {
      available: true, vendor: debug ? 'vendor!' : 'vendor', renderer: debug ? 'renderer!' : 'renderer',
    });
    assert.equal(caps.navigatorGPU, true);
  }
  const gl = { getExtension() { throw new Error('renderer info blocked'); } };
  const caps = await collectCapabilities({ xr: { isSessionSupported: () => true } }, display, 1, gl);
  assert.equal(caps.immersiveVR, true);
  assert.deepEqual(caps.webGL2, { available: true, error: 'Error: renderer info blocked' });
});

test('mode preference keeps both supported modes reachable and handles missing prerequisites', () => {
  const { dom } = setup({ preferAR: true });
  assert.equal(dom.enter.dataset.mode, ar);
  assert.equal(dom.secondary.dataset.mode, vr);
  assert.equal(dom.secondary.hidden, false);
  const onlyVR = setup({ preferAR: true, capabilities: { immersiveVR: true, immersiveAR: false } });
  assert.equal(onlyVR.dom.enter.dataset.mode, vr);
  assert.equal(onlyVR.dom.secondary.hidden, true);
  for (const options of [{ attach: undefined }, { xr: {} }]) {
    const { dom } = setup(options);
    assert.equal(dom.enter.disabled, true);
    assert.equal(dom.secondary.disabled, true);
  }
});

test('pending requests exclude both buttons and a denied request can be retried in full', async () => {
  const pending = deferred();
  const calls = [];
  const session = new Session();
  const { enter, dom } = setup({ xr: { requestSession(mode, init) {
    calls.push({ mode, init });
    return calls.length === 1 ? pending.promise : session;
  } } });
  const first = enter(vr);
  assert.equal(calls.length, 1); // synchronous with the click
  assert.equal(dom.enter.disabled, true);
  assert.equal(dom.secondary.disabled, true);
  await enter(ar);
  pending.reject(new DOMException(markup, 'NotAllowedError'));
  await first;
  assert.equal(calls.length, 1);
  assert.equal(dom.error.textContent, `Error: NotAllowedError: ${markup}`);
  assert.equal(dom.enter.disabled, false);
  await enter(vr);
  assert.equal(dom.error.textContent, '');
  assert.deepEqual(calls[0], calls[1]);
  assert.ok(calls[0].init.optionalFeatures.includes('gaze-tracking'));
  assert.ok(calls[0].init.optionalFeatures.includes('depth-sensing'));
  assert.equal(calls[0].init.domOverlay, undefined);
  assert.equal(calls[0].init.depthSensing, undefined);
  await session.end();
});

test('invalid feature options offer a basic retry on the next click for that mode only', async () => {
  const calls = [];
  const session = new Session();
  const { enter, dom, body, onFrame, probe } = setup({ xr: { requestSession(mode, init) {
    calls.push({ mode, init });
    if (calls.length === 1) throw new TypeError('Invalid options');
    if (mode === vr) throw new DOMException('Denied', 'SecurityError');
    return session;
  } } });
  await enter(ar);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.domOverlay.root, body);
  assert.ok(calls[0].init.depthSensing.usagePreference.length);
  assert.ok(calls[0].init.optionalFeatures.includes('depth-sensing'));
  assert.match(dom.secondary.textContent, /Retry AR/);
  await enter(vr);
  assert.ok(calls[1].init.optionalFeatures.length);
  await enter(ar);
  assert.deepEqual(calls[2], { mode: ar, init: {} });
  onFrame(0, frame(session));
  assert.deepEqual(probe.snapshot.requestedOptionalFeatures, []);
  await session.end();
  assert.equal(dom.secondary.textContent, 'Enter AR');
});

test('renderer setup failure ends the granted session and removes all probe listeners', async () => {
  const session = new Session();
  const { enter, classes, dom, probe } = setup({
    xr: { requestSession: () => session },
    attach: async () => { throw new Error(markup); },
  });
  await enter(vr);
  assert.equal(session.ended, 1);
  for (const type of ['select', 'selectstart', 'squeeze', 'end']) assert.deepEqual(getEventListeners(session, type), []);
  assert.equal(classes.size, 0);
  assert.equal(dom.enter.disabled, false);
  assert.equal(dom.error.textContent, `Error: Error: ${markup}`);
  assert.ok(JSON.parse(dom.json.value).capabilities);
  assert.equal(probe.snapshot, null);
});

test('a reference space that never settles is reported as pending without blocking the session', async () => {
  const late = deferred();
  const session = new Session();
  session.requestReferenceSpace = type => type === 'bounded-floor' ? late.promise : { type };
  const { enter, onFrame, probe, classes } = setup({ xr: { requestSession: async () => session }, spaceTimeout: 5 });
  await enter(vr);
  assert.ok(classes.has('presenting'));
  onFrame(1000, frame(session));
  assert.equal(probe.snapshot.referenceSpaces['bounded-floor'], 'pending');
  assert.equal(probe.snapshot.referenceSpaces['local-floor'], 'ok');
  late.resolve({});
  await late.promise;
  await Promise.resolve();
  onFrame(2000, frame(session));
  assert.equal(probe.snapshot.referenceSpaces['bounded-floor'], 'ok');
});

test('a runtime slower than the time limit still starts once a usable space arrives', async () => {
  const local = deferred();
  const session = new Session();
  session.requestReferenceSpace = type => type === 'local' ? local.promise : new Promise(() => {});
  const attached = [];
  const { enter, classes, dom } = setup({
    xr: { requestSession: async () => session }, spaceTimeout: 50,
    attach: (_, type) => { attached.push(type); return {}; },
  });
  const entering = enter(vr);
  setTimeout(() => local.resolve({}), 90);
  await entering;
  assert.equal(session.ended, 0);
  assert.equal(dom.error.textContent, '');
  assert.deepEqual(attached, ['local']);
  assert.ok(classes.has('presenting'));
});

test('a session whose spaces never settle ends with an error instead of staying blank', async () => {
  const session = new Session();
  session.requestReferenceSpace = () => new Promise(() => {});
  const { enter, dom, classes } = setup({ xr: { requestSession: async () => session }, spaceTimeout: 5 });
  await enter(vr);
  assert.equal(session.ended, 1);
  assert.match(dom.error.textContent, /No usable XR reference space/);
  assert.equal(classes.size, 0);
  assert.equal(dom.enter.disabled, false);
});

test('an ended session resolving reference spaces cannot overwrite its successor', async () => {
  const first = new Session(), second = new Session();
  const started = deferred(), late = deferred();
  first.requestReferenceSpace = () => { started.resolve(); return late.promise; };
  second.requestReferenceSpace = type => {
    if (type !== 'local') throw new DOMException('Unavailable', 'NotSupportedError');
    return { type };
  };
  const sessions = [first, second];
  const attached = [];
  const { enter, onFrame, classes, probe } = setup({
    xr: { requestSession: () => sessions.shift() },
    attach: (session, type) => { attached.push([session, type]); return {}; },
  });
  const stale = enter(vr);
  await started.promise;
  await first.end();
  await enter(ar);
  late.resolve({});
  await stale;
  first.dispatchEvent(new Event('end'));
  assert.deepEqual(attached, [[second, 'local']]);
  assert.ok(classes.has('presenting'));
  onFrame(10, frame(first));
  assert.equal(probe.snapshot, null);
  onFrame(15, frame(second));
  assert.equal(probe.snapshot.referenceSpaces['local-floor'], 'error:NotSupportedError');
  assert.equal(probe.snapshot.sessionMode, ar);
  await second.end();
});

test('a session that fails setup and rejects end stays guarded until the headset announces end', async () => {
  const session = new Session();
  session.requestReferenceSpace = () => { throw new Error('unavailable'); };
  session.end = async () => { throw new Error('end pending'); };
  const { enter, dom } = setup({ xr: { requestSession: () => session } });
  await enter(vr);
  assert.match(dom.error.textContent, /No usable XR reference space/);
  assert.match(dom.error.textContent, /end pending/);
  assert.equal(dom.enter.disabled, true);
  session.dispatchEvent(new Event('end'));
  assert.equal(dom.enter.disabled, false);
});

test('end during renderer attachment waits for shared renderer setup to settle before retry', async () => {
  const session = new Session(), started = deferred(), pending = deferred();
  const { enter, dom, classes } = setup({
    xr: { requestSession: () => session },
    attach: () => { started.resolve(); return pending.promise; },
  });
  const entering = enter(vr);
  await started.promise;
  await session.end();
  assert.equal(dom.enter.disabled, true);
  pending.reject(new Error('old session'));
  await entering;
  assert.equal(classes.size, 0);
  assert.equal(dom.error.textContent, '');
  assert.equal(dom.enter.disabled, false);
});

test('session report preserves text and feature provenance and isolates event counts between sessions', async () => {
  const first = new Session(), second = new Session();
  const source = { handedness: 'left', targetRayMode: 'tracked-pointer', profiles: [markup], hand: new Map() };
  first.inputSources = [source];
  const sessions = [first, second];
  const { enter, onFrame, dom, probe, draws, placements } = setup({ xr: { requestSession: () => sessions.shift() } });
  await enter(vr);
  onFrame(1, frame(first));
  const initial = probe.snapshot;
  first.select(source);
  onFrame(251, frame(first));
  await first.end();
  for (const type of ['select', 'selectstart', 'squeeze', 'end']) assert.deepEqual(getEventListeners(first, type), []);
  const json = JSON.parse(dom.json.value);
  assert.equal(json.capabilities.userAgent, markup);
  assert.equal(json.inputSources[0].profiles[0], markup);
  assert.equal(json.inputSources[0].hand.present, true);
  assert.equal(json.enabledFeaturesReported, false);
  assert.deepEqual(json.enabledFeatures, []);
  assert.deepEqual(json.framebuffer, { width: 1024, height: 512 });
  assert.deepEqual(json.eventCounts.select, { 'tracked-pointer:left': 1 });
  assert.deepEqual(initial.eventCounts.select, {});
  assert.equal(placements.length, 2);
  assert.ok(draws[1].includes(markup));
  assert.equal(dom.readout.textContent, 'Last XR snapshot\n\n' + dom.json.value);
  assert.equal(dom.json.hidden, false);
  let copied;
  await copyReport(dom, { writeText: text => { copied = text; } });
  assert.equal(copied, dom.json.value);
  assert.equal(dom.copy.textContent, 'Copied');

  second.enabledFeatures = ['viewer', 'local'];
  await enter(ar);
  assert.equal(probe.snapshot, null);
  assert.equal(probe.log.length, 0);
  first.select(source);
  onFrame(1, frame(second));
  assert.deepEqual(probe.snapshot.enabledFeatures, ['local', 'viewer']);
  assert.deepEqual(probe.snapshot.eventCounts.select, {});
  await second.end();
  assert.equal(dom.copy.textContent, 'Copy JSON');
});

test('unavailable or rejected clipboard exposes and selects the intact JSON', async () => {
  const { dom } = setup();
  const original = dom.json.value;
  for (const clipboard of [undefined, { writeText: async () => { throw new Error('denied'); } }]) {
    dom.json.selected = false;
    await copyReport(dom, clipboard);
    assert.equal(dom.json.hidden, false);
    assert.ok(dom.json.selected);
    assert.equal(dom.json.value, original);
    assert.match(dom.error.textContent, /manually/);
  }
});

for (const outcome of ['resolve', 'reject']) {
  test(`late clipboard ${outcome} cannot mark or select a newer session report`, async () => {
    const session = new Session();
    const { enter, onFrame, dom } = setup({ xr: { requestSession: () => session } });
    const pending = deferred();
    let sent;
    const copying = copyReport(dom, { writeText(text) { sent = text; return pending.promise; } });
    await enter(vr);
    onFrame(123, frame(session));
    await session.end();
    assert.notEqual(sent, dom.json.value);
    pending[outcome]();
    await copying;
    assert.equal(dom.copy.textContent, 'Copy JSON');
    assert.equal(dom.error.textContent, '');
    assert.equal(dom.json.selected, false);
  });
}

test('a successful clipboard retry clears only manual instructions', async () => {
  const { dom } = setup();
  await copyReport(dom);
  assert.match(dom.error.textContent, /manually/);
  await copyReport(dom, { writeText() {} });
  assert.equal(dom.error.textContent, '');
  dom.error.textContent = 'Renderer unavailable';
  await copyReport(dom, { writeText() {} });
  assert.equal(dom.error.textContent, 'Renderer unavailable');
});

test('an older clipboard failure cannot replace a newer success', async () => {
  const { dom } = setup();
  const pending = deferred();
  const stale = copyReport(dom, { writeText: () => pending.promise });
  await copyReport(dom, { writeText() {} });
  pending.reject();
  await stale;
  assert.equal(dom.copy.textContent, 'Copied');
  assert.equal(dom.error.textContent, '');
});

test('end releases an outstanding space wait without waiting for its deadline', async () => {
  const session = new Session();
  const started = deferred(), late = deferred();
  session.requestReferenceSpace = () => { started.resolve(); return late.promise; };
  const { enter, dom } = setup({ xr: { requestSession: () => session } });
  const entering = enter(vr);
  await started.promise;
  await session.end();
  const settled = await Promise.race([
    entering.then(() => true),
    new Promise(resolve => setImmediate(() => resolve(false))),
  ]);
  late.resolve({}); // let even a broken implementation drain its timer
  await entering;
  assert.equal(settled, true, 'ended session still waiting on reference spaces');
  assert.equal(dom.enter.disabled, false);
  assert.deepEqual(getEventListeners(session, 'end'), []);
});

test('export retains the complete sampled frame and original capabilities', async () => {
  const session = new Session();
  session.enabledFeatures = [];
  const { enter, onFrame, probe, dom } = setup({ xr: { requestSession: () => session } });
  const before = JSON.parse(dom.json.value);
  await enter(vr);
  onFrame(0, frame(session));
  const projectionMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -1, 0];
  const views = ['left', 'right'].map(eye => ({ eye, projectionMatrix }));
  onFrame(250, { session, getViewerPose: () => ({ views }) });
  onFrame(251, frame(session));
  // Freeze the expected wire values before finish can mutate the live snapshot.
  const last = JSON.parse(JSON.stringify(probe.snapshot));
  assert.equal(last.time, 250);
  assert.equal(last.binocularHorizontalFOV, 90);
  assert.equal(last.enabledFeaturesReported, true);
  await session.end();
  assert.deepEqual(JSON.parse(dom.json.value), { ...last, capabilities: before.capabilities });
});

test('late spaces cannot disguise the viewer fallback in the retained report', async () => {
  const late = deferred();
  const session = new Session();
  const viewer = { type: 'viewer' };
  session.requestReferenceSpace = type => type === 'viewer' ? viewer : late.promise;
  let attached, sampled;
  const { enter, onFrame, dom, draws } = setup({
    xr: { requestSession: () => session }, spaceTimeout: 5,
    attach: (_, type) => { attached = type; return {}; },
  });
  await enter(vr);
  late.resolve({});
  await late.promise;
  onFrame(500, { session, getViewerPose(space) { sampled = space; return null; } });
  await session.end();
  assert.equal(attached, 'viewer');
  assert.equal(sampled, viewer);
  const report = JSON.parse(dom.json.value);
  assert.equal(report.referenceSpaces['local-floor'], 'ok');
  assert.equal(report.referenceSpaceType, attached);
  assert.match(draws[0], /space viewer/);
});

test('manual copy preserves the reason XR entry was denied, including on retry', async () => {
  const { enter, dom } = setup({ xr: { requestSession() { throw new DOMException('Denied', 'NotAllowedError'); } } });
  await enter(vr);
  const denial = dom.error.textContent;
  assert.match(denial, /NotAllowedError/);
  await copyReport(dom);
  await copyReport(dom);
  assert.ok(dom.error.textContent.includes(denial));
  assert.equal(dom.error.textContent.match(/manually/g)?.length, 1);
  await copyReport(dom, { writeText() {} });
  assert.equal(dom.error.textContent, denial);
});

test('a rejected NotSupportedError offers a basic VR retry on a fresh click', async () => {
  const session = new Session();
  const calls = [];
  const { enter, dom } = setup({ xr: { async requestSession(mode, options) {
    calls.push({ mode, options });
    if (calls.length === 1) throw new DOMException('Unavailable', 'NotSupportedError');
    return session;
  } } });
  await enter(vr);
  assert.equal(calls.length, 1);
  assert.match(dom.enter.textContent, /Retry VR/);
  await enter(vr);
  assert.deepEqual(calls[1], { mode: vr, options: {} });
  await session.end();
});

test('frame history keeps only the most recent 240 samples', async () => {
  const session = new Session();
  const { enter, onFrame, probe } = setup({ xr: { requestSession: () => session } });
  await enter(vr);
  for (let i = 0; i <= 240; i++) onFrame(i * 250, frame(session));
  assert.equal(probe.log.length, 240);
  assert.equal(probe.log[0].time, 250);
  assert.equal(probe.log.at(-1), probe.snapshot);
  await session.end();
});

test('entry invalidates a pre-click write even when permission is denied', async () => {
  const pending = deferred();
  const { enter, dom } = setup({ xr: { requestSession() { throw new Error('denied'); } } });
  const writing = copyReport(dom, { writeText: () => pending.promise });
  await enter(vr);
  const denial = dom.error.textContent;
  assert.match(denial, /denied/);
  pending.reject();
  await writing;
  assert.equal(dom.error.textContent, denial);
  assert.equal(dom.json.selected, false);
});

test('end invalidates a clipboard write started while XR entry was pending', async () => {
  const request = deferred(), pending = deferred();
  const session = new Session();
  const { enter, onFrame, dom } = setup({ xr: { requestSession: () => request.promise } });
  const entering = enter(vr);
  const writing = copyReport(dom, { writeText: () => pending.promise });
  request.resolve(session);
  await entering;
  onFrame(12, frame(session));
  await session.end();
  pending.resolve();
  await writing;
  assert.equal(JSON.parse(dom.json.value).time, 12);
  assert.equal(dom.copy.textContent, 'Copy JSON');
});

for (const sampled of [false, true]) {
  test(`end clears manual selection guidance from setup (sampled=${sampled})`, async () => {
    const request = deferred();
    const session = new Session();
    const { enter, onFrame, dom } = setup({ xr: { requestSession: () => request.promise } });
    const entering = enter(vr);
    await copyReport(dom);
    assert.match(dom.error.textContent, /manually/);
    request.resolve(session);
    await entering;
    if (sampled) onFrame(12, frame(session));
    await session.end();
    assert.equal(dom.json.hidden, !sampled);
    assert.equal(JSON.parse(dom.json.value).time, sampled ? 12 : undefined);
    assert.equal(dom.error.textContent, '');
  });
}

test('copy success never edits a denial that happens to end like a copy hint', async () => {
  const hint = 'Clipboard unavailable. Copy the selected JSON manually.';
  const { enter, dom } = setup({ xr: { requestSession() { throw new Error('Denied. ' + hint); } } });
  await enter(vr);
  const denial = dom.error.textContent;
  assert.ok(denial.endsWith(hint));
  await copyReport(dom, { writeText() {} });
  assert.equal(dom.error.textContent, denial);
});

test('copy failure between setup and end errors cannot leave a stale instruction', async () => {
  const closing = deferred(), started = deferred();
  const session = new Session();
  session.end = () => { started.resolve(); return closing.promise; };
  const { enter, dom } = setup({
    xr: { requestSession: () => session }, attach() { throw new Error('attach failed'); },
  });
  const entering = enter(vr);
  await started.promise;
  await copyReport(dom);
  assert.match(dom.error.textContent, /manually/);
  closing.reject(new Error('exit failed'));
  await entering;
  assert.equal(dom.enter.disabled, true);
  await copyReport(dom, { writeText() {} });
  session.dispatchEvent(new Event('end'));
  assert.equal(dom.enter.disabled, false);
  assert.match(dom.error.textContent, /attach failed/);
  assert.match(dom.error.textContent, /exit failed/);
  assert.doesNotMatch(dom.error.textContent, /manually/);
});

test('an end event releases failed setup even when end() is still pending', async () => {
  const first = new Session(), second = new Session();
  const started = deferred(), closing = deferred();
  first.end = () => { started.resolve(); return closing.promise; };
  const sessions = [first, second];
  const { enter, dom, onFrame, probe } = setup({
    xr: { requestSession: () => sessions.shift() },
    attach(session) {
      if (session === first) throw new Error('attachment failed');
      return {};
    },
  });
  const entering = enter(vr);
  await started.promise;
  assert.equal(dom.enter.disabled, true);
  first.dispatchEvent(new Event('end'));
  assert.match(dom.error.textContent, /attachment failed/);
  assert.equal(dom.enter.disabled, false);
  for (const type of ['select', 'selectstart', 'squeeze', 'end']) {
    assert.deepEqual(getEventListeners(first, type), []);
  }
  const released = await Promise.race([
    entering.then(() => true),
    new Promise(resolve => setImmediate(() => resolve(false))),
  ]);
  await enter(ar);
  onFrame(10, frame(second));
  closing.reject(new Error('old shutdown failure'));
  await entering;
  await second.end();
  assert.equal(dom.error.textContent, '');
  assert.equal(probe.snapshot.sessionMode, ar);
  assert.equal(JSON.parse(dom.json.value).sessionMode, ar);
  assert.equal(released, true, 'ended session still waiting on end() after setup failed');
});

test('successful attachment after end cannot revive presentation or erase a prior frame', async () => {
  const first = new Session(), next = new Session();
  const sessions = [first, next];
  const started = deferred(), pending = deferred();
  const { enter, onFrame, dom, classes, probe } = setup({
    xr: { requestSession: () => sessions.shift() },
    attach(session) {
      if (session === first) return {};
      started.resolve();
      return pending.promise;
    },
  });
  await enter(vr);
  onFrame(17, frame(first));
  await first.end();
  const report = dom.json.value;
  const entering = enter(ar);
  await started.promise;
  await next.end();
  assert.equal(dom.secondary.disabled, true);
  pending.resolve({});
  await entering;
  assert.equal(classes.has('presenting'), false);
  assert.equal(dom.secondary.disabled, false);
  assert.equal(dom.json.value, report);
  assert.equal(probe.snapshot.time, 17);
  assert.equal(probe.log.length, 1);
});

test('successful shutdown request alone cannot unlock entry before the end event', async () => {
  const session = new Session();
  session.end = async () => { session.ended++; };
  const { enter, dom } = setup({
    xr: { requestSession: () => session }, attach() { throw new Error('setup failed'); },
  });
  await enter(vr);
  assert.equal(session.ended, 1);
  assert.equal(dom.enter.disabled, true);
  assert.equal(dom.secondary.disabled, true);
  session.dispatchEvent(new Event('end'));
  assert.equal(dom.enter.disabled, false);
  assert.match(dom.error.textContent, /setup failed/);
});

test('queued shutdown rejection cannot append to a successor error', async () => {
  const first = new Session();
  const started = deferred(), closing = deferred();
  first.end = () => { started.resolve(); return closing.promise; };
  const { enter, dom } = setup({
    xr: { requestSession(mode) {
      if (mode === vr) return first;
      throw new Error('AR denied');
    } },
    attach() { throw new Error('VR setup'); },
  });
  const entering = enter(vr);
  await started.promise;
  closing.reject(new Error('stale rejection'));
  first.dispatchEvent(new Event('end'));
  await enter(ar);
  await entering;
  assert.match(dom.error.textContent, /AR denied/);
  assert.doesNotMatch(dom.error.textContent, /stale rejection/);
});

test('end clears the active deadline even during the extended space wait', async t => {
  // Drive only the probe deadlines. No wall-clock sleep or XR promise settlement.
  const timers = new Set();
  t.mock.method(globalThis, 'setTimeout', callback => {
    timers.add(callback);
    return callback;
  });
  t.mock.method(globalThis, 'clearTimeout', callback => timers.delete(callback));
  const started = deferred();
  const session = new Session();
  session.requestReferenceSpace = () => { started.resolve(); return new Promise(() => {}); };
  const { enter } = setup({ xr: { requestSession: () => session } });
  const entering = enter(vr);
  await started.promise;
  const [expire] = timers;
  timers.delete(expire);
  expire();
  assert.equal(timers.size, 1);
  await session.end();
  const released = await Promise.race([
    entering.then(() => true),
    new Promise(resolve => setImmediate(() => resolve(false))),
  ]);
  assert.equal(released, true, 'extended wait survived session end');
  assert.equal(timers.size, 0);
});
