const fs = require("node:fs"), vm = require("node:vm"), assert = require("node:assert/strict");
const source = fs.readFileSync(__dirname + "/golden-gate-controls.uc.js", "utf8");
const start = source.indexOf("  function resolve3x(");
const code = source.slice(start, source.lastIndexOf("\n})();"));
const context = vm.createContext({}); vm.runInContext(code, context);
function resolve(pixels, width=3, height=3) {
  const target = { width: width/3, height: height/3, data: new Uint8ClampedArray(width*height/9*4) };
  context.resolve3x({width, height, data: Uint8ClampedArray.from(pixels.flat())}, target);
  return Array.from(target.data);
}
assert.deepEqual(resolve(Array(9).fill([180,80,40,128])), [180,80,40,128]);
assert.deepEqual(resolve([[255,255,255,255], ...Array(8).fill([0,0,255,0])]), [255,255,255,28]);
assert.deepEqual(resolve(Array(9).fill([200,20,100,0])), [0,0,0,0]);
assert.deepEqual(resolve(Array.from({length:9},(_,i)=>[i*20,0,0,255])), [80,0,0,255]);
const blocks = Array.from({length:6*6},(_,i)=>[i%6 < 3 ? 255 : 0, i>=18 ? 255 : 0,0,255]);
assert.deepEqual(resolve(blocks,6,6), [255,0,0,255,0,0,0,255,255,255,0,255,0,255,0,255]);
console.log("5 area-sampling checks passed: coverage, alpha, transparent fringes and block boundaries.");
