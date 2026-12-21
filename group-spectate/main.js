/* group-spectate v0.4.3
 * Focuses Biketerra's camera on the mean position of a group of riders instead of a single rider.
 * - Ctrl+click a group header in Biketerra's rider list (or pick a live <25m cluster in the Group Cam panel).
 * - Automatically keeps btApp.riderController.focalRider on a rider inside the spectated group so 3D models & LOD stay loaded.
 * - Dynamically adjusts the group when riders drop behind (> clusterRadius) or bridge across, and follows the leader on even splits.
 * - Hooks btApp.camera.update (single call per frame) so 3D scene, tiles, and 2D nameplates stay perfectly aligned.
 */
'use strict';
(async () => {
  const log = (...a) => {
    try { terra.log(...a); } catch { console.log('[group-spectate]', ...a); }
  };

  const DEFAULTS = {
    cameraBehavior: 'native',
    focalRiderOutline: false,
    focalOutlineColor: DEFAULT_FOCAL_OUTLINE_COLOR,
    soloDrone: false,
    droneRouteShortcuts: true,
    droneSpeedShortcuts: true,
    droneAvoidObstacles: false,
    droneTeleportFlyover: false,
    droneStyle: 'gimbal',   // 'gimbal' | 'fpv'
    framingMode: 'auto',     // 'fixed' | 'auto'
    trackMode: 'cluster',    // 'cluster' | 'dom'
    clusterRadius: 25,
    pullBackFactor: 1.6,
    slideDuration: 0.7,      // seconds to smoothly slide on activate/deactivate/join/leave/focal-swap (0 = instant)
    smoothing: 0.14,
  };
  let S = Object.assign({}, DEFAULTS);
  try { S = Object.assign({}, DEFAULTS, await terra.settings.all()); } catch {}

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : lo));
  const normName = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  // Optional 2Hz broadcast map (id -> name) to improve name matching when btApp config lacks full names
  const nameById = new Map();
  try {
    terra.ride.onRide((frame) => {
      if (!frame || !Array.isArray(frame.riders)) return;
      nameById.clear();
      for (const r of frame.riders) {
        if (!r || !r.name || r.id == null) continue;
        const nk = normName(r.name);
        if (nk) nameById.set(String(r.id), nk);
      }
    });
  } catch {}

  try {
    terra.settings.onChange(async () => {
      try {
        S = Object.assign({}, DEFAULTS, await terra.settings.all());
        if (!S.focalRiderOutline) focalOutline.release();
        syncUi();
      } catch {}
    });
  } catch {}

  const state = {
    active: false,
    exiting: false,           // true while sliding smoothly back to single-rider framing after stop
    anchorMode: 'pack',       // 'pack' | 'focal' (focal = always stay anchored on ego/focalRider's cluster)
    label: '',
    activatedAt: 0,
    seedNames: new Set(),     // originally clicked/selected rider names
    seedKeys: new Set(),      // originally clicked/selected rider keys
    trackedNames: new Set(),  // current pack rider names (dynamic in cluster mode)
    trackedKeys: new Set(),   // current pack rider keys
    preferredRow: null,       // fallback DOM row from initial Ctrl+click
    drone: null,
    smoothCenter: null,       // world-space { x, y, z } (= focalPos + smoothOffset)
    smoothOffset: { x: 0, y: 0, z: 0 }, // displayed offset = trackOffset + slideCarry
    smoothBack: 0,            // displayed pull-back = max(0, trackBack + slideCarry.back)
    trackOffset: { x: 0, y: 0, z: 0 },  // steady-state relative offset filtered by S.smoothing
    trackBack: 0,
    trackVel: { x: 0, y: 0, z: 0, back: 0 },
    slideCarry: { x: 0, y: 0, z: 0, back: 0 }, // event jump offset decaying smoothly over S.slideDuration
    slideVel: { x: 0, y: 0, z: 0, back: 0 },
    lastGroupSig: null,       // canonical member signature to detect activate/join/leave/mode change
    lastFocalPos: null,       // previous frame's focalPos (to compensate on focal swap)
    lastFocalRider: null,     // previous frame's focalRider reference
    lastFrameAt: 0,           // performance.now() of previous camera frame
    lastMemberCount: 0,
    lastSpread: 0,
    focalLabel: '',
    hideFocalRider: false,
    lastFocalAttemptAt: 0,
    lastFocalDomAttemptAt: 0,
    lastFocalTargetKey: null,
  };

  function riderIdOf(r) {
    const sim = r && r.sim;
    if (!sim) return null;
    if (sim.athleteId != null) return String(sim.athleteId);
    if (sim.id != null) return String(sim.id);
    return null;
  }

  function riderNamesOf(r, isFocal, rc) {
    const out = [];
    const cfg = (r && r.config) || {};
    const ud = (r && r.userData) || {};
    const first = String(ud.first_name != null ? ud.first_name : (cfg.first_name || '')).trim();
    const last = String(cfg.last_name != null ? cfg.last_name : (ud.last_name || '')).trim();
    const full = normName(first + ' ' + last);
    if (full) out.push(full);
    for (const cand of [cfg.name, cfg.fullName, cfg.displayName, ud.name, ud.fullName]) {
      const n = normName(cand);
      if (n && !out.includes(n)) out.push(n);
    }
    const id = riderIdOf(r);
    if (id && nameById.has(id)) {
      const n = nameById.get(id);
      if (n && !out.includes(n)) out.push(n);
    }
    if (isFocal && rc && rc.ego === r) out.push('__me__');
    return out;
  }

  function riderDisplayName(r) {
    if (!r) return '';
    const cfg = r.config || {};
    const ud = r.userData || {};
    const first = String(ud.first_name != null ? ud.first_name : (cfg.first_name || '')).trim();
    const last = String(cfg.last_name != null ? cfg.last_name : (ud.last_name || '')).trim();
    return (first + ' ' + last).trim() || String(cfg.name || cfg.fullName || 'Rider').trim();
  }

  function riderKey(r) {
    const id = riderIdOf(r);
    if (id) return 'id:' + id;
    const names = riderNamesOf(r, false, null);
    if (names.length) return 'name:' + names[0];
    return null;
  }

  // sim.midPosition is only written by the game's full rider update. Riders
  // other than the focal one get a full update every 33 ms near the focal rider
  // and as rarely as every 1.5 s further away (rider-manager.js updateRider);
  // in between the game only dead-reckons sim.position (+ dx/dz, grade).
  // Reading midPosition therefore stair-steps the camera, so rebuild it from
  // the live position the same way updateMotion does (0.6 wheelbase ahead).
  function liveMidPosition(sim) {
    const p = sim?.position, wb = sim?.bikeMetrics?.wheelBase;
    if (!p || ![p.x, p.y, p.z, wb, sim.dx, sim.dz].every(Number.isFinite)) return sim?.midPosition ?? null;
    const along = 0.6 * wb * (Number.isFinite(sim.cosGrade) ? sim.cosGrade : 1);
    const grade = Number.isFinite(sim.grade) ? sim.grade : 0;
    return { x: p.x + sim.dx * along, y: p.y + grade * along, z: p.z + sim.dz * along };
  }

  function allBtRiders(rc) {
    const list = [];
    const seen = new Set();
    const push = (r, isFocal) => {
      if (!r || !r.sim) return;
      if (r._isTerraGhost) return;
      if (seen.has(r)) return;
      seen.add(r);
      const p = liveMidPosition(r.sim);
      if (!p) return;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return;
      list.push({
        r,
        isFocal,
        culled: r.sim.curLod === 0,
        pathId: r.sim.currentPath?.id ?? null,
        pos: p,
        key: riderKey(r),
        names: riderNamesOf(r, isFocal, rc),
      });
    };
    if (rc.focalRider) push(rc.focalRider, true);
    if (rc.ego && rc.ego !== rc.focalRider) push(rc.ego, false);
    for (const r of (rc.riders || [])) push(r, r === rc.focalRider);
    return list;
  }

  // Wake Biketerra's throttled rider LOD countdown (`updateCounter`) so far-away target riders un-cull on the next frame
  function wakeGroupRiders(rc, entries) {
    if (!rc) return;
    const list = entries || allBtRiders(rc);
    const keyRef = S.trackMode === 'dom' ? state.seedKeys : state.trackedKeys;
    const nameRef = S.trackMode === 'dom' ? state.seedNames : state.trackedNames;
    const focalPos = rc.focalRider && rc.focalRider.sim && rc.focalRider.sim.midPosition;
    const wakeR2 = Math.pow(clamp(S.clusterRadius, 3, 200) * 2.5, 2);
    for (const e of list) {
      if (!e.r || typeof e.r.updateCounter !== 'number') continue;
      const isTarget = entryMatches(e, keyRef, nameRef);
      let nearFocal = false;
      if (!isTarget && focalPos) {
        const dx = e.pos.x - focalPos.x;
        const dy = e.pos.y - focalPos.y;
        const dz = e.pos.z - focalPos.z;
        nearFocal = dx * dx + dy * dy + dz * dz <= wakeR2;
      }
      if ((isTarget || nearFocal) && e.r.updateCounter > 0) {
        e.r.updateCounter = 0;
      }
    }
  }

  // Single-linkage spatial clustering over the caller-supplied entry list
  function computeClusters(entries, radiusM) {
    const n = entries.length;
    const visited = new Uint8Array(n);
    const clusters = [];
    const r2 = radiusM * radiusM;
    for (let i = 0; i < n; i++) {
      if (visited[i]) continue;
      const queue = [i];
      visited[i] = 1;
      const members = [];
      while (queue.length) {
        const cur = queue.pop();
        const a = entries[cur];
        members.push(a);
        for (let j = 0; j < n; j++) {
          if (visited[j]) continue;
          const b = entries[j];
          if (a.pathId == null || a.pathId !== b.pathId) continue;
          const dx = a.pos.x - b.pos.x;
          const dy = a.pos.y - b.pos.y;
          const dz = a.pos.z - b.pos.z;
          if (dx * dx + dy * dy + dz * dz <= r2) {
            visited[j] = 1;
            queue.push(j);
          }
        }
      }
      clusters.push(members);
    }
    clusters.sort((a, b) => {
      const aHasFocal = a.some((m) => m.isFocal) ? 1 : 0;
      const bHasFocal = b.some((m) => m.isFocal) ? 1 : 0;
      if (aHasFocal !== bHasFocal) return bHasFocal - aHasFocal;
      return b.length - a.length;
    });
    return clusters;
  }

  function entryMatches(entry, keySet, nameSet) {
    if (entry.key && keySet.has(entry.key)) return true;
    return entry.names.some((n) => nameSet.has(n));
  }

  function meanPos(members) {
    let sx = 0, sy = 0, sz = 0;
    for (const m of members) {
      sx += m.pos.x;
      sy += m.pos.y;
      sz += m.pos.z;
    }
    const inv = 1 / members.length;
    return { x: sx * inv, y: sy * inv, z: sz * inv };
  }

  function pickIdealFocal(members, center) {
    let best = members[0] || null;
    let bestD2 = Infinity;
    for (const m of members) {
      const dx = m.pos.x - center.x;
      const dy = m.pos.y - center.y;
      const dz = m.pos.z - center.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = m;
      }
    }
    return best;
  }

  const domRankByName = new Map(); // cached in watchTimer: normName -> 0-based index (0 = leader)

  function refreshDomRanks() {
    domRankByName.clear();
    const rows = document.querySelectorAll('.hud-zone.zone-people .rider:not(.is-group), .riders-main .rider:not(.is-group)');
    let idx = 0;
    for (const row of rows) {
      const rn = extractRowName(row);
      if (rn && !domRankByName.has(rn)) domRankByName.set(rn, idx++);
    }
  }

  // Note: Do NOT use r.rideDistance — Biketerra only increments rideDistance on the focal rider (others stay 0).
  // sim.currentPathDistance + sim.lapCount are updated for every rider (and used by Biketerra's own gap math).
  function riderProgressScore(entry) {
    const sim = entry && entry.r && entry.r.sim;
    if (!sim) return -Infinity;
    const pathDist = numOrNull(sim.currentPathDistance);
    if (pathDist !== null) {
      const lap = numOrNull(sim.lapCount) ?? 0;
      return lap * 1e6 + pathDist;
    }
    for (const n of (entry.names || [])) {
      if (domRankByName.has(n)) return -domRankByName.get(n);
    }
    return -Infinity;
  }

  function clusterLeaderScore(members) {
    let best = -Infinity;
    for (const m of members) {
      const sc = riderProgressScore(m);
      if (sc > best) best = sc;
    }
    return best;
  }

  function scoreDistToPrev(members) {
    if (!state.smoothCenter) return 0;
    const c = meanPos(members);
    return -Math.hypot(c.x - state.smoothCenter.x, c.y - state.smoothCenter.y, c.z - state.smoothCenter.z);
  }

  function compareClusterScores(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
  }

  function ridersWithinRadius(entries, anchor, radius) {
    const radiusSquared = radius * radius;
    const origin = anchor.pos;
    return entries.filter(entry => {
      if (entry === anchor) return true;
      if (anchor.pathId == null || entry.pathId !== anchor.pathId) return false;
      const { pos } = entry;
      const dx = pos.x - origin.x, dy = pos.y - origin.y, dz = pos.z - origin.z;
      return dx * dx + dy * dy + dz * dz <= radiusSquared;
    });
  }

  function resolveTargetGroup(rc, opts) {
    const updateTracked = !!(opts && opts.updateTracked);
    const entries = allBtRiders(rc);
    const focalEntry = entries.find((e) => e.isFocal) || null;
    if (!entries.length) return null;

    const radius = clamp(S.clusterRadius, 3, 200);

    // Group Around Me is a radius around the current rider. Pack tracking
    // uses clustering below, where groups can split or riders can bridge gaps.
    if (state.anchorMode === 'focal') {
      const anchor = focalEntry || (rc.ego ? entries.find((e) => e.r === rc.ego) : null);
      if (!anchor) return null;

      const selected = ridersWithinRadius(entries, anchor, radius);
      if (selected.some(e => e.culled)) wakeGroupRiders(rc, selected);

      if (updateTracked) {
        const nextKeys = new Set();
        const nextNames = new Set();
        for (const m of selected) {
          if (m.key) nextKeys.add(m.key);
          for (const n of m.names) {
            if (n !== '__me__') nextNames.add(n);
          }
        }
        state.trackedKeys = nextKeys;
        state.trackedNames = nextNames;
      }

      const center = meanPos(selected);
      let maxR = 0;
      for (const m of selected) {
        const d = Math.hypot(m.pos.x - center.x, m.pos.y - center.y, m.pos.z - center.z);
        if (d > maxR) maxR = d;
      }

      return {
        waitingForFocal: false,
        focalPos: anchor.pos,
        focalInSelected: true,
        idealFocal: anchor,
        routeRider: anchor.r,
        selected,
        center,
        spread: maxR,
        count: selected.length,
      };
    }

    const keyRef = S.trackMode === 'dom' ? state.seedKeys : state.trackedKeys;
    const nameRef = S.trackMode === 'dom' ? state.seedNames : state.trackedNames;
    const focalMatchesTarget = !!(focalEntry && entryMatches(focalEntry, keyRef, nameRef));

    // Include all un-culled riders, PLUS if focalRider is already in the target group, include target riders
    // within 2*radius of focalRider while their throttled curLod wakes up from 0 -> 4.
    const wakeR2 = (radius * 2) * (radius * 2);
    const activeEntries = entries.filter((e) => {
      if (!e.culled) return true;
      if (e.isFocal && focalMatchesTarget) return true;
      if (focalMatchesTarget && focalEntry && entryMatches(e, keyRef, nameRef)) {
        const dx = e.pos.x - focalEntry.pos.x;
        const dy = e.pos.y - focalEntry.pos.y;
        const dz = e.pos.z - focalEntry.pos.z;
        return dx * dx + dy * dy + dz * dz <= wakeR2;
      }
      return false;
    });

    const hasCulledTarget = entries.some((e) => e.culled && entryMatches(e, keyRef, nameRef));
    if (hasCulledTarget && focalMatchesTarget) {
      wakeGroupRiders(rc, entries);
    }

    let selected = [];

    if (S.trackMode === 'dom') {
      // Strictly track riders from the clicked group, pruned by <clusterRadius so dropped riders are NOT counted
      const matchedActive = activeEntries.filter(
        (e) => entryMatches(e, state.seedKeys, state.seedNames)
      );
      if (updateTracked) {
        for (const e of matchedActive) {
          if (e.key) state.seedKeys.add(e.key);
        }
      }
      if (matchedActive.length) {
        const subClusters = computeClusters(matchedActive, radius);
        subClusters.sort((a, b) => {
          const sa = [
            a.length,
            clusterLeaderScore(a),
            a.some((m) => m.isFocal) ? 1 : 0,
            scoreDistToPrev(a),
          ];
          const sb = [
            b.length,
            clusterLeaderScore(b),
            b.some((m) => m.isFocal) ? 1 : 0,
            scoreDistToPrev(b),
          ];
          return compareClusterScores(sb, sa);
        });
        selected = subClusters[0] || [];
      }
    } else {
      // Live pack mode: dynamically follow the <clusterRadius pack with highest overlap with tracked group.
      // Automatically drops riders who fall >clusterRadius behind and includes riders who join; on an even split, follows the leader.
      const clusters = computeClusters(activeEntries, radius);
      const hasTracked = state.trackedKeys.size > 0 || state.trackedNames.size > 0;
      let best = null;
      let bestScore = null;

      for (const cl of clusters) {
        const overlap = hasTracked
          ? cl.reduce((acc, m) => acc + (entryMatches(m, state.trackedKeys, state.trackedNames) ? 1 : 0), 0)
          : (cl.some((m) => m.isFocal) ? 1 : 0);
        if (overlap <= 0) continue;
        const sc = [
          overlap,
          cl.length,
          clusterLeaderScore(cl),
          cl.some((m) => m.isFocal) ? 1 : 0,
          scoreDistToPrev(cl),
        ];
        if (!bestScore || compareClusterScores(sc, bestScore) > 0) {
          bestScore = sc;
          best = cl;
        }
      }

      if (best && best.length) {
        selected = best;
        // Don't shrink/wipe trackedKeys during the brief settle window while newly switched teammates' LOD wakes up
        const settling = (Date.now() - state.activatedAt) < 800 && hasCulledTarget;
        if (updateTracked && !settling) {
          const nextKeys = new Set();
          const nextNames = new Set();
          for (const m of best) {
            if (m.key) nextKeys.add(m.key);
            for (const n of m.names) {
              if (n !== '__me__') nextNames.add(n);
            }
          }
          if (nextKeys.size) state.trackedKeys = nextKeys;
          if (nextNames.size) state.trackedNames = nextNames;
        }
      }
    }

    if (!selected.length) {
      // Group is outside focalRider's current draw distance -> find a culled candidate to switch focalRider to
      const culledMatches = entries.filter((e) => entryMatches(e, keyRef, nameRef));
      if (culledMatches.length) {
        return {
          waitingForFocal: true,
          focalCandidate: culledMatches[Math.floor(culledMatches.length / 2)],
          focalPos: focalEntry ? focalEntry.pos : null,
          center: null,
          spread: 0,
          count: 0,
          selected: [],
        };
      }
      return null;
    }

    const center = meanPos(selected);
    let maxR = 0;
    for (const m of selected) {
      const d = Math.hypot(m.pos.x - center.x, m.pos.y - center.y, m.pos.z - center.z);
      if (d > maxR) maxR = d;
    }

    const focalInSelected = selected.some((m) => m.isFocal);
    const idealFocal = focalInSelected ? focalEntry : pickIdealFocal(selected, center);

    return {
      waitingForFocal: false,
      focalPos: focalEntry ? focalEntry.pos : null,
      focalInSelected,
      idealFocal,
      routeRider: idealFocal?.r,
      selected,
      center,
      spread: maxR,
      count: selected.length,
    };
  }

  // ---- Switching focalRider into the spectated group ----
  function isSpectateMode(rc) {
    try {
      const loc = window.location;
      const p = String((loc && loc.pathname) || '');
      const s = String((loc && loc.search) || '');
      if (p.startsWith('/spectate')) return true;
      if (/[?&]spectate=/.test(s)) return true;
    } catch {}
    return !!(rc && (!rc.ego || (rc.focalRider && rc.focalRider !== rc.ego)));
  }

  function extractRowName(row) {
    if (!row || (row.classList && row.classList.contains('is-group'))) return '';
    const nameEl = row.querySelector ? row.querySelector('.rider-name-btn, .rider-name') : null;
    const nm = normName(nameEl ? nameEl.textContent : '');
    if (nm) return nm;
    if (row.classList && row.classList.contains('is-me')) return '__me__';
    return '';
  }

  function findDomRowByNames(nameSetOrArr) {
    const wanted = nameSetOrArr instanceof Set ? nameSetOrArr : new Set(nameSetOrArr || []);
    if (!wanted.size) return null;
    const rows = document.querySelectorAll('.hud-zone.zone-people .rider:not(.is-group), .riders-main .rider:not(.is-group), .rider:not(.is-group)');
    const matched = [];
    for (const row of rows) {
      const rn = extractRowName(row);
      if (rn && wanted.has(rn)) matched.push(row);
    }
    if (!matched.length) return null;
    return matched[Math.floor(matched.length / 2)];
  }

  function triggerDomRowClick(row) {
    if (!row) return false;
    const isGroupHdr = row.classList && row.classList.contains('is-group');
    const target = isGroupHdr
      ? row
      : ((row.querySelector && (
          row.querySelector('.rider-name-btn') ||
          row.querySelector('button') ||
          row.querySelector('a, [role="button"]') ||
          row.querySelector('.rider-name')
        )) || row);
    try {
      if (typeof target.click === 'function') {
        target.click();
        return true;
      }
    } catch {}
    try {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    } catch {}
    return false;
  }

  function tryDirectFocalSetter(rc, targetRider) {
    if (!rc || !targetRider) return false;
    // In Biketerra's RiderController, setFocalRider(athleteId) expects the numeric/string athleteId (NOT the rider object).
    const athleteId = targetRider.sim && (targetRider.sim.athleteId != null ? targetRider.sim.athleteId : targetRider.sim.id);
    if (typeof rc.setFocalRider === 'function' && athleteId != null) {
      try {
        rc.setFocalRider(athleteId);
        if (rc.focalRider && (rc.focalRider === targetRider || (rc.focalRider.sim && rc.focalRider.sim.athleteId == athleteId))) {
          wakeGroupRiders(rc);
          log('switched focalRider via rc.setFocalRider(' + athleteId + ')');
          return true;
        }
      } catch {}
    }
    return false;
  }

  function canWriteFocalProperty(rc) {
    if (!rc) return false;
    const own = Object.getOwnPropertyDescriptor(rc, 'focalRider');
    if (own) return !!(own.writable || own.set);
    const proto = Object.getPrototypeOf(rc);
    const pd = proto && Object.getOwnPropertyDescriptor(proto, 'focalRider');
    if (pd) return !!(pd.writable || pd.set);
    return true;
  }

  function ensureFocalInGroup(rc, targetMember, forceImmediate) {
    if (!state.active || !rc) return;
    const now = Date.now();
    const targetKey = (targetMember && targetMember.key) || '__dom__';

    if (!forceImmediate && now - state.lastFocalAttemptAt < 250) {
      return;
    }
    state.lastFocalAttemptAt = now;
    state.lastFocalTargetKey = targetKey;

    if (targetMember && rc.focalRider === targetMember.r) {
      state.preferredRow = null;
      wakeGroupRiders(rc);
      return;
    }

    // 1) Prefer clicking Biketerra's .rider-name-btn in the DOM so Svelte stores (Qr/ut) & #_e() teleport stay in sync
    const domRow =
      (targetMember && findDomRowByNames(targetMember.names)) ||
      state.preferredRow ||
      findDomRowByNames(state.trackedNames.size ? state.trackedNames : state.seedNames);
    if (domRow) {
      const domAttemptAgo = now - state.lastFocalDomAttemptAt;
      state.lastFocalDomAttemptAt = now;
      triggerDomRowClick(domRow);
      state.preferredRow = null;
      wakeGroupRiders(rc);
      if (targetMember && rc.focalRider === targetMember.r) {
        log('switched focalRider via DOM click ->', riderDisplayName(targetMember.r));
        return;
      }
      // Give Biketerra 1 tick after a fresh DOM click to process Svelte store -> #se() before falling back
      if (forceImmediate && domAttemptAgo > 250) {
        return;
      }
    }

    // 2) Fallback: call rc.setFocalRider(athleteId) (never pass the rider object or Biketerra clears focalRider!)
    if (targetMember && isSpectateMode(rc) && tryDirectFocalSetter(rc, targetMember.r)) {
      return;
    }

    // 3) Last-resort fallback for environments without setFocalRider
    if (targetMember && typeof rc.setFocalRider !== 'function' && isSpectateMode(rc) && canWriteFocalProperty(rc)) {
      try {
        rc.focalRider = targetMember.r;
        wakeGroupRiders(rc);
        log('assigned rc.focalRider directly ->', riderDisplayName(targetMember.r));
      } catch {}
    }
  }

  // ---- DOM Group header detection (Ctrl+Click) ----
  function findPeopleRoot(el) {
    if (!el || typeof el.closest !== 'function') return null;
    const ridersMain = el.closest('.riders-main');
    if (ridersMain) return ridersMain;
    const zone = el.closest('.hud-zone.zone-people');
    if (!zone) return null;
    if (zone.querySelector('.riders-main')) return null;
    return zone;
  }

  function collectGroupSiblingRows(groupHdr) {
    const rows = [];
    let cur = groupHdr && groupHdr.nextElementSibling;
    while (cur && cur.classList && cur.classList.contains('rider') && !cur.classList.contains('is-group')) {
      rows.push(cur);
      cur = cur.nextElementSibling;
    }
    return rows;
  }

  // Supports Biketerra's native `.rider.is-group` headers (with sibling `.rider.grouped-rider` rows when expanded),
  // plus generic nested/flat group wrappers as fallback.
  function findGroupFromTarget(target) {
    const root = findPeopleRoot(target);
    if (!root) return null;

    // Native Biketerra group header has class `.rider.is-group`
    const groupHdr = target.closest('.rider.is-group');
    if (groupHdr && root.contains(groupHdr)) {
      const nameEl = groupHdr.querySelector ? groupHdr.querySelector('.group-name, .rider-name') : null;
      const label = (nameEl ? nameEl.textContent : groupHdr.textContent || '').trim();
      const rows = collectGroupSiblingRows(groupHdr);
      return { headerEl: groupHdr, rows, needsExpand: rows.length === 0, label };
    }

    if (target.closest('.rider')) return null;

    let node = target;
    while (node && node !== root && node.parentElement) {
      if (node.querySelector && node.querySelector('.rider')) {
        if (!node.classList.contains('riders-main') && !node.classList.contains('zone-people') && !node.querySelector('.riders-main')) {
          const rows = [...node.querySelectorAll('.rider:not(.is-group)')];
          if (rows.length >= 1) {
            return { headerEl: target.closest('button, [role="button"], div, span, header') || node, rows, needsExpand: false, label: (node.firstElementChild?.textContent || '').trim() };
          }
        }
        break;
      }
      const parent = node.parentElement;
      const childRiders = [...parent.children].filter((c) => c.classList && c.classList.contains('rider') && !c.classList.contains('is-group'));
      if (childRiders.length > 0) {
        const sibs = [];
        let cur = node.nextElementSibling;
        while (cur && cur.classList && cur.classList.contains('rider') && !cur.classList.contains('is-group')) {
          sibs.push(cur);
          cur = cur.nextElementSibling;
        }
        if (sibs.length > 0) {
          return { headerEl: node, rows: sibs, needsExpand: false, label: (node.textContent || '').trim() };
        }
        if (!parent.classList.contains('riders-main') && !parent.classList.contains('zone-people')) {
          return { headerEl: node, rows: [...parent.querySelectorAll('.rider:not(.is-group)')], needsExpand: false, label: (node.textContent || '').trim() };
        }
      }
      node = parent;
    }
    return null;
  }

  function markDetectedHeaders() {
    document.querySelectorAll('[data-gs-group-header]').forEach((el) => el.removeAttribute('data-gs-group-header'));
    const root =
      document.querySelector('.hud-zone.zone-people .riders-main') ||
      document.querySelector('.riders-main') ||
      document.querySelector('.hud-zone.zone-people');
    if (!root) return;
    const seen = new Set();
    for (const gh of root.querySelectorAll('.rider.is-group')) {
      seen.add(gh);
      gh.setAttribute('data-gs-group-header', '1');
      if (!gh.title) gh.title = 'Ctrl+Click to spectate this group center';
    }
    const rows = [...root.querySelectorAll('.rider:not(.is-group)')];
    if (!rows.length) return;
    for (const row of rows) {
      const prev = row.previousElementSibling;
      if (prev && !prev.classList.contains('rider') && !seen.has(prev)) {
        seen.add(prev);
        prev.setAttribute('data-gs-group-header', '1');
        if (!prev.title) prev.title = 'Ctrl+Click to spectate this group center';
      }
      const parent = row.parentElement;
      if (parent && parent !== root && !parent.classList.contains('riders-main') && !parent.classList.contains('zone-people')) {
        const hdr = parent.firstElementChild;
        if (hdr && !hdr.classList.contains('rider') && !seen.has(hdr)) {
          seen.add(hdr);
          hdr.setAttribute('data-gs-group-header', '1');
          if (!hdr.title) hdr.title = 'Ctrl+Click to spectate this group center';
        }
      }
    }
  }

  function resetAllCameraMotion() {
    state.drone = null;
    state.smoothCenter = null;
    state.smoothOffset = { x: 0, y: 0, z: 0 };
    state.smoothBack = 0;
    state.trackOffset = { x: 0, y: 0, z: 0 };
    state.trackBack = 0;
    state.trackVel = { x: 0, y: 0, z: 0, back: 0 };
    state.slideCarry = { x: 0, y: 0, z: 0, back: 0 };
    state.slideVel = { x: 0, y: 0, z: 0, back: 0 };
    state.lastGroupSig = null;
    state.membershipBlend = 0;
    state.lastFocalPos = null;
    state.lastFocalRider = null;
    state.lastFrameAt = 0;
  }

  function resetCameraMotionIfIdle() {
    if (!state.active && !state.exiting) {
      resetAllCameraMotion();
    } else {
      // Mid-flight switch (e.g. pack <-> focal, or reactivating mid-exit): trigger a smooth slide
      state.lastGroupSig = null;
    }
  }

  function activateGroup({ label, names, keys, clickRow, skipInitialClick }) {
    resetCameraMotionIfIdle();
    state.active = true;
    state.exiting = false;
    state.anchorMode = 'pack';
    state.label = label || `${names.length} riders`;
    state.activatedAt = Date.now();
    state.seedNames = new Set((names || []).filter(Boolean));
    state.seedKeys = new Set((keys || []).filter(Boolean));
    state.trackedNames = new Set((names || []).filter(Boolean));
    state.trackedKeys = new Set((keys || []).filter(Boolean));
    state.preferredRow = clickRow || findDomRowByNames(state.seedNames);
    state.lastFocalAttemptAt = 0;
    state.lastFocalDomAttemptAt = 0;
    state.lastFocalTargetKey = null;

    const app = window.btApp;
    const rc = app && app.riderController;
    if (rc) {
      wakeGroupRiders(rc);
      if (!skipInitialClick) {
        const grp = resolveTargetGroup(rc, { updateTracked: false });
        if (grp && grp.waitingForFocal && grp.focalCandidate) {
          ensureFocalInGroup(rc, grp.focalCandidate, true);
        } else if (grp && !grp.focalInSelected && grp.idealFocal) {
          ensureFocalInGroup(rc, grp.idealFocal, true);
        } else if (!grp) {
          const focalNames = rc.focalRider ? riderNamesOf(rc.focalRider, true, rc) : [];
          const focalInGroup = focalNames.some((n) => state.seedNames.has(n));
          if (!focalInGroup) {
            ensureFocalInGroup(rc, null, true);
          }
        }
      }
      state.focalLabel = rc.focalRider ? riderDisplayName(rc.focalRider) : '';
    }
    syncUi();
    log('activated group spectate:', state.label, [...state.seedNames]);
  }

  function isFocalEgo(rc) {
    return !!(rc && rc.ego && (!rc.focalRider || rc.focalRider === rc.ego));
  }

  function activateFocalGroup() {
    resetCameraMotionIfIdle();
    state.active = true;
    state.exiting = false;
    state.anchorMode = 'focal';
    state.activatedAt = Date.now();
    state.seedNames = new Set();
    state.seedKeys = new Set();
    state.trackedNames = new Set();
    state.trackedKeys = new Set();
    state.preferredRow = null;
    state.lastFocalAttemptAt = 0;
    state.lastFocalDomAttemptAt = 0;
    state.lastFocalTargetKey = null;
    document.querySelectorAll('.gs-group-active-hdr').forEach((el) => el.classList.remove('gs-group-active-hdr'));

    const app = window.btApp;
    const rc = app && app.riderController;
    state.label = isFocalEgo(rc) ? 'My Group' : 'Focal Group';
    if (rc) {
      wakeGroupRiders(rc);
      const grp = resolveTargetGroup(rc, { updateTracked: true });
      if (grp) {
        state.lastMemberCount = grp.count;
        state.lastSpread = grp.spread;
      }
      const focal = rc.focalRider || rc.ego;
      state.focalLabel = focal ? riderDisplayName(focal) : '';
    }
    syncUi();
    log('activated focal-anchored group view:', state.focalLabel || state.label);
  }

  function toggleFocalGroup() {
    if (state.active && state.anchorMode === 'focal') {
      stopGroupSpectate();
    } else {
      activateFocalGroup();
    }
  }

  function stopGroupSpectate() {
    const dispX = state.smoothOffset.x;
    const dispY = state.smoothOffset.y;
    const dispZ = state.smoothOffset.z;
    const dispBack = state.smoothBack;
    const hasOffset = Math.hypot(dispX, dispY, dispZ) > 0.03 || Math.abs(dispBack) > 0.03 || !!state.drone;
    const slideT = slideSmoothTime(S.slideDuration);
    state.active = false;
    state.exiting = hasOffset && slideT > 0.001;
    state.anchorMode = 'pack';
    state.preferredRow = null;
    state.lastGroupSig = null;
    if (state.exiting) {
      state.trackOffset = { x: 0, y: 0, z: 0 };
      state.trackBack = 0;
      state.trackVel = { x: 0, y: 0, z: 0, back: 0 };
      state.slideCarry = { x: dispX, y: dispY, z: dispZ, back: dispBack };
    } else {
      resetAllCameraMotion();
    }
    state.lastMemberCount = 0;
    state.lastSpread = 0;
    state.focalLabel = '';
    document.querySelectorAll('.gs-group-active-hdr').forEach((el) => el.classList.remove('gs-group-active-hdr'));
    syncUi();
    log('stopped group spectate');
  }

  function finishActivationFromHeader(headerEl, rows, label, skipInitialClick) {
    const names = rows.map(extractRowName).filter(Boolean);
    if (!names.length) return false;
    const midRow = rows[Math.floor(rows.length / 2)];
    document.querySelectorAll('.gs-group-active-hdr').forEach((el) => el.classList.remove('gs-group-active-hdr'));
    if (headerEl) headerEl.classList.add('gs-group-active-hdr');
    activateGroup({
      label: label ? label.slice(0, 28) : `${names.length} riders`,
      names,
      clickRow: midRow,
      skipInitialClick: !!skipInitialClick,
    });
    return true;
  }

  const onCaptureClick = (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    const grp = findGroupFromTarget(e.target);
    if (!grp) return;
    e.preventDefault();
    e.stopPropagation();

    if (grp.rows.length > 0) {
      finishActivationFromHeader(grp.headerEl, grp.rows, grp.label, false);
      return;
    }

    // Collapsed Biketerra `.rider.is-group` (▸): native click expands it AND calls onSpectateGroup -> spectates riders[0].
    // Poll briefly for the expanded rows instead of hard-waiting, and avoid triggering a redundant second focal switch.
    if (grp.needsExpand && grp.headerEl) {
      const wantedLabel = grp.label;
      triggerDomRowClick(grp.headerEl);
      let tries = 0;
      const pollExpanded = () => {
        if (cleanedUp) return;
        let hdr = grp.headerEl;
        if (!hdr || !hdr.isConnected) {
          hdr = [...document.querySelectorAll('.riders-main .rider.is-group, .hud-zone.zone-people .rider.is-group')]
            .find((el) => ((el.querySelector('.group-name, .rider-name')?.textContent || el.textContent || '').trim() === wantedLabel)) || null;
        }
        const expandedRows = hdr ? collectGroupSiblingRows(hdr) : [];
        if (expandedRows.length) {
          finishActivationFromHeader(hdr, expandedRows, wantedLabel, true);
          return;
        }
        if (++tries < 8) setTimeout(pollExpanded, 25);
      };
      setTimeout(pollExpanded, 16);
    }
  };
  document.addEventListener('click', onCaptureClick, true);

  const onKeyDown = (e) => {
    if (e.key === 'Control' || e.key === 'Meta') {
      document.body.classList.add('gs-ctrl-held');
      markDetectedHeaders();
    } else if (e.code === 'F8' && !e.repeat && flightLog.size) {
      saveFlightLog();
    } else if (e.key === 'Escape') {
      if (state.active) {
        stopGroupSpectate();
      } else if (panel.classList.contains('open')) {
        setPanelOpen(false);
      }
    }
  };
  const onKeyUp = (e) => {
    if (e.key === 'Control' || e.key === 'Meta') {
      document.body.classList.remove('gs-ctrl-held');
    }
  };
  const onBlur = () => document.body.classList.remove('gs-ctrl-held');
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', onBlur);

  // ---- Camera override via btApp.camera.update (single call per frame; syncs 3D, tiles, and 2D nameplates) ----
  let hookedCam = null;
  let prevCamUpdate = null;
  // Game clock: the game advances riders with its own frame dt
  // (riderController.update, sub-stepped). Flying the drone on that same
  // clock keeps rider and camera in lock-step; wall-clock time drifts from
  // it by up to a frame, which made the rider jump on screen.
  let hookedRc = null;
  let prevRcUpdate = null;
  let wrappedRcUpdate = null;
  let gameDtAcc = 0;
  let gameDtAt = 0;
  let wrappedCamUpdate = null;
  let hookedEng = null;
  let prevRender = null;
  let wrappedRender = null;
  let inEngineRender = false;
  let camShiftedThisFrame = false;
  let cleanedUp = false;
  let featureApp = null;

  function nowMs() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
  }

  function trackSmoothTime(smoothingVal) {
    const a = clamp(smoothingVal, 0.02, 1.0);
    if (a >= 0.99) return 0; // 1.00 = locked/instant steady tracking (zero lag)
    return Math.min(1.0, Math.max(0.015, 0.045 / Math.pow(a, 0.78) - 0.045));
  }

  function slideSmoothTime(slideDurSec) {
    const d = clamp(slideDurSec, 0, 4.0);
    if (d <= 0.01) return 0; // 0.0s = instant transitions
    // Critically-damped spring reaches ~95% at ~2.37 * smoothTime -> 0.42 * d settles in ~d seconds
    return d * 0.42;
  }

  function groupMemberSignature(grp) {
    if (!grp) return '';
    // Soft membership already fades riders in/out continuously.
    if (grp.soft) return `${S.framingMode}:soft`;
    if (Array.isArray(grp.selected) && grp.selected.length) {
      const ids = grp.selected.map((m, idx) => m.key || (m.r ? String(riderIdOf(m.r) || idx) : String(idx)));
      ids.sort();
      return `${S.framingMode}:${ids.join('|')}`;
    }
    return `${S.framingMode}:n:${grp.count || 0}`;
  }

  // Analytical critically-damped spring (C1 continuous velocity, zero overshoot, framerate-independent)
  function smoothDampScalar(current, target, vel, key, smoothTime, dt) {
    if (smoothTime <= 0.001) {
      vel[key] = 0;
      return target;
    }
    const omega = 2 / smoothTime;
    const x = omega * dt;
    const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
    const change = current - target;
    const temp = (vel[key] + omega * change) * dt;
    vel[key] = (vel[key] - omega * temp) * exp;
    return target + (change + temp) * exp;
  }

  function computeFrameDt(overrideDt) {
    if (typeof overrideDt === 'number' && Number.isFinite(overrideDt) && overrideDt > 0) {
      return Math.min(0.1, Math.max(0.001, overrideDt));
    }
    const now = nowMs();
    let dt = state.lastFrameAt > 0 ? (now - state.lastFrameAt) / 1000 : (1 / 60);
    state.lastFrameAt = now;
    // Prefer the game's own dt (what the riders actually moved by) while the
    // riderController hook is live and fed recently.
    if (hookedRc && gameDtAt > 0 && now - gameDtAt < 500) {
      dt = gameDtAcc > 0 ? gameDtAcc : 0.001;
      state.frameClock = 'game';
    } else {
      state.frameClock = 'wall';
    }
    gameDtAcc = 0;
    // Real time since the last frame (a hitch can be several hundred ms).
    // Anything that measures speed must divide by this, not the capped dt.
    state.frameElapsed = Math.min(0.5, Math.max(0.001, dt));
    return Math.min(0.1, Math.max(0.001, dt));
  }

  function soloDroneEnabled() {
    return !state.active && !state.exiting && S.soloDrone === true;
  }

  function focalOutlineEnabled() {
    return S.focalRiderOutline === true && (state.active || soloDroneEnabled());
  }

  function soloDroneGroup(rc) {
    const rider = rc?.focalRider || rc?.ego;
    const pos = rider?.sim ? liveMidPosition(rider.sim) : null;
    if (!pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) return null;
    return { solo: true, center: pos, focalPos: pos, routeRider: rider,
      count: 1, spread: 0, selected: [] };
  }

  function cameraTrackingActive() {
    return state.active || state.exiting || soloDroneEnabled() || !!state.drone;
  }

  // ---- Soft group membership (camera framing only) ----
  // The tracked group itself stays discrete (single-linkage clusters). For the
  // camera, each rider instead gets a weight that fades in and out:
  //  - from their gap to the group, looked ahead by how fast that gap changes,
  //    so a rider losing ground starts fading before the radius and a rider
  //    bridging across fades in early;
  //  - riders passing (or being passed) at a large speed difference never count;
  //  - weights ease over ~1.2 s, and framing uses them (weighted centre, spread
  //    and screen fit), so riders joining/leaving no longer make the camera jump.
  const SOFT_GROUP = {
    fullIn: 0.8, gone: 1.1,    // x clusterRadius: weight 1 below, 0 above
    lookahead: 1.5,           // s of gap change counted ahead
    passFrom: 2.5, passTo: 4, // m/s speed difference: fade, then ignore
    ease: 1.2,                // s weight easing
  };
  function smoothstep(a, b, x) {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  }
  function softenGroup(rc, grp) {
    const soft = state.softGroup ??= { riders: new Map(), stamp: 0, activatedAt: null };
    const stamp = nowMs();
    // Real elapsed time (a hitch must not read as a fast gap change).
    const dt = soft.stamp ? clamp((stamp - soft.stamp) / 1000, 0.001, 0.5) : 1 / 60;
    soft.stamp = stamp;
    const restart = soft.activatedAt !== state.activatedAt;
    if (restart) { soft.riders.clear(); soft.activatedAt = state.activatedAt; }

    const radius = clamp(S.clusterRadius, 3, 200);
    const core = grp.selected.filter((m) => !m.culled || m.isFocal);
    if (!core.length) return grp;
    const pathId = (core.find((m) => m.isFocal) || core[0]).pathId;
    const reach2 = (radius * 2) ** 2;
    const dist = (a, b) => Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y, a.pos.z - b.pos.z);
    // Core members plus anyone on the same path within 2x radius of one.
    const candidates = [...core];
    for (const e of allBtRiders(rc)) {
      if (e.culled || e.pathId !== pathId || candidates.some((c) => c.r === e.r)) continue;
      if (core.some((m) => (m.pos.x - e.pos.x) ** 2 + (m.pos.y - e.pos.y) ** 2 + (m.pos.z - e.pos.z) ** 2 <= reach2)) {
        candidates.push(e);
      }
    }
    // Group speed seen by a rider = mean speed of the *other* core riders, so a
    // passer doesn't drag the reference toward itself.
    const coreSpeed = core.map((m) => ({ r: m.r, v: +m.r.sim?.speed })).filter((m) => Number.isFinite(m.v));
    const groupSpeedFor = (r) => {
      let sum = 0, n = 0;
      for (const m of coreSpeed) if (m.r !== r) { sum += m.v; n++; }
      return n ? sum / n : null;
    };
    const blend = (tau) => 1 - Math.exp(-dt / tau);

    const seen = new Set();
    let sw = 0, sx = 0, sy = 0, sz = 0;
    const weighted = [];
    for (const e of candidates) {
      seen.add(e.r);
      let st = soft.riders.get(e.r);
      if (!st) { st = { w: restart ? null : 0, rate: 0, rel: null, gap: null }; soft.riders.set(e.r, st); }
      let raw = 1;
      if (!e.isFocal) {
        let gap = Infinity;
        for (const m of core) if (m.r !== e.r) gap = Math.min(gap, dist(e, m));
        if (!Number.isFinite(gap)) gap = 0;
        if (st.gap !== null) st.rate += (clamp((gap - st.gap) / dt, -15, 15) - st.rate) * blend(0.6);
        st.gap = gap;
        const speed = +e.r.sim?.speed, ref = groupSpeedFor(e.r);
        if (Number.isFinite(speed) && ref !== null) {
          const rel = speed - ref;
          st.rel = st.rel === null ? rel : st.rel + (rel - st.rel) * blend(0.8);
        }
        const ahead = Math.max(0, gap + clamp(st.rate, -6, 6) * SOFT_GROUP.lookahead);
        raw = (1 - smoothstep(SOFT_GROUP.fullIn * radius, SOFT_GROUP.gone * radius, ahead)) *
          (1 - smoothstep(SOFT_GROUP.passFrom, SOFT_GROUP.passTo, Math.abs(st.rel ?? 0)));
      }
      st.w = st.w === null ? raw : st.w + (raw - st.w) * blend(SOFT_GROUP.ease);
      if (st.w > 0.001) {
        sw += st.w; sx += e.pos.x * st.w; sy += e.pos.y * st.w; sz += e.pos.z * st.w;
        weighted.push({ e, w: st.w });
      }
    }
    for (const r of soft.riders.keys()) if (!seen.has(r)) soft.riders.delete(r);
    if (sw < 1e-3) return grp;

    const center = { x: sx / sw, y: sy / sw, z: sz / sw };
    let spread = 0;
    const framing = [];
    for (const { e, w } of weighted) {
      spread = Math.max(spread, w * Math.hypot(e.pos.x - center.x, e.pos.y - center.y, e.pos.z - center.z));
      // A fading rider is pulled toward the centre in proportion to its weight,
      // so the screen fit shrinks/grows continuously.
      if (w > 0.02) {
        framing.push({ ...e, w, pos: {
          x: center.x + (e.pos.x - center.x) * w,
          y: center.y + (e.pos.y - center.y) * w,
          z: center.z + (e.pos.z - center.z) * w,
        } });
      }
    }
    return { ...grp, center, spread, framing, softCount: sw, soft: true };
  }

  function resolveCameraGroup() {
    const rc = window.btApp?.riderController;
    if (!state.active) return soloDroneEnabled() ? (soloDroneGroup(rc) ?? undefined) : null;
    if (!rc) return undefined;
    let group;
    try {
      group = resolveTargetGroup(rc, { updateTracked: true });
    } catch {
      return undefined;
    }
    const candidate = group?.waitingForFocal ? group.focalCandidate :
      group?.focalInSelected ? null : group?.idealFocal;
    if (candidate) setTimeout(() => { try { ensureFocalInGroup(rc, candidate, false); } catch {} }, 0);
    if (!group?.center || !group?.focalPos) return undefined;
    try {
      return group.waitingForFocal ? group : softenGroup(rc, group);
    } catch (e) {
      return group;
    }
  }

  function computeShiftedWorldPos(origWp, bx, by, bz, grp, overrideDt, screenFraming) {
    const dt = computeFrameDt(overrideDt);
    const slideT = slideSmoothTime(S.slideDuration);

    // Smoothly slide back to single-rider framing after stopGroupSpectate()
    if (!grp) {
      state.slideCarry.x = smoothDampScalar(state.slideCarry.x, 0, state.slideVel, 'x', slideT, dt);
      state.slideCarry.y = smoothDampScalar(state.slideCarry.y, 0, state.slideVel, 'y', slideT, dt);
      state.slideCarry.z = smoothDampScalar(state.slideCarry.z, 0, state.slideVel, 'z', slideT, dt);
      state.slideCarry.back = smoothDampScalar(state.slideCarry.back, 0, state.slideVel, 'back', slideT, dt);

      state.smoothOffset.x = state.slideCarry.x;
      state.smoothOffset.y = state.slideCarry.y;
      state.smoothOffset.z = state.slideCarry.z;
      state.smoothBack = Math.max(0, state.slideCarry.back);

      const rem = Math.hypot(state.slideCarry.x, state.slideCarry.y, state.slideCarry.z);
      if (rem < 0.03 && Math.abs(state.slideCarry.back) < 0.03 && !state.drone) {
        state.exiting = false;
        resetAllCameraMotion();
        return origWp;
      }

      const back = state.smoothBack;
      return {
        x: origWp.x + state.smoothOffset.x + bx * back,
        y: origWp.y + state.smoothOffset.y + by * back,
        z: origWp.z + state.smoothOffset.z + bz * back,
      };
    }

    const trackT = trackSmoothTime(S.smoothing);
    state.lastMemberCount = grp.count;
    state.lastSpread = grp.spread;
    const rc = window.btApp && window.btApp.riderController;
    const focal = rc && (rc.focalRider || rc.ego);
    state.focalLabel = focal ? riderDisplayName(focal) : '';

    const targetOffX = grp.center.x - grp.focalPos.x;
    const droneGroup = !grp.solo && S.cameraBehavior === 'drone';
    const elevationOffset = grp.center.y - grp.focalPos.y;
    const targetOffY = droneGroup ? clamp(elevationOffset, -0.35, 0.6) : elevationOffset;
    const targetOffZ = grp.center.z - grp.focalPos.z;
    // Auto framing reacts to pack width, independent of which rider is ahead.
    let spread = grp.spread;
    if (droneGroup && (grp.framing ?? grp.selected)?.length) {
      spread = 0;
      for (const rider of grp.framing ?? grp.selected) {
        spread = Math.max(spread, Math.hypot(rider.pos.x - grp.center.x, rider.pos.z - grp.center.z));
      }
    }
    const factor = clamp(S.pullBackFactor, 0.2, 5.0);
    const targetBack = S.framingMode === 'auto' && !screenFraming
      ? Math.max(0, droneGroup ? (spread - 3) * factor : spread * factor - 1.2)
      : 0;

    let prevDispX = state.smoothOffset.x;
    let prevDispY = state.smoothOffset.y;
    let prevDispZ = state.smoothOffset.z;
    let prevDispBack = state.smoothBack;
    let teleported = false;
    let focalSwapped = false;

    // Compensate when focalRider switches so the camera stays world-continuous
    // (or snap cleanly when teleporting to a distant group > 120m away).
    if (state.lastFocalPos) {
      const fdx = grp.focalPos.x - state.lastFocalPos.x;
      const fdy = grp.focalPos.y - state.lastFocalPos.y;
      const fdz = grp.focalPos.z - state.lastFocalPos.z;
      const focalJump = Math.hypot(fdx, fdy, fdz);
      const riderSwapped = !!(focal && state.lastFocalRider && focal !== state.lastFocalRider);
      if (focalJump > 120) {
        teleported = true;
        resetAllCameraMotion();
        prevDispX = 0; prevDispY = 0; prevDispZ = 0; prevDispBack = 0;
      } else if (riderSwapped || (!focal && focalJump > 4)) {
        focalSwapped = true;
        prevDispX -= fdx;
        prevDispY -= fdy;
        prevDispZ -= fdz;
      }
    }
    state.lastFocalPos = { x: grp.focalPos.x, y: grp.focalPos.y, z: grp.focalPos.z };
    state.lastFocalRider = focal || null;

    const sig = groupMemberSignature(grp);
    const membershipChanged = sig !== state.lastGroupSig;
    const packChanged = droneGroup && membershipChanged && state.lastGroupSig != null && !focalSwapped;
    state.lastGroupSig = sig;
    state.membershipBlend = packChanged ? 1 : (state.membershipBlend ?? 0) * Math.exp(-dt / 0.65);

    if (teleported) {
      state.trackOffset = { x: targetOffX, y: targetOffY, z: targetOffZ };
      state.trackBack = targetBack;
      state.trackVel = { x: 0, y: 0, z: 0, back: 0 };
      state.slideCarry = { x: 0, y: 0, z: 0, back: 0 };
      state.slideVel = { x: 0, y: 0, z: 0, back: 0 };
    } else if ((membershipChanged && !packChanged) || focalSwapped) {
      // Activation, rider join/leave, group switch, or focal swap:
      // snap tracked baseline to the new group target and glide the visual delta via slideCarry.
      state.trackOffset.x = targetOffX;
      state.trackOffset.y = targetOffY;
      state.trackOffset.z = targetOffZ;
      state.trackBack = targetBack;
      state.trackVel = { x: 0, y: 0, z: 0, back: 0 };
      if (slideT > 0.001) {
        state.slideCarry.x = prevDispX - targetOffX;
        state.slideCarry.y = prevDispY - targetOffY;
        state.slideCarry.z = prevDispZ - targetOffZ;
        state.slideCarry.back = prevDispBack - targetBack;
      } else {
        state.slideCarry = { x: 0, y: 0, z: 0, back: 0 };
        state.slideVel = { x: 0, y: 0, z: 0, back: 0 };
      }
    } else {
      // Keep the tracking spring continuous when riders cross the radius.
      const settle = trackT + state.membershipBlend * Math.max(0, 0.75 - trackT);
      state.trackOffset.x = smoothDampScalar(state.trackOffset.x, targetOffX, state.trackVel, 'x', settle, dt);
      state.trackOffset.y = smoothDampScalar(state.trackOffset.y, targetOffY, state.trackVel, 'y', settle, dt);
      state.trackOffset.z = smoothDampScalar(state.trackOffset.z, targetOffZ, state.trackVel, 'z', settle, dt);
      state.trackBack = smoothDampScalar(state.trackBack, targetBack, state.trackVel, 'back', settle, dt);
    }

    // Smoothly decay any transition slideCarry toward 0 over S.slideDuration
    if (
      Math.abs(state.slideCarry.x) > 1e-4 ||
      Math.abs(state.slideCarry.y) > 1e-4 ||
      Math.abs(state.slideCarry.z) > 1e-4 ||
      Math.abs(state.slideCarry.back) > 1e-4 ||
      Math.abs(state.slideVel.x) > 1e-4 ||
      Math.abs(state.slideVel.y) > 1e-4 ||
      Math.abs(state.slideVel.z) > 1e-4 ||
      Math.abs(state.slideVel.back) > 1e-4
    ) {
      state.slideCarry.x = smoothDampScalar(state.slideCarry.x, 0, state.slideVel, 'x', slideT, dt);
      state.slideCarry.y = smoothDampScalar(state.slideCarry.y, 0, state.slideVel, 'y', slideT, dt);
      state.slideCarry.z = smoothDampScalar(state.slideCarry.z, 0, state.slideVel, 'z', slideT, dt);
      state.slideCarry.back = smoothDampScalar(state.slideCarry.back, 0, state.slideVel, 'back', slideT, dt);
    }

    state.smoothOffset.x = state.trackOffset.x + state.slideCarry.x;
    state.smoothOffset.y = state.trackOffset.y + state.slideCarry.y;
    state.smoothOffset.z = state.trackOffset.z + state.slideCarry.z;
    state.smoothBack = Math.max(0, state.trackBack + state.slideCarry.back);

    state.smoothCenter = {
      x: grp.focalPos.x + state.smoothOffset.x,
      y: grp.focalPos.y + state.smoothOffset.y,
      z: grp.focalPos.z + state.smoothOffset.z,
    };

    // Native framing pulls along the view axis. Drone framing widens horizontally.
    const back = state.smoothBack;
    const pulledY = origWp.y + state.smoothOffset.y + (droneGroup ? 0 : by * back);
    const safeY = back > 0 ? Math.max(pulledY, state.smoothCenter.y + 0.6) : pulledY;

    return {
      x: origWp.x + state.smoothOffset.x + bx * back,
      y: safeY,
      z: origWp.z + state.smoothOffset.z + bz * back,
    };
  }

  function updateDroneCorner(drone, focus, dt) {
    const previous = drone.lastFocus;
    drone.lastFocus = { x: focus.x, y: focus.y, z: focus.z };
    drone.hold = Math.max(0, drone.hold - dt);
    if (!previous) return;

    const dx = focus.x - previous.x;
    const dz = focus.z - previous.z;
    const distance = Math.hypot(dx, dz);
    if (distance < 0.6 * dt) return;
    const slope = clamp((focus.y - previous.y) / distance, -0.5, 0.5);
    drone.cornerSlope = (drone.cornerSlope ?? slope) +
      (slope - (drone.cornerSlope ?? slope)) * (1 - Math.exp(-dt / 0.24));
    const x = dx / distance;
    const z = dz / distance;
    const heading = drone.heading;
    if (!heading) {
      drone.heading = { x, z };
      return;
    }
    const length = Math.hypot(heading.x, heading.z);
    const dot = (heading.x * x + heading.z * z) / Math.max(length, 1e-6);
    // Compare with the last straight heading, so a series of small turns
    // also triggers the hold. Keep panning until the new heading settles.
    if (drone.cornerSlope < -0.025) drone.hold = 0;
    else if (dot < Math.cos(Math.PI / 14)) drone.hold = 0.55;
    const blend = 1 - Math.exp(-dt / 0.32);
    heading.x += (x - heading.x) * blend;
    heading.z += (z - heading.z) * blend;
  }

  const droneRoutes = new WeakMap();

  function simplifyDroneRoute(path) {
    const source = path.nodes;
    if (!Array.isArray(source) || source.length < 2) return null;
    const points = [];
    // Keep the search on route order and sample densely enough to retain
    // short bends. Never join separate paths or teleport endpoints.
    for (let i = 0; i < source.length; i++) {
      const node = source[i];
      const p = node?.p;
      const d = node?.distance;
      if (!p || !Number.isFinite(d) || ![p.x, p.y, p.z].every(Number.isFinite) ||
          (points.length && d <= points[points.length - 1].d)) continue;
      const point = { d, p, protected: !!(node.roadNode?.brunnel || node.brunnel) };
      if (i === source.length - 1 || point.protected || !points.length || d - points[points.length - 1].d >= 3) {
        points.push(point);
      }
    }
    if (path.looped && points.length && Number.isFinite(path.distance) && path.distance > points[points.length - 1].d) {
      points.push({ ...points[0], d: path.distance });
    }
    const last = points.length - 1;
    if (last < 1) return null;
    const keep = new Uint8Array(points.length);
    keep[0] = keep[last] = 1;
    const stack = [[0, last]];
    while (stack.length) {
      const [a, b] = stack.pop();
      if (b - a < 2) continue;
      const start = points[a], end = points[b];
      const dx = end.p.x - start.p.x;
      const dz = end.p.z - start.p.z;
      const d2 = dx * dx + dz * dz;
      const span = end.d - start.d;
      let worst = 1;
      let split = span > 90 ? (a + b) >> 1 : -1;
      for (let i = a + 1; span <= 90 && i < b; i++) {
        const { p, protected: protectedNode } = points[i];
        if (protectedNode) { split = i; break; }
        const t = d2 > 0 ? clamp(((p.x - start.p.x) * dx + (p.z - start.p.z) * dz) / d2, 0, 1) : 0;
        const lateral = Math.hypot(p.x - start.p.x - dx * t, p.z - start.p.z - dz * t);
        const vertical = Math.abs(p.y - (start.p.y + (end.p.y - start.p.y) * t));
        const score = Math.max(lateral / 12, vertical / 3);
        if (score > worst) { worst = score; split = i; }
      }
      // A maximum chord span and minimum progress ratio avoid skipping
      // switchbacks or tracing a long straight through an entire hill.
      if (split < 0 && d2 < (span * 0.60) ** 2) split = (a + b) >> 1;
      if (split < 0) continue;
      keep[split] = 1;
      stack.push([a, split], [split, b]);
    }
    const origin = points[0].p;
    const simplified = points.filter((_, i) => keep[i]).map(({ d, p }) => ({
      d, p, areaX: 0, areaZ: 0,
    }));
    for (let i = 1; i < simplified.length; i++) {
      const prev = simplified[i - 1], current = simplified[i];
      const halfSpan = (current.d - prev.d) / 2;
      current.areaX = prev.areaX + (prev.p.x + current.p.x - 2 * origin.x) * halfSpan;
      current.areaZ = prev.areaZ + (prev.p.z + current.p.z - 2 * origin.z) * halfSpan;
    }
    return {
      source, points, simplified, origin,
      barriers: points.filter((point, i) => i === 0 || i === last || point.protected),
    };
  }

  function droneRouteSegment(points, distance) {
    let lo = 0, hi = points.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (points[mid].d <= distance) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  function sampleDroneRoute(points, distance) {
    const lo = droneRouteSegment(points, distance);
    const hi = lo + 1;
    const a = points[lo], b = points[hi];
    const t = clamp((distance - a.d) / (b.d - a.d), 0, 1);
    return {
      x: a.p.x + (b.p.x - a.p.x) * t,
      y: a.p.y + (b.p.y - a.p.y) * t,
      z: a.p.z + (b.p.z - a.p.z) * t,
    };
  }

  function droneRouteIntegral(points, origin, distance) {
    const i = droneRouteSegment(points, distance);
    const a = points[i], b = points[i + 1];
    const span = clamp(distance - a.d, 0, b.d - a.d);
    const halfWeight = span / (2 * (b.d - a.d));
    return {
      x: a.areaX + span * (a.p.x - origin.x + (b.p.x - a.p.x) * halfWeight),
      z: a.areaZ + span * (a.p.z - origin.z + (b.p.z - a.p.z) * halfWeight),
    };
  }

  function sampleDroneFlight(route, distance) {
    const { simplified, barriers, origin } = route;
    const point = sampleDroneRoute(simplified, distance);
    const i = droneRouteSegment(barriers, distance);
    // Taper continuously near each protected boundary. Neither side of
    // the averaging window can extend past its nearest boundary.
    const softLimit = (span) => span / (1 + (span / 52) ** 8) ** (1 / 8);
    const left = distance - barriers[i].d, right = barriers[i + 1].d - distance;
    if (left <= 0 || right <= 0) return point;
    const window = softLimit(left) * softLimit(right) / 52;
    if (window < 0.01) return point;
    // Integrate the polyline exactly, so individual sample points cannot
    // introduce changes in velocity as they cross segment boundaries.
    const before = droneRouteIntegral(simplified, origin, distance - window);
    const after = droneRouteIntegral(simplified, origin, distance + window);
    return {
      x: origin.x + (after.x - before.x) / (2 * window),
      y: point.y,
      z: origin.z + (after.z - before.z) / (2 * window),
    };
  }

  function shortcutAmount(speed) {
    if (!Number.isFinite(speed)) return 1;
    // Simulation speed is in m/s. Ramp from 8 to 36 km/h.
    const t = clamp((speed * 3.6 - 8) / (36 - 8), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function paceDroneDistance(route, distance, sample) {
    const { barriers } = route;
    const segment = droneRouteSegment(barriers, distance);
    const left = distance - barriers[segment].d;
    const right = barriers[segment + 1].d - distance;
    if (left <= 0 || right <= 0) return distance;
    const limit = span => span / (1 + (span / 24) ** 8) ** (1 / 8);
    const window = limit(left) * limit(right) / 24;
    if (window < 0.5) return distance;

    // Average cumulative distance travelled along the flight line, then
    // invert it. This spreads the time spent on a compressed hairpin over
    // its approach and exit while keeping the same flight geometry.
    const count = 12;
    const start = distance - window, step = 2 * window / count;
    const lengths = [0];
    let last = sample(start), mean = 0;
    for (let i = 1; i <= count; i++) {
      const point = sample(start + i * step);
      const before = lengths[i - 1];
      const after = before + Math.hypot(point.x - last.x, point.y - last.y, point.z - last.z);
      lengths.push(after);
      mean += (before + after) / (2 * count);
      last = point;
    }
    for (let i = 1; i <= count; i++) {
      if (lengths[i] < mean || lengths[i] <= lengths[i - 1]) continue;
      const t = (mean - lengths[i - 1]) / (lengths[i] - lengths[i - 1]);
      return clamp(start + (i - 1 + t) * step, distance - 8, distance + 8);
    }
    return distance;
  }

  function sampleDronePosition(route, path, cameraDistance, amount) {
    const start = route.points[0].d, end = route.points[route.points.length - 1].d;
    if (path.looped && end > start) cameraDistance = start + ((cameraDistance - start) % (end - start) + end - start) % (end - start);
    function sample(distance) {
      if (amount >= 1) return sampleDroneFlight(route, distance);
      const road = sampleDroneRoute(route.points, distance);
      if (amount <= 0) return road;
      const flight = sampleDroneFlight(route, distance);
      return {
        x: road.x + (flight.x - road.x) * amount,
        y: road.y + (flight.y - road.y) * amount,
        z: road.z + (flight.z - road.z) * amount,
      };
    }
    const routeDistance = clamp(cameraDistance, start, end);
    const point = sample(amount > 0 ? paceDroneDistance(route, routeDistance, sample) : routeDistance);
    // Keep widening the shot near a route endpoint, where the sampler clamps.
    const overflow = cameraDistance - routeDistance;
    if (overflow) {
      const inner = sample(routeDistance - Math.sign(overflow) * Math.min(4, end - start));
      const dx = point.x - inner.x, dz = point.z - inner.z;
      const length = Math.hypot(dx, dz) || 1;
      point.x += dx / length * Math.abs(overflow);
      point.z += dz / length * Math.abs(overflow);
    }
    return point;
  }

  function getDroneRoute(path) {
    if (!path) return null;
    let route = droneRoutes.get(path);
    if (!route || route.source !== path.nodes) {
      route = simplifyDroneRoute(path);
      if (route) droneRoutes.set(path, route);
    }
    return route;
  }

  function droneGroupHeading(drone, sim, dt) {
    const route = getDroneRoute(sim?.currentPath);
    const distance = sim?.currentPathDistance;
    let direction = drone.heading;
    if (route && Number.isFinite(distance)) {
      const { points } = route;
      const start = points[0].d, end = points[points.length - 1].d;
      const sample = d => sampleDroneRoute(points, sim.currentPath.looped && end > start
        ? start + ((d - start) % (end - start) + end - start) % (end - start) : d);
      const before = sample(distance - 6), after = sample(distance + 6);
      if (Math.hypot(after.x - before.x, after.z - before.z) > 0.1) {
        direction = { x: after.x - before.x, z: after.z - before.z };
      }
    }
    if (direction) {
      const heading = Math.atan2(direction.x, direction.z);
      const turn = heading - (drone.groupHeading ?? heading);
      drone.groupHeading = (drone.groupHeading ?? heading) +
        Math.atan2(Math.sin(turn), Math.cos(turn)) * (1 - Math.exp(-dt / 0.28));
    }
    return drone.groupHeading;
  }

  function droneRouteGoal(drone, native, center, sim, unframed, focal, solo, single, dt) {
    const path = sim?.currentPath;
    const distance = sim?.currentPathDistance;
    if (!path || !Number.isFinite(distance)) return null;
    const route = getDroneRoute(path);
    if (!route) return null;
    const { points } = route;
    const start = points[0].d, end = points[points.length - 1].d;
    if (distance < start || distance > end) return null;
    if (drone.routeShot?.route !== route) {
      const behind = sampleDroneRoute(points, distance - 4);
      const ahead = sampleDroneRoute(points, distance + 4);
      const dx = ahead.x - behind.x, dz = ahead.z - behind.z;
      const length = Math.hypot(dx, dz) || 1;
      const tx = dx / length, tz = dz / length;
      // Capture the manual zoom before Auto framing has pulled the camera back.
      // Route flight applies the full group pull-back separately every frame.
      const x = unframed.x - focal.x, z = unframed.z - focal.z;
      const along = clamp(x * tx + z * tz, -45, 45);
      // Capture the offset once. Native orbit and rider heading do not
      // supply any part of the drone's translation after this point.
      drone.routeShot = {
        route, along, tx, tz, x: x - along * tx, z: z - along * tz,
        height: native.y - center.y,
      };
    }
    const shot = drone.routeShot;
    const nativeOffset = { x: unframed.x - focal.x, y: unframed.y - focal.y, z: unframed.z - focal.z };
    updateRouteShotControls(drone, shot, nativeOffset, nowMs(), solo, single);
    drone.nativeOrbit = nativeOffset;
    const pullBack = state.smoothBack;
    const framingDistance = Math.max(3, Math.hypot(shot.along, shot.x, shot.z));
    const orbitRadius = Math.hypot(shot.x + shot.along * shot.tx, shot.z + shot.along * shot.tz);
    const singleRadius = single ? drone.singleZoomRadius : undefined;
    const scale = singleRadius !== undefined && orbitRadius > 0.1
      ? singleRadius / orbitRadius : Math.max(0.35, 1 + pullBack / framingDistance);
    const wantedAmount = S.droneSpeedShortcuts === false ? 1 : shortcutAmount(sim.speed);
    const amount = drone.shortcutAmount ?? wantedAmount;
    drone.shortcutAmount = amount + (wantedAmount - amount) * (1 - Math.exp(-dt / 0.65));
    const cameraDistance = distance + shot.along * scale;
    const point = sampleDronePosition(route, path, cameraDistance, drone.shortcutAmount);
    let x = point.x + shot.x * scale, z = point.z + shot.z * scale;
    // Near the rider, taper off the corner cut so its lateral displacement
    // can't set a minimum distance for the close-up.
    if (singleRadius !== undefined && singleRadius < 4) {
      const nativeRadius = Math.hypot(nativeOffset.x, nativeOffset.z);
      if (nativeRadius > 0.1) {
        const blend = clamp((4 - singleRadius) / 3, 0, 1);
        x += (focal.x + nativeOffset.x * singleRadius / nativeRadius - x) * blend;
        z += (focal.z + nativeOffset.z * singleRadius / nativeRadius - z) * blend;
      }
    }
    shot.minHeight = Math.max(0.35, center.y + 0.6 - point.y);
    return { x, y: point.y + Math.max(shot.height, shot.minHeight), z };
  }

  function updateRouteShotControls(drone, shot, nativeOffset, stamp, solo, single) {
    const last = drone.nativeOrbit;
    if (!last) return;
    const dragging = stamp < (drone.nativeDragUntil ?? 0);
    const zooming = !single && stamp < (drone.nativeZoomUntil ?? 0);
    if (!dragging && !zooming) return;

    // Apply the native camera's actual orbit change to the route shot.
    // This inherits the game's drag direction and sensitivity.
    const x = shot.x + shot.along * shot.tx;
    const z = shot.z + shot.along * shot.tz;
    const radius = Math.hypot(x, z);
    const nativeRadius = Math.hypot(nativeOffset.x, nativeOffset.z);
    const lastRadius = Math.hypot(last.x, last.z);
    let yaw = Math.atan2(x, z);
    if (dragging && nativeRadius > 0.1) {
      // Group drag selects an absolute viewing angle. Relative deltas can
      // retain the old shortcut angle when it has drifted from native orbit.
      yaw = solo ? yaw + Math.atan2(nativeOffset.x * last.z - nativeOffset.z * last.x,
        nativeOffset.x * last.x + nativeOffset.z * last.z) : Math.atan2(nativeOffset.x, nativeOffset.z);
    }
    let nextRadius = radius;
    const lastDistance = Math.hypot(lastRadius, last.y);
    if (zooming && lastDistance > 0.1) {
      nextRadius = clamp(nextRadius * Math.hypot(nativeRadius, nativeOffset.y) / lastDistance, 1.5, 120);
    }
    const nextX = nextRadius * Math.sin(yaw), nextZ = nextRadius * Math.cos(yaw);
    shot.along = clamp(nextX * shot.tx + nextZ * shot.tz, -45, 45);
    shot.x = nextX - shot.along * shot.tx;
    shot.z = nextZ - shot.along * shot.tz;
  }

  // Drone flight model. A follow drone matches its subject's velocity and holds
  // its set distance; a bare spring would trail by velocity x smoothTime
  // (8 m at 36 km/h). Speed and acceleration are capped like a real airframe.
  const DRONE_STYLES = {
    // Cinematic drone: 3-axis gimbal keeps the horizon level; the operator's
    // aim lags a little behind changes.
    gimbal: { maxAccel: 9, maxSpeed: 32, aimLag: 0.16, drift: 0.05, tilt: 0 },
    // FPV: camera fixed to the frame, so it banks and pitches with acceleration.
    fpv: { maxAccel: 22, maxSpeed: 40, aimLag: 0.07, drift: 0.09, tilt: 0.85 },
  };
  function droneStyle() {
    return DRONE_STYLES[S.droneStyle] || DRONE_STYLES.gimbal;
  }

  // Filtered velocity of a moving point; resets on jumps (relocation, focal swap).
  function trackVelocity(track, point, dt) {
    const v = track.v ??= { x: 0, y: 0, z: 0 };
    const last = track.last;
    track.last = { x: point.x, y: point.y, z: point.z };
    if (!last || !(dt > 0)) return v;
    const dx = point.x - last.x, dy = point.y - last.y, dz = point.z - last.z;
    // A jump (relocation, focal swap) is not motion: keep the last estimate.
    if (Math.hypot(dx, dy, dz) > 45 * dt + 1.5) return v;
    const k = 1 - Math.exp(-dt / 0.25);
    v.x += (dx / dt - v.x) * k;
    v.y += (dy / dt - v.y) * k;
    v.z += (dz / dt - v.z) * k;
    return v;
  }

  // Unit road direction around the rider's place on the route (+ `along`
  // metres, where the drone is), from the dense route points: no rider weave.
  function droneRoadTangent(sim, along = 0) {
    const path = sim?.currentPath, distance = sim?.currentPathDistance;
    if (!path || !Number.isFinite(distance)) return null;
    const route = getDroneRoute(path);
    if (!route || route.points.length < 2) return null;
    const d = distance + (Number.isFinite(along) ? along : 0);
    const a = sampleDroneRoute(route.points, d - 4), b = sampleDroneRoute(route.points, d + 4);
    const dx = b.x - a.x, dz = b.z - a.z, length = Math.hypot(dx, dz);
    return length > 0.5 ? { x: dx / length, z: dz / length } : null;
  }

  // Cap the horizontal acceleration and speed of one flight step.
  function limitDroneStep(drone, before, beforeVel, dt, style) {
    const p = drone.position, v = drone.velocity;
    let vx = (p.x - before.x) / dt, vz = (p.z - before.z) / dt;
    let ax = vx - beforeVel.x, az = vz - beforeVel.z;
    const dv = Math.hypot(ax, az), maxDv = style.maxAccel * dt;
    if (dv > maxDv) { ax *= maxDv / dv; az *= maxDv / dv; }
    vx = beforeVel.x + ax; vz = beforeVel.z + az;
    const speed = Math.hypot(vx, vz);
    if (speed > style.maxSpeed) { vx *= style.maxSpeed / speed; vz *= style.maxSpeed / speed; }
    p.x = before.x + vx * dt; p.z = before.z + vz * dt;
    v.x = vx; v.z = vz;
  }

  // FPV attitude: a quad tilts into its acceleration (atan(a / g)), banking
  // into sideways acceleration and pitching nose-down when speeding up.
  // The tilt follows the flight model's own acceleration (capped by the
  // airframe limits), not the rendered position: ground clearance, the leash
  // and relocations move the camera without the airframe accelerating.
  function updateDroneAttitude(drone, accel, rightX, rightZ, dt, style) {
    const att = drone.attitude ??= { roll: 0, pitch: 0, acc: { x: 0, z: 0 } };
    if (accel && dt > 0) {
      const k = 1 - Math.exp(-dt / 0.12);
      att.acc.x += (accel.x - att.acc.x) * k;
      att.acc.z += (accel.z - att.acc.z) * k;
    }
    let roll = 0, pitch = 0;
    if (style.tilt > 0) {
      const side = att.acc.x * rightX + att.acc.z * rightZ;
      // camera forward on the ground plane: right (1,0,0) -> forward (0,0,-1)
      const ahead = att.acc.x * rightZ - att.acc.z * rightX;
      roll = clamp(Math.atan(side / 9.81) * style.tilt, -0.45, 0.45);
      pitch = clamp(Math.atan(ahead / 9.81) * style.tilt, -0.35, 0.35);
    }
    const k = 1 - Math.exp(-dt / 0.1);
    att.roll += (roll - att.roll) * k;
    att.pitch += (pitch - att.pitch) * k;
    return att;
  }

  const obstacleTiles = new WeakMap();
  const obstacleCellSize = 8;

  function tileObstacles(tile) {
    const detail = tile.detail?.current;
    const flora = tile.flora?.placement?.current?.instances;
    const cached = obstacleTiles.get(tile);
    if (cached && cached.detail === detail && cached.flora === flora) return cached;
    const cells = new Map();
    function add(x, z, radius, height, top) {
      if (![x, z, radius, height].every(Number.isFinite)) return;
      const key = `${Math.floor(x / obstacleCellSize)}:${Math.floor(z / obstacleCellSize)}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push({ x, z, radius, height, top });
    }
    const lamps = detail?.lampPositions;
    if (lamps) {
      for (let i = 0; i + 2 < lamps.length; i += 3) {
        add(lamps[i], lamps[i + 2], 0.7, 0, lamps[i + 1] + 0.6);
      }
    }
    if (Array.isArray(flora)) {
      for (const plant of flora) {
        if (plant.height < 2.2 || !Number.isFinite(plant.height)) continue;
        add(plant.worldX, plant.worldZ, clamp(plant.height * 0.17, 0.65, 2.4), plant.height, null);
      }
    }
    const buildings = [];
    for (const building of detail?.placedBuildings ?? []) {
      const bounds = building?.bounds;
      if (!bounds || ![bounds.minX, bounds.maxX, bounds.minZ, bounds.maxZ].every(Number.isFinite)) continue;
      const ox = building.ox ?? 0, oz = building.oz ?? 0;
      buildings.push({
        minX: bounds.minX + ox, maxX: bounds.maxX + ox,
        minZ: bounds.minZ + oz, maxZ: bounds.maxZ + oz,
        // Placed records expose their footprint but may omit the roof.
        height: Number.isFinite(building.height) ? building.height : 12,
      });
    }
    const data = { detail, flora, cells, buildings };
    obstacleTiles.set(tile, data);
    return data;
  }

  function droneClearanceAt(tiles, x, z, terrainOnly = false, hit = null) {
    const tile = tiles.tileAt(x, z);
    if (!tile) return -Infinity;
    const ground = tiles.heightAt(x, z);
    if (!Number.isFinite(ground)) return -Infinity;
    let floor = ground + 1.4;
    if (terrainOnly) return floor;
    const candidates = new Set([tile]);
    for (const dx of [-3, 0, 3]) {
      for (const dz of [-3, 0, 3]) {
        const neighbor = tiles.tileAt(x + dx, z + dz);
        if (neighbor) candidates.add(neighbor);
      }
    }
    for (const candidate of candidates) {
      const { cells, buildings } = tileObstacles(candidate);
      for (const b of buildings) {
        if (x >= b.minX - 0.45 && x <= b.maxX + 0.45 && z >= b.minZ - 0.45 && z <= b.maxZ + 0.45) {
          const roof = ground + b.height + 0.7;
          if (roof > floor) {
            floor = roof;
            if (hit) hit.building = b;
          }
        }
      }
      const cx = Math.floor(x / obstacleCellSize), cz = Math.floor(z / obstacleCellSize);
      for (let ix = cx - 1; ix <= cx + 1; ix++) {
        for (let iz = cz - 1; iz <= cz + 1; iz++) {
          const bucket = cells.get(`${ix}:${iz}`);
          if (!bucket) continue;
          for (const item of bucket) {
            if (Math.hypot(x - item.x, z - item.z) > item.radius + 0.35) continue;
            floor = Math.max(floor, (item.top ?? (tiles.heightAt(item.x, item.z) + item.height)) + 0.7);
          }
        }
      }
    }
    return floor;
  }

  function planDroneClearance(tiles, from, target, speed, previousSide, focus) {
    const dx = target.x - from.x, dz = target.z - from.z;
    const distance = Math.hypot(dx, dz);
    if (distance < 0.1) {
      return { x: 0, z: 0, side: 0,
        lift: Math.max(0, droneClearanceAt(tiles, target.x, target.z, true) - target.y) };
    }
    const tx = dx / distance, tz = dz / distance;
    const horizon = Math.min(7, 3 + 0.5 * speed);

    // Check each candidate along the actual line from the camera to its goal.
    function scan(offsetX, offsetZ) {
      const moveX = dx + offsetX, moveZ = dz + offsetZ;
      const length = Math.hypot(moveX, moveZ);
      const ahead = Math.min(length, horizon);
      const samples = Math.max(1, Math.ceil(ahead / 0.5));
      const step = ahead / samples;
      const hit = {};
      let lift = 0;
      for (let i = 1; i <= samples; i++) {
        const along = i * step;
        const progress = length > 0 ? along / length : 1;
        const y = from.y + (target.y - from.y) * progress;
        const x = from.x + moveX * progress;
        const z = from.z + moveZ * progress;
        const terrain = droneClearanceAt(tiles, x, z, true);
        hit.building = null;
        const roof = droneClearanceAt(tiles, x, z, false, hit);
        lift = Math.max(lift, terrain - y);
        if (roof > Math.max(terrain, y) + 0.1) {
          return { lift, blockedAt: along, step, building: hit.building };
        }
      }
      return { lift, blockedAt: Infinity };
    }

    const direct = scan(0, 0);
    if (!Number.isFinite(direct.blockedAt)) return { x: 0, z: 0, side: 0, lift: direct.lift };
    const wall = direct.building;
    if (wall && focus) {
      // Identify the face the camera is outside of and follow its tangent.
      const faces = [
        { normal: 'x', tangent: 'z', edge: wall.minX, sign: -1, low: wall.minZ, high: wall.maxZ },
        { normal: 'x', tangent: 'z', edge: wall.maxX, sign: 1, low: wall.minZ, high: wall.maxZ },
        { normal: 'z', tangent: 'x', edge: wall.minZ, sign: -1, low: wall.minX, high: wall.maxX },
        { normal: 'z', tangent: 'x', edge: wall.maxZ, sign: 1, low: wall.minX, high: wall.maxX },
      ];
      const gap = face => (from[face.normal] - face.edge) * face.sign;
      const face = faces.reduce((nearest, candidate) => gap(candidate) > gap(nearest) ? candidate : nearest);
      const { normal, tangent, edge, sign, low, high } = face;
      if (gap(face) > 0.45 && (focus[normal] - edge) * sign <= 0.45) {
        const margin = 0.9;
        const lowEnd = low - margin - 0.2, highEnd = high + margin + 0.2;
        const cornerCost = end => Math.abs(end - from[tangent]) + Math.abs(end - focus[tangent]);
        const end = cornerCost(lowEnd) < cornerCost(highEnd) ? lowEnd : highEnd;
        const waypoint = { x: from.x, z: from.z };
        waypoint[normal] += clamp(edge + sign * margin - from[normal], -0.5, 0.5);
        waypoint[tangent] += clamp(end - from[tangent], -1.4, 1.4);
        const x = waypoint.x - target.x, z = waypoint.z - target.z;
        const lane = scan(x, z);
        if (Math.hypot(waypoint.x - from.x, waypoint.z - from.z) > 0.05 &&
            !Number.isFinite(lane.blockedAt) && lane.lift <= direct.lift + 0.75) {
          return { x, z, side: previousSide, lift: lane.lift, waypoint };
        }
      }
    }

    const preferred = previousSide || 1;
    const inwardX = focus ? focus.x - target.x : 0;
    const inwardZ = focus ? focus.z - target.z : 0;
    const framingDistance = Math.hypot(inwardX, inwardZ);
    const maxPull = Math.max(0, framingDistance - 2);
    const forwardPull = tx * inwardX + tz * inwardZ;
    const sidewaysPull = tz * inwardX - tx * inwardZ;

    for (const width of [0.75, 1.5, 2.5]) {
      // Allow a larger change in zoom along the flight direction while
      // limiting how far that move can carry the camera sideways.
      if (maxPull > 0) {
        const pull = Math.min(maxPull, framingDistance * width / 3);
        const ratio = pull / framingDistance;
        const lateral = clamp(sidewaysPull * ratio, -width, width);
        const x = tx * forwardPull * ratio + tz * lateral;
        const z = tz * forwardPull * ratio - tx * lateral;
        const closer = scan(x, z);
        if (!Number.isFinite(closer.blockedAt) && closer.lift <= direct.lift + 0.75) {
          return { x, z, side: previousSide, lift: closer.lift };
        }
      }
      for (const sign of [preferred, -preferred]) {
        const x = tz * width * sign, z = -tx * width * sign;
        const lane = scan(x, z);
        if (!Number.isFinite(lane.blockedAt) && lane.lift <= direct.lift + 0.75) {
          return { x, z, side: sign, lift: lane.lift };
        }
      }
    }

    // A turn can put both the framing goal and its offsets across a wall.
    // Take a short step along the open side toward the rider and replan there.
    if (focus) {
      const fx = focus.x - from.x, fz = focus.z - from.z;
      const toRider = Math.hypot(fx, fz);
      const stride = Math.min(1.5, toRider - 2);
      if (stride > 0.5) {
        const heading = Math.atan2(fz, fx);
        const towardRider = Math.sign(tz * fx - tx * fz);
        const firstSide = previousSide || towardRider || 1;
        for (const turn of [0, Math.PI / 6, Math.PI / 3, 5 * Math.PI / 12]) {
          for (const side of turn === 0 ? [firstSide] : [firstSide, -firstSide]) {
            const angle = heading - side * turn;
            const x = from.x + Math.cos(angle) * stride;
            const z = from.z + Math.sin(angle) * stride;
            const lane = scan(x - target.x, z - target.z);
            if (!Number.isFinite(lane.blockedAt) && lane.lift <= direct.lift + 0.75) {
              return { x: x - target.x, z: z - target.z, side, lift: lane.lift, waypoint: { x, z } };
            }
          }
        }
      }
    }

    // No clear side yet. Shorten the move to just before the obstruction
    // and keep aiming at the rider while the next checks reassess the gap.
    const safe = Math.min(distance, Math.max(0, direct.blockedAt - direct.step - 0.8));
    const x = from.x + tx * safe, z = from.z + tz * safe;
    return { x: x - target.x, z: z - target.z, side: previousSide,
      lift: Math.max(0, droneClearanceAt(tiles, x, z, true) - target.y) };
  }

  function droneObstacleGoal(drone, target, sim, dt, focus) {
    const stamp = nowMs();
    const tiles = window.btApp?.tiles;
    const node = sim?.currentPathNode;
    const tunnel = (node?.roadNode?.brunnel ?? node?.brunnel ?? 0) < 0;
    const available = S.droneAvoidObstacles === true && !tunnel &&
      typeof tiles?.tileAt === 'function' && typeof tiles.heightAt === 'function';
    const clear = { x: 0, z: 0, lift: 0, side: 0 };
    if (!available && !drone.clearance) return target;
    const clearance = drone.clearance ??= { since: -Infinity, goal: clear, x: 0, z: 0, lift: 0 };
    if (!available) {
      clearance.since = -Infinity;
      clearance.goal = clear;
    } else if (stamp - clearance.since >= 100) {
      clearance.since = stamp;
      try {
        clearance.goal = planDroneClearance(tiles, drone.position, target,
          Math.max(0, sim?.speed || 0), clearance.goal.side, focus);
      } catch {
        // Tile detail can disappear during a streaming update.
        clearance.goal = clear;
      }
    }
    const goal = clearance.goal;
    const blend = 1 - Math.exp(-dt / (goal.side ? 0.35 : 0.55));
    if (goal.waypoint) {
      // The camera already damps position. Hold the checked world-space
      // waypoint between scans even as the rider and framing goal move.
      clearance.x = goal.waypoint.x - target.x;
      clearance.z = goal.waypoint.z - target.z;
    } else {
      clearance.x += (goal.x - clearance.x) * blend;
      clearance.z += (goal.z - clearance.z) * blend;
    }
    const liftStep = (goal.lift - clearance.lift) * (1 - Math.exp(-dt / 0.85));
    clearance.lift += clamp(liftStep, -2.0 * dt, 2.0 * dt);
    if (Math.hypot(clearance.x, clearance.z, clearance.lift) < 0.01) return target;
    return { x: target.x + clearance.x, y: target.y + clearance.lift, z: target.z + clearance.z };
  }

  function droneScreenProjection(cam) {
    const m = cam?.viewProj;
    if (!m || m.length < 16) return null;
    // Strip out the rendered camera's rotation from its view-projection
    // matrix. The remaining scale and offset also work for the proposed pose.
    const wx = m[3], wy = m[7], wz = m[11];
    const w2 = wx * wx + wy * wy + wz * wz;
    if (!(w2 > 0) || !Number.isFinite(w2)) return null;
    const cx = (m[0] * wx + m[4] * wy + m[8] * wz) / w2;
    const cy = (m[1] * wx + m[5] * wy + m[9] * wz) / w2;
    const sx = Math.hypot(m[0] - cx * wx, m[4] - cx * wy, m[8] - cx * wz) / Math.sqrt(w2);
    const sy = Math.hypot(m[1] - cy * wx, m[5] - cy * wy, m[9] - cy * wz) / Math.sqrt(w2);
    return sx > 0 && sy > 0 && Number.isFinite(sx + sy + cx + cy) ? { sx, sy, cx, cy } : null;
  }

  function dronePackFits(position, aim, riders, projection, padding) {
    const dx = aim.x - position.x, dy = aim.y - position.y, dz = aim.z - position.z;
    const length = Math.hypot(dx, dy, dz), horizontal = Math.hypot(dx, dz);
    if (horizontal < 0.1) return false;
    const fx = dx / length, fy = dy / length, fz = dz / length;
    const rx = -dz / horizontal, rz = dx / horizontal;
    const ux = -fy * rz, uy = horizontal / length, uz = fy * rx;
    const { sx, sy, cx, cy } = projection;
    for (const rider of riders) {
      const x = rider.pos.x - position.x, z = rider.pos.z - position.z;
      const side = x * rx + z * rz;
      // Approximate the silhouette with wheel-to-head height and bar width.
      for (const height of [0, 1.85]) {
        const y = rider.pos.y + height - position.y;
        const w = x * fx + y * fy + z * fz;
        if (w < 0.5) return false;
        const nx = sx * side / w + cx, ny = sy * (x * ux + y * uy + z * uz) / w + cy;
        if (Math.abs(nx) + sx * 0.42 / w > padding || Math.abs(ny) > padding) return false;
      }
    }
    return true;
  }

  function droneScreenPullBack(base, aim, backX, backZ, riders, projection, padding) {
    if (dronePackFits(base, aim, riders, projection, padding)) return 0;
    let low = 0, high = 64;
    for (let i = 0; i < 10; i++) {
      const move = (low + high) / 2;
      const test = { x: base.x + backX * move, y: base.y, z: base.z + backZ * move };
      if (dronePackFits(test, aim, riders, projection, padding)) high = move;
      else low = move;
    }
    return high;
  }

  function droneTerrainAvailable(tiles, sim) {
    const node = sim?.currentPathNode;
    const inTunnel = node?.roadNode?.inTunnel ?? ((node?.roadNode?.brunnel ?? node?.brunnel ?? 0) < 0);
    return !inTunnel && typeof tiles?.tileAt === 'function' &&
      (typeof tiles.getLand === 'function' || typeof tiles.heightAt === 'function');
  }

  function droneTerrainTarget(tiles, from, target) {
    const dx = target.x - from.x, dz = target.z - from.z;
    const distance = Math.hypot(dx, dz);
    let ground = droneGroundFootprint(tiles, target.x, target.z);
    const ahead = Math.min(9, distance);
    for (let d = 0; d < ahead; d += 2) {
      const height = droneGroundFootprint(tiles, from.x + dx * d / distance, from.z + dz * d / distance);
      if (Number.isFinite(height)) ground = Number.isFinite(ground) ? Math.max(ground, height) : height;
    }
    return ground + 1 > target.y ? { ...target, y: ground + 1 } : target;
  }

  function droneGroundFootprint(tiles, x, z) {
    let highest = droneGroundAt(tiles, x, z);
    // On a steep bank, terrain beside the lens can enter the view even
    // when the height directly under the camera is clear.
    for (const [dx, dz] of [[1.1, 0], [-1.1, 0], [0, 1.1], [0, -1.1]]) {
      const height = droneGroundAt(tiles, x + dx, z + dz);
      if (Number.isFinite(height)) highest = Number.isFinite(highest) ? Math.max(highest, height) : height;
    }
    return highest;
  }

  function clearDroneGround(position, tiles, axes, near, lens) {
    let floor = droneGroundFootprint(tiles, position.x, position.z) + 0.7;
    if (axes && near > 0 && lens) {
      const depth = Math.min(near, 2);
      const halfWidth = Math.min(depth / lens.sx, 2), halfHeight = Math.min(depth / lens.sy, 2);
      // The near plane is in front of the camera and can meet the hillside
      // even with the camera origin above it.
      for (const u of [-halfWidth, halfWidth]) {
        for (const v of [-halfHeight, halfHeight]) {
          const x = axes[0] * u + axes[3] * v - axes[6] * depth;
          const y = axes[1] * u + axes[4] * v - axes[7] * depth;
          const z = axes[2] * u + axes[5] * v - axes[8] * depth;
          const ground = droneGroundAt(tiles, position.x + x, position.z + z) + 0.6 - y;
          if (Number.isFinite(ground)) floor = Number.isFinite(floor) ? Math.max(floor, ground) : ground;
        }
      }
    }
    if (position.y < floor) position.y = floor;
  }

  function smoothDroneAimHeight(drone, focal, height, dt) {
    const previous = drone.verticalAim;
    const relocated = previous && Math.hypot(focal.x - previous.x, focal.z - previous.z) >= 250;
    // The optical axis magnifies small rider elevation changes in close shots.
    // Filter the aim independently of the flight path and snap on relocation.
    const y = !previous || relocated ? height
      : previous.y + (height - previous.y) * (1 - Math.exp(-dt / 0.12));
    drone.verticalAim = { x: focal.x, z: focal.z, y };
    return y;
  }

  // Flight recorder (diagnostics): the last ~25 s of drone frames, saved to
  // ~/Downloads/Terra with F8 so a glitch can be replayed offline.
  const flightLog = { frames: new Array(3600), next: 0, size: 0 };
  const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
  const p3 = (p) => (p ? [r3(p.x), r3(p.y), r3(p.z)] : null);
  function recordFlight(entry) {
    flightLog.frames[flightLog.next] = entry;
    flightLog.next = (flightLog.next + 1) % flightLog.frames.length;
    flightLog.size = Math.min(flightLog.size + 1, flightLog.frames.length);
  }
  function saveFlightLog() {
    const n = flightLog.size, len = flightLog.frames.length;
    const frames = [];
    for (let i = 0; i < n; i++) frames.push(flightLog.frames[(flightLog.next - n + i + len) % len]);
    const data = { addon: 'group-spectate', settings: { ...S }, savedAt: new Date().toISOString(), frames };
    const name = `drone-log-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    Promise.resolve(terra.files?.save?.(name, bytes))
      .then((path) => { log('drone log saved', path ?? name); flashNotice(`Drone log saved: ${name}`); })
      .catch((e) => { log('drone log save failed', e); flashNotice('Drone log save failed'); });
  }
  function flashNotice(text) {
    try {
      const el = document.createElement('div');
      el.textContent = text;
      el.style.cssText = 'position:fixed;left:50%;top:4rem;transform:translateX(-50%);z-index:99999;' +
        'background:var(--overlay-4,#0008);color:#fff;padding:0.5rem 0.9rem;border-radius:var(--radius-md,0.5rem);' +
        'font-size:0.9rem;pointer-events:none';
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 2500);
    } catch {}
  }

  function computeCameraPose(origWp, rotation, grp, projection) {
    const dt = computeFrameDt();
    // Flight and velocity estimates run on real elapsed time, so a frame
    // hitch neither makes the pack look faster nor leaves the drone behind.
    let fdt = state.frameElapsed ?? dt;
    const [bx, by, bz] = [rotation[6], rotation[7], rotation[8]];
    const screenFraming = projection && grp && !grp.solo && (grp.framing ?? grp.selected)?.length &&
      S.cameraBehavior === 'drone' && S.framingMode === 'auto';
    const target = computeShiftedWorldPos(origWp, bx, by, bz, grp, dt, screenFraming);
    const follows = grp && (grp.solo || S.cameraBehavior === 'drone');
    if (!follows && !state.drone) return { worldPosition: target, rotation };

    const drone = state.drone ??= {
      lag: { x: 0, y: 0, z: 0 },
      position: { ...target },
      velocity: { x: 0, y: 0, z: 0 },
      focusDistance: 1,
      lastFocus: null,
      heading: null,
      hold: 0,
      lagLimit: 0,
      routeShot: null,
      bank: null,
      nativeHeightCorrection: 0,
      aimHeight: null,
    };
    // A long stall (the game froze, then moved the riders metres at once) is
    // not something to fly through: carry the drone along with the rider and
    // resume from there at the same speed, instead of chasing and braking.
    const focalNow = follows ? grp.focalPos : null;
    if (focalNow && drone.carryFrom && fdt > 0.15) {
      const dx = focalNow.x - drone.carryFrom.x, dy = focalNow.y - drone.carryFrom.y, dz = focalNow.z - drone.carryFrom.z;
      if (Math.hypot(dx, dy, dz) < 60) {
        drone.position.x += dx; drone.position.y += dy; drone.position.z += dz;
        if (drone.aimSmooth) { drone.aimSmooth.x += dx; drone.aimSmooth.z += dz; }
        drone.singleFocus = null;
        // Keep the speed estimates; the jump itself is not a speed sample.
        if (drone.goalTrack) drone.goalTrack.last = null;
        if (drone.subjectTrack) drone.subjectTrack.last = null;
        fdt = 1 / 60;
      }
    }
    drone.carryFrom = focalNow ? { x: focalNow.x, y: focalNow.y, z: focalNow.z } : null;
    const center = state.smoothCenter;
    if (grp && center) {
      // Preserve the native framing point on the optical axis, including
      // any intentional screen offset from the geometric group center.
      drone.focusDistance = Math.max(1,
        (target.x - center.x) * bx + (target.y - center.y) * by + (target.z - center.z) * bz);
    }

    const stamp = nowMs();
    const alone = follows && (grp.framing ? grp.framing.length : grp.count) === 1;
    if (alone) drone.singleUntil = stamp + 450;
    // Keep an explicit close-up during brief membership flicker. A rider
    // who stays in the group still gets the normal group shot.
    const single = alone || (follows && drone.singleZoomRadius !== undefined && stamp < (drone.singleUntil ?? 0));
    if (!single) drone.singleZoomRadius = undefined;
    const closeFollow = single && drone.singleZoomRadius !== undefined
      ? clamp((4 - drone.singleZoomRadius) / 3, 0, 1) : 0;
    const shortcut = follows && center && S.droneRouteShortcuts !== false
      ? droneRouteGoal(drone, target, center, grp.routeRider?.sim, origWp, grp.focalPos, grp.solo, single, dt) : null;
    if (!shortcut) {
      drone.routeShot = null;
      drone.shortcutAmount = undefined;
      drone.nativeOrbit = null;
      drone.bank = null;
      if (follows) updateDroneCorner(drone, grp.focalPos, dt);
    } else {
      drone.hold = 0;
      drone.heading = null;
      drone.lastFocus = null;
    }
    if (follows) {
      const nativeHeight = origWp.y - grp.focalPos.y;
      if (!shortcut && nowMs() < (drone.nativeZoomUntil ?? 0) && Number.isFinite(drone.lastNativeHeight)) {
        drone.nativeHeightCorrection += drone.lastNativeHeight - nativeHeight;
      }
      drone.lastNativeHeight = nativeHeight;
      if (!shortcut) target.y += drone.nativeHeightCorrection;
      const dx = origWp.x - grp.focalPos.x, dz = origWp.z - grp.focalPos.z;
      const nativeRadius = Math.hypot(dx, dz);
      drone.singleZoomBase = single ? nativeRadius : undefined;
      if (!shortcut && single && drone.singleZoomRadius !== undefined && nativeRadius > 0.1) {
        target.x = grp.focalPos.x + dx * drone.singleZoomRadius / nativeRadius;
        target.z = grp.focalPos.z + dz * drone.singleZoomRadius / nativeRadius;
      }
    }
    const zooming = stamp < (drone.nativeZoomUntil ?? 0);
    const dragging = stamp < (drone.nativeDragUntil ?? 0);
    const manual = dragging || zooming;
    const followTime = 0.85;
    let groupAim = center;
    let framingTarget = shortcut ?? target;
    let bearing;
    if (follows && !grp.solo && center) {
      const focal = grp.focalPos;
      const nativeX = origWp.x - focal.x, nativeZ = origWp.z - focal.z;
      const nativeRadius = Math.hypot(nativeX, nativeZ);
      const heading = droneGroupHeading(drone, grp.routeRider?.sim, dt);
      if (dragging && drone.captureBearing && nativeRadius > 0.1) {
        drone.groupAngle = { world: Math.atan2(nativeX, nativeZ), heading };
      }
      const angle = drone.groupAngle;
      if (angle) {
        if (angle.heading === undefined && heading !== undefined) angle.heading = heading;
        const turn = (heading ?? 0) - (angle.heading ?? 0);
        const azimuth = angle.world + turn;
        bearing = { x: Math.sin(azimuth), z: Math.cos(azimuth) };
        // Keep the angle relative to the road after manual orbit, so a
        // rear shot follows a bend without drifting to the side of the pack.
        const shot = shortcut ? drone.routeShot : null;
        const radius = (drone.singleZoomRadius ?? (shot
          ? Math.hypot(shot.x + shot.along * shot.tx, shot.z + shot.along * shot.tz)
          : nativeRadius)) + state.smoothBack;
        framingTarget = { ...framingTarget, x: center.x + bearing.x * radius,
          z: center.z + bearing.z * radius };
        if (shot && heading !== undefined) {
          const sim = grp.routeRider.sim;
          const tx = Math.sin(heading), tz = Math.cos(heading);
          const along = bearing.x * tx + bearing.z * tz;
          const sideways = bearing.x * tz - bearing.z * tx;
          const rearWeight = clamp((-along - 0.4) / 0.45, 0, 1) * (1 - closeFollow);
          const shortcutBlend = drone.groupShortcutBlend ?? 0;
          drone.groupShortcutBlend = dragging ? 0
            : shortcutBlend + (rearWeight - shortcutBlend) * (1 - Math.exp(-dt / 0.5));
          if (drone.groupShortcutBlend > 0.001) {
            // Fly at the saved rear offset on the rounded route. On a
            // straight this meets the ordinary rear framing again.
            const road = sampleDroneRoute(shot.route.points, sim.currentPathDistance);
            const rearDistance = sim.currentPathDistance + along * radius;
            const flight = sampleDronePosition(shot.route, sim.currentPath, rearDistance, drone.shortcutAmount);
            const x = center.x + flight.x - road.x + tz * sideways * radius;
            const z = center.z + flight.z - road.z - tx * sideways * radius;
            framingTarget.x += (x - framingTarget.x) * drone.groupShortcutBlend;
            framingTarget.z += (z - framingTarget.z) * drone.groupShortcutBlend;
          }
        } else {
          drone.groupShortcutBlend = 0;
        }
      }
      if ((grp.framing ? grp.framing.length : grp.count) > 1 && (screenFraming || state.smoothBack > 0.1)) {
        const base = shortcut ?? origWp;
        const dx = base.x - focal.x, dz = base.z - focal.z;
        const length = Math.hypot(dx, dz);
        if (bearing || length > 0.1) {
          const backX = bearing?.x ?? dx / length, backZ = bearing?.z ?? dz / length;
          const behind = (center.x - focal.x) * backX + (center.z - focal.z) * backZ;
          const shift = Math.max(0, behind - 1.5);
          groupAim = { ...center, x: center.x - backX * shift, z: center.z - backZ * shift };
        }
      }
    } else {
      drone.groupAngle = null;
      drone.groupHeading = undefined;
      drone.groupShortcutBlend = 0;
    }
    let aim = groupAim ?? grp?.focalPos;
    let aimY;
    if (follows) {
      const focal = grp.focalPos;
      const nativeFocusDistance = (origWp.x - focal.x) * bx +
        (origWp.y - focal.y) * by + (origWp.z - focal.z) * bz;
      drone.aimHeight ??= clamp(origWp.y - by * nativeFocusDistance - focal.y, 0.95, 2.4);
      const wantedAimY = focal.y + clamp(aim.y - focal.y, -0.35, 0.6) + drone.aimHeight;
      aimY = smoothDroneAimHeight(drone, focal, wantedAimY, dt);
    } else {
      drone.verticalAim = null;
    }
    if (screenFraming && aim) {
      const dx = framingTarget.x - grp.focalPos.x, dz = framingTarget.z - grp.focalPos.z;
      const length = Math.hypot(dx, dz);
      const horizontalBack = Math.hypot(bx, bz) || 1;
      const backX = bearing?.x ?? (length > 0.1 ? dx / length : bx / horizontalBack);
      const backZ = bearing?.z ?? (length > 0.1 ? dz / length : bz / horizontalBack);
      if (!manual) {
        const padding = clamp(0.96 - (S.pullBackFactor - 0.5) * 0.06, 0.72, 0.96);
        // The follow spring matches the pack's speed (see the flight loop), so
        // it no longer trails; frame from the target itself.
        const framed = grp.framing ?? grp.selected;
        const wanted = framed.length > 1
          ? droneScreenPullBack(framingTarget, { ...aim, y: aimY }, backX, backZ, framed, projection, padding)
          : 0;
        const current = drone.screenBack ?? 0;
        if (wanted >= current || state.membershipBlend < 0.45) {
          drone.screenBack = current + (wanted - current) * (1 - Math.exp(-dt / (wanted > current ? 0.30 : 0.65)));
        }
      }
      const back = drone.screenBack ?? 0;
      if (back > 0.01) {
        framingTarget = { ...framingTarget, x: framingTarget.x + backX * back,
          z: framingTarget.z + backZ * back };
        if (!manual) {
          const ahead = (drone.position.x - aim.x) * backX + (drone.position.z - aim.z) * backZ;
          const lead = Math.max(0, 2 - ahead);
          aim = { ...aim, x: aim.x - backX * lead, z: aim.z - backZ * lead };
        }
      }
    } else {
      drone.screenBack = 0;
      drone.screenMotion = null;
    }
    const sim = grp?.routeRider?.sim;
    const tiles = window.btApp?.tiles;
    const terrainGuard = follows && droneTerrainAvailable(tiles, sim);
    const travelTarget = follows
      ? droneObstacleGoal(drone, framingTarget, sim, dt, grp.focalPos) : target;
    const flightTarget = terrainGuard ? droneTerrainTarget(tiles, drone.position, travelTarget) : travelTarget;
    const lastSingleFocus = drone.singleFocus;
    drone.singleFocus = single ? { ...grp.focalPos } : null;
    if (closeFollow > 0 && lastSingleFocus && travelTarget === framingTarget) {
      const dx = grp.focalPos.x - lastSingleFocus.x;
      const dy = grp.focalPos.y - lastSingleFocus.y;
      const dz = grp.focalPos.z - lastSingleFocus.z;
      // Carry a close camera with the rider's translation. The follow
      // spring can then smooth the orbit without trailing by several metres.
      if (Math.hypot(dx, dy, dz) < 3) {
        drone.position.x += dx * closeFollow;
        drone.position.y += dy * closeFollow;
        drone.position.z += dz * closeFollow;
      }
    }
    const orbitAim = follows && !grp.solo && !zooming && travelTarget === framingTarget ? aim : null;
    if (orbitAim) {
      if (dragging && !drone.manualOrbit) {
        const x = drone.position.x - orbitAim.x, z = drone.position.z - orbitAim.z;
        drone.manualOrbit = {
          distance: Math.hypot(x, drone.position.y - aimY, z),
          angle: Math.atan2(x, z),
          weight: 1,
        };
      }
    } else {
      drone.manualOrbit = null;
    }
    // Feed-forward: match the speed *along the road* only, so the drone holds
    // its distance instead of trailing by velocity x smoothTime. The direction
    // comes from the route itself: any heading taken from the rider's motion
    // contains their weaving, and feeding that forward makes the drone copy
    // (and overshoot) every lane drift. Sideways motion keeps the spring's
    // smoothing. Without route data there is no feed-forward (old behaviour).
    const style = droneStyle();
    const goalVel = trackVelocity(drone.goalTrack ??= {}, shortcut ? flightTarget : (grp?.focalPos ?? target), fdt);
    const road = follows ? droneRoadTangent(sim, shortcut && drone.routeShot ? drone.routeShot.along : 0) : null;
    const alongSpeed = road ? goalVel.x * road.x + goalVel.z * road.z : 0;
    const feed = road ? { x: road.x * alongSpeed, y: goalVel.y, z: road.z * alongSpeed } : { x: 0, y: 0, z: 0 };
    const lead = follows && !manual ? 1 - closeFollow : 0;
    const holding = follows && !manual && !closeFollow && drone.hold > 0 && travelTarget === target;
    const before = { ...drone.position }, beforeVel = { ...drone.velocity };
    for (const axis of ['x', 'y', 'z']) {
      if (holding) {
        // Corner hold: brake smoothly and pan, rather than stopping dead.
        drone.velocity[axis] *= Math.exp(-fdt / 0.2);
        drone.position[axis] += drone.velocity[axis] * fdt;
        drone.lag[axis] = drone.position[axis] - target[axis];
      } else if (follows) {
        const response = manual ? 0.22 : axis === 'y' ? 0.40 : followTime;
        const goal = flightTarget[axis] + feed[axis] * response * lead;
        drone.position[axis] = smoothDampScalar(
          drone.position[axis], goal, drone.velocity, axis, response, fdt);
        drone.lag[axis] = drone.position[axis] - target[axis];
      } else {
        drone.lag[axis] *= Math.exp(-dt / 0.18);
        drone.position[axis] = target[axis] + drone.lag[axis];
        drone.velocity[axis] = 0;
      }
    }
    // Airframe limits, except while the user drags/zooms or when the goal is
    // far away (relocation: the glide / flyover handles those).
    if (follows && !manual && !holding && fdt > 0 &&
        Math.hypot(flightTarget.x - before.x, flightTarget.z - before.z) < 60) {
      limitDroneStep(drone, before, beforeVel, fdt, style);
      drone.lag.x = drone.position.x - target.x;
      drone.lag.z = drone.position.z - target.z;
    }
    let flightAccel = null;
    if (follows && fdt > 0) {
      // Bounded even when the limiter is bypassed (drag, relocation).
      flightAccel = { x: (drone.velocity.x - beforeVel.x) / fdt, z: (drone.velocity.z - beforeVel.z) / fdt };
      const size = Math.hypot(flightAccel.x, flightAccel.z);
      if (!Number.isFinite(size)) flightAccel = { x: 0, z: 0 };
      else if (size > style.maxAccel) { flightAccel.x *= style.maxAccel / size; flightAccel.z *= style.maxAccel / size; }
    }

    // Dragging and zooming move the camera, not the airframe: they must not
    // tilt the FPV view. Ease the tilt back in while the shot settles.
    drone.tiltWeight = manual ? 0 : Math.min(1, (drone.tiltWeight ?? 1) + dt / 1.5);
    if (flightAccel) { flightAccel.x *= drone.tiltWeight; flightAccel.z *= drone.tiltWeight; }

    const lag = drone.lag;
    const distance = Math.hypot(lag.x, lag.y, lag.z);
    if (!follows && distance < 0.01) {
      state.drone = null;
      return { worldPosition: target, rotation };
    }
    const chaseLimit = Math.min(14, drone.focusDistance * 0.80);
    // Keep the existing leash in banked follow mode. Along the route, a
    // leash measured from the native camera would pull the drone into its orbit.
    if (shortcut) {
      drone.lagLimit = Math.max(chaseLimit, distance);
    } else {
      drone.lagLimit = follows && drone.hold > 0 ? Math.max(16, drone.lagLimit * Math.exp(-dt / 0.35)) :
        Math.max(chaseLimit, chaseLimit + (drone.lagLimit - chaseLimit) * Math.exp(-dt / 0.35));
      if (follows && (framingTarget !== target ||
          Math.hypot(drone.clearance?.x ?? 0, drone.clearance?.z ?? 0) >= 0.01)) {
        drone.lagLimit = Math.max(drone.lagLimit, distance);
      }
      const fraction = distance > drone.lagLimit ? drone.lagLimit / distance : 1;
      lag.x *= fraction;
      lag.y = clamp(lag.y * fraction, -1.6, Math.max(1.6, drone.clearance?.lift ?? 0));
      lag.z *= fraction;
      if (grp && center) lag.y = Math.max(lag.y, Math.min(0, center.y + 0.6 - target.y));
    }
    const worldPosition = shortcut ? { ...drone.position } : {
      x: target.x + lag.x,
      y: target.y + lag.y,
      z: target.z + lag.z,
    };
    if (drone.manualOrbit) {
      const orbit = drone.manualOrbit;
      orbit.weight = dragging ? 1 : orbit.weight * Math.exp(-dt / 0.3);
      if (orbit.weight < 0.01) {
        drone.manualOrbit = null;
      } else {
        const dx = worldPosition.x - orbitAim.x, dz = worldPosition.z - orbitAim.z;
        const horizontal = Math.hypot(dx, dz);
        const height = worldPosition.y - aimY;
        const radius = Math.max(0.5, Math.sqrt(Math.max(0, orbit.distance ** 2 - height ** 2)));
        if (dragging) {
          // Smooth the angle around the pack. Interpolating a straight line
          // and renormalizing it can lock in place on an exact half-turn.
          const wanted = bearing ? Math.atan2(bearing.x, bearing.z) : orbit.angle;
          const turn = wanted - orbit.angle;
          orbit.angle += Math.atan2(Math.sin(turn), Math.cos(turn)) * (1 - Math.exp(-dt / 0.08));
          worldPosition.x = orbitAim.x + Math.sin(orbit.angle) * radius;
          worldPosition.z = orbitAim.z + Math.cos(orbit.angle) * radius;
        } else if (horizontal > 0.1) {
          const scale = 1 + (radius / horizontal - 1) * orbit.weight;
          worldPosition.x = orbitAim.x + dx * scale;
          worldPosition.z = orbitAim.z + dz * scale;
        }
      }
    }
    if (terrainGuard) clearDroneGround(worldPosition, tiles);
    drone.position = { ...worldPosition };
    if (follows) {
      // A hovering drone is never perfectly still: add a faint drift to the
      // rendered position only, so it never feeds back into the flight.
      const t = stamp / 1000, d = style.drift;
      worldPosition.x += d * (Math.sin(t * 0.53) + 0.5 * Math.sin(t * 1.37 + 1.1)) / 1.5;
      worldPosition.y += d * (Math.sin(t * 0.71 + 2.0) + 0.5 * Math.sin(t * 1.93 + 0.4)) / 1.5;
      worldPosition.z += d * (Math.sin(t * 0.47 + 4.2) + 0.5 * Math.sin(t * 1.61 + 2.7)) / 1.5;
    }

    if (follows) {
      state.flightDebug = {
        t: r3(stamp / 1000), e: r3(fdt), dt: r3(dt), style: S.droneStyle,
        focal: p3(grp.focalPos), center: p3(center), n: grp.framing ? grp.framing.length : grp.count,
        target: p3(target), flight: p3(flightTarget), goalVel: p3(goalVel), feed: p3(feed),
        pos: p3(drone.position), vel: p3(drone.velocity), acc: flightAccel ? [r3(flightAccel.x), r3(flightAccel.z)] : null,
        shortcut: !!shortcut, holding, single: !!single, close: r3(closeFollow), manual,
        lagLimit: r3(drone.lagLimit), screenBack: r3(drone.screenBack),
      };
    }
    let backward;
    if (follows) {
      // Operator / pilot aim: a short lag on changes, with the subject's own
      // velocity fed forward so a steady rider stays centred.
      const sv = trackVelocity(drone.subjectTrack ??= {}, grp.focalPos, fdt);
      const goal = { x: aim.x + sv.x * style.aimLag, z: aim.z + sv.z * style.aimLag };
      const smooth = drone.aimSmooth;
      if (!smooth || manual || Math.hypot(goal.x - smooth.x, goal.z - smooth.z) > 25) {
        drone.aimSmooth = { ...goal };
      } else {
        const k = 1 - Math.exp(-dt / style.aimLag);
        smooth.x += (goal.x - smooth.x) * k;
        smooth.z += (goal.z - smooth.z) * k;
      }
      backward = [
        worldPosition.x - drone.aimSmooth.x,
        worldPosition.y - aimY,
        worldPosition.z - drone.aimSmooth.z,
      ];
    } else {
      backward = [
        bx * drone.focusDistance + lag.x,
        by * drone.focusDistance + lag.y,
        bz * drone.focusDistance + lag.z,
      ];
    }
    const length = Math.hypot(...backward);
    if (!(length > 1e-6) || (!follows && distance < 1e-6)) return { worldPosition, rotation };
    const [x, y, z] = backward.map((v) => v / length);
    // Following: a level horizon (gimbal), or the FPV airframe attitude.
    const [ux, uy, uz] = follows ? [0, 1, 0] : [rotation[3], rotation[4], rotation[5]];
    const right = [uy * z - uz * y, uz * x - ux * z, ux * y - uy * x];
    const rightLength = Math.hypot(...right);
    if (!(rightLength > 1e-6)) return { worldPosition, rotation };
    const [rx, ry, rz] = right.map((v) => v / rightLength);
    const levelRight = [rx, ry, rz];
    const levelUp = [y * rz - z * ry, z * rx - x * rz, x * ry - y * rx];
    const att = follows ? updateDroneAttitude(drone, flightAccel, rx, rz, dt, style) : null;
    const roll = att ? att.roll : 0, pitch = att ? att.pitch : 0;
    if (state.flightDebug) {
      state.flightDebug.aim = p3({ ...drone.aimSmooth, y: aimY });
      state.flightDebug.roll = r3(roll); state.flightDebug.pitch = r3(pitch);
    }
    // Roll about the view axis (positive = right side down), then pitch about
    // the right axis (positive = nose down, looking lower).
    const cos = Math.cos(roll), sin = Math.sin(roll);
    const rolledRight = levelRight.map((v, i) => v * cos - levelUp[i] * sin);
    const rolledUp = levelUp.map((v, i) => v * cos + levelRight[i] * sin);
    const back = [x, y, z];
    const pc = Math.cos(pitch), ps = Math.sin(pitch);
    return {
      worldPosition,
      rotation: [
        ...rolledRight,
        ...rolledUp.map((v, i) => v * pc - back[i] * ps),
        ...back.map((v, i) => v * pc + rolledUp[i] * ps),
      ],
    };
  }

  function cameraQuaternion(m) {
    // Camera axes are the columns of the rotation matrix.
    const trace = m[0] + m[4] + m[8];
    if (trace > 0) {
      const s = 2 * Math.sqrt(1 + trace);
      return [(m[5] - m[7]) / s, (m[6] - m[2]) / s, (m[1] - m[3]) / s, s / 4];
    }
    const i = m[0] >= m[4] && m[0] >= m[8] ? 0 : m[4] >= m[8] ? 1 : 2;
    const j = (i + 1) % 3, k = (i + 2) % 3;
    const s = 2 * Math.sqrt(1 + m[4 * i] - m[4 * j] - m[4 * k]);
    const q = [0, 0, 0, (m[j * 3 + k] - m[k * 3 + j]) / s];
    q[i] = s / 4;
    q[j] = (m[i * 3 + j] + m[j * 3 + i]) / s;
    q[k] = (m[i * 3 + k] + m[k * 3 + i]) / s;
    return q;
  }

  function cameraAxes([x, y, z, w]) {
    return [
      1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y),
      2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x),
      2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y),
    ];
  }

  function cameraFacingDot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  }

  function turnCameraTowards(previous, facing, dt) {
    const alignment = cameraFacingDot(previous, facing);
    const halfTurn = Math.acos(clamp(Math.abs(alignment), 0, 1));
    if (halfTurn < 0.002) return facing;
    const t = Math.min(1 - Math.exp(-dt / 0.13), Math.PI * dt / (2 * halfTurn));
    const a = Math.sin((1 - t) * halfTurn) / Math.sin(halfTurn);
    const b = Math.sign(alignment || 1) * Math.sin(t * halfTurn) / Math.sin(halfTurn);
    return facing.map((v, i) => previous[i] * a + v * b);
  }

  function droneGroundAt(tiles, x, z) {
    try {
      if (!tiles?.tileAt?.(x, z)) return NaN;
      const land = tiles.getLand?.(x, z);
      const surface = land?.getSurfaceHeight?.(x, z);
      if (Number.isFinite(surface)) return surface;
      const height = tiles.heightAt?.(x, z);
      return Number.isFinite(height) ? height : NaN;
    } catch {
      return NaN;
    }
  }

  function advanceTeleportFlyover(frame, previous, flight, dt) {
    const tiles = window.btApp?.tiles;
    if (typeof tiles?.tileAt !== 'function' || typeof tiles?.heightAt !== 'function') return false;
    const from = previous.position, goal = frame.goal;
    const dx = goal.x - from.x, dz = goal.z - from.z;
    const distance = Math.hypot(dx, dz);
    const tx = distance > 0.01 ? dx / distance : 0;
    const tz = distance > 0.01 ? dz / distance : 0;
    let highest = droneGroundAt(tiles, from.x, from.z);
    const position = { ...from };
    let waiting = !Number.isFinite(highest);

    if (distance < 4) flight.landing = true;
    const pace = flight.landing ? 25 : clamp(distance * 0.9, 25, flight.cruise);
    flight.speed += (pace - flight.speed) * (1 - Math.exp(-dt / 0.8));

    if (!waiting) {
      // Inspect a wider corridor for altitude, then verify every actual
      // movement step separately. Unknown terrain is a streaming boundary.
      const lookAhead = Math.min(distance, 130);
      for (let d = 10; d <= lookAhead; d += 10) {
        const height = droneGroundAt(tiles, from.x + tx * d, from.z + tz * d);
        if (!Number.isFinite(height)) break;
        highest = Math.max(highest, height);
      }
      if (from.y >= highest + 54.5) flight.departed = true;
      const requested = flight.departed || flight.landing ? Math.min(distance, flight.speed * dt) : 0;
      const samples = Math.ceil(requested / 2);
      let advance = 0;
      let stepGround = droneGroundAt(tiles, from.x, from.z);
      const clearance = flight.landing ? 0.65 : 1.5;
      for (let i = 1; i <= samples; i++) {
        const d = requested * i / samples;
        const height = droneGroundAt(tiles, from.x + tx * d, from.z + tz * d);
        if (!Number.isFinite(height)) {
          waiting = advance === 0;
          break;
        }
        highest = Math.max(highest, height);
        if (from.y < height + clearance) break;
        stepGround = Math.max(stepGround, height);
        advance = d;
      }
      position.x += tx * advance;
      position.z += tz * advance;
      const wantedY = flight.landing ? Math.max(goal.y, stepGround + clearance) : highest + 55;
      position.y += clamp((wantedY - from.y) * dt * 2, -24 * dt, 32 * dt);
      if (advance > 0) position.y = Math.max(position.y, stepGround + clearance);
      if (flight.landing && distance - advance < 0.35) {
        const groundAtGoal = droneGroundAt(tiles, goal.x, goal.z);
        const landingY = Math.max(goal.y, groundAtGoal + clearance);
        if (Math.abs(position.y - landingY) < 0.35) {
          frame.position = { ...goal, y: landingY };
          return false;
        }
      }
    }

    flight.wait = waiting ? flight.wait + dt : 0;
    if (flight.wait > 2.5) return false;
    const pitch = Math.PI / 13;
    const look = flight.landing || distance < 0.01 ? frame.goalFacing : cameraQuaternion([
      -tz, 0, tx,
      tx * Math.sin(pitch), Math.cos(pitch), tz * Math.sin(pitch),
      -tx * Math.cos(pitch), Math.sin(pitch), -tz * Math.cos(pitch),
    ]);
    frame.position = position;
    frame.facing = turnCameraTowards(previous.facing, look, dt);
    frame.flyover = flight;
    frame.moving = true;
    return true;
  }

  function glideCameraPose(pose, tracking) {
    const stamp = nowMs();
    const position = { ...pose.worldPosition };
    const facing = cameraQuaternion(pose.rotation);
    const previous = state.cameraGlide;
    const frame = {
      stamp, tracking, goal: position, position, facing, goalFacing: facing,
      offset: { x: 0, y: 0, z: 0 }, turning: false,
    };
    state.cameraGlide = frame;
    if (!previous || !(tracking || previous.tracking || previous.moving)) return pose;

    const dt = clamp((stamp - previous.stamp) / 1000, 0.001, 0.05);
    const jump = Math.hypot(position.x - previous.goal.x, position.y - previous.goal.y,
      position.z - previous.goal.z);
    if (jump >= 250) frame.relocated = true;
    if (jump >= 250 || previous.flyover) {
      if (tracking && S.droneTeleportFlyover === true && (S.cameraBehavior === 'drone' || soloDroneEnabled())) {
        const flight = jump >= 250
          ? { cruise: clamp(jump / 38, 35, 380), speed: 0, wait: 0, departed: false, landing: false }
          : previous.flyover;
        if (advanceTeleportFlyover(frame, previous, flight, dt)) {
          return { worldPosition: frame.position, rotation: cameraAxes(frame.facing) };
        }
        if (frame.position !== position) {
          frame.facing = turnCameraTowards(previous.facing, facing, dt);
          frame.turning = true;
          frame.moving = true;
          return { worldPosition: frame.position, rotation: cameraAxes(frame.facing) };
        }
      }
      return pose;
    }
    const changedMode = tracking !== previous.tracking;
    const offset = changedMode || jump > Math.max(0.65, 32 * dt)
      ? { x: previous.position.x - position.x, y: previous.position.y - position.y,
          z: previous.position.z - position.z }
      : previous.offset;
    const distance = Math.hypot(offset.x, offset.y, offset.z);
    if (distance > 0.005) {
      // Carry a sudden displacement as an offset and let it decay while
      // normal flight continues. Limit correction speed for ordinary transitions.
      const remaining = 1 - Math.min(1 - Math.exp(-dt / 0.32), 30 * dt / distance);
      frame.offset = { x: offset.x * remaining, y: offset.y * remaining, z: offset.z * remaining };
      frame.position = { x: position.x + frame.offset.x, y: position.y + frame.offset.y,
        z: position.z + frame.offset.z };
    }

    const rawTurn = 2 * Math.acos(clamp(Math.abs(cameraFacingDot(previous.goalFacing, facing)), 0, 1));
    let rotation = pose.rotation;
    if (changedMode || previous.turning || rawTurn > Math.max(0.09, 3 * dt)) {
      frame.facing = turnCameraTowards(previous.facing, facing, dt);
      frame.turning = frame.facing !== facing;
      if (frame.turning) rotation = cameraAxes(frame.facing);
    }
    frame.moving = distance > 0.005 || frame.turning;
    return { worldPosition: frame.position, rotation };
  }

  function applyDroneLensClearance(pose, tiles, near, projection, frame, previous) {
    // Keep the rendered clearance out of the glide's goal and velocity history.
    // Nearby terrain can change abruptly, especially as tiles finish loading.
    const position = { ...pose.worldPosition };
    clearDroneGround(position, tiles, pose.rotation, near, projection);
    const dt = clamp((frame.stamp - (previous?.stamp ?? frame.stamp)) / 1000, 0, 0.1);
    const previousLift = !frame.relocated ? (previous?.lensLift ?? 0) : 0;
    const requiredLift = position.y - pose.worldPosition.y;
    frame.lensLift = Math.max(requiredLift, previousLift * Math.exp(-dt / 0.28));
    if (requiredLift === 0 && frame.lensLift < 0.001) return pose;
    position.y = pose.worldPosition.y + frame.lensLift;
    return { ...pose, worldPosition: position };
  }

  function trackedCameraPose(worldPosition, rotation, cam, near = cam?.near) {
    const tracking = cameraTrackingActive();
    const grp = tracking ? resolveCameraGroup() : undefined;
    const projection = droneScreenProjection(cam);
    const pose = grp === undefined ? { worldPosition, rotation }
      : computeCameraPose(worldPosition, rotation, grp, projection);
    const previous = state.cameraGlide;
    const result = glideCameraPose(pose, tracking && grp !== undefined);
    const tiles = window.btApp?.tiles;
    let final = result;
    if (grp && (grp.solo || S.cameraBehavior === 'drone') &&
        droneTerrainAvailable(tiles, grp.routeRider?.sim)) {
      // The final glide can take a line between two otherwise safe poses.
      final = applyDroneLensClearance(result, tiles, near, projection, state.cameraGlide, previous);
    }
    const debug = state.flightDebug;
    state.flightDebug = null;
    if (debug) {
      try {
        const r = final.rotation;
        debug.out = p3(final.worldPosition);
        debug.fwd = [r3(-r[6]), r3(-r[7]), r3(-r[8])];
        debug.glide = p3(state.cameraGlide?.offset);
        debug.lens = r3(state.cameraGlide?.lensLift);
        debug.clk = state.frameClock;
        recordFlight(debug);
      } catch {}
    }
    return final;
  }

  function installRcUpdateHook(rc) {
    if (cleanedUp || !rc || typeof rc.update !== 'function' || hookedRc === rc) return;
    if (hookedRc && prevRcUpdate && hookedRc.update === wrappedRcUpdate) {
      try { hookedRc.update = prevRcUpdate; } catch {}
    }
    hookedRc = rc;
    prevRcUpdate = rc.update;
    gameDtAcc = 0;
    gameDtAt = 0;
    wrappedRcUpdate = function (dt) {
      if (typeof dt === 'number' && dt > 0 && dt < 5) {
        gameDtAcc += dt;
        gameDtAt = nowMs();
      }
      return prevRcUpdate.apply(this, arguments);
    };
    rc.update = wrappedRcUpdate;
    log('hooked btApp.riderController.update (game clock)');
  }

  function installCamUpdateHook(cam) {
    if (cleanedUp || !cam || typeof cam.update !== 'function' || hookedCam === cam) return;
    if (hookedCam && prevCamUpdate && hookedCam.update === wrappedCamUpdate) {
      try { hookedCam.update = prevCamUpdate; } catch {}
    }
    state.drone = null;
    hookedCam = cam;
    prevCamUpdate = cam.update;

    wrappedCamUpdate = function (params) {
      if (
        cleanedUp ||
        inEngineRender ||
        state.hideFocalRider ||
        !params ||
        !params.worldPosition ||
        !params.rotation ||
        params.rotation.length < 9
      ) {
        if (state.hideFocalRider && !inEngineRender) state.cameraGlide = null;
        return prevCamUpdate.call(this, params);
      }

      const pose = trackedCameraPose(params.worldPosition, params.rotation, this, params.near);
      camShiftedThisFrame = true;
      return prevCamUpdate.call(this, { ...params, ...pose });
    };
    cam.update = wrappedCamUpdate;
    log('hooked btApp.camera.update');
  }

  const focalOutline = createFocalOutline(log);

  function installCameraHook(eng) {
    if (cleanedUp || !eng || typeof eng.render !== 'function' || hookedEng === eng) return;
    if (hookedEng && prevRender && hookedEng.render === wrappedRender) {
      try { hookedEng.render = prevRender; } catch {}
    }
    hookedEng = eng;
    prevRender = eng.render;

    wrappedRender = function (fs, rq) {
      if (cleanedUp) {
        return prevRender.call(this, fs, rq);
      }
      const renderScene = () => prevRender.call(this, fs, rq);
      const renderWithOutline = () => focalOutlineEnabled()
        ? focalOutline.render(this, fs, rq, window.btApp?.riderController, renderScene, S.focalOutlineColor)
        : renderScene();
      state.hideFocalRider = !!(fs && fs.rig && fs.rig.hideFocalRider);
      const cam = fs && fs.camera;
      if (cam && hookedCam !== cam) {
        installCamUpdateHook(cam);
      }

      const alreadyShifted = camShiftedThisFrame;
      camShiftedThisFrame = false;

      if (alreadyShifted || (!cameraTrackingActive() && !state.cameraGlide?.moving && !state.cameraGlide?.tracking) || state.hideFocalRider || !cam || typeof cam.update !== 'function' || !cam.view) {
        inEngineRender = true;
        try {
          return renderWithOutline();
        } finally {
          inEngineRender = false;
        }
      }

      // Fallback path (e.g. first frame before cam.update ran, or synthetic render calls)
      const v = cam.view;
      const origRot = [v[0], v[4], v[8], v[1], v[5], v[9], v[2], v[6], v[10]];
      const origWp = { x: cam.worldPosition.x, y: cam.worldPosition.y, z: cam.worldPosition.z };
      const origState = {
        worldPosition: origWp,
        rotation: origRot,
        fov: cam.fov,
        aspect: cam.aspect,
        near: cam.near,
        far: cam.far,
        zoom: cam.zoom,
        origin: fs.origin,
      };
      const pose = trackedCameraPose(origWp, origRot, cam);

      inEngineRender = true;
      try {
        try {
          cam.update({
            ...pose,
            fov: cam.fov,
            aspect: cam.aspect,
            near: cam.near,
            far: cam.far,
            zoom: cam.zoom,
            origin: fs.origin,
          });
        } catch {}
        return renderWithOutline();
      } finally {
        try { cam.update(origState); } catch {}
        inEngineRender = false;
      }
    };
    eng.render = wrappedRender;
    log('hooked engine.render');
  }

  // ---- Native-styled Biketerra HUD pill (mounted beside the Public/Solo toggle in `.zone-people`) + anchored popover ----
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'list-pill hud-pill bg-dark gs-chip gs-chip-hidden';
  chip.title = 'Group Spectate — click for controls, or Ctrl+click a group header';

  const chipDot = document.createElement('span');
  chipDot.className = 'gs-dot';
  const chipLbl = document.createElement('span');
  chipLbl.className = 'gs-chip-lbl';
  chipLbl.textContent = 'Group Cam';
  chip.append(chipDot, chipLbl);

  const panel = document.createElement('div');
  panel.className = 'gs-panel';

  const statusEl = document.createElement('div');
  statusEl.className = 'gs-status';

  const framingFixedBtn = document.createElement('button');
  framingFixedBtn.type = 'button';
  framingFixedBtn.className = 'gs-btn';
  framingFixedBtn.textContent = 'Fixed dist';

  const framingAutoBtn = document.createElement('button');
  framingAutoBtn.type = 'button';
  framingAutoBtn.className = 'gs-btn';
  framingAutoBtn.textContent = 'Auto pull-back';

  const trackClusterBtn = document.createElement('button');
  trackClusterBtn.type = 'button';
  trackClusterBtn.className = 'gs-btn';
  trackClusterBtn.textContent = 'Live 25m pack';

  const trackDomBtn = document.createElement('button');
  trackDomBtn.type = 'button';
  trackDomBtn.className = 'gs-btn';
  trackDomBtn.textContent = 'Clicked group';

  const gapSlider = document.createElement('input');
  gapSlider.type = 'range';
  gapSlider.min = '10';
  gapSlider.max = '60';
  gapSlider.step = '5';
  const gapVal = document.createElement('span');
  gapVal.className = 'gs-val';

  const pullBackSlider = document.createElement('input');
  pullBackSlider.type = 'range';
  pullBackSlider.min = '0.5';
  pullBackSlider.max = '4.0';
  pullBackSlider.step = '0.1';
  const pullBackVal = document.createElement('span');
  pullBackVal.className = 'gs-val';

  const slideSlider = document.createElement('input');
  slideSlider.type = 'range';
  slideSlider.min = '0';
  slideSlider.max = '2.5';
  slideSlider.step = '0.1';
  const slideVal = document.createElement('span');
  slideVal.className = 'gs-val';

  const smoothSlider = document.createElement('input');
  smoothSlider.type = 'range';
  smoothSlider.min = '0.02';
  smoothSlider.max = '1.00';
  smoothSlider.step = '0.01';
  const smoothVal = document.createElement('span');
  smoothVal.className = 'gs-val';

  const groupsWrap = document.createElement('div');
  groupsWrap.className = 'gs-groups';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'gs-btn danger';
  stopBtn.textContent = 'Stop (Esc)';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'gs-close-btn';
  closeBtn.title = 'Close';
  closeBtn.textContent = '\u00d7';

  const head = document.createElement('div');
  head.className = 'gs-head';
  const titleSpan = document.createElement('span');
  titleSpan.textContent = 'Group Spectate';
  head.append(titleSpan, closeBtn);

  const hint = document.createElement('div');
  hint.className = 'gs-hint';
  hint.textContent = 'Ctrl+click a group header in the rider list, or pick a live cluster below.';

  const behaviorSeg = document.createElement('div');
  behaviorSeg.className = 'gs-seg';
  behaviorSeg.setAttribute('role', 'group');
  behaviorSeg.setAttribute('aria-label', 'Camera behavior');
  const nativeBtn = document.createElement('button');
  nativeBtn.type = 'button';
  nativeBtn.className = 'gs-btn';
  nativeBtn.textContent = 'Native';
  const droneBtn = document.createElement('button');
  droneBtn.type = 'button';
  droneBtn.className = 'gs-btn';
  droneBtn.textContent = 'Drone';
  behaviorSeg.append(nativeBtn, droneBtn);

  const soloDroneBtn = document.createElement('button');
  soloDroneBtn.type = 'button';
  soloDroneBtn.className = 'gs-btn';
  soloDroneBtn.textContent = 'Solo Drone';
  soloDroneBtn.title = 'Use the drone while watching a single rider';

  const shortcutBtn = document.createElement('button');
  shortcutBtn.type = 'button';
  shortcutBtn.className = 'gs-btn';
  shortcutBtn.textContent = 'Route shortcuts';
  shortcutBtn.title = 'Use upcoming route geometry to cut across bends';

  const speedShortcutBtn = document.createElement('button');
  speedShortcutBtn.type = 'button';
  speedShortcutBtn.className = 'gs-btn';
  speedShortcutBtn.textContent = 'Speed-based shortcuts';
  speedShortcutBtn.title = 'Cut bends less at low speeds. Turn off to always use the full shortcut.';

  const teleportFlyoverBtn = document.createElement('button');
  teleportFlyoverBtn.type = 'button';
  teleportFlyoverBtn.className = 'gs-btn';
  teleportFlyoverBtn.textContent = 'Teleport flyover';
  teleportFlyoverBtn.title = 'Fly over the terrain after a long relocation. Turn off to jump to the rider.';

  const obstacleBtn = document.createElement('button');
  obstacleBtn.type = 'button';
  obstacleBtn.className = 'gs-btn';
  obstacleBtn.textContent = 'Avoid obstacles';
  obstacleBtn.title = 'Dodge objects and ease above rising terrain';

  const framingSeg = document.createElement('div');
  framingSeg.className = 'gs-seg';
  framingSeg.append(framingFixedBtn, framingAutoBtn);

  const trackSeg = document.createElement('div');
  trackSeg.className = 'gs-seg';
  trackSeg.append(trackClusterBtn, trackDomBtn);

  const gapRow = document.createElement('div');
  gapRow.className = 'gs-range-row';
  const gapLbl = document.createElement('label');
  gapLbl.textContent = 'Group gap (drop)';
  gapRow.append(gapLbl, gapSlider, gapVal);

  const pullRow = document.createElement('div');
  pullRow.className = 'gs-range-row';
  const pullLbl = document.createElement('label');
  pullLbl.textContent = 'Pull-back scale';
  pullRow.append(pullLbl, pullBackSlider, pullBackVal);

  const slideRow = document.createElement('div');
  slideRow.className = 'gs-range-row';
  const slideLbl = document.createElement('label');
  slideLbl.textContent = 'Slide speed';
  slideRow.append(slideLbl, slideSlider, slideVal);

  const smoothRow = document.createElement('div');
  smoothRow.className = 'gs-range-row';
  const smoothLbl = document.createElement('label');
  smoothLbl.textContent = 'Smoothing';
  smoothRow.append(smoothLbl, smoothSlider, smoothVal);

  // ---- Focal-anchored Group View pill (mounted to the left of `Group Cam` in the people-zone pill row) ----
  const GROUP_VIEW_SVG =
    '<svg class="gs-ego-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="8" r="3"></circle>' +
    '<path d="M6.5 19v-1.2a4.5 4.5 0 0 1 4.5-4.5h2a4.5 4.5 0 0 1 4.5 4.5V19"></path>' +
    '<circle cx="5.2" cy="10.2" r="2.1"></circle>' +
    '<path d="M1.8 19v-.8a3.2 3.2 0 0 1 3.2-3.2h.5"></path>' +
    '<circle cx="18.8" cy="10.2" r="2.1"></circle>' +
    '<path d="M22.2 19v-.8a3.2 3.2 0 0 0-3.2-3.2h-.5"></path>' +
    '</svg>';

  const egoChip = document.createElement('button');
  egoChip.type = 'button';
  egoChip.className = 'list-pill hud-pill bg-dark gs-chip gs-ego-chip gs-chip-hidden';
  egoChip.setAttribute('aria-label', 'Group View (follow current rider)');
  egoChip.setAttribute('aria-pressed', 'false');
  egoChip.title = 'Group View — follow group around current rider (LB + Right Power)';
  egoChip.innerHTML = GROUP_VIEW_SVG;
  const egoChipCount = document.createElement('span');
  egoChipCount.className = 'gs-ego-count';
  egoChipCount.textContent = '';
  egoChip.append(egoChipCount);
  egoChip.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFocalGroup();
  });

  const egoPanelBtn = document.createElement('button');
  egoPanelBtn.type = 'button';
  egoPanelBtn.className = 'gs-btn gs-ego-btn';
  egoPanelBtn.textContent = 'Follow Current Rider\u2019s Group';
  egoPanelBtn.addEventListener('click', (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    toggleFocalGroup();
    refreshClustersList();
  });

  const outlineStatus = document.createElement('div');
  outlineStatus.className = 'gs-hint';
  outlineStatus.hidden = true;

  panel.append(head, hint, statusEl, outlineStatus, egoPanelBtn, behaviorSeg, soloDroneBtn, shortcutBtn, speedShortcutBtn, teleportFlyoverBtn, obstacleBtn, framingSeg, trackSeg, gapRow, pullRow, slideRow, smoothRow, groupsWrap, stopBtn);
  document.body.append(panel);

  // Biketerra's people zone (Dec 2026 HUD): a flex column whose first child is the
  // right-aligned `label.presence-toggle` (Public / Solo), followed by `.people-box`.
  // The pills sit on the toggle's line, just left of it, in an absolutely positioned
  // row so the game's column layout (and its rider-list scrolling) stays untouched.
  const pillRow = document.createElement('div');
  pillRow.className = 'gs-pill-row';
  let observedPresence = null;
  const presenceObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => placePillRow())
    : null;

  function findPeopleZone() {
    return document.querySelector('.hud-zone.zone-people');
  }

  function placePillRow() {
    const zone = pillRow.parentElement;
    const presence = zone ? zone.querySelector(':scope > .presence-toggle') : null;
    if (presence !== observedPresence && presenceObserver) {
      if (observedPresence) presenceObserver.unobserve(observedPresence);
      if (presence) presenceObserver.observe(presence);
    }
    observedPresence = presence;
    const beside = !!(presence && presence.offsetWidth > 0);
    pillRow.classList.toggle('gs-beside-presence', beside);
    if (beside) {
      pillRow.style.setProperty('--gs-presence-w', presence.offsetWidth + 'px');
      pillRow.style.setProperty('--gs-presence-h', presence.offsetHeight + 'px');
      pillRow.style.setProperty('--gs-presence-top', presence.offsetTop + 'px');
    }
  }

  function ensureChipMounted() {
    if (cleanedUp) return;
    const zone = findPeopleZone();
    if (zone) {
      zone.classList.add('gs-people-zone');
      chip.classList.remove('gs-chip-floating', 'gs-chip-hidden');
      egoChip.classList.remove('gs-chip-floating', 'gs-chip-hidden');
      if (egoChip.parentElement !== pillRow || chip.parentElement !== pillRow || egoChip.nextElementSibling !== chip) {
        pillRow.append(egoChip, chip);
      }
      if (pillRow.parentElement !== zone) zone.append(pillRow);
      placePillRow();
      return;
    }
    // If Biketerra's people zone isn't mounted yet, only show fallback floating chip once btApp is live
    if (pillRow.parentElement) pillRow.remove();
    if (chip.parentElement !== document.body) {
      document.body.append(chip);
    }
    chip.classList.add('gs-chip-floating');
    chip.classList.toggle('gs-chip-hidden', !window.btApp);
    if (egoChip.parentElement) egoChip.remove();
  }

  function positionPanel() {
    if (!panel.classList.contains('open')) return;
    if (typeof chip.getBoundingClientRect !== 'function') return;
    const rect = chip.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    const zone = chip.closest ? chip.closest('.hud-zone.zone-people') : null;
    const anchor = (zone && typeof zone.getBoundingClientRect === 'function')
      ? zone.getBoundingClientRect()
      : rect;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const pad = 8;
    const gap = 6;
    const panelW = panel.offsetWidth || 300;
    const rightEdge = (anchor && anchor.right > 0) ? anchor.right : rect.right;
    const left = Math.max(pad, Math.min(vw - panelW - pad, rightEdge - panelW));
    const top = Math.max(pad, rect.bottom + gap);
    panel.style.left = Math.round(left) + 'px';
    panel.style.right = 'auto';
    panel.style.top = Math.round(top) + 'px';
    panel.style.maxHeight = Math.max(180, Math.round(vh - top - pad)) + 'px';
  }

  function setPanelOpen(open) {
    panel.classList.toggle('open', !!open);
    chip.classList.toggle('open', !!open);
    if (open) {
      refreshClustersList();
      positionPanel();
    }
  }

  const onDocOutsideClick = (e) => {
    if (!panel.classList.contains('open')) return;
    if (e.ctrlKey || e.metaKey) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    if ((path && (path.includes(panel) || path.includes(chip) || path.includes(egoChip))) || panel.contains(e.target) || chip.contains(e.target) || egoChip.contains(e.target)) {
      return;
    }
    setPanelOpen(false);
  };
  let routeDrag = false;

  function onRouteCameraInput(event) {
    if (event.type === 'pointerup' || event.type === 'pointercancel') {
      routeDrag = false;
      if (state.drone) state.drone.captureBearing = false;
      return;
    }
    const drone = state.drone;
    if (!drone || state.hideFocalRider ||
        !(soloDroneEnabled() || (state.active && S.cameraBehavior === 'drone'))) return;
    if (event.type !== 'wheel' && event.type !== 'pointerdown' && !event.buttons) {
      routeDrag = false;
      return;
    }
    const ui = event.target?.closest?.('button, input, select, textarea, a, [contenteditable], [role="dialog"], .gs-panel');
    const onScene = !ui && (document.pointerLockElement?.tagName === 'CANVAS' ||
      event.composedPath?.().some((element) => element.tagName === 'CANVAS') ||
      document.elementFromPoint(event.clientX, event.clientY)?.tagName === 'CANVAS');
    if (event.type === 'wheel') {
      if (!onScene) return;
      if (event.deltaY) {
        drone.nativeZoomUntil = nowMs() + 450;
        if (drone.singleZoomBase !== undefined) {
          const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 200 : 1);
          const radius = drone.singleZoomRadius ?? drone.singleZoomBase;
          if (Number.isFinite(radius)) {
            drone.singleZoomRadius = clamp(radius * Math.exp(clamp(pixels, -400, 400) * 0.001), 0.55, 120);
          }
        }
      }
      return;
    }
    if (event.type === 'pointerdown') {
      routeDrag = onScene;
      return;
    }
    if ((routeDrag || onScene) && (event.movementX || event.movementY)) {
      drone.nativeDragUntil = nowMs() + 250;
      drone.captureBearing = true;
      const shot = drone.routeShot;
      if (shot && event.type === 'pointermove' && event.movementY) {
        const floor = shot.minHeight ?? 0.6;
        const height = Math.max(floor, shot.height);
        shot.height = clamp(height + clamp(event.movementY, -120, 120) * 0.035, floor, floor + 70);
      }
    }
  }

  const routeCameraEvents = ['pointerdown', 'pointerup', 'pointercancel', 'pointermove', 'mousemove', 'wheel'];
  for (const type of routeCameraEvents) {
    window.addEventListener(type, onRouteCameraInput, { capture: true, passive: true });
  }

  document.addEventListener('click', onDocOutsideClick, false);

  const onResize = () => positionPanel();
  window.addEventListener('resize', onResize);

  ensureChipMounted();
  const quickMountTimer = setTimeout(ensureChipMounted, 150);

  chip.addEventListener('click', () => {
    setPanelOpen(!panel.classList.contains('open'));
  });
  closeBtn.addEventListener('click', () => setPanelOpen(false));
  stopBtn.addEventListener('click', stopGroupSpectate);

  async function saveSetting(key, val) {
    S[key] = val;
    syncUi();
    try { await terra.settings.set(key, val); } catch {}
  }

  nativeBtn.addEventListener('click', () => saveSetting('cameraBehavior', 'native'));
  droneBtn.addEventListener('click', () => saveSetting('cameraBehavior', 'drone'));
  soloDroneBtn.addEventListener('click', () => saveSetting('soloDrone', S.soloDrone !== true));
  shortcutBtn.addEventListener('click', () => saveSetting('droneRouteShortcuts', S.droneRouteShortcuts === false));
  speedShortcutBtn.addEventListener('click', () => saveSetting('droneSpeedShortcuts', S.droneSpeedShortcuts === false));
  teleportFlyoverBtn.addEventListener('click', () => saveSetting('droneTeleportFlyover', S.droneTeleportFlyover !== true));
  obstacleBtn.addEventListener('click', () => saveSetting('droneAvoidObstacles', S.droneAvoidObstacles !== true));
  framingFixedBtn.addEventListener('click', () => saveSetting('framingMode', 'fixed'));
  framingAutoBtn.addEventListener('click', () => saveSetting('framingMode', 'auto'));
  trackDomBtn.addEventListener('click', () => saveSetting('trackMode', 'dom'));
  trackClusterBtn.addEventListener('click', () => saveSetting('trackMode', 'cluster'));
  gapSlider.addEventListener('input', () => {
    S.clusterRadius = Number(gapSlider.value);
    gapVal.textContent = Math.round(S.clusterRadius) + ' m';
  });
  gapSlider.addEventListener('change', () => saveSetting('clusterRadius', Number(gapSlider.value)));
  pullBackSlider.addEventListener('input', () => {
    S.pullBackFactor = Number(pullBackSlider.value);
    pullBackVal.textContent = S.pullBackFactor.toFixed(1) + 'x';
  });
  pullBackSlider.addEventListener('change', () => saveSetting('pullBackFactor', Number(pullBackSlider.value)));
  slideSlider.addEventListener('input', () => {
    S.slideDuration = Number(slideSlider.value);
    slideVal.textContent = S.slideDuration <= 0.01 ? 'Off' : S.slideDuration.toFixed(1) + ' s';
  });
  slideSlider.addEventListener('change', () => saveSetting('slideDuration', Number(slideSlider.value)));
  smoothSlider.addEventListener('input', () => {
    S.smoothing = Number(smoothSlider.value);
    smoothVal.textContent = S.smoothing.toFixed(2);
  });
  smoothSlider.addEventListener('change', () => saveSetting('smoothing', Number(smoothSlider.value)));

  function getFocalGroupCount(rc) {
    if (!rc) return null;
    const entries = allBtRiders(rc);
    if (!entries.length) return null;
    const anchor = entries.find((e) => e.isFocal) || (rc.ego ? entries.find((e) => e.r === rc.ego) : null);
    if (!anchor) return null;
    const radius = clamp(S.clusterRadius, 3, 200);
    return ridersWithinRadius(entries, anchor, radius).length;
  }

  function updateOutlineStatus() {
    if (outlineStatus.hidden) return;
    const detail = focalOutlineEnabled() ? focalOutline.status : 'Waiting for Group Cam or Solo Drone';
    const status = 'Focal outline · ' + detail;
    if (outlineStatus.textContent !== status) outlineStatus.textContent = status;
  }

  function syncUi() {
    outlineStatus.hidden = S.focalRiderOutline !== true;
    updateOutlineStatus();

    const rc = window.btApp && window.btApp.riderController;
    const isFocalMode = state.active && state.anchorMode === 'focal';
    const isPackMode = state.active && state.anchorMode === 'pack';
    const egoAnchored = isFocalEgo(rc);
    if (isFocalMode) {
      state.label = egoAnchored ? 'My Group' : 'Focal Group';
    }
    const focalCount = isFocalMode
      ? (state.lastMemberCount || getFocalGroupCount(rc) || 1)
      : getFocalGroupCount(rc);

    chip.classList.toggle('active', isPackMode);
    chipLbl.textContent = isPackMode
      ? `Group \u00b7 ${state.lastMemberCount || '?'}`
      : 'Group Cam';

    egoChip.classList.toggle('active', isFocalMode);
    egoChip.setAttribute('aria-pressed', isFocalMode ? 'true' : 'false');
    egoChipCount.textContent = focalCount != null ? String(focalCount) : '';
    const countLabel = focalCount != null ? `${focalCount} rider${focalCount === 1 ? '' : 's'}` : 'current rider';
    egoChip.title = isFocalMode
      ? `Group View ON (${countLabel} around ${state.focalLabel || 'current rider'}) \u2014 click to exit`
      : `Group View (${countLabel}) \u2014 follow group around current rider (LB + Right Power)`;

    egoPanelBtn.classList.toggle('on', isFocalMode);
    egoPanelBtn.textContent = isFocalMode
      ? `Following ${egoAnchored ? 'My' : 'Focal'} Group (${focalCount || 1})`
      : `Follow ${egoAnchored ? 'My' : 'Focal'} Group${focalCount != null ? ` (${focalCount})` : ''}`;

    const focalTxt = state.focalLabel ? ` \u00b7 focal: ${state.focalLabel}` : '';
    statusEl.classList.toggle('active', state.active || soloDroneEnabled());
    statusEl.textContent = state.active
      ? `${state.label} \u00b7 ${state.lastMemberCount} rider${state.lastMemberCount === 1 ? '' : 's'}${focalTxt} \u00b7 ${state.lastSpread.toFixed(1)} m radius \u00b7 +${(state.smoothBack + (state.drone?.screenBack ?? 0)).toFixed(1)} m`
      : soloDroneEnabled() ? 'Solo Drone is following the current rider.' : 'Inactive \u2014 watching single rider normally.';
    const droneOn = S.cameraBehavior === 'drone';
    nativeBtn.classList.toggle('on', !droneOn);
    droneBtn.classList.toggle('on', droneOn);
    nativeBtn.setAttribute('aria-pressed', String(!droneOn));
    droneBtn.setAttribute('aria-pressed', String(droneOn));
    const shortcutsOn = S.droneRouteShortcuts !== false;
    const soloOn = S.soloDrone === true;
    soloDroneBtn.classList.toggle('on', soloOn);
    soloDroneBtn.setAttribute('aria-pressed', String(soloOn));
    shortcutBtn.style.display = droneOn || soloOn ? '' : 'none';
    shortcutBtn.classList.toggle('on', shortcutsOn);
    shortcutBtn.setAttribute('aria-pressed', String(shortcutsOn));
    const speedShortcutsOn = S.droneSpeedShortcuts !== false;
    speedShortcutBtn.style.display = (droneOn || soloOn) && shortcutsOn ? '' : 'none';
    speedShortcutBtn.classList.toggle('on', speedShortcutsOn);
    speedShortcutBtn.setAttribute('aria-pressed', String(speedShortcutsOn));
    const flyoverOn = S.droneTeleportFlyover === true;
    teleportFlyoverBtn.style.display = droneOn || soloOn ? '' : 'none';
    teleportFlyoverBtn.classList.toggle('on', flyoverOn);
    teleportFlyoverBtn.setAttribute('aria-pressed', String(flyoverOn));
    const avoidanceOn = S.droneAvoidObstacles === true;
    obstacleBtn.style.display = droneOn || soloOn ? '' : 'none';
    obstacleBtn.classList.toggle('on', avoidanceOn);
    obstacleBtn.setAttribute('aria-pressed', String(avoidanceOn));
    framingFixedBtn.classList.toggle('on', S.framingMode === 'fixed');
    framingAutoBtn.classList.toggle('on', S.framingMode === 'auto');
    trackDomBtn.classList.toggle('on', S.trackMode === 'dom');
    trackClusterBtn.classList.toggle('on', S.trackMode === 'cluster');
    gapSlider.value = String(clamp(S.clusterRadius, 10, 60));
    gapVal.textContent = Math.round(clamp(S.clusterRadius, 10, 60)) + ' m';
    pullBackSlider.value = String(clamp(S.pullBackFactor, 0.5, 4.0));
    pullBackVal.textContent = clamp(S.pullBackFactor, 0.5, 4.0).toFixed(1) + 'x';
    pullRow.style.display = S.framingMode === 'auto' ? '' : 'none';
    const slideSec = clamp(S.slideDuration, 0, 2.5);
    slideSlider.value = String(slideSec);
    slideVal.textContent = slideSec <= 0.01 ? 'Off' : slideSec.toFixed(1) + ' s';
    smoothSlider.value = String(clamp(S.smoothing, 0.02, 1.0));
    smoothVal.textContent = clamp(S.smoothing, 0.02, 1.0).toFixed(2);
    stopBtn.style.display = state.active ? '' : 'none';
    if (panel.classList.contains('open')) positionPanel();
  }

  function refreshClustersList() {
    if (!panel.classList.contains('open')) return;
    const app = window.btApp;
    const rc = app && app.riderController;
    groupsWrap.replaceChildren();
    if (!rc) {
      groupsWrap.append(Object.assign(document.createElement('div'), { className: 'gs-hint', textContent: 'Waiting for Biketerra engine\u2026' }));
      return;
    }
    const entries = allBtRiders(rc).filter((e) => !e.culled);
    const clusters = computeClusters(entries, clamp(S.clusterRadius, 3, 200));
    if (!clusters.length) {
      groupsWrap.append(Object.assign(document.createElement('div'), { className: 'gs-hint', textContent: 'No active riders visible.' }));
      return;
    }
    clusters.slice(0, 8).forEach((cl, idx) => {
      const names = [];
      const keys = [];
      for (const m of cl) {
        if (m.names.length) names.push(m.names[0]);
        if (m.key) keys.push(m.key);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      const isCurrent = state.active && state.anchorMode === 'pack' && keys.some((k) => state.trackedKeys.has(k));
      btn.className = 'gs-btn gs-group-btn' + (isCurrent ? ' on' : '');
      const hasFocal = cl.some((m) => m.isFocal);
      const firstLabel = cl.map((m) => {
        const cfg = m.r.config || {};
        return (cfg.first_name || cfg.name || 'Rider').trim();
      }).slice(0, 2).join(', ');
      const title = document.createElement('span');
      title.textContent = `Group ${idx + 1}${hasFocal ? ' \u2605' : ''}: ${firstLabel}${cl.length > 2 ? '\u2026' : ''}`;
      const meta = document.createElement('span');
      meta.className = 'gs-group-meta';
      meta.textContent = `${cl.length} rider${cl.length === 1 ? '' : 's'}`;
      btn.append(title, meta);
      btn.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        activateGroup({
          label: `Group ${idx + 1}`,
          names,
          keys,
        });
        refreshClustersList();
      });
      groupsWrap.append(btn);
    });
  }

  let unsubBusToggleEgo = null;
  try {
    if (terra.bus && typeof terra.bus.on === 'function') {
      unsubBusToggleEgo = terra.bus.on('group-spectate:toggle-ego', () => {
        if (!cleanedUp) toggleFocalGroup();
      });
    }
  } catch {}

  function exportHelpersForTests() {
    return {
      state,
      settings: S,
      resolveTargetGroup: (rc, opts) => resolveTargetGroup(rc, opts),
      computeShiftedWorldPos: (origWp, bx, by, bz, grp, dt) => computeShiftedWorldPos(origWp, bx, by, bz, grp, dt),
      activateGroup: (opts) => activateGroup(opts),
      activateFocalGroup: () => activateFocalGroup(),
      toggleFocalGroup: () => toggleFocalGroup(),
      stopGroupSpectate: () => stopGroupSpectate(),
      ensureChipMounted: () => ensureChipMounted(),
      syncUi: () => syncUi(),
    };
  }
  window.__terraGroupSpectateHelpers = exportHelpersForTests;

  syncUi();

  const watchTimer = setInterval(() => {
    if (panel.classList.contains('open')) updateOutlineStatus();

    ensureChipMounted();
    if (document.body.classList.contains('gs-ctrl-held')) {
      markDetectedHeaders();
    }
    refreshDomRanks();
    const app = window.btApp;
    const rc = app && app.riderController;
    if (app && app.camera && typeof app.camera.update === 'function' && hookedCam !== app.camera) {
      installCamUpdateHook(app.camera);
    }
    if (rc && typeof rc.update === 'function' && hookedRc !== rc) {
      installRcUpdateHook(rc);
    }

    if (state.active && rc) {
      const grp = resolveTargetGroup(rc, { updateTracked: false });
      if (state.anchorMode !== 'focal') {
        if (grp && grp.waitingForFocal && grp.focalCandidate) {
          ensureFocalInGroup(rc, grp.focalCandidate, false);
        } else if (grp && !grp.focalInSelected && grp.idealFocal) {
          ensureFocalInGroup(rc, grp.idealFocal, false);
        }
      }
      const focal = rc.focalRider || rc.ego;
      state.focalLabel = focal ? riderDisplayName(focal) : '';
    }

    if (state.active || panel.classList.contains('open')) {
      syncUi();
    } else if (rc) {
      const cnt = getFocalGroupCount(rc);
      egoChipCount.textContent = cnt != null ? String(cnt) : '';
      if (cnt != null) {
        egoChip.title = `Group View (${cnt} rider${cnt === 1 ? '' : 's'}) \u2014 follow group around current rider (LB + Right Power)`;
      }
    }
    refreshClustersList();

    if (!app) return;
    if (app.engine && typeof app.engine.render === 'function' && hookedEng !== app.engine) {
      installCameraHook(app.engine);
      return;
    }
    if (!app.engine && typeof app.addFeature === 'function' && featureApp !== app) {
      featureApp = app;
      try {
        app.addFeature((scope, env) => ({
          frame(fs) {
            if (fs && fs.camera && hookedCam !== fs.camera) {
              installCamUpdateHook(fs.camera);
            }
            if (env && env.engine && hookedEng !== env.engine) {
              installCameraHook(env.engine);
            }
          },
        }));
      } catch {}
    }
  }, 400);

  terra.onCleanup(() => {
    cleanedUp = true;
    focalOutline.release();
    state.active = false;
    state.exiting = false;
    state.lastFocalRider = null;
    clearTimeout(quickMountTimer);
    clearInterval(watchTimer);
    try { unsubBusToggleEgo && unsubBusToggleEgo(); } catch {}
    document.removeEventListener('click', onCaptureClick, true);
    for (const type of routeCameraEvents) window.removeEventListener(type, onRouteCameraInput, true);
    document.removeEventListener('click', onDocOutsideClick, false);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('resize', onResize);
    document.body.classList.remove('gs-ctrl-held');
    document.querySelectorAll('.gs-group-active-hdr').forEach((el) => el.classList.remove('gs-group-active-hdr'));
    document.querySelectorAll('.gs-people-zone').forEach((el) => el.classList.remove('gs-people-zone'));
    document.querySelectorAll('[data-gs-group-header]').forEach((el) => el.removeAttribute('data-gs-group-header'));
    try {
      if (hookedCam && prevCamUpdate && hookedCam.update === wrappedCamUpdate) {
        hookedCam.update = prevCamUpdate;
      }
    } catch {}
    try {
      if (hookedRc && prevRcUpdate && hookedRc.update === wrappedRcUpdate) {
        hookedRc.update = prevRcUpdate;
      }
    } catch {}
    try {
      if (hookedEng && prevRender && hookedEng.render === wrappedRender) {
        hookedEng.render = prevRender;
      }
    } catch {}
    try { if (presenceObserver) presenceObserver.disconnect(); } catch {}
    try { chip.remove(); egoChip.remove(); pillRow.remove(); panel.remove(); } catch {}
    if (window.__terraGroupSpectateHelpers === exportHelpersForTests) delete window.__terraGroupSpectateHelpers;
    log('cleaned up');
  });
})();
