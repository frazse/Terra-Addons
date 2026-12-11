/* RunBike v0.2.5
 * Replaces Biketerra's default bike + seated cycling pose with a 3D Lopifit-style
 * treadmill bike and an animated standing/walking/running rider when Control mode
 * is set to "HR to Power" (or when activationMode is "always").
 *
 * - Strips the rider's default `bike` + `spoke` draws in `engine.render` (other riders untouched).
 * - Injects a depth-tested WebGPU draw into Biketerra's main color+depth render pass, plus
 *   casts a real shadow-map shadow via `pools.misc` (with planar MIN-blended fallback).
 * - Drives Biketerra's live 22-bone player avatar skeleton (kit, helmet, face, shadows)
 *   with a standing walk/jog/run gait cycle, coasting stance, and stopped idle pose.
 */
'use strict';

(async () => {
  const log = (...a) => {
    try { terra.log(...a); } catch { try { console.log('[runbike]', ...a); } catch {} }
  };

  if (window.__terraRunbikeCleanup) {
    try { window.__terraRunbikeCleanup(); } catch {}
  }

  const DEFAULTS = {
    activationMode: 'auto',     // 'auto' | 'always' | 'off'
    bikeStyle: 'treadmill',     // 'treadmill' | 'fliz' | 'runner'
    avatarMode: 'real',         // 'real' | 'stylized'
    motionCapture: 'accad-walk-cmu',
    gaitStyle: 'auto',          // 'auto' | 'walk' | 'run'
    colorSource: 'rider_bike',  // 'rider_bike' | 'custom'
    frameColor: '#1d4ed8',      // Lopifit cobalt blue
    trimColor: '#cbd5e1',       // Brushed silver deck rails, stem & cruiser bars
    bikeShadow: true,
    shadowAzimuth: 0,
  };

  let S = { ...DEFAULTS };
  try { S = { ...DEFAULTS, ...(await terra.settings.all()) }; } catch {}

  let cleaned = false;
  let unhookFeature = null;
  let unsubRide = null;
  let unsubNav = null;
  let rideChannel = null;
  let domObserver = null;
  let domScanTimer = null;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : lo));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0 || 1), 0, 1);
    return t * t * (3 - 2 * t);
  };

  function hexToRgb(hex, fallback) {
    if (Array.isArray(hex) && hex.length >= 3) {
      const s = (hex[0] > 1 || hex[1] > 1 || hex[2] > 1) ? (1 / 255) : 1;
      return [clamp(hex[0] * s, 0, 1), clamp(hex[1] * s, 0, 1), clamp(hex[2] * s, 0, 1)];
    }
    if (typeof hex === 'number' && Number.isFinite(hex) && hex >= 0) {
      const n = Math.floor(hex);
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
    const raw = String(hex || fallback || '#888888').trim().replace(/^#/, '');
    if (raw.length === 3) {
      const r = parseInt(raw[0] + raw[0], 16);
      const g = parseInt(raw[1] + raw[1], 16);
      const b = parseInt(raw[2] + raw[2], 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r / 255, g / 255, b / 255];
    }
    if (raw.length >= 6) {
      const r = parseInt(raw.slice(0, 2), 16);
      const g = parseInt(raw.slice(2, 4), 16);
      const b = parseInt(raw.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r / 255, g / 255, b / 255];
    }
    return [0.55, 0.55, 0.58];
  }

  function shadeRgb(c, f) {
    return [clamp(c[0] * f, 0, 1), clamp(c[1] * f, 0, 1), clamp(c[2] * f, 0, 1)];
  }

  function resolveRiderDesign(rider) {
    if (rider && rider.design && typeof rider.design === 'object') return rider.design;
    const rc = window.btApp && (window.btApp.riderController || window.btApp.rideController);
    if (rc) {
      if (rider === rc.ego && rc.focalRider && rc.focalRider.design) return rc.focalRider.design;
      const sim = (rider && rider.sim) || {};
      const id = sim.id ?? sim.athleteId ?? (rider && rider.id) ?? null;
      if (id != null && rc.humanFeed && rc.humanFeed.humans) {
        const h = rc.humanFeed.humans[id] || rc.humanFeed.humans[String(id)];
        if (h && h.design && typeof h.design === 'object') return h.design;
      }
    }
    return (rider && rider.design) || {};
  }

  /* ── 1. Control Mode ("HR to Power") Detection & Live Ride Telemetry ─────── */
  const hrControl = {
    mode: 'sim',
    active: false,
    egoSportRow: false,
    egoCadence: null,
  };

  function normText(s) {
    return String(s || '').replace(/[✓✔]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function scanControlModeDom() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    try {
      const opts = document.querySelectorAll('.menu-option');
      let foundMenuOption = false;
      for (let i = 0; i < opts.length; i++) {
        const opt = opts[i];
        const lblEl = opt.querySelector('.option-label');
        if (!lblEl) continue;
        if (normText(lblEl.textContent) !== 'control mode') continue;
        foundMenuOption = true;

        let valText = '';
        const activeDrop = opt.querySelector('.dropdown-option.active');
        if (activeDrop) {
          valText = normText(activeDrop.textContent);
        }
        if (!valText) {
          const valEl = opt.querySelector('.option-value');
          if (valEl) valText = normText(valEl.textContent);
        }

        if (valText) {
          const isHr = valText === 'hr to power' || valText === 'hr';
          if (isHr !== hrControl.active || valText !== hrControl.mode) {
            hrControl.mode = valText;
            hrControl.active = isHr;
            log(`control mode detected: "${valText}" (active=${isHr})`);
          }
        }
        break;
      }

      // If Control mode is NOT visible right now, check `.road-readout`:
      // Biketerra only mounts `.road-readout` for 'erg', 'gear', or Wattbike 'sim' (never 'hr').
      if (!foundMenuOption && hrControl.active) {
        const readout = document.querySelector('.road-readout');
        if (readout) {
          const rText = normText(readout.textContent);
          if (rText) {
            hrControl.mode = 'readout';
            hrControl.active = false;
            log('control mode left HR to Power (road-readout active)');
          }
        }
      }
    } catch {}
  }

  function scheduleControlModeScan() {
    scanControlModeDom();
    if (domScanTimer) return;
    domScanTimer = setTimeout(() => {
      domScanTimer = null;
      if (!cleaned) scanControlModeDom();
    }, 30);
  }

  function onDomInteraction() {
    try {
      if (hrControl.active || (typeof document !== 'undefined' && document.querySelector('.menu-option, .road-readout'))) {
        scheduleControlModeScan();
      }
    } catch {}
  }

  try {
    if (typeof document !== 'undefined') {
      document.addEventListener('click', onDomInteraction, true);
      document.addEventListener('keydown', onDomInteraction, true);
      const target = document.body || document.documentElement;
      if (target && typeof MutationObserver !== 'undefined') {
        domObserver = new MutationObserver(() => {
          try {
            if (hrControl.active || document.querySelector('.menu-option, .road-readout')) {
              scheduleControlModeScan();
            }
          } catch {}
        });
        domObserver.observe(target, { childList: true, subtree: true, characterData: true });
      }
      scanControlModeDom();
    }
  } catch {}

  function onRideBroadcastFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    const sp = frame.sport ?? (frame.ego && frame.ego.sport);
    hrControl.egoSportRow = sp === 1 || sp === '1' || sp === 'row' || sp === 'rowing';
    hrControl.egoCadence = (frame.ego && frame.ego.cadence !== null && frame.ego.cadence !== undefined &&
      frame.ego.cadence !== '' && Number.isFinite(+frame.ego.cadence))
      ? Math.max(0, +frame.ego.cadence)
      : null;
  }

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      rideChannel = new BroadcastChannel('biketerra-ride');
      rideChannel.onmessage = (e) => {
        if (e && e.data) onRideBroadcastFrame(e.data);
      };
    }
  } catch {}

  try {
    if (terra.ride) {
      if (typeof terra.ride.latest === 'function') {
        const seed = terra.ride.latest();
        if (seed) onRideBroadcastFrame(seed);
      }
      if (typeof terra.ride.onRide === 'function') {
        unsubRide = terra.ride.onRide(onRideBroadcastFrame);
      }
    }
  } catch {}

  try {
    if (typeof terra.onNavigate === 'function') {
      unsubNav = terra.onNavigate(() => {
        // Biketerra resets Control mode to 'sim' when entering/reloading a ride
        hrControl.mode = 'sim';
        hrControl.active = false;
        scheduleControlModeScan();
      });
    }
  } catch {}

  function getRunbikeRiders(rc) {
    if (!rc || S.activationMode === 'off') return [];
    const target = rc.ego || rc.focalRider || null;
    if (!target || !target.sim || target._isTerraGhost || target.sim.curLod === 0) return [];
    if (S.activationMode === 'always') return [target];
    // 'auto': activate when Biketerra's Control mode is set to 'HR to Power'
    // (yield if user is actively rowing with sport === 1)
    if (!hrControl.active || hrControl.egoSportRow) return [];
    return [target];
  }

  /* ── 2. Dynamic Mesh Builder (Pre-allocated Zero-GC Typed Arrays) ─────────── */
  // Vertex stride = 10 floats (40 bytes): pos(3), norm(3), color(3), shine(1)
  const MAX_VERTS = 16384;
  const MAX_INDICES = 65536;
  const vertData = new Float32Array(MAX_VERTS * 10);
  const idxData = new Uint32Array(MAX_INDICES);
  let vertCount = 0;
  let idxCount = 0;

  const shadowMisc = {
    disabled: false,
    misc: null,
    handle: null,
    dataMap: null,
    posOut: null,
    normOut: null,
    bounds: [0, 0, 0, 0, 0, 0],
    draw: null,
    uploading: false,
    lastUploadMs: 0,
  };

  function slabsHas(slabs, slab) {
    if (!slabs || !slab) return false;
    if (typeof slabs.has === 'function') return slabs.has(slab);
    if (Array.isArray(slabs)) return slabs.indexOf(slab) !== -1;
    return false;
  }

  function ensureShadowMiscAllocated(scope, eng) {
    if (shadowMisc.disabled || shadowMisc.handle) return !!shadowMisc.handle;
    const misc = eng && eng.pools && eng.pools.misc;
    if (!misc || !misc.slabs || !misc.format || !Array.isArray(misc.format.buffers) ||
        typeof misc.allocate !== 'function' || typeof misc.upload !== 'function') {
      return false;
    }
    let handle;
    try {
      handle = misc.allocate(scope, MAX_VERTS, MAX_INDICES);
    } catch (e) {
      log('misc.allocate for RunBike shadow failed:', e);
      shadowMisc.disabled = true;
      return false;
    }
    if (!handle) return false;

    const dataMap = {};
    let posOut = null;
    let normOut = null;
    for (const buf of misc.format.buffers) {
      for (const attr of (buf.attributes || [])) {
        const comp = attr.components || 3;
        const field = attr.field;
        if (!field) continue;
        const arr = new Float32Array(MAX_VERTS * comp);
        if (comp === 3 && !posOut) {
          posOut = arr;
        } else if (comp === 3 && !normOut) {
          normOut = arr;
        }
        dataMap[field] = arr;
      }
    }
    if (!posOut) {
      shadowMisc.disabled = true;
      return false;
    }
    shadowMisc.misc = misc;
    shadowMisc.handle = handle;
    shadowMisc.dataMap = dataMap;
    shadowMisc.posOut = posOut;
    shadowMisc.normOut = normOut;
    log('allocated pools.misc handle for real RunBike shadow map');
    return true;
  }

  function uploadAndBuildShadowMiscDraw(draws, ox, oz) {
    if (!shadowMisc.handle || !shadowMisc.misc || vertCount <= 0 || idxCount <= 0) return null;
    const slabs = shadowMisc.misc.slabs;
    let ref = null;
    for (let i = 0; i < draws.length; i++) {
      const d = draws[i];
      if (d && d.geometry && slabsHas(slabs, d.geometry.slab) && d.pipeline && d.groups) {
        ref = d;
        break;
      }
    }
    if (!ref) return null;

    const po = shadowMisc.posOut;
    const no = shadowMisc.normOut;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (let i = 0; i < vertCount; i++) {
      const s = i * 10;
      const d3 = i * 3;
      const wx = vertData[s] + ox;
      const wy = vertData[s + 1];
      const wz = vertData[s + 2] + oz;
      po[d3] = wx;
      po[d3 + 1] = wy;
      po[d3 + 2] = wz;
      if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
      if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
      if (no) {
        no[d3]     = vertData[s + 3];
        no[d3 + 1] = vertData[s + 4];
        no[d3 + 2] = vertData[s + 5];
      }
    }
    for (let i = vertCount; i < MAX_VERTS; i++) {
      const d3 = i * 3;
      po[d3] = minX; po[d3 + 1] = minY; po[d3 + 2] = minZ;
    }
    for (let i = idxCount; i < MAX_INDICES; i++) {
      idxData[i] = 0;
    }

    shadowMisc.bounds[0] = minX; shadowMisc.bounds[1] = minY; shadowMisc.bounds[2] = minZ;
    shadowMisc.bounds[3] = maxX; shadowMisc.bounds[4] = maxY; shadowMisc.bounds[5] = maxZ;

    const now = performance.now();
    if (!shadowMisc.uploading || (now - shadowMisc.lastUploadMs) > 120) {
      shadowMisc.uploading = true;
      shadowMisc.lastUploadMs = now;
      try {
        const payload = { ...shadowMisc.dataMap, indices: idxData };
        const res = shadowMisc.misc.upload(shadowMisc.handle, payload, { ox: 0, oz: 0 });
        if (res && typeof res.then === 'function') {
          res.then(() => { shadowMisc.uploading = false; }, () => { shadowMisc.uploading = false; });
        } else {
          shadowMisc.uploading = false;
        }
      } catch {
        shadowMisc.uploading = false;
      }
    }

    if (!shadowMisc.draw) {
      shadowMisc.draw = {
        pipeline: ref.pipeline,
        index: ref.index,
        geometry: shadowMisc.handle,
        instances: null,
        groups: ref.groups,
        shadowGroups: ref.shadowGroups ?? null,
        bounds: shadowMisc.bounds,
        shadowIndex: ref.shadowIndex ?? 0,
        castsShadow: true,
        shadowOnly: true,
      };
    } else {
      shadowMisc.draw.pipeline = ref.pipeline;
      shadowMisc.draw.index = ref.index;
      shadowMisc.draw.groups = ref.groups;
      shadowMisc.draw.shadowGroups = ref.shadowGroups ?? null;
      shadowMisc.draw.shadowIndex = ref.shadowIndex ?? 0;
      shadowMisc.draw.bounds = shadowMisc.bounds;
      shadowMisc.draw.castsShadow = true;
      shadowMisc.draw.shadowOnly = true;
    }
    return shadowMisc.draw;
  }

  // Current world basis for target rider (+X Right, +Y Up, +Z Back -> origin-rel world)
  const basis = {
    ox: 0, oy: 0, oz: 0,
    rx: 1, ry: 0, rz: 0,
    ux: 0, uy: 1, uz: 0,
    bx: 0, by: 0, bz: 1,
  };

  function beginMesh() {
    vertCount = 0;
    idxCount = 0;
  }

  function pushVert(lx, ly, lz, lnx, lny, lnz, col, shine) {
    if (vertCount >= MAX_VERTS) return vertCount - 1;
    const i = vertCount * 10;
    vertData[i]     = basis.ox + basis.rx * lx + basis.ux * ly + basis.bx * lz;
    vertData[i + 1] = basis.oy + basis.ry * lx + basis.uy * ly + basis.by * lz;
    vertData[i + 2] = basis.oz + basis.rz * lx + basis.uz * ly + basis.bz * lz;
    vertData[i + 3] = basis.rx * lnx + basis.ux * lny + basis.bx * lnz;
    vertData[i + 4] = basis.ry * lnx + basis.uy * lny + basis.by * lnz;
    vertData[i + 5] = basis.rz * lnx + basis.uz * lny + basis.bz * lnz;
    vertData[i + 6] = col[0];
    vertData[i + 7] = col[1];
    vertData[i + 8] = col[2];
    vertData[i + 9] = shine;
    return vertCount++;
  }

  function pushTriIdx(a, b, c) {
    if (idxCount + 3 > MAX_INDICES) return;
    idxData[idxCount++] = a;
    idxData[idxCount++] = b;
    idxData[idxCount++] = c;
  }

  function pushQuad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, nx, ny, nz, col, shine) {
    const i0 = pushVert(ax, ay, az, nx, ny, nz, col, shine);
    const i1 = pushVert(bx, by, bz, nx, ny, nz, col, shine);
    const i2 = pushVert(cx, cy, cz, nx, ny, nz, col, shine);
    const i3 = pushVert(dx, dy, dz, nx, ny, nz, col, shine);
    pushTriIdx(i0, i1, i2);
    pushTriIdx(i0, i2, i3);
  }

  function orthonormalBasis(fx, fy, fz) {
    let ux = Math.abs(fx) < 0.85 ? 1 : 0;
    let uy = Math.abs(fx) < 0.85 ? 0 : 1;
    let uz = 0;
    let vx = fy * uz - fz * uy;
    let vy = fz * ux - fx * uz;
    let vz = fx * uy - fy * ux;
    const vl = Math.hypot(vx, vy, vz) || 1;
    vx /= vl; vy /= vl; vz /= vl;
    ux = vy * fz - vz * fy;
    uy = vz * fx - vx * fz;
    uz = vx * fy - vy * fx;
    return [ux, uy, uz, vx, vy, vz];
  }

  function addBoxBeam(x0, y0, z0, x1, y1, z1, hw, ht, col, shine) {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return;
    const fx = dx / len, fy = dy / len, fz = dz / len;
    const [ux, uy, uz, vx, vy, vz] = orthonormalBasis(fx, fy, fz);

    const p = (bx, by, bz, su, sv) => [
      bx + ux * su * hw + vx * sv * ht,
      by + uy * su * hw + vy * sv * ht,
      bz + uz * su * hw + vz * sv * ht,
    ];
    const a0 = p(x0, y0, z0, -1, -1);
    const b0 = p(x0, y0, z0,  1, -1);
    const c0 = p(x0, y0, z0,  1,  1);
    const d0 = p(x0, y0, z0, -1,  1);
    const a1 = p(x1, y1, z1, -1, -1);
    const b1 = p(x1, y1, z1,  1, -1);
    const c1 = p(x1, y1, z1,  1,  1);
    const d1 = p(x1, y1, z1, -1,  1);

    pushQuad(d0[0], d0[1], d0[2], c0[0], c0[1], c0[2], b0[0], b0[1], b0[2], a0[0], a0[1], a0[2], -fx, -fy, -fz, col, shine);
    pushQuad(a1[0], a1[1], a1[2], b1[0], b1[1], b1[2], c1[0], c1[1], c1[2], d1[0], d1[1], d1[2], fx, fy, fz, col, shine);
    pushQuad(a0[0], a0[1], a0[2], b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], a1[0], a1[1], a1[2], -vx, -vy, -vz, col, shine);
    pushQuad(b0[0], b0[1], b0[2], c0[0], c0[1], c0[2], c1[0], c1[1], c1[2], b1[0], b1[1], b1[2], ux, uy, uz, col, shine);
    pushQuad(c0[0], c0[1], c0[2], d0[0], d0[1], d0[2], d1[0], d1[1], d1[2], c1[0], c1[1], c1[2], vx, vy, vz, col, shine);
    pushQuad(d0[0], d0[1], d0[2], a0[0], a0[1], a0[2], a1[0], a1[1], a1[2], d1[0], d1[1], d1[2], -ux, -uy, -uz, col, shine);
  }

  // Smooth continuous chamfered laminated beam along polyline pts = [[x,y,z,hw,ht], ...]
  function addSmoothBoxArch(pts, col, shine, capStart, capEnd) {
    if (!pts || pts.length < 2) return;
    const n = pts.length;
    const rings = [];
    for (let i = 0; i < n; i++) {
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(n - 1, i + 1)];
      let fx = pNext[0] - pPrev[0], fy = pNext[1] - pPrev[1], fz = pNext[2] - pPrev[2];
      const fl = Math.hypot(fx, fy, fz) || 1;
      fx /= fl; fy /= fl; fz /= fl;

      // Lateral vector u closest to +X, perpendicular to tangent f
      let ux = 1 - fx * fx, uy = -fx * fy, uz = -fx * fz;
      const ul = Math.hypot(ux, uy, uz);
      if (ul < 1e-4) {
        ux = 0; uy = 1; uz = 0;
      } else {
        ux /= ul; uy /= ul; uz /= ul;
      }
      // Normal vector v = f x u (makes (u, v, f) right-handed: u x v = f)
      const vx = fy * uz - fz * uy;
      const vy = fz * ux - fx * uz;
      const vz = fx * uy - fy * ux;

      const hw = pts[i][3], ht = pts[i][4];
      const cx = hw * 0.72, cy = ht * 0.72;
      const profile = [
        [-cx, -ht], [ cx, -ht],
        [ hw, -cy], [ hw,  cy],
        [ cx,  ht], [-cx,  ht],
        [-hw,  cy], [-hw, -cy],
      ];
      const ring = [];
      for (let k = 0; k < 8; k++) {
        const su = profile[k][0], sv = profile[k][1];
        ring.push([
          pts[i][0] + ux * su + vx * sv,
          pts[i][1] + uy * su + vy * sv,
          pts[i][2] + uz * su + vz * sv,
        ]);
      }
      rings.push({ ring, f: [fx, fy, fz], u: [ux, uy, uz], v: [vx, vy, vz] });
    }

    const sideDirs = [
      [0, -1], [0.707, -0.707], [1, 0], [0.707, 0.707],
      [0,  1], [-0.707, 0.707], [-1, 0], [-0.707, -0.707],
    ];
    for (let i = 0; i < n - 1; i++) {
      const r0 = rings[i], r1 = rings[i + 1];
      const umx = (r0.u[0] + r1.u[0]) * 0.5, umy = (r0.u[1] + r1.u[1]) * 0.5, umz = (r0.u[2] + r1.u[2]) * 0.5;
      const vmx = (r0.v[0] + r1.v[0]) * 0.5, vmy = (r0.v[1] + r1.v[1]) * 0.5, vmz = (r0.v[2] + r1.v[2]) * 0.5;
      for (let k = 0; k < 8; k++) {
        const kn = (k + 1) % 8;
        const a0 = r0.ring[k], b0 = r0.ring[kn];
        const a1 = r1.ring[k], b1 = r1.ring[kn];
        let nx = umx * sideDirs[k][0] + vmx * sideDirs[k][1];
        let ny = umy * sideDirs[k][0] + vmy * sideDirs[k][1];
        let nz = umz * sideDirs[k][0] + vmz * sideDirs[k][1];
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        pushQuad(a0[0], a0[1], a0[2], b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], a1[0], a1[1], a1[2], nx, ny, nz, col, shine);
      }
    }
    if (capStart) {
      const r0 = rings[0];
      const c = pts[0];
      const ci = pushVert(c[0], c[1], c[2], -r0.f[0], -r0.f[1], -r0.f[2], col, shine);
      for (let k = 0; k < 8; k++) {
        const kn = (k + 1) % 8;
        const v0 = pushVert(r0.ring[kn][0], r0.ring[kn][1], r0.ring[kn][2], -r0.f[0], -r0.f[1], -r0.f[2], col, shine);
        const v1 = pushVert(r0.ring[k][0], r0.ring[k][1], r0.ring[k][2], -r0.f[0], -r0.f[1], -r0.f[2], col, shine);
        pushTriIdx(ci, v0, v1);
      }
    }
    if (capEnd) {
      const r1 = rings[n - 1];
      const c = pts[n - 1];
      const ci = pushVert(c[0], c[1], c[2], r1.f[0], r1.f[1], r1.f[2], col, shine);
      for (let k = 0; k < 8; k++) {
        const kn = (k + 1) % 8;
        const v0 = pushVert(r1.ring[k][0], r1.ring[k][1], r1.ring[k][2], r1.f[0], r1.f[1], r1.f[2], col, shine);
        const v1 = pushVert(r1.ring[kn][0], r1.ring[kn][1], r1.ring[kn][2], r1.f[0], r1.f[1], r1.f[2], col, shine);
        pushTriIdx(ci, v0, v1);
      }
    }
  }

  function addAxisBox(xMin, xMax, yMin, yMax, zMin, zMax, col, shine) {
    const cx = (xMin + xMax) * 0.5;
    const cy = (yMin + yMax) * 0.5;
    const hw = (xMax - xMin) * 0.5;
    const ht = (yMax - yMin) * 0.5;
    const a0 = [cx - hw, cy - ht, zMin], b0 = [cx + hw, cy - ht, zMin];
    const c0 = [cx + hw, cy + ht, zMin], d0 = [cx - hw, cy + ht, zMin];
    const a1 = [cx - hw, cy - ht, zMax], b1 = [cx + hw, cy - ht, zMax];
    const c1 = [cx + hw, cy + ht, zMax], d1 = [cx - hw, cy + ht, zMax];
    pushQuad(d0[0], d0[1], d0[2], c0[0], c0[1], c0[2], b0[0], b0[1], b0[2], a0[0], a0[1], a0[2],  0,  0, -1, col, shine);
    pushQuad(a1[0], a1[1], a1[2], b1[0], b1[1], b1[2], c1[0], c1[1], c1[2], d1[0], d1[1], d1[2],  0,  0,  1, col, shine);
    pushQuad(a0[0], a0[1], a0[2], b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], a1[0], a1[1], a1[2],  0, -1,  0, col, shine);
    pushQuad(b0[0], b0[1], b0[2], c0[0], c0[1], c0[2], c1[0], c1[1], c1[2], b1[0], b1[1], b1[2],  1,  0,  0, col, shine);
    pushQuad(c0[0], c0[1], c0[2], d0[0], d0[1], d0[2], d1[0], d1[1], d1[2], c1[0], c1[1], c1[2],  0,  1,  0, col, shine);
    pushQuad(d0[0], d0[1], d0[2], a0[0], a0[1], a0[2], a1[0], a1[1], a1[2], d1[0], d1[1], d1[2], -1,  0,  0, col, shine);
  }

  function addLimb(x0, y0, z0, x1, y1, z1, r0, r1, segs, col, shine) {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return;
    const fx = dx / len, fy = dy / len, fz = dz / len;
    const [ux, uy, uz, vx, vy, vz] = orthonormalBasis(fx, fy, fz);

    const base0 = vertCount;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = ux * ca + vx * sa;
      const ny = uy * ca + vy * sa;
      const nz = uz * ca + vz * sa;
      pushVert(x0 + nx * r0, y0 + ny * r0, z0 + nz * r0, nx, ny, nz, col, shine);
      pushVert(x1 + nx * r1, y1 + ny * r1, z1 + nz * r1, nx, ny, nz, col, shine);
    }
    for (let i = 0; i < segs; i++) {
      const next = (i + 1) % segs;
      const a0 = base0 + i * 2;
      const a1 = a0 + 1;
      const b0 = base0 + next * 2;
      const b1 = b0 + 1;
      pushTriIdx(a0, b0, b1);
      pushTriIdx(a0, b1, a1);
    }
  }

  function addEllipsoid(cx, cy, cz, rx, ry, rz, rings, segs, col, shine, pitchRad) {
    const cp = pitchRad ? Math.cos(pitchRad) : 1;
    const sp = pitchRad ? Math.sin(pitchRad) : 0;
    const base = vertCount;
    for (let r = 0; r <= rings; r++) {
      const phi = (r / rings) * Math.PI;
      const sphi = Math.sin(phi), cphi = Math.cos(phi);
      for (let s = 0; s < segs; s++) {
        const th = (s / segs) * Math.PI * 2;
        const sx = sphi * Math.cos(th);
        const sy = cphi;
        const sz = sphi * Math.sin(th);
        const py0 = sy * ry;
        const pz0 = sz * rz;
        const px = cx + sx * rx;
        const py = cy + py0 * cp - pz0 * sp;
        const pz = cz + py0 * sp + pz0 * cp;
        const nny = sy * cp - sz * sp;
        const nnz = sy * sp + sz * cp;
        pushVert(px, py, pz, sx, nny, nnz, col, shine);
      }
    }
    for (let r = 0; r < rings; r++) {
      for (let s = 0; s < segs; s++) {
        const sn = (s + 1) % segs;
        const a = base + r * segs + s;
        const b = base + r * segs + sn;
        const c = base + (r + 1) * segs + s;
        const d = base + (r + 1) * segs + sn;
        pushTriIdx(a, c, d);
        pushTriIdx(a, d, b);
      }
    }
  }

  function addWheel(cx, cy, cz, rOuter, spinRad, steerRad, pivotZ, spokeCount, hasRotor, tireCol, rimCol, hubCol) {
    const cs = Math.cos(steerRad), ss = Math.sin(steerRad);
    const toSteer = (lx, ly, lz) => {
      const dz = lz - pivotZ;
      return [
        cx + lx * cs + dz * ss,
        cy + ly,
        pivotZ + (cz - pivotZ) - lx * ss + dz * cs,
      ];
    };
    const toSteerW = (lx, ly, lz) => [
      cx + lx * cs + lz * ss,
      cy + ly,
      cz - lx * ss + lz * cs,
    ];
    const toSteerN = (nx, ny, nz) => [
      nx * cs + nz * ss,
      ny,
      -nx * ss + nz * cs,
    ];

    const segs = 20;
    const addRing = (rOut, rIn, halfW, xOff, col, shine) => {
      for (let i = 0; i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2;
        const a1 = ((i + 1) / segs) * Math.PI * 2;
        const c0 = Math.cos(a0), s0 = Math.sin(a0);
        const c1 = Math.cos(a1), s1 = Math.sin(a1);
        const nyM = Math.sin((a0 + a1) * 0.5);
        const nzM = Math.cos((a0 + a1) * 0.5);

        const r0i = toSteerW(xOff + halfW, s0 * rIn, c0 * rIn);
        const r0o = toSteerW(xOff + halfW, s0 * rOut, c0 * rOut);
        const r1o = toSteerW(xOff + halfW, s1 * rOut, c1 * rOut);
        const r1i = toSteerW(xOff + halfW, s1 * rIn, c1 * rIn);
        const l0i = toSteerW(xOff - halfW, s0 * rIn, c0 * rIn);
        const l0o = toSteerW(xOff - halfW, s0 * rOut, c0 * rOut);
        const l1o = toSteerW(xOff - halfW, s1 * rOut, c1 * rOut);
        const l1i = toSteerW(xOff - halfW, s1 * rIn, c1 * rIn);

        const nr = toSteerN(1, 0, 0);
        const nl = toSteerN(-1, 0, 0);
        const no = toSteerN(0, nyM, nzM);
        const ni = toSteerN(0, -nyM, -nzM);

        pushQuad(r0i[0], r0i[1], r0i[2], r0o[0], r0o[1], r0o[2], r1o[0], r1o[1], r1o[2], r1i[0], r1i[1], r1i[2], nr[0], nr[1], nr[2], col, shine);
        pushQuad(l1i[0], l1i[1], l1i[2], l1o[0], l1o[1], l1o[2], l0o[0], l0o[1], l0o[2], l0i[0], l0i[1], l0i[2], nl[0], nl[1], nl[2], col, shine);
        pushQuad(l0o[0], l0o[1], l0o[2], l1o[0], l1o[1], l1o[2], r1o[0], r1o[1], r1o[2], r0o[0], r0o[1], r0o[2], no[0], no[1], no[2], col, shine);
        pushQuad(r0i[0], r0i[1], r0i[2], r1i[0], r1i[1], r1i[2], l1i[0], l1i[1], l1i[2], l0i[0], l0i[1], l0i[2], ni[0], ni[1], ni[2], col, shine);
      }
    };

    const rRimOut = rOuter - 0.028;
    const rRimIn = rOuter - 0.050;
    addRing(rOuter, rRimOut, 0.022, 0, tireCol, 0.08);
    addRing(rRimOut, rRimIn, 0.016, 0, rimCol, 0.85);

    if (hasRotor) {
      addRing(0.082, 0.052, 0.0025, -0.036, rimCol, 0.90);
      for (let i = 0; i < 6; i++) {
        const a = spinRad + (i / 6) * Math.PI * 2;
        const p0 = toSteerW(-0.036, Math.sin(a) * 0.022, Math.cos(a) * 0.022);
        const p1 = toSteerW(-0.036, Math.sin(a + 0.35) * 0.056, Math.cos(a + 0.35) * 0.056);
        addBoxBeam(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], 0.003, 0.003, rimCol, 0.85);
      }
    }

    const hL = toSteerW(-0.048, 0, 0);
    const hR = toSteerW( 0.048, 0, 0);
    addLimb(hL[0], hL[1], hL[2], hR[0], hR[1], hR[2], 0.024, 0.024, 8, hubCol, 0.5);

    const spokeCol = shadeRgb(rimCol, 0.88);
    for (let i = 0; i < spokeCount; i++) {
      const a = spinRad + (i / spokeCount) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const sx = (i % 2 === 0 ? 0.024 : -0.024);
      const p0 = toSteerW(sx, 0, 0);
      const p1 = toSteerW(0, sa * rRimIn, ca * rRimIn);
      addBoxBeam(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], 0.0035, 0.0035, spokeCol, 0.8);
    }
    void toSteer;
  }

  function addFenderArc(cx, cy, cz, rFend, halfW, thick, aStart, aEnd, segs, transformPt, col, shine) {
    for (let i = 0; i < segs; i++) {
      const a0 = lerp(aStart, aEnd, i / segs);
      const a1 = lerp(aStart, aEnd, (i + 1) / segs);
      const y0 = cy + Math.sin(a0) * rFend, z0 = cz + Math.cos(a0) * rFend;
      const y1 = cy + Math.sin(a1) * rFend, z1 = cz + Math.cos(a1) * rFend;
      const p0 = transformPt ? transformPt(cx, y0, z0) : [cx, y0, z0];
      const p1 = transformPt ? transformPt(cx, y1, z1) : [cx, y1, z1];
      addBoxBeam(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], halfW, thick, col, shine);
    }
  }

  /* ── 3. Analytical 2-Bone IK Solver ───────────────────────────────────────── */
  function solveTwoBoneIK(ax, ay, az, bx, by, bz, L1, L2, px, py, pz) {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const rawD = Math.hypot(dx, dy, dz);
    const minD = Math.abs(L1 - L2) + 0.015;
    const maxD = L1 + L2 - 0.0015;
    const d = clamp(rawD, minD, maxD);
    const invD = rawD > 1e-5 ? (1 / rawD) : 1;
    const fx = dx * invD, fy = dy * invD, fz = dz * invD;

    const dot = px * fx + py * fy + pz * fz;
    let ox = px - fx * dot;
    let oy = py - fy * dot;
    let oz = pz - fz * dot;
    const ol = Math.hypot(ox, oy, oz);
    if (ol > 1e-5) {
      ox /= ol; oy /= ol; oz /= ol;
    } else {
      ox = 0; oy = 0; oz = -1;
    }

    const cosA = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
    const along = L1 * cosA;
    const perp = L1 * Math.sqrt(Math.max(0, 1 - cosA * cosA));
    return [
      ax + fx * along + ox * perp,
      ay + fy * along + oy * perp,
      az + fz * along + oz * perp,
    ];
  }

  /* ── 4. Walking / Running Telemetry & Gait Kinematics ─────────────────────── */
  const WHEEL_FRONT_R = 0.340;
  const WHEEL_REAR_R = 0.245;
  const DECK_TOP_Y = 0.225;
  const HIP_Z_BASE = -0.088;
  const FOOT_ANKLE_H = 0.105;
  const SPRINT_START_SPEED = 32 / 3.6;
  const SPRINT_FULL_SPEED = 40 / 3.6;
  // CMU 16_48 and 16_49 lean about 9–11 degrees through the active veer.
  // Keep the visual lean smaller on Terra's faster road curves.
  const RUNNER_MAX_CORNER_LEAN = Math.PI / 30;
  const FOOT_HEEL_Z = 0.058;
  const FOOT_TOE_Z = -0.178;
  const FLIZ_FRONT_OFFSET = -0.145;
  const FLIZ_REAR_R = 0.350;
  const FLIZ_FRAME_RISE = 0.043;

  function flizFrameY(y) {
    return y + FLIZ_FRAME_RISE * smoothstep(0.37, 0.76, y);
  }

  function flizGrip(side, steerPt) {
    return [
      steerPt(side * 0.145, 0.878, -0.388),
      steerPt(side * 0.265, 0.870, -0.368),
    ];
  }

  const anim = {
    lastMs: 0,
    lastDt: 1 / 60,
    spm: 0,
  };
  const riderStates = new WeakMap();

  function getRiderState(rider) {
    let st = riderStates.get(rider);
    if (!st) {
      st = {
        phase: 0.12,
        crankPhase: 0.75,
        beltPhase: 0,
        wheelSpinFront: 0,
        wheelSpinRear: 0,
        activeBlend: 0,
        idleBlend: 1,
        runBlend: 0,
        sprintBlend: 0,
        runnerCornerLean: 0,
        runnerTightness: 0,
        strideScale: 1,
        speedLean: 0,
        strideHz: 0,
        spm: 0,
        lastHeading: null,
        smoothSteer: 0,
        smoothLean: -0.105,
        bonesBuf: null,
        nativeLean: 0,
      };
      riderStates.set(rider, st);
    }
    return st;
  }

  const domStatCache = {
    lastScanMs: 0,
    cadNode: null,
    pwrNode: null,
    hrNode: null,
  };

  function refreshDomStatNodes(now) {
    if (domStatCache.cadNode && domStatCache.cadNode.isConnected &&
        domStatCache.pwrNode && domStatCache.pwrNode.isConnected &&
        domStatCache.hrNode && domStatCache.hrNode.isConnected) {
      return;
    }
    if ((now - domStatCache.lastScanMs) < 250) return;
    domStatCache.lastScanMs = now;
    domStatCache.cadNode = null;
    domStatCache.pwrNode = null;
    domStatCache.hrNode = null;
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const cells = document.querySelectorAll('.stat-cell');
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const valNode = cell.querySelector('.stat-value');
      const unitNode = cell.querySelector('.stat-unit');
      if (!valNode || !unitNode) continue;
      const unit = (unitNode.textContent || unitNode.innerText || '').trim().toLowerCase();
      if (unit === 'spm' || unit === 'rpm') {
        domStatCache.cadNode = valNode;
      } else if (unit === 'w') {
        domStatCache.pwrNode = valNode;
      } else if (unit === 'bpm') {
        domStatCache.hrNode = valNode;
      }
    }
  }

  function readDomTelemetry(now) {
    refreshDomStatNodes(now);
    const hasCadence = !!(domStatCache.cadNode && domStatCache.cadNode.isConnected);
    const hasPower = !!(domStatCache.pwrNode && domStatCache.pwrNode.isConnected);
    const hasHr = !!(domStatCache.hrNode && domStatCache.hrNode.isConnected);
    const rawCad = hasCadence ? parseFloat(domStatCache.cadNode.textContent || domStatCache.cadNode.innerText || '') : NaN;
    const rawPwr = hasPower ? parseFloat(domStatCache.pwrNode.textContent || domStatCache.pwrNode.innerText || '') : NaN;
    const rawHr = hasHr ? parseFloat(domStatCache.hrNode.textContent || domStatCache.hrNode.innerText || '') : NaN;
    return {
      hasCadence: hasCadence && Number.isFinite(rawCad),
      cadence: Number.isFinite(rawCad) ? Math.max(0, rawCad) : 0,
      hasPower: hasPower && Number.isFinite(rawPwr),
      power: Number.isFinite(rawPwr) ? Math.max(0, rawPwr) : 0,
      hasHr: hasHr && Number.isFinite(rawHr),
      hr: Number.isFinite(rawHr) ? Math.max(0, rawHr) : 0,
    };
  }

  function hermite(p0, p1, m0, m1, t) {
    const t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1;
  }

  function stepRiderAnimation(rider, st, dt, isEgo) {
    const sim = rider && rider.sim;
    const speed = (sim && Number.isFinite(sim.speed)) ? Math.max(0, sim.speed) : 0;
    const style = S.bikeStyle || 'treadmill';
    const frontR = style === 'fliz' ? 0.335 : ((style === 'halfbike' || style === 'glidecycle') ? 0.255 : WHEEL_FRONT_R);
    const rearR  = style === 'fliz' ? FLIZ_REAR_R : (style === 'halfbike' ? 0.105 : (style === 'glidecycle' ? 0.255 : WHEEL_REAR_R));

    st.wheelSpinFront = (st.wheelSpinFront + (speed * dt) / frontR) % (Math.PI * 2);
    st.wheelSpinRear  = (st.wheelSpinRear  + (speed * dt) / rearR)  % (Math.PI * 2);

    const isMoving = speed >= 0.25;
    const isStopped = !isMoving;

    let targetRun = 0;
    if (S.gaitStyle === 'run') targetRun = 1;
    else if (S.gaitStyle === 'walk') targetRun = 0;
    else targetRun = style === 'runner' ? smoothstep(1.8, 3.1, speed) : smoothstep(2.8, 5.8, speed);
    st.runBlend += (targetRun - st.runBlend) * Math.min(1, dt * 3.0);
    if (style === 'runner' && S.gaitStyle !== 'walk') {
      const targetSprint = smoothstep(SPRINT_START_SPEED, SPRINT_FULL_SPEED, speed);
      const sprint = st.sprintBlend || 0;
      st.sprintBlend = lerp(sprint, targetSprint, 1 - Math.exp(-dt * 3.5));
    } else {
      st.sprintBlend = 0;
    }

    // Base stride rate smoothly across walking (~75-115 spm) into jogging/running (~130-187 spm)
    let strideHz = 0;
    if (isMoving) {
      if (style === 'halfbike') {
        strideHz = clamp(0.45 + 0.075 * speed, 0.50, 1.45);
      } else {
        const gaitSpeed = Math.min(speed, 10);
        strideHz = clamp(0.58 + 0.145 * gaitSpeed - 0.004 * gaitSpeed * gaitSpeed, 0.62, 1.56);
        if (style === 'runner') {
          const runningHz = lerp(1.33, 1.64, smoothstep(2.1, 6, speed));
          strideHz = lerp(strideHz, lerp(runningHz, 1.84, st.sprintBlend), st.runBlend);
          strideHz *= 1 + (st.runnerTightness || 0) * lerp(0.045, 0.12, st.runBlend);
        }
      }
    }

    st.strideHz = strideHz;
    st.spm = strideHz * (style === 'halfbike' ? 60 : 120); // rpm on Halfbike, spm on running styles

    const targetActive = strideHz > 0.05 ? 1 : 0;
    st.activeBlend += (targetActive - st.activeBlend) * Math.min(1, dt * 3.8);

    const targetIdle = isStopped ? 1 : 0;
    st.idleBlend += (targetIdle - st.idleBlend) * Math.min(1, dt * 4.5);

    const targetStrideScale = isMoving ? lerp(0.54, 1.0, smoothstep(0.25, 2.2, speed)) : 0.6;
    st.strideScale += (targetStrideScale - st.strideScale) * Math.min(1, dt * 4.0);

    const targetSpeedLean = isMoving ? smoothstep(1.2, 9.5, speed) : 0;
    st.speedLean += (targetSpeedLean - st.speedLean) * Math.min(1, dt * 3.0);

    if (strideHz > 0.05) {
      st.phase = (st.phase + dt * strideHz) % 1;
      if (style === 'halfbike') {
        st.crankPhase = ((st.crankPhase ?? 0.75) + dt * strideHz) % 1;
      }
      // Match treadmill belt slat speed directly to the planted foot's backward travel speed
      const stanceDuty = gaitStanceDuty(st.runBlend);
      const travel = st.strideScale * (
        lerp(0.165, 0.195, st.runBlend) * lerp(0.96, 0.90, st.runBlend) +
        lerp(0.185, 0.275, st.runBlend) * lerp(0.96, 0.92, st.runBlend)
      );
      const beltSpeed = travel * strideHz / stanceDuty;
      st.beltPhase = (st.beltPhase + dt * (beltSpeed / 0.88)) % 1;
    } else if (style === 'halfbike') {
      let diff = 0.75 - ((st.crankPhase ?? 0.75) % 1);
      if (diff > 0.5) diff -= 1;
      else if (diff < -0.5) diff += 1;
      st.crankPhase = (((st.crankPhase ?? 0.75) + diff * Math.min(1, dt * 4.5)) % 1 + 1) % 1;
    }
  }

  // Minimum ankle lift above flat stance so neither heel nor toe penetrates the running surface
  function soleLiftForPitch(p) {
    const c = Math.cos(p), s = Math.sin(p);
    const heelDrop = FOOT_ANKLE_H * c + FOOT_HEEL_Z * s - FOOT_ANKLE_H;
    const toeDrop  = FOOT_ANKLE_H * c + FOOT_TOE_Z * s - FOOT_ANKLE_H;
    return Math.max(0, heelDrop, toeDrop) + 0.003;
  }

  function gaitStanceDuty(runBlend) {
    return lerp(0.62, 0.39, runBlend);
  }

  // Evaluate the planted and airborne portions of the foot cycle (u in [0, 1)) in RunBike local space
  function evalFootGait(u, runBlend, sc, strideScale, groundTopY, fwdMul, backMul, kickScale, hipZCenter, earlyDrive) {
    const sScale = strideScale || 1;
    const fMul = fwdMul || 1;
    const bMul = backMul || 1;
    const kSc = kickScale || 1;
    const hipZc = Number.isFinite(hipZCenter) ? hipZCenter : HIP_Z_BASE;
    const surfY = Number.isFinite(groundTopY) ? groundTopY : DECK_TOP_Y;
    const stanceDuty = gaitStanceDuty(runBlend);
    const swingDuty = 1 - stanceDuty;
    const strideFwd = sScale * fMul * lerp(0.165, 0.195, runBlend);
    const strideBack = sScale * bMul * lerp(0.185, 0.275, runBlend);
    const zFront = hipZc - strideFwd;
    const zBack = hipZc + strideBack;
    const baseAnkleY = surfY + FOOT_ANKLE_H * sc;

    const strikePitch = lerp(0.24, earlyDrive ? 0.36 : 0.32, runBlend);
    const pushMul = smoothstep(0.95, 1.35, bMul);
    const pushPitchEnd = -lerp(0.50, lerp(0.74, 0.90, pushMul), runBlend);
    const kickPitch = lerp(-0.56, lerp(-0.90, -1.24, smoothstep(0.85, 1.15, kSc)), runBlend);
    const drivePitch = lerp(-0.08, earlyDrive ? -0.14 : -0.38, runBlend);
    const hLand = soleLiftForPitch(strikePitch) * sc;
    const hPeel = sScale * lerp(0.004, 0.012, runBlend) * sc;
    const hToeOff = soleLiftForPitch(pushPitchEnd) * sc + hPeel;
    // Two-stage running swing heights: (1) heel kick-up behind glutes, (2) high front knee drive
    const hKick = sScale * kSc * lerp(0.068, 0.320, runBlend);
    const hDrive = sScale * kSc * lerp(0.055, earlyDrive ? 0.155 : 0.265, runBlend);

    let z, y, pitch;
    if (u < stanceDuty) {
      const s = u / stanceDuty;
      z = lerp(zFront, zBack, s);
      const strikeFade = 1 - smoothstep(0.0, 0.34, s);
      const pushT = clamp((s - 0.46) / 0.54, 0, 1);
      const pushAngle = Math.pow(pushT, 1.15);
      pitch = strikePitch * strikeFade + pushAngle * pushPitchEnd;
      const peelOff = smoothstep(0.84, 1.0, s) * hPeel;
      y = baseAnkleY + soleLiftForPitch(pitch) * sc + peelOff;
    } else {
      const w = (u - stanceDuty) / swingDuty;
      const wKick = lerp(0.34, 0.25, runBlend);
      const wDrive = earlyDrive ? 0.64 : 0.70;
      // Match the stance velocity at toe-off and landing. The swing coordinate
      // increases forward, so backward travel has a negative slope here.
      const stanceSlope = -swingDuty / stanceDuty;
      const passingSlope = 1.25;
      const driveSlope = 0.85;
      const zKickFrac = lerp(0.24, 0.22, runBlend);
      const zDriveFrac = lerp(0.78, earlyDrive ? 0.81 : 0.79, runBlend);

      let zFrac, lift;
      if (w <= wKick) {
        const t = w / wKick;
        zFrac = hermite(0, zKickFrac, stanceSlope * wKick, passingSlope * wKick, t);
        lift = hermite(hToeOff, hKick, hToeOff * 0.45, 0, t);
        pitch = lerp(pushPitchEnd, kickPitch, smoothstep(0, 1, t));
      } else if (w <= wDrive) {
        const t = (w - wKick) / (wDrive - wKick);
        zFrac = hermite(zKickFrac, zDriveFrac, passingSlope * (wDrive - wKick), driveSlope * (wDrive - wKick), t);
        lift = hermite(hKick, hDrive, 0, -0.04, t);
        pitch = lerp(kickPitch, drivePitch, smoothstep(0, 1, t));
      } else {
        const t = (w - wDrive) / (1 - wDrive);
        zFrac = hermite(zDriveFrac, 1, driveSlope * (1 - wDrive), stanceSlope * (1 - wDrive), t);
        lift = hermite(hDrive, hLand, -0.10, -sScale * lerp(0.04, 0.16, runBlend), t);
        pitch = lerp(drivePitch, strikePitch, smoothstep(0, 0.80, t));
      }

      z = lerp(zBack, zFront, zFrac);
      lift = Math.max(lift, soleLiftForPitch(pitch) * sc);
      y = baseAnkleY + lift;
    }
    return { y, z, pitch };
  }

  // Carnegie Mellon University Motion Capture Database, trial 16_36.
  // Obtained from mocap.cs.cmu.edu (NSF EIA-0196217). Source frames 85–178,
  // both steps retained and the endpoints blended at left contact.
  // Row: pelvis height (m), torso lean, pelvis yaw, chest yaw, chest roll,
  // head tilt, then thigh, knee, shoe, sole lift (m), arm, elbow, splay per side.
  // Angles are degrees. Toe and wrist motion are adapted to the Terra rig.
  const RUN_CAPTURE = [
    [0.89, 6.084, -7.554, -17.108, 2.778, -13.306, 22.843, 24.896, 0.647, 0.014, 32.935, 117.628, 1.076, -8.161, 58.271, -74.327, 0.153, 14.4, 124.828, 6.719],
    [0.874, 7.016, -7.724, -17.493, 2.628, -12.625, 23.147, 31.812, 2.935, 0.005, 31.514, 118.526, 2.571, -1.575, 68.348, -74.438, 0.156, 16.749, 123.171, 6.009],
    [0.854, 8.517, -7.765, -17.215, 2.229, -12.178, 22.667, 39.215, 4.279, -0.003, 29.462, 119.188, 3.957, 5.467, 77.653, -73.06, 0.151, 19.284, 121.673, 5.186],
    [0.837, 9.863, -7.422, -15.587, 1.804, -11.69, 20.328, 43.468, 3.631, -0.002, 26.175, 119.033, 5.025, 13.139, 85.82, -70.729, 0.138, 21.691, 119.397, 4.439],
    [0.826, 10.793, -6.286, -14.075, 1.137, -11.212, 16.544, 44.778, 2.612, -0, 22.924, 118.388, 5.601, 20.764, 90.845, -66.341, 0.118, 25.377, 118.506, 3.69],
    [0.822, 11.847, -6.519, -11.959, 0.472, -10.991, 12.802, 45.322, 0.384, 0.003, 20.464, 117.857, 5.44, 27.147, 91.848, -58.862, 0.095, 28.909, 118.604, 3.202],
    [0.826, 11.767, -5.592, -9.127, 0.775, -10.863, 8.26, 44.318, -3.994, 0.005, 18.407, 117.922, 4.705, 31.909, 89.245, -49.872, 0.07, 31.604, 119.295, 2.891],
    [0.837, 11.22, -5.141, -6.218, 0.813, -10.82, 3.168, 41.978, -11.723, 0.003, 16.983, 118.569, 4.176, 34.823, 83.24, -38.849, 0.049, 33.704, 120.065, 2.21],
    [0.852, 10.978, -4.162, -3.52, 1.132, -10.886, -2.03, 38.793, -21.181, 0.003, 16.163, 119.276, 4.259, 35.629, 74.045, -27.499, 0.036, 35.82, 121.046, 1.18],
    [0.867, 9.918, -0.59, -1.262, 1.553, -10.67, -6.952, 34.683, -34.013, 0, 15.555, 119.494, 4.638, 35.226, 62.568, -15.95, 0.032, 37.174, 121.126, 0.15],
    [0.881, 9.041, 0.801, 0.732, 1.998, -10.471, -12.186, 28.673, -50.201, 0, 15.838, 119.756, 5.83, 33.246, 49.597, -5.25, 0.037, 38.146, 121.658, 1.179],
    [0.892, 7.334, 1.259, 2.306, 2.267, -10.064, -17.113, 23.348, -61.104, 0.011, 15.522, 119.434, 7.321, 30.42, 37.005, 3.471, 0.036, 39.018, 122.736, 2.321],
    [0.899, 6.345, 1.545, 3.887, 2.849, -10.162, -19.945, 22.161, -68.394, 0.035, 15.123, 119.361, 9.155, 27.51, 26.33, 8.838, 0.026, 39.427, 123.84, 3.188],
    [0.9, 5.859, 1.274, 4.403, 2.903, -10.207, -21.179, 24.481, -71.1, 0.061, 14.905, 118.982, 10.544, 26.127, 20.902, 9.908, 0.023, 38.849, 124.101, 3.937],
    [0.896, 6.784, 1.233, 4.421, 2.909, -10.303, -18.829, 32.545, -72.049, 0.083, 15.216, 118.342, 11.2, 25.591, 19.549, 7.921, 0.02, 38.143, 124.539, 4.255],
    [0.885, 7.248, 1.5, 3.881, 2.955, -10.536, -15.377, 42.171, -75.194, 0.106, 15.333, 116.469, 11.399, 25.583, 22.562, 4.075, 0.012, 37.213, 124.995, 4.368],
    [0.87, 6.938, 2.259, 3.433, 2.933, -10.477, -12.331, 51.063, -81.403, 0.131, 15.827, 114.233, 11.198, 26.256, 29.021, 2.132, 0.002, 35.145, 124.444, 3.83],
    [0.854, 6.852, 2.391, 2.749, 2.824, -10.025, -8.114, 60.249, -87.575, 0.153, 16.762, 112.164, 10.434, 26.189, 36.667, -0.372, 0, 32.403, 123.964, 2.85],
    [0.841, 7.679, 3.992, 1.782, 2.896, -9.725, -2.836, 69.55, -88, 0.171, 18.289, 110.485, 9.02, 26.302, 43.289, -2.426, 0, 28.408, 122.485, 1.415],
    [0.826, 7.79, 3.496, 0.668, 3.138, -9.612, 3.392, 78.141, -88, 0.171, 20.509, 108.952, 7.347, 23.151, 46.988, -3.66, 0, 24.653, 121.868, 0.218],
    [0.822, 8.327, 1.542, -0.805, 3.275, -9.577, 10.604, 84.487, -87.856, 0.156, 22.998, 108.335, 5.954, 19.126, 47.683, -5.3, 0, 21.06, 121.623, 1.327],
    [0.822, 8.213, 1.143, -3.418, 3.471, -9.694, 16.87, 87.556, -77.914, 0.129, 25.536, 109.247, 4.972, 13.886, 46.212, -7.153, 0, 18.636, 122.836, 2.219],
    [0.829, 7.983, 0.654, -6.736, 3.655, -9.918, 21.576, 87.088, -66.128, 0.1, 27.526, 110.119, 4.447, 7.978, 43.298, -10.068, 0, 16.943, 125.344, 2.835],
    [0.84, 7.451, 0.753, -9.848, 2.966, -10.523, 25.241, 83.485, -53.381, 0.072, 29.633, 111.483, 3.855, 2.102, 39.909, -17.677, 0, 15.251, 127.551, 3.056],
    [0.855, 5.859, 0.699, -12.048, 2.652, -11.027, 26.589, 76.425, -41.173, 0.05, 31.796, 112.322, 2.791, -3.84, 35.622, -24.849, 0, 13.738, 128.794, 3.254],
    [0.874, 4.135, -1.19, -13.932, 2.531, -11.169, 26.858, 66.791, -30.261, 0.035, 32.928, 112.14, 1.379, -9.217, 31.084, -34.229, 0, 12.709, 130.161, 3.235],
    [0.888, 2.912, -2.398, -15.352, 2.2, -12.1, 26.887, 56.778, -18.714, 0.029, 34.447, 112.713, 0.326, -14.489, 25.058, -45.754, 0.002, 12.962, 130.497, 3.632],
    [0.9, 1.516, -3.233, -16.371, 2.031, -12.253, 26.645, 46.593, -9.588, 0.03, 35.483, 113.106, 1.702, -19.186, 20.108, -56.092, 0.015, 11.689, 129.874, 4.717],
    [0.906, -0.008, -4.949, -17.029, 2.04, -12.725, 27.288, 39.456, -3.486, 0.03, 35.991, 114.05, 2.533, -22.058, 18.658, -62.003, 0.042, 9.905, 129.277, 5.875],
    [0.909, 2.864, -4.453, -17.273, 2.333, -13.129, 25.818, 30.635, 1.473, 0.039, 36.353, 115.493, 3.111, -19.454, 27.627, -63.789, 0.065, 11.016, 129.512, 6.442],
    [0.908, 3.903, -5.368, -17.314, 2.576, -13.205, 24.261, 24.693, 3.153, 0.029, 35.859, 116.83, 3.095, -16.381, 37.558, -66.03, 0.098, 11.686, 129.077, 6.794],
    [0.9, 5.374, -6.279, -17.125, 2.494, -13.659, 23.747, 23.582, 1.858, 0.021, 34.691, 117.338, 2.433, -12.573, 47.753, -70.003, 0.125, 11.898, 126.813, 7.286],
  ];

  // CMU trial 16_32, frames 429–558. Same channel layout as the running capture.
  const WALK_CAPTURE = [
    [0.858, 3.348, 4.632, -5.669, 0.944, -2.607, 30.827, 20.711, 28, 0, 7.145, 21.639, 1.042, -11.605, 14.814, -5.078, 0, -5.819, 39.678, 4.592],
    [0.855, 3.702, 4.077, -5.446, 1.186, -2.5, 30.392, 22.926, 21.735, 0, 7.501, 18.892, 0.678, -13.731, 18.293, -10.397, 0, -5.919, 40.014, 4.503],
    [0.857, 3.206, 4.391, -5.788, 1.209, -2.473, 29.281, 26.631, 10.602, 0, 7.294, 17.266, 0.228, -13.341, 25.802, -22.046, 0, -4.994, 39.607, 3.74],
    [0.86, 2.332, 3.564, -6.029, 0.994, -2.22, 27.226, 29.906, 6.449, 0, 7.319, 17.138, 0.468, -7.801, 40.502, -43.767, 0.002, -3.203, 38.59, 2.042],
    [0.866, 2.235, 3.934, -5.723, 1.057, -2.394, 23.533, 30.836, 5.074, 0, 7.602, 19.06, 0.303, 0.674, 55.456, -65.01, 0.031, -0.861, 37.386, 0.478],
    [0.869, 2.034, 2.889, -4.84, 1.298, -2.115, 19.224, 30.187, 5.081, 0, 7.031, 20.613, 0.562, 9.247, 67.559, -61.501, 0.058, 0.191, 33.809, 0.635],
    [0.871, 1.657, 2.109, -4.101, 1.527, -0.962, 15.36, 29.799, 4.328, 0, 5.254, 21.152, 1.316, 17.543, 73.434, -53.761, 0.059, 1.732, 30.261, 2.112],
    [0.87, 1.244, 1.33, -3.331, 1.737, 0.232, 11.706, 29.499, 3.536, 0, 3.379, 22.066, 2.482, 24.679, 73.715, -41.611, 0.044, 3.354, 26.854, 3.431],
    [0.865, 1.933, 0.303, -2.31, 2.065, 0.711, 9.195, 30.59, 3, 0, 1.954, 24.777, 3.863, 30.854, 69.005, -25.099, 0.028, 5.314, 24.445, 4.337],
    [0.864, 2.188, -0.912, -1.564, 2.324, 0.616, 4.653, 28.342, 2.066, 0.002, 0.174, 26.792, 5, 33.409, 57.052, -11.103, 0.014, 7.401, 23.133, 5.201],
    [0.864, 2.659, -2.062, -0.881, 2.516, 0.628, -0.505, 24.482, 0.84, 0.006, -1.188, 29.335, 5.962, 32.728, 39.402, 1.598, 0.008, 9.353, 21.845, 6.002],
    [0.862, 2.711, -3.548, -0.637, 2.632, 0.549, -5.621, 20.622, -0.806, 0.009, -2.627, 31.348, 6.714, 29.68, 21.076, 12.968, 0, 10.591, 20.189, 6.792],
    [0.856, 2.651, -4.145, -0.398, 2.746, 0.484, -9.953, 19.088, -3.829, 0.007, -3.264, 33.769, 7.22, 27.806, 13.815, 26.515, 0, 11.347, 18.182, 7.225],
    [0.852, 2.101, -3.438, -0.031, 2.807, 0.461, -12.889, 21.002, -9.228, 0.008, -3.392, 35.338, 7.497, 28.848, 21.008, 16.163, 0, 11.067, 15.589, 7.085],
    [0.854, 0.868, -4.35, 0.375, 3.058, 0.564, -13.923, 25.123, -21.815, 0.001, -2.884, 36.22, 7.127, 28.46, 26.565, 6.433, 0, 10.081, 13.748, 6.91],
    [0.861, -0.225, -3.75, 0.283, 3.291, 0.217, -9.239, 35.946, -42.896, 0, -2.135, 35.57, 6.362, 25.631, 28.935, 3.221, 0, 8.881, 13.379, 6.875],
    [0.871, -0.251, -4.165, -0.301, 3.063, -0.736, -1.308, 48.201, -63.751, 0.009, -0.92, 34.726, 5.877, 20.133, 26.236, 1.954, 0, 7.88, 15.316, 6.724],
    [0.875, -0.134, -4.244, -1.309, 2.831, -1.93, 6.217, 58.848, -60.41, 0.032, -0.351, 32.115, 5.812, 15.29, 24.289, 1.366, 0, 6.44, 17.697, 5.74],
    [0.878, 0.014, -2.939, -2.756, 2.208, -2.637, 14.054, 65.464, -48.81, 0.039, 0.282, 29.581, 5.397, 11.109, 22.34, 0.863, 0, 4.457, 19.668, 4.238],
    [0.878, 0.656, -1.48, -3.842, 1.544, -2.587, 20.895, 66.54, -37.075, 0.033, 1.758, 28.559, 4.938, 7.719, 21.933, 0.776, 0, 2.221, 22.254, 2.326],
    [0.874, 1.198, 0.248, -4.55, 1.089, -2.34, 26.607, 63.09, -21.705, 0.026, 3.287, 27.827, 4.588, 5.295, 22.655, 0.51, 0, -0.272, 25.193, 0.536],
    [0.87, 2.028, 1.446, -5.147, 0.874, -2.269, 29.937, 54.495, -7.522, 0.022, 4.94, 27.262, 4.009, 2.031, 22.306, -0.351, 0, -2.681, 28.365, 1.091],
    [0.867, 2.909, 2.221, -5.34, 0.788, -2.206, 31.164, 41.214, 6.302, 0.008, 6.138, 25.982, 3.025, -2.254, 19.642, -1.39, 0, -3.841, 33.148, 2.572],
    [0.864, 3.135, 3.196, -5.715, 0.885, -2.546, 30.329, 27.12, 18.159, 0, 6.693, 23.91, 2.101, -7.284, 16.311, -2.652, 0, -5.337, 36.343, 3.991],
  ];

  // CMU trial 16_46, frames 18–101, sampled across a full fast stride.
  // Both captured steps are kept, with the starting contact aligned to RUN_CAPTURE.
  const SPRINT_CAPTURE = [
    [0.866, 13.191, -8.405, -6.964, -3.886, -6.733, 33.774, 30.313, -0.301, 0.015, 50.604, 112.917, 7.692, -17.276, 56.753, -88, 0.258, 21.523, 113.16, 8.182],
    [0.851, 14.018, -8.575, -5.953, -4.538, -6.179, 33.706, 40.626, -2.724, 0.003, 46.35, 108.462, 7.226, -11.87, 67.861, -88, 0.27, 24.274, 102.145, 7.362],
    [0.837, 16.388, -5.492, -4.419, -4.997, -6.172, 32.907, 50.438, -4.086, -0.002, 40.294, 103.869, 6.3, -2.687, 80.401, -88, 0.256, 26.829, 92.797, 6.679],
    [0.827, 16.834, -5.95, -3.782, -5.558, -6.072, 27.774, 54.008, -6.445, -0.001, 33.268, 101.873, 4.253, 6.103, 90.026, -88, 0.224, 30.192, 87.305, 6.009],
    [0.824, 17.792, -4.045, -2.872, -5.808, -6.231, 20.534, 53.669, -9.775, -0, 25.922, 104.101, 2.323, 16.357, 95.862, -81.656, 0.184, 34.452, 86.575, 5.957],
    [0.826, 17.732, -2.567, -0.545, -6.313, -6.109, 11.998, 50.923, -14.063, 0, 20.12, 110.543, 1.288, 25.956, 97.678, -69.411, 0.142, 38.621, 90.05, 6.26],
    [0.837, 16.931, -2.425, 3.109, -6.525, -5.476, 2.434, 45.755, -21.168, 0, 15.855, 118.708, 0.552, 32.847, 94.23, -56.829, 0.101, 41.538, 94.226, 6.23],
    [0.852, 15.508, -2.184, 7.357, -6.762, -5.311, -7.124, 38.681, -31.523, 0.001, 12.389, 126.424, 0.074, 36.8, 86.176, -39.58, 0.069, 43.44, 97.58, 5.432],
    [0.866, 13.852, 0.182, 10.832, -6.96, -4.988, -16.373, 29.973, -45.666, 0.01, 8.98, 132.327, 1.276, 39.027, 74.99, -23.972, 0.051, 44.66, 99.913, 3.662],
    [0.877, 12.179, 2.676, 14.064, -6.616, -4.973, -24.505, 21.943, -62.336, 0.032, 7.639, 137.026, 2.835, 39.218, 61.219, -9.76, 0.048, 45.366, 102.082, 1.581],
    [0.888, 11.358, 4.097, 16.855, -5.83, -5.591, -28.832, 20.972, -72.378, 0.078, 6.913, 140.512, 4.567, 37.505, 45.985, 0.313, 0.052, 46.151, 104.968, 0.428],
    [0.894, 11.092, 4.987, 19.057, -5.223, -6.306, -28.863, 28.597, -75.531, 0.132, 7.548, 142.395, 6.244, 35.441, 33.506, 4.54, 0.042, 46.849, 108.418, 2.34],
    [0.895, 10.73, 5.821, 20.823, -4.803, -6.944, -26.031, 40.66, -83.868, 0.196, 9.54, 141.527, 7.781, 33.741, 27.008, 7.687, 0.038, 46.4, 110.867, 4.034],
    [0.89, 10.536, 6.851, 21.516, -4, -7.03, -20.675, 55.249, -88, 0.259, 12.69, 137.883, 9.127, 31.794, 24.926, 7.343, 0.029, 44.305, 112.291, 5.244],
    [0.877, 10.592, 8.714, 21.91, -3.04, -6.772, -14.414, 70.114, -88, 0.305, 16.001, 130.462, 9.938, 30.054, 27.386, 4.628, 0.013, 41.372, 114.156, 5.276],
    [0.862, 10.659, 9.883, 21.396, -2.381, -6.684, -6.779, 84.121, -88, 0.33, 20.159, 122.283, 10.376, 28.604, 35.511, 5.985, 0, 37.597, 116.562, 4.784],
    [0.848, 11.398, 9.729, 19.764, -1.836, -6.573, 3.041, 96.417, -88, 0.329, 24.138, 113.175, 9.849, 26.389, 43.862, 4.077, 0, 32.055, 118.703, 3.879],
    [0.837, 12.326, 7.785, 17.336, -1.221, -6.333, 14.487, 105.03, -88, 0.296, 29.243, 107.886, 8.692, 21.045, 46.74, 1.672, 0.003, 25.151, 120.808, 2.498],
    [0.836, 12.635, 5.459, 14.734, -0.926, -5.989, 25.079, 107.511, -84.823, 0.236, 34.538, 106.655, 7.598, 13.196, 45.204, -1.689, 0.004, 18.83, 123.524, 1.522],
    [0.84, 13.561, 5.546, 10.693, -0.956, -6.042, 33.798, 104.697, -69.263, 0.171, 39.228, 109.224, 6.26, 4.985, 42.255, -8.89, 0.002, 14.153, 127.374, 1.355],
    [0.853, 12.657, 5.726, 6.03, -1.6, -5.869, 39.434, 96.558, -55.212, 0.114, 42.953, 112.653, 4.568, -3.237, 37.783, -19.013, 0.004, 11.024, 132.174, 0.692],
    [0.869, 11.96, 4.334, 1.707, -2.046, -5.795, 42.305, 84.398, -39.72, 0.071, 46.497, 115.338, 2.576, -11.118, 31.607, -34.076, 0.004, 10.072, 136.823, 0.999],
    [0.883, 10.925, 1.274, -1.889, -2.416, -5.797, 42.811, 69.383, -24.301, 0.049, 49.296, 116.932, 0.392, -18.688, 24.685, -53.18, 0.012, 9.078, 139.488, 3.909],
    [0.893, 9.412, -0.868, -4.559, -2.857, -5.929, 40.917, 53.029, -10.86, 0.046, 51.911, 118.456, 2.021, -25.392, 19.888, -67.976, 0.051, 9.345, 140.122, 6.786],
    [0.902, 10.86, -2.923, -6.186, -3.124, -6.399, 38.349, 36.32, -0.886, 0.063, 54.15, 119.219, 4.236, -27.488, 22.118, -74.595, 0.091, 10.323, 138.009, 8.933],
    [0.902, 11.389, -4.234, -6.735, -3.059, -6.994, 36.31, 25.787, 4.673, 0.06, 55.356, 118.829, 6.325, -28.137, 27.2, -83.988, 0.14, 12.599, 134.404, 9.898],
    [0.897, 11.743, -5.643, -6.767, -3.308, -7.182, 35.115, 22.601, 4.855, 0.054, 55.232, 117.494, 7.705, -26.302, 35.531, -88, 0.192, 15.549, 128.484, 9.816],
    [0.886, 12.344, -7.333, -6.817, -3.642, -6.934, 34.076, 24.258, 1.924, 0.042, 53.261, 115.272, 8.07, -22.261, 45.941, -88, 0.239, 18.278, 120.46, 9.102],
  ];

  // Ohio State University ACCAD Open Motion Project, Male2_B3_Walk,
  // frames 309–430 at 120 fps. Retargeted for the RunBike avatar.
  // https://accad.ohio-state.edu/research/motion-lab/mocap-system-and-data
  // CC BY 3.0 https://creativecommons.org/licenses/by/3.0/
  const ACCAD_WALK_CAPTURE = [
    [0.8664, 6.9651, 9.4516, -2.2455, -1.6216, 25.3868, 30.8465, 10.4343, 28.0, 0.019, 33.2391, 18.5919, 9.2016, -9.2591, 24.8193, -18.6486, 0.0, -12.0977, 42.4873, 16.3827],
    [0.8563, 6.9282, 10.1105, -2.6229, -1.5899, 25.0407, 32.5017, 15.1983, 28.0, 0.0081, 34.4003, 18.1579, 8.5891, -10.5588, 28.2199, -22.8366, 0.0, -13.1478, 43.455, 17.1529],
    [0.8477, 6.5689, 10.0701, -3.1052, -1.6524, 24.9476, 34.0619, 22.1615, 21.94, -0.0001, 35.0414, 17.5733, 8.2147, -12.0671, 31.1147, -33.3982, 0.0, -12.3928, 44.8785, 18.0099],
    [0.8429, 5.9978, 9.2265, -3.3282, -1.5143, 24.6989, 34.6227, 28.1282, 11.4874, -0.0, 34.8619, 16.8245, 8.1627, -11.7824, 36.5929, -46.4397, 0.0, -10.4915, 46.3227, 18.6107],
    [0.8423, 5.5272, 7.8326, -3.6102, -1.1476, 24.8227, 34.3861, 33.2927, 4.3242, 0.0014, 33.8035, 16.1097, 8.322, -9.4731, 44.1714, -60.0377, 0.0, -7.5156, 47.4002, 19.0739],
    [0.8452, 5.4063, 6.5362, -3.333, -0.6057, 24.8979, 33.0339, 36.596, 1.5522, 0.0033, 32.4319, 16.1153, 8.9485, -5.1812, 53.1139, -73.2157, 0.0226, -4.1571, 47.4383, 18.475],
    [0.8516, 5.544, 5.703, -2.4758, -0.694, 24.998, 30.5735, 37.8435, 0.8692, 0.0045, 31.1422, 17.251, 9.4705, 0.6266, 61.9675, -79.7326, 0.0519, -0.9971, 45.9401, 18.3384],
    [0.8592, 5.6663, 5.1089, -1.101, -0.2411, 25.5367, 27.3797, 37.5823, 0.0861, 0.0056, 29.5151, 19.2958, 10.3183, 6.8469, 68.5745, -75.6464, 0.06, 2.1911, 43.4505, 17.3553],
    [0.8698, 5.7217, 4.0544, -0.0266, 0.2603, 26.3873, 23.6384, 36.092, -0.4784, 0.0057, 27.1921, 21.2958, 11.6938, 12.4196, 71.3138, -68.2788, 0.0549, 5.6499, 40.6678, 16.6887],
    [0.8794, 5.6565, 2.7239, 0.8652, 0.8445, 27.4712, 19.8285, 34.3089, -1.4651, 0.0046, 24.5773, 23.6131, 13.2208, 17.4271, 71.1665, -58.8825, 0.042, 9.0887, 37.2185, 16.0307],
    [0.887, 5.6578, 1.3461, 1.6698, 1.4205, 28.2903, 16.0082, 32.2084, -2.2333, 0.0044, 22.1118, 26.9263, 14.4899, 21.8063, 68.5682, -46.6513, 0.0278, 12.3728, 33.3151, 15.4194],
    [0.8923, 5.7007, -0.0286, 2.2507, 2.0471, 29.2435, 12.485, 30.5643, -3.1395, 0.0048, 19.4465, 30.3175, 15.9574, 25.2002, 63.2602, -34.5068, 0.0155, 15.4793, 29.4649, 14.7937],
    [0.8938, 5.7685, -1.5193, 2.7098, 2.5611, 29.9265, 9.1913, 29.4477, -4.8066, 0.0025, 16.3227, 33.1545, 17.4251, 27.5502, 55.4997, -23.1538, 0.0065, 18.4369, 25.9976, 14.5734],
    [0.8917, 5.8217, -3.1114, 3.1211, 3.4279, 29.8783, 5.8469, 28.4181, -6.8457, 0.0, 12.9226, 35.6533, 19.0846, 28.8876, 45.7748, -11.3519, 0.0073, 21.3579, 22.9287, 14.1938],
    [0.8885, 5.7906, -4.4996, 3.3944, 4.1232, 29.6243, 2.322, 27.2988, -7.8924, 0.0, 9.4481, 38.0507, 20.6596, 29.0358, 34.0553, 1.6411, 0.0197, 24.328, 20.6621, 14.1314],
    [0.8842, 5.8724, -5.8996, 3.4848, 4.7693, 29.7899, -1.0086, 26.3057, -10.3037, 0.0, 5.7439, 39.5954, 21.9173, 28.4065, 21.1592, 13.0431, 0.006, 26.9454, 18.4002, 13.9912],
    [0.878, 5.8983, -7.0459, 3.7354, 5.3443, 29.5318, -4.3625, 25.6045, -12.1766, 0.0, 2.8383, 41.5923, 23.2427, 28.474, 11.5148, 22.1788, 0.0101, 29.7982, 17.646, 13.5378],
    [0.8696, 5.9093, -7.8873, 4.0143, 5.7271, 29.0968, -7.4669, 25.5637, -14.9232, 0.0, 0.5066, 43.4661, 24.0681, 29.5566, 7.361, 26.2313, 0.0166, 32.4146, 17.3583, 13.3913],
    [0.8596, 5.9131, -8.3891, 4.2557, 6.275, 28.5948, -9.9186, 26.7931, -18.6095, 0.0, -1.1984, 45.15, 24.9762, 31.3467, 9.2162, 26.4675, 0.0127, 34.1623, 16.8196, 12.9992],
    [0.849, 5.7935, -8.568, 4.6728, 6.2367, 28.3396, -11.9257, 29.0394, -23.9374, 0.0, -1.8445, 46.6852, 25.3324, 33.3583, 15.6465, 23.3983, 0.0005, 35.1352, 16.0557, 12.9402],
    [0.8417, 5.3523, -8.5197, 5.1747, 6.5245, 28.7358, -13.5737, 31.6283, -32.2952, 0.0, -1.1983, 48.0811, 25.7643, 35.1994, 23.9706, 15.3011, 0.0, 35.3995, 15.2143, 12.7142],
    [0.835, 4.7142, -8.5416, 5.3204, 6.5346, 28.8052, -13.6423, 36.6693, -43.5867, 0.0, -0.0795, 49.1801, 25.7425, 36.2786, 31.469, 7.1741, 0.0, 34.9309, 14.7352, 12.7221],
    [0.8325, 4.4562, -7.503, 5.8237, 6.2405, 28.6901, -11.9322, 43.4132, -55.0333, 0.0, 2.2964, 49.8331, 25.3558, 35.9162, 36.2839, 3.1548, 0.0, 33.5612, 14.4333, 12.6851],
    [0.8336, 4.4376, -6.6672, 5.7887, 5.6158, 28.5774, -8.1242, 51.9038, -64.5187, 0.0233, 4.5344, 49.2418, 24.6517, 34.7549, 39.9629, 1.3483, 0.0, 31.3518, 14.7971, 12.8826],
    [0.8371, 4.5573, -6.0388, 5.2068, 5.0248, 28.5527, -3.1166, 60.0445, -68.3546, 0.044, 6.185, 46.976, 23.5076, 32.313, 41.365, 0.5643, 0.0, 28.6824, 16.1405, 12.822],
    [0.8469, 4.6338, -5.2595, 4.3168, 4.3471, 28.6521, 2.2873, 65.9082, -66.0929, 0.0552, 7.4584, 43.2499, 22.0, 28.6847, 40.3623, 0.1699, 0.0007, 25.6889, 18.451, 13.0375],
    [0.8582, 4.6155, -4.3564, 3.3723, 3.7135, 29.0075, 7.8507, 68.8488, -60.2409, 0.0536, 9.1193, 38.9597, 20.3146, 24.6828, 38.447, -0.452, 0.0001, 22.3462, 21.4938, 13.2361],
    [0.8686, 4.7392, -4.0133, 2.614, 3.1406, 29.5305, 13.5678, 69.5872, -52.0597, 0.0438, 11.1797, 34.7728, 18.5833, 20.4236, 35.7732, -1.1337, 0.0, 18.8156, 24.8032, 13.5558],
    [0.8773, 4.6277, -2.5284, 2.0164, 2.7712, 30.1787, 18.0374, 67.0628, -43.1536, 0.0293, 13.3148, 30.5653, 17.1599, 16.4893, 33.5698, -2.229, 0.0, 15.1584, 28.0433, 13.555],
    [0.8835, 4.6186, -1.0132, 1.4777, 2.3513, 30.2644, 21.7452, 62.2012, -31.8689, 0.0177, 15.4866, 26.696, 16.019, 12.8179, 31.6767, -4.0726, 0.0, 11.5405, 31.3814, 13.5784],
    [0.8871, 4.7971, 0.2595, 0.8666, 1.7366, 29.9746, 24.5795, 54.9044, -20.5785, 0.0101, 17.7836, 23.3261, 15.044, 9.3252, 30.082, -5.987, 0.0, 7.826, 34.5689, 13.8753],
    [0.8887, 5.0915, 1.7358, 0.4449, 1.1917, 29.3715, 26.3241, 45.3188, -9.3307, 0.0119, 20.2387, 21.0654, 14.2756, 5.9227, 28.6185, -7.5561, 0.0, 4.043, 37.2933, 14.0316],
    [0.8875, 5.4186, 3.7245, -0.0006, 0.4137, 28.4858, 26.9577, 34.1022, 3.2517, 0.018, 23.2004, 20.1324, 13.0309, 2.4682, 27.0236, -8.7008, 0.0, 0.0761, 39.2162, 14.4029],
    [0.8856, 5.8279, 5.5015, -0.4037, -0.2615, 27.8448, 26.9311, 22.1473, 15.9402, 0.0055, 26.071, 19.3457, 12.045, -1.0806, 25.2539, -9.4429, 0.0, -4.185, 39.9481, 14.8189],
    [0.8822, 6.2661, 6.9054, -0.9379, -0.9784, 27.1704, 27.7247, 13.5222, 25.608, 0.0126, 28.9039, 18.8636, 11.0089, -4.7241, 23.1409, -11.5706, 0.0, -7.0261, 41.7876, 15.4852],
    [0.8759, 6.7147, 8.346, -1.5462, -1.5016, 26.3531, 29.108, 9.3319, 28.0, 0.0215, 31.4346, 18.6932, 9.9979, -7.4913, 22.8293, -15.2011, 0.0, -9.7863, 42.4419, 16.1174],
  ];

  function sampleCaptureRow(capture, phase) {
    const n = capture.length;
    const frame = phase * n;
    const index = Math.floor(frame);
    const prev = capture[(index + n - 1) % n];
    const from = capture[index];
    const to = capture[(index + 1) % n];
    const next = capture[(index + 2) % n];
    const t = frame - index;
    return from.map((value, i) =>
      hermite(value, to[i], (to[i] - prev[i]) * 0.5, (next[i] - value) * 0.5, t));
  }

  function sampleRunnerCapture(phase, walking, sprint = 0) {
    const accadWalk = walking && S.motionCapture !== 'cmu';
    const base = sampleCaptureRow(walking ? (accadWalk ? ACCAD_WALK_CAPTURE : WALK_CAPTURE) : RUN_CAPTURE, phase);
    const fast = sprint > 0 ? sampleCaptureRow(SPRINT_CAPTURE, phase) : null;
    const values = fast ? base.map((value, i) => lerp(value, fast[i], sprint)) : base;
    const radians = Math.PI / 180;
    const leg = (i) => [values[i] * radians, values[i + 1] * radians, values[i + 2] * radians, values[i + 3]];
    const arm = (i) => {
      if (accadWalk) {
        const row = i === 6 ? base : sampleCaptureRow(ACCAD_WALK_CAPTURE, (phase + 0.5) % 1);
        return [(row[10] - 12) * radians, (row[11] - 4) * radians, clamp(row[12], 10, 18) * 0.55 * radians];
      }
      return [
        (walking ? values[i + 4] : (values[i + 4] - lerp(24, 28, sprint)) * lerp(2.15, 1.48, sprint) + 14) * radians,
        (walking ? values[i + 5] : clamp(87 + (values[i + 5] - 116) * 0.28, 79, 96)) * radians,
        clamp(values[i + 6], 10, 18) * radians,
      ];
    };
    return {
      hip: accadWalk ? lerp(0.866, values[0], 0.65) : values[0],
      rightContact: accadWalk ? 0.495868 : 63 / 129,
      lean: values[1] * radians,
      pelvisYaw: values[2] * radians,
      chestYaw: values[3] * radians,
      rock: values[4] * radians,
      head: values[5] * radians,
      legs: [leg(6), leg(13)],
      arms: [arm(6), arm(13)],
    };
  }

  function runnerArmDirections([swing, bend, splay], side, arc, walking, cornerRoll, clearanceScale = 1) {
    const foreAngle = swing - bend;
    const forward = 1 - smoothstep(-0.25, 0.55, swing);
    // The lower walking hands pass the thighs. Give them more room before
    // blending into the higher, inward sweep of the running arm swing.
    const lateral = Math.sin(splay) + 0.018 * arc + (0.035 + 0.025 * arc) * (1 - forward) + 0.11 * walking * clearanceScale;
    const runForeSplay = lerp(0.055 + 0.025 * arc, -0.115 - 0.042 * arc, forward);
    const foreSplay = lerp(runForeSplay, 0.15 * clearanceScale, walking);
    const directions = [
      vNorm([side * lateral, -Math.cos(swing), Math.sin(swing)]),
      vNorm([side * foreSplay, -Math.cos(foreAngle), Math.sin(foreAngle)]),
    ];
    return cornerRoll ? directions.map((direction) => m3MulVec(cornerRoll, direction)) : directions;
  }

  /* ── 4b. Real Biketerra 30-Bone Rider Skeleton Standing/Running Solver ───── */
  const BONE_BIND_RB = [
    [ 0.0000, 0.9971,  0.1533], //  0: root
    [ 0.0000, 0.9923,  0.0548], //  1: spine.1
    [ 0.0000, 1.1389,  0.0341], //  2: spine.2
    [ 0.0000, 1.2516,  0.0321], //  3: spine.3
    [ 0.0000, 1.4823,  0.0402], //  4: neck
    [-0.0006, 1.5661,  0.0192], //  5: head
    [ 0.0000, 1.4823,  0.0402], //  6: shoulder.l
    [-0.1670, 1.4475,  0.0508], //  7: upperArm.l
    [-0.2507, 1.2914, -0.1415], //  8: forearm.l
    [-0.3144, 1.2576, -0.3737], //  9: hand.l
    [-0.3230, 1.2475, -0.4864], // 10: fingers.l
    [ 0.0000, 1.4823,  0.0402], // 11: shoulder.r
    [ 0.1717, 1.4475,  0.0508], // 12: upperArm.r
    [ 0.2554, 1.2977, -0.1443], // 13: forearm.r
    [ 0.3059, 1.2580, -0.3731], // 14: hand.r
    [ 0.3242, 1.2369, -0.4867], // 15: fingers.r
    [-0.1220, 0.9076,  0.0048], // 16: upperLeg.l
    [-0.1015, 0.5285, -0.0263], // 17: lowerLeg.l
    [-0.1054, 0.1049,  0.0208], // 18: foot.l
    [ 0.1220, 0.9076,  0.0048], // 19: upperLeg.r
    [ 0.1015, 0.5285, -0.0263], // 20: lowerLeg.r
    [ 0.1054, 0.1049,  0.0208], // 21: foot.r
    [-0.3266, 1.2399, -0.5218], // 22: fingersMid.l
    [-0.3137, 1.2448, -0.5390], // 23: fingersTip.l
    [-0.3325, 1.2811, -0.3946], // 24: thumb.l
    [-0.3394, 1.3291, -0.4533], // 25: thumbTip.l
    [ 0.3312, 1.2390, -0.5198], // 26: fingersMid.r
    [ 0.3241, 1.2516, -0.5364], // 27: fingersTip.r
    [ 0.3207, 1.2821, -0.3958], // 28: thumb.r
    [ 0.3228, 1.3239, -0.4595], // 29: thumbTip.r
  ];

  function vSub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function vLen(a) { return Math.hypot(a[0], a[1], a[2]); }
  function vNorm(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
  function vDot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function vCross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
  }
  function m3RotX(ang) {
    const c = Math.cos(ang), s = Math.sin(ang);
    return [
      [1, 0, 0],
      [0, c, s],
      [0, -s, c],
    ];
  }
  function m3RotY(ang) {
    const c = Math.cos(ang), s = Math.sin(ang);
    return [
      [c, 0, -s],
      [0, 1, 0],
      [s, 0, c],
    ];
  }
  function m3RotZ(ang) {
    const c = Math.cos(ang), s = Math.sin(ang);
    return [
      [c, s, 0],
      [-s, c, 0],
      [0, 0, 1],
    ];
  }
  function m3MulVec(m, v) {
    return [
      m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2],
      m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2],
      m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2],
    ];
  }
  function m3Mul(a, b) {
    return [m3MulVec(a, b[0]), m3MulVec(a, b[1]), m3MulVec(a, b[2])];
  }
  function m3RotAxis(a, ang) {
    const c = Math.cos(ang), s = Math.sin(ang), t = 1 - c;
    const x = a[0], y = a[1], z = a[2];
    return [
      [t * x * x + c,     t * x * y + s * z, t * x * z - s * y],
      [t * x * y - s * z, t * y * y + c,     t * y * z + s * x],
      [t * x * z + s * y, t * y * z - s * x, t * z * z + c    ],
    ];
  }
  function m3Swing(v1, v2, frac) {
    const a = vNorm(v1), b = vNorm(v2);
    const ax = vCross(a, b);
    const s = vLen(ax);
    if (s < 1e-5) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const ang = Math.atan2(s, vDot(a, b));
    return m3RotAxis([ax[0] / s, ax[1] / s, ax[2] / s], ang * frac);
  }
  function m3AnisoScale(u1, s1, u2, s2) {
    const d1 = s1 - 1, d2 = s2 - 1;
    return [
      [1 + d1 * u1[0] * u1[0] + d2 * u2[0] * u2[0],     d1 * u1[0] * u1[1] + d2 * u2[0] * u2[1],     d1 * u1[0] * u1[2] + d2 * u2[0] * u2[2]],
      [    d1 * u1[1] * u1[0] + d2 * u2[1] * u2[0], 1 + d1 * u1[1] * u1[1] + d2 * u2[1] * u2[1],     d1 * u1[1] * u1[2] + d2 * u2[1] * u2[2]],
      [    d1 * u1[2] * u1[0] + d2 * u2[2] * u2[0],     d1 * u1[2] * u1[1] + d2 * u2[2] * u2[1], 1 + d1 * u1[2] * u1[2] + d2 * u2[2] * u2[2]],
    ];
  }
  function buildBasis3(primary, ref) {
    const u1 = vNorm(primary);
    const d = vDot(ref, u1);
    let r = [ref[0] - u1[0] * d, ref[1] - u1[1] * d, ref[2] - u1[2] * d];
    if (vLen(r) < 1e-4) {
      const fb = Math.abs(u1[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
      const d2 = vDot(fb, u1);
      r = [fb[0] - u1[0] * d2, fb[1] - u1[1] * d2, fb[2] - u1[2] * d2];
    }
    const u0 = vNorm(r);
    const u2 = vCross(u0, u1);
    return [u0, u1, u2];
  }
  function alignFrame(dBind, refBind, dPose, refPose) {
    const bB = buildBasis3(dBind, refBind);
    const bP = buildBasis3(dPose, refPose);
    const c0 = [
      bP[0][0] * bB[0][0] + bP[1][0] * bB[1][0] + bP[2][0] * bB[2][0],
      bP[0][1] * bB[0][0] + bP[1][1] * bB[1][0] + bP[2][1] * bB[2][0],
      bP[0][2] * bB[0][0] + bP[1][2] * bB[1][0] + bP[2][2] * bB[2][0],
    ];
    const c1 = [
      bP[0][0] * bB[0][1] + bP[1][0] * bB[1][1] + bP[2][0] * bB[2][1],
      bP[0][1] * bB[0][1] + bP[1][1] * bB[1][1] + bP[2][1] * bB[2][1],
      bP[0][2] * bB[0][1] + bP[1][2] * bB[1][1] + bP[2][2] * bB[2][1],
    ];
    const c2 = [
      bP[0][0] * bB[0][2] + bP[1][0] * bB[1][2] + bP[2][0] * bB[2][2],
      bP[0][1] * bB[0][2] + bP[1][1] * bB[1][2] + bP[2][1] * bB[2][2],
      bP[0][2] * bB[0][2] + bP[1][2] * bB[1][2] + bP[2][2] * bB[2][2],
    ];
    return [c0, c1, c2];
  }

  const LEG_THIGH_L = vLen(vSub(BONE_BIND_RB[17], BONE_BIND_RB[16]));
  const LEG_SHIN_L  = vLen(vSub(BONE_BIND_RB[18], BONE_BIND_RB[17]));
  const LEG_THIGH_R = vLen(vSub(BONE_BIND_RB[20], BONE_BIND_RB[19]));
  const LEG_SHIN_R  = vLen(vSub(BONE_BIND_RB[21], BONE_BIND_RB[20]));
  const ARM_UP_L    = vLen(vSub(BONE_BIND_RB[8],  BONE_BIND_RB[7]));
  const ARM_FORE_L  = vLen(vSub(BONE_BIND_RB[9],  BONE_BIND_RB[8]));
  const ARM_UP_R    = vLen(vSub(BONE_BIND_RB[13], BONE_BIND_RB[12]));
  const ARM_FORE_R  = vLen(vSub(BONE_BIND_RB[14], BONE_BIND_RB[13]));
  const MID_HIP_BIND_RB = [
    0,
    (BONE_BIND_RB[16][1] + BONE_BIND_RB[19][1]) * 0.5,
    (BONE_BIND_RB[16][2] + BONE_BIND_RB[19][2]) * 0.5,
  ];
  const ARM_BEND_BIND_L = vNorm(vSub(BONE_BIND_RB[8], [
    (BONE_BIND_RB[7][0] + BONE_BIND_RB[9][0]) * 0.5,
    (BONE_BIND_RB[7][1] + BONE_BIND_RB[9][1]) * 0.5,
    (BONE_BIND_RB[7][2] + BONE_BIND_RB[9][2]) * 0.5,
  ]));
  const ARM_BEND_BIND_R = vNorm(vSub(BONE_BIND_RB[13], [
    (BONE_BIND_RB[12][0] + BONE_BIND_RB[14][0]) * 0.5,
    (BONE_BIND_RB[12][1] + BONE_BIND_RB[14][1]) * 0.5,
    (BONE_BIND_RB[12][2] + BONE_BIND_RB[14][2]) * 0.5,
  ]));

  const FOREARM_TWIST_SHARE = 0.65;
  const SHOULDER_FOLLOW = 0.60;

  const realBoneMatrices = new Float32Array(30 * 16);

  function writeSkinBone(idx, R_rb, P_pose_rb, scale) {
    const pB = BONE_BIND_RB[idx];
    const c0 = R_rb[0], c1 = R_rb[1], c2 = R_rb[2];
    const sc = scale || 1;
    const rbx = c0[0] * pB[0] + c1[0] * pB[1] + c2[0] * pB[2];
    const rby = c0[1] * pB[0] + c1[1] * pB[1] + c2[1] * pB[2];
    const rbz = c0[2] * pB[0] + c1[2] * pB[1] + c2[2] * pB[2];
    const tx = P_pose_rb[0] - sc * rbx;
    const ty = P_pose_rb[1] - sc * rby;
    const tz = P_pose_rb[2] - sc * rbz;

    const o = idx * 16;
    realBoneMatrices[o + 0]  = (-c2[0] * basis.rx - c2[1] * basis.ux - c2[2] * basis.bx) * sc;
    realBoneMatrices[o + 1]  = (-c2[0] * basis.ry - c2[1] * basis.uy - c2[2] * basis.by) * sc;
    realBoneMatrices[o + 2]  = (-c2[0] * basis.rz - c2[1] * basis.uz - c2[2] * basis.bz) * sc;
    realBoneMatrices[o + 3]  = 0;
    realBoneMatrices[o + 4]  = ( c1[0] * basis.rx + c1[1] * basis.ux + c1[2] * basis.bx) * sc;
    realBoneMatrices[o + 5]  = ( c1[0] * basis.ry + c1[1] * basis.uy + c1[2] * basis.by) * sc;
    realBoneMatrices[o + 6]  = ( c1[0] * basis.rz + c1[1] * basis.uz + c1[2] * basis.bz) * sc;
    realBoneMatrices[o + 7]  = 0;
    realBoneMatrices[o + 8]  = ( c0[0] * basis.rx + c0[1] * basis.ux + c0[2] * basis.bx) * sc;
    realBoneMatrices[o + 9]  = ( c0[0] * basis.ry + c0[1] * basis.uy + c0[2] * basis.by) * sc;
    realBoneMatrices[o + 10] = ( c0[0] * basis.rz + c0[1] * basis.uz + c0[2] * basis.bz) * sc;
    realBoneMatrices[o + 11] = 0;
    realBoneMatrices[o + 12] = basis.ox + tx * basis.rx + ty * basis.ux + tz * basis.bx;
    realBoneMatrices[o + 13] = basis.oy + tx * basis.ry + ty * basis.uy + tz * basis.by;
    realBoneMatrices[o + 14] = basis.oz + tx * basis.rz + ty * basis.uz + tz * basis.bz;
    realBoneMatrices[o + 15] = 1;
  }

  function computeFreeRunnerPose(sc, st) {
    const phase = st.phase;
    const run = st.runBlend;
    const moving = st.activeBlend * (1 - st.idleBlend);
    const speedLean = st.speedLean || 0;
    const tightness = (st.runnerTightness || 0) * moving;
    const stride = (st.strideScale || 1) * (1 - tightness * lerp(0.06, 0.16, run));
    const sprint = st.sprintBlend || 0;
    const clip = sampleRunnerCapture(phase, false, sprint);
    const walk = run < 1 ? sampleRunnerCapture(phase, true) : clip;
    const slope = Math.asin(clamp(-basis.by, -0.32, 0.32));
    const pitch = lerp(0, lerp(-0.10, -clip.lean * 0.78 - 0.045 * speedLean, run), moving) - slope * 0.35;
    const hipYaw = lerp(walk.pelvisYaw * 0.44, clip.pelvisYaw * 0.55, run) * moving;
    const armArc = run * lerp(1, 1.4, sprint);
    const walkingArmClearance = 1 - run;
    const armClearanceScale = S.motionCapture === 'cmu' ? 1 : 0.50;
    const armAngles = clip.arms.map(([swing, bend, splay], i) => {
      const [walkSwing, walkBend, walkSplay] = walk.arms[i];
      return [
        lerp(walkSwing, swing, run) * moving,
        lerp(0.30, lerp(walkBend, bend, run), moving),
        lerp(0.16 * armClearanceScale, lerp(walkSplay, splay, run), moving),
      ];
    });
    // Drive shoulder turn from the retargeted swing. The captured chest can
    // lead in the wrong direction after the arms have been repositioned.
    const [leftSwing, rightSwing] = armAngles.map((angles, i) => {
      const [upper, fore] = runnerArmDirections(angles, i === 0 ? -1 : 1, armArc, walkingArmClearance, null, armClearanceScale);
      return upper[2] + fore[2] * 0.9;
    });
    const chestYaw = (leftSwing - rightSwing) * lerp(0.075, 0.105, run);
    const cornerLean = (st.runnerCornerLean || 0) * moving * lerp(0.5, 1, run);
    const cornerRoll = cornerLean ? m3RotZ(cornerLean) : null;
    const inward = -Math.sin(cornerLean);
    const cornerFootOffset = inward * 0.11 * sc;
    const cornerStanceWidth = (Math.abs(inward) * 0.10 + 0.012 * tightness) * sc;
    const stepWidth = lerp(0.12, lerp(0.08, 0.05, sprint), run);
    const halfStance = lerp(0.106, stepWidth * 0.5, moving) * sc + cornerStanceWidth;
    const rock = lerp(walk.rock, clip.rock - 0.041, run) * 0.38 * moving;
    // Keep the ribcage leaning forward through the stride and counter the
    // road-aligned basis as the road pitches. The pelvis still follows the gait.
    const runningPitch = -0.30 - 0.06 * clip.lean - 0.025 * speedLean - 0.07 * sprint;
    const upperPitch = lerp(-walk.lean * 0.65, runningPitch, run) * moving -
      slope * lerp(0.35, 0.94, run * moving);
    const headPitch = lerp(walk.head, clip.head + 0.194, run) * -0.35 * moving;
    const R0 = m3Mul(m3RotZ(cornerLean * 0.72), m3Mul(m3RotY(hipYaw), m3RotX(pitch * 0.66)));
    const R1 = m3Mul(m3RotZ(cornerLean * 0.82), m3Mul(m3RotY(hipYaw * 0.35), m3RotX(upperPitch * 0.80)));
    const R2 = m3Mul(m3RotZ(cornerLean), m3Mul(m3RotY(chestYaw * 0.48), m3RotX(upperPitch * 0.96)));
    const R3 = m3Mul(m3RotZ(cornerLean), m3Mul(m3RotY(chestYaw), m3Mul(m3RotZ(rock), m3RotX(upperPitch))));
    const R4 = m3Mul(m3RotZ(cornerLean * 0.65), m3RotX(upperPitch * 0.35 + headPitch * 0.55));
    const R5 = m3Mul(m3RotY(cornerLean * 1.10),
      m3Mul(m3RotZ(cornerLean * 0.4), m3RotX(headPitch - Math.PI / 36)));
    // Shift the pelvis inward over the support line. The sole heights stay
    // road-aligned and leg IK resolves the change in hip and foot placement.
    const hip = [
      inward * 0.37 * sc,
      lerp(0.890, lerp(walk.hip, clip.hip, run), moving) * sc,
      HIP_Z_BASE - 0.018 * speedLean * sc * moving,
    ];

    const footPitches = [];
    const footTargets = [];
    const legHips = [];
    const legRig = [[16, LEG_THIGH_L, LEG_SHIN_L], [19, LEG_THIGH_R, LEG_SHIN_R]];
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const [bone, thigh, shin] = legRig[i];
      const hipOffset = m3MulVec(R0, vSub(BONE_BIND_RB[bone], MID_HIP_BIND_RB));
      legHips.push(hip.map((value, axis) => value + hipOffset[axis] * sc));
      const [upper, knee, shoe, capturedLift] = clip.legs[i];
      const [walkUpper, walkKnee, walkShoe, walkLift] = walk.legs[i];
      // The outside foot covers a slightly longer arc around the bend.
      const turnStride = stride * (1 - side * inward * lerp(0.35, 0.68, run));
      const footZ = (thighAngle, kneeAngle) => hip[2] + sc * (
        hipOffset[2] - turnStride * (thigh * Math.sin(thighAngle) + shin * Math.sin(thighAngle - kneeAngle))
      );
      const footPitch = lerp(0, lerp(walkShoe, shoe, run), moving);
      const floor = (FOOT_ANKLE_H + soleLiftForPitch(footPitch)) * sc;
      const runContact = i === 0 ? 0 : lerp(45 / 93, 41 / 83, sprint);
      const walkContact = i === 0 ? 0 : walk.rightContact;
      const runPhase = (phase - runContact + 1) % 1;
      const walkPhase = (phase - walkContact + 1) % 1;
      const flight = Math.max(0, capturedLift) * smoothstep(lerp(0.30, 0.285, sprint), lerp(0.39, 0.37, sprint), runPhase) *
        (1 - smoothstep(0.92, 1, runPhase));
      const step = Math.max(0, walkLift) * smoothstep(0.56, 0.65, walkPhase) *
        (1 - smoothstep(0.92, 1, walkPhase));
      footTargets.push([
        side * halfStance + cornerFootOffset,
        floor + lerp(step, flight, run) * sc * moving,
        lerp(hip[2] - side * 0.012 * sc, lerp(footZ(walkUpper, walkKnee), footZ(upper, knee), run), moving),
      ]);
      footPitches.push(footPitch);
    }

    // Widen just enough for the shoes to pass. Prefer moving the lifted foot
    // so the planted foot travels as little as possible across the ground.
    const [leftFoot, rightFoot] = footTargets;
    const footRise = rightFoot[1] - leftFoot[1];
    const passing = (1 - smoothstep(0.16 * sc, 0.28 * sc, Math.abs(rightFoot[2] - leftFoot[2]))) *
      (1 - smoothstep(0.045 * sc, 0.11 * sc, Math.abs(footRise)));
    const extraWidth = Math.max(0, 0.102 * sc - 2 * halfStance) * passing;
    const rightShare = smoothstep(-0.055 * sc, 0.055 * sc, footRise);
    leftFoot[0] -= extraWidth * (1 - rightShare);
    rightFoot[0] += extraWidth * rightShare;

    // Shorten an overreaching step horizontally. Pulling the pelvis down
    // whenever a foot nears full extension makes the torso hitch twice a stride.
    const knees = legHips.map(([x, y, z], i) => {
      const foot = footTargets[i], [, thigh, shin] = legRig[i];
      const dx = foot[0] - x, dy = foot[1] - y, dz = foot[2] - z;
      const reach = (thigh + shin) * sc * 0.997;
      const maxZ = Math.sqrt(Math.max(0, reach * reach - dx * dx - dy * dy));
      // Ease into the leg's reach limit so the knee starts bending gradually.
      const band = Math.min(maxZ, 0.075 * sc);
      const distance = Math.abs(dz);
      if (band > 0 && distance > maxZ - band) {
        const t = clamp((distance - maxZ + band) / (2 * band), 0, 1);
        foot[2] = z + Math.sign(dz) * (maxZ - band * (1 - t) ** 2);
      } else {
        foot[2] = z + clamp(dz, -maxZ, maxZ);
      }
      return solveTwoBoneIK(x, y, z, ...foot, thigh * sc, shin * sc, 0, z - foot[2], dy);
    });
    return { style: 'runner', hipTarget: hip, R0, R1, R2, R3, R4, R5, footTargets, footPitches,
      legHips, knees, armAngles, armArc, walkingArmClearance, armClearanceScale, cornerLean, cornerRoll, gripTargets: null, gripSegs: null };
  }

  function computeRunnerPose(sc, st, lean, steerPt) {
    const style = S.bikeStyle || 'treadmill';
    if (style === 'runner') return computeFreeRunnerPose(sc, st);
    const isFliz = style === 'fliz';
    const isHalfbike = style === 'halfbike';
    const isGlide = style === 'glidecycle';
    const groundTopY = (style === 'treadmill') ? DECK_TOP_Y : 0;

    const active = st.activeBlend;
    const idle = st.idleBlend;
    const runB = st.runBlend;
    const phi = st.phase;
    const phi2 = phi * Math.PI * 2;
    const sScale = st.strideScale || 1;
    const spdLean = (st.speedLean || 0) * active * (1 - idle);
    const slopePitch = Math.asin(clamp(-basis.by, -0.32, 0.32));

    let footTargets, footPitches, hipX, hipY, hipZ, torsoPitch, R0, R1, R2, R3, R4, R5;
    let coastLX = -0.092, coastRX = 0.092;

    if (isHalfbike) {
      // Halfbike: forward standing pedaling (top -> front -> bottom -> back) on forefoot/midfoot
      const cAng = (st.crankPhase ?? 0.75) * Math.PI * 2;
      const CR_R = 0.125, CR_Y = 0.245, CR_Z = 0.02;
      const BALL_FWD = 0.095 * sc;
      const SOLE_DROP = 0.092 * sc;
      const pedalPitch = (ang) => -0.22 + 0.24 * Math.cos(ang) + 0.08 * Math.sin(ang);
      const pedalAnkle = (x, pedY, pedZ, fp) => [
        x,
        (pedY + 0.012) + SOLE_DROP * Math.cos(fp) - BALL_FWD * Math.sin(fp),
        pedZ + SOLE_DROP * Math.sin(fp) + BALL_FWD * Math.cos(fp),
      ];

      const lAng = cAng;
      const rAng = cAng + Math.PI;
      const lFp = pedalPitch(lAng);
      const rFp = pedalPitch(rAng);
      const lPedY = CR_Y - Math.sin(lAng) * CR_R, lPedZ = CR_Z - Math.cos(lAng) * CR_R;
      const rPedY = CR_Y - Math.sin(rAng) * CR_R, rPedZ = CR_Z - Math.cos(rAng) * CR_R;
      const lAnk = pedalAnkle(-0.145, lPedY, lPedZ, lFp);
      const rAnk = pedalAnkle( 0.145, rPedY, rPedZ, rFp);

      // When stopped, right forefoot rests on current right pedal (settled at bottom), left steps onto ground
      const idleLA = [-0.21 * sc, FOOT_ANKLE_H * sc, CR_Z + 0.06];
      const idleRFp = -0.14;
      const idleRA = pedalAnkle(0.145, rPedY, rPedZ, idleRFp);
      footTargets = [
        [lerp(lAnk[0], idleLA[0], idle), lerp(lAnk[1], idleLA[1], idle), lerp(lAnk[2], idleLA[2], idle)],
        [lerp(rAnk[0], idleRA[0], idle), lerp(rAnk[1], idleRA[1], idle), lerp(rAnk[2], idleRA[2], idle)],
      ];
      footPitches = [
        lerp(lFp, 0, idle),
        lerp(rFp, idleRFp, idle),
      ];

      // Dynamic standing COM weight transfer: drop and shift onto the pushing pedal, rise & recenter over the top
      const pedalBob = -Math.sin(cAng * 2 - 0.20) * 0.038 * sc * active * (1 - idle);
      const latShift = -Math.cos(cAng - 0.55) * 0.036 * sc * active * (1 - idle);
      const foreAftPump = Math.sin(cAng * 2 - 0.20) * 0.020 * sc * active * (1 - idle);
      const hipRoll = Math.cos(cAng - 0.55) * 0.055 * active * (1 - idle);
      const hipYaw = Math.sin(cAng - 0.35) * 0.048 * active * (1 - idle);
      const pitchPump = -Math.sin(cAng * 2 - 0.20) * 0.045 * active * (1 - idle);

      hipX = lerp(latShift, -0.04 * sc, idle);
      hipY = lerp(0.985 * sc + pedalBob, 0.892 * sc, idle);
      hipZ = -0.030 - spdLean * 0.012 + foreAftPump;
      torsoPitch = lerp(-0.17 - lerp(0.02, 0.08, spdLean) + pitchPump - slopePitch * 0.40, -0.08 - slopePitch * 0.25, idle);
      R0 = m3Mul(m3RotY(hipYaw), m3Mul(m3RotZ(hipRoll), m3RotX(torsoPitch * 0.72)));
      R1 = m3Mul(m3RotY(hipYaw * 0.40), m3Mul(m3RotZ(hipRoll * 0.20), m3RotX(torsoPitch * 0.86)));
      R2 = m3Mul(m3RotY(-hipYaw * 0.15), m3Mul(m3RotZ(-hipRoll * 0.28), m3RotX(torsoPitch * 0.96)));
      R3 = m3Mul(m3RotY(-hipYaw * 0.35), m3Mul(m3RotZ(-hipRoll * 0.45), m3RotX(torsoPitch * 1.00)));
      R4 = m3RotX(torsoPitch * 0.35);
      R5 = m3RotX(torsoPitch * 0.05);
    } else {
      const hipZc = isFliz ? 0.183 : (isGlide ? 0.020 : HIP_Z_BASE);
      const fwdMul = isFliz ? lerp(0.95, 1.14, runB)
        : (isGlide ? lerp(1.15, 1.55, runB) : lerp(0.96, 0.90, runB));
      const backMul = isFliz ? lerp(0.77, 0.88, runB)
        : (isGlide ? lerp(1.15, 1.50, runB) : lerp(0.96, 0.92, runB));
      const kickScale = isGlide ? 1.15 : (isFliz ? 0.74 : 0.88);

      const sampleFoot = (phase) => evalFootGait(phase, runB, sc, sScale, groundTopY, fwdMul, backMul, kickScale, hipZc, false);
      const gL = sampleFoot(phi);
      const gR = sampleFoot((phi + 0.5) % 1);

      const ankleSurfY = groundTopY + FOOT_ANKLE_H * sc;
      const stepLat = isFliz ? lerp(0.148, 0.168, runB) * sc : lerp(0.088, 0.066, runB);
      const coastLZ = hipZc - 0.05;
      const coastRZ = hipZc + 0.06;

      const cl = Math.cos(lean), sl = Math.sin(lean);
      const idleRX = 0.095 * sc, idleRZ = hipZc + 0.02;
      const idleLX = -0.26 * sc;
      const idleLZ = hipZc - 0.02;
      const idleLY = (FOOT_ANKLE_H * sc + idleLX * sl) / Math.max(0.5, cl);

      const moveFootL = [
        -lerp(0.095, stepLat, active),
        lerp(ankleSurfY, gL.y, active),
        lerp(coastLZ, gL.z, active),
      ];
      const moveFootR = [
        lerp(0.095, stepLat, active),
        lerp(ankleSurfY, gR.y, active),
        lerp(coastRZ, gR.z, active),
      ];
      footTargets = [
        [lerp(moveFootL[0], idleLX, idle), lerp(moveFootL[1], idleLY, idle), lerp(moveFootL[2], idleLZ, idle)],
        [lerp(moveFootR[0], idleRX, idle), lerp(moveFootR[1], ankleSurfY, idle), lerp(moveFootR[2], idleRZ, idle)],
      ];
      footPitches = [
        lerp(lerp(0, gL.pitch, active), 0, idle),
        lerp(lerp(0, gR.pitch, active), 0, idle),
      ];

      // Cohesive pelvis bounce, sway & yaw synced 1:1 to Contact -> Down -> Push -> Up/Flight
      const walkBounce = -Math.cos(phi2 * 2) * 0.011 * sScale;
      const runBounceAmp = (isFliz || isGlide) ? 0.006 : 0.017;
      const runBouncePhase = Math.PI * 4 * 0.09;
      const runBounce = -Math.cos(phi2 * 2 - runBouncePhase) * runBounceAmp * sScale;
      const bounce = lerp(walkBounce * ((isFliz || isGlide) ? 0.25 : 1.0), runBounce, runB) * active * (1 - idle);
      const suspDamp = (isFliz || isGlide) ? 0.22 : 1.0;
      const latSway = -Math.sin(phi2) * lerp(0.012, 0.006, runB) * active * (1 - idle) * suspDamp;
      const hipRoll = Math.sin(phi2) * lerp(0.024, 0.032, runB) * active * (1 - idle) * suspDamp;
      const hipYaw = -Math.cos(phi2 - 0.35) * lerp(0.038, 0.052, runB) * active * (1 - idle) * suspDamp;

      const baseHipH = isFliz ? (lerp(0.764, 0.746, runB) + FLIZ_FRAME_RISE) * sc
        : (isGlide ? lerp(0.760, 0.745, runB) * sc
        : lerp(0.785, 0.792, runB) * sc);
      const idleHipY = style === 'treadmill'
        ? 0.855 * sc
        : ankleSurfY + (isFliz ? 0.782 + FLIZ_FRAME_RISE : (isGlide ? 0.760 : 0.795)) * sc;
      hipX = lerp(latSway, isGlide ? 0 : (-0.048 * sc), idle);
      hipY = lerp(ankleSurfY + baseHipH + bounce, idleHipY, idle);
      hipZ = isFliz
        ? (hipZc + spdLean * 0.004)
        : (isGlide ? hipZc
        : (hipZc - spdLean * 0.012 - Math.max(0, slopePitch) * 0.05 * (1 - idle) - Math.max(0, -slopePitch) * 0.02 * (1 - idle)));

      if (isFliz) {
        // Fliz: convex arched torso matching the overhead frame from steeper sacrum/lumbar to arched upper back
        torsoPitch = lerp(
          -0.97 - 0.045 * spdLean - slopePitch * 0.18,
          -0.92 - slopePitch * 0.12,
          idle
        );
        R0 = m3Mul(m3RotY(hipYaw), m3Mul(m3RotZ(hipRoll), m3RotX(torsoPitch * 0.86)));
        R1 = m3Mul(m3RotY(hipYaw * 0.25), m3Mul(m3RotZ(hipRoll * 0.20), m3RotX(torsoPitch * 1.02)));
        R2 = m3RotX(torsoPitch * 1.01);
        R3 = m3RotX(torsoPitch * 1.045);
        R4 = m3RotX(torsoPitch * 0.45);
        R5 = m3RotX(torsoPitch * 0.08);
      } else if (isGlide) {
        // GlideCycle: comfortably upright in pelvic suspension saddle, upper body relaxed and steady
        torsoPitch = lerp(
          -0.12 - lerp(0.01, 0.06, spdLean) - slopePitch * 0.35,
          -0.10 - slopePitch * 0.20,
          idle
        );
        R0 = m3Mul(m3RotY(hipYaw), m3Mul(m3RotZ(hipRoll), m3RotX(torsoPitch * 0.72)));
        R1 = m3Mul(m3RotY(hipYaw * 0.35), m3Mul(m3RotZ(hipRoll * 0.30), m3RotX(torsoPitch * 0.86)));
        R2 = m3RotX(torsoPitch * 0.96);
        R3 = m3RotX(torsoPitch * 1.00);
        R4 = m3RotX(torsoPitch * 0.35);
        R5 = m3RotX(torsoPitch * 0.04);
      } else {
        // Treadmill bike: upright torso at low speed, leaning forward noticeably into belt & bar as speed increases
        torsoPitch = lerp(
          lerp(-0.04, -0.06, active) - lerp(0.02, 0.24, spdLean) - slopePitch * 0.65,
          -0.03 - slopePitch * 0.35,
          idle
        );
        R0 = m3Mul(m3RotY(hipYaw), m3Mul(m3RotZ(hipRoll), m3RotX(torsoPitch * 0.70)));
        R1 = m3Mul(m3RotY(hipYaw * 0.42), m3Mul(m3RotZ(hipRoll * 0.40), m3RotX(torsoPitch * 0.85)));
        R2 = m3Mul(m3RotY(hipYaw * 0.10), m3Mul(m3RotZ(hipRoll * 0.08), m3RotX(torsoPitch * 0.96)));
        R3 = m3RotX(torsoPitch * 1.00);
        R4 = m3RotX(torsoPitch * 0.40);
        R5 = m3RotX(torsoPitch * 0.05);
      }
    }

    // Clamp hipY dynamically if either foot reaches near full leg extension
    const hipLocal = [16, 19].map((i) => m3MulVec(R0, vSub(BONE_BIND_RB[i], MID_HIP_BIND_RB)));
    const legReach = (LEG_THIGH_L + LEG_SHIN_L) * sc * 0.993;
    let clampedHipY = hipY;
    for (let i = 0; i < 2; i++) {
      const hx = hipX + hipLocal[i][0] * sc;
      const hz = hipZ + hipLocal[i][2] * sc;
      const dx = footTargets[i][0] - hx;
      const dz = footTargets[i][2] - hz;
      const availY = Math.sqrt(Math.max(legReach * legReach - dx * dx - dz * dz, 0));
      const maxHy = footTargets[i][1] + availY;
      const hyCurr = clampedHipY + hipLocal[i][1] * sc;
      if (hyCurr > maxHy) {
        clampedHipY -= (hyCurr - maxHy);
      }
    }

    // Handlebar grip endpoints (or swinging arm phase when free-running)
    let gripSegs = null;
    let gripL = null, gripR = null;
    if (isFliz) {
      gripSegs = [-1, 1].map((side) => flizGrip(side, steerPt));
    } else if (isHalfbike) {
      gripSegs = [
        [steerPt(-0.105, 1.150, -0.410), steerPt(-0.220, 1.148, -0.410)],
        [steerPt( 0.105, 1.150, -0.410), steerPt( 0.220, 1.148, -0.410)],
      ];
    } else if (isGlide) {
      gripSegs = [
        [steerPt(-0.200, 0.968, -0.395), steerPt(-0.275, 0.955, -0.295)],
        [steerPt( 0.200, 0.968, -0.395), steerPt( 0.275, 0.955, -0.295)],
      ];
    } else {
      gripSegs = [
        [steerPt(-0.218, 1.238, -0.410), steerPt(-0.300, 1.219, -0.314)],
        [steerPt( 0.218, 1.238, -0.410), steerPt( 0.300, 1.219, -0.314)],
      ];
    }
    if (gripSegs) {
      gripL = [
        lerp(gripSegs[0][0][0], gripSegs[0][1][0], 0.54),
        lerp(gripSegs[0][0][1], gripSegs[0][1][1], 0.54),
        lerp(gripSegs[0][0][2], gripSegs[0][1][2], 0.54),
      ];
      gripR = [
        lerp(gripSegs[1][0][0], gripSegs[1][1][0], 0.54),
        lerp(gripSegs[1][0][1], gripSegs[1][1][1], 0.54),
        lerp(gripSegs[1][0][2], gripSegs[1][1][2], 0.54),
      ];
    }

    return {
      style,
      hipTarget: [hipX, clampedHipY, hipZ],
      R0, R1, R2, R3, R4, R5,
      footTargets,
      footPitches,
      gripTargets: gripSegs ? [gripL, gripR] : null,
      gripSegs,
      coastLX, coastRX,
    };
  }

  function poseRealBiketerraAvatar(rider, st, lean, steer, steerPt) {
    const sc = (rider && Number.isFinite(rider.renderScale) && rider.renderScale > 0.2) ? rider.renderScale : 1;
    const pose = computeRunnerPose(sc, st, lean, steerPt);
    const idle = st.idleBlend;

    const rootOff = m3MulVec(pose.R0, vSub(BONE_BIND_RB[0], MID_HIP_BIND_RB));
    const P0 = [
      pose.hipTarget[0] + rootOff[0] * sc,
      pose.hipTarget[1] + rootOff[1] * sc,
      pose.hipTarget[2] + rootOff[2] * sc,
    ];

    const stepJoint = (parentP, parentR, pIdx, cIdx) => {
      const d = m3MulVec(parentR, vSub(BONE_BIND_RB[cIdx], BONE_BIND_RB[pIdx]));
      return [parentP[0] + d[0] * sc, parentP[1] + d[1] * sc, parentP[2] + d[2] * sc];
    };

    const P1 = stepJoint(P0, pose.R0, 0, 1);
    const P2 = stepJoint(P1, pose.R1, 1, 2);
    const P3 = stepJoint(P2, pose.R2, 2, 3);
    const P4 = stepJoint(P3, pose.R3, 3, 4);
    const P5 = stepJoint(P4, pose.R4, 4, 5);

    writeSkinBone(0, pose.R0, P0, sc);
    writeSkinBone(1, pose.R1, P1, sc);
    writeSkinBone(2, pose.R2, P2, sc);
    writeSkinBone(3, pose.R3, P3, sc);
    writeSkinBone(4, pose.R4, P4, sc);
    writeSkinBone(5, pose.R5, P5, sc);

    // Legs (16..18 left, 19..21 right): standing/running with forward (-Z) knee pole and subtle toe-out
    const legs = [
      { idx: 0, side: -1, hipI: 16, kneeI: 17, footI: 18, lThigh: LEG_THIGH_L * sc, lShin: LEG_SHIN_L * sc },
      { idx: 1, side:  1, hipI: 19, kneeI: 20, footI: 21, lThigh: LEG_THIGH_R * sc, lShin: LEG_SHIN_R * sc },
    ];
    for (const lg of legs) {
      const pHip = stepJoint(P0, pose.R0, 0, lg.hipI);
      const pFoot = pose.footTargets[lg.idx];
      const legDx = pFoot[0] - pHip[0], legDy = pFoot[1] - pHip[1], legDz = pFoot[2] - pHip[2];
      const legDist = Math.hypot(legDx, legDy, legDz) || 1;
      const fyLeg = legDy / legDist, fzLeg = legDz / legDist;
      const kneeLatBias = -lg.side * lerp(0.014, pose.style === 'fliz' ? 0.016 : 0.038, st.runBlend) * st.activeBlend * (1 - idle);
      const pKnee = pose.knees?.[lg.idx] || solveTwoBoneIK(
        pHip[0], pHip[1], pHip[2],
        pFoot[0], pFoot[1], pFoot[2],
        lg.lThigh, lg.lShin,
        kneeLatBias,
        fyLeg < -0.15 ? -fzLeg : 0.04,
        fyLeg < -0.15 ?  fyLeg : -1.0
      );
      const rThigh = alignFrame(
        vSub(BONE_BIND_RB[lg.kneeI], BONE_BIND_RB[lg.hipI]), [1, 0, 0],
        vSub(pKnee, pHip), [1, 0, 0]
      );
      const rShin = alignFrame(
        vSub(BONE_BIND_RB[lg.footI], BONE_BIND_RB[lg.kneeI]), [1, 0, 0],
        vSub(pFoot, pKnee), [1, 0, 0]
      );
      const pFootActual = stepJoint(pKnee, rShin, lg.kneeI, lg.footI);
      let rFoot = m3Mul(m3RotY(-lg.side * 0.055), m3RotX(pose.footPitches[lg.idx]));
      if (lg.side < 0 && idle > 0.01 && Math.abs(lean) > 0.001) {
        rFoot = m3Mul(m3RotAxis([0, 0, 1], -lean * idle), rFoot);
      }

      writeSkinBone(lg.hipI,  rThigh, pHip,        sc);
      writeSkinBone(lg.kneeI, rShin,  pKnee,       sc);
      writeSkinBone(lg.footI, rFoot,  pFootActual, sc);
    }

    // Arms (6..10,22..25 left; 11..15,26..29 right): palm on top of rubber grip, dorsal UP ([side,0,0] bind normal!)
    const arms = [
      { idx: 0, side: -1, shI: 6,  upI: 7,  foI: 8,  haI: 9,  fiI: 10, fmI: 22, ftI: 23, thI: 24, ttI: 25, lUp: ARM_UP_L * sc, lFo: ARM_FORE_L * sc, bendBind: ARM_BEND_BIND_L },
      { idx: 1, side:  1, shI: 11, upI: 12, foI: 13, haI: 14, fiI: 15, fmI: 26, ftI: 27, thI: 28, ttI: 29, lUp: ARM_UP_R * sc, lFo: ARM_FORE_R * sc, bendBind: ARM_BEND_BIND_R },
    ];
    for (const ar of arms) {
      const pSh = stepJoint(P3, pose.R3, 3, ar.shI);
      const pUp = stepJoint(pSh, pose.R3, ar.shI, ar.upI);

      const handLen = vLen(vSub(BONE_BIND_RB[ar.haI], BONE_BIND_RB[ar.fiI])) * sc;
      let pWrist, gripDir, dorsalPose, poleX, poleY, poleZ, swingElbow;
      if (!pose.gripSegs) {
        const [uUpper, uFore] = runnerArmDirections(pose.armAngles[ar.idx], ar.side, pose.armArc, pose.walkingArmClearance, pose.cornerRoll, pose.armClearanceScale);
        swingElbow = pUp.map((value, axis) => value + uUpper[axis] * ar.lUp);
        pWrist = swingElbow.map((value, axis) => value + uFore[axis] * ar.lFo);
      } else {
        const gStart = pose.gripSegs[ar.idx][0];
        const gEnd = pose.gripSegs[ar.idx][1];
        const gAxis = vNorm(vSub(gStart, gEnd)); // outer -> inner along black grip (matches bind +Y thumb edge!)
        const rawFwd = vCross([0, 1, 0], gAxis);
        const fwdHoriz = vNorm([-ar.side * rawFwd[0], -ar.side * rawFwd[1], -ar.side * rawFwd[2]]);
        const rawUp = vCross(gAxis, fwdHoriz);
        const barUp = vNorm([-ar.side * rawUp[0], -ar.side * rawUp[1], -ar.side * rawUp[2]]);

        const gMid = pose.gripTargets[ar.idx];
        const pKnuckle = [
          gMid[0] + barUp[0] * 0.023 + fwdHoriz[0] * 0.011,
          gMid[1] + barUp[1] * 0.023 + fwdHoriz[1] * 0.011,
          gMid[2] + barUp[2] * 0.023 + fwdHoriz[2] * 0.011,
        ];

        // Two-pass forearm-aligned wrist solver so the wrist stays straight across all speeds & idle
        const armFwd = vNorm([pKnuckle[0] - pUp[0], 0, pKnuckle[2] - pUp[2]]);
        const horizDir = vNorm([
          lerp(fwdHoriz[0], armFwd[0], 0.80),
          lerp(fwdHoriz[1], armFwd[1], 0.80),
          lerp(fwdHoriz[2], armFwd[2], 0.80),
        ]);
        const dhArm = pUp[1] - pKnuckle[1];
        const baseTilt = clamp(dhArm * 0.55 - 0.04, -0.02, 0.24);
        const cBase = Math.cos(baseTilt), sBase = Math.sin(baseTilt);
        gripDir = vNorm([
          horizDir[0] * cBase - barUp[0] * sBase,
          horizDir[1] * cBase - barUp[1] * sBase,
          horizDir[2] * cBase - barUp[2] * sBase,
        ]);
        pWrist = [
          pKnuckle[0] - gripDir[0] * handLen,
          pKnuckle[1] - gripDir[1] * handLen,
          pKnuckle[2] - gripDir[2] * handLen,
        ];

        poleX = ar.side * (pose.style === 'fliz' ? 0.32 : 0.14);
        poleY = -0.90;
        poleZ = pose.style === 'fliz' ? -0.56 : 0.40;
        const pElbow0 = solveTwoBoneIK(
          pUp[0], pUp[1], pUp[2],
          pWrist[0], pWrist[1], pWrist[2],
          ar.lUp, ar.lFo,
          poleX, poleY, poleZ
        );
        const foreToKnuckle = vNorm(vSub(pKnuckle, pElbow0));
        gripDir = vNorm([
          lerp(gripDir[0], foreToKnuckle[0], 0.72),
          lerp(gripDir[1], foreToKnuckle[1], 0.72),
          lerp(gripDir[2], foreToKnuckle[2], 0.72),
        ]);
        pWrist = [
          pKnuckle[0] - gripDir[0] * handLen,
          pKnuckle[1] - gripDir[1] * handLen,
          pKnuckle[2] - gripDir[2] * handLen,
        ];

        const dDotG = vDot(barUp, gripDir);
        dorsalPose = vNorm([
          barUp[0] - gripDir[0] * dDotG,
          barUp[1] - gripDir[1] * dDotG,
          barUp[2] - gripDir[2] * dDotG,
        ]);

        const maxArmReach = ar.lUp + ar.lFo - 0.008;
        const dxW = pWrist[0] - pUp[0], dyW = pWrist[1] - pUp[1], dzW = pWrist[2] - pUp[2];
        const distW = Math.hypot(dxW, dyW, dzW);
        if (distW > maxArmReach && distW > 1e-4) {
          const shift = distW - maxArmReach;
          pUp[0] += (dxW / distW) * shift;
          pUp[1] += (dyW / distW) * shift;
          pUp[2] += (dzW / distW) * shift;
        }
      }

      const pElbow = swingElbow || solveTwoBoneIK(
        pUp[0], pUp[1], pUp[2],
        pWrist[0], pWrist[1], pWrist[2],
        ar.lUp, ar.lFo,
        poleX, poleY, poleZ
      );
      const midArm = [
        (pUp[0] + pWrist[0]) * 0.5,
        (pUp[1] + pWrist[1]) * 0.5,
        (pUp[2] + pWrist[2]) * 0.5,
      ];
      let bendPose = vSub(pElbow, midArm);
      if (vLen(bendPose) < 0.01) bendPose = [ar.side * 0.16, -0.90, 0.40];

      const rUp0 = alignFrame(
        vSub(BONE_BIND_RB[ar.foI], BONE_BIND_RB[ar.upI]), ar.bendBind,
        vSub(pElbow, pUp), bendPose
      );
      const rFo0 = alignFrame(
        vSub(BONE_BIND_RB[ar.haI], BONE_BIND_RB[ar.foI]), ar.bendBind,
        vSub(pWrist, pElbow), bendPose
      );
      const pWristActual = stepJoint(pElbow, rFo0, ar.foI, ar.haI);
      const handAxisBind = vSub(BONE_BIND_RB[ar.fiI], BONE_BIND_RB[ar.haI]);
      const axF = vNorm(vSub(pWristActual, pElbow));
      const axU = vNorm(vSub(pElbow, pUp));
      const perp = (v) => {
        const d = vDot(v, axF);
        return [v[0] - axF[0] * d, v[1] - axF[1] * d, v[2] - axF[2] * d];
      };
      let rHand, rollAxisBind, rollFrom;
      if (pose.gripSegs) {
        // Use the dorsal direction for the precise handlebar grip.
        rollAxisBind = [ar.side, 0, 0];
        rHand = alignFrame(handAxisBind, rollAxisBind, gripDir, dorsalPose);
        rollFrom = rFo0;
      } else {
        // The modeled thumb is offset from the old dorsal axis. Align using
        // the actual thumb edge: forward beside the thigh, up at arm drive.
        rollAxisBind = vSub(BONE_BIND_RB[ar.thI], BONE_BIND_RB[ar.haI]);
        const acrossBody = pose.cornerRoll ? m3MulVec(pose.cornerRoll, [1, 0, 0]) : [1, 0, 0];
        const thumbSide = vCross(acrossBody, axF);
        rHand = alignFrame(handAxisBind, rollAxisBind, axF, thumbSide);
        rollFrom = m3Mul(m3Swing(m3MulVec(rFo0, handAxisBind), axF, 1), rFo0);
      }
      const uF = perp(m3MulVec(rollFrom, rollAxisBind));
      const uH = perp(m3MulVec(rHand, rollAxisBind));
      const twist = Math.atan2(vDot(axF, vCross(uF, uH)), vDot(uF, uH));
      const forearmRoll = twist * (pose.gripSegs ? FOREARM_TWIST_SHARE : 1);
      const rFo = m3Mul(m3RotAxis(axF, forearmRoll), rFo0);
      const nPlane = vNorm(vCross(axU, bendPose));
      const inPlane = vNorm(vCross(nPlane, axU));
      const rUp = m3Mul(m3AnisoScale(inPlane, 1.08, nPlane, 1.02), rUp0);

      // Keep the free hand open with a gentle curve through all the joints.
      const relaxed = pose.walkingArmClearance ?? 0;
      const fC1 = pose.gripSegs ? 0.55 : lerp(0.27, 0.18, relaxed);
      const fC2 = pose.gripSegs ? 1.25 : lerp(0.48, 0.32, relaxed);
      const fC3 = pose.gripSegs ? 1.90 : lerp(0.63, 0.43, relaxed);
      const curlAxis = vNorm(vCross(handAxisBind, [-ar.side, 0, 0]));
      const curl = (angle) => pose.gripSegs ? m3RotY(ar.side * angle) : m3RotAxis(curlAxis, angle);
      const pFing = stepJoint(pWristActual, rHand, ar.haI, ar.fiI);
      const rFing = m3Mul(rHand, curl(fC1));
      const pFingMid = stepJoint(pFing, rFing, ar.fiI, ar.fmI);
      const rFingMid = m3Mul(rHand, curl(fC2));
      const pFingTip = stepJoint(pFingMid, rFingMid, ar.fmI, ar.ftI);
      const rFingTip = m3Mul(rHand, curl(fC3));

      const pThumb = stepJoint(pWristActual, rHand, ar.haI, ar.thI);
      let thumbRotation, thumbTipRotation;
      if (pose.gripSegs) {
        thumbRotation = m3Mul(m3RotX(-0.74), m3RotZ(ar.side * 0.96));
        thumbTipRotation = m3Mul(m3RotX(-1.26), m3RotZ(ar.side * 1.68));
      } else {
        // Rest the thumb along the index edge of the palm without closing
        // it across the fingers as a grip would.
        const fingerBase = vSub(BONE_BIND_RB[ar.fiI], BONE_BIND_RB[ar.thI]);
        const thumbAxis = vSub(BONE_BIND_RB[ar.ttI], BONE_BIND_RB[ar.thI]);
        const thumbGoal = [fingerBase[0] + ar.side * 0.008, fingerBase[1] + 0.025, fingerBase[2]];
        thumbRotation = m3Swing(thumbAxis, thumbGoal, 0.66);
        thumbTipRotation = m3Mul(curl(0.08), thumbRotation);
      }
      const rThumb = m3Mul(rHand, thumbRotation);
      const pThumbTip = stepJoint(pThumb, rThumb, ar.thI, ar.ttI);
      const rThumbTip = m3Mul(rHand, thumbTipRotation);

      const swingQ = m3Swing(
        m3MulVec(pose.R3, vSub(BONE_BIND_RB[ar.foI], BONE_BIND_RB[ar.upI])),
        vSub(pElbow, pUp),
        pose.style === 'runner' ? SHOULDER_FOLLOW * 0.35 : SHOULDER_FOLLOW
      );
      const rSh = m3Mul(swingQ, pose.R3);
      const dSh = vSub(pSh, pUp);
      const dShR = m3MulVec(swingQ, dSh);
      const pShPose = [pUp[0] + dShR[0], pUp[1] + dShR[1], pUp[2] + dShR[2]];

      writeSkinBone(ar.shI, rSh,       pShPose,      sc);
      writeSkinBone(ar.upI, rUp,       pUp,          sc);
      writeSkinBone(ar.foI, rFo,       pElbow,       sc);
      writeSkinBone(ar.haI, rHand,     pWristActual, sc);
      writeSkinBone(ar.fiI, rFing,     pFing,        sc);
      writeSkinBone(ar.fmI, rFingMid,  pFingMid,     sc);
      writeSkinBone(ar.ftI, rFingTip,  pFingTip,     sc);
      writeSkinBone(ar.thI, rThumb,    pThumb,       sc);
      writeSkinBone(ar.ttI, rThumbTip, pThumbTip,    sc);
    }
  }

  function runnerHeadingDelta(previous, forward) {
    return Math.atan2(previous[2] * forward[0] - previous[0] * forward[2],
      previous[0] * forward[0] + previous[2] * forward[2]);
  }

  function smoothRunnerForward(previous, forward, dt) {
    if (!previous || vDot(previous, forward) <= 0) return forward;
    const turn = Math.abs(runnerHeadingDelta(previous, forward));
    // Keep pitch filtering on hills. Catch up faster in yaw when the road
    // turns sharply so the feet do not appear to run across the path.
    const yawTime = lerp(0.13, 0.047, smoothstep(0.035, 0.19, turn));
    const yawWeight = 1 - Math.exp(-dt / yawTime);
    const pitchWeight = 1 - Math.exp(-dt / 0.13);
    return vNorm(previous.map((value, i) => lerp(value, forward[i], i === 1 ? pitchWeight : yawWeight)));
  }

  function updateRunnerCornerLean(st, previous, forward, speed, dt) {
    if (dt <= 0) return;
    let targetLean = 0, targetTightness = 0;
    if (previous && speed > 0.8) {
      // Positive yaw means a left turn; positive roll tips the torso left.
      const turn = runnerHeadingDelta(previous, forward);
      if (Math.abs(turn) < 0.30) {
        const yawRate = turn / dt;
        const lateralAccel = speed * yawRate;
        const bend = Math.sign(lateralAccel) * Math.max(0, Math.abs(lateralAccel) - 0.12);
        targetLean = clamp(bend * 0.045, -RUNNER_MAX_CORNER_LEAN, RUNNER_MAX_CORNER_LEAN);
        // Use curvature rather than speed alone to distinguish a hairpin from
        // a gentle high-speed bend. The latter can lean without quick steps.
        targetTightness = smoothstep(0.022, 0.11, Math.abs(yawRate) / Math.max(speed, 2));
      }
    }
    const weight = 1 - Math.exp(-dt / 0.22);
    st.runnerCornerLean = lerp(st.runnerCornerLean || 0, targetLean, weight);
    st.runnerTightness = lerp(st.runnerTightness || 0, targetTightness, weight);
  }

  function buildRunbikeAndRunnerMesh(rider, st, ox, oz, useRealAvatar) {
    const sim = rider.sim;
    const mid = sim.midPosition || sim.position;
    if (!mid || !Number.isFinite(mid.x)) return false;

    let fx = 0, fy = 0, fz = -1;
    if (sim.frontPosition && sim.position) {
      const dfx = sim.frontPosition.x - sim.position.x;
      const dfy = sim.frontPosition.y - sim.position.y;
      const dfz = sim.frontPosition.z - sim.position.z;
      const dLen = Math.hypot(dfx, dfy, dfz);
      if (dLen > 0.15) {
        fx = dfx / dLen; fy = dfy / dLen; fz = dfz / dLen;
      }
    }
    if (Math.hypot(fx, fz) < 0.01) {
      const slope = Number.isFinite(sim.grade) ? sim.grade : 0;
      if (Number.isFinite(sim.dx) && Number.isFinite(sim.dz) && Math.hypot(sim.dx, sim.dz) > 0.01) {
        const l = Math.hypot(sim.dx, slope, sim.dz);
        fx = sim.dx / l; fy = slope / l; fz = sim.dz / l;
      } else if (Number.isFinite(sim.heading)) {
        const hx = Math.cos(sim.heading), hz = -Math.sin(sim.heading);
        const l = Math.hypot(hx, slope, hz);
        fx = hx / l; fy = slope / l; fz = hz / l;
      }
    }

    const style = S.bikeStyle || 'treadmill';
    const isRunnerOnly = style === 'runner';
    const isFliz = style === 'fliz';
    const isHalfbike = style === 'halfbike';
    const isGlide = style === 'glidecycle';
    const dt = anim.lastDt > 0 ? anim.lastDt : (1 / 60);
    const spd = Math.max(0, Number.isFinite(sim.speed) ? sim.speed : 0);
    if (isRunnerOnly) {
      // The bike's front and rear sample points can change heading or pitch
      // abruptly on a bend. Smooth the runner's facing before building its basis.
      const previous = st.runnerForward;
      st.runnerForward = smoothRunnerForward(previous, [fx, fy, fz], dt);
      updateRunnerCornerLean(st, previous, st.runnerForward, spd, dt);
      [fx, fy, fz] = st.runnerForward;
    } else {
      st.runnerForward = null;
      st.runnerCornerLean = 0;
      st.runnerTightness = 0;
    }

    let rx = -fz, ry = 0, rz = fx;
    const rl = Math.hypot(rx, rz) || 1;
    rx /= rl; rz /= rl;
    let ux = ry * fz - rz * fy;
    let uy = rz * fx - rx * fz;
    let uz = rx * fy - ry * fx;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;

    let rawSteer = 0;
    if (Number.isFinite(sim.steerAngle) && Math.abs(sim.steerAngle) > 1e-4) {
      rawSteer = clamp(sim.steerAngle, -0.45, 0.45);
    } else if (Number.isFinite(sim.naturalSteerAngle) && Math.abs(sim.naturalSteerAngle) > 1e-4) {
      rawSteer = clamp(sim.naturalSteerAngle, -0.45, 0.45);
    } else if (Number.isFinite(sim.targetSteerAngle) && Math.abs(sim.targetSteerAngle) > 1e-4) {
      rawSteer = clamp(sim.targetSteerAngle, -0.45, 0.45);
    }

    const curHdg = Math.atan2(-fz, fx);
    if (Math.abs(rawSteer) < 1e-4 && st.lastHeading !== null && spd > 0.4 && dt > 1e-4) {
      let dh = curHdg - st.lastHeading;
      if (dh > Math.PI) dh -= Math.PI * 2;
      else if (dh < -Math.PI) dh += Math.PI * 2;
      const wb = (sim.bikeMetrics && sim.bikeMetrics.wheelBase) || 1.72;
      const kappa = (dh / dt) / Math.max(spd, 1.0);
      rawSteer = clamp(Math.atan(wb * kappa), -0.45, 0.45);
    }
    st.lastHeading = curHdg;

    const alphaSteer = 1 - Math.exp(-dt / 0.14);
    st.smoothSteer += (rawSteer - st.smoothSteer) * alphaSteer;
    const steer = st.smoothSteer;


    const rx0 = rx, ry0 = ry, rz0 = rz;
    const ux0 = ux, uy0 = uy, uz0 = uz;

    const idle = st.idleBlend || 0;
    let targetLean = 0;
    if (isRunnerOnly) {
      targetLean = 0;
    } else if (isHalfbike) {
      // Halfbike turns by leaning the upright frame + handlebar sideways while rear 2-wheel truck stays planted
      const wb = 0.78;
      const kappa = Math.tan(steer) / wb;
      const dynLean = -Math.atan2(spd * spd * kappa, 9.81);
      const steerLean = -steer * 0.85;
      targetLean = lerp(clamp(dynLean * 0.65 + steerLean + st.nativeLean * 0.45, -0.38, 0.38), -0.04, idle);
    } else if (idle > 0.05) {
      targetLean = lerp(0, isGlide ? -0.065 : -0.105, idle);
    } else if (Number.isFinite(sim.leanAngle) && Math.abs(sim.leanAngle) > 1e-4) {
      targetLean = sim.leanAngle;
    } else if (Number.isFinite(st.nativeLean) && Math.abs(st.nativeLean) > 1e-4 && spd > 0.4) {
      targetLean = st.nativeLean;
    } else {
      const wb = (sim.bikeMetrics && sim.bikeMetrics.wheelBase) || 1.72;
      const kappa = Math.tan(steer) / wb;
      targetLean = -Math.atan2(spd * spd * kappa, 9.81);
    }
    const alphaLean = 1 - Math.exp(-dt / 0.16);
    st.smoothLean += (clamp(targetLean, -0.45, 0.45) - st.smoothLean) * alphaLean;
    const lean = st.smoothLean;
    if (Math.abs(lean) > 0.001) {
      const cl = Math.cos(lean), sl = Math.sin(lean);
      const nrx = rx * cl - ux * sl, nry = ry * cl - uy * sl, nrz = rz * cl - uz * sl;
      const nux = rx * sl + ux * cl, nuy = ry * sl + uy * cl, nuz = rz * sl + uz * cl;
      rx = nrx; ry = nry; rz = nrz;
      ux = nux; uy = nuy; uz = nuz;
    }

    basis.ox = mid.x - ox;
    basis.oy = mid.y;
    basis.oz = mid.z - oz;
    basis.rx = rx; basis.ry = ry; basis.rz = rz;
    basis.ux = ux; basis.uy = uy; basis.uz = uz;
    basis.bx = -fx; basis.by = -fy; basis.bz = -fz;

    const d = resolveRiderDesign(rider);
    const useRiderBikeColors = S.colorSource !== 'custom';
    const hasBikeFrame = d && d.bike_frame_color != null && d.bike_frame_color !== '';
    const hasSidewall = d && d.bike_sidewall_color != null && d.bike_sidewall_color !== '';
    let cFrame;
    if (isFliz) {
      cFrame = useRiderBikeColors ? [0.93, 0.72, 0.08] : hexToRgb(S.frameColor, '#eab308');
    } else if (isGlide) {
      cFrame = useRiderBikeColors ? [0.09, 0.42, 0.16] : hexToRgb(S.frameColor, '#15803d');
    } else if (isHalfbike) {
      cFrame = (useRiderBikeColors && hasBikeFrame)
        ? hexToRgb(d.bike_frame_color, '#334155')
        : (useRiderBikeColors ? [0.22, 0.24, 0.28] : hexToRgb(S.frameColor, '#334155'));
    } else {
      cFrame = (useRiderBikeColors && hasBikeFrame)
        ? hexToRgb(d.bike_frame_color, S.frameColor || '#1d4ed8')
        : hexToRgb(S.frameColor, '#1d4ed8');
    }
    const cFrameDark = shadeRgb(cFrame, 0.72);
    const cTrim = useRiderBikeColors
      ? [0.78, 0.81, 0.86]
      : hexToRgb(S.trimColor, '#cbd5e1');
    const cTire = (useRiderBikeColors && hasSidewall)
      ? hexToRgb(d.bike_sidewall_color, '#181a1e')
      : [0.10, 0.105, 0.115];
    const cRim = [0.80, 0.83, 0.87];
    const cBlack = [0.10, 0.11, 0.13];
    const cBelt = [0.08, 0.085, 0.095];
    const cSlat = [0.145, 0.152, 0.165];
    const cCharc = [0.19, 0.21, 0.24];
    const cShadow = [0.05, 0.05, 0.06];
    const cLens = [0.96, 0.96, 0.90];
    const cTail = [0.86, 0.12, 0.14];

    const cJersey = hexToRgb(d.jersey_color, '#3b82f6');
    const cShorts = hexToRgb(d.pants_color, '#1c2029');
    const cHelmet = hexToRgb(d.helmet_color, '#e6e8ec');
    const cHelAcc = hexToRgb(d.helmet_accent_color, '#38bdf8');
    const cSkin   = hexToRgb(d.skin_color, '#dfa986');
    const cSocks  = hexToRgb(d.sock_color, '#f1f5f9');
    const cShoes  = hexToRgb(d.shoe_color, '#1e2430');
    const cVisor  = [0.08, 0.11, 0.16];

    const startVerts = vertCount;
    const startIdx = idxCount;

    // Stylized contact shadow oval (real avatar casts native shadow + pools.misc bike shadow)
    if (!useRealAvatar) {
      const shSegs = 14;
      const shLen = isRunnerOnly ? 0.36 : 1.08;
      const shCenter = pushVert(0, 0.012, -0.05, 0, 1, 0, cShadow, 0);
      for (let i = 0; i < shSegs; i++) {
        const a0 = (i / shSegs) * Math.PI * 2;
        const a1 = ((i + 1) / shSegs) * Math.PI * 2;
        const v0 = pushVert(Math.cos(a0) * 0.28, 0.012, -0.05 + Math.sin(a0) * shLen, 0, 1, 0, cShadow, 0);
        const v1 = pushVert(Math.cos(a1) * 0.28, 0.012, -0.05 + Math.sin(a1) * shLen, 0, 1, 0, cShadow, 0);
        pushTriIdx(shCenter, v1, v0);
      }
    }

    const STEER_PIVOT_Z = isFliz ? -0.440 + FLIZ_FRONT_OFFSET : (isGlide ? -0.660 : -0.685);
    const fcs = Math.cos(steer), fss = Math.sin(steer);
    const steerPt = isHalfbike
      ? ((lx, ly, lz) => [lx, ly, lz]) // Halfbike handlebars & fork do NOT twist around Y (lean-to-steer!)
      : ((lx, ly, lz) => {
        const dz = lz + (isFliz ? FLIZ_FRONT_OFFSET : 0) - STEER_PIVOT_Z;
        return [lx * fcs + dz * fss, isFliz ? flizFrameY(ly) : ly, STEER_PIVOT_Z - lx * fss + dz * fcs];
      });

    if (isFliz) {
      /* ── Fliz overhead-arch suspended running bike ───── */
      const FLIZ_R = 0.335;
      const FLIZ_FRONT_Z = -0.550;
      const FLIZ_REAR_Z = 0.405;

      const sampleSpline5 = (pts, subs) => {
        const out = [];
        const n = pts.length;
        for (let i = 0; i < n - 1; i++) {
          const p0 = pts[Math.max(0, i - 1)];
          const p1 = pts[i];
          const p2 = pts[i + 1];
          const p3 = pts[Math.min(n - 1, i + 2)];
          for (let s = 0; s < subs; s++) {
            const t = s / subs;
            const t2 = t * t, t3 = t2 * t;
            const row = [];
            for (let k = 0; k < 5; k++) {
              row.push(0.5 * (
                (2 * p1[k]) +
                (-p0[k] + p2[k]) * t +
                (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 +
                (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3
              ));
            }
            out.push(row);
          }
        }
        out.push(pts[n - 1]);
        return out;
      };

      addWheel(0, FLIZ_REAR_R, FLIZ_REAR_Z, FLIZ_REAR_R, st.wheelSpinRear,  0,     FLIZ_REAR_Z,   16, true, cTire, cRim, cCharc);
      const frontAxle = steerPt(0, FLIZ_R, FLIZ_FRONT_Z);
      addWheel(...frontAxle, FLIZ_R, st.wheelSpinFront, steer, STEER_PIVOT_Z, 16, true, cTire, cRim, cCharc);

      // Steered sculpted aero front fork & headtube S-bend (76 deg head angle to -0.550 axle)
      const fPodBot = steerPt(0, 0.700, -0.460);
      const fPodTop = steerPt(0, 0.835, -0.425);
      addBoxBeam(fPodBot[0], fPodBot[1], fPodBot[2], fPodTop[0], fPodTop[1], fPodTop[2], 0.036, 0.042, cFrame, 0.62);
      for (const sd of [-1, 1]) {
        const fkTop = steerPt(sd * 0.045, 0.700, -0.460);
        const fkMid = steerPt(sd * 0.052, 0.520, -0.505);
        const fkAx  = steerPt(sd * 0.052, FLIZ_R, FLIZ_FRONT_Z);
        addBoxBeam(fkTop[0], fkTop[1], fkTop[2], fkMid[0], fkMid[1], fkMid[2], 0.015, 0.025, cFrame, 0.62);
        addBoxBeam(fkMid[0], fkMid[1], fkMid[2], fkAx[0],  fkAx[1],  fkAx[2],  0.013, 0.022, cFrame, 0.62);
      }
      const fCal = steerPt(-0.044, FLIZ_R + 0.055, FLIZ_FRONT_Z + 0.055);
      addEllipsoid(fCal[0], fCal[1], fCal[2], 0.014, 0.022, 0.020, 4, 6, cBlack, 0.35, 0);
      const rCal = [-0.044, FLIZ_REAR_R + 0.055, FLIZ_REAR_Z + 0.055];
      addEllipsoid(rCal[0], rCal[1], rCal[2], 0.014, 0.022, 0.020, 4, 6, cBlack, 0.35, 0);

      // Black stem & straight flat handlebar (~900 mm height scaled) + grips + brake levers
      const stB = steerPt(0, 0.835, -0.425);
      const stT = steerPt(0, 0.882, -0.402);
      addLimb(stB[0], stB[1], stB[2], stT[0], stT[1], stT[2], 0.016, 0.016, 8, cBlack, 0.35);
      for (const sd of [-1, 1]) {
        const b0 = steerPt(0, 0.882, -0.402);
        const [b1, b2] = flizGrip(sd, steerPt);
        addLimb(b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], 0.012, 0.012, 8, cBlack, 0.35);
        addLimb(b1[0], b1[1], b1[2], b2[0], b2[1], b2[2], 0.017, 0.017, 8, cBlack, 0.10);
        const lv0 = steerPt(sd * 0.145, 0.870, -0.402);
        const lv1 = steerPt(sd * 0.225, 0.852, -0.415);
        addLimb(lv0[0], lv0[1], lv0[2], lv1[0], lv1[1], lv1[2], 0.005, 0.004, 5, cRim, 0.80);
        const cb0 = steerPt(sd * 0.135, 0.868, -0.405);
        const cb1 = steerPt(sd * 0.060, 0.700, -0.460);
        const cb2 = steerPt(-0.044, FLIZ_R + 0.07, FLIZ_FRONT_Z + 0.055);
        addLimb(cb0[0], cb0[1], cb0[2], cb1[0], cb1[1], cb1[2], 0.0035, 0.0035, 4, cBlack, 0.20);
        if (sd < 0) addLimb(cb1[0], cb1[1], cb1[2], cb2[0], cb2[1], cb2[2], 0.0035, 0.0035, 4, cBlack, 0.20);
      }

      // The rear spine rises behind the hips and upper back.
      const addFlizBeam = (x0, y0, z0, x1, y1, z1, ...material) =>
        addBoxBeam(x0, flizFrameY(y0), z0, x1, flizFrameY(y1), z1, ...material);
      const raisedArch = (points) => sampleSpline5(
        points.map(([x, y, z, width, height]) => [x, flizFrameY(y), z, width, height]), 4
      );
      addFlizBeam(0, 0.790, -0.432 + FLIZ_FRONT_OFFSET, 0, 0.860, -0.416 + FLIZ_FRONT_OFFSET, 0.036, 0.036, cFrame, 0.62);
      const flizSpineCtrl = [
        [0, 1.262, -0.179, 0.034, 0.025],
        [0, 1.218, -0.084, 0.039, 0.026],
        [0, 1.138,  0.046, 0.043, 0.027],
        [0, 1.056,  0.151, 0.043, 0.028],
        [0, 0.987,  0.250, 0.039, 0.029],
        [0, 0.919,  0.305, 0.034, 0.028],
        [0, 0.839,  0.334, 0.032, 0.027],
        [0, 0.730,  0.350, 0.030, 0.025],
      ];
      addSmoothBoxArch(raisedArch(flizSpineCtrl), cFrame, 0.62, true, true);

      for (const sd of [-1, 1]) {
        const rearForkCtrl = [
          [sd * 0.018, 0.730, 0.350, 0.017, 0.025],
          [sd * 0.047, 0.630, 0.367, 0.016, 0.024],
          [sd * 0.056, 0.497, 0.385, 0.015, 0.023],
          [sd * 0.060, FLIZ_REAR_R, FLIZ_REAR_Z, 0.014, 0.021],
        ];
        addSmoothBoxArch(raisedArch(rearForkCtrl), cFrame, 0.62, true, true);
      }

      // The rails hug the collar, then flare outward below the shoulders.
      const flizSideCtrl = [
        [0.027, 1.262, -0.179, 0.024, 0.025],
        [0.105, 1.276, -0.215, 0.026, 0.025],
        [0.137, 1.254, -0.276, 0.024, 0.026],
        [0.155, 1.218, -0.334, 0.023, 0.027],
        [0.175, 1.116, -0.394, 0.022, 0.028],
        [0.155, 0.980, -0.462, 0.022, 0.029],
        [0.070, 0.875, -0.524, 0.023, 0.028],
        [0.023, 0.826, -0.425 + FLIZ_FRONT_OFFSET, 0.024, 0.027],
      ];
      for (const sd of [-1, 1]) {
        const sidePts = flizSideCtrl.map(([x, y, z, w, h]) => [sd * x, y, z, w, h]);
        addSmoothBoxArch(raisedArch(sidePts), cFrame, 0.62, true, false);

        // Shoulder and hip webbing hang down and forward from the shell.
        addFlizBeam(sd * 0.067, 1.257, -0.196, sd * 0.145, 1.090, -0.214, 0.013, 0.005, cBlack, 0.12);
        addFlizBeam(sd * 0.038, 1.055,  0.151, sd * 0.136, 0.937,  0.126, 0.015, 0.005, cBlack, 0.12);
        addFlizBeam(sd * 0.145, 1.090, -0.214, sd * 0.136, 0.937, 0.126, 0.013, 0.005, cBlack, 0.12);
      }
      addFlizBeam(-0.145, 1.090, -0.214, 0.145, 1.090, -0.214, 0.013, 0.005, cBlack, 0.12);
      addFlizBeam(-0.136, 0.937,  0.117, 0.136, 0.937,  0.117, 0.015, 0.005, cBlack, 0.12);
      addEllipsoid(0, flizFrameY(1.090), -0.220, 0.024, 0.019, 0.014, 4, 6, cCharc, 0.35, 0);
    } else if (isHalfbike) {
      /* ── Halfbike Standing Lean-to-Steer Trike ───────────────────────────── */
      const HB_FRONT_R = 0.255;
      const HB_REAR_R = 0.105;
      const HB_FRONT_Z = -0.22;
      const HB_REAR_Z = 0.56;
      const CR_Y = 0.245, CR_Z = 0.02, CR_R = 0.125;

      // Front 20" drive wheel + twin curved aluminum blade fork & upright handlebar stem
      addWheel(0, HB_FRONT_R, HB_FRONT_Z, HB_FRONT_R, st.wheelSpinFront, 0, HB_FRONT_Z, 12, false, cTire, cRim, cCharc);
      const hbForkPts = [
        [0.052, HB_FRONT_R, HB_FRONT_Z, 0.009, 0.022],
        [0.048, 0.43, -0.45, 0.009, 0.025],
        [0.040, 0.67, -0.48, 0.009, 0.025],
        [0.032, 0.92, -0.45, 0.008, 0.023],
        [0.028, 1.15, -0.41, 0.008, 0.020],
      ];
      for (const sd of [-1, 1]) {
        for (let i = 0; i < hbForkPts.length - 1; i++) {
          const p0 = hbForkPts[i], p1 = hbForkPts[i + 1];
          addBoxBeam(
            sd * p0[0], p0[1], p0[2], sd * p1[0], p1[1], p1[2],
            (p0[3] + p1[3]) * 0.5, (p0[4] + p1[4]) * 0.5, cFrame, 0.55
          );
        }
      }
      // Stem clamp + compact straight handlebar + grips + brake lever + bell + brake cable
      addBoxBeam(-0.036, 1.15, -0.41, 0.036, 1.15, -0.41, 0.014, 0.016, cCharc, 0.45);
      addLimb(-0.105, 1.15, -0.41, 0.105, 1.15, -0.41, 0.012, 0.012, 8, cBlack, 0.35);
      for (const sd of [-1, 1]) {
        addLimb(sd * 0.105, 1.15, -0.41, sd * 0.220, 1.148, -0.41, 0.016, 0.016, 8, cBlack, 0.12);
        addLimb(sd * 0.105, 1.142, -0.425, sd * 0.175, 1.124, -0.440, 0.005, 0.004, 5, cRim, 0.80);
      }
      addEllipsoid(-0.08, 1.17, -0.41, 0.014, 0.011, 0.014, 4, 6, cRim, 0.85, 0);
      addLimb(0.08, 1.135, -0.42, 0.03, 0.86, -0.49, 0.0035, 0.0035, 4, cBlack, 0.20);
      addLimb(0.03, 0.86, -0.49, 0.03, 0.50, -0.47, 0.0035, 0.0035, 4, cBlack, 0.20);

      // Curved J-shaped main frame beam (front stays -> under front hub -> bottom bracket -> rear truck hinge)
      const hbSpinePts = [
        [0, 0.54, -0.47, 0.018, 0.026],
        [0, 0.33, -0.40, 0.018, 0.028],
        [0, 0.22, -0.22, 0.018, 0.028],
        [0, 0.245, CR_Z, 0.020, 0.030],
        [0, 0.265, 0.22, 0.018, 0.026],
        [0, 0.205, 0.40, 0.016, 0.024],
        [0, 0.125, HB_REAR_Z - 0.04, 0.015, 0.020],
      ];
      for (let i = 0; i < hbSpinePts.length - 1; i++) {
        const p0 = hbSpinePts[i], p1 = hbSpinePts[i + 1];
        addBoxBeam(
          p0[0], p0[1], p0[2], p1[0], p1[1], p1[2],
          (p0[3] + p1[3]) * 0.5, (p0[4] + p1[4]) * 0.5, cFrame, 0.58
        );
      }

      // Crankset, chainring, chain & spinning platform pedals
      addLimb(-0.075, CR_Y, CR_Z, 0.075, CR_Y, CR_Z, 0.024, 0.024, 8, cCharc, 0.40);
      for (let i = 0; i < 12; i++) {
        const a0 = (i / 12) * Math.PI * 2, a1 = ((i + 1) / 12) * Math.PI * 2;
        addBoxBeam(
          0.056, CR_Y + Math.sin(a0) * 0.095, CR_Z + Math.cos(a0) * 0.095,
          0.056, CR_Y + Math.sin(a1) * 0.095, CR_Z + Math.cos(a1) * 0.095,
          0.003, 0.008, cBlack, 0.40
        );
      }
      addBoxBeam(0.052, CR_Y + 0.090, CR_Z, 0.045, HB_FRONT_R + 0.032, HB_FRONT_Z, 0.003, 0.004, cCharc, 0.30);
      addBoxBeam(0.052, CR_Y - 0.090, CR_Z, 0.045, HB_FRONT_R - 0.032, HB_FRONT_Z, 0.003, 0.004, cCharc, 0.30);
      const cAng = (st.crankPhase ?? 0.75) * Math.PI * 2;
      for (let ci = 0; ci < 2; ci++) {
        const sd = ci === 0 ? -1 : 1;
        const a = cAng + (ci === 1 ? Math.PI : 0);
        const py = CR_Y - Math.sin(a) * CR_R;
        const pz = CR_Z - Math.cos(a) * CR_R;
        addBoxBeam(sd * 0.072, CR_Y, CR_Z, sd * 0.088, py, pz, 0.009, 0.015, cBlack, 0.30);
        addLimb(sd * 0.088, py, pz, sd * 0.185, py, pz, 0.008, 0.008, 6, cCharc, 0.50);
        addAxisBox(sd < 0 ? -0.195 : 0.095, sd < 0 ? -0.095 : 0.195, py - 0.012, py + 0.012, pz - 0.048, pz + 0.048, cBlack, 0.20);
      }

      // Rear 2-wheel truck & 8" wheels stay planted flat on the asphalt while frame & rider lean!
      basis.rx = rx0; basis.ry = ry0; basis.rz = rz0;
      basis.ux = ux0; basis.uy = uy0; basis.uz = uz0;
      const truckYaw = clamp(steer * 0.45, -0.25, 0.25);
      const tcs = Math.cos(truckYaw), tss = Math.sin(truckYaw);
      const trkPt = (lx, ly, lz) => [lx * tcs + (lz - HB_REAR_Z) * tss, ly, HB_REAR_Z - lx * tss + (lz - HB_REAR_Z) * tcs];
      const axL = trkPt(-0.165, HB_REAR_R, HB_REAR_Z);
      const axR = trkPt( 0.165, HB_REAR_R, HB_REAR_Z);
      addLimb(axL[0], axL[1], axL[2], axR[0], axR[1], axR[2], 0.014, 0.014, 8, cCharc, 0.45);
      addBoxBeam(0, HB_REAR_R, HB_REAR_Z - 0.04, 0, HB_REAR_R + 0.03, HB_REAR_Z, 0.032, 0.028, cBlack, 0.20);
      addWheel(-0.165, HB_REAR_R, HB_REAR_Z, HB_REAR_R, st.wheelSpinRear, truckYaw, HB_REAR_Z, 6, false, cTire, cCharc, cBlack);
      addWheel( 0.165, HB_REAR_R, HB_REAR_Z, HB_REAR_R, st.wheelSpinRear, truckYaw, HB_REAR_Z, 6, false, cTire, cCharc, cBlack);
      basis.rx = rx; basis.ry = ry; basis.rz = rz;
      basis.ux = ux; basis.uy = uy; basis.uz = uz;
    } else if (isGlide) {
      /* ── GlideCycle Tall Overhead-Arch Suspended Running Bike ────────────── */
      const GL_R = 0.255;
      const GL_FRONT_Z = -0.84;
      const GL_REAR_Z = 0.86;

      addWheel(0, GL_R, GL_REAR_Z,  GL_R, st.wheelSpinRear,  0,     GL_REAR_Z,   12, false, cTire, cRim, cCharc);
      addWheel(0, GL_R, GL_FRONT_Z, GL_R, st.wheelSpinFront, steer, STEER_PIVOT_Z, 12, false, cTire, cRim, cCharc);

      // Steered front fork, chrome caliper rim brake, fender arc & water bottle cage
      const gCrown = steerPt(0, 0.56, -0.74);
      for (const sd of [-1, 1]) {
        const gAx = steerPt(sd * 0.048, GL_R, GL_FRONT_Z);
        addLimb(gCrown[0], gCrown[1], gCrown[2], gAx[0], gAx[1], gAx[2], 0.015, 0.012, 6, cFrame, 0.60);
      }
      addFenderArc(0, GL_R, GL_FRONT_Z, GL_R + 0.022, 0.022, 0.005, 0.15, Math.PI * 0.52, 8, steerPt, cBlack, 0.30);

      // Headtube + ladder gusset
      addLimb(0, 0.56, -0.74, 0, 0.80, -0.65, 0.022, 0.022, 8, cFrame, 0.62);
      addLimb(0, 0.60, -0.67, 0, 0.60, -0.73, 0.012, 0.012, 6, cFrame, 0.62);
      addLimb(0, 0.72, -0.62, 0, 0.72, -0.68, 0.012, 0.012, 6, cFrame, 0.62);

      // Tall chrome quill stem & waist-high swept cruiser handlebars
      const gStB = steerPt(0, 0.80, -0.65);
      const gStT = steerPt(0, 0.98, -0.54);
      addLimb(gStB[0], gStB[1], gStB[2], gStT[0], gStT[1], gStT[2], 0.013, 0.013, 8, cTrim, 0.85);
      for (const sd of [-1, 1]) {
        const b0 = steerPt(0, 0.98, -0.54);
        const b1 = steerPt(sd * 0.12, 0.98, -0.49);
        const b2 = steerPt(sd * 0.20, 0.968, -0.395);
        const b3 = steerPt(sd * 0.275, 0.955, -0.295);
        addLimb(b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], 0.011, 0.011, 8, cTrim, 0.85);
        addLimb(b1[0], b1[1], b1[2], b2[0], b2[1], b2[2], 0.011, 0.011, 8, cTrim, 0.85);
        addLimb(b2[0], b2[1], b2[2], b3[0], b3[1], b3[2], 0.017, 0.017, 8, cBlack, 0.12);
        const lv0 = steerPt(sd * 0.195, 0.960, -0.41);
        const lv1 = steerPt(sd * 0.255, 0.935, -0.43);
        addLimb(lv0[0], lv0[1], lv0[2], lv1[0], lv1[1], lv1[2], 0.005, 0.004, 5, cTrim, 0.80);
      }

      // Tall single-tube emerald steel overhead "natural spring arch" (high over rider's head ~1.98 m)
      const glArch = [
        [0, 0.56, -0.68],
        [0, 0.88, -0.61],
        [0, 1.32, -0.52],
        [0, 1.72, -0.38],
        [0, 1.94, -0.18],
        [0, 1.98,  0.04],
        [0, 1.88,  0.28],
        [0, 1.58,  0.50],
        [0, 1.15,  0.66],
        [0, 0.56,  0.80],
      ];
      for (let i = 0; i < glArch.length - 1; i++) {
        const p0 = glArch[i], p1 = glArch[i + 1];
        addLimb(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], 0.017, 0.017, 8, cFrame, 0.65);
      }
      // Split rear fork blades to rear axle
      for (const sd of [-1, 1]) {
        addLimb(0, 0.56, 0.80, sd * 0.052, GL_R, GL_REAR_Z, 0.014, 0.012, 6, cFrame, 0.62);
      }

      // Chrome pelvic suspension cradle + contoured saddle + belly pad + 4 suspension straps
      addLimb(0, 0.78, 0.74, 0, 0.73, 0.20, 0.014, 0.014, 8, cTrim, 0.85);
      addLimb(0, 0.73, 0.20, 0, 0.78, -0.10, 0.014, 0.014, 8, cTrim, 0.85);
      addLimb(0, 0.78, -0.10, 0, 0.94, -0.14, 0.013, 0.013, 8, cTrim, 0.85);
      addEllipsoid(0, 0.81, 0.06, 0.115, 0.042, 0.105, 5, 8, cBlack, 0.15, 0);
      addEllipsoid(0, 0.96, -0.15, 0.105, 0.065, 0.035, 5, 8, cBlack, 0.15, 0);
      // 4 taut suspension straps from arch to cradle
      for (const sd of [-1, 1]) {
        addBoxBeam(sd * 0.015, 1.38, -0.50, sd * 0.09, 0.97, -0.14, 0.010, 0.003, cBlack, 0.12);
        addBoxBeam(sd * 0.015, 1.18,  0.65, sd * 0.08, 0.76,  0.24, 0.008, 0.003, cBlack, 0.12);
      }
    } else if (!isRunnerOnly) {
      /* ── A. Lopifit Wheels (Large 28" Front, Compact 20" Rear) ────────────── */
      const FRONT_Z = -0.92;
      const REAR_Z = 0.80;

      addWheel(0, WHEEL_REAR_R,  REAR_Z,  WHEEL_REAR_R,  st.wheelSpinRear,  0,     REAR_Z,        10, false, cTire, cRim, cCharc);
      addWheel(0, WHEEL_FRONT_R, FRONT_Z, WHEEL_FRONT_R, st.wheelSpinFront, steer, STEER_PIVOT_Z, 12, true,  cTire, cRim, cCharc);

      // Rear fender + stays
      addFenderArc(0, WHEEL_REAR_R, REAR_Z, WHEEL_REAR_R + 0.025, 0.028, 0.007, 0.18, Math.PI - 0.15, 10, null, cFrame, 0.55);
      for (const sd of [-1, 1]) {
        addLimb(sd * 0.052, WHEEL_REAR_R, REAR_Z, sd * 0.032, WHEEL_REAR_R + 0.06, REAR_Z + 0.26, 0.004, 0.004, 5, cRim, 0.75);
      }

      // Front fender + stays (steers with front wheel)
      addFenderArc(0, WHEEL_FRONT_R, FRONT_Z, WHEEL_FRONT_R + 0.026, 0.028, 0.007, -0.22, Math.PI * 0.62, 10, steerPt, cFrame, 0.55);
      for (const sd of [-1, 1]) {
        const fDrop = steerPt(sd * 0.052, WHEEL_FRONT_R, FRONT_Z);
        const fStay = steerPt(sd * 0.032, WHEEL_FRONT_R + 0.06, FRONT_Z + 0.34);
        addLimb(fDrop[0], fDrop[1], fDrop[2], fStay[0], fStay[1], fStay[2], 0.004, 0.004, 5, cRim, 0.75);
      }

      /* ── B. Long Low Treadmill Deck + Moving Running Belt ──────────────────── */
      const zDeckF = -0.50;
      const zDeckR = 0.46;
      // Left & right main rectangular side rails
      for (const sd of [-1, 1]) {
        addBoxBeam(sd * 0.192, 0.194, zDeckF - 0.02, sd * 0.192, 0.194, zDeckR + 0.03, 0.022, 0.026, cFrame, 0.55);
        // Brushed silver side trim strip along belt edge (classic Lopifit detail)
        addBoxBeam(sd * 0.166, 0.223, zDeckF, sd * 0.166, 0.223, zDeckR, 0.008, 0.004, cTrim, 0.75);
      }
      // Front & rear deck crossbeams
      addBoxBeam(-0.192, 0.194, zDeckF, 0.192, 0.194, zDeckF, 0.022, 0.024, cFrame, 0.55);
      addBoxBeam(-0.192, 0.194, zDeckR + 0.01, 0.192, 0.194, zDeckR + 0.01, 0.024, 0.026, cFrame, 0.55);

      // Front & rear treadmill rollers
      addLimb(-0.162, 0.196, zDeckF + 0.015, 0.162, 0.196, zDeckF + 0.015, 0.026, 0.026, 8, cCharc, 0.35);
      addLimb(-0.162, 0.196, zDeckR - 0.015, 0.162, 0.196, zDeckR - 0.015, 0.026, 0.026, 8, cCharc, 0.35);

      // Running belt top + underside
      addAxisBox(-0.160, 0.160, 0.172, 0.223, zDeckF + 0.015, zDeckR - 0.015, cBelt, 0.05);

      // 7 animated belt tread slats scrolling toward +Z
      const beltSpan = (zDeckR - 0.04) - (zDeckF + 0.04);
      for (let i = 0; i < 7; i++) {
        const t = (i / 7 + st.beltPhase) % 1;
        const sz = (zDeckF + 0.04) + t * beltSpan;
        addBoxBeam(-0.154, 0.2245, sz, 0.154, 0.2245, sz, 0.004, 0.0018, cSlat, 0.08);
      }

      // Kickstand (left rear deck corner: deployed when idle, tucked horizontally while moving)
      const ksPivot = [-0.195, 0.178, zDeckR - 0.03];
      const ksIdleX = -0.310;
      const ksIdleY = (0.008 + ksIdleX * Math.sin(lean)) / Math.max(0.5, Math.cos(lean));
      const ksTip = [
        lerp(-0.205, ksIdleX, idle),
        lerp( 0.175, ksIdleY, idle),
        lerp(zDeckR + 0.20, zDeckR + 0.02, idle),
      ];
      addLimb(ksPivot[0], ksPivot[1], ksPivot[2], ksTip[0], ksTip[1], ksTip[2], 0.009, 0.007, 6, cRim, 0.75);

      /* ── C. Motor Drive Box, Rear Stays, Luggage Rack & Battery Pack ──────── */
      // Motor / controller housing box behind the belt (left-of-center)
      addAxisBox(-0.182, -0.072, 0.215, 0.345, zDeckR - 0.02, zDeckR + 0.14, cFrameDark, 0.45);
      addAxisBox(-0.072,  0.050, 0.210, 0.290, zDeckR - 0.01, zDeckR + 0.12, cCharc, 0.30);
      // Rear dropouts & chainstays / drive line
      for (const sd of [-1, 1]) {
        addLimb(sd * 0.175, 0.20, zDeckR + 0.01, sd * 0.062, WHEEL_REAR_R, REAR_Z, 0.016, 0.015, 6, cFrame, 0.55);
      }
      addBoxBeam(-0.076, 0.245, zDeckR + 0.12, -0.062, WHEEL_REAR_R + 0.03, REAR_Z, 0.005, 0.005, cCharc, 0.25);
      addBoxBeam(-0.076, 0.215, zDeckR + 0.12, -0.062, WHEEL_REAR_R - 0.03, REAR_Z, 0.005, 0.005, cCharc, 0.25);

      // Twin curved rear stays up to luggage rack
      for (const sd of [-1, 1]) {
        addLimb(sd * 0.175, 0.22, zDeckR + 0.01, sd * 0.135, 0.46, zDeckR + 0.05, 0.013, 0.012, 6, cFrame, 0.55);
        addLimb(sd * 0.135, 0.46, zDeckR + 0.05, sd * 0.118, 0.625, 0.54, 0.012, 0.011, 6, cFrame, 0.55);
        addLimb(sd * 0.062, WHEEL_REAR_R, REAR_Z, sd * 0.118, 0.625, 0.85, 0.012, 0.011, 6, cFrame, 0.55);
        addLimb(sd * 0.062, WHEEL_REAR_R + 0.02, REAR_Z, sd * 0.118, 0.625, 0.94, 0.010, 0.010, 6, cFrame, 0.55);
        // Rack longitudinal rails + rear grab hoop
        addLimb(sd * 0.120, 0.625, 0.51, sd * 0.120, 0.625, 0.94, 0.011, 0.011, 6, cFrame, 0.55);
        addLimb(sd * 0.120, 0.625, 0.94, sd * 0.105, 0.665, 0.97, 0.010, 0.010, 6, cFrame, 0.55);
      }
      addLimb(-0.120, 0.625, 0.51, 0.120, 0.625, 0.51, 0.011, 0.011, 6, cFrame, 0.55);
      addLimb(-0.120, 0.625, 0.72, 0.120, 0.625, 0.72, 0.010, 0.010, 6, cFrame, 0.55);
      addLimb(-0.105, 0.665, 0.97, 0.105, 0.665, 0.97, 0.010, 0.010, 6, cFrame, 0.55);

      // Black rear battery pack + red taillight
      addAxisBox(-0.088, 0.088, 0.545, 0.618, 0.54, 0.91, cBlack, 0.18);
      addAxisBox(-0.032, 0.032, 0.568, 0.602, 0.91, 0.935, cTail, 0.60);

      /* ── D. Distinctive Twin-Tube Front Frame Tower, Fork, Headlight & Bars ─ */
      for (const sd of [-1, 1]) {
        // Rear outer upright post curving forward into head tube top
        addLimb(sd * 0.186, 0.21, zDeckF, sd * 0.186, 0.56, zDeckF, 0.019, 0.018, 8, cFrame, 0.55);
        addLimb(sd * 0.186, 0.56, zDeckF, sd * 0.115, 0.71, -0.57,  0.018, 0.017, 8, cFrame, 0.55);
        addLimb(sd * 0.115, 0.71, -0.57,  sd * 0.024, 0.89, -0.645, 0.017, 0.015, 8, cFrame, 0.55);
        // Inner steerer brace downtube
        addLimb(sd * 0.026, 0.84, -0.665, sd * 0.072, 0.60, -0.605, 0.016, 0.015, 6, cFrame, 0.55);
        addLimb(sd * 0.072, 0.60, -0.605, sd * 0.105, 0.21, zDeckF - 0.01, 0.015, 0.016, 6, cFrame, 0.55);
        // Horizontal mid cross-brace forming Lopifit's signature front frame triangle
        addLimb(sd * 0.186, 0.56, zDeckF, sd * 0.072, 0.56, -0.60, 0.014, 0.014, 6, cFrame, 0.55);
      }

      // Head tube (angled ~69° back from vertical)
      addLimb(0, 0.72, -0.71, 0, 0.95, -0.625, 0.028, 0.026, 10, cFrame, 0.60);
      // Silver headset cups
      addLimb(0, 0.71, -0.714, 0, 0.725, -0.708, 0.030, 0.030, 8, cTrim, 0.80);
      addLimb(0, 0.945, -0.627, 0, 0.96, -0.621, 0.028, 0.028, 8, cTrim, 0.80);

      // Front Fork + Crown + Headlight (steers cleanly)
      const fCrown = steerPt(0, 0.705, -0.715);
      for (const sd of [-1, 1]) {
        const fShoulder = steerPt(sd * 0.048, 0.68, -0.725);
        const fMid      = steerPt(sd * 0.054, 0.52, -0.81);
        const fAxle     = steerPt(sd * 0.054, WHEEL_FRONT_R, FRONT_Z);
        addLimb(fCrown[0], fCrown[1], fCrown[2], fShoulder[0], fShoulder[1], fShoulder[2], 0.018, 0.017, 6, cFrame, 0.55);
        addLimb(fShoulder[0], fShoulder[1], fShoulder[2], fMid[0], fMid[1], fMid[2], 0.016, 0.014, 6, cFrame, 0.55);
        addLimb(fMid[0], fMid[1], fMid[2], fAxle[0], fAxle[1], fAxle[2], 0.014, 0.012, 6, cFrame, 0.55);
      }
      // Disc brake caliper on left fork blade
      const cal = steerPt(-0.044, WHEEL_FRONT_R + 0.06, FRONT_Z + 0.055);
      addEllipsoid(cal[0], cal[1], cal[2], 0.014, 0.022, 0.020, 4, 6, cBlack, 0.35, 0);

      // Front Headlight at fork crown
      const hlBack = steerPt(0, 0.755, -0.735);
      const hlFront = steerPt(0, 0.755, -0.780);
      addLimb(hlBack[0], hlBack[1], hlBack[2], hlFront[0], hlFront[1], hlFront[2], 0.022, 0.026, 8, cTrim, 0.75);
      const hlLens = steerPt(0, 0.755, -0.784);
      addEllipsoid(hlLens[0], hlLens[1], hlLens[2], 0.023, 0.023, 0.008, 4, 8, cLens, 0.95, 0);

      // Tall silver quill stem + wide swept-back cruiser handlebars
      const stBot = steerPt(0, 0.96, -0.621);
      const stTop = steerPt(0, 1.21, -0.525);
      const stNeck = steerPt(0, 1.24, -0.505);
      addLimb(stBot[0], stBot[1], stBot[2], stTop[0], stTop[1], stTop[2], 0.014, 0.014, 8, cTrim, 0.85);
      addLimb(stTop[0], stTop[1], stTop[2], stNeck[0], stNeck[1], stNeck[2], 0.016, 0.016, 8, cTrim, 0.85);

      for (const sd of [-1, 1]) {
        const b0 = steerPt(0, 1.24, -0.505);
        const b1 = steerPt(sd * 0.11, 1.25, -0.49);
        const b2 = steerPt(sd * 0.21, 1.24, -0.42);
        const b3 = steerPt(sd * 0.295, 1.22, -0.32);
        addLimb(b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], 0.012, 0.012, 8, cTrim, 0.85);
        addLimb(b1[0], b1[1], b1[2], b2[0], b2[1], b2[2], 0.012, 0.012, 8, cTrim, 0.85);
        addLimb(b2[0], b2[1], b2[2], b3[0], b3[1], b3[2], 0.012, 0.012, 8, cTrim, 0.85);
        // Black ergonomic grips
        const gStart = steerPt(sd * 0.218, 1.238, -0.410);
        const gEnd = steerPt(sd * 0.300, 1.219, -0.314);
        addLimb(gStart[0], gStart[1], gStart[2], gEnd[0], gEnd[1], gEnd[2], 0.018, 0.018, 8, cBlack, 0.10);
        // Silver brake lever (mounted cleanly ahead of the grip so fingers clear it)
        const lv0 = steerPt(sd * 0.205, 1.232, -0.428);
        const lv1 = steerPt(sd * 0.275, 1.202, -0.448);
        addLimb(lv0[0], lv0[1], lv0[2], lv1[0], lv1[1], lv1[2], 0.006, 0.004, 5, cTrim, 0.80);
        // Sweeping brake/controller cables from bars down to head tube
        const cb0 = steerPt(sd * 0.16, 1.22, -0.46);
        const cb1 = steerPt(sd * 0.08, 1.04, -0.62);
        const cb2 = steerPt(sd * 0.025, 0.86, -0.65);
        addLimb(cb0[0], cb0[1], cb0[2], cb1[0], cb1[1], cb1[2], 0.004, 0.004, 4, cBlack, 0.20);
        addLimb(cb1[0], cb1[1], cb1[2], cb2[0], cb2[1], cb2[2], 0.004, 0.004, 4, cBlack, 0.20);
      }
      // Small bell on left bar + display pod on right bar
      const bell = steerPt(-0.175, 1.262, -0.448);
      addEllipsoid(bell[0], bell[1], bell[2], 0.018, 0.013, 0.018, 4, 8, cTrim, 0.85, 0);
      const disp = steerPt(0.185, 1.258, -0.440);
      addEllipsoid(disp[0], disp[1], disp[2], 0.022, 0.010, 0.018, 4, 6, cBlack, 0.35, 0);
    }

    /* ── E. Real Biketerra Player Avatar Bones OR Procedural Fallback Runner ─ */
    if (useRealAvatar) {
      poseRealBiketerraAvatar(rider, st, lean, steer, steerPt);
      return isRunnerOnly || (vertCount > startVerts && idxCount > startIdx);
    }

    // Procedural fallback standing/running human
    const sc = (rider && Number.isFinite(rider.renderScale) && rider.renderScale > 0.2) ? rider.renderScale : 1;
    const pose = computeRunnerPose(sc, st, lean, steerPt);
    const hx0 = pose.hipTarget[0];
    const hy0 = pose.hipTarget[1];
    const hz0 = pose.hipTarget[2];

    addEllipsoid(hx0, hy0 + 0.02, hz0, 0.145 * sc, 0.095 * sc, 0.110 * sc, 6, 10, cShorts, 0.08, 0);

    const sinT = -pose.R3[1][2];
    const cosT = pose.R3[1][1];
    const torsoLen = 0.50 * sc;
    const midTorsoY = hy0 + 0.25 * sc * cosT;
    const midTorsoZ = hz0 - 0.25 * sc * sinT;
    const shY = hy0 + torsoLen * cosT;
    const shZ = hz0 - torsoLen * sinT;
    const shX = isRunnerOnly ? hx0 - torsoLen * Math.sin(pose.cornerLean) : 0;
    const midTorsoX = (hx0 + shX) * 0.5;

    addLimb(hx0, hy0 + 0.03, hz0, midTorsoX, midTorsoY, midTorsoZ, 0.130 * sc, 0.142 * sc, 10, cJersey, 0.10);
    addLimb(midTorsoX, midTorsoY, midTorsoZ, shX, shY, shZ, 0.142 * sc, 0.155 * sc, 10, cJersey, 0.10);
    addEllipsoid(shX, shY - 0.02, shZ, 0.185 * sc, 0.082 * sc, 0.100 * sc, 6, 10, cJersey, 0.10, -Math.asin(clamp(sinT, -1, 1)));

    const neckY = shY + 0.07 * sc;
    const neckZ = shZ - 0.02 * sinT;
    addLimb(shX, shY + 0.01, shZ, shX, neckY + 0.05 * sc, neckZ, 0.050 * sc, 0.046 * sc, 8, cSkin, 0.12);

    const headY = neckY + 0.12 * sc;
    const headZ = neckZ - 0.015 * sc;
    const headRotation = isRunnerOnly ? pose.R5 : m3RotX(0);
    const headPitch = Math.atan2(headRotation[1][2], headRotation[1][1]);
    const headPoint = (x, y, z) => {
      const offset = m3MulVec(headRotation, [x, y, z]);
      return [shX + offset[0] * sc, headY + offset[1] * sc, headZ + offset[2] * sc];
    };
    addEllipsoid(shX, headY, headZ, 0.086 * sc, 0.100 * sc, 0.094 * sc, 6, 10, cSkin, 0.12, headPitch);
    addEllipsoid(...headPoint(0, 0.042, 0.016), 0.100 * sc, 0.080 * sc, 0.128 * sc, 6, 10, cHelmet, 0.45, headPitch - 0.08);
    addBoxBeam(...headPoint(0, 0.115, -0.07), ...headPoint(0, 0.105, 0.11), 0.018 * sc, 0.012 * sc, cHelAcc, 0.5);
    addBoxBeam(...headPoint(-0.072, 0.012, -0.086), ...headPoint(0.072, 0.012, -0.086), 0.015 * sc, 0.019 * sc, cVisor, 0.85);

    const thighLen = 0.42 * sc;
    const shinLen = 0.42 * sc;
    for (let li = 0; li < 2; li++) {
      const sd = li === 0 ? -1 : 1;
      const [hx, hy, hz] = pose.legHips?.[li] || [hx0 + sd * 0.102 * sc, hy0 - 0.04 * sc, hz0];
      const foot = pose.footTargets[li];
      const legDy = foot[1] - hy, legDz = foot[2] - hz;
      const legDist = Math.hypot(foot[0] - hx, legDy, legDz) || 1;
      const fyLeg = legDy / legDist, fzLeg = legDz / legDist;
      const knee = pose.knees?.[li] || solveTwoBoneIK(
        hx, hy, hz,
        foot[0], foot[1], foot[2],
        thighLen, shinLen,
        -sd * lerp(0.01, 0.03, st.runBlend) * st.activeBlend * (1 - st.idleBlend),
        fyLeg < -0.15 ? -fzLeg : 0.08,
        fyLeg < -0.15 ?  fyLeg : -1.0
      );

      const mThighX = lerp(hx, knee[0], 0.60);
      const mThighY = lerp(hy, knee[1], 0.60);
      const mThighZ = lerp(hz, knee[2], 0.60);
      addLimb(hx, hy, hz, mThighX, mThighY, mThighZ, 0.074 * sc, 0.062 * sc, 8, cShorts, 0.08);
      addLimb(mThighX, mThighY, mThighZ, knee[0], knee[1], knee[2], 0.060 * sc, 0.050 * sc, 8, cSkin, 0.12);
      addEllipsoid(knee[0], knee[1], knee[2], 0.050 * sc, 0.050 * sc, 0.050 * sc, 4, 8, cSkin, 0.12, 0);

      const sockX = lerp(knee[0], foot[0], 0.72);
      const sockY = lerp(knee[1], foot[1], 0.72);
      const sockZ = lerp(knee[2], foot[2], 0.72);
      addLimb(knee[0], knee[1], knee[2], sockX, sockY, sockZ, 0.050 * sc, 0.038 * sc, 8, cSkin, 0.12);
      addLimb(sockX, sockY, sockZ, foot[0], foot[1], foot[2], 0.038 * sc, 0.035 * sc, 8, cSocks, 0.08);

      const fp = pose.footPitches[li];
      if (isRunnerOnly) {
        const halfHeight = 0.023;
        const shoeCenter = (z) => {
          const y = halfHeight - FOOT_ANKLE_H;
          return [
            foot[0],
            foot[1] + (y * Math.cos(fp) - z * Math.sin(fp)) * sc,
            foot[2] + (y * Math.sin(fp) + z * Math.cos(fp)) * sc,
          ];
        };
        addBoxBeam(...shoeCenter(FOOT_HEEL_Z), ...shoeCenter(FOOT_TOE_Z), 0.044 * sc, halfHeight * sc, cShoes, 0.25);
      } else {
        const toeY = foot[1] - 0.055 * sc + Math.sin(fp) * 0.13 * sc;
        const toeZ = foot[2] - Math.cos(fp) * 0.15 * sc;
        addBoxBeam(foot[0], foot[1] - 0.065 * sc, foot[2] + 0.035 * sc, foot[0], toeY, toeZ, 0.044 * sc, 0.030 * sc, cShoes, 0.25);
      }
    }

    const upperArmLen = 0.28 * sc;
    const forearmLen = 0.27 * sc;
    for (let ai = 0; ai < 2; ai++) {
      const sd = ai === 0 ? -1 : 1;
      const offset = [sd * 0.175 * sc, 0, 0];
      const [sideOffset, rise, depth] = isRunnerOnly ? m3MulVec(pose.R3, offset) : offset;
      const sx = shX + sideOffset;
      const sy = shY - 0.02 * sc + rise;
      const sz = shZ + depth;
      let handPos, elbow;
      if (!pose.gripTargets) {
        const [uUpper, uFore] = runnerArmDirections(pose.armAngles[ai], sd, pose.armArc, pose.walkingArmClearance, pose.cornerRoll, pose.armClearanceScale);
        elbow = [sx, sy, sz].map((value, axis) => value + uUpper[axis] * upperArmLen);
        handPos = elbow.map((value, axis) => value + uFore[axis] * forearmLen);
      } else {
        handPos = pose.gripTargets[ai];
        elbow = solveTwoBoneIK(sx, sy, sz, handPos[0], handPos[1], handPos[2], upperArmLen, forearmLen, sd * 0.42, -0.78, 0.46);
      }
      const sleeveX = lerp(sx, elbow[0], 0.55);
      const sleeveY = lerp(sy, elbow[1], 0.55);
      const sleeveZ = lerp(sz, elbow[2], 0.55);
      addEllipsoid(sx, sy, sz, 0.052 * sc, 0.052 * sc, 0.052 * sc, 4, 8, cJersey, 0.10, 0);
      addLimb(sx, sy, sz, sleeveX, sleeveY, sleeveZ, 0.048 * sc, 0.042 * sc, 8, cJersey, 0.10);
      addLimb(sleeveX, sleeveY, sleeveZ, elbow[0], elbow[1], elbow[2], 0.040 * sc, 0.036 * sc, 8, cSkin, 0.12);
      addEllipsoid(elbow[0], elbow[1], elbow[2], 0.037 * sc, 0.037 * sc, 0.037 * sc, 4, 8, cSkin, 0.12, 0);
      addLimb(elbow[0], elbow[1], elbow[2], handPos[0], handPos[1], handPos[2], 0.035 * sc, 0.029 * sc, 8, cSkin, 0.12);
      addEllipsoid(handPos[0], handPos[1], handPos[2], 0.033 * sc, 0.033 * sc, 0.035 * sc, 4, 8, pose.gripTargets ? cCharc : cSkin, 0.12, 0);
    }

    return vertCount > startVerts && idxCount > startIdx;
  }

  /* ── 5. WebGPU Custom Depth-Tested Pipeline (Injected into Main Pass) ─────── */
  const RUNBIKE_WGSL = `
    struct Uniforms {
      viewProj: mat4x4f,
      sunAndMode: vec4f,
      plane: vec4f,
      shadowSun: vec4f,
    };
    @group(0) @binding(0) var<uniform> u: Uniforms;

    struct VsIn {
      @location(0) pos: vec3f,
      @location(1) norm: vec3f,
      @location(2) col: vec3f,
      @location(3) shine: f32,
    };
    struct VsOut {
      @builtin(position) clipPos: vec4f,
      @location(0) norm: vec3f,
      @location(1) col: vec3f,
      @location(2) shine: f32,
    };

    @vertex
    fn vs(in: VsIn) -> VsOut {
      var out: VsOut;
      out.clipPos = u.viewProj * vec4f(in.pos, 1.0);
      out.norm = in.norm;
      out.col = in.col;
      out.shine = in.shine;
      return out;
    }

    @fragment
    fn fs(in: VsOut) -> @location(0) vec4f {
      let N = normalize(in.norm);
      let L = normalize(u.sunAndMode.xyz);
      let ndotl = max(dot(N, L), 0.0);
      let backFill = max(dot(N, -L), 0.0) * 0.14;
      let sky = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
      let hemi = mix(vec3f(0.24, 0.23, 0.25), vec3f(0.56, 0.60, 0.66), sky);

      let H = normalize(L + vec3f(0.0, 0.45, 0.89));
      let spec = pow(max(dot(N, H), 0.0), 26.0) * in.shine * 0.42;

      let lit = in.col * (hemi + vec3f(0.95, 0.91, 0.84) * (ndotl * 0.78 + backFill)) + vec3f(spec);
      let clamped = clamp(lit, vec3f(0.0), vec3f(1.0));
      let outRgb = select(clamped, pow(clamped, vec3f(2.2)), u.sunAndMode.w > 0.5);
      return vec4f(outRgb, 1.0);
    }

    @vertex
    fn vs_shadow(@location(0) pos: vec3f) -> @builtin(position) vec4f {
      let n = normalize(u.plane.xyz);
      let L = normalize(u.shadowSun.xyz);
      let h = max(dot(n, pos) - u.plane.w, 0.0);
      let t = h / max(dot(n, L), 0.25);
      let ps = pos - L * t + n * 0.012;
      return u.viewProj * vec4f(ps, 1.0);
    }

    @fragment
    fn fs_shadow() -> @location(0) vec4f {
      let lv = u.shadowSun.w;
      let c = vec3f(lv * 0.96, lv, lv * 1.10);
      let outRgb = select(c, pow(c, vec3f(2.2)), u.sunAndMode.w > 0.5);
      return vec4f(outRgb, 1.0);
    }
  `;

  const renderer = {
    disabled: false,
    eng: null,
    origRender: null,
    gpu: null,
    origCreateTex: null,
    origCreateBindGroup: null,
    origWriteBuffer: null,
    origUncaptured: null,
    bindGroupBones: new WeakMap(),
    boundsOwners: new WeakMap(),
    boneOwners: new WeakMap(),
    boneSamples: new WeakMap(),
    frameBoneWrites: new Map(),
    bgl: null,
    shaderMod: null,
    pipe: null,
    shadowPipe: null,
    pipeKey: '',
    vbuf: null,
    ibuf: null,
    ubuf: null,
    bindGroup: null,
    uData: new Float32Array(28),
    depthFormat: null,
    sampleCount: null,
    reverseZ: null,
    diag: 'waiting…',
    loggedActive: false,
  };

  function probeEngineDepthFormat(eng) {
    if (!eng || renderer.depthFormat) return;
    const seen = new Set();
    const queue = [{ obj: eng, depth: 0 }];
    let visited = 0;
    while (queue.length && visited < 160) {
      const { obj, depth } = queue.shift();
      if (!obj || typeof obj !== 'object' || seen.has(obj)) continue;
      seen.add(obj);
      visited++;

      if (typeof obj.format === 'string' && typeof obj.createView === 'function') {
        if (obj.format.startsWith('depth')) {
          renderer.depthFormat = obj.format;
          if (typeof obj.sampleCount === 'number' && obj.sampleCount >= 1) {
            renderer.sampleCount = obj.sampleCount;
          }
          log(`probed depth texture: format=${renderer.depthFormat} samples=${renderer.sampleCount}`);
          return;
        }
      }
      if (depth >= 3) continue;
      let keys;
      try { keys = Object.keys(obj); } catch { continue; }
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'window' || k === 'document' || k === 'riders' || k === 'draws') continue;
        let val;
        try { val = obj[k]; } catch { continue; }
        if (val && typeof val === 'object' && !ArrayBuffer.isView(val)) {
          queue.push({ obj: val, depth: depth + 1 });
        }
      }
    }
  }

  function mapValidationDepthFormat(token) {
    const t = String(token || '').toLowerCase();
    if (t.includes('depth32floatstencil8')) return 'depth32float-stencil8';
    if (t.includes('depth24plusstencil8')) return 'depth24plus-stencil8';
    if (t.includes('depth32float')) return 'depth32float';
    if (t.includes('depth24plus')) return 'depth24plus';
    if (t.includes('depth16unorm')) return 'depth16unorm';
    return null;
  }

  function captureRiderBonesWrite(buffer, data, dataOffset, size) {
    if (!(data instanceof Float32Array)) return;
    const off = dataOffset || 0;
    const available = data.length - off;
    const written = size > 0 ? Math.min(size, available) : available;
    if (written < 352) return;
    const x = data[off + 12], y = data[off + 13], z = data[off + 14];
    if (![x, y, z].every(Number.isFinite)) return;

    const sample = {
      x, y, z, rightX: data[off + 8], rightY: data[off + 9], rightZ: data[off + 10],
      floats: written >= 480 || buffer.size >= 1920 ? 480 : 352,
    };
    renderer.boneSamples.set(buffer, sample);
    renderer.frameBoneWrites.set(buffer, sample);
  }

  function updateNativeLean(sim, state, sample) {
    if (!sample) return;
    let forwardX = 0, forwardZ = -1;
    if (sim.frontPosition && sim.position) {
      const dx = sim.frontPosition.x - sim.position.x;
      const dz = sim.frontPosition.z - sim.position.z;
      const length = Math.hypot(dx, dz);
      if (length > 0.1) { forwardX = dx / length; forwardZ = dz / length; }
    }
    const dot = -sample.rightX * forwardZ + sample.rightZ * forwardX;
    if (Number.isFinite(dot) && Math.abs(dot) > 0.2) {
      state.nativeLean = clamp(Math.atan2(-sample.rightY, dot), -0.45, 0.45);
    }
  }

  function installGpuHooks(gpu) {
    if (!gpu || renderer.gpu === gpu) return;
    restoreGpuHooks();
    renderer.gpu = gpu;

    if (typeof gpu.createTexture === 'function') {
      const origCreate = gpu.createTexture.bind(gpu);
      renderer.origCreateTex = gpu.createTexture;
      gpu.createTexture = function (desc) {
        try {
          if (desc && typeof desc.format === 'string' && desc.format.startsWith('depth')) {
            renderer.depthFormat = desc.format;
            if (typeof desc.sampleCount === 'number' && desc.sampleCount >= 1) {
              renderer.sampleCount = desc.sampleCount;
            }
          }
        } catch {}
        return origCreate(desc);
      };
    }

    if (typeof gpu.createBindGroup === 'function') {
      const original = gpu.createBindGroup;
      renderer.origCreateBindGroup = original;
      gpu.createBindGroup = function (desc) {
        const group = original.call(this, desc);
        try {
          if (!cleaned) {
            const buffer = desc?.entries?.find?.(entry => entry.binding === 0)?.resource?.buffer;
            if (buffer?.label === 'rider_bones' || buffer?.label === 'bike_bones') {
              renderer.bindGroupBones.set(group, buffer);
            }
          }
        } catch {}
        return group;
      };
    }

    if (gpu.queue && typeof gpu.queue.writeBuffer === 'function') {
      const origWB = gpu.queue.writeBuffer;
      const boundWB = origWB.bind(gpu.queue);
      renderer.origWriteBuffer = origWB;
      gpu.queue.writeBuffer = function (buffer, bufferOffset, data, dataOffset, size) {
        try {
          if (!cleaned && buffer && buffer.label === 'rider_bones') {
            captureRiderBonesWrite(buffer, data, dataOffset, size);
          }
        } catch {}
        return boundWB(buffer, bufferOffset, data, dataOffset, size);
      };
    }

    const prior = gpu.onuncapturederror;
    renderer.origUncaptured = prior;
    gpu.onuncapturederror = (ev) => {
      try {
        const msg = String((ev && ev.error && ev.error.message) || (ev && ev.message) || '');
        if (msg.includes('terra_runbike')) {
          const fm = msg.match(/TextureFormat::(Depth[A-Za-z0-9]+)/i);
          if (fm) {
            const parsed = mapValidationDepthFormat(fm[1]);
            if (parsed && parsed !== renderer.depthFormat) {
              renderer.depthFormat = parsed;
              renderer.pipe = null;
              renderer.shadowPipe = null;
              renderer.pipeKey = '';
              log('adapted depthFormat from WebGPU validator:', parsed);
            }
          }
          const sm = msg.match(/sample\s*count\s*\((\d+)\)/i) || msg.match(/sampleCount\s*\((\d+)\)/i);
          if (sm) {
            const sc = Number(sm[1]);
            if ((sc === 1 || sc === 4) && sc !== renderer.sampleCount) {
              renderer.sampleCount = sc;
              renderer.pipe = null;
              renderer.shadowPipe = null;
              renderer.pipeKey = '';
              log('adapted sampleCount from WebGPU validator:', sc);
            }
          }
        }
      } catch {}
      if (typeof prior === 'function') return prior(ev);
    };
  }

  function restoreGpuHooks() {
    if (renderer.gpu) {
      if (renderer.origCreateTex) {
        try { renderer.gpu.createTexture = renderer.origCreateTex; } catch {}
      }
      if (renderer.origCreateBindGroup) {
        try { renderer.gpu.createBindGroup = renderer.origCreateBindGroup; } catch {}
      }
      if (renderer.origWriteBuffer && renderer.gpu.queue) {
        try { renderer.gpu.queue.writeBuffer = renderer.origWriteBuffer; } catch {}
      }
      if (renderer.origUncaptured !== undefined) {
        try { renderer.gpu.onuncapturederror = renderer.origUncaptured; } catch {}
      }
    }
    renderer.origCreateTex = null;
    renderer.origCreateBindGroup = null;
    renderer.origWriteBuffer = null;
    renderer.origUncaptured = undefined;
    renderer.bindGroupBones = new WeakMap();
    renderer.boundsOwners = new WeakMap();
    renderer.boneOwners = new WeakMap();
    renderer.boneSamples = new WeakMap();
    renderer.frameBoneWrites.clear();
  }

  function ensurePipeline(gpu, colorFormat, depthFormat, sampleCount, reverseZ) {
    if (typeof GPUShaderStage === 'undefined' || typeof GPUBufferUsage === 'undefined') {
      renderer.disabled = true;
      return false;
    }
    if (!renderer.vbuf) {
      renderer.bgl = gpu.createBindGroupLayout({
        label: 'terra_runbike_bgl',
        entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
      });
      renderer.shaderMod = gpu.createShaderModule({ label: 'terra_runbike_shader', code: RUNBIKE_WGSL });
      renderer.vbuf = gpu.createBuffer({
        label: 'terra_runbike_vb',
        size: vertData.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      renderer.ibuf = gpu.createBuffer({
        label: 'terra_runbike_ib',
        size: idxData.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      renderer.ubuf = gpu.createBuffer({
        label: 'terra_runbike_ub',
        size: renderer.uData.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      renderer.bindGroup = gpu.createBindGroup({
        label: 'terra_runbike_bg',
        layout: renderer.bgl,
        entries: [{ binding: 0, resource: { buffer: renderer.ubuf } }],
      });
    }

    const key = `${colorFormat}|${depthFormat}|${sampleCount}|${reverseZ ? 'rev' : 'std'}`;
    if (renderer.pipe && renderer.pipeKey === key) return true;

    renderer.pipe = gpu.createRenderPipeline({
      label: 'terra_runbike_pipe',
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [renderer.bgl] }),
      vertex: {
        module: renderer.shaderMod,
        entryPoint: 'vs',
        buffers: [{
          arrayStride: 40,
          attributes: [
            { shaderLocation: 0, offset: 0,  format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'float32x3' },
            { shaderLocation: 2, offset: 24, format: 'float32x3' },
            { shaderLocation: 3, offset: 36, format: 'float32' },
          ],
        }],
      },
      fragment: {
        module: renderer.shaderMod,
        entryPoint: 'fs',
        targets: [{ format: colorFormat }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: true,
        depthCompare: reverseZ ? 'greater-equal' : 'less-equal',
      },
      multisample: { count: sampleCount },
    });

    renderer.shadowPipe = gpu.createRenderPipeline({
      label: 'terra_runbike_shadow_pipe',
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [renderer.bgl] }),
      vertex: {
        module: renderer.shaderMod,
        entryPoint: 'vs_shadow',
        buffers: [{
          arrayStride: 40,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
          ],
        }],
      },
      fragment: {
        module: renderer.shaderMod,
        entryPoint: 'fs_shadow',
        targets: [{
          format: colorFormat,
          blend: {
            color: { operation: 'min', srcFactor: 'one', dstFactor: 'one' },
            alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
          },
        }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: false,
        depthCompare: reverseZ ? 'greater-equal' : 'less-equal',
      },
      multisample: { count: sampleCount },
    });
    renderer.pipeKey = key;
    return true;
  }

  /* ── 6. Identify Target Rider's Native Body, Bike & Spoke Draws ──────────── */
  function boundsDistXZ(b, sim, ox, oz) {
    if (!sim) return Infinity;
    const cx = (b[0] + b[3]) * 0.5;
    const cy = (b[1] + b[4]) * 0.5;
    const cz = (b[2] + b[5]) * 0.5;
    let best = Infinity;
    const p1 = sim.position;
    if (p1 && Math.abs(cy - p1.y) < 2.6) {
      const d = Math.hypot(cx - (p1.x - ox), cz - (p1.z - oz));
      if (d < best) best = d;
    }
    const p2 = sim.midPosition;
    if (p2 && Math.abs(cy - p2.y) < 2.6) {
      const d = Math.hypot(cx - (p2.x - ox), cz - (p2.z - oz));
      if (d < best) best = d;
    }
    return best;
  }

  function boundDrawBones(draw) {
    return renderer.bindGroupBones.get(draw?.groups?.[1]) ??
      renderer.bindGroupBones.get(draw?.shadowGroups?.[1]);
  }

  function findRiderDraws(draws, fs, rc, rider, state, boneWrites) {
    if (!Array.isArray(draws) || !draws.length || !rider?.sim) return null;
    if (state.renderDevice !== renderer.gpu) {
      state.renderDevice = renderer.gpu;
      state.drawBounds = null;
      state.bonesBuf = null;
      state.boneFloats = 0;
    }

    const groups = new Map();
    for (const draw of draws) {
      if (!draw?.bounds || draw.bounds.length < 6 ||
          (draw.pipeline !== 'skinned' && draw.pipeline !== 'spoke')) continue;
      const owner = renderer.boundsOwners.get(draw.bounds);
      if (owner && owner !== rider) continue;
      let group = groups.get(draw.bounds);
      if (!group) groups.set(draw.bounds, group = { bounds: draw.bounds, skinned: [], spokes: [] });
      (draw.pipeline === 'skinned' ? group.skinned : group.spokes).push(draw);
    }

    const ox = Number.isFinite(fs?.origin?.[0]) ? fs.origin[0] : 0;
    const oz = Number.isFinite(fs?.origin?.[1]) ? fs.origin[1] : 0;
    const others = [...new Set([rc.ego, rc.focalRider, ...(Array.isArray(rc.riders) ? rc.riders : [])])]
      .filter(other => other && other !== rider && other.sim?.position && !other._isTerraGhost);
    let group = groups.get(state.drawBounds);
    let isolated = false;
    if (!group || group.skinned.length !== 2 || !state.bonesBuf) {
      // Only learn an unclaimed bundle while it clearly belongs to the rider.
      // Keep using that exact object when riders later occupy the same space.
      const options = [];
      for (const candidate of groups.values()) {
        if (candidate.skinned.length !== 2) continue;
        const world = boundsDistXZ(candidate.bounds, rider.sim, 0, 0);
        const relative = boundsDistXZ(candidate.bounds, rider.sim, ox, oz);
        const dist = Math.min(world, relative);
        if (dist >= 0.85) continue;
        const cx = relative < world ? ox : 0, cz = relative < world ? oz : 0;
        let otherDistance = Infinity;
        for (const other of others) {
          otherDistance = Math.min(otherDistance, boundsDistXZ(candidate.bounds, other.sim, cx, cz));
        }
        if (dist + 0.10 < otherDistance) options.push({ candidate, isolated: otherDistance > 1.25 });
      }
      if (group?.skinned.length === 2) {
        isolated = options.some(option => option.candidate === group && option.isolated);
      } else {
        if (options.length !== 1) return null;
        [{ candidate: group, isolated }] = options;
      }
    }

    let [bodyDraw, bikeDraw] = group.skinned;
    // Native submits the body before the bike. Use the actual buffer role
    // when the bind group was created while RunBike was active.
    if (boundDrawBones(bikeDraw)?.label === 'rider_bones' ||
        boundDrawBones(bodyDraw)?.label === 'bike_bones') {
      [bodyDraw, bikeDraw] = [bikeDraw, bodyDraw];
    }

    const boundBones = boundDrawBones(bodyDraw);
    if (boundBones && boundBones.label !== 'rider_bones') return null;
    let bones = boundBones ?? (state.drawBounds === group.bounds ? state.bonesBuf : null);
    if (!bones && isolated) {
      // Bind groups created before activation are opaque. Seed their buffer
      // match only from a single nearby native write on an isolated rider.
      const sim = rider.sim;
      for (const [buffer, sample] of boneWrites) {
        if (renderer.boneOwners.has(buffer) && renderer.boneOwners.get(buffer) !== rider) continue;
        const x = sample.x + ox, z = sample.z + oz;
        const near = p => p && Math.abs(sample.y - p.y) < 1.8 && Math.hypot(x - p.x, z - p.z) < 1.15;
        if (!near(sim.position) && !near(sim.midPosition)) continue;
        if (bones) { bones = null; break; }
        bones = buffer;
      }
    }
    if (bones && renderer.boneOwners.has(bones) && renderer.boneOwners.get(bones) !== rider) return null;

    renderer.boundsOwners.set(group.bounds, rider);
    state.drawBounds = group.bounds;
    state.bonesBuf = bones;
    if (bones) {
      renderer.boneOwners.set(bones, rider);
      const sample = renderer.boneSamples.get(bones);
      state.boneFloats = sample?.floats ?? (bones.size >= 1920 ? 480 : 352);
      updateNativeLean(rider.sim, state, sample);
    }
    return {
      bodyDraw,
      allSet: new Set([...group.skinned, ...group.spokes]),
      bikeOnlySet: new Set([bikeDraw, ...group.spokes]),
    };
  }

  /* ── 7. Hook engine.render to Swap Rider Bike + Inject RunBike ────────────── */
  function installRenderHook(env) {
    const eng = env && env.engine;
    if (!eng || typeof eng.render !== 'function' || renderer.disabled) return;
    if (renderer.eng === eng) return;

    if (renderer.eng && renderer.origRender && renderer.eng.render !== renderer.origRender) {
      try { renderer.eng.render = renderer.origRender; } catch {}
    }

    const origRender = eng.render;
    renderer.eng = eng;
    renderer.origRender = origRender;
    installGpuHooks(eng.device?.gpu);

    eng.render = function (fs, rq) {
      if (cleaned || renderer.disabled) {
        renderer.diag = 'disabled';
        return origRender.call(this, fs, rq);
      }

      const bt = window.btApp;
      const rc = bt && (bt.riderController || bt.rideController);
      if (!rc || !fs || !fs.camera || !fs.camera.viewProj || !fs.origin) {
        return origRender.call(this, fs, rq);
      }

      const ox = Number.isFinite(fs.origin[0]) ? fs.origin[0] : 0;
      const oz = Number.isFinite(fs.origin[1]) ? fs.origin[1] : 0;
      const dev = this.device;
      const gpu = dev && dev.gpu;
      const ctx = dev && dev.context;
      if (!gpu || !ctx || typeof gpu.createCommandEncoder !== 'function') {
        renderer.disabled = true;
        renderer.diag = 'no WebGPU';
        return origRender.call(this, fs, rq);
      }

      installGpuHooks(gpu);
      const boneWrites = renderer.frameBoneWrites;
      renderer.frameBoneWrites = new Map();
      probeEngineDepthFormat(this);

      const targetRiders = getRunbikeRiders(rc);
      if (targetRiders.length === 0) {
        renderer.diag = 'standby';
        return origRender.call(this, fs, rq);
      }

      const now = performance.now();
      const dt = anim.lastMs > 0 ? clamp((now - anim.lastMs) / 1000, 0, 0.1) : (1 / 60);
      anim.lastMs = now;
      anim.lastDt = dt;

      const focal = rc.focalRider || rc.ego || null;
      const hideFocalFirstPerson = !!(fs.rig && fs.rig.hideFocalRider && focal);
      const draws = rq && Array.isArray(rq.draws) ? rq.draws : null;
      const wantReal = S.avatarMode !== 'stylized';
      const hideSet = new Set();

      beginMesh();
      let builtCount = 0;
      let realCount = 0;
      let primarySpm = 0;

      for (let i = 0; i < targetRiders.length; i++) {
        const r = targetRiders[i];
        const isEgo = r === rc.ego || (!rc.ego && r === rc.focalRider);
        const st = getRiderState(r);
        stepRiderAnimation(r, st, dt, isEgo);
        if (i === 0 || isEgo) primarySpm = st.spm;

        if (hideFocalFirstPerson && r === focal) {
          continue;
        }

        const rDraws = findRiderDraws(draws, fs, rc, r, st, boneWrites);
        if (!rDraws) continue;
        const useRealAvatar = wantReal && !!st.bonesBuf;

        if (buildRunbikeAndRunnerMesh(r, st, ox, oz, useRealAvatar)) {
          builtCount++;
          if (useRealAvatar) realCount++;

          const toHide = useRealAvatar ? rDraws.bikeOnlySet : rDraws.allSet;
          for (const d of toHide) hideSet.add(d);

          if (useRealAvatar && st.bonesBuf && gpu.queue) {
            const rawWB = renderer.origWriteBuffer || gpu.queue.writeBuffer;
            try {
              rawWB.call(gpu.queue, st.bonesBuf, 0, realBoneMatrices, 0, st.boneFloats || 480);
            } catch (e) {
              log('real rider_bones upload error:', e);
            }
          }
        }
      }

      anim.spm = primarySpm;

      if (builtCount === 0) {
        renderer.diag = hideFocalFirstPerson ? '1st-person' : 'standby';
        return origRender.call(this, fs, rq);
      }

      const nextDraws = hideSet.size > 0 && draws ? draws.filter((d) => !hideSet.has(d)) : (draws ? draws.slice() : null);
      let hasNativeShadow = false;
      if (idxCount > 0 && vertCount > 0 && S.bikeShadow !== false && nextDraws && renderer.featScope) {
        if (ensureShadowMiscAllocated(renderer.featScope, this)) {
          const shDraw = uploadAndBuildShadowMiscDraw(nextDraws, ox, oz);
          if (shDraw) {
            nextDraws.push(shDraw);
            hasNativeShadow = true;
          }
        }
      }
      const filteredRq = nextDraws ? { ...rq, draws: nextDraws } : rq;

      if (idxCount === 0 || vertCount === 0) {
        renderer.diag = `${Math.round(anim.spm)} spm · runner`;
        return origRender.call(this, fs, filteredRq);
      }

      let colorFormat = dev.format || 'bgra8unorm';
      try {
        const swapTex = typeof ctx.getCurrentTexture === 'function' ? ctx.getCurrentTexture() : null;
        if (swapTex && swapTex.format) colorFormat = swapTex.format;
      } catch {}

      const rawCreateEncoder = gpu.createCommandEncoder;
      let injectedThisFrame = false;

      const vp = fs.camera.viewProj;
      for (let i = 0; i < 16; i++) renderer.uData[i] = vp[i];
      renderer.uData[16] = 0.45;
      renderer.uData[17] = 0.80;
      renderer.uData[18] = 0.39;
      renderer.uData[19] = colorFormat.endsWith('-srgb') ? 1.0 : 0.0;
      const pDot = basis.ux * basis.ox + basis.uy * basis.oy + basis.uz * basis.oz;
      renderer.uData[20] = basis.ux;
      renderer.uData[21] = basis.uy;
      renderer.uData[22] = basis.uz;
      renderer.uData[23] = pDot;
      const az = ((Number(S.shadowAzimuth) || 0) * Math.PI) / 180;
      const caz = Math.cos(az), saz = Math.sin(az);
      const sx0 = -0.46, sy0 = 0.78, sz0 = -0.42;
      renderer.uData[24] = sx0 * caz - sz0 * saz;
      renderer.uData[25] = sy0;
      renderer.uData[26] = sx0 * saz + sz0 * caz;
      renderer.uData[27] = 0.33;

      gpu.createCommandEncoder = function (...args) {
        const enc = rawCreateEncoder.apply(gpu, args);
        const origBegin = enc.beginRenderPass.bind(enc);
        enc.beginRenderPass = function (desc) {
          const pass = origBegin(desc);
          try {
            const hasColor = desc && Array.isArray(desc.colorAttachments) && desc.colorAttachments.length === 1 && desc.colorAttachments[0];
            const ds = desc && desc.depthStencilAttachment;
            if (!injectedThisFrame && hasColor && ds && !ds.depthReadOnly) {
              if (typeof ds.depthClearValue === 'number') {
                renderer.reverseZ = ds.depthClearValue < 0.5;
              }
              const hasResolve = !!desc.colorAttachments[0].resolveTarget;
              const sampleCount = renderer.sampleCount || (hasResolve ? 4 : 1);
              const depthFormat = renderer.depthFormat || 'depth24plus';
              const reverseZ = renderer.reverseZ !== null ? renderer.reverseZ : false;

              const origEnd = pass.end.bind(pass);
              pass.end = function () {
                try {
                  if (ensurePipeline(gpu, colorFormat, depthFormat, sampleCount, reverseZ)) {
                    gpu.queue.writeBuffer(renderer.ubuf, 0, renderer.uData);
                    gpu.queue.writeBuffer(renderer.vbuf, 0, vertData, 0, vertCount * 10);
                    gpu.queue.writeBuffer(renderer.ibuf, 0, idxData, 0, idxCount);

                    if (S.bikeShadow !== false && !hasNativeShadow && renderer.shadowPipe) {
                      pass.setPipeline(renderer.shadowPipe);
                      pass.setBindGroup(0, renderer.bindGroup);
                      pass.setVertexBuffer(0, renderer.vbuf);
                      pass.setIndexBuffer(renderer.ibuf, 'uint32');
                      pass.drawIndexed(idxCount);
                    }

                    pass.setPipeline(renderer.pipe);
                    pass.setBindGroup(0, renderer.bindGroup);
                    pass.setVertexBuffer(0, renderer.vbuf);
                    pass.setIndexBuffer(renderer.ibuf, 'uint32');
                    pass.drawIndexed(idxCount);
                    injectedThisFrame = true;
                    renderer.diag = `${Math.round(anim.spm)} spm · ${realCount > 0 ? 'real avatar' : 'stylized'}`;
                    if (!renderer.loggedActive) {
                      renderer.loggedActive = true;
                      log(`RunBike 3D active (${vertCount} verts, ${idxCount / 3} tris, ${colorFormat}, ${depthFormat}, ${sampleCount}x, revZ=${reverseZ})`);
                    }
                  }
                } catch (e) {
                  renderer.diag = 'draw err';
                  log('RunBike pass inject error:', e);
                }
                return origEnd();
              };
            }
          } catch {}
          return pass;
        };
        return enc;
      };

      try {
        return origRender.call(this, fs, filteredRq);
      } finally {
        gpu.createCommandEncoder = rawCreateEncoder;
      }
    };

    log('hooked engine.render for RunBike avatar replacement');
  }

  try {
    terra.settings.onChange(async () => {
      try {
        S = { ...DEFAULTS, ...(await terra.settings.all()) };
      } catch {}
    });
  } catch {}

  /* ── 8. Wait for btApp + Register Render Feature ──────────────────────────── */
  const pollTimer = setInterval(() => {
    if (cleaned) return;
    scanControlModeDom();
    const bt = window.btApp;
    if (!bt || typeof bt.addFeature !== 'function') return;
    if (!unhookFeature) {
      try {
        unhookFeature = bt.addFeature((scope, env) => {
          renderer.featScope = scope;
          return {
            frame() {
              try {
                if (!cleaned && env && env.engine) {
                  installRenderHook(env);
                }
              } catch {}
            },
          };
        });
      } catch (e) {
        log('addFeature error:', e);
      }
    }
    if (bt.engine && typeof bt.engine.render === 'function' && renderer.eng !== bt.engine) {
      installRenderHook({ engine: bt.engine });
    }
  }, 350);

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(pollTimer);
    if (domScanTimer) { clearTimeout(domScanTimer); domScanTimer = null; }
    try { domObserver && domObserver.disconnect(); } catch {}
    try {
      if (typeof document !== 'undefined') {
        document.removeEventListener('click', onDomInteraction, true);
        document.removeEventListener('keydown', onDomInteraction, true);
      }
    } catch {}
    try { unhookFeature && unhookFeature(); } catch {}
    try { unsubRide && unsubRide(); } catch {}
    try { unsubNav && unsubNav(); } catch {}
    try { rideChannel && rideChannel.close(); } catch {}
    if (renderer.eng && renderer.origRender && renderer.eng.render !== renderer.origRender) {
      try { renderer.eng.render = renderer.origRender; } catch {}
    }
    restoreGpuHooks();
    try { renderer.vbuf?.destroy?.(); } catch {}
    try { renderer.ibuf?.destroy?.(); } catch {}
    try { renderer.ubuf?.destroy?.(); } catch {}
    if (window.__terraRunbikeCleanup === cleanup) delete window.__terraRunbikeCleanup;
    log('cleaned up');
  }

  window.__terraRunbikeCleanup = cleanup;
  terra.onCleanup(cleanup);
})();
