const optionalFeatures = [
  'local-floor', 'bounded-floor', 'unbounded', 'hand-tracking', 'layers',
  'dom-overlay', 'anchors', 'hit-test', 'depth-sensing', 'plane-detection',
  'mesh-detection', 'light-estimation', 'camera-access', 'secondary-views',
  // Probe both names. A request alone does not establish gaze support.
  'gaze-tracking', 'eye-tracking',
];
const referenceSpaceTypes = ['viewer', 'local', 'local-floor', 'bounded-floor', 'unbounded'];
// Spaces the panel can render in, best first.
const renderSpaceTypes = ['local-floor', 'local', 'viewer'];

function fovForView(view) {
  const m = view.projectionMatrix;
  const l = (m[8] - 1) / m[0];
  const r = (m[8] + 1) / m[0];
  const b = (m[9] - 1) / m[5];
  const t = (m[9] + 1) / m[5];
  const deg = radians => radians * 180 / Math.PI;
  return { eye: view.eye, left: deg(Math.atan(-l)), right: deg(Math.atan(r)), up: deg(Math.atan(t)), down: deg(Math.atan(-b)) };
}

function describeSource(source, frame, referenceSpace) {
  const gamepad = source.gamepad;
  let wristPose = false;
  let targetRayPose = false;
  try {
    const wrist = source.hand?.get('wrist');
    wristPose = !!(wrist && referenceSpace && frame.getJointPose(wrist, referenceSpace));
  } catch (_) {}
  // A pose establishes a live ray, not which sensor produced it.
  try {
    targetRayPose = !!(referenceSpace && frame.getPose(source.targetRaySpace, referenceSpace));
  } catch (_) {}
  return {
    handedness: source.handedness,
    targetRayMode: source.targetRayMode,
    profiles: [...source.profiles],
    gamepad: gamepad ? {
      buttons: gamepad.buttons.length,
      axes: gamepad.axes.length,
      pressedIndices: [...gamepad.buttons].map((button, index) => button.pressed ? index : -1).filter(index => index >= 0),
      axesValues: [...gamepad.axes].map(value => Number.isFinite(value) ? Number(value.toFixed(4)) : value),
    } : null,
    hand: source.hand ? { present: true, size: source.hand.size, wristPose } : { present: false, size: 0, wristPose: false },
    gripSpace: !!source.gripSpace,
    targetRayPose,
  };
}

function makeSnapshot(time, frame, state) {
  const { session, eventCounts, refSpaces, baseLayer, referenceSpace } = state;
  const pose = frame.getViewerPose(referenceSpace);
  const views = pose ? pose.views.map(fovForView) : [];
  const left = views.find(view => view.eye === 'left');
  const right = views.find(view => view.eye === 'right');
  const reportedFeatures = session.enabledFeatures ? [...session.enabledFeatures] : [];

  return {
    timestamp: new Date().toISOString(),
    time: Number(time.toFixed(1)),
    enabledFeatures: reportedFeatures.sort(),
    enabledFeaturesReported: session.enabledFeatures != null,
    requestedOptionalFeatures: [...state.requestedOptionalFeatures],
    sessionMode: state.mode,
    referenceSpaceType: state.referenceSpaceType,
    environmentBlendMode: session.environmentBlendMode ?? null,
    interactionMode: session.interactionMode ?? null,
    visibilityState: session.visibilityState,
    frameRate: session.frameRate ?? null,
    supportedFrameRates: session.supportedFrameRates ? [...session.supportedFrameRates] : [],
    referenceSpaces: Object.fromEntries(referenceSpaceTypes.map(type => [type, refSpaces[type]?.error ? `error:${refSpaces[type].error}` : (refSpaces[type] ? 'ok' : 'pending')])),
    framebuffer: {
      width: baseLayer?.framebufferWidth || baseLayer?.textureWidth || 0,
      height: baseLayer?.framebufferHeight || baseLayer?.textureHeight || 0,
    },
    fixedFoveation: baseLayer?.fixedFoveation ?? null,
    views,
    binocularHorizontalFOV: left && right ? Number((left.left + right.right).toFixed(3)) : null,
    inputSources: [...session.inputSources].map(source => describeSource(source, frame, referenceSpace)),
    eventCounts: Object.fromEntries(Object.entries(eventCounts).map(([type, counts]) => [type, { ...counts }])),
  };
}

function snapshotText(snapshot) {
  const lines = [
    'XR PROBE — ALEX COULOMBE PRESENTS',
    `mode ${snapshot.sessionMode}  space ${snapshot.referenceSpaceType}  blend ${snapshot.environmentBlendMode}  interaction ${snapshot.interactionMode}`,
    `visibility ${snapshot.visibilityState}  frameRate ${snapshot.frameRate ?? 'n/a'}  supported [${snapshot.supportedFrameRates.join(', ')}]`,
    `features ${snapshot.enabledFeaturesReported ? '[' + snapshot.enabledFeatures.join(', ') + ']' : 'unreported'}`,
    `refs ${Object.entries(snapshot.referenceSpaces).map(([key, value]) => `${key}:${value}`).join('  ')}`,
    `framebuffer ${snapshot.framebuffer.width}×${snapshot.framebuffer.height}  foveation ${snapshot.fixedFoveation ?? 'n/a'}`,
    ...snapshot.views.map(view => `${view.eye || 'none'} FOV L ${view.left.toFixed(1)}° R ${view.right.toFixed(1)}° U ${view.up.toFixed(1)}° D ${view.down.toFixed(1)}°`),
    `binocular horizontal ${snapshot.binocularHorizontalFOV?.toFixed(1) ?? 'n/a'}°`,
  ];
  snapshot.inputSources.forEach((source, index) => {
    lines.push(`source ${index + 1} ${source.handedness} ${source.targetRayMode} [${source.profiles.join(', ')}]`);
    lines.push(`  gamepad b:${source.gamepad?.buttons ?? '-'} a:${source.gamepad?.axes ?? '-'} pressed:[${source.gamepad?.pressedIndices?.join(',') ?? ''}] axes:[${source.gamepad?.axesValues?.join(', ') ?? ''}]`);
    lines.push(`  hand:${source.hand.present} joints:${source.hand.size} wristPose:${source.hand.wristPose} grip:${source.gripSpace} ray:${source.targetRayPose ? 'live' : 'none'}`);
  });
  for (const [type, counts] of Object.entries(snapshot.eventCounts)) lines.push(`${type}: ${JSON.stringify(counts)}`);
  return lines.join('\n');
}

function errorText(error) {
  return error?.message ? `${error.name || 'Error'}: ${error.message}` : String(error);
}

function webGLInfo(gl) {
  if (!gl) return { available: false };
  try {
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      available: true,
      vendor: gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR),
      renderer: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
    };
  } catch (error) {
    return { available: true, error: errorText(error) };
  }
}

export async function collectCapabilities(browser, display, pixelRatio, gl) {
  const supportErrors = {};
  async function supported(mode) {
    if (!browser.xr) return false;
    try {
      return await browser.xr.isSessionSupported(mode) === true;
    } catch (error) {
      supportErrors[mode] = errorText(error);
      return false;
    }
  }
  const [immersiveVR, immersiveAR] = await Promise.all([supported('immersive-vr'), supported('immersive-ar')]);
  return {
    userAgent: browser.userAgent,
    userAgentDataBrands: browser.userAgentData?.brands || null,
    navigatorXR: !!browser.xr,
    immersiveVR, immersiveAR, supportErrors,
    navigatorGPU: !!browser.gpu,
    webGL2: webGLInfo(gl),
    devicePixelRatio: pixelRatio,
    screen: { width: display.width, height: display.height, refreshRate: display.refreshRate ?? null },
  };
}

function sessionOptions(mode, overlayRoot) {
  const options = { optionalFeatures: [...optionalFeatures] };
  // Probe the same optional feature names in both modes. Only AR gets the
  // validated overlay and depth dictionaries (some VR runtimes reject them).
  if (mode === 'immersive-vr') return options;
  return {
    ...options,
    domOverlay: { root: overlayRoot },
    depthSensing: { usagePreference: ['cpu-optimized', 'gpu-optimized'], dataFormatPreference: ['luminance-alpha', 'float32'] },
  };
}

// A runtime may leave one space pending forever. After the time limit, go on as
// soon as there is a space to render with; a space that arrives later is recorded
// in the same object, and until then the snapshot reports it as "pending". A
// slow runtime with no usable space yet gets five times the limit.
async function resolveReferenceSpaces(session, timeout) {
  const spaces = {};
  let timer, stopWaiting;
  await new Promise(resolve => {
    stopWaiting = () => resolve();
    session.addEventListener('end', stopWaiting);
    let expired = false;
    const check = () => {
      const usable = renderSpaceTypes.some(type => spaces[type] && !spaces[type].error);
      if (referenceSpaceTypes.every(type => spaces[type]) || (expired && usable)) resolve();
    };
    timer = setTimeout(() => {
      expired = true;
      timer = setTimeout(resolve, timeout * 4);
      check();
    }, timeout);
    for (const type of referenceSpaceTypes) {
      (async () => {
        try {
          spaces[type] = await session.requestReferenceSpace(type);
        } catch (error) {
          spaces[type] = { error: error?.name || 'Error' };
        }
        check();
      })();
    }
  });
  session.removeEventListener('end', stopWaiting);
  clearTimeout(timer);
  return spaces;
}

// Clipboard promises can settle after another click or a new XR report.
const pendingCopies = new WeakMap();
const manualCopy = 'Clipboard unavailable. Copy the selected JSON manually.';
const copyHints = new WeakMap();

function showCopyHint(dom, visible) {
  // Restore only text we changed. The page may replace the alert independently.
  const previous = copyHints.get(dom);
  if (previous && dom.error.textContent === previous.shown) {
    if (visible) return;
    dom.error.textContent = previous.original;
  }
  copyHints.delete(dom);
  if (visible) {
    const original = dom.error.textContent;
    const shown = original ? original + ' ' + manualCopy : manualCopy;
    copyHints.set(dom, { original, shown });
    dom.error.textContent = shown;
  }
}

function showReport(dom, capabilities, snapshot) {
  pendingCopies.delete(dom);
  showCopyHint(dom, false);
  // Keep the original snapshot fields at the top level for existing consumers.
  const report = snapshot ? { ...snapshot, capabilities } : { capabilities };
  const json = JSON.stringify(report, null, 2);
  dom.readout.textContent = snapshot ? `Last XR snapshot\n\n${json}` : json;
  dom.json.value = json;
  dom.json.hidden = !snapshot;
  dom.copy.hidden = false;
  dom.copy.textContent = 'Copy JSON';
}

export async function copyReport(dom, clipboard) {
  const attempt = Symbol();
  pendingCopies.set(dom, attempt);
  try {
    await clipboard.writeText(dom.json.value);
    if (pendingCopies.get(dom) !== attempt) return;
    dom.copy.textContent = 'Copied';
    showCopyHint(dom, false);
  } catch {
    if (pendingCopies.get(dom) !== attempt) return;
    dom.json.hidden = false;
    dom.json.select();
    dom.copy.textContent = 'Copy JSON';
    showCopyHint(dom, true);
  }
}

export function createProbe({ xr, dom, body, capabilities, preferAR, attach, positionPanel, drawPanel, spaceTimeout = 2000 }) {
  const probe = { snapshot: null, log: [] };
  const basicRetry = new Set();
  const vr = 'immersive-vr';
  const ar = 'immersive-ar';
  const primary = capabilities.immersiveAR && (preferAR || !capabilities.immersiveVR) ? ar : vr;
  const secondary = primary === ar ? vr : ar;
  let active = null;
  let attaching = false;

  function supported(mode) {
    return mode === vr ? capabilities.immersiveVR : mode === ar && capabilities.immersiveAR;
  }

  function canEnter(mode) {
    return !active && !attaching && attach && typeof xr?.requestSession === 'function' && supported(mode);
  }

  function updateButtons() {
    for (const [button, mode] of [[dom.enter, primary], [dom.secondary, secondary]]) {
      button.dataset.mode = mode;
      const label = mode === vr ? 'VR' : 'AR';
      button.textContent = basicRetry.has(mode) ? `Retry ${label} without optional features` : `Enter ${label}`;
      button.disabled = !canEnter(mode);
    }
    dom.secondary.hidden = !supported(secondary);
  }

  async function enter(mode) {
    if (!canEnter(mode)) return;
    const state = {
      mode,
      eventCounts: { selectstart: {}, select: {}, squeeze: {} },
      placePanel: true,
      lastSnapshotAt: -Infinity,
    };
    pendingCopies.delete(dom);
    copyHints.delete(dom);
    active = state;
    updateButtons();
    dom.error.textContent = '';
    function count(event) {
      const source = event.inputSource;
      const key = `${source.targetRayMode || 'unknown'}:${source.handedness || 'none'}`;
      const counts = state.eventCounts[event.type];
      counts[key] = (counts[key] || 0) + 1;
      if (event.type === 'select') state.placePanel = true;
    }
    let releaseShutdown;
    function finish() {
      if (active !== state) return;
      releaseShutdown?.();
      for (const type of Object.keys(state.eventCounts)) state.session.removeEventListener(type, count);
      state.session.removeEventListener('end', finish);
      active = null;
      body.classList.remove('presenting');
      showReport(dom, capabilities, probe.snapshot);
      updateButtons();
    }

    // Keep requestSession in the click's activation. A compatibility retry
    // gets its own click and never follows a permission denial automatically.
    const basic = basicRetry.delete(mode);
    try {
      const options = basic ? {} : sessionOptions(mode, body);
      state.requestedOptionalFeatures = options.optionalFeatures || [];
      state.session = await xr.requestSession(mode, options);
    } catch (error) {
      if (!basic && ['TypeError', 'NotSupportedError'].includes(error?.name)) basicRetry.add(mode);
      dom.error.textContent = `Error: ${errorText(error)}`;
      active = null;
      updateButtons();
      return;
    }

    try {
      state.session.addEventListener('end', finish);
      for (const type of Object.keys(state.eventCounts)) state.session.addEventListener(type, count);
      state.refSpaces = await resolveReferenceSpaces(state.session, spaceTimeout);
      if (active !== state) return;
      const type = renderSpaceTypes.find(type => state.refSpaces[type] && !state.refSpaces[type].error);
      if (!type) throw new Error('No usable XR reference space.');
      state.referenceSpaceType = type;
      state.referenceSpace = state.refSpaces[type];
      // Three shares renderer state across sessions, even while setSession awaits.
      attaching = true;
      try {
        state.baseLayer = await attach(state.session, type);
      } finally {
        attaching = false;
        updateButtons();
      }
      if (active !== state) return;
      probe.snapshot = null;
      probe.log.length = 0;
      state.ready = true;
      body.classList.add('presenting');
    } catch (error) {
      if (active !== state) return;
      dom.error.textContent = `Error: ${errorText(error)}`;
      try {
        // The end event can arrive while the shutdown request is outstanding.
        // Only finish() unlocks entry, even if the request rejects or resolves first.
        const ended = new Promise(resolve => { releaseShutdown = resolve; });
        await Promise.race([ended, state.session.end()]);
      } catch (endError) {
        if (active === state) {
          showCopyHint(dom, false);
          dom.error.textContent += ` (Ending session: ${errorText(endError)})`;
        }
      }
    }
  }

  function onFrame(time, frame) {
    const state = active;
    if (!state?.ready || frame?.session !== state.session) return;
    if (state.placePanel) {
      positionPanel();
      state.placePanel = false;
    }
    if (time - state.lastSnapshotAt < 250) return;
    state.lastSnapshotAt = time;
    const next = makeSnapshot(time, frame, state);
    probe.snapshot = next;
    probe.log.push(next);
    if (probe.log.length > 240) probe.log.shift();
    drawPanel(snapshotText(next));
  }

  updateButtons();
  showReport(dom, capabilities, null);
  return { probe, enter, onFrame };
}
