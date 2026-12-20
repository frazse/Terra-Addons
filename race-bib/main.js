// Race Bib — puts a race-number style bib with the rider's name on their lower back.
//
// How it works (engine internals, current Biketerra deploy — see ADDONS.md "Drawing
// into the game scene"):
//  - riders.js paints each rider's texture with appearance.js `paintRider({design,
//    seed, jersey})` (a 16x16 palette, or 512x512 when the rider has a jersey image)
//    and binds it at group 3 ("skinnedTextures") of the rider's body draw.
//  - Each frame we find the body draws in the render queue (pipeline "skinned"; the
//    body is pushed right before its bike, and both share one `bounds` array whose
//    centre is the rider's sim.position), call the same paintRider, scale it up to
//    1024 px, paint the bib onto the lower-back UV rect, and swap our bind group into
//    draw.groups[3]. The game's own group is remembered and put back when the bib
//    goes away (range, settings, cleanup).
// frame() must never throw: the game treats any exception as a fatal GPU failure.

const APPEARANCE = '/src/lib/3d/render/webgpu/riders/appearance.js';
const IMG_URL = '/src/lib/utils/img-url.js';
const DRAW = '/src/lib/3d/render/webgpu/engine/draw.js';
const BIKE_MODELS = '/src/lib/ride/riders/bike-models.js';
const GLB = '/src/lib/3d/render/webgpu/riders/glb.js';
const TEX = 1024;
const KEEP_UNSEEN = 300; // frames a body draw may go unseen (culled) before we let it go

let S = {
  placement: 'Jersey', nameFormat: 'Full name', uppercase: true, header: 'TERRA', accent: '#d81e2c',
  showMine: true, range: 40, maxBibs: 12,
};
let rev = 0;
let ended = false;
let failed = false;
let frameNo = 0;
let removeFeature = null;
let sampler = null;
let engine = null;
let featScope = null;
let mods = null;
const states = new Map(); // body draw -> state
const images = new Map(); // jersey url -> Promise<Image|null>
const logged = new Set();

function logOnce(key, ...args) {
  if (logged.has(key)) return;
  logged.add(key);
  terra.log(...args);
}

function applySettings(v) {
  if (!v) return;
  const next = Object.assign({}, S, v);
  next.range = Math.max(0, +next.range || 0);
  next.maxBibs = Math.max(0, Math.floor(+next.maxBibs || 0));
  S = next;
  rev++;
}
const readSettings = () => terra.settings.all().then(applySettings).catch(e => terra.log('settings unavailable', String(e)));

/* ── names ─────────────────────────────────────────────────────────────── */
const trim = v => String(v == null ? '' : v).trim();
function bibName(r) {
  const cfg = (r && r.config) || {}, ud = (r && r.userData) || {};
  const first = trim(ud.first_name != null ? ud.first_name : cfg.first_name);
  const last = trim(cfg.last_name != null ? cfg.last_name : ud.last_name);
  let name;
  switch (S.nameFormat) {
    case 'First name': name = first || last; break;
    case 'Last name': name = last || first; break;
    case 'Initial + last name': name = first && last ? first[0] + '. ' + last : (first || last); break;
    default: name = (first + ' ' + last).trim();
  }
  return S.uppercase ? name.toUpperCase() : name;
}
function bibOpts(name) {
  return { name, header: S.uppercase ? trim(S.header).toUpperCase() : trim(S.header), accent: S.accent || '#d81e2c' };
}

/* ── texture building ──────────────────────────────────────────────────── */
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
function loadImage(url) {
  let p = images.get(url);
  if (!p) {
    p = new Promise(res => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => res(null);
      img.crossOrigin = 'anonymous'; // same as the game's loader
      img.src = url;
    });
    images.set(url, p);
  }
  return p;
}
function jerseyUrl(design) {
  if (design.jersey_url) return design.jersey_url;
  if (design.jersey_slug && mods.imgUrl) return mods.imgUrl('jerseys', { id: design.jersey_slug });
  return null;
}

async function buildTexture(rider, name) {
  const design = rider.design || {};
  const seed = rider.sim.id + ':' + (rider.sim.generation ?? 0); // riders.js's seed
  const url = jerseyUrl(design);
  const jersey = url ? await loadImage(url) : null;
  const base = mods.paintRider({ design, seed, jersey });
  const canvas = makeCanvas(TEX, TEX);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false; // the game samples its texture with "nearest"
  ctx.drawImage(base, 0, 0, TEX, TEX);
  paintBibOnTexture(ctx, TEX, bibOpts(name), makeCanvas);
  return canvas;
}

function uploadGroup(canvas, size = TEX) {
  const dev = engine.device;
  const scope = featScope.child();
  const tex = dev.texture(scope, {
    label: 'race_bib', size: [size, size], format: 'rgba8unorm-srgb',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  dev.gpu.queue.copyExternalImageToTexture({ source: canvas }, { texture: tex }, [size, size]);
  sampler ??= dev.gpu.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
  const group = engine.bindGroup('skinnedTextures', [
    { binding: 0, resource: tex.createView() },
    { binding: 7, resource: sampler },
  ]);
  return { scope, group };
}

/* ── per-rider state ───────────────────────────────────────────────────── */
// st: { draw (body), bike (bike draw), rider, seen, dropped,
//       jersey bib: scope, group, gameGroup, key, wantKey, building, failedKey,
//       plate: { scope, group, draw, key, failedKey } }
function unapply(st) {
  if (st.group && st.draw.groups && st.draw.groups[3] === st.group && st.gameGroup) st.draw.groups[3] = st.gameGroup;
  st.scope?.release();
  st.scope = null;
  st.group = null;
  st.key = null;
  st.wantKey = null;
}

function build(st, key, name) {
  st.building = true;
  buildTexture(st.rider, name).then(canvas => {
    if (ended || st.dropped || st.wantKey !== key) return;
    const { scope, group } = uploadGroup(canvas);
    const g = st.draw.groups;
    if (g[3] !== st.group) st.gameGroup = g[3];
    g[3] = group;
    st.scope?.release();
    st.scope = scope;
    st.group = group;
    st.key = key;
  }).catch(e => {
    st.failedKey = key;
    logOnce('build', 'Race Bib: could not build a bib texture', String(e && e.stack || e));
  }).finally(() => { st.building = false; });
}

/* ── saddle plate: our own draw, skinned by the bike's bones ───────────── */
const PLATE_TEX = 512;
const LIGHT_JOINT = 7; // the bike rig's rear-light bone (Bike Type keeps it on its bikes)
const plateGeometries = new Map(); // bike model -> GPU geometry, or null = no plate on this bike
const plateShifts = new Map(); // bike model -> Promise<[dx, dy] | null>

// Centre of the rear light in a bike GLB's bind space, or null.
function lightCentre(glb) {
  const node = glb.nodes.find(n => n.skin >= 0);
  const prim = glb.meshes[node ? node.mesh : 0]?.primitives[0];
  if (!prim?.positions || !prim.skinIndices) return null;
  const P = prim.positions, J = prim.skinIndices;
  let x = 0, y = 0, n = 0;
  for (let i = 0; i < P.length / 3; i++) if (J[i * 4] === LIGHT_JOINT) { x += P[i * 3]; y += P[i * 3 + 1]; n++; }
  return n ? [x / n, y / n] : null;
}

// How far this bike's saddle sits from the stock road bike's (the plate layout is
// measured on that one). Bike Type's MTBs reuse the stock saddle + light, shifted,
// and its gravel bike is a stretched stock bike, so the light shows the shift.
function plateShift(model) {
  let p = plateShifts.get(model);
  if (!p) {
    p = (async () => {
      if (model === 'Canyon') return [0, 0];
      if (model === 'TerraRecumbent') return RECUMBENT_SHIFT;
      const catalog = mods.bikeModels;
      if (!catalog?.[model]?.src || !catalog.Canyon?.src) return null;
      const [stock, bike] = await Promise.all([mods.loadGlb(catalog.Canyon.src), mods.loadGlb(catalog[model].src)]);
      const a = lightCentre(stock), b = lightCentre(bike);
      if (!a || !b) return null;
      return [b[0] - a[0], b[1] - a[1]];
    })().catch(e => {
      logOnce('shift:' + model, 'Race Bib: no saddle plate position for bike ' + model, String(e));
      return null;
    });
    plateShifts.set(model, p);
  }
  return p;
}

// GPU geometry for this bike model: undefined while measuring, null = no plate.
function plateGeometryFor(model) {
  if (plateGeometries.has(model)) return plateGeometries.get(model);
  plateGeometries.set(model, undefined);
  plateShift(model).then(shift => {
    if (ended || plateGeometries.get(model) !== undefined) return;
    if (!shift) { plateGeometries.set(model, null); return; }
    const { P, M } = shiftPlate(shift[0], shift[1], PLATE_POSTS[model]);
    const m = plateMesh(P, M);
    plateGeometries.set(model, mods.createGeometry(engine.device, featScope, {
      label: 'race_bib_plate', vertices: [m.positions, m.normals, m.uvs, m.skin], indices: m.indices,
    }));
    if (model !== 'Canyon') terra.log('Race Bib: saddle plate on ' + model + ' shifted by ' + shift.map(v => v.toFixed(3)).join(', '));
  }).catch(e => {
    plateGeometries.set(model, null);
    logOnce('geom:' + model, 'Race Bib: could not build a saddle plate for ' + model, String(e));
  });
  return undefined;
}

function unapplyPlate(st) {
  const p = st.plate;
  p.scope?.release();
  p.scope = null;
  p.group = null;
  p.draw = null;
  p.key = null;
}

function buildPlate(st, key, name, geometry) {
  const p = st.plate;
  try {
    const canvas = makeCanvas(PLATE_TEX, PLATE_TEX);
    paintPlateTexture(canvas.getContext('2d'), PLATE_TEX, bibOpts(name), makeCanvas);
    const { scope, group } = uploadGroup(canvas, PLATE_TEX);
    const bike = st.bike;
    // Group 1 is the bike's own bones + material, so the plate follows the frame
    // and is lit like the bike.
    const draw = mods.createDraw({
      pipeline: 'skinned', geometry,
      groups: { 1: bike.groups[1], 3: group },
      shadowGroups: bike.shadowGroups, bounds: bike.bounds,
    });
    p.scope?.release();
    Object.assign(p, { scope, group, draw, key });
  } catch (e) {
    p.failedKey = key;
    logOnce('plate', 'Race Bib: could not build a saddle plate', String(e && e.stack || e));
  }
}

function listRiders(rc) {
  const out = [];
  if (rc.ego) out.push(rc.ego);
  if (rc.riders) for (const r of rc.riders) if (r && r !== rc.ego) out.push(r);
  return out;
}
function riderAt(bounds, riders) {
  const x = (bounds[0] + bounds[3]) / 2, y = (bounds[1] + bounds[4]) / 2, z = (bounds[2] + bounds[5]) / 2;
  for (const r of riders) {
    const p = r && r.sim && r.sim.position;
    if (p && Math.abs(p.x - x) < 0.01 && Math.abs(p.y - y) < 0.01 && Math.abs(p.z - z) < 0.01) return r;
  }
  return null;
}
function dist(a, b) {
  return a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : 0;
}

function tick(rq) {
  frameNo++;
  const draws = rq && rq.draws;
  const rc = window.btApp && window.btApp.riderController;
  if (!Array.isArray(draws) || !rc) return;
  const here = (rc.focalRider || rc.ego)?.sim?.position;
  const onJersey = S.placement !== 'Saddle plate';
  const onPlate = S.placement === 'Saddle plate' || S.placement === 'Both';
  let riders = null, active = 0, started = 0;
  const plates = [];
  for (const st of states.values()) if (st.group || st.plate.group) active++;

  for (let i = 0; i < draws.length - 1; i++) {
    const d = draws[i];
    if (!d || d.pipeline !== 'skinned' || !d.bounds || draws[i + 1].bounds !== d.bounds || !d.groups) continue;
    const bike = draws[++i]; // the next draw is this rider's bike
    let st = states.get(d);
    if (!st) {
      riders ??= listRiders(rc);
      const rider = riderAt(d.bounds, riders);
      if (!rider) continue;
      let model = 'Canyon';
      try { model = mods.getBikeModelName ? mods.getBikeModelName(rider) : 'Canyon'; } catch (e) { /* keep stock */ }
      st = { draw: d, bike, rider, model, scope: null, group: null, gameGroup: null, key: null, wantKey: null, building: false,
        plate: { scope: null, group: null, draw: null, key: null, failedKey: null } };
      states.set(d, st);
    }
    st.seen = frameNo;

    const r = st.rider;
    const has = !!(st.group || st.plate.group);
    const range = has ? S.range * 1.25 : S.range; // hysteresis
    const mine = r === rc.ego;
    const name = (mine && !S.showMine) ? '' : bibName(r);
    const want = name && (mine || S.range === 0 || dist(here, r.sim.position) <= range) && (has || active < S.maxBibs);
    if (!want) {
      if (has) active--;
      if (st.group) unapply(st);
      if (st.plate.group) unapplyPlate(st);
      st.wantKey = null;
      continue;
    }
    const key = name + '|' + rev;
    let counted = has;

    // Jersey bib
    if (onJersey) {
      st.wantKey = key;
      if (st.key !== key && !st.building && st.failedKey !== key && started < 1) {
        started++;
        if (!counted) { active++; counted = true; }
        build(st, key, name);
      }
      // The game re-binds its own texture when a jersey image arrives; take the slot back.
      if (st.group && d.groups[3] !== st.group) {
        st.gameGroup = d.groups[3];
        d.groups[3] = st.group;
      }
    } else if (st.group || st.building) {
      unapply(st);
    }

    // Saddle plate (not on the rowing / running rigs)
    if (onPlate && !r.sim.rowing && !r.sim.onFoot && bike.groups && bike.groups[1]) {
      const p = st.plate;
      const geometry = p.key !== key ? plateGeometryFor(st.model) : null;
      if (geometry && p.failedKey !== key && started < 1) {
        started++;
        if (!counted) { active++; counted = true; }
        buildPlate(st, key, name, geometry);
      }
      if (p.draw) {
        p.draw.castsShadow = bike.castsShadow;
        plates.push(p.draw);
      }
    } else if (st.plate.group) {
      unapplyPlate(st);
    }
  }
  for (const p of plates) draws.push(p);

  if (frameNo % 60 === 0) {
    for (const [d, st] of states) {
      if (frameNo - st.seen > KEEP_UNSEEN) {
        st.dropped = true;
        unapply(st);
        unapplyPlate(st);
        states.delete(d);
      }
    }
  }
}

/* ── boot ──────────────────────────────────────────────────────────────── */
function waitForBT(ms = 60000) {
  const t0 = performance.now();
  return new Promise((res, rej) => {
    const poke = () => {
      if (ended) return rej(new Error('ended'));
      if (window.btApp && typeof window.btApp.addFeature === 'function' && globalThis.__modules?.require) return res(window.btApp);
      if (performance.now() - t0 > ms) return rej(new Error('btApp not found'));
      setTimeout(poke, 250);
    };
    poke();
  });
}

function stopAll() {
  for (const st of states.values()) { st.dropped = true; unapply(st); unapplyPlate(st); }
  states.clear();
}

terra.onCleanup(() => {
  ended = true;
  stopAll(); // put the game's textures back before our scope (and textures) go away
  if (removeFeature) removeFeature();
});

terra.settings.onChange(readSettings);
try { terra.settings.preview(paintPreview); } catch (e) { /* older Terra core */ }

function paintPreview(slot) {
  if (!slot) return;
  const c = makeCanvas(360, 150);
  c.style.cssText = 'display:block;width:240px;height:100px;margin:4px 0';
  const draw = () => {
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    const name = bibName({ config: { first_name: 'Alex', last_name: 'Kim' } }) || 'ALEX KIM';
    paintBibCard(ctx, c.width, c.height, bibOpts(name));
  };
  draw();
  slot.appendChild(c);
  terra.settings.all().then(v => { applySettings(v); draw(); }).catch(() => {});
}

await readSettings();
const bt = await waitForBT().catch(e => { if (!ended) terra.log('Race Bib:', String(e)); return null; });
if (bt && !ended) {
  try {
    const appearance = globalThis.__modules.require(APPEARANCE);
    let imgUrl = null;
    try { imgUrl = globalThis.__modules.require(IMG_URL).imgUrl; } catch (e) { /* jersey_url still works */ }
    if (typeof appearance.paintRider !== 'function') throw new Error('paintRider not found');
    let draw = {};
    try { draw = globalThis.__modules.require(DRAW); } catch (e) { terra.log('Race Bib: saddle plate unavailable', String(e)); }
    let bikes = {}, glb = {};
    try { bikes = globalThis.__modules.require(BIKE_MODELS); } catch (e) { /* stock bike only */ }
    try { glb = globalThis.__modules.require(GLB); } catch (e) { /* stock bike only */ }
    mods = { paintRider: appearance.paintRider, imgUrl, createDraw: draw.createDraw, createGeometry: draw.createGeometry,
      getBikeModelName: bikes.getBikeModelName, bikeModels: bikes.default, loadGlb: glb.loadGlb };
  } catch (e) {
    terra.log('Race Bib: game rider modules not found (game update?)', String(e));
  }
  if (mods) {
    removeFeature = bt.addFeature((scope, env) => {
      // Called again when the game rebuilds its engine: the old draws and our old
      // textures go away with the old scope, so just forget them.
      for (const st of states.values()) st.dropped = true;
      states.clear();
      sampler = null;
      plateGeometries.clear();
      failed = false;
      featScope = scope;
      engine = env.engine;
      if (!engine || typeof engine.bindGroup !== 'function' || !engine.device?.gpu) {
        logOnce('engine', 'Race Bib: engine surface not found (game update?)');
        failed = true;
      }
      return {
        frame(frameState, renderQueue) {
          if (ended || failed) return;
          try { tick(renderQueue); }
          catch (e) {
            failed = true;
            try { stopAll(); } catch (_) { /* never throw into the render loop */ }
            logOnce('tick', 'Race Bib stopped after an error', String(e && e.stack || e));
          }
        },
      };
    });
    terra.log('Race Bib ready');
  }
}
