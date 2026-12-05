// Shared by the planner and the gear set optimizer: the gearopt WebAssembly simulator, one copy per worker.
// ----------------------------------------------------------------------------- simulator (WebAssembly in workers)
export class Engine {
  constructor() { this.workers = []; this.idle = []; this.queue = []; this.pending = new Map(); this.seq = 0; }

  async load(onStatus) {
    onStatus("Downloading simulator (≈5 MB, cached after the first visit)…");
    const res = await fetch("sim/gearopt.wasm.gz");
    if (!res.ok) throw new Error(`couldn't download the simulator (${res.status})`);
    let bytes;
    if (res.headers.get("content-encoding")?.includes("gzip")) {
      bytes = await res.arrayBuffer();
    } else {
      bytes = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    }
    onStatus("Compiling simulator…");
    const module = await WebAssembly.compile(bytes);
    const n = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));
    await Promise.all(Array.from({ length: n }, async () => {
      const w = new Worker("sim-worker.js");
      w.onmessage = (e) => this.#done(w, e.data);
      w.onerror = (e) => console.error("worker error", e);
      this.workers.push(w);
      await this.#send(w, { type: "init", module });
      this.idle.push(w);
    }));
    this.#pump();
  }

  get threads() { return this.workers.length; }

  #send(w, msg) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); w.postMessage({ ...msg, id }); });
  }

  #done(w, data) {
    const p = this.pending.get(data.id);
    this.pending.delete(data.id);
    if (!p) return;
    if (data.error) p.reject(new Error(data.error)); else p.resolve(data.ok);
    if (w.busy) { w.busy = false; this.idle.push(w); this.#pump(); }
  }

  #pump() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.shift();
      const { msg, resolve, reject } = this.queue.shift();
      w.busy = true;
      this.#send(w, msg).then(resolve, reject);
    }
  }

  /** Drops every call still waiting for a worker; they reject with "cancelled". Running sims finish. */
  cancelQueued() {
    const q = this.queue.splice(0);
    for (const t of q) t.reject(new Error("cancelled"));
    return q.length;
  }

  call(type, arg) {
    return new Promise((resolve, reject) => {
      this.queue.push({ msg: { type, arg: typeof arg === "string" ? arg : JSON.stringify(arg) }, resolve, reject });
      this.#pump();
    });
  }
}
export const engine = new Engine();
