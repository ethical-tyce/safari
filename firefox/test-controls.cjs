// Deterministic logic tests; the separate Gecko harness checks real UI events.
const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const source = fs.readFileSync(__dirname + "/golden-gate-controls.uc.js", "utf8");
let passed = 0;
function environment(native = null) {
  let now = 0, next = 0;
  const raf = new Map(), timers = new Map(), listeners = new Map();
  const reduced = { matches: false }, contrast = { matches: false };
  function on(target, type, fn, options = {}) {
    const key = target + ":" + type;
    if (!listeners.has(key)) listeners.set(key, []);
    listeners.get(key).push({ fn, signal: options.signal });
  }
  const doc = { documentURI: "chrome://browser/content/browser.xhtml", hidden: false };
  const properties = new Map(), attributes = new Set();
  const button = { ownerDocument: doc, isConnected: true, disabled: false, captured: false,
    style: { setProperty: (k, v) => properties.set(k, v), removeProperty: k => properties.delete(k), getPropertyValue: k => properties.get(k) || "" },
    closest: s => s === ".titlebar-button" ? button : null,
    setAttribute: k => attributes.add(k), removeAttribute: k => attributes.delete(k),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 24, bottom: 30 }),
    setPointerCapture: () => { button.captured = true; }, hasPointerCapture: () => button.captured,
    releasePointerCapture: () => { button.captured = false; } };
  doc.querySelectorAll = () => [button];
  doc.addEventListener = (t, f, o) => on("doc", t, f, o);
  reduced.addEventListener = (t, f, o) => on("reduced", t, f, o);
  contrast.addEventListener = (t, f, o) => on("contrast", t, f, o);
  const win = { document: doc, closed: false, AbortController,
    performance: { now: () => now }, matchMedia: s => s.includes("reduced") ? reduced : contrast,
    addEventListener: (t, f, o) => on("win", t, f, o),
    requestAnimationFrame: f => { raf.set(++next, f); return next; }, cancelAnimationFrame: id => raf.delete(id),
    setTimeout: (f, ms) => { timers.set(++next, { f, at: now + ms }); return next; }, clearTimeout: id => timers.delete(id) };
  if (native) {
    win.navigator = { platform: "Win32" };
    win.devicePixelRatio = native.density || 1;
    win.ChromeUtils = { importESModule() { return { ctypes: {
      int32_t: {}, int16_t: {}, winapi_abi: {},
      StructType() { return () => ({ x: 0, y: 0, address() { return this; } }); },
      open() { return {
        declare(name) {
          if (name === "GetCursorPos") return p => { p.x = native.x; p.y = native.y; return native.failed ? 0 : 1; };
          if (name === "GetAsyncKeyState") return () => native.down ? 0x8000 : 0;
          throw new Error("Unexpected native call " + name);
        },
        close() { native.closed = true; },
      }; },
    } }; } };
  }
  win.window = win;
  const context = vm.createContext(win);
  vm.runInContext(source, context);
  function emit(type, extra = {}, target = "win") {
    const event = { type, target: button, isTrusted: true, button: 0, pointerId: 1, clientX: 12, clientY: 15,
      prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...extra };
    for (const l of listeners.get(target + ":" + type) || []) {
      if (!l.signal?.aborted) l.fn(event);
      if (event.stopped) break;
    }
    return event;
  }
  function advance(ms, hz = 60) {
    for (let i = 0, n = Math.ceil(ms / (1000 / hz)); i < n; i++) {
      now += ms / n;
      const callbacks = [...raf.values()]; raf.clear();
      callbacks.forEach(f => f(now));
      for (const [id, t] of timers) if (t.at <= now) { timers.delete(id); t.f(); }
    }
  }
  return { win: vm.runInContext('globalThis',context), doc, button, reduced, contrast, properties, attributes, raf, timers, emit, advance, reload: () => vm.runInContext(source, context) };
}
function assertRest(e) {
  assert.equal(e.win.GoldenGateControls.activeCount, 0);
  for (const [key, value] of Object.entries({"--gg-x":0,"--gg-y":0,"--gg-xx":1,"--gg-xy":0,"--gg-yy":1,"--gg-js-scale":1})) {
    assert.equal(Number.parseFloat(e.properties.get(key)), value);
  }
}
function test(name, fn) { fn(); passed++; console.log("PASS " + name); }
test("outside-window movement and release work without DOM mouse events", () => {
  const native = { x: 12, y: 15, down: true };
  const e = environment(native); e.emit("pointerdown");
  native.x = 1812; e.advance(600);
  assert.ok(Number.parseFloat(e.properties.get("--gg-x")) > 4.4);
  e.emit("pointermove", { clientX: -900, clientY: -900, pointerType: "mouse", buttons: 1 });
  e.advance(200);
  assert.ok(Number.parseFloat(e.properties.get("--gg-x")) > 4.4, "DOM coordinates must not fight native drag tracking");
  e.emit("lostpointercapture");
  native.y = -1785; e.advance(600);
  assert.ok(Number.parseFloat(e.properties.get("--gg-y")) < -4);
  assert.ok(e.win.GoldenGateControls.dragging);
  native.down = false; e.advance(32);
  assert.equal(e.win.GoldenGateControls.dragging, false);
  assert.equal(e.emit("click").prevented, true);
  e.advance(1200);
  assertRest(e); assert.equal(e.raf.size, 0); assert.equal(e.timers.size, 0);
});
test("native tracking converts physical pixels and preserves normal clicks", () => {
  const native = { x: 24, y: 30, down: true, density: 2 };
  const e = environment(native); e.emit("pointerdown"); native.x += 48; e.advance(600);
  assert.ok(Number(e.properties.get("--gg-xx")) < 1.05);
  native.down = false; e.advance(32); e.advance(1000);
  e.emit("pointerdown"); // OS is already released: keep synthetic/DOM fallback.
  e.emit("mouseup");
  assert.equal(e.emit("click").prevented, false);
  e.win.GoldenGateControls.destroy(); assert.equal(native.closed, true); assert.equal(e.timers.size, 0);
});
test("native errors cancel safely and re-entry recovers a missed release", () => {
  const native = { x: 12, y: 15, down: true };
  const e = environment(native); e.emit("pointerdown"); native.failed = true; e.advance(1200);
  assertRest(e); assert.equal(e.timers.size, 0);
  const fallback = environment(); fallback.emit("pointerdown");
  fallback.emit("pointermove", { pointerType: "mouse", buttons: 0 }); fallback.advance(1200);
  assertRest(fallback);
});
test("tripling the original pull distance preserves the Anki deformation and release trajectory", () => {
  const fixtures = JSON.parse(fs.readFileSync(__dirname + "/reference-anki-motion.json", "utf8"));
  for (const fixture of fixtures) {
    const e = environment(); e.emit("pointerdown");
    e.emit("pointermove", { clientX: 12 + fixture.dx * 3, clientY: 15 + fixture.dy * 3 });
    for (let frame = 1; frame <= 90; frame++) {
      if (frame === 37) e.emit("pointerup", { clientX: 12 + fixture.dx * 3, clientY: 15 + fixture.dy * 3 });
      e.advance(1000 / 60);
      const expected = fixture.frames.find(f => f.frame === frame);
      if (!expected) continue;
      const n = (name, fallback = 0) => Number.parseFloat(e.properties.get(name)) || fallback;
      const actual = [n("--gg-x"), n("--gg-y"), n("--gg-xx", 1) - 1,
        n("--gg-xy"), n("--gg-yy", 1) - 1, n("--gg-js-scale", 1)];
      actual.forEach((value, i) => assert.ok(Math.abs(value - expected.values[i]) < .0011,
        `Anki mismatch at (${fixture.dx},${fixture.dy}), frame ${frame}, component ${i}`));
    }
  }
});
test("native click is not suppressed", () => {
  const e = environment(); e.emit("pointerdown"); e.advance(100);
  assert.equal(e.emit("pointerup").prevented, false);
  assert.equal(e.emit("click").prevented, false);
  e.advance(1000); assert.equal(e.win.GoldenGateControls.activeCount, 0); assert.equal(e.raf.size, 0);
});
test("short drag is subtle; long pull reaches near full stretch", () => {
  const e = environment(); e.emit("pointerdown"); e.emit("pointermove", { clientX: 36 }); e.advance(600);
  assert.ok(Number(e.properties.get("--gg-xx")) < 1.05);
  e.emit("pointermove", { clientX: 1812 }); e.advance(600);
  assert.ok(Number(e.properties.get("--gg-xx")) > 1.20);
  assert.ok(Number.parseFloat(e.properties.get("--gg-x")) > 4.4);
});
test("drag release cancels mouse click and delegated pointer command", () => {
  const e = environment(); e.emit("pointerdown"); e.emit("pointermove", { clientX: 612 }); e.advance(500);
  assert.equal(e.emit("pointerup", { clientX: 612 }).prevented, true);
  assert.equal(e.emit("click").prevented, true);
  assert.equal(e.emit("command", { target: { ownerDocument: e.doc }, sourceEvent: { type: "click", target: e.button } }).prevented, true);
  assert.equal(e.emit("command", { sourceEvent: { type: "keypress", target: e.button } }).prevented, false);
  e.advance(1000); assert.equal(e.raf.size, 0); assertRest(e);
});
test("window blur cancels, element blur does not", () => {
  const e = environment(); e.emit("pointerdown"); e.emit("blur", { target: { ownerDocument: e.doc } });
  e.emit("pointermove", { clientX: 612 }); assert.equal(e.win.GoldenGateControls.dragging, true);
  e.emit("blur", { target: e.win }); e.advance(1000);
  assert.equal(e.win.GoldenGateControls.dragging, false); assertRest(e);
});
test("foreign content document and untrusted presses are ignored", () => {
  const e = environment(); e.emit("pointerdown", { isTrusted: false });
  e.emit("pointerdown", { target: { ownerDocument: {}, closest: () => e.button } });
  assert.equal(e.win.GoldenGateControls.activeCount, 0);
});
test("reduced motion and forced colors schedule no animation", () => {
  for (const mode of ["reduced", "contrast"]) {
    const e = environment(); e[mode].matches = true; e.emit("pointerdown"); e.emit("pointermove", { clientX: 612 });
    assert.equal(e.raf.size, 0); assert.equal(e.properties.size, 0);
  }
});
test("rapid turns remain finite and recover at different frame rates", () => {
  for (const hz of [30, 60, 144]) {
    const e = environment(); e.emit("pointerdown");
    for (let i = 0; i < 100; i++) {
      e.emit("pointermove", { clientX: 12 + Math.cos(i) * 10000, clientY: 15 + Math.sin(i) * 10000 }); e.advance(8, hz);
      for (const value of e.properties.values()) assert.ok(Number.isFinite(Number.parseFloat(value)));
    }
    e.emit("pointerup", { clientX: 612 }); e.advance(1500, hz); assert.equal(e.raf.size, 0); assertRest(e);
  }
});
test("disconnect and destroy remove state and listeners", () => {
  const e = environment(); e.emit("pointerdown"); e.button.isConnected = false; e.advance(100);
  assert.equal(e.win.GoldenGateControls.activeCount, 0); assert.equal(e.properties.size, 0);
  assert.equal(e.attributes.size, 0); e.win.GoldenGateControls.destroy();
  e.button.isConnected = true; e.emit("pointerdown"); assert.equal(e.raf.size, 0);
});
test("reloading tears down old instance", () => {
  const e = environment(); const previous = e.win.GoldenGateControls;
  e.emit("pointerdown"); e.reload(); assert.notEqual(e.win.GoldenGateControls, previous);
  e.advance(1000); assert.equal(e.win.GoldenGateControls.activeCount, 0);
});
console.log(passed + " logic checks passed");
