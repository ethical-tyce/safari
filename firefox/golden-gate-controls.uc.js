// Golden Gate controls: browser chrome only, no content access or network I/O.
(() => {
  "use strict";
  const win = window;
  const doc = win.document;
  if (doc?.documentURI !== "chrome://browser/content/browser.xhtml") return;
  win.GoldenGateControls?.destroy();

  const aborter = new win.AbortController();
  const reduced = win.matchMedia("(prefers-reduced-motion: reduce)");
  const contrast = win.matchMedia("(forced-colors: active)");
  const states = new Map();
  const ready = new Set();
  const properties = ["--gg-x", "--gg-y", "--gg-xx", "--gg-xy", "--gg-yy", "--gg-js-scale"];
  const selector = ".titlebar-button";
  const RESPONSE_DISTANCE = 576; // 1.5x the previous pull distance; ~1728 CSS px for 95% stretch.
  let gesture = null;
  let blocked = null;
  let guardTimer = 0;
  let frame = 0;
  let lastTime = 0;
  let disposed = false;
  let nativePointer;
  let nativeAttempted = false;
  let outsideDrag = null;
  let outsideTimer = 0;
  let renderer = null;
  let paintUntil = 0;

  // DOM capture can stop delivering events beyond a Windows chrome window.
  // Read just the cursor and left-button state during our own mouse gesture.
  // No hooks, input injection, persistent polling, or other-window inspection.
  function getNativePointer() {
    if (nativeAttempted) return nativePointer;
    nativeAttempted = true;
    if (!win.navigator?.platform?.startsWith("Win")) return null;
    let library;
    try {
      let ctypes;
      try { ({ ctypes } = win.ChromeUtils.importESModule("moz-src:///toolkit/components/ctypes/ctypes.sys.mjs")); }
      catch { ({ ctypes } = win.ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs")); }
      library = ctypes.open("user32.dll");
      const Point = ctypes.StructType("GoldenGatePoint", [{ x: ctypes.int32_t }, { y: ctypes.int32_t }]);
      const cursor = library.declare("GetCursorPos", ctypes.winapi_abi, ctypes.int32_t, Point.ptr);
      const key = library.declare("GetAsyncKeyState", ctypes.winapi_abi, ctypes.int16_t, ctypes.int32_t);
      const point = Point();
      nativePointer = {
        read() {
          if (!cursor(point.address())) throw new Error("Cursor position unavailable");
          return { x: Number(point.x), y: Number(point.y), down: Boolean(key(1) & 0x8000) };
        },
        close() { library.close(); },
      };
    } catch { library?.close(); nativePointer = null; }
    return nativePointer;
  }
  function stopOutsideDrag() {
    win.clearTimeout(outsideTimer);
    outsideTimer = 0;
    outsideDrag = null;
  }
  function pollOutsideDrag() {
    outsideTimer = 0;
    if (!gesture || !outsideDrag || disposed) return;
    try {
      const sample = nativePointer.read();
      const x = outsideDrag.clientX + (sample.x - outsideDrag.x) / outsideDrag.density;
      const y = outsideDrag.clientY + (sample.y - outsideDrag.y) / outsideDrag.density;
      if (!sample.down) {
        const b = gesture.bounds;
        finish(gesture.dragged || x < b.left || x >= b.right || y < b.top || y >= b.bottom);
        return;
      }
      targetPosition(x, y);
      outsideTimer = win.setTimeout(pollOutsideDrag, 16);
    } catch { finish(true); }
  }
  function startOutsideDrag(event) {
    if (event.pointerType && event.pointerType !== "mouse") return;
    try {
      const pointer = getNativePointer();
      const sample = pointer?.read();
      // Synthetic test events do not press the OS button. Do not poll for them.
      if (!sample?.down) return;
      const density = Number(win.windowUtils?.screenPixelsPerCSSPixel || win.devicePixelRatio || 1);
      if (!(density > 0) || !Number.isFinite(density)) return;
      outsideDrag = { ...sample, clientX: event.clientX, clientY: event.clientY, density };
      outsideTimer = win.setTimeout(pollOutsideDrag, 16);
    } catch { /* Standard event capture remains available. */ }
  }

  function buttonFor(node) {
    if (node?.ownerDocument !== doc) return null;
    return node.closest?.(selector) || null;
  }
  function prepare(button) {
    button.setAttribute("data-gg-ready", "");
    ready.add(button);
  }
  function clearVisual(button) {
    for (const name of properties) button.style.removeProperty(name);
    button.removeAttribute("data-gg-moving");
  }
  function stateFor(button) {
    if (!states.has(button)) {
      states.set(button, { value: [0, 0, 0, 0, 0, 1], velocity: [0, 0, 0, 0, 0, 0], target: [0, 0, 0, 0, 0, 1] });
    }
    return states.get(button);
  }
  // Exact underdamped spring step: stable across variable frame intervals.
  function step(value, velocity, target, dt, frequency, damping) {
    const decay = damping * frequency;
    const omega = frequency * Math.sqrt(1 - damping * damping);
    const delta = value - target;
    const sine = Math.sin(omega * dt);
    const cosine = Math.cos(omega * dt);
    const envelope = Math.exp(-decay * dt);
    return [target + envelope * (delta * cosine + (velocity + decay * delta) * sine / omega),
      envelope * (velocity * cosine - (decay * velocity + frequency * frequency * delta) * sine / omega)];
  }
  function schedule() {
    if (frame || disposed || (!states.size && win.performance.now() >= paintUntil)) return;
    lastTime = win.performance.now();
    frame = win.requestAnimationFrame(tick);
  }
  function tick(time) {
    frame = 0;
    if (disposed) return;
    const dt = Math.min(1, Math.max(0, (time - lastTime) / 1000));
    lastTime = time;
    let moving = false;
    for (const [button, state] of states) {
      if (!button.isConnected) {
        clearVisual(button);
        button.removeAttribute("data-gg-ready");
        if (gesture?.button === button) { stopOutsideDrag(); gesture = null; suppress(button); }
        states.delete(button); ready.delete(button); continue;
      }
      let settled = true;
      for (let i = 0; i < 6; i++) {
        const frequency = i < 2 ? 24 : i === 5 ? 26 : 27;
        const damping = i < 2 ? .56 : i === 5 ? .68 : .50;
        [state.value[i], state.velocity[i]] = step(state.value[i], state.velocity[i], state.target[i], dt, frequency, damping);
        settled &&= Math.abs(state.value[i] - state.target[i]) < .001 && Math.abs(state.velocity[i]) < .01;
      }
      if (settled) { state.value = [...state.target]; state.velocity.fill(0); }
      const [x, y, xx, xy, yy, scale] = state.value;
      for (const [name, value] of Object.entries({ "--gg-x": `${x.toFixed(4)}px`, "--gg-y": `${y.toFixed(4)}px`,
        "--gg-xx": (1 + xx).toFixed(5), "--gg-xy": xy.toFixed(5), "--gg-yy": (1 + yy).toFixed(5), "--gg-js-scale": scale.toFixed(5) })) {
        button.style.setProperty(name, value);
      }
      if (settled && gesture?.button !== button) {
        // Leave the exact resting transform in place. Stop the spring without
        // replacing its CSS variables or changing rendering paths on cleanup.
        button.removeAttribute("data-gg-moving");
        states.delete(button);
      }
      else if (!settled) moving = true;
    }
    renderer?.draw();
    if (moving || win.performance.now() < paintUntil) frame = win.requestAnimationFrame(tick);
  }
  function setTarget(button, target) {
    if (reduced.matches || contrast.matches) { clearVisual(button); states.delete(button); return; }
    stateFor(button).target = target;
    button.setAttribute("data-gg-moving", "");
    schedule();
  }
  function stop(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function suppress(button) {
    blocked = button;
    win.clearTimeout(guardTimer);
    guardTimer = win.setTimeout(() => { blocked = null; guardTimer = 0; }, 300);
  }
  function finish(cancel = false) {
    const current = gesture;
    gesture = null;
    stopOutsideDrag();
    if (!current) return;
    if (cancel || current.dragged) suppress(current.button);
    try {
      if (current.button.hasPointerCapture(current.id)) current.button.releasePointerCapture(current.id);
    } catch { /* Pointer capture may already be released by the platform. */ }
    setTarget(current.button, [0, 0, 0, 0, 0, 1]);
  }
  function down(event) {
    const button = buttonFor(event.target);
    if (!event.isTrusted || event.button !== 0 || !button || contrast.matches || button.disabled || event.ctrlKey || event.altKey || event.metaKey) return;
    finish(true);
    blocked = null;
    win.clearTimeout(guardTimer);
    prepare(button);
    gesture = { button, id: event.pointerId, x: event.clientX, y: event.clientY,
      bounds: button.getBoundingClientRect(), dragged: false };
    try { button.setPointerCapture(event.pointerId); } catch { /* Global window listeners remain a fallback. */ }
    startOutsideDrag(event);
    setTarget(button, [0, 0, 0, 0, 0, 1.13]);
  }
  function move(event) {
    if (!gesture || !event.isTrusted || event.pointerId !== gesture.id) return;
    // Recover immediately if a mouse-up was missed while outside the window.
    if (event.pointerType === "mouse" && !(event.buttons & 1)) { finish(true); return; }
    event.preventDefault();
    // Once Windows tracking owns a gesture, do not alternate between its
    // physical coordinates and independently rounded DOM coordinates.
    if (outsideDrag) return;
    targetPosition(event.clientX, event.clientY);
  }
  function targetPosition(x, y) {
    if (!gesture) return;
    const dx = x - gesture.x;
    const dy = y - gesture.y;
    const distance = Math.hypot(dx, dy);
    if (!Number.isFinite(distance)) return;
    if (distance > 8) gesture.dragged = true;
    const force = -Math.expm1(-distance / RESPONSE_DISTANCE);
    const nx = distance ? dx / distance : 0;
    const ny = distance ? dy / distance : 0;
    const along = (.32 - .10 * nx * nx) * force;
    const across = 1 / (1 + .32 * force) - 1;
    setTarget(gesture.button, [4.7 * force * nx, 6 * force * ny,
      along * nx * nx + across * ny * ny, (along - across) * nx * ny,
      along * ny * ny + across * nx * nx, 1.13]);
  }
  function up(event) {
    if (!gesture || !event.isTrusted || event.pointerId !== gesture.id) return;
    const { left, right, top, bottom } = gesture.bounds;
    const outside = event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
    const cancel = outside || gesture.dragged;
    if (cancel) stop(event);
    finish(cancel);
  }
  function guard(event) {
    if (!blocked) return;
    // A delegated XUL command may target its <command>, with the mouse event
    // available as sourceEvent. Never intercept keyboard window commands.
    if (/^key/.test(event.sourceEvent?.type || "")) return;
    const button = buttonFor(event.sourceEvent?.target) || buttonFor(event.target);
    if (button === blocked) stop(event);
  }
  function cancelPointer(event) {
    if (event.type === "lostpointercapture" && outsideDrag) return;
    if (gesture && event.pointerId === gesture.id) finish(true);
  }
  function resetMotion() {
    finish(true);
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    for (const button of states.keys()) clearVisual(button);
    states.clear();
    renderer?.draw();
  }
  function destroy() {
    if (disposed) return;
    resetMotion();
    disposed = true;
    renderer?.destroy(); renderer = null;
    aborter.abort();
    nativePointer?.close();
    nativePointer = null;
    win.clearTimeout(guardTimer);
    for (const button of ready) { clearVisual(button); button.removeAttribute("data-gg-ready"); }
    ready.clear();
    if (win.GoldenGateControls === api) delete win.GoldenGateControls;
  }
  const options = { capture: true, signal: aborter.signal };
  win.addEventListener("pointerdown", down, options);
  win.addEventListener("pointermove", move, { ...options, passive: false });
  win.addEventListener("pointerup", up, options);
  win.addEventListener("mouseup", event => {
    if (!gesture || !event.isTrusted || event.button !== 0) return;
    up({ pointerId: gesture.id, isTrusted: true, clientX: event.clientX, clientY: event.clientY,
      preventDefault: () => event.preventDefault(), stopImmediatePropagation: () => event.stopImmediatePropagation() });
  }, options);
  win.addEventListener("pointercancel", cancelPointer, options);
  win.addEventListener("lostpointercapture", cancelPointer, options);
  for (const type of ["mouseup", "click", "command"]) win.addEventListener(type, guard, options);
  win.addEventListener("blur", event => { if (event.target === win) finish(true); }, options);
  doc.addEventListener("visibilitychange", () => { if (doc.hidden) finish(true); }, options);
  win.addEventListener("unload", destroy, { once: true, signal: aborter.signal });
  reduced.addEventListener("change", resetMotion, { signal: aborter.signal });
  contrast.addEventListener("change", resetMotion, { signal: aborter.signal });
  for (const button of doc.querySelectorAll(selector)) prepare(button);
  renderer = createRenderer();
  function repaint() {
    renderer?.draw();
    if (!reduced.matches) { paintUntil = win.performance.now() + 220; schedule(); }
  }
  for (const type of ["pointerover", "pointerout", "focusin", "focusout", "activate", "deactivate", "resize"])
    win.addEventListener(type, repaint, { signal: aborter.signal });
  const resizeObserver = renderer && new win.ResizeObserver(repaint);
  if (resizeObserver) { resizeObserver.observe(doc.getElementById("nav-bar")); resizeObserver.observe(doc.documentElement); }
  aborter.signal.addEventListener("abort", () => resizeObserver?.disconnect(), { once: true });
  const api = Object.freeze({ version: "1.0.0", destroy,
    get outsideTrackingAvailable() { return Boolean(nativePointer); },
    get renderDensity() { return renderer?.density || 0; },
    get activeCount() { return states.size; }, get dragging() { return Boolean(gesture?.dragged); } });
  win.GoldenGateControls = api;

  function createRenderer() {
    if (!doc.createElementNS || contrast.matches) return null;
    const group = doc.querySelector("#nav-bar > .titlebar-buttonbox-container");
    if (!group) return null;
    const canvas = doc.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    const high = doc.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    const context = canvas.getContext("2d"), sample = high.getContext("2d", { willReadFrequently: true });
    if (!context || !sample) return null;
    canvas.className = "gg-controls-surface";
    canvas.setAttribute("aria-hidden", "true");
    group.append(canvas);
    const triangle = new win.Path2D("M-2.4 -2.7H1.65Q2.1 -2.7 1.8 -2.4L-2.4 1.8Q-2.7 2.1 -2.7 1.65V-2.4Q-2.7 -2.7 -2.4 -2.7Z");
    let density = 0, failed = false, resolved;
    function destroy() { group.removeAttribute("data-gg-canvas"); canvas.remove(); }
    function draw() {
      if (failed) return;
      if (contrast.matches) { group.removeAttribute("data-gg-canvas"); canvas.style.display = "none"; return; }
      try {
        canvas.style.display = "block";
        const bounds = group.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        const dpr = Number(win.devicePixelRatio) || 1;
        // A fixed, physical-pixel-aligned surface. Bake all motion into the
        // vector paint, supersample at 3x, then resolve once to native pixels.
        // Never transform a small cached bitmap or switch to CSS at rest.
        const originX = Math.floor((bounds.x - 12) * dpr) / dpr;
        const originY = Math.floor((bounds.y - 14) * dpr) / dpr;
        const width = Math.ceil((bounds.right + 12 - originX) * dpr);
        const height = Math.ceil((bounds.bottom + 14 - originY) * dpr);
        if (canvas.width !== width || canvas.height !== height || density !== dpr * 3) {
          canvas.width = width; canvas.height = height;
          high.width = width * 3; high.height = height * 3;
          resolved = context.createImageData(width, height);
          density = dpr * 3;
          canvas.style.width = `${width / dpr}px`; canvas.style.height = `${height / dpr}px`;
        }
        canvas.style.left = `${originX - bounds.x}px`; canvas.style.top = `${originY - bounds.y}px`;
        sample.setTransform(1, 0, 0, 1, 0, 0); sample.clearRect(0, 0, high.width, high.height);
        for (const button of group.querySelectorAll(selector)) {
          const b = button.getBoundingClientRect();
          if (!b.width || !b.height) continue;
          const face = win.getComputedStyle(button, "::before"), symbol = win.getComputedStyle(button, "::after");
          const color = name => face.getPropertyValue(name).trim();
          const [x,y,xx,xy,yy,scale] = states.get(button)?.value || [0,0,0,0,0,1];
          sample.save();
          sample.setTransform(density, 0, 0, density, -originX * density, -originY * density);
          sample.translate(b.x + b.width / 2 + x, b.y + b.height / 2 + y);
          sample.scale(scale, scale); sample.transform(1+xx, xy, xy, 1+yy, 0, 0);
          const diameter = Number.parseFloat(face.width) || 14;
          const radius = diameter / 2;
          const fill = sample.createLinearGradient(0,-radius,0,radius);
          fill.addColorStop(0,color("--gg-top")); fill.addColorStop(.48,color("--gg-middle")); fill.addColorStop(1,color("--gg-bottom"));
          sample.fillStyle = fill;
          sample.shadowColor = color("--gg-shadow"); sample.shadowBlur = 3 * density; sample.shadowOffsetY = density;
          sample.beginPath(); sample.arc(0,0,radius,0,Math.PI*2); sample.fill();
          sample.shadowColor = "transparent"; sample.shadowBlur = 0; sample.shadowOffsetY = 0;
          const rim = sample.createConicGradient(-Math.PI/2,0,0);
          rim.addColorStop(0,"rgba(255,255,255,.3)"); rim.addColorStop(.25,color("--gg-side"));
          rim.addColorStop(.5,"rgba(0,0,0,.12)"); rim.addColorStop(.75,color("--gg-side")); rim.addColorStop(1,"rgba(255,255,255,.3)");
          sample.strokeStyle = rim; sample.lineWidth = .7;
          sample.beginPath(); sample.arc(0,0,radius-.35,0,Math.PI*2); sample.stroke();
          sample.globalAlpha = Number(symbol.opacity);
          sample.scale(diameter/13,diameter/13); sample.strokeStyle = symbol.getPropertyValue("--gg-symbol").trim();
          sample.fillStyle = sample.strokeStyle; sample.lineWidth = 1.5; sample.lineCap = "round";
          if (button.classList.contains("titlebar-close")) {
            sample.beginPath(); sample.moveTo(-2.5,-2.5); sample.lineTo(2.5,2.5); sample.moveTo(-2.5,2.5); sample.lineTo(2.5,-2.5); sample.stroke();
          } else if (button.classList.contains("titlebar-min")) {
            sample.beginPath(); sample.moveTo(-2.8,0); sample.lineTo(2.8,0); sample.stroke();
          } else {
            const expanded = button.classList.contains("titlebar-restore") || ["maximized","fullscreen"].includes(doc.documentElement.getAttribute("sizemode"));
            for (let half=0;half<2;half++) {
              sample.save(); if (half) sample.rotate(Math.PI);
              if (expanded) sample.transform(-.9,0,0,-.9,-2.73,-2.73);
              sample.fill(triangle); sample.restore();
            }
          }
          sample.restore();
        }
        // Gecko's drawImage minification may sample only part of each 3x3
        // block, even with imageSmoothingQuality="high". Resolve every sample
        // explicitly in premultiplied alpha, preserving thin diagonal strokes
        // and avoiding colour fringes along the transparent circular edge.
        resolve3x(sample.getImageData(0,0,high.width,high.height), resolved);
        context.putImageData(resolved,0,0);
        group.setAttribute("data-gg-canvas", "");
      } catch (error) { failed = true; destroy(); win.console.error("Golden Gate renderer:",error); }
    }
    const api = { draw, destroy, get density() { return density; } };
    draw(); return api;
  }

  function resolve3x(source, target) {
    const input = source.data, output = target.data;
    const stride = source.width * 4;
    for (let y=0; y<target.height; y++) {
      for (let x=0; x<target.width; x++) {
        const start = (y*3*source.width + x*3)*4;
        let alpha=0, red=0, green=0, blue=0;
        for (let row=0; row<3; row++) {
          for (let col=0; col<3; col++) {
            const p = start + row*stride + col*4, a = input[p+3];
            alpha += a; red += input[p]*a; green += input[p+1]*a; blue += input[p+2]*a;
          }
        }
        const p = (y*target.width+x)*4;
        output[p] = alpha ? Math.round(red/alpha) : 0;
        output[p+1] = alpha ? Math.round(green/alpha) : 0;
        output[p+2] = alpha ? Math.round(blue/alpha) : 0;
        output[p+3] = Math.round(alpha/9);
      }
    }
  }
})();
