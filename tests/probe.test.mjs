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
