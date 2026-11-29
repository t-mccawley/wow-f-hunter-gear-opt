// Runs the gear optimizer WebAssembly (Go) in a Web Worker so the page stays responsive.
// Messages in:  {id, type: "init", module}            -> {id, ok: true}
//               {id, type: "gearoptSim"|..., arg}     -> {id, ok: …} | {id, error: "…"}
importScripts("sim/wasm_exec.js");

let ready = null;

async function init(module) {
  const go = new Go();
  const instance = await WebAssembly.instantiate(module, go.importObject);
  go.run(instance); // never resolves: main() blocks forever to keep exports alive
  while (!self.gearoptReady) await new Promise((r) => setTimeout(r, 5));
}

self.onmessage = async (e) => {
  const { id, type, module, arg } = e.data;
  try {
    if (type === "init") {
      ready = ready || init(module);
      await ready;
      self.postMessage({ id, ok: true });
      return;
    }
    await ready;
    const fn = self[type];
    if (typeof fn !== "function") throw new Error(`unknown call ${type}`);
    self.postMessage({ id, ...JSON.parse(fn(arg)) });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message ? err.message : err) });
  }
};
