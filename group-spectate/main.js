/* group-spectate v0.4.0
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
    droneRouteShortcuts: true,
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

  function allBtRiders(rc) {
    const list = [];
    const seen = new Set();
    const push = (r, isFocal) => {
      if (!r || !r.sim || !r.sim.midPosition) return;
      if (r._isTerraGhost) return;
      if (seen.has(r)) return;
      seen.add(r);
      const p = r.sim.midPosition;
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

  function resolveTargetGroup(rc, opts) {
    const updateTracked = !!(opts && opts.updateTracked);
    const entries = allBtRiders(rc);
    const focalEntry = entries.find((e) => e.isFocal) || null;
    if (!entries.length) return null;

    const radius = clamp(S.clusterRadius, 3, 200);

    // Focal-anchored mode: always follow the <clusterRadius> group around the current ego/focalRider.
    // Never switches focalRider away; if others leave or drop, the camera stays with ego/focalRider.
    if (state.anchorMode === 'focal') {
      const anchor = focalEntry || (rc.ego ? entries.find((e) => e.r === rc.ego) : null);
      if (!anchor) return null;

      const wakeR2 = (radius * 2.5) * (radius * 2.5);
      let hasCulledNear = false;
      const activeEntries = [];
      for (const e of entries) {
        if (!e.culled || e.r === anchor.r) {
          activeEntries.push(e);
          continue;
        }
        const dx = e.pos.x - anchor.pos.x;
        const dy = e.pos.y - anchor.pos.y;
        const dz = e.pos.z - anchor.pos.z;
        if (dx * dx + dy * dy + dz * dz <= wakeR2) {
          hasCulledNear = true;
          activeEntries.push(e);
        }
      }
      if (hasCulledNear) {
        wakeGroupRiders(rc, entries);
      }

      const clusters = computeClusters(activeEntries, radius);
      const selected = clusters.find((cl) => cl.some((m) => m.r === anchor.r)) || [anchor];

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
    const dt = state.lastFrameAt > 0 ? (now - state.lastFrameAt) / 1000 : (1 / 60);
    state.lastFrameAt = now;
    return Math.min(0.1, Math.max(0.001, dt));
  }

  function computeShiftedWorldPos(origWp, bx, by, bz, grp, overrideDt) {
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
    const targetOffY = grp.center.y - grp.focalPos.y;
    const targetOffZ = grp.center.z - grp.focalPos.z;
    const targetBack = S.framingMode === 'auto'
      ? Math.max(0, grp.spread * clamp(S.pullBackFactor, 0.2, 5.0) - 1.2)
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
    state.lastGroupSig = sig;

    if (teleported) {
      state.trackOffset = { x: targetOffX, y: targetOffY, z: targetOffZ };
      state.trackBack = targetBack;
      state.trackVel = { x: 0, y: 0, z: 0, back: 0 };
      state.slideCarry = { x: 0, y: 0, z: 0, back: 0 };
      state.slideVel = { x: 0, y: 0, z: 0, back: 0 };
    } else if (membershipChanged || focalSwapped) {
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
      // Steady membership: track live relative drift with S.smoothing (1.0 = locked, zero shake)
      state.trackOffset.x = smoothDampScalar(state.trackOffset.x, targetOffX, state.trackVel, 'x', trackT, dt);
      state.trackOffset.y = smoothDampScalar(state.trackOffset.y, targetOffY, state.trackVel, 'y', trackT, dt);
      state.trackOffset.z = smoothDampScalar(state.trackOffset.z, targetOffZ, state.trackVel, 'z', trackT, dt);
      state.trackBack = smoothDampScalar(state.trackBack, targetBack, state.trackVel, 'back', trackT, dt);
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

    // Move strictly along the camera backward axis so smoothCenter remains centered in the viewport
    const back = state.smoothBack;
    const pulledY = origWp.y + state.smoothOffset.y + by * back;
    const safeY = back > 0 ? Math.max(pulledY, state.smoothCenter.y + 0.6) : pulledY;

    return {
      x: origWp.x + state.smoothOffset.x + bx * back,
      y: safeY,
      z: origWp.z + state.smoothOffset.z + bz * back,
    };
  }

  function updateDroneCorner(drone, focus, dt) {
    const previous = drone.lastFocus;
    drone.lastFocus = { x: focus.x, z: focus.z };
    drone.hold = Math.max(0, drone.hold - dt);
    if (!previous) return;

    const dx = focus.x - previous.x;
    const dz = focus.z - previous.z;
    const distance = Math.hypot(dx, dz);
    if (distance < 0.6 * dt) return;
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
    if (dot < Math.cos(Math.PI / 14)) drone.hold = 0.55;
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

  function droneRouteGoal(drone, native, center, sim, back) {
    const path = sim?.currentPath;
    const distance = sim?.currentPathDistance;
    if (!path || !Number.isFinite(distance)) return null;
    let route = droneRoutes.get(path);
    if (!route || route.source !== path.nodes) {
      route = simplifyDroneRoute(path);
      if (!route) return null;
      droneRoutes.set(path, route);
    }
    const { points } = route;
    const start = points[0].d, end = points[points.length - 1].d;
    if (distance < start || distance > end) return null;
    if (drone.routeShot?.route !== route) {
      const behind = sampleDroneRoute(points, distance - 4);
      const ahead = sampleDroneRoute(points, distance + 4);
      const dx = ahead.x - behind.x, dz = ahead.z - behind.z;
      const length = Math.hypot(dx, dz) || 1;
      const tx = dx / length, tz = dz / length;
      const x = native.x - center.x, z = native.z - center.z;
      const along = clamp(x * tx + z * tz, -45, 45);
      // Capture the offset once. Native orbit and rider heading do not
      // supply any part of the drone's translation after this point.
      drone.routeShot = {
        route, along, tx, tz, x: x - along * tx, z: z - along * tz,
        height: native.y - center.y,
        aimHeight: native.y - center.y - back * drone.focusDistance,
        initialBack: state.smoothBack,
      };
    }
    const shot = drone.routeShot;
    let cameraDistance = distance + shot.along - (state.smoothBack - shot.initialBack);
    if (path.looped && end > start) cameraDistance = start + ((cameraDistance - start) % (end - start) + end - start) % (end - start);
    const point = sampleDroneFlight(route, cameraDistance);
    return {
      x: point.x + shot.x,
      y: Math.max(point.y + shot.height, center.y + 0.6),
      z: point.z + shot.z,
    };
  }

  function adjustRouteShot(shot, dx, dy, scroll) {
    // Change the offset around the route's progress point, without
    // changing the simplified line or substituting the native orbit.
    const x = shot.x + shot.along * shot.tx;
    const z = shot.z + shot.along * shot.tz;
    const horizontal = Math.hypot(x, z);
    const yaw = Math.atan2(x, z) + dx * 0.006;
    const pitch = clamp(Math.atan2(shot.height, horizontal) + dy * 0.005, -0.15, 1.35);
    const distance = clamp(Math.hypot(horizontal, shot.height) * Math.exp(scroll * 0.001), 1.5, 120);
    const radius = distance * Math.cos(pitch);
    const nextX = radius * Math.sin(yaw);
    const nextZ = radius * Math.cos(yaw);
    shot.along = clamp(nextX * shot.tx + nextZ * shot.tz, -45, 45);
    shot.x = nextX - shot.along * shot.tx;
    shot.z = nextZ - shot.along * shot.tz;
    shot.height = distance * Math.sin(pitch);
  }

  function updateDroneBank(drone, rightX, rightZ, dt, riderSpeed) {
    const current = drone.velocity;
    const bank = drone.bank ??= { vx: current.x, vz: current.z, roll: 0 };
    const blend = 1 - Math.exp(-dt / 0.18);
    const dvx = (current.x - bank.vx) * blend;
    const dvz = (current.z - bank.vz) * blend;
    bank.vx += dvx;
    bank.vz += dvz;
    const speed = Math.hypot(bank.vx, bank.vz);
    let target = 0;
    if (speed > 0.3) {
      // Only lateral acceleration banks the drone. Speeding up or slowing
      // down along a straight line leaves the horizon level.
      const tx = bank.vx / speed, tz = bank.vz / speed;
      const lateral = (dvx * tz - dvz * tx) / dt;
      const screenRight = tz * rightX - tx * rightZ;
      // Rider speed is in m/s. Keep low-speed reframing subdued even
      // when the camera briefly accelerates faster than its subject.
      const pace = clamp(((Number.isFinite(riderSpeed) ? riderSpeed : speed) - 0.5) / 9.5, 0, 1);
      const bankScale = 0.20 + 0.80 * pace * pace * (3 - 2 * pace);
      target = clamp(lateral * screenRight * 0.05, -0.22, 0.22) * bankScale *
        clamp((speed - 0.3) / 1.2, 0, 1);
    }
    bank.roll += (target - bank.roll) * (1 - Math.exp(-dt / 0.28));
    return bank.roll;
  }

  function computeCameraPose(origWp, rotation, grp) {
    const dt = computeFrameDt();
    const [bx, by, bz] = [rotation[6], rotation[7], rotation[8]];
    const target = computeShiftedWorldPos(origWp, bx, by, bz, grp, dt);
    const follows = grp && S.cameraBehavior === 'drone';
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
    };
    const center = state.smoothCenter;
    if (grp && center) {
      // Preserve the native framing point on the optical axis, including
      // any intentional screen offset from the geometric group center.
      drone.focusDistance = Math.max(1,
        (target.x - center.x) * bx + (target.y - center.y) * by + (target.z - center.z) * bz);
    }

    const shortcut = follows && center && S.droneRouteShortcuts !== false
      ? droneRouteGoal(drone, target, center, grp.routeRider?.sim, by) : null;
    if (!shortcut) {
      drone.routeShot = null;
      drone.bank = null;
      if (follows) updateDroneCorner(drone, grp.center, dt);
    } else {
      drone.hold = 0;
      drone.heading = null;
      drone.lastFocus = null;
    }
    const travelTarget = shortcut ?? target;
    for (const axis of ['x', 'y', 'z']) {
      if (follows && drone.hold > 0) {
        drone.velocity[axis] = 0;
        drone.lag[axis] = drone.position[axis] - target[axis];
      } else if (follows) {
        const response = axis === 'y' ? 0.40 : 0.85;
        drone.position[axis] = smoothDampScalar(
          drone.position[axis], travelTarget[axis], drone.velocity, axis, response, dt);
        drone.lag[axis] = drone.position[axis] - target[axis];
      } else {
        drone.lag[axis] *= Math.exp(-dt / 0.18);
        drone.position[axis] = target[axis] + drone.lag[axis];
        drone.velocity[axis] = 0;
      }
    }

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
      const fraction = distance > drone.lagLimit ? drone.lagLimit / distance : 1;
      lag.x *= fraction;
      lag.y = clamp(lag.y * fraction, -1.6, 1.6);
      lag.z *= fraction;
      if (grp && center) lag.y = Math.max(lag.y, Math.min(0, center.y + 0.6 - target.y));
    }
    const worldPosition = shortcut ? { ...drone.position } : {
      x: target.x + lag.x,
      y: target.y + lag.y,
      z: target.z + lag.z,
    };
    drone.position = { ...worldPosition };

    // Aim independently of translation. Route flight starts from a level
    // horizon and adds bank from the drone's own motion.
    const backward = shortcut ? [
      worldPosition.x - grp.center.x,
      worldPosition.y - grp.center.y - drone.routeShot.aimHeight,
      worldPosition.z - grp.center.z,
    ] : [
      bx * drone.focusDistance + lag.x,
      by * drone.focusDistance + lag.y,
      bz * drone.focusDistance + lag.z,
    ];
    const length = Math.hypot(...backward);
    if (!(length > 1e-6) || (!shortcut && distance < 1e-6)) return { worldPosition, rotation };
    const [x, y, z] = backward.map((v) => v / length);
    const [ux, uy, uz] = shortcut ? [0, 1, 0] : [rotation[3], rotation[4], rotation[5]];
    const right = [uy * z - uz * y, uz * x - ux * z, ux * y - uy * x];
    const rightLength = Math.hypot(...right);
    if (!(rightLength > 1e-6)) return { worldPosition, rotation };
    const [rx, ry, rz] = right.map((v) => v / rightLength);
    const levelRight = [rx, ry, rz];
    const levelUp = [y * rz - z * ry, z * rx - x * rz, x * ry - y * rx];
    const roll = shortcut ? updateDroneBank(drone, rx, rz, dt, grp.routeRider?.sim?.speed) : 0;
    const cos = Math.cos(roll), sin = Math.sin(roll);
    return {
      worldPosition,
      rotation: [
        ...levelRight.map((v, i) => v * cos - levelUp[i] * sin),
        ...levelUp.map((v, i) => v * cos + levelRight[i] * sin),
        x, y, z,
      ],
    };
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
        (!state.active && !state.exiting) ||
        state.hideFocalRider ||
        !params ||
        !params.worldPosition ||
        !params.rotation ||
        params.rotation.length < 9
      ) {
        return prevCamUpdate.call(this, params);
      }

      if (!state.active && state.exiting) {
        const pose = computeCameraPose(params.worldPosition, params.rotation, null);
        camShiftedThisFrame = true;
        return prevCamUpdate.call(this, { ...params, ...pose });
      }

      const app = window.btApp;
      const rc = app && app.riderController;
      if (!rc) return prevCamUpdate.call(this, params);

      let grp = null;
      try {
        grp = resolveTargetGroup(rc, { updateTracked: true });
      } catch {
        return prevCamUpdate.call(this, params);
      }
      if (grp && grp.waitingForFocal && grp.focalCandidate) {
        const cand = grp.focalCandidate;
        setTimeout(() => { try { ensureFocalInGroup(rc, cand, false); } catch {} }, 0);
        return prevCamUpdate.call(this, params);
      }
      if (!grp || !grp.center || !grp.focalPos) {
        return prevCamUpdate.call(this, params);
      }
      if (!grp.focalInSelected && grp.idealFocal) {
        const cand = grp.idealFocal;
        setTimeout(() => { try { ensureFocalInGroup(rc, cand, false); } catch {} }, 0);
      }

      // In BgDVnBH9.js: camera backward axis = [rotation[6], rotation[7], rotation[8]]
      const pose = computeCameraPose(params.worldPosition, params.rotation, grp);
      camShiftedThisFrame = true;
      return prevCamUpdate.call(this, { ...params, ...pose });
    };
    cam.update = wrappedCamUpdate;
    log('hooked btApp.camera.update');
  }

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
      state.hideFocalRider = !!(fs && fs.rig && fs.rig.hideFocalRider);
      const cam = fs && fs.camera;
      if (cam && hookedCam !== cam) {
        installCamUpdateHook(cam);
      }

      const alreadyShifted = camShiftedThisFrame;
      camShiftedThisFrame = false;

      if (alreadyShifted || (!state.active && !state.exiting) || state.hideFocalRider || !cam || typeof cam.update !== 'function' || !cam.view) {
        inEngineRender = true;
        try {
          return prevRender.call(this, fs, rq);
        } finally {
          inEngineRender = false;
        }
      }

      // Fallback path (e.g. first frame before cam.update ran, or synthetic render calls)
      let grp = null;
      if (state.active) {
        const app = window.btApp;
        const rc = app && app.riderController;
        if (!rc) {
          return prevRender.call(this, fs, rq);
        }

        try {
          grp = resolveTargetGroup(rc, { updateTracked: true });
        } catch {
          return prevRender.call(this, fs, rq);
        }
        if (grp && grp.waitingForFocal && grp.focalCandidate) {
          const cand = grp.focalCandidate;
          setTimeout(() => { try { ensureFocalInGroup(rc, cand, false); } catch {} }, 0);
          return prevRender.call(this, fs, rq);
        }
        if (!grp || !grp.center || !grp.focalPos) {
          return prevRender.call(this, fs, rq);
        }
        if (!grp.focalInSelected && grp.idealFocal) {
          const cand = grp.idealFocal;
          setTimeout(() => { try { ensureFocalInGroup(rc, cand, false); } catch {} }, 0);
        }
      }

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
      const pose = computeCameraPose(origWp, origRot, grp);

      inEngineRender = true;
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
        return prevRender.call(this, fs, rq);
      } catch (e) {
        return prevRender.call(this, fs, rq);
      } finally {
        try { cam.update(origState); } catch {}
        inEngineRender = false;
      }
    };
    eng.render = wrappedRender;
    log('hooked engine.render');
  }

  // ---- Native-styled Biketerra HUD pill (mounted inside `.people-status`) + anchored popover ----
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

  const shortcutBtn = document.createElement('button');
  shortcutBtn.type = 'button';
  shortcutBtn.className = 'gs-btn';
  shortcutBtn.textContent = 'Route shortcuts';
  shortcutBtn.title = 'Use upcoming route geometry to cut across bends';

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

  // ---- Focal-anchored Group View pill (mounted to the left of `Group Cam` inside `.people-status`) ----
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

  panel.append(head, hint, statusEl, egoPanelBtn, behaviorSeg, shortcutBtn, framingSeg, trackSeg, gapRow, pullRow, slideRow, smoothRow, groupsWrap, stopBtn);
  document.body.append(panel);

  function findPeopleStatus() {
    return (
      document.querySelector('.hud-zone.zone-people .people-status') ||
      document.querySelector('.people-status')
    );
  }

  function ensureChipMounted() {
    if (cleanedUp) return;
    const statusBar = findPeopleStatus();
    if (statusBar) {
      statusBar.classList.add('gs-people-status');
      const zone = statusBar.closest ? statusBar.closest('.hud-zone.zone-people') : null;
      if (zone) zone.classList.add('gs-people-zone');
      chip.classList.remove('gs-chip-floating', 'gs-chip-hidden');
      egoChip.classList.remove('gs-chip-floating', 'gs-chip-hidden');
      if (chip.parentElement !== statusBar) {
        if (typeof statusBar.prepend === 'function') {
          statusBar.prepend(chip);
        } else {
          statusBar.append(chip);
        }
      }
      if (egoChip.parentElement !== statusBar || egoChip.nextElementSibling !== chip) {
        statusBar.insertBefore(egoChip, chip);
      }
      return;
    }
    // If Biketerra's `.people-status` isn't mounted yet, only show fallback floating chip once btApp is live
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
    const statusBar = chip.closest ? chip.closest('.people-status') : null;
    const anchor = (statusBar && typeof statusBar.getBoundingClientRect === 'function')
      ? statusBar.getBoundingClientRect()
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
  let lastRoutePointer = null;

  function onRouteCameraInput(event) {
    if (event.type === 'pointerup' || event.type === 'pointercancel') {
      routeDrag = false;
      lastRoutePointer = null;
      return;
    }
    const shot = state.drone?.routeShot;
    if (!shot || !state.active || state.hideFocalRider ||
        S.cameraBehavior !== 'drone' || S.droneRouteShortcuts === false) return;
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
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 200 : 1);
      if (pixels) adjustRouteShot(shot, 0, 0, clamp(pixels, -400, 400));
      return;
    }
    if (event.type === 'pointerdown') {
      routeDrag = onScene;
      lastRoutePointer = null;
      return;
    }
    if (!routeDrag && !onScene) return;
    const now = nowMs();
    const isPointer = event.type === 'pointermove';
    if (!isPointer && lastRoutePointer && now - lastRoutePointer.at < 14 &&
        event.clientX === lastRoutePointer.x && event.clientY === lastRoutePointer.y) return;
    if (isPointer) lastRoutePointer = { at: now, x: event.clientX, y: event.clientY };
    if (event.movementX || event.movementY) {
      adjustRouteShot(shot, clamp(event.movementX, -100, 100), clamp(event.movementY, -100, 100), 0);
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
  shortcutBtn.addEventListener('click', () => saveSetting('droneRouteShortcuts', S.droneRouteShortcuts === false));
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
    const activeEntries = entries.filter((e) => !e.culled || e.r === anchor.r);
    const clusters = computeClusters(activeEntries, radius);
    const cl = clusters.find((c) => c.some((m) => m.r === anchor.r));
    return cl ? cl.length : 1;
  }

  function syncUi() {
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
    statusEl.classList.toggle('active', state.active);
    statusEl.textContent = state.active
      ? `${state.label} \u00b7 ${state.lastMemberCount} rider${state.lastMemberCount === 1 ? '' : 's'}${focalTxt} \u00b7 ${state.lastSpread.toFixed(1)} m radius \u00b7 +${state.smoothBack.toFixed(1)} m`
      : 'Inactive \u2014 watching single rider normally.';
    const droneOn = S.cameraBehavior === 'drone';
    nativeBtn.classList.toggle('on', !droneOn);
    droneBtn.classList.toggle('on', droneOn);
    nativeBtn.setAttribute('aria-pressed', String(!droneOn));
    droneBtn.setAttribute('aria-pressed', String(droneOn));
    const shortcutsOn = S.droneRouteShortcuts !== false;
    shortcutBtn.style.display = droneOn ? '' : 'none';
    shortcutBtn.classList.toggle('on', shortcutsOn);
    shortcutBtn.setAttribute('aria-pressed', String(shortcutsOn));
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
    document.querySelectorAll('.gs-people-status').forEach((el) => el.classList.remove('gs-people-status'));
    document.querySelectorAll('.gs-people-zone').forEach((el) => el.classList.remove('gs-people-zone'));
    document.querySelectorAll('[data-gs-group-header]').forEach((el) => el.removeAttribute('data-gs-group-header'));
    try {
      if (hookedCam && prevCamUpdate && hookedCam.update === wrappedCamUpdate) {
        hookedCam.update = prevCamUpdate;
      }
    } catch {}
    try {
      if (hookedEng && prevRender && hookedEng.render === wrappedRender) {
        hookedEng.render = prevRender;
      }
    } catch {}
    try { chip.remove(); egoChip.remove(); panel.remove(); } catch {}
    if (window.__terraGroupSpectateHelpers === exportHelpersForTests) delete window.__terraGroupSpectateHelpers;
    log('cleaned up');
  });
})();
