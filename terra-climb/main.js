(() => {
  const DEFAULTS = {
    detection_mode: 'climbpro',
    sensitivity: 'all',
    processgpx_power: '0.5',
    climb_arches_3d: true,
    graph_roadmap: true,
    shift_callout: true,
    show_eta: true,
    approach_m: '250',
    zoom_elevation_svg: true,
    zoom_pad_m: '250',
    replace_road_dials: true,
    flat_mode: 'compact',
    units: 'metric',
    opacity: 88,
  };
  let S = { ...DEFAULTS };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : lo));

  const SENSITIVITY_CFG = {
    all:    { minLen: 400, minAvgGrade: 3.0, minScore: 1200, punchyMinLen: 200, punchyMinGrade: 6.0, punchyMinScore: 1500 },
    medium: { minLen: 350, minAvgGrade: 3.0, minScore: 3000, punchyMinLen: 250, punchyMinGrade: 8.0, punchyMinScore: 2500 },
    large:  { minLen: 500, minAvgGrade: 3.0, minScore: 7500, punchyMinLen: 500, punchyMinGrade: 3.0, punchyMinScore: 7500 },
  };

  // processGPX 10%-grade vertical-meter thresholds (rating = dz * |10 * dz / ds|^p)
  const PROCESSGPX_CFG = {
    all:    { threshold: 10 }, // ~10m @ 10% (~18m @ 3%, ~13m @ 6% at p=0.5)
    medium: { threshold: 20 }, // exact processGPX README default (-autoSegments 20 0.5)
    large:  { threshold: 55 }, // ~55m @ 10% (~87m @ 4%, ~100m @ 3% at p=0.5)
  };

  let cachedRoute = null;
  let cachedClimbsKey = '';
  let cachedClimbs = [];
  let lastIdx = 0;
  let drawerListOpen = false;
  let inspectedClimbIndex = null;
  let hoveredClimbIndex = null;
  let lastDrawerKey = '';
  let timer = null;
  let cleaned = false;

  // Summit celebration state (4.5s hold after cresting an active climb)
  let lastActiveClimb = null;
  let summitHold = null;

  // Live climbing pace & VAM tracker (for steady time-to-summit & time-based shift lookahead)
  let paceLastMs = null;
  let paceLastDist = null;
  let paceLastElev = null;
  let speedEma = null; // m/s
  let vamEma = null;   // m/h
  let stoppedSinceMs = null;

  // Elevation SVG zoom & graph roadmap overlay state
  const svgOriginals = new WeakMap();
  const svgPathCache = new WeakMap();
  const ZOOM_ANIM_MS = 600;
  let activeZoomedSvg = null;
  let activeZoomedGraph = null;
  let activeZoomState = null;
  let cursorRafId = null;
  let zoomFromVb = null;
  let zoomTargetVb = null;
  let zoomCurrentVb = null;
  let zoomAnimStart = null;
  let zoomRestoring = false;
  let lastAppliedVbStr = null;
  let zoomManualFull = false;
  let overviewForceFull = false;
  let canToggleZoom = false;
  let detectedNativeBox = null;
  let vbObserver = null;
  let observedSvg = null;
  let guardedOrig = null;
  let guardedGraph = null;
  let guardedRoute = null;
  let guardedCurDist = 0;
  const boundGraphs = new WeakSet();
  const graphClickCleanups = [];

  // Active overlay metadata for graph roadmap
  let currentOverlayMeta = null; // { route, climb, curDist, mode, isInspected }
  let overlayGraphRef = null;
  let overlayBuiltKey = '';

  let dockedPanel = null;
  let hiddenGaugesRow = null;

  const CSS = `
/* Host elevation panel when Terra ClimbPro is docked seamlessly above .elev-graph */
.panel-profile.tr-cp-profile-host {
  height: auto !important;
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}
.road-row.tr-cp-hide-gauges {
  justify-content: center;
}
.road-row.tr-cp-hide-gauges > .gauge {
  display: none !important;
}
.panel-profile.tr-cp-profile-host > .elev-graph {
  height: var(--hud-profile-h, min(6rem, 15svh));
  flex: none;
  position: relative;
}

/* Base card — mirrors Biketerra's in-ride HUD (--overlay-4, borderless, rem-scaled) */
.tr-cp {
  position: fixed;
  left: 1rem;
  bottom: 8.25rem;
  top: auto;
  z-index: 2147483640;
  width: 26rem;
  border-radius: var(--radius-md, 0.5rem);
  padding: 0.5rem 0.65rem;
  background-color: var(--overlay-4, rgba(0, 0, 0, 0.53));
  color: #fff;
  font-family: var(--font, "Overpass", system-ui, -apple-system, sans-serif);
  font-size: 0.85rem;
  line-height: 1.25;
  text-shadow: var(--hud-text-shadow, 1px 1px 2px var(--overlay-4, rgba(0, 0, 0, 0.5)));
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
  box-sizing: border-box;
}
.tr-cp:active { cursor: grabbing; }
.tr-cp.compact { width: auto; min-width: 15.5rem; max-width: 26rem; padding: 0.42rem 0.6rem; }

/* Docked inside Biketerra's .panel-profile.bg-dark */
.tr-cp.tr-cp-docked {
  position: relative;
  left: auto;
  right: auto;
  top: auto;
  bottom: auto;
  z-index: auto;
  width: 100%;
  min-width: 0;
  max-width: none;
  border-radius: 0;
  padding: 0.34rem 0.6rem 0.36rem;
  background: transparent;
  border-bottom: 1px solid var(--white-1, rgba(255, 255, 255, 0.1));
  cursor: default;
}
.tr-cp.tr-cp-docked:active { cursor: default; }
.tr-cp.tr-cp-docked.compact {
  width: 100%;
  max-width: none;
  padding: 0.3rem 0.6rem;
}

.tr-cp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.35rem 0.55rem;
}
.tr-cp-head-l {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  min-width: 0;
}
.tr-cp-head-r {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex-shrink: 0;
  margin-left: auto;
}

/* Live Draft pill (left edge) */
.tr-cp-draft {
  position: relative;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.3rem;
  min-width: 4.55rem;
  height: 1.42rem;
  padding: 0.14rem 0.42rem 0;
  border-radius: var(--radius-sm, 0.25rem);
  background: var(--overlay-3, rgba(0, 0, 0, 0.45));
  flex-shrink: 0;
  box-sizing: border-box;
}
.tr-cp-draft-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 0%;
  background: #6dd44d;
  opacity: 1;
  transition: width 0.15s ease-out;
  pointer-events: none;
}
.tr-cp-draft-lbl {
  position: relative;
  z-index: 1;
  font-size: 0.58rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #fff;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.92), 0 0 2px rgba(0, 0, 0, 0.78);
}
.tr-cp-draft-val {
  position: relative;
  z-index: 1;
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.82rem;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: #fff;
  min-width: 2ch;
  text-align: right;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.92), 0 0 2px rgba(0, 0, 0, 0.78);
}

/* Climb Category / Status badge (HC, CAT 1–4, WALL, CLIMB, SUMMIT, FLAT) */
.tr-cp-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 1.42rem;
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.65rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  padding: 0.14rem 0.44rem 0;
  border-radius: var(--radius-sm, 0.25rem);
  background: var(--bt-a, #ff6262);
  color: #fff;
  text-shadow: none;
  flex-shrink: 0;
  box-sizing: border-box;
}
.tr-cp-badge.cat-hc   { background: #a855f7; color: #fff; }
.tr-cp-badge.cat-1    { background: #ef4444; color: #fff; }
.tr-cp-badge.cat-2    { background: #f97316; color: #09090b; }
.tr-cp-badge.cat-3    { background: #facc15; color: #09090b; }
.tr-cp-badge.cat-4    { background: #4ade80; color: #09090b; }
.tr-cp-badge.cat-wall { background: #ef4444; color: #fff; }
.tr-cp-badge.approach { background: color-mix(in oklab, var(--bt-8, #ffa574) 85%, #000); color: #111; }
.tr-cp-badge.summit   { background: var(--success, #6dd44d); color: #09090b; }
.tr-cp-badge.flat     { background: var(--white-1, rgba(255, 255, 255, 0.1)); color: var(--white-4, rgba(255, 255, 255, 0.8)); }

.tr-cp-title {
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-weight: 700;
  font-size: 0.84rem;
  line-height: 1;
  padding-top: 0.12rem;
  font-variant-numeric: tabular-nums;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Inline KPIs (left / elev / rem / eta) */
.tr-cp-kpis {
  display: flex;
  align-items: center;
  gap: 0.8rem;
  flex-wrap: wrap;
}
.tr-cp.tr-cp-docked .tr-cp-kpis {
  padding-left: 0.58rem;
  border-left: 1px solid var(--white-1, rgba(255, 255, 255, 0.14));
}
.tr-cp-kpi {
  display: inline-flex;
  align-items: baseline;
  gap: 0.25rem;
  padding-top: 0.12rem;
  white-space: nowrap;
}
.tr-cp-kpi-val {
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.9rem;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
  color: #fff;
}
.tr-cp-kpi-lbl {
  font-size: 0.72rem;
  font-weight: 400;
  line-height: 1;
  color: var(--white-4, rgba(255, 255, 255, 0.75));
}

.tr-cp:not(.tr-cp-docked) .tr-cp-kpis {
  order: 3;
  flex-basis: 100%;
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 0.32rem;
  margin-top: 0.25rem;
}
.tr-cp:not(.tr-cp-docked) .tr-cp-kpi {
  flex-direction: column-reverse;
  gap: 0.08rem;
  background: var(--overlay-2, rgba(0, 0, 0, 0.28));
  border-radius: var(--radius-sm, 0.25rem);
  padding: 0.28rem 0.4rem;
}
.tr-cp:not(.tr-cp-docked) .tr-cp-kpi-lbl {
  font-size: 0.62rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--white-3, rgba(255, 255, 255, 0.58));
}
.tr-cp:not(.tr-cp-docked) .tr-cp-kpi-val {
  font-size: 0.96rem;
}

/* Quiet Time-Adaptive Shift-Ahead Callout Pill */
.tr-cp-callout {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.28rem;
  height: 1.42rem;
  padding: 0.14rem 0.46rem 0;
  border-radius: var(--radius-sm, 0.25rem);
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.72rem;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
  box-sizing: border-box;
  text-shadow: none;
}
.tr-cp-callout.summit-near {
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
  box-shadow: inset 3px 0 0 #fff;
}
.tr-cp-callout.dark-text {
  color: #09090b;
}
.tr-cp-callout.light-text {
  color: #fff;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.65);
}

/* Tilted-slope Current Grade pill (far right corner) */
.tr-cp-grade {
  position: relative;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 4.1rem;
  height: 1.42rem;
  padding: 0.16rem 0.45rem 0;
  border-radius: var(--radius-sm, 0.25rem);
  background: var(--overlay-3, rgba(0, 0, 0, 0.45));
  box-sizing: border-box;
}
.tr-cp-grade-fill {
  position: absolute;
  left: -40%;
  top: 50%;
  width: 180%;
  height: 160%;
  transform-origin: 50% 0%;
  background: transparent;
  opacity: 1;
  transition: transform 0.2s ease-out, background-color 0.2s ease-out;
  pointer-events: none;
}
.tr-cp-grade-val {
  position: relative;
  z-index: 1;
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.84rem;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: #fff;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.92), 0 0 2px rgba(0, 0, 0, 0.78);
}

.tr-cp-list-btn {
  border: 0;
  background: var(--white-1, rgba(255, 255, 255, 0.09));
  color: var(--white-4, rgba(255, 255, 255, 0.8));
  border-radius: var(--radius-sm, 0.25rem);
  height: 1.42rem;
  padding: 0.14rem 0.48rem 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: inherit;
  font-size: 0.72rem;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-sizing: border-box;
}
.tr-cp-list-btn:hover { background: var(--white-2, rgba(255, 255, 255, 0.22)); color: #fff; }
.tr-cp-list-btn.open { background: var(--white-2, rgba(255, 255, 255, 0.24)); color: #fff; }

.tr-cp-zoom-btn {
  border: 0;
  background: var(--white-1, rgba(255, 255, 255, 0.09));
  color: var(--white-4, rgba(255, 255, 255, 0.8));
  border-radius: var(--radius-sm, 0.25rem);
  padding: 0 0.35rem;
  min-width: 1.5rem;
  height: 1.42rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-sizing: border-box;
}
.tr-cp-zoom-btn:hover { background: var(--white-2, rgba(255, 255, 255, 0.22)); color: #fff; }
.tr-cp-zoom-btn.full { background: var(--white-2, rgba(255, 255, 255, 0.24)); color: var(--success, #6dd44d); }
.tr-cp-zoom-btn svg { width: 0.8rem; height: 0.8rem; display: block; pointer-events: none; }
.tr-cp-graph-interactive { cursor: pointer; }

/* Flat-road compact summary */
.tr-cp-compact-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.55rem;
  margin-top: 0.25rem;
  font-size: 0.78rem;
  color: var(--white-4, rgba(255, 255, 255, 0.8));
  font-variant-numeric: tabular-nums;
}
.tr-cp-compact-row strong {
  color: #fff;
  font-weight: 700;
}
.tr-cp.tr-cp-docked .tr-cp-compact-row {
  margin-top: 0;
  font-size: 0.76rem;
  line-height: 1;
  padding: 0.12rem 0 0 0.58rem;
  border-left: 1px solid var(--white-1, rgba(255, 255, 255, 0.14));
  white-space: nowrap;
}

/* Climb list drawer */
.tr-cp-drawer {
  margin-bottom: 0.42rem;
  border-bottom: 1px solid var(--white-1, rgba(255, 255, 255, 0.1));
  padding-bottom: 0.38rem;
  max-height: 9.5rem;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
}
.tr-cp-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.26rem 0.48rem;
  border-radius: var(--radius-sm, 0.25rem);
  background: var(--overlay-2, rgba(0, 0, 0, 0.26));
  border: 0;
  cursor: pointer;
  font-family: inherit;
  font-size: 0.78rem;
  font-variant-numeric: tabular-nums;
  text-align: left;
  color: var(--white-4, rgba(255, 255, 255, 0.85));
}
.tr-cp-item:hover { background: var(--white-1, rgba(255, 255, 255, 0.12)); color: #fff; }
.tr-cp-item.active { box-shadow: inset 2px 0 0 var(--bt-a, #ff6262); background: color-mix(in oklab, var(--bt-a, #ff6262) 14%, var(--overlay-2, rgba(0, 0, 0, 0.26))); color: #fff; }
.tr-cp-item.done { opacity: 0.5; }
.tr-cp-item.selected { box-shadow: inset 2px 0 0 var(--success, #6dd44d); background: var(--white-1, rgba(255, 255, 255, 0.14)); color: #fff; }
.tr-cp-item-l { display: inline-flex; align-items: center; gap: 0.4rem; font-weight: 700; white-space: nowrap; }
.tr-cp-item-r { font-family: var(--font-mono, "Overpass Mono", monospace); color: var(--white-3, rgba(255, 255, 255, 0.65)); font-size: 0.72rem; white-space: nowrap; }
.tr-cp-mini-cat {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.1rem 0.3rem 0;
  height: 1.05rem;
  border-radius: 0.2rem;
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.58rem;
  font-weight: 700;
  line-height: 1;
  text-transform: uppercase;
  text-shadow: none;
  box-sizing: border-box;
}

.tr-cp.preview { position: static; cursor: default; max-width: 100%; }

/* Zoomed elevation graph & Mountain Stage Roadmap overlays */
.tr-cp-elev-zoomed {
  overflow: hidden !important;
}
.tr-cp-elev-zoomed .elev-cursor {
  display: none !important;
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}
.tr-cp-elev-zoomed .profile-riders {
  left: var(--tr-cp-pr-left, 0%) !important;
  width: var(--tr-cp-pr-width, 100%) !important;
  top: var(--tr-cp-pr-top, 0%) !important;
  height: var(--tr-cp-pr-height, 100%) !important;
  right: auto !important;
  bottom: auto !important;
}
.tr-cp-cursor {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: #ffffff;
  pointer-events: none;
  z-index: 5;
  box-sizing: border-box;
}
.tr-cp-graph-ov {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 3;
  overflow: hidden;
}

/* Dim conquered part of climb behind the cursor */
.tr-cp-conquered {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  background: linear-gradient(90deg, rgba(0, 0, 0, 0.52) 0%, rgba(0, 0, 0, 0.34) 100%);
  box-sizing: border-box;
}

/* Approach-only START hairline */
.tr-cp-mk-start {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  border-left: 1px dashed rgba(255, 255, 255, 0.45);
  box-sizing: border-box;
}
.tr-cp-mk-start .tr-cp-mk-tag {
  left: 0.22rem;
  background: rgba(0, 0, 0, 0.7);
  color: rgba(255, 255, 255, 0.85);
}

/* Checkered summit line */
.tr-cp-mk-summit {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 4px;
  transform: translateX(-2px);
  background-image:
    linear-gradient(45deg, #09090b 25%, transparent 25%),
    linear-gradient(-45deg, #09090b 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, #09090b 75%),
    linear-gradient(-45deg, transparent 75%, #09090b 75%);
  background-color: #ffffff;
  background-size: 4px 4px;
  background-position: 0 0, 0 2px, 2px -2px, -2px 0;
  opacity: 0.92;
}
.tr-cp-mk-summit .tr-cp-mk-tag {
  right: 0.35rem;
  background: rgba(255, 255, 255, 0.92);
  color: #09090b;
}
.tr-cp-mk-tag {
  position: absolute;
  top: 0.22rem;
  padding: 0.1rem 0.28rem 0;
  border-radius: 0.2rem;
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.56rem;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  white-space: nowrap;
  text-shadow: none;
}

/* Top-sky Crux (steepest) & Relief (breather) pins */
.tr-cp-pin {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  border-left: 1px dashed rgba(255, 255, 255, 0.24);
  box-sizing: border-box;
  transition: opacity 0.2s ease;
}
.tr-cp-pin.passed {
  opacity: 0.32;
}
.tr-cp-pin-chip {
  position: absolute;
  top: 0.22rem;
  left: 0;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 0.18rem;
  padding: 0.11rem 0.32rem 0.02rem;
  border-radius: 0.2rem;
  background: rgba(12, 12, 16, 0.82);
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.58rem;
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: 0.02em;
  white-space: nowrap;
  color: #fff;
  text-shadow: none;
  border: 1px solid rgba(255, 255, 255, 0.18);
}

/* Bottom-anchored Tour-style km-to-summit milestone ticks */
.tr-cp-mile {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  border-left: 1px solid rgba(255, 255, 255, 0.14);
  box-sizing: border-box;
  transition: opacity 0.2s ease;
}
.tr-cp-mile.passed {
  opacity: 0.28;
}
.tr-cp-mile-lbl {
  position: absolute;
  bottom: 0.18rem;
  left: 0;
  transform: translateX(-50%);
  padding: 0.08rem 0.24rem 0;
  border-radius: 0.18rem;
  background: rgba(0, 0, 0, 0.62);
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.56rem;
  font-weight: 700;
  line-height: 1.15;
  color: rgba(255, 255, 255, 0.88);
  white-space: nowrap;
  text-shadow: none;
}

/* All-Climbs Route Overview spans & chips (when Climbs drawer is open) */
.tr-cp-ov-climb {
  position: absolute;
  top: 0;
  bottom: 0;
  min-width: 3px;
  background: color-mix(in oklab, var(--tr-cat-bg, #ff6262) 22%, transparent);
  border-top: 2px solid var(--tr-cat-bg, #ff6262);
  border-left: 1px solid color-mix(in oklab, var(--tr-cat-bg, #ff6262) 55%, transparent);
  border-right: 1px solid color-mix(in oklab, var(--tr-cat-bg, #ff6262) 40%, transparent);
  box-sizing: border-box;
  pointer-events: auto;
  cursor: pointer;
  transition: opacity 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
}
.tr-cp-ov-climb.done {
  opacity: 0.42;
}
.tr-cp-ov-climb.active {
  background: color-mix(in oklab, var(--tr-cat-bg, #ff6262) 32%, transparent);
  border-top-width: 3px;
}
.tr-cp-ov-climb:hover,
.tr-cp-ov-climb.hovered {
  opacity: 1;
  background: color-mix(in oklab, var(--tr-cat-bg, #ff6262) 40%, transparent);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.65);
  z-index: 4;
}
.tr-cp-ov-tag {
  position: absolute;
  top: 0.24rem;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 1.02rem;
  padding: 0.1rem 0.28rem 0;
  border-radius: 0.2rem;
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.56rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  white-space: nowrap;
  text-shadow: none;
  box-sizing: border-box;
  pointer-events: auto;
  cursor: pointer;
  z-index: 4;
  transition: opacity 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease;
}
.tr-cp-ov-tag.row-2 {
  top: 1.38rem;
}
.tr-cp-ov-tag.done {
  opacity: 0.48;
}
.tr-cp-ov-tag.active {
  box-shadow: 0 0 0 1.5px #ffffff, 0 1px 4px rgba(0, 0, 0, 0.75);
}
.tr-cp-ov-tag:hover,
.tr-cp-ov-tag.hovered {
  opacity: 1;
  transform: translateX(-50%) scale(1.08);
  box-shadow: 0 0 0 1.5px #ffffff, 0 2px 6px rgba(0, 0, 0, 0.85);
  z-index: 5;
}
.tr-cp-ov-meta {
  position: absolute;
  bottom: 0.22rem;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 1.02rem;
  padding: 0.1rem 0.28rem 0;
  border-radius: 0.2rem;
  background: rgba(10, 10, 14, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.16);
  font-family: var(--font-mono, "Overpass Mono", monospace);
  font-size: 0.56rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.01em;
  color: rgba(255, 255, 255, 0.92);
  white-space: nowrap;
  text-shadow: none;
  box-sizing: border-box;
  pointer-events: auto;
  cursor: pointer;
  z-index: 4;
  transition: opacity 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
}
.tr-cp-ov-meta.row-2 {
  bottom: 1.36rem;
}
.tr-cp-ov-meta.done {
  opacity: 0.48;
}
.tr-cp-ov-meta.active {
  border-color: rgba(255, 255, 255, 0.55);
  background: rgba(10, 10, 14, 0.88);
  color: #ffffff;
}
.tr-cp-ov-meta.auto-hide {
  display: none;
}
.tr-cp-ov-meta:hover,
.tr-cp-ov-meta.hovered {
  opacity: 1;
  background: rgba(10, 10, 14, 0.94);
  border-color: var(--tr-cat-bg, #ffffff);
  color: #ffffff;
  z-index: 6;
}
.tr-cp-ov-meta.auto-hide.hovered {
  display: inline-flex;
}

svg.tr-cp-svg-zoomed path,
svg.tr-cp-svg-zoomed polyline,
svg.tr-cp-svg-zoomed line {
  vector-effect: non-scaling-stroke;
}
`;
  terra.ui.addStyle(CSS);

  const ZOOM_OUT_SVG =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="7" cy="7" r="4.8"></circle><line x1="10.6" y1="10.6" x2="14.2" y2="14.2"></line>' +
    '<line x1="4.8" y1="7" x2="9.2" y2="7"></line></svg>';
  const ZOOM_IN_SVG =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="7" cy="7" r="4.8"></circle><line x1="10.6" y1="10.6" x2="14.2" y2="14.2"></line>' +
    '<line x1="4.8" y1="7" x2="9.2" y2="7"></line><line x1="7" y1="4.8" x2="7" y2="9.2"></line></svg>';

  function buildCard(isPreview = false) {
    const root = document.createElement('div');
    root.className = 'tr-cp' + (isPreview ? ' preview' : '');
    root.innerHTML =
      '<div class="tr-cp-drawer" style="display:none"></div>' +
      '<div class="tr-cp-head">' +
        '<div class="tr-cp-head-l">' +
          '<span class="tr-cp-draft" style="display:none" title="Current draft">' +
            '<span class="tr-cp-draft-fill"></span>' +
            '<span class="tr-cp-draft-lbl">DRAFT</span>' +
            '<span class="tr-cp-draft-val">0</span>' +
          '</span>' +
          '<span class="tr-cp-badge flat">CLIMBPRO</span>' +
          '<span class="tr-cp-title">Waiting for route\u2026</span>' +
        '</div>' +
        '<div class="tr-cp-kpis" style="display:none">' +
          '<div class="tr-cp-kpi"><span class="tr-cp-kpi-val tr-k1-v">\u2014</span><span class="tr-cp-kpi-lbl tr-k1-l">left</span></div>' +
          '<div class="tr-cp-kpi"><span class="tr-cp-kpi-val tr-k2-v">\u2014</span><span class="tr-cp-kpi-lbl tr-k2-l">elev</span></div>' +
          '<div class="tr-cp-kpi"><span class="tr-cp-kpi-val tr-k3-v">\u2014</span><span class="tr-cp-kpi-lbl tr-k3-l">rem</span></div>' +
          '<div class="tr-cp-kpi tr-k4-wrap" style="display:none"><span class="tr-cp-kpi-val tr-k4-v">\u2014</span><span class="tr-cp-kpi-lbl tr-k4-l">eta</span></div>' +
        '</div>' +
        '<span class="tr-cp-callout" style="display:none"></span>' +
        '<div class="tr-cp-compact-row" style="display:none"></div>' +
        '<div class="tr-cp-head-r">' +
          '<button type="button" class="tr-cp-zoom-btn" style="display:none" title="Zoom out to full route"></button>' +
          '<button type="button" class="tr-cp-list-btn" title="Upcoming & completed climbs">Climbs</button>' +
          '<span class="tr-cp-grade" title="Current grade">' +
            '<span class="tr-cp-grade-fill"></span>' +
            '<span class="tr-cp-grade-val">\u2014%</span>' +
          '</span>' +
        '</div>' +
      '</div>';
    return {
      root,
      badge: root.querySelector('.tr-cp-badge'),
      title: root.querySelector('.tr-cp-title'),
      draft: root.querySelector('.tr-cp-draft'),
      draftFill: root.querySelector('.tr-cp-draft-fill'),
      draftVal: root.querySelector('.tr-cp-draft-val'),
      grade: root.querySelector('.tr-cp-grade'),
      gradeFill: root.querySelector('.tr-cp-grade-fill'),
      gradeVal: root.querySelector('.tr-cp-grade-val'),
      zoomBtn: root.querySelector('.tr-cp-zoom-btn'),
      listBtn: root.querySelector('.tr-cp-list-btn'),
      kpis: root.querySelector('.tr-cp-kpis'),
      k1l: root.querySelector('.tr-k1-l'), k1v: root.querySelector('.tr-k1-v'),
      k2l: root.querySelector('.tr-k2-l'), k2v: root.querySelector('.tr-k2-v'),
      k3l: root.querySelector('.tr-k3-l'), k3v: root.querySelector('.tr-k3-v'),
      k4Wrap: root.querySelector('.tr-k4-wrap'),
      k4l: root.querySelector('.tr-k4-l'), k4v: root.querySelector('.tr-k4-v'),
      callout: root.querySelector('.tr-cp-callout'),
      compactRow: root.querySelector('.tr-cp-compact-row'),
      drawer: root.querySelector('.tr-cp-drawer'),
    };
  }

  const ui = buildCard(false);
  document.body.appendChild(ui.root);

  let savedFloatPos = null;

  function applyFloatingPos() {
    if (!savedFloatPos || !Number.isFinite(savedFloatPos.x)) return;
    const w = ui.root.offsetWidth || 416;
    const h = ui.root.offsetHeight || 110;
    ui.root.style.left = clamp(savedFloatPos.x, 0, Math.max(0, window.innerWidth - w)) + 'px';
    if (Number.isFinite(savedFloatPos.bottom)) {
      ui.root.style.top = 'auto';
      ui.root.style.bottom = clamp(savedFloatPos.bottom, 0, Math.max(0, window.innerHeight - h)) + 'px';
    }
  }

  function findElevationPanelHost() {
    if (typeof document.querySelector !== 'function') return null;
    const elevGraph = document.querySelector('.panel-profile .elev-graph');
    if (!elevGraph) return null;
    return (elevGraph.closest && elevGraph.closest('.panel-profile')) || elevGraph.parentElement || null;
  }

  function undockFromProfile() {
    if (dockedPanel) {
      try { dockedPanel.classList.remove('tr-cp-profile-host'); } catch {}
      dockedPanel = null;
    }
    if (ui.root.classList.contains('tr-cp-docked')) {
      ui.root.classList.remove('tr-cp-docked');
    }
    if (ui.root.parentNode !== document.body && document.body) {
      document.body.appendChild(ui.root);
    }
    applyBoxStyle();
    applyFloatingPos();
  }

  function syncDock() {
    if (cleaned) return false;
    const hostPanel = findElevationPanelHost();
    if (hostPanel) {
      if (dockedPanel && dockedPanel !== hostPanel) {
        try { dockedPanel.classList.remove('tr-cp-profile-host'); } catch {}
      }
      dockedPanel = hostPanel;
      hostPanel.classList.add('tr-cp-profile-host');
      if (!ui.root.classList.contains('tr-cp-docked')) {
        ui.root.classList.add('tr-cp-docked');
        ui.root.style.left = '';
        ui.root.style.top = '';
        ui.root.style.bottom = '';
        ui.root.style.background = '';
      }
      if (ui.root.parentNode !== hostPanel) {
        if (typeof hostPanel.insertBefore === 'function') {
          hostPanel.insertBefore(ui.root, hostPanel.firstChild || null);
        } else {
          hostPanel.appendChild(ui.root);
        }
      }
      return true;
    }
    undockFromProfile();
    return false;
  }

  function toggleManualFullZoom() {
    if (overviewForceFull) {
      drawerListOpen = false;
      inspectedClimbIndex = null;
      hoveredClimbIndex = null;
      zoomManualFull = false;
      ui.listBtn.classList.remove('open');
      tick();
      return;
    }
    if (!canToggleZoom) return;
    zoomManualFull = !zoomManualFull;
    tick();
  }

  function ensureGraphClickBinding(graph) {
    if (!graph || boundGraphs.has(graph) || typeof graph.addEventListener !== 'function') return;
    boundGraphs.add(graph);
    const onClick = (e) => {
      if ((!canToggleZoom && !overviewForceFull) || (e.target && e.target.closest && e.target.closest('button, a, .tr-cp, .tr-cp-ov-climb, .tr-cp-ov-tag, .tr-cp-ov-meta'))) return;
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      toggleManualFullZoom();
    };
    graph.addEventListener('click', onClick, true);
    graphClickCleanups.push(() => {
      try {
        graph.removeEventListener('click', onClick, true);
        if (graph.classList) graph.classList.remove('tr-cp-graph-interactive');
      } catch {}
    });
  }

  ui.zoomBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleManualFullZoom();
  });

  ui.listBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    drawerListOpen = !drawerListOpen;
    if (!drawerListOpen) {
      inspectedClimbIndex = null;
      hoveredClimbIndex = null;
    }
    ui.listBtn.classList.toggle('open', drawerListOpen);
    tick();
  });

  function applyBoxStyle() {
    if (ui.root.classList.contains('tr-cp-docked')) {
      ui.root.style.background = '';
      return;
    }
    const op = clamp(S.opacity, 30, 100) / 100;
    ui.root.style.background = `rgba(0, 0, 0, ${(op * 0.65).toFixed(2)})`;
  }

  // Draggable persistence (floating fallback only)
  (async () => {
    try {
      const pos = await terra.storage.get('pos', null);
      if (pos && Number.isFinite(pos.x)) {
        savedFloatPos = pos;
        if (!ui.root.classList.contains('tr-cp-docked')) applyFloatingPos();
      }
    } catch {}
  })();

  let dragging = null;
  ui.root.addEventListener('pointerdown', (e) => {
    if (ui.root.classList.contains('tr-cp-docked')) return;
    if (e.button !== 0 || e.target.closest('button, .tr-cp-item')) return;
    const r = ui.root.getBoundingClientRect();
    dragging = {
      startLeft: r.left,
      startBottom: window.innerHeight - r.bottom,
      sx: e.clientX,
      sy: e.clientY,
      moved: false,
    };
    ui.root.setPointerCapture(e.pointerId);
  });
  ui.root.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (!dragging.moved && Math.hypot(e.clientX - dragging.sx, e.clientY - dragging.sy) > 4) {
      dragging.moved = true;
    }
    if (!dragging.moved) return;
    const x = clamp(dragging.startLeft + (e.clientX - dragging.sx), 0, Math.max(0, window.innerWidth - ui.root.offsetWidth));
    const bottom = clamp(dragging.startBottom - (e.clientY - dragging.sy), 0, Math.max(0, window.innerHeight - ui.root.offsetHeight));
    ui.root.style.left = x + 'px';
    ui.root.style.top = 'auto';
    ui.root.style.bottom = bottom + 'px';
  });
  const endDrag = () => {
    if (!dragging) return;
    const moved = dragging.moved;
    dragging = null;
    if (moved) {
      const r = ui.root.getBoundingClientRect();
      savedFloatPos = {
        x: Math.round(r.left),
        bottom: Math.round(window.innerHeight - r.bottom),
      };
      terra.storage.set('pos', savedFloatPos).catch(() => {});
    }
  };
  ui.root.addEventListener('pointerup', endDrag);
  ui.root.addEventListener('pointercancel', endDrag);

  /* ---------- Gradient Palette (Matches Biketerra Native Ramp) & Climb Categorization ---------- */
  const BT_GRADE_STOPS = [
    [-8, '#66BBFF'],
    [-2, '#60F1AB'],
    [ 5, '#F4FF00'],
    [ 8, '#FF9800'],
    [11, '#F25A00'],
    [14, '#CC2020'],
    [18, '#701010'],
  ];
  function hexChan(hex, idx) {
    return parseInt(hex.slice(1 + idx * 2, 3 + idx * 2), 16);
  }
  function gradeColor(g) {
    if (g < BT_GRADE_STOPS[0][0]) return '#0092FF';
    const last = BT_GRADE_STOPS[BT_GRADE_STOPS.length - 1];
    if (g >= last[0]) return last[1];
    let r = 0;
    while (r < BT_GRADE_STOPS.length - 2 && BT_GRADE_STOPS[r + 1][0] <= g) r++;
    const g0 = BT_GRADE_STOPS[r][0], c0 = BT_GRADE_STOPS[r][1];
    const g1 = BT_GRADE_STOPS[r + 1][0], c1 = BT_GRADE_STOPS[r + 1][1];
    const t = (g - g0) / (g1 - g0);
    const R = Math.round(hexChan(c0, 0) + t * (hexChan(c1, 0) - hexChan(c0, 0)));
    const G = Math.round(hexChan(c0, 1) + t * (hexChan(c1, 1) - hexChan(c0, 1)));
    const B = Math.round(hexChan(c0, 2) + t * (hexChan(c1, 2) - hexChan(c0, 2)));
    return '#' + ((R << 16) | (G << 8) | B).toString(16).padStart(6, '0');
  }
  function isDarkColor(col) {
    if (typeof col !== 'string' || col[0] !== '#' || col.length < 7) return false;
    const r = hexChan(col, 0) / 255;
    const g = hexChan(col, 1) / 255;
    const b = hexChan(col, 2) / 255;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.50;
  }

  function classifyClimb(lengthM, avgGrade, score) {
    if (score >= 80000) return { label: 'HC', cls: 'cat-hc', bg: '#a855f7', fg: '#ffffff' };
    if (score >= 64000) return { label: 'CAT 1', cls: 'cat-1', bg: '#ef4444', fg: '#ffffff' };
    if (score >= 32000) return { label: 'CAT 2', cls: 'cat-2', bg: '#f97316', fg: '#09090b' };
    if (score >= 16000) return { label: 'CAT 3', cls: 'cat-3', bg: '#facc15', fg: '#09090b' };
    if (score >= 8000)  return { label: 'CAT 4', cls: 'cat-4', bg: '#4ade80', fg: '#09090b' };
    if (lengthM < 500 && avgGrade >= 7.0) {
      return { label: 'WALL', cls: 'cat-wall', bg: '#ef4444', fg: '#ffffff' };
    }
    return { label: 'CLIMB', cls: '', bg: '#ff6262', fg: '#ffffff' };
  }

  /* ---------- Mountain Stage Roadmap Landmarks (Crux, Relief, km-to-summit) ---------- */
  function buildClimbMilestones(climb) {
    const out = [];
    const len = climb.lengthM;
    if (isImp()) {
      const mi = len / 1609.344;
      let stepMi = 0;
      if (mi >= 6) stepMi = 1.0;
      else if (mi >= 1.0) stepMi = 0.5;
      if (stepMi > 0) {
        for (let rem = stepMi; rem < mi - 0.25; rem += stepMi) {
          const distM = climb.endDist - rem * 1609.344;
          if (distM > climb.startDist + 150) {
            const lbl = Number.isInteger(rem) ? `${rem}mi` : `${rem.toFixed(1)}mi`;
            out.push({ distM, label: lbl });
          }
        }
      }
      return out;
    }

    const rems = [];
    if (len >= 6500) {
      rems.push(1000);
      for (let m = 2000; m < len - 600; m += 2000) rems.push(m);
    } else if (len >= 2200) {
      for (let m = 1000; m < len - 400; m += 1000) rems.push(m);
    } else if (len >= 1200) {
      rems.push(500, 1000);
    } else if (len >= 700) {
      rems.push(500);
    }
    for (const rem of rems) {
      const distM = climb.endDist - rem;
      if (distM > climb.startDist + 120) {
        const label = rem >= 1000 ? `${rem / 1000}k` : `${rem}m`;
        out.push({ distM, label });
      }
    }
    return out;
  }

  function findClimbLandmarks(climb) {
    const segs = climb.segments || [];
    const pins = [];
    if (segs.length < 3) return pins;

    // 1. Crux (steepest sustained 100m pitch)
    const cruxWin = segs.length >= 4 ? 2 : 1;
    let bestMax = -Infinity;
    let bestMaxDist = 0;
    for (let i = 0; i <= segs.length - cruxWin; i++) {
      let sumG = 0, sumL = 0;
      for (let k = 0; k < cruxWin; k++) {
        sumG += segs[i + k].grade * segs[i + k].lenM;
        sumL += segs[i + k].lenM;
      }
      const g = sumL > 0 ? sumG / sumL : 0;
      if (g > bestMax) {
        bestMax = g;
        bestMaxDist = climb.startDist + segs[i].offsetM + sumL / 2;
      }
    }
    if (bestMax >= Math.max(8.0, climb.avgGrade + 1.8)) {
      pins.push({
        kind: 'crux',
        distM: bestMaxDist,
        label: `\u25b2 ${Math.round(bestMax)}%`,
        color: gradeColor(bestMax),
      });
    }

    // 2. Relief breather (lowest sustained 150m interior section on climbs >= 1 km)
    if (climb.lengthM >= 1000 && segs.length >= 6) {
      const relWin = 3;
      let bestMin = Infinity;
      let bestMinDist = 0;
      const minOff = climb.lengthM * 0.14;
      const maxOff = climb.lengthM * 0.86;
      for (let i = 0; i <= segs.length - relWin; i++) {
        const midOff = segs[i].offsetM + 75;
        if (midOff < minOff || midOff > maxOff) continue;
        let sumG = 0, sumL = 0;
        for (let k = 0; k < relWin; k++) {
          sumG += segs[i + k].grade * segs[i + k].lenM;
          sumL += segs[i + k].lenM;
        }
        const g = sumL > 0 ? sumG / sumL : 0;
        if (g < bestMin) {
          bestMin = g;
          bestMinDist = climb.startDist + segs[i].offsetM + sumL / 2;
        }
      }
      if (bestMin <= Math.min(3.5, climb.avgGrade - 2.8)) {
        const farFromCrux = !pins.length || Math.abs(bestMinDist - pins[0].distM) >= climb.lengthM * 0.14;
        if (farFromCrux) {
          pins.push({
            kind: 'relief',
            distM: bestMinDist,
            label: `\u25bc ${Math.round(bestMin)}%`,
            color: gradeColor(bestMin),
          });
        }
      }
    }
    return pins;
  }

  /* ---------- Elevation SVG Zoom + Mountain Roadmap Overlays ---------- */
  function parseViewBox(str) {
    if (!str) return null;
    const parts = String(str).trim().split(/[\s,]+/).map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
    if (parts[2] <= 0 || parts[3] <= 0) return null;
    return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
  }

  function findElevationSvg() {
    if (typeof document.querySelector === 'function') {
      const direct = document.querySelector('.elev-graph svg.pathSVG, .panel-profile svg.pathSVG, .elev-graph svg');
      if (direct && parseViewBox(direct.getAttribute('viewBox'))) return direct;
    }
    return null;
  }

  function parsePolylinePoints(str) {
    if (!str) return [];
    const nums = String(str).trim().split(/[\s,]+/).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      const x = nums[i], y = nums[i + 1];
      if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y });
    }
    return pts;
  }

  function getSvgSamples(svg, origVb) {
    if (!svg || !svg.querySelectorAll) return null;
    const polylines = Array.from(svg.querySelectorAll('polyline'));
    for (const pl of polylines) {
      const rawPts = parsePolylinePoints(pl.getAttribute('points'));
      if (rawPts.length >= 4) {
        const sig = `pl:${rawPts.length}:${rawPts[0].x},${rawPts[0].y}:${rawPts[rawPts.length - 1].x},${rawPts[rawPts.length - 1].y}`;
        const cached = svgPathCache.get(svg);
        if (cached && cached.sig === sig) return cached;
        let xMin = Infinity, xMax = -Infinity;
        for (const p of rawPts) {
          if (p.x < xMin) xMin = p.x;
          if (p.x > xMax) xMax = p.x;
        }
        const out = { sig, pts: rawPts, xMin, xMax };
        svgPathCache.set(svg, out);
        return out;
      }
    }
    return null;
  }

  function clearGraphOverlays(graph) {
    const target = graph || overlayGraphRef;
    if (target && target.querySelector) {
      const ov = target.querySelector('.tr-cp-graph-ov');
      if (ov) ov.remove();
    }
    if (!graph || graph === overlayGraphRef) {
      overlayGraphRef = null;
      overlayBuiltKey = '';
    }
  }

  function refreshOverviewHighlight() {
    if (!overlayGraphRef || !overlayGraphRef.querySelectorAll) return;
    const ov = overlayGraphRef.querySelector('.tr-cp-graph-ov');
    if (!ov) return;
    for (const el of ov.querySelectorAll('.tr-cp-ov-climb, .tr-cp-ov-tag, .tr-cp-ov-meta')) {
      const idx = parseInt(el.getAttribute('data-idx'), 10);
      const isHov = hoveredClimbIndex !== null && idx === hoveredClimbIndex;
      el.classList.toggle('hovered', isHov);
      if (el.classList.contains('tr-cp-ov-tag')) {
        const nextTxt = isHov ? el.getAttribute('data-full') : (el.getAttribute('data-base') || el.getAttribute('data-short'));
        if (nextTxt && el.textContent !== nextTxt) el.textContent = nextTxt;
      }
    }
  }

  function ensureOverviewOverlayEl(graph, items) {
    if (!graph || !graph.querySelector || typeof document.createElement !== 'function') return null;
    if (overlayGraphRef && overlayGraphRef !== graph) clearGraphOverlays(overlayGraphRef);
    let ov = graph.querySelector('.tr-cp-graph-ov');
    const sig = items.map((it) => `${it.climb.index}@${Math.round(it.climb.startDist)}-${Math.round(it.climb.endDist)}`).join('|');
    const key = `ov:${sig}:${S.units}`;
    if (!ov || overlayBuiltKey !== key) {
      if (ov) ov.remove();
      ov = document.createElement('div');
      ov.className = 'tr-cp-graph-ov';
      for (const it of items) {
        const c = it.climb;
        const cat = c.cat || { label: 'CLIMB', bg: '#ff6262', fg: '#fff' };
        const statsTxt = `${fmtDistShort(c.lengthM)} \u00b7 ${c.avgGrade.toFixed(1)}%`;
        const tip = `#${c.index} ${cat.label} \u00b7 ${fmtDistShort(c.lengthM)} @ ${c.avgGrade.toFixed(1)}% (+${fmtElev(c.ascentM)}) \u2014 Click to inspect`;

        const onSelect = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
          inspectedClimbIndex = c.index;
          hoveredClimbIndex = null;
          zoomManualFull = false;
          tick();
        };
        const onEnter = () => {
          hoveredClimbIndex = c.index;
          refreshOverviewHighlight();
        };
        const onLeave = () => {
          if (hoveredClimbIndex === c.index) {
            hoveredClimbIndex = null;
            refreshOverviewHighlight();
          }
        };

        const band = document.createElement('div');
        band.className = 'tr-cp-ov-climb';
        band.setAttribute('data-idx', String(c.index));
        band.setAttribute('data-s', c.startDist.toFixed(1));
        band.setAttribute('data-e', c.endDist.toFixed(1));
        band.style.setProperty('--tr-cat-bg', cat.bg);
        band.title = tip;
        band.addEventListener('click', onSelect);
        band.addEventListener('mouseenter', onEnter);
        band.addEventListener('mouseleave', onLeave);
        ov.appendChild(band);

        const tag = document.createElement('span');
        tag.className = 'tr-cp-ov-tag';
        tag.setAttribute('data-idx', String(c.index));
        tag.setAttribute('data-s', c.startDist.toFixed(1));
        tag.setAttribute('data-e', c.endDist.toFixed(1));
        tag.setAttribute('data-short', `#${c.index}`);
        tag.setAttribute('data-full', `#${c.index} ${cat.label}`);
        tag.setAttribute('data-base', `#${c.index}`);
        tag.style.backgroundColor = cat.bg;
        tag.style.color = cat.fg;
        tag.textContent = `#${c.index}`;
        tag.title = tip;
        tag.addEventListener('click', onSelect);
        tag.addEventListener('mouseenter', onEnter);
        tag.addEventListener('mouseleave', onLeave);
        ov.appendChild(tag);

        const meta = document.createElement('span');
        meta.className = 'tr-cp-ov-meta';
        meta.setAttribute('data-idx', String(c.index));
        meta.setAttribute('data-s', c.startDist.toFixed(1));
        meta.setAttribute('data-e', c.endDist.toFixed(1));
        meta.style.setProperty('--tr-cat-bg', cat.bg);
        meta.textContent = statsTxt;
        meta.title = tip;
        meta.addEventListener('click', onSelect);
        meta.addEventListener('mouseenter', onEnter);
        meta.addEventListener('mouseleave', onLeave);
        ov.appendChild(meta);
      }
      graph.appendChild(ov);
      overlayBuiltKey = key;
    }
    overlayGraphRef = graph;
    return ov;
  }

  function ensureGraphOverlayEl(graph, climb) {
    if (!graph || !graph.querySelector || typeof document.createElement !== 'function') return null;
    if (overlayGraphRef && overlayGraphRef !== graph) clearGraphOverlays(overlayGraphRef);
    let ov = graph.querySelector('.tr-cp-graph-ov');
    const key = `cl:${climb.index}:${Math.round(climb.startDist)}:${Math.round(climb.endDist)}:${S.units}`;
    if (!ov || overlayBuiltKey !== key) {
      if (ov) ov.remove();
      ov = document.createElement('div');
      ov.className = 'tr-cp-graph-ov';
      const milestones = buildClimbMilestones(climb);
      const pins = climb.landmarks || [];
      let html =
        '<div class="tr-cp-conquered" style="display:none"></div>' +
        '<div class="tr-cp-mk-start" style="display:none"><span class="tr-cp-mk-tag">START</span></div>';
      for (let i = 0; i < milestones.length; i++) {
        html += `<div class="tr-cp-mile" data-dist="${milestones[i].distM.toFixed(1)}" style="display:none"><span class="tr-cp-mile-lbl">${milestones[i].label}</span></div>`;
      }
      for (let i = 0; i < pins.length; i++) {
        const p = pins[i];
        html += `<div class="tr-cp-pin" data-dist="${p.distM.toFixed(1)}" style="display:none"><span class="tr-cp-pin-chip" style="border-color:${p.color}"><span style="color:${p.color}">${p.label}</span></span></div>`;
      }
      html += '<div class="tr-cp-mk-summit" style="display:none"><span class="tr-cp-mk-tag">TOP</span></div>';
      ov.innerHTML = html;
      graph.appendChild(ov);
      overlayBuiltKey = key;
    }
    overlayGraphRef = graph;
    return ov;
  }

  function updateGraphOverlaysFor(graph, vb, curVb, cursorPos = null) {
    if (!graph || !currentOverlayMeta || !currentOverlayMeta.route) {
      clearGraphOverlays(graph);
      return;
    }
    const { route } = currentOverlayMeta;
    if (!(route.totalLen > 0) || !curVb || !(curVb.w > 0)) {
      clearGraphOverlays(graph);
      return;
    }

    const toPct = (distM) => {
      const svgX = vb.x + clamp(distM / route.totalLen, 0, 1) * vb.w;
      return ((svgX - curVb.x) / curVb.w) * 100;
    };

    if (currentOverlayMeta.kind === 'overview') {
      const items = currentOverlayMeta.items || [];
      if (!items.length) {
        clearGraphOverlays(graph);
        return;
      }
      const ov = ensureOverviewOverlayEl(graph, items);
      if (!ov) return;

      const byIdx = new Map();
      for (const it of items) byIdx.set(it.climb.index, it);
      const actIdx = currentOverlayMeta.activeClimb ? currentOverlayMeta.activeClimb.index : null;

      for (const band of ov.querySelectorAll('.tr-cp-ov-climb')) {
        const idx = parseInt(band.getAttribute('data-idx'), 10);
        const sPct = toPct(parseFloat(band.getAttribute('data-s')));
        const ePct = toPct(parseFloat(band.getAttribute('data-e')));
        if (ePct <= -1 || sPct >= 101) {
          band.style.display = 'none';
          continue;
        }
        const visS = clamp(sPct, 0, 100);
        const visE = clamp(ePct, 0, 100);
        const it = byIdx.get(idx);
        band.style.display = '';
        band.style.left = `${visS.toFixed(3)}%`;
        band.style.width = `${Math.max(0.5, visE - visS).toFixed(3)}%`;
        band.classList.toggle('active', actIdx === idx);
        band.classList.toggle('done', Boolean(it && it.done));
        band.classList.toggle('hovered', hoveredClimbIndex !== null && idx === hoveredClimbIndex);
      }

      const graphW = (graph.clientWidth && graph.clientWidth > 50)
        ? graph.clientWidth
        : ((graph.getBoundingClientRect && graph.getBoundingClientRect().width) || 720);
      const rootPx = (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && document.documentElement)
        ? (parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16)
        : 16;
      const estChipW = (txt) => (String(txt || '').length * (0.56 * rootPx * 0.62)) + (0.56 * rootPx) + 4;
      const GAP_PX = 5;

      let tagRow0Right = -Infinity;
      let tagRow1Right = -Infinity;
      for (const tag of ov.querySelectorAll('.tr-cp-ov-tag')) {
        const idx = parseInt(tag.getAttribute('data-idx'), 10);
        const sPct = toPct(parseFloat(tag.getAttribute('data-s')));
        const ePct = toPct(parseFloat(tag.getAttribute('data-e')));
        if (ePct <= -1 || sPct >= 101) {
          tag.style.display = 'none';
          continue;
        }
        const visS = clamp(sPct, 0, 100);
        const visE = clamp(ePct, 0, 100);
        const bandPx = ((visE - visS) / 100) * graphW;
        const fullTxt = tag.getAttribute('data-full');
        const shortTxt = tag.getAttribute('data-short');
        const fullW = estChipW(fullTxt);
        const baseTxt = bandPx >= fullW + 6 ? fullTxt : shortTxt;
        tag.setAttribute('data-base', baseTxt);
        const isHov = hoveredClimbIndex !== null && idx === hoveredClimbIndex;
        const nextTxt = isHov ? fullTxt : baseTxt;
        if (tag.textContent !== nextTxt) tag.textContent = nextTxt;

        const chipW = estChipW(baseTxt);
        const midPx = clamp(((visS + visE) / 2 / 100) * graphW, chipW / 2 + 3, Math.max(chipW / 2 + 3, graphW - chipW / 2 - 3));
        const leftPx = midPx - chipW / 2;
        const rightPx = midPx + chipW / 2;
        let useRow2 = false;
        if (leftPx >= tagRow0Right + GAP_PX) {
          tagRow0Right = rightPx;
        } else {
          useRow2 = true;
          tagRow1Right = Math.max(tagRow1Right, rightPx);
        }

        const it = byIdx.get(idx);
        tag.style.display = '';
        tag.style.left = `${((midPx / graphW) * 100).toFixed(3)}%`;
        tag.classList.toggle('row-2', useRow2);
        tag.classList.toggle('active', actIdx === idx);
        tag.classList.toggle('done', Boolean(it && it.done));
        tag.classList.toggle('hovered', isHov);
      }

      let metaRow0Right = -Infinity;
      let metaRow1Right = -Infinity;
      for (const meta of ov.querySelectorAll('.tr-cp-ov-meta')) {
        const idx = parseInt(meta.getAttribute('data-idx'), 10);
        const sPct = toPct(parseFloat(meta.getAttribute('data-s')));
        const ePct = toPct(parseFloat(meta.getAttribute('data-e')));
        if (ePct <= -1 || sPct >= 101) {
          meta.style.display = 'none';
          continue;
        }
        const visS = clamp(sPct, 0, 100);
        const visE = clamp(ePct, 0, 100);
        const chipW = estChipW(meta.textContent);
        const midPx = clamp(((visS + visE) / 2 / 100) * graphW, chipW / 2 + 3, Math.max(chipW / 2 + 3, graphW - chipW / 2 - 3));
        const leftPx = midPx - chipW / 2;
        const rightPx = midPx + chipW / 2;

        let useRow2 = false;
        let autoHide = false;
        if (leftPx >= metaRow0Right + GAP_PX) {
          metaRow0Right = rightPx;
        } else if (leftPx >= metaRow1Right + GAP_PX) {
          useRow2 = true;
          metaRow1Right = rightPx;
        } else {
          useRow2 = true;
          autoHide = true;
        }

        const it = byIdx.get(idx);
        const isHov = hoveredClimbIndex !== null && idx === hoveredClimbIndex;
        meta.style.display = '';
        meta.style.left = `${((midPx / graphW) * 100).toFixed(3)}%`;
        meta.classList.toggle('row-2', useRow2);
        meta.classList.toggle('auto-hide', autoHide);
        meta.classList.toggle('active', actIdx === idx);
        meta.classList.toggle('done', Boolean(it && it.done));
        meta.classList.toggle('hovered', isHov);
      }
      return;
    }

    if (!S.graph_roadmap || !currentOverlayMeta.climb) {
      clearGraphOverlays(graph);
      return;
    }
    const { climb, curDist, mode, isInspected } = currentOverlayMeta;
    const ov = ensureGraphOverlayEl(graph, climb);
    if (!ov) return;

    // 1. Conquered mountain scrim behind cursor (locked to the live rider marker)
    const conqEl = ov.querySelector('.tr-cp-conquered');
    if (conqEl) {
      if ((mode === 'active' || mode === 'summit') && !isInspected && curDist > climb.startDist) {
        let applied = false;
        const ovRect = ov.getBoundingClientRect ? ov.getBoundingClientRect() : null;

        if (cursorPos && Number.isFinite(cursorPos.screenX) && ovRect && ovRect.width > 0) {
          const ovLeft = ovRect.left + (ov.clientLeft || 0);
          const wPx = clamp(cursorPos.screenX - ovLeft, 0, ovRect.width);
          if (wPx > 0.5) {
            conqEl.style.display = '';
            conqEl.style.width = `${wPx.toFixed(2)}px`;
          } else {
            conqEl.style.display = 'none';
          }
          applied = true;
        }

        if (!applied && !cursorPos && graph.querySelector) {
          const origCursor = graph.querySelector('.elev-cursor');
          if (origCursor) {
            const isZoomed = graph.classList && graph.classList.contains('tr-cp-elev-zoomed');
            const cRect = (!isZoomed && origCursor.getBoundingClientRect) ? origCursor.getBoundingClientRect() : null;
            if (cRect && (cRect.width > 0 || cRect.left > 0) && ovRect && ovRect.width > 0) {
              const ovLeft = ovRect.left + (ov.clientLeft || 0);
              const wPx = clamp((cRect.left + cRect.width / 2) - ovLeft, 0, ovRect.width);
              if (wPx > 0.5) {
                conqEl.style.display = '';
                conqEl.style.width = `${wPx.toFixed(2)}px`;
              } else {
                conqEl.style.display = 'none';
              }
              applied = true;
            } else if (!detectedNativeBox) {
              const m = String(origCursor.style.left || '').match(/(-?\d+(?:\.\d+)?)%/);
              if (m) {
                const riderFrac = clamp(parseFloat(m[1]) / 100, 0, 1);
                const svgX = vb.x + riderFrac * vb.w;
                const curPct = clamp(((svgX - curVb.x) / curVb.w) * 100, 0, 100);
                if (curPct > 0.3) {
                  conqEl.style.display = '';
                  conqEl.style.width = `${curPct.toFixed(3)}%`;
                } else {
                  conqEl.style.display = 'none';
                }
                applied = true;
              }
            }
          }
        }

        if (!applied) {
          const curPct = cursorPos && Number.isFinite(cursorPos.frac)
            ? clamp(cursorPos.frac * 100, 0, 100)
            : clamp(toPct(curDist), 0, 100);
          if (curPct > 0.3) {
            conqEl.style.display = '';
            conqEl.style.width = `${curPct.toFixed(3)}%`;
          } else {
            conqEl.style.display = 'none';
          }
        }
      } else {
        conqEl.style.display = 'none';
      }
    }

    // 2. Approach-only START hairline (hidden once actively climbing past START)
    const startEl = ov.querySelector('.tr-cp-mk-start');
    if (startEl) {
      const showStart = (mode === 'approach' || isInspected || curDist <= climb.startDist + 20);
      const startPct = toPct(climb.startDist);
      if (showStart && startPct > 1.5 && startPct < 94) {
        startEl.style.display = '';
        startEl.style.left = `${startPct.toFixed(3)}%`;
      } else {
        startEl.style.display = 'none';
      }
    }

    // 3. Checkered summit line
    const summitEl = ov.querySelector('.tr-cp-mk-summit');
    const summitPct = toPct(climb.endDist);
    if (summitEl) {
      if (summitPct > 2 && summitPct < 99.5) {
        summitEl.style.display = '';
        summitEl.style.left = `${summitPct.toFixed(3)}%`;
      } else {
        summitEl.style.display = 'none';
      }
    }

    // 4. Bottom km-to-summit milestone ticks (auto-spaced, dimmed once passed)
    let lastMilePct = -100;
    for (const el of ov.querySelectorAll('.tr-cp-mile')) {
      const d = parseFloat(el.getAttribute('data-dist'));
      const pct = toPct(d);
      if (pct > 5 && pct < 93 && Math.abs(pct - summitPct) > 6 && Math.abs(pct - lastMilePct) > 7) {
        el.style.display = '';
        el.style.left = `${pct.toFixed(3)}%`;
        el.classList.toggle('passed', !isInspected && curDist >= d);
        lastMilePct = pct;
      } else {
        el.style.display = 'none';
      }
    }

    // 5. Top-sky Crux (▲) & Relief (▼) landmark pins
    let lastPinPct = -100;
    for (const el of ov.querySelectorAll('.tr-cp-pin')) {
      const d = parseFloat(el.getAttribute('data-dist'));
      const pct = toPct(d);
      if (pct > 7 && pct < 88 && Math.abs(pct - summitPct) > 10 && Math.abs(pct - lastPinPct) > 12) {
        el.style.display = '';
        el.style.left = `${pct.toFixed(3)}%`;
        el.classList.toggle('passed', !isInspected && curDist >= d);
        lastPinPct = pct;
      } else {
        el.style.display = 'none';
      }
    }
  }

  let lastCursorPx = null;
  let lastCursorWidth = null;
  let lastCursorHidden = false;

  function updateZoomedCursorFor(svg, graph, vb, curVb, fallbackFrac) {
    if (!svg || !graph) return;
    const origCursor = graph.querySelector ? graph.querySelector('.elev-cursor') : null;
    if (!origCursor) return;

    let trCursor = graph.querySelector ? graph.querySelector('.tr-cp-cursor') : null;
    if (!trCursor && typeof document.createElement === 'function') {
      trCursor = document.createElement('div');
      trCursor.className = 'tr-cp-cursor';
      graph.appendChild(trCursor);
      lastCursorPx = null;
      lastCursorWidth = null;
      lastCursorHidden = false;
    }
    if (!trCursor) return;

    let svgX;
    if (detectedNativeBox) {
      svgX = vb.x + fallbackFrac * vb.w;
    } else {
      const m = String(origCursor.style.left || '').match(/(-?\d+(?:\.\d+)?)%/);
      const riderFrac = m ? clamp(parseFloat(m[1]) / 100, 0, 1) : fallbackFrac;
      svgX = vb.x + riderFrac * vb.w;
    }
    const zoomedFrac = curVb && curVb.w > 0 ? (svgX - curVb.x) / curVb.w : fallbackFrac;

    if (zoomedFrac < -0.02 || zoomedFrac > 1.02) {
      if (!lastCursorHidden) {
        lastCursorHidden = true;
        trCursor.style.display = 'none';
      }
      updateGraphOverlaysFor(graph, vb, curVb, { frac: zoomedFrac, screenX: null });
      return;
    }
    if (lastCursorHidden) {
      lastCursorHidden = false;
      trCursor.style.display = '';
    }

    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1;
    const physW = Math.max(1, Math.round(2 * dpr));
    const cssW = physW / dpr;
    const wStr = Number(cssW.toFixed(6)) + 'px';
    if (wStr !== lastCursorWidth) {
      lastCursorWidth = wStr;
      trCursor.style.width = wStr;
    }

    const frac = clamp(zoomedFrac, 0, 1);
    const svgRect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
    const graphRect = graph.getBoundingClientRect ? graph.getBoundingClientRect() : null;
    const refRect = (svgRect && svgRect.width > 0) ? svgRect : (graphRect && graphRect.width > 0 ? graphRect : null);
    let cursorScreenX = null;

    if (refRect && refRect.width > 0) {
      const targetCenterX = refRect.left + frac * refRect.width;
      const rawScreenX = targetCenterX - cssW / 2;
      const snappedScreenX = Math.round(rawScreenX * dpr) / dpr;
      cursorScreenX = snappedScreenX + cssW / 2;
      const op = trCursor.offsetParent || graph;
      const opRect = (op && op.getBoundingClientRect) ? op.getBoundingClientRect() : null;
      const originX = (opRect && opRect.width > 0)
        ? opRect.left + (op.clientLeft || 0)
        : refRect.left;
      const localLeft = snappedScreenX - originX;
      const leftStr = Number(localLeft.toFixed(6)) + 'px';
      if (leftStr !== lastCursorPx) {
        lastCursorPx = leftStr;
        trCursor.style.left = leftStr;
      }
    } else {
      const pct = `${(frac * 100).toFixed(2)}%`;
      if (pct !== lastCursorPx) {
        lastCursorPx = pct;
        trCursor.style.left = pct;
      }
    }

    updateGraphOverlaysFor(graph, vb, curVb, { frac: zoomedFrac, screenX: cursorScreenX });
  }

  function updateZoomedCursor() {
    if (!activeZoomedSvg || !activeZoomedGraph || !activeZoomState) return;
    const { vb, curVb, fallbackFrac } = activeZoomState;
    updateZoomedCursorFor(activeZoomedSvg, activeZoomedGraph, vb, curVb, fallbackFrac);
  }

  function nowMs() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
  }

  function vbApproxEq(a, b, eps = 1e-5) {
    if (!a || !b) return false;
    return Math.abs(a.x - b.x) < eps &&
      Math.abs(a.y - b.y) < eps &&
      Math.abs(a.w - b.w) < eps &&
      Math.abs(a.h - b.h) < eps;
  }

  function interpZoomAxis(p0, s0, p1, s1, ease) {
    if (!(s0 > 0) || !(s1 > 0) || Math.abs(s1 - s0) < 1e-6) {
      return { p: p0 + (p1 - p0) * ease, s: s0 + (s1 - s0) * ease };
    }
    const s = s0 * Math.pow(s1 / s0, ease);
    const t = (s - s0) / (s1 - s0);
    return { p: p0 + (p1 - p0) * t, s };
  }

  function interpolateViewBox(from, to, ease) {
    const hx = interpZoomAxis(from.x, from.w, to.x, to.w, ease);
    const vy = interpZoomAxis(from.y, from.h, to.y, to.h, ease);
    return { x: hx.p, y: vy.p, w: hx.s, h: vy.s };
  }

  function setCssVarIfChanged(el, name, val) {
    if (!el || !el.style || typeof el.style.setProperty !== 'function') return;
    if (typeof el.style.getPropertyValue === 'function' && el.style.getPropertyValue(name) === val) return;
    el.style.setProperty(name, val);
  }

  function stopVbObserver() {
    if (vbObserver) {
      try { vbObserver.disconnect(); } catch {}
      vbObserver = null;
    }
    observedSvg = null;
  }

  function applyFullRouteOverride(svg, graph, orig, route, curDist) {
    if (!svg || !graph || !orig || !detectedNativeBox) return;
    if (svg.getAttribute('viewBox') !== orig.viewBox) {
      svg.setAttribute('viewBox', orig.viewBox);
    }
    if (graph.classList && !graph.classList.contains('tr-cp-elev-zoomed')) {
      graph.classList.add('tr-cp-elev-zoomed');
    }
    const nx = detectedNativeBox.x;
    const nw = detectedNativeBox.w;
    if (orig.vb.w > 0 && orig.vb.h > 0) {
      setCssVarIfChanged(graph, '--tr-cp-pr-left', `${(((nx - orig.vb.x) / orig.vb.w) * 100).toFixed(3)}%`);
      setCssVarIfChanged(graph, '--tr-cp-pr-width', `${((nw / orig.vb.w) * 100).toFixed(3)}%`);
      setCssVarIfChanged(graph, '--tr-cp-pr-top', '0.000%');
      setCssVarIfChanged(graph, '--tr-cp-pr-height', '100.000%');
    }
    const fallbackFrac = route && route.totalLen > 0 ? clamp((curDist || 0) / route.totalLen, 0, 1) : 0;
    updateZoomedCursorFor(svg, graph, orig.vb, orig.vb, fallbackFrac);
  }

  function ensureVbObserver(svg) {
    if (!svg || typeof MutationObserver !== 'function') return;
    if (observedSvg === svg && vbObserver) return;
    stopVbObserver();
    observedSvg = svg;
    vbObserver = new MutationObserver(() => {
      if (cleaned || observedSvg !== svg) return;
      const curStr = svg.getAttribute('viewBox');
      if (activeZoomedSvg === svg && lastAppliedVbStr) {
        if (curStr !== lastAppliedVbStr) {
          const curVb = parseViewBox(curStr);
          const appliedVb = parseViewBox(lastAppliedVbStr);
          if (curVb && (!appliedVb || !vbApproxEq(curVb, appliedVb, 1e-4))) {
            if (curVb.w < 0.99 || Math.abs(curVb.x) > 0.005) detectedNativeBox = curVb;
          }
          svg.setAttribute('viewBox', lastAppliedVbStr);
        }
        return;
      }
      if ((zoomManualFull || overviewForceFull) && (canToggleZoom || overviewForceFull) && guardedOrig && curStr !== guardedOrig.viewBox) {
        const curVb = parseViewBox(curStr);
        if (curVb && (curVb.w < 0.99 || Math.abs(curVb.x) > 0.005)) detectedNativeBox = curVb;
        svg.setAttribute('viewBox', guardedOrig.viewBox);
        if (guardedGraph && guardedRoute) {
          applyFullRouteOverride(svg, guardedGraph, guardedOrig, guardedRoute, guardedCurDist);
        }
      }
    });
    try { vbObserver.observe(svg, { attributes: true, attributeFilter: ['viewBox'] }); } catch {}
  }

  function stopFullRouteGuard() {
    guardedOrig = null;
    guardedGraph = null;
    guardedRoute = null;
    guardedCurDist = 0;
  }

  function ensureFullRouteGuard(route, curDist) {
    const svg = findElevationSvg();
    if (!svg) return;
    const graph = (svg.closest && svg.closest('.elev-graph')) || svg.parentNode;
    if (!graph || !graph.querySelector) return;
    let orig = svgOriginals.get(svg);
    if (!orig) {
      const curVbStr = svg.getAttribute('viewBox');
      const curVb = parseViewBox(curVbStr);
      if (!curVb) return;
      const isNativeZoomed = curVb.w < 0.99 || Math.abs(curVb.x) > 0.005;
      if (isNativeZoomed) detectedNativeBox = curVb;
      orig = {
        viewBox: isNativeZoomed ? '0 0 1 1' : curVbStr,
        vb: isNativeZoomed ? { x: 0, y: 0, w: 1, h: 1 } : curVb,
        par: svg.getAttribute('preserveAspectRatio'),
      };
      svgOriginals.set(svg, orig);
    }
    guardedOrig = orig;
    guardedGraph = graph;
    guardedRoute = route;
    guardedCurDist = curDist || 0;
    ensureVbObserver(svg);
    if (zoomAnimStart === null && !activeZoomedSvg && detectedNativeBox) {
      applyFullRouteOverride(svg, graph, orig, route, curDist);
    }
  }

  function applyZoomViewBox(svg, graph, orig, box) {
    const vbStr = `${box.x.toFixed(5)} ${box.y.toFixed(5)} ${box.w.toFixed(5)} ${box.h.toFixed(5)}`;
    if (vbStr !== lastAppliedVbStr || svg.getAttribute('viewBox') !== vbStr) {
      lastAppliedVbStr = vbStr;
      svg.setAttribute('viewBox', vbStr);
    }
    if (svg.getAttribute('preserveAspectRatio') !== 'none') {
      svg.setAttribute('preserveAspectRatio', 'none');
    }
    if (svg.classList && !svg.classList.contains('tr-cp-svg-zoomed')) {
      svg.classList.add('tr-cp-svg-zoomed');
    }
    if (graph && graph.querySelector) {
      if (graph.classList && !graph.classList.contains('tr-cp-elev-zoomed')) {
        graph.classList.add('tr-cp-elev-zoomed');
      }
      const baseX = detectedNativeBox ? detectedNativeBox.x : orig.vb.x;
      const baseW = detectedNativeBox ? detectedNativeBox.w : orig.vb.w;
      const baseY = orig.vb.y;
      const baseH = orig.vb.h;
      if (box.w > 0 && box.h > 0) {
        setCssVarIfChanged(graph, '--tr-cp-pr-left', `${(((baseX - box.x) / box.w) * 100).toFixed(3)}%`);
        setCssVarIfChanged(graph, '--tr-cp-pr-width', `${((baseW / box.w) * 100).toFixed(3)}%`);
        setCssVarIfChanged(graph, '--tr-cp-pr-top', `${(((baseY - box.y) / box.h) * 100).toFixed(3)}%`);
        setCssVarIfChanged(graph, '--tr-cp-pr-height', `${((baseH / box.h) * 100).toFixed(3)}%`);
      }
    }
    if (activeZoomState) {
      activeZoomState.curVb = { x: box.x, w: box.w };
    }
  }

  function stepZoomAndCursor() {
    if (cleaned || !activeZoomedSvg || !activeZoomedGraph || !activeZoomState) {
      cursorRafId = null;
      return;
    }
    if (zoomAnimStart !== null && zoomFromVb && zoomTargetVb) {
      const rawT = clamp((nowMs() - zoomAnimStart) / ZOOM_ANIM_MS, 0, 1);
      const ease = rawT < 0.5
        ? 4 * rawT * rawT * rawT
        : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
      const box = rawT >= 1 ? { ...zoomTargetVb } : interpolateViewBox(zoomFromVb, zoomTargetVb, ease);
      zoomCurrentVb = box;
      const orig = svgOriginals.get(activeZoomedSvg);
      if (orig) applyZoomViewBox(activeZoomedSvg, activeZoomedGraph, orig, box);
      if (rawT >= 1) {
        zoomAnimStart = null;
        zoomFromVb = null;
        if (zoomRestoring) {
          zoomRestoring = false;
          finishRestoreElevationSvg(false);
          return;
        }
      }
    }
    updateZoomedCursor();
    cursorRafId = requestAnimationFrame(stepZoomAndCursor);
  }

  function startCursorRaf() {
    if (cursorRafId !== null || typeof requestAnimationFrame !== 'function') return;
    cursorRafId = requestAnimationFrame(stepZoomAndCursor);
  }

  function stopCursorRaf() {
    if (cursorRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(cursorRafId);
    }
    cursorRafId = null;
  }

  function finishRestoreElevationSvg(immediate = false) {
    stopCursorRaf();
    const keepFullGuard = !immediate && (zoomManualFull || overviewForceFull) && (canToggleZoom || overviewForceFull);
    const keepNativeOverride = keepFullGuard && Boolean(detectedNativeBox);
    activeZoomState = null;
    zoomFromVb = null;
    zoomTargetVb = null;
    zoomCurrentVb = null;
    zoomAnimStart = null;
    zoomRestoring = false;
    lastAppliedVbStr = null;
    lastCursorPx = null;
    lastCursorWidth = null;
    lastCursorHidden = false;
    if (!keepFullGuard) {
      stopFullRouteGuard();
      stopVbObserver();
      detectedNativeBox = null;
    }
    const g = activeZoomedGraph;
    activeZoomedGraph = null;
    if (g && !keepNativeOverride) {
      try {
        if (g.classList) g.classList.remove('tr-cp-elev-zoomed');
        if (g.style && typeof g.style.removeProperty === 'function') {
          g.style.removeProperty('--tr-cp-pr-left');
          g.style.removeProperty('--tr-cp-pr-width');
          g.style.removeProperty('--tr-cp-pr-top');
          g.style.removeProperty('--tr-cp-pr-height');
        }
        const trCursor = g.querySelector ? g.querySelector('.tr-cp-cursor') : null;
        if (trCursor) trCursor.remove();
        if (immediate || !currentOverlayMeta || (currentOverlayMeta.kind !== 'overview' && !S.graph_roadmap)) {
          clearGraphOverlays(g);
        }
      } catch {}
    }
    const svg = activeZoomedSvg;
    activeZoomedSvg = null;
    if (!svg) return;
    const orig = svgOriginals.get(svg);
    try {
      if (orig) {
        svg.setAttribute('viewBox', orig.viewBox);
        if (orig.par !== null) svg.setAttribute('preserveAspectRatio', orig.par);
        else svg.removeAttribute('preserveAspectRatio');
      }
      if (svg.classList) svg.classList.remove('tr-cp-svg-zoomed');
    } catch {}
    if (keepNativeOverride && g && orig && guardedRoute) {
      applyFullRouteOverride(svg, g, orig, guardedRoute, guardedCurDist);
    } else if (!immediate && g && orig && currentOverlayMeta && (currentOverlayMeta.kind === 'overview' || S.graph_roadmap)) {
      updateGraphOverlaysFor(g, orig.vb, orig.vb);
    }
  }

  function restoreElevationSvg(immediate = false) {
    if (immediate || typeof requestAnimationFrame !== 'function' || !activeZoomedSvg || !zoomCurrentVb) {
      finishRestoreElevationSvg(immediate);
      return;
    }
    const orig = svgOriginals.get(activeZoomedSvg);
    if (!orig || vbApproxEq(zoomCurrentVb, orig.vb)) {
      finishRestoreElevationSvg(false);
      return;
    }
    if (zoomRestoring && vbApproxEq(zoomTargetVb, orig.vb)) return;
    zoomRestoring = true;
    zoomFromVb = { ...zoomCurrentVb };
    zoomTargetVb = { ...orig.vb };
    zoomAnimStart = nowMs();
    startCursorRaf();
  }

  function zoomElevationSvg(route, winStartDist, winEndDist, curDist) {
    if (!S.zoom_elevation_svg || !route || !(route.totalLen > 0)) {
      restoreElevationSvg(!route);
      return;
    }
    const svg = findElevationSvg();
    if (!svg) {
      restoreElevationSvg(true);
      return;
    }
    if (activeZoomedSvg && activeZoomedSvg !== svg) {
      restoreElevationSvg(true);
    }
    let orig = svgOriginals.get(svg);
    const curVbStr = svg.getAttribute('viewBox');
    const curVb = parseViewBox(curVbStr);
    if (!orig) {
      if (!curVb) return;
      const isNativeZoomed = curVb.w < 0.99 || Math.abs(curVb.x) > 0.005;
      if (isNativeZoomed) detectedNativeBox = curVb;
      orig = {
        viewBox: isNativeZoomed ? '0 0 1 1' : curVbStr,
        vb: isNativeZoomed ? { x: 0, y: 0, w: 1, h: 1 } : curVb,
        par: svg.getAttribute('preserveAspectRatio'),
      };
      svgOriginals.set(svg, orig);
    }

    const sampled = getSvgSamples(svg, orig.vb);
    if (!sampled || !(sampled.xMax > sampled.xMin)) return;

    const f0 = clamp(winStartDist / route.totalLen, 0, 1);
    const f1 = clamp(winEndDist / route.totalLen, 0, 1);
    if (f1 - f0 <= 0.005 || f1 - f0 >= 0.96) {
      restoreElevationSvg(false);
      return;
    }

    const spanX = sampled.xMax - sampled.xMin;
    const sx0 = sampled.xMin + f0 * spanX;
    const sx1 = sampled.xMin + f1 * spanX;
    const sw = sx1 - sx0;

    let yMin = Infinity, yMax = -Infinity;
    for (const p of sampled.pts) {
      if (p.x >= sx0 && p.x <= sx1) {
        if (p.y < yMin) yMin = p.y;
        if (p.y > yMax) yMax = p.y;
      }
    }
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
      yMin = orig.vb.y;
      yMax = orig.vb.y + orig.vb.h;
    }
    const minYSpan = orig.vb.h * 0.12;
    const ySpan = Math.max(minYSpan, yMax - yMin);
    const sy0 = Math.max(orig.vb.y, yMin - ySpan * 0.18);
    const sy1 = Math.min(orig.vb.y + orig.vb.h, yMax + ySpan * 0.14);
    const svh = Math.max(orig.vb.h * 0.08, sy1 - sy0);

    const nextTarget = { x: sx0, y: sy0, w: sw, h: svh };
    const graph = (svg.closest && svg.closest('.elev-graph')) || svg.parentNode;
    if (!graph || !graph.querySelector) return;

    const fallbackFrac = clamp((curDist || 0) / route.totalLen, 0, 1);
    const isSameSvg = activeZoomedSvg === svg && activeZoomedGraph === graph && zoomCurrentVb;

    activeZoomedSvg = svg;
    activeZoomedGraph = graph;
    ensureVbObserver(svg);

    if (!activeZoomState) {
      activeZoomState = {
        vb: orig.vb,
        curVb: isSameSvg ? { x: zoomCurrentVb.x, w: zoomCurrentVb.w } : { x: orig.vb.x, w: orig.vb.w },
        fallbackFrac,
      };
    } else {
      activeZoomState.vb = orig.vb;
      activeZoomState.fallbackFrac = fallbackFrac;
    }

    if (typeof requestAnimationFrame !== 'function') {
      zoomCurrentVb = nextTarget;
      zoomTargetVb = nextTarget;
      zoomFromVb = null;
      zoomAnimStart = null;
      zoomRestoring = false;
      applyZoomViewBox(svg, graph, orig, nextTarget);
      updateZoomedCursor();
      return;
    }

    if (!isSameSvg) {
      const startVb = curVb ? { ...curVb } : { ...orig.vb };
      zoomCurrentVb = startVb;
      zoomFromVb = { ...startVb };
      zoomTargetVb = nextTarget;
      zoomAnimStart = nowMs();
      zoomRestoring = false;
      applyZoomViewBox(svg, graph, orig, zoomCurrentVb);
      updateZoomedCursor();
      startCursorRaf();
      return;
    }

    if (zoomRestoring || !vbApproxEq(zoomTargetVb, nextTarget)) {
      zoomRestoring = false;
      zoomFromVb = { ...zoomCurrentVb };
      zoomTargetVb = nextTarget;
      zoomAnimStart = nowMs();
      startCursorRaf();
    }
  }

  /* ---------- Route Extraction & 2-Stage Climb Detection ---------- */
  function resolveRoute() {
    try {
      const rc = window.btApp && (window.btApp.riderController || window.btApp.rideController);
      if (!rc) return null;
      const focal = rc.focalRider || rc.ego;
      const prev = focal && focal.sim && focal.sim.prevPathNode;
      if (!prev) return null;

      let list = null;
      if (prev.pathNode && Array.isArray(prev.pathNode.list) && prev.pathNode.list.length > 2) {
        list = prev.pathNode.list;
      } else if (Array.isArray(prev.list) && prev.list.length > 2) {
        list = prev.list;
      }
      if (!list || list.length < 3) return null;

      if (cachedRoute && cachedRoute.listRef === list) {
        return { route: cachedRoute, focal, prev };
      }

      restoreElevationSvg(true);

      const n = list.length;
      const pts = new Array(n);
      const centerPts = new Array(n);
      const widths = new Float32Array(n);
      let hasExplicitCenter = false;

      // Check if Biketerra exposes a separate road-centerline node list (e.g. currentRoadNode)
      const roadNode = focal && focal.sim && focal.sim.currentRoadNode;
      let roadList = null;
      if (roadNode && roadNode !== prev) {
        if (roadNode.pathNode && Array.isArray(roadNode.pathNode.list) && roadNode.pathNode.list.length === n && roadNode.pathNode.list !== list) {
          roadList = roadNode.pathNode.list;
        } else if (Array.isArray(roadNode.list) && roadNode.list.length === n && roadNode.list !== list) {
          roadList = roadNode.list;
        }
      }

      for (let i = 0; i < n; i++) {
        const node = list[i];
        const inner = (node && node.pathNode) ? node.pathNode : node;
        const p = inner && (inner.p || inner.pos || inner.position);
        if (!p || typeof p.x !== 'number') return null;
        pts[i] = { x: p.x, y: Number.isFinite(p.y) ? p.y : 0, z: Number.isFinite(p.z) ? p.z : 0 };

        // The rider path can be offset or narrower than its backing road mesh.
        const road = inner.roadNode ?? node?.roadNode;
        const roadCenter = road?.p;
        let cp = Number.isFinite(roadCenter?.x) && Number.isFinite(roadCenter.z) ? roadCenter : null;
        if (cp) hasExplicitCenter = true;
        if (!cp && roadList) {
          const rn = roadList[i];
          const ri = (rn && rn.pathNode) ? rn.pathNode : rn;
          const rp = ri && (ri.p || ri.pos || ri.position);
          if (rp && typeof rp.x === 'number') cp = rp;
        }
        if (!cp && inner) {
          const cand = inner.roadCenter || inner.center || inner.roadPos;
          if (cand && typeof cand.x === 'number') cp = cand;
        }
        if (cp) {
          centerPts[i] = { x: cp.x, y: Number.isFinite(cp.y) ? cp.y : pts[i].y, z: Number.isFinite(cp.z) ? cp.z : pts[i].z };
          if (Math.hypot(cp.x - pts[i].x, cp.z - pts[i].z) > 0.05) hasExplicitCenter = true;
        } else {
          centerPts[i] = pts[i];
        }

        const rw = inner && (inner.roadWidth ?? inner.width ?? inner.w ?? (typeof inner.halfWidth === 'number' ? inner.halfWidth * 2 : null));
        const nativeWidth = Number.isFinite(road?.halfWidth) ? road.halfWidth * 2 : 0;
        widths[i] = nativeWidth > 0 ? nativeWidth : (typeof rw === 'number' && rw >= 3 && rw <= 24 ? rw : 6.0);
      }

      // Detect left-hand vs right-hand driving side for lane-to-centerline fallback when no explicit center exists
      const bt = window.btApp;
      const sampleNode = list[0];
      const sampleInner = (sampleNode && sampleNode.pathNode) ? sampleNode.pathNode : sampleNode;
      const driveLeft = Boolean(
        (bt && (bt.driveOnLeft || bt.leftHandTraffic || (bt.route && (bt.route.driveOnLeft || bt.route.leftHandTraffic)))) ||
        (sampleInner && (sampleInner.driveOnLeft || sampleInner.leftHandTraffic))
      );
      // Biketerra's pathNode.p tracks the rider's driving lane (~1.75m right of the dashed centerline in RHT)
      const laneCenterShift = hasExplicitCenter ? 0.0 : (driveLeft ? 1.75 : -1.75);

      const dist = new Float64Array(n);
      for (let i = 1; i < n; i++) {
        const dx = pts[i].x - pts[i - 1].x;
        const dy = pts[i].y - pts[i - 1].y;
        const dz = pts[i].z - pts[i - 1].z;
        dist[i] = dist[i - 1] + Math.hypot(dx, dy, dz);
      }
      const totalLen = dist[n - 1];
      if (!(totalLen > 1)) return null;

      const loopGap = Math.hypot(pts[n - 1].x - pts[0].x, pts[n - 1].z - pts[0].z);
      const isLoop = n > 20 && loopGap < 80;

      const grades = new Float32Array(n);
      let back = 0, fwd = 0;
      for (let i = 0; i < n; i++) {
        const d = dist[i];
        while (back < i && d - dist[back] > 18) back++;
        while (fwd + 1 < n && dist[fwd] - d < 18) fwd++;
        const span = Math.max(1, dist[fwd] - dist[back]);
        grades[i] = clamp(((pts[fwd].y - pts[back].y) / span) * 100, -35, 35);
      }

      let totalAscent = 0;
      let totalDescent = 0;
      let prevSampleY = pts[0].y;
      let nextSampleD = 20;
      for (let i = 1; i < n; i++) {
        if (dist[i] >= nextSampleD || i === n - 1) {
          const dy = pts[i].y - prevSampleY;
          if (dy > 0) totalAscent += dy;
          else if (dy < 0) totalDescent += -dy;
          prevSampleY = pts[i].y;
          nextSampleD = dist[i] + 20;
        }
      }
      const netElev = pts[n - 1].y - pts[0].y;
      const avgGrade = (netElev / totalLen) * 100;

      cachedRoute = {
        listRef: list, pts, centerPts, hasExplicitCenter, laneCenterShift,
        widths, dist, grades, totalLen, isLoop, n, netElev, avgGrade, totalAscent, totalDescent,
      };
      cachedClimbsKey = '';
      inspectedClimbIndex = null;
      lastActiveClimb = null;
      summitHold = null;
      paceLastMs = null;
      paceLastDist = null;
      paceLastElev = null;
      speedEma = null;
      vamEma = null;
      stoppedSinceMs = null;
      zoomManualFull = false;
      canToggleZoom = false;
      lastIdx = 0;
      return { route: cachedRoute, focal, prev };
    } catch {
      return null;
    }
  }

  function sampleRawAtDist(route, targetDist) {
    const { pts, dist, grades, totalLen, n } = route;
    const d = clamp(targetDist, 0, totalLen);
    let lo = 0, hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (dist[mid] <= d) lo = mid;
      else hi = mid;
    }
    const segLen = dist[hi] - dist[lo];
    const t = segLen > 1e-6 ? clamp((d - dist[lo]) / segLen, 0, 1) : 0;
    return {
      y: pts[lo].y + (pts[hi].y - pts[lo].y) * t,
      grade: grades[lo] + (grades[hi] - grades[lo]) * t,
    };
  }

  const isImp = () => S.units === 'imperial';

  function detectClimbs(route, modeKey, sensKey, pgpxPowerVal) {
    const cfg = SENSITIVITY_CFG[sensKey] || SENSITIVITY_CFG.all;
    const totalLen = route.totalLen;
    const useProcessGpx = modeKey === 'processgpx';
    const absMinLen = useProcessGpx ? 80 : Math.min(cfg.minLen, cfg.punchyMinLen || cfg.minLen);
    if (totalLen < absMinLen) return [];

    const STEP = 20;
    const m = Math.max(4, Math.floor(totalLen / STEP) + 1);
    const gridD = new Float64Array(m);
    const gridRawY = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      const d = Math.min(totalLen, i * STEP);
      gridD[i] = d;
      gridRawY[i] = sampleRawAtDist(route, d).y;
    }

    const smoothPass = (src) => {
      const out = new Float64Array(m);
      out[0] = src[0];
      out[m - 1] = src[m - 1];
      for (let i = 1; i < m - 1; i++) {
        out[i] = 0.25 * src[i - 1] + 0.5 * src[i] + 0.25 * src[i + 1];
      }
      return out;
    };
    const gridElev = smoothPass(gridRawY);
    const gridY = smoothPass(gridElev);

    const sampleElev = (d) => {
      const clamped = clamp(d, 0, totalLen);
      const fi = clamped / STEP;
      const i0 = clamp(Math.floor(fi), 0, m - 1);
      const i1 = Math.min(m - 1, i0 + 1);
      const span = gridD[i1] - gridD[i0];
      const t = span > 1e-6 ? clamp((clamped - gridD[i0]) / span, 0, 1) : 0;
      return gridElev[i0] + (gridElev[i1] - gridElev[i0]) * t;
    };

    const buildClimbRecord = (sIdx, pIdx) => {
      const startDist = gridD[sIdx];
      const endDist = gridD[pIdx];
      const lengthM = endDist - startDist;
      const startElev = gridElev[sIdx];
      const endElev = gridElev[pIdx];
      const netGain = endElev - startElev;
      if (!(lengthM > 0) || !(netGain > 0)) return null;
      const avgGrade = (netGain / lengthM) * 100;
      const score = lengthM * avgGrade;

      const segM = 50;
      const segments = [];
      let segStart = startDist;
      while (segStart < endDist - 1) {
        let segEnd = Math.min(endDist, segStart + segM);
        if (endDist - segEnd > 0 && endDist - segEnd < 10) segEnd = endDist;
        const len = segEnd - segStart;
        const segGrade = ((sampleElev(segEnd) - sampleElev(segStart)) / Math.max(5, len)) * 100;
        segments.push({
          offsetM: segStart - startDist,
          lenM: len,
          grade: segGrade,
          color: gradeColor(segGrade),
        });
        segStart = segEnd;
      }

      const steps = 64;
      const cumAscent = new Float64Array(steps + 1);
      let prevY = sampleElev(startDist);
      for (let k = 1; k <= steps; k++) {
        const d = startDist + (k / steps) * lengthM;
        const y = sampleElev(d);
        const dy = y - prevY;
        cumAscent[k] = cumAscent[k - 1] + (dy > 0 ? dy : 0);
        prevY = y;
      }

      const climbObj = {
        startDist,
        endDist,
        lengthM,
        startElev,
        endElev,
        ascentM: Math.max(netGain, cumAscent[steps]),
        avgGrade,
        score,
        cat: classifyClimb(lengthM, avgGrade, score),
        segments,
        cumAscent,
        landmarks: [],
      };
      climbObj.landmarks = findClimbLandmarks(climbObj);
      return climbObj;
    };

    const rawClimbs = [];

    if (useProcessGpx) {
      // Faithful port of djconnel/processGPX: climbRating, simplifyProfile, recursive findClimbs, 5% peak/valley stretch
      const p = clamp(Number.isFinite(pgpxPowerVal) ? pgpxPowerVal : 0.5, 0.25, 3.0);
      const pgpxCfg = PROCESSGPX_CFG[sensKey] || PROCESSGPX_CFG.medium;
      const threshold = pgpxCfg.threshold;

      const pgpxRating = (i, j) => {
        const ds = gridD[j] - gridD[i];
        if (!(ds > 0)) return 0;
        const dz = gridY[j] - gridY[i];
        if (dz === 0) return 0;
        return dz * Math.pow(Math.abs((10 * dz) / ds), p);
      };

      const simplifyMonotonic = (idxList) => {
        const len = idxList.length;
        const first = idxList[0];
        const last = idxList[len - 1];
        const dz = gridY[last] - gridY[first];
        const ds = gridD[last] - gridD[first];
        const sign = dz > 0 ? 1 : (dz < 0 ? -1 : 0);
        if (len <= 2 || Math.abs(dz) < 1 || ds < 50 || sign === 0) {
          return [last];
        }

        const gAvg = dz / ds;
        let gMax = 1.1 * gAvg;
        let igMax = -1;
        for (let i = 0; i < len - 1; i++) {
          const stepDs = gridD[idxList[i + 1]] - gridD[idxList[i]];
          if (stepDs > 0) {
            const g = (gridY[idxList[i + 1]] - gridY[idxList[i]]) / stepDs;
            if (g * sign > gMax * sign) {
              gMax = g;
              igMax = i;
            }
          }
        }
        if (igMax < 0) return [last];

        let i1 = igMax;
        let i2 = igMax + 1;
        while (i1 > 0 || i2 < len - 1) {
          const rCur = sign * pgpxRating(idxList[i1], idxList[i2]);
          const r1 = i1 > 0 ? sign * pgpxRating(idxList[i1 - 1], idxList[i2]) : 0;
          const r2 = i2 < len - 1 ? sign * pgpxRating(idxList[i1], idxList[i2 + 1]) : 0;
          if (r1 > rCur && r1 > r2) i1--;
          else if (r2 > rCur && r2 > r1) i2++;
          else break;
        }

        const out = [];
        const pushUniq = (v) => { if (!out.length || out[out.length - 1] !== v) out.push(v); };
        if (i1 > 0) {
          const left = simplifyMonotonic(idxList.slice(0, i1 + 1));
          for (let k = 0; k < left.length; k++) pushUniq(left[k]);
        }
        pushUniq(idxList[i2]);
        if (i2 < len - 1) {
          const right = simplifyMonotonic(idxList.slice(i2));
          for (let k = 0; k < right.length; k++) pushUniq(right[k]);
        }
        return out;
      };

      // Extract local extrema and simplify each monotonic segment between them
      const cmp = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
      const keypoints = [0];
      const simplified = [0];
      const pushSimp = (arr) => {
        for (let k = 0; k < arr.length; k++) {
          if (simplified[simplified.length - 1] !== arr[k]) simplified.push(arr[k]);
        }
      };
      for (let i = 1; i < m - 1; i++) {
        if (cmp(gridY[i - 1], gridY[i]) !== cmp(gridY[i], gridY[i + 1])) {
          const prevKp = keypoints[keypoints.length - 1];
          keypoints.push(i);
          const slice = [];
          for (let k = prevKp; k <= i; k++) slice.push(k);
          pushSimp(simplifyMonotonic(slice));
        }
      }
      {
        const lastKp = keypoints[keypoints.length - 1];
        const slice = [];
        for (let k = lastKp; k < m; k++) slice.push(k);
        pushSimp(simplifyMonotonic(slice));
      }

      // Recursive divide-and-conquer search for maximum-rating climb intervals above threshold
      const foundPairs = [];
      const findRecursive = (subIdx) => {
        const kLen = subIdx.length;
        if (kLen < 2) return;
        let bestR = threshold;
        let bestI = -1;
        let bestJ = -1;
        for (let j = 1; j < kLen; j++) {
          const gj = subIdx[j];
          const yj = gridY[gj];
          const dj = gridD[gj];
          for (let i = 0; i < j; i++) {
            const gi = subIdx[i];
            const dz = yj - gridY[gi];
            if (!(dz > 0)) continue;
            const ds = dj - gridD[gi];
            if (ds < 80) continue;
            const r = dz * Math.pow((10 * dz) / ds, p);
            if (r > bestR) {
              bestR = r;
              bestI = i;
              bestJ = j;
            }
          }
        }
        if (bestI >= 0) {
          if (bestI > 0) findRecursive(subIdx.slice(0, bestI + 1));
          foundPairs.push([subIdx[bestI], subIdx[bestJ]]);
          if (bestJ < kLen - 1) findRecursive(subIdx.slice(bestJ));
        }
      };
      findRecursive(simplified);

      // 5% peak/valley endpoint stretch (matches processGPX -autoSegmentStretch default 0.05)
      const STRETCH = 0.05;
      for (let c = 0; c < foundPairs.length; c++) {
        let sIdx = foundPairs[c][0];
        let pIdx = foundPairs[c][1];
        const stretchD = STRETCH * (gridD[pIdx] - gridD[sIdx]);
        const prevEnd = c > 0 ? foundPairs[c - 1][1] : 0;
        const nextStart = c + 1 < foundPairs.length ? foundPairs[c + 1][0] : m - 1;

        for (let j = sIdx - 1; j > prevEnd && (gridD[sIdx] - gridD[j]) < stretchD; j--) {
          if (gridY[j + 1] > gridY[j] && gridY[j - 1] >= gridY[j]) {
            sIdx = j;
            break;
          }
        }
        for (let j = pIdx + 1; j < nextStart && (gridD[j] - gridD[pIdx]) < stretchD; j++) {
          if (gridY[j + 1] <= gridY[j] && gridY[j - 1] < gridY[j]) {
            pIdx = j;
            break;
          }
        }
        foundPairs[c][0] = sIdx;
        foundPairs[c][1] = pIdx;

        const rec = buildClimbRecord(sIdx, pIdx);
        if (rec) rawClimbs.push(rec);
      }
    } else {
      const gridSlope = new Float32Array(m);
      for (let i = 0; i < m; i++) {
        const lo = Math.max(0, i - 2);
        const hi = Math.min(m - 1, i + 2);
        const span = Math.max(1, gridD[hi] - gridD[lo]);
        gridSlope[i] = ((gridY[hi] - gridY[lo]) / span) * 100;
      }

      // Stage 1: Grade-aware seed extraction
      const START_GRADE = 2.2;
      const CONT_GRADE = 2.0;
      const MAX_SEED_DIP_M = 8;
      const MAX_SEED_FLAT_M = 200;

      const seeds = [];
      let inSeed = false;
      let seedStart = 0;
      let peakIdx = 0;
      let peakY = gridY[0];
      let lastActiveIdx = 0;
      let runStart = -1;

      const pushSeed = (sIdx, pIdx) => {
        if (pIdx <= sIdx) return;
        const len = gridD[pIdx] - gridD[sIdx];
        const gain = gridElev[pIdx] - gridElev[sIdx];
        if (len >= 80 && gain >= 3) seeds.push({ s: sIdx, e: pIdx });
      };

      for (let i = 0; i < m; i++) {
        const y = gridY[i];
        const sl = gridSlope[i];
        if (!inSeed) {
          if (sl >= START_GRADE) {
            if (runStart < 0) runStart = Math.max(0, i - 1);
            if (gridD[i] - gridD[runStart] >= 40 || y - gridY[runStart] >= 3) {
              inSeed = true;
              seedStart = runStart;
              peakIdx = i;
              peakY = y;
              lastActiveIdx = i;
            }
          } else {
            runStart = -1;
          }
        } else {
          if (sl >= CONT_GRADE) lastActiveIdx = i;
          if (y > peakY && (gridD[i] - gridD[lastActiveIdx]) <= 120) {
            peakY = y;
            peakIdx = i;
          }
          const drop = peakY - y;
          const flatSpan = gridD[i] - gridD[lastActiveIdx];
          if (drop >= MAX_SEED_DIP_M || flatSpan >= MAX_SEED_FLAT_M) {
            pushSeed(seedStart, peakIdx);
            inSeed = false;
            runStart = sl >= START_GRADE ? Math.max(peakIdx, i - 1) : -1;
          }
        }
      }
      if (inSeed) pushSeed(seedStart, peakIdx);

      // Stage 2: Merge adjacent seeds across short benches / dips
      let merged = true;
      while (merged && seeds.length > 1) {
        merged = false;
        for (let i = 0; i < seeds.length - 1; i++) {
          const a = seeds[i];
          const b = seeds[i + 1];
          if (b.e <= a.e) {
            seeds.splice(i + 1, 1);
            merged = true;
            break;
          }
          const gapLen = gridD[b.s] - gridD[a.e];
          const lenA = gridD[a.e] - gridD[a.s];
          const lenB = gridD[b.e] - gridD[b.s];
          const gainA = gridElev[a.e] - gridElev[a.s];
          const gainB = gridElev[b.e] - gridElev[b.s];
          const combLen = gridD[b.e] - gridD[a.s];
          const combGain = gridElev[b.e] - gridElev[a.s];
          const combAvg = combLen > 0 ? (combGain / combLen) * 100 : 0;

          let minGapY = gridY[a.e];
          for (let k = Math.max(0, a.e); k <= Math.min(m - 1, b.s); k++) {
            if (gridY[k] < minGapY) minGapY = gridY[k];
          }
          const gapDrop = Math.max(0, gridY[a.e] - minGapY);
          const maxGap = Math.min(600, Math.max(250, 0.35 * (lenA + lenB)));
          const maxDrop = Math.min(25, Math.max(12, 0.25 * (gainA + gainB)));

          if (
            gapLen <= maxGap &&
            gapDrop <= maxDrop &&
            combGain > Math.max(gainA, gainB) &&
            combAvg >= Math.max(2.6, cfg.minAvgGrade - 0.3)
          ) {
            a.e = b.e;
            seeds.splice(i + 1, 1);
            merged = true;
            break;
          }
        }
      }

      // Stage 3: Trim edges, qualify, categorize, build 50m segments & roadmap landmarks
      for (const seed of seeds) {
        let sIdx = seed.s;
        let pIdx = seed.e;

        while (sIdx + 2 <= pIdx) {
          const segD = Math.max(1, gridD[sIdx + 2] - gridD[sIdx]);
          const segG = ((gridY[sIdx + 2] - gridY[sIdx]) / segD) * 100;
          if (segG < 2.0) sIdx++;
          else break;
        }
        while (pIdx - 2 >= sIdx) {
          const segD = Math.max(1, gridD[pIdx] - gridD[pIdx - 2]);
          const segG = ((gridY[pIdx] - gridY[pIdx - 2]) / segD) * 100;
          if (segG < 1.0) pIdx--;
          else break;
        }
        if (pIdx <= sIdx) continue;

        const lengthM = gridD[pIdx] - gridD[sIdx];
        const netGain = gridElev[pIdx] - gridElev[sIdx];
        const avgGrade = lengthM > 0 ? (netGain / lengthM) * 100 : 0;
        const score = lengthM * avgGrade;

        const passesStd = lengthM >= cfg.minLen && avgGrade >= cfg.minAvgGrade && score >= cfg.minScore;
        const passesPunchy =
          lengthM >= (cfg.punchyMinLen || cfg.minLen) &&
          avgGrade >= (cfg.punchyMinGrade || cfg.minAvgGrade) &&
          score >= (cfg.punchyMinScore || cfg.minScore);
        if (!(passesStd || passesPunchy) || netGain <= 0) continue;

        const rec = buildClimbRecord(sIdx, pIdx);
        if (rec) rawClimbs.push(rec);
      }
    }

    const totalClimbs = rawClimbs.length;
    for (let i = 0; i < totalClimbs; i++) {
      rawClimbs[i].index = i + 1;
      rawClimbs[i].totalClimbs = totalClimbs;
    }
    return rawClimbs;
  }

  function findFocalDistance(route, focal, prev) {
    const { pts, dist, n } = route;
    const pos = focal && focal.sim && (focal.sim.midPosition || focal.sim.position);
    let hint = Number.isInteger(prev.index) && prev.index >= 0 && prev.index < n ? prev.index : lastIdx;
    if (!pos || typeof pos.x !== 'number') {
      lastIdx = hint;
      return { curDist: dist[hint], idx: hint };
    }

    let bestIdx = hint;
    let bestD2 = Infinity;
    const lo = Math.max(0, hint - 30);
    const hi = Math.min(n - 1, hint + 30);
    for (let i = lo; i <= hi; i++) {
      const dx = pts[i].x - pos.x;
      const dz = pts[i].z - pos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
    }
    if (bestD2 > 900) {
      for (let i = 0; i < n; i++) {
        const dx = pts[i].x - pos.x;
        const dz = pts[i].z - pos.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
      }
    }
    lastIdx = bestIdx;

    let curDist = dist[bestIdx];
    const trySeg = (a, b) => {
      const vx = pts[b].x - pts[a].x;
      const vz = pts[b].z - pts[a].z;
      const len2 = vx * vx + vz * vz;
      if (len2 < 1e-4) return null;
      const t = ((pos.x - pts[a].x) * vx + (pos.z - pts[a].z) * vz) / len2;
      if (t < 0 || t > 1) return null;
      const px = pts[a].x + vx * t;
      const pz = pts[a].z + vz * t;
      return { d: dist[a] + (dist[b] - dist[a]) * t, d2: (pos.x - px) ** 2 + (pos.z - pz) ** 2 };
    };
    const candA = bestIdx > 0 ? trySeg(bestIdx - 1, bestIdx) : null;
    const candB = bestIdx + 1 < n ? trySeg(bestIdx, bestIdx + 1) : null;
    if (candA && (!candB || candA.d2 <= candB.d2)) curDist = candA.d;
    else if (candB) curDist = candB.d;

    return { curDist, idx: bestIdx };
  }

  function ascentLeftOnClimb(climb, frac) {
    const f = clamp(frac, 0, 1) * (climb.cumAscent.length - 1);
    const i0 = Math.floor(f);
    const i1 = Math.min(climb.cumAscent.length - 1, i0 + 1);
    const t = f - i0;
    const done = climb.cumAscent[i0] + (climb.cumAscent[i1] - climb.cumAscent[i0]) * t;
    return Math.max(0, climb.ascentM - done);
  }

  /* ---------- Live Pace, VAM & Time-to-Summit Estimator ---------- */
  function updatePaceTracker(tNow, focal, curDist, curElev, curGrade) {
    const simSpeed = focal && focal.sim && Number.isFinite(focal.sim.speed) && focal.sim.speed >= 0
      ? focal.sim.speed
      : null;

    let instSpeed = simSpeed;
    let instVam = null;
    let dtSec = 0;

    if (paceLastMs !== null && paceLastDist !== null && paceLastElev !== null) {
      dtSec = (tNow - paceLastMs) / 1000;
      const dd = curDist - paceLastDist;
      const dy = curElev - paceLastElev;
      if (dtSec > 0.05 && dtSec < 5.0 && Math.abs(dd) < 150) {
        if (instSpeed === null && dd >= 0) instSpeed = dd / dtSec;
        if (dy > 0) instVam = (dy / dtSec) * 3600;
      } else if (dtSec >= 5.0 || Math.abs(dd) >= 150) {
        speedEma = null;
        vamEma = null;
      }
    }
    paceLastMs = tNow;
    paceLastDist = curDist;
    paceLastElev = curElev;

    if (instSpeed !== null && Number.isFinite(instSpeed)) {
      if (instSpeed < 0.5) {
        if (stoppedSinceMs === null) stoppedSinceMs = tNow;
      } else {
        stoppedSinceMs = null;
        const alphaSpd = dtSec > 0 ? clamp(dtSec / 14, 0.02, 0.25) : 0.12;
        speedEma = speedEma === null ? instSpeed : speedEma + alphaSpd * (instSpeed - speedEma);

        const effGrade = Number.isFinite(curGrade) && curGrade > 1.0 ? curGrade : 0;
        const gradeVam = instSpeed * (effGrade / 100) * 3600;
        const sampleVam = (instVam !== null && instVam > 60) ? instVam : (gradeVam > 60 ? gradeVam : null);
        if (sampleVam !== null) {
          const clampedVam = clamp(sampleVam, 120, 2600);
          const alphaVam = dtSec > 0 ? clamp(dtSec / 24, 0.015, 0.18) : 0.1;
          vamEma = vamEma === null ? clampedVam : vamEma + alphaVam * (clampedVam - vamEma);
        }
      }
    }
  }

  function estimateSummitEtaSec(distLeft, ascentLeft, remAvgGrade) {
    if (!(distLeft > 5)) return 0;
    if (stoppedSinceMs !== null && (nowMs() - stoppedSinceMs) > 3000) return null;

    const spd = speedEma && speedEma >= 0.8 ? speedEma : null;
    const vam = vamEma && vamEma >= 150 ? vamEma : null;

    const etaBySpeed = spd ? distLeft / spd : null;
    const etaByVam = (vam && ascentLeft > 5) ? (ascentLeft / vam) * 3600 : null;

    if (etaByVam !== null && remAvgGrade >= 5.0) return etaByVam;
    if (etaByVam !== null && etaBySpeed !== null && remAvgGrade >= 3.0) {
      const wVam = clamp((remAvgGrade - 3.0) / 2.0, 0, 1);
      return etaByVam * wVam + etaBySpeed * (1 - wVam);
    }
    return etaBySpeed !== null ? etaBySpeed : etaByVam;
  }

  function fmtEta(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec) || sec <= 0) return '\u2014';
    if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
    if (sec < 600) {
      const m = Math.floor(sec / 60);
      const s = Math.round(sec % 60);
      if (s === 60) return `${m + 1}:00`;
      return `${m}:${String(s).padStart(2, '0')}`;
    }
    const mins = Math.round(sec / 60);
    if (mins < 60) return `~${mins}m`;
    const h = Math.floor(mins / 60);
    const remM = mins % 60;
    return `~${h}h ${String(remM).padStart(2, '0')}m`;
  }

  function fmtDist(m) {
    if (isImp()) {
      const mi = m / 1609.344;
      if (mi >= 0.25) return `${mi.toFixed(2)} mi`;
      return `${Math.round(m / 0.9144)} yd`;
    }
    if (m >= 1000) return `${(m / 1000).toFixed(2)} km`;
    return `${Math.round(m)} m`;
  }
  function fmtDistShort(m) {
    if (isImp()) {
      const mi = m / 1609.344;
      return mi >= 0.25 ? `${mi.toFixed(1)}mi` : `${Math.round(m / 0.9144)}yd`;
    }
    return m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m)}m`;
  }
  function fmtStepDist(m) {
    if (isImp()) return `${Math.max(10, Math.round((m / 0.9144) / 10) * 10)}yd`;
    return `${Math.max(10, Math.round(m / 10) * 10)}m`;
  }
  function fmtElev(m) {
    if (isImp()) return `${Math.round(m / 0.3048)} ft`;
    return `${Math.round(m)} m`;
  }

  function describeNoClimbRoute(route) {
    if (!route || !(route.totalLen > 0)) {
      return { title: 'Flat Route', detail: 'No climbs detected', expandedTitle: 'No Climbs Detected' };
    }
    const { netElev = 0, avgGrade = 0, totalAscent = 0, totalDescent = 0, totalLen } = route;
    const km = Math.max(0.1, totalLen / 1000);
    if (netElev <= -25 && avgGrade <= -1.0 && totalDescent >= totalAscent * 1.5) {
      return {
        title: 'Downhill Route',
        detail: `-${fmtElev(Math.abs(netElev))} \u00b7 ${avgGrade.toFixed(1)}% avg`,
        expandedTitle: `Downhill Route (-${fmtElev(Math.abs(netElev))})`,
      };
    }
    if (totalAscent >= 50 && (totalAscent / km) >= 10) {
      return {
        title: 'Rolling Route',
        detail: `+${fmtElev(totalAscent)} \u00b7 no major climbs`,
        expandedTitle: 'Rolling Route',
      };
    }
    return {
      title: 'Flat Route',
      detail: 'No climbs detected',
      expandedTitle: 'No Climbs Detected',
    };
  }

  /* ---------- Time-Adaptive Quiet Shift-Ahead Callout ---------- */
  function computeShiftCallout(climb, distIntoClimb, distLeft, curGrade) {
    if (!climb || !climb.segments || !climb.segments.length) return null;

    const spd = (speedEma && speedEma >= 1.2) ? speedEma : 4.2;
    const minAheadM = clamp(spd * 3, 15, 45);
    const maxAheadM = clamp(spd * 30, 95, 240);
    const summitAlertM = clamp(spd * 30, 100, 200);

    if (distLeft > 5 && distLeft <= summitAlertM) {
      return {
        kind: 'summit',
        text: `TOP in ${fmtStepDist(distLeft)}`,
        bg: '',
        darkText: false,
      };
    }

    const baseG = Number.isFinite(curGrade) ? curGrade : climb.avgGrade;
    let steepHit = null;
    let easeHit = null;

    for (const seg of climb.segments) {
      const aheadM = seg.offsetM - distIntoClimb;
      if (aheadM < minAheadM) continue;
      if (aheadM > maxAheadM) break;

      if (seg.grade >= baseG + 2.5 && seg.grade >= 6.5) {
        if (!steepHit || seg.grade > steepHit.grade + 1.5) {
          steepHit = { aheadM, grade: seg.grade, color: seg.color };
        }
      }
      if (baseG >= 6.0 && seg.grade <= baseG - 3.0 && seg.grade <= 4.0) {
        if (!easeHit) {
          easeHit = { aheadM, grade: seg.grade, color: seg.color };
        }
      }
    }

    if (steepHit) {
      return {
        kind: 'steep',
        text: `\u2197 ${Math.round(steepHit.grade)}% in ${fmtStepDist(steepHit.aheadM)}`,
        bg: steepHit.color,
        darkText: !isDarkColor(steepHit.color),
      };
    }
    if (easeHit) {
      return {
        kind: 'ease',
        text: `\u2198 ${Math.round(easeHit.grade)}% in ${fmtStepDist(easeHit.aheadM)}`,
        bg: easeHit.color,
        darkText: !isDarkColor(easeHit.color),
      };
    }
    return null;
  }

  /* ---------- Live Native Gauges (Draft & Grade) ---------- */
  function syncRoadGauges() {
    const shouldHide =
      !cleaned &&
      Boolean(S.replace_road_dials) &&
      ui.root.classList.contains('tr-cp-docked') &&
      ui.root.style.display !== 'none';

    const row = shouldHide && typeof document.querySelector === 'function'
      ? document.querySelector('.zone-road .road-row, .road-row')
      : null;

    if (hiddenGaugesRow && hiddenGaugesRow !== row) {
      try { hiddenGaugesRow.classList.remove('tr-cp-hide-gauges'); } catch {}
      hiddenGaugesRow = null;
    }
    if (shouldHide && row) {
      row.classList.add('tr-cp-hide-gauges');
      hiddenGaugesRow = row;
    } else if (hiddenGaugesRow) {
      try { hiddenGaugesRow.classList.remove('tr-cp-hide-gauges'); } catch {}
      hiddenGaugesRow = null;
    }
  }

  function readLiveDraft(focal) {
    if (typeof document.querySelector === 'function') {
      const draftGauge = document.querySelector('.road-row .gauge.draft, .gauge.draft');
      if (draftGauge) {
        const valEl = draftGauge.querySelector ? draftGauge.querySelector('.gauge-value') : null;
        const fillEl = draftGauge.querySelector ? draftGauge.querySelector('.gauge-fill') : null;
        const rawTxt = valEl ? String(valEl.textContent || '').trim() : '';
        const parsedVal = parseFloat(rawTxt);
        const hStr = fillEl && fillEl.style ? String(fillEl.style.height || '') : '';
        const hm = hStr.match(/(-?\d+(?:\.\d+)?)%/);
        const pct = hm
          ? clamp(parseFloat(hm[1]), 0, 100)
          : (Number.isFinite(parsedVal) ? clamp(parsedVal, 0, 100) : 0);
        let color = fillEl && fillEl.style && fillEl.style.backgroundColor ? fillEl.style.backgroundColor : '';
        if (!color && fillEl && typeof getComputedStyle === 'function') {
          try {
            const comp = getComputedStyle(fillEl).backgroundColor;
            if (comp && comp !== 'transparent' && comp !== 'rgba(0, 0, 0, 0)') color = comp;
          } catch {}
        }
        return { text: rawTxt || String(Math.round(pct)), pct, color };
      }
    }
    if (focal && focal.sim && Number.isFinite(focal.sim.draftFactor)) {
      const pct = clamp(Math.round((1 - focal.sim.draftFactor) * 100), 0, 100);
      return { text: String(pct), pct, color: '' };
    }
    return null;
  }

  function setDraftPill(els, draft) {
    if (!els.draft) return;
    if (!draft) {
      els.draft.style.display = 'none';
      return;
    }
    els.draft.style.display = '';
    els.draftVal.textContent = draft.text;
    els.draftFill.style.width = `${clamp(draft.pct, 0, 100).toFixed(1)}%`;
    els.draftFill.style.backgroundColor = draft.color || '';
  }

  function readLiveGrade(fallbackGrade) {
    if (typeof document.querySelector === 'function') {
      const valEl = document.querySelector('.road-row .gauge.grade .gauge-value, .gauge.grade .gauge-value');
      if (valEl) {
        const parsed = parseFloat(String(valEl.textContent || '').trim());
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return fallbackGrade;
  }

  function setGradePill(els, g) {
    if (g === null || g === undefined || !Number.isFinite(g)) {
      els.gradeVal.textContent = '\u2014%';
      els.gradeFill.style.backgroundColor = 'transparent';
      els.gradeFill.style.transform = 'rotate(0deg)';
      return;
    }
    els.gradeVal.textContent = `${g >= 0 ? '+' : ''}${g.toFixed(1)}%`;
    const col = gradeColor(g);
    const tiltDeg = -clamp((Math.atan(g / 100) * 180 / Math.PI) * 2.0, -28, 28);
    els.gradeFill.style.backgroundColor = col;
    els.gradeFill.style.transform = `rotate(${tiltDeg.toFixed(2)}deg)`;
  }

  function setCalloutPill(els, callout) {
    if (!els.callout) return;
    if (!callout) {
      els.callout.style.display = 'none';
      return;
    }
    els.callout.style.display = '';
    els.callout.textContent = callout.text;
    if (callout.kind === 'summit') {
      els.callout.className = 'tr-cp-callout summit-near';
      els.callout.style.backgroundColor = '';
    } else {
      els.callout.className = 'tr-cp-callout ' + (callout.darkText ? 'dark-text' : 'light-text');
      els.callout.style.backgroundColor = callout.bg || '';
    }
  }

  function renderDrawerList(els, items, activeClimb) {
    if (!drawerListOpen || !items.length) {
      if (els.drawer.style.display !== 'none') {
        els.drawer.style.display = 'none';
        els.drawer.replaceChildren();
        lastDrawerKey = '';
      }
      return;
    }
    els.drawer.style.display = 'flex';
    const parts = items.map((it) => {
      const isAct = activeClimb && it.climb === activeClimb;
      const isSel = inspectedClimbIndex === it.climb.index;
      const status = isAct ? 'NOW' : it.done ? 'Done' : `In ${fmtDistShort(it.distToStart)}`;
      return `${it.climb.index}:${isAct ? 1 : 0}:${it.done ? 1 : 0}:${isSel ? 1 : 0}:${status}`;
    });
    const drawerKey = `${S.units}|${parts.join('|')}`;
    if (drawerKey === lastDrawerKey && els.drawer.children.length === items.length) return;
    lastDrawerKey = drawerKey;

    const rows = items.map((it) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isAct = activeClimb && it.climb === activeClimb;
      const isSel = inspectedClimbIndex === it.climb.index;
      btn.className = 'tr-cp-item' + (isAct ? ' active' : '') + (it.done ? ' done' : '') + (isSel ? ' selected' : '');
      const status = isAct ? 'NOW' : it.done ? 'Done' : `In ${fmtDistShort(it.distToStart)}`;
      const cat = it.climb.cat || { label: 'CLIMB', bg: '#ff6262', fg: '#fff' };
      btn.innerHTML =
        `<span class="tr-cp-item-l">` +
          `<span class="tr-cp-mini-cat" style="background:${cat.bg};color:${cat.fg}">${cat.label}</span>` +
          `#${it.climb.index} \u00b7 ${fmtDistShort(it.climb.lengthM)} @ ${it.climb.avgGrade.toFixed(1)}%` +
        `</span>` +
        `<span class="tr-cp-item-r">+${fmtElev(it.climb.ascentM)} \u00b7 ${status}</span>`;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        inspectedClimbIndex = (inspectedClimbIndex === it.climb.index) ? null : it.climb.index;
        hoveredClimbIndex = null;
        zoomManualFull = false;
        tick();
      });
      btn.addEventListener('mouseenter', () => {
        hoveredClimbIndex = it.climb.index;
        refreshOverviewHighlight();
      });
      btn.addEventListener('mouseleave', () => {
        if (hoveredClimbIndex === it.climb.index) {
          hoveredClimbIndex = null;
          refreshOverviewHighlight();
        }
      });
      return btn;
    });
    els.drawer.replaceChildren(...rows);
  }

  function renderView(els, view, isPreview = false) {
    if (!view) {
      if (!isPreview) {
        els.root.style.display = '';
        canToggleZoom = false;
        zoomManualFull = false;
        overviewForceFull = false;
        currentOverlayMeta = null;
        restoreElevationSvg(true);
      }
      els.root.classList.remove('compact');
      els.badge.className = 'tr-cp-badge flat';
      els.badge.textContent = 'CLIMBPRO';
      els.title.textContent = 'Waiting for route\u2026';
      setDraftPill(els, null);
      setGradePill(els, null);
      setCalloutPill(els, null);
      els.zoomBtn.style.display = 'none';
      els.listBtn.style.display = 'none';
      els.kpis.style.display = 'none';
      els.compactRow.style.display = 'none';
      els.drawer.style.display = 'none';
      if (!isPreview) syncRoadGauges();
      return;
    }

    const totalClimbs = view.allItems ? view.allItems.length : 0;
    els.listBtn.style.display = totalClimbs ? '' : 'none';
    els.listBtn.textContent = `Climbs (${totalClimbs})`;
    els.listBtn.classList.toggle('open', drawerListOpen);
    setDraftPill(els, view.draft);
    setGradePill(els, view.curGrade);

    const approachThreshold = clamp(parseInt(S.approach_m, 10) || 250, 50, 5000);
    const padM = clamp(parseInt(S.zoom_pad_m, 10) || 250, 0, 5000);
    const isNearOrActive =
      view.mode === 'active' ||
      view.mode === 'summit' ||
      (view.mode === 'approach' && view.distToStart <= approachThreshold);

    const inspected = inspectedClimbIndex
      ? (view.allItems || []).find((it) => it.climb.index === inspectedClimbIndex)
      : null;

    const isOverview = !isPreview && drawerListOpen && !inspected && totalClimbs > 0;
    const zoomClimb = (inspected && inspected.climb) || (isNearOrActive ? view.climb : null);
    let toggleAvailable = false;

    if (!isPreview) {
      overviewForceFull = isOverview;
      if (isOverview && view.route) {
        currentOverlayMeta = {
          kind: 'overview',
          route: view.route,
          items: view.allItems || [],
          activeClimb: view.activeClimb,
          curDist: view.curDist,
        };
      } else if (zoomClimb && view.route) {
        currentOverlayMeta = {
          kind: 'climb',
          route: view.route,
          climb: zoomClimb,
          curDist: view.curDist,
          mode: view.mode,
          isInspected: Boolean(inspected && inspected.climb !== view.activeClimb),
        };
      } else {
        currentOverlayMeta = null;
      }
    }

    if (S.zoom_elevation_svg && zoomClimb && view.route && view.route.totalLen > 0) {
      const w0 = Math.max(0, zoomClimb.startDist - padM);
      const w1 = Math.min(view.route.totalLen, zoomClimb.endDist + padM);
      const spanFrac = (w1 - w0) / view.route.totalLen;
      toggleAvailable = spanFrac > 0.005 && spanFrac < 0.96;
      if (!isPreview) {
        canToggleZoom = toggleAvailable;
        if (toggleAvailable && !zoomManualFull && !isOverview) {
          stopFullRouteGuard();
          zoomElevationSvg(view.route, w0, w1, view.curDist);
        } else {
          restoreElevationSvg(false);
          if ((toggleAvailable && zoomManualFull) || isOverview) {
            ensureFullRouteGuard(view.route, view.curDist);
          } else {
            stopFullRouteGuard();
          }
        }
      }
    } else if (!isPreview) {
      canToggleZoom = false;
      zoomManualFull = false;
      if (isOverview && view.route) {
        restoreElevationSvg(false);
        ensureFullRouteGuard(view.route, view.curDist);
      } else {
        stopFullRouteGuard();
        restoreElevationSvg(false);
      }
    }

    if (!isPreview) {
      const svgForGraph = findElevationSvg();
      const graphEl = svgForGraph && ((svgForGraph.closest && svgForGraph.closest('.elev-graph')) || svgForGraph.parentNode);
      if (graphEl) {
        ensureGraphClickBinding(graphEl);
        if (graphEl.classList) graphEl.classList.toggle('tr-cp-graph-interactive', toggleAvailable || isOverview);
        if (!activeZoomedSvg) {
          if (currentOverlayMeta && (currentOverlayMeta.kind === 'overview' || S.graph_roadmap)) {
            const orig = svgOriginals.get(svgForGraph);
            const vb = (orig && orig.vb) || parseViewBox(svgForGraph.getAttribute('viewBox')) || { x: 0, y: 0, w: 1, h: 1 };
            updateGraphOverlaysFor(graphEl, vb, vb);
          } else {
            clearGraphOverlays(graphEl);
          }
        }
      }
    }

    if (!isPreview && toggleAvailable) {
      els.zoomBtn.style.display = '';
      const isZoomedOut = zoomManualFull || isOverview;
      const modeKey = isZoomedOut ? 'full' : 'zoom';
      if (els.zoomBtn.dataset.mode !== modeKey) {
        els.zoomBtn.dataset.mode = modeKey;
        els.zoomBtn.classList.toggle('full', isZoomedOut);
        els.zoomBtn.innerHTML = isZoomedOut ? ZOOM_IN_SVG : ZOOM_OUT_SVG;
        const tip = isZoomedOut ? 'Zoom back in on climb' : 'Zoom out to full route';
        els.zoomBtn.title = tip;
        els.zoomBtn.setAttribute('aria-label', tip);
      }
    } else {
      els.zoomBtn.style.display = 'none';
    }

    if (!isPreview && !isNearOrActive && !drawerListOpen && !inspectedClimbIndex) {
      if (S.flat_mode === 'hidden') {
        els.root.style.display = 'none';
        syncRoadGauges();
        return;
      }
      if (S.flat_mode === 'compact') {
        els.root.style.display = '';
        els.root.classList.add('compact');
        els.kpis.style.display = 'none';
        els.drawer.style.display = 'none';
        setCalloutPill(els, null);
        els.compactRow.style.display = 'flex';
        els.badge.className = 'tr-cp-badge flat';
        els.badge.textContent = 'CLIMBPRO';
        if (view.mode === 'approach') {
          const c = view.climb;
          const catLabel = c.cat ? c.cat.label : 'CLIMB';
          els.title.textContent = `Next ${catLabel} #${c.index}/${c.totalClimbs}`;
          els.compactRow.innerHTML = `<span>In <strong>${fmtDist(view.distToStart)}</strong></span><span>${fmtDistShort(c.lengthM)} \u00b7 +${fmtElev(c.ascentM)} \u00b7 ${c.avgGrade.toFixed(1)}%</span>`;
        } else if (totalClimbs) {
          els.title.textContent = 'Climbs Done';
          els.compactRow.textContent = `All ${totalClimbs} climb(s) completed`;
        } else {
          const desc = describeNoClimbRoute(view.route);
          els.title.textContent = desc.title;
          els.compactRow.textContent = desc.detail;
        }
        syncRoadGauges();
        return;
      }
    }

    els.root.style.display = '';
    els.root.classList.remove('compact');
    els.compactRow.style.display = 'none';
    if (!isPreview) syncRoadGauges();

    const showClimb = inspected ? inspected.climb : view.climb;
    if (!showClimb) {
      els.badge.className = 'tr-cp-badge flat';
      els.badge.textContent = 'CLIMBPRO';
      els.title.textContent = totalClimbs ? 'All Climbs Completed' : describeNoClimbRoute(view.route).expandedTitle;
      els.kpis.style.display = 'none';
      setCalloutPill(els, null);
      renderDrawerList(els, view.allItems || [], null);
      return;
    }

    els.kpis.style.display = '';
    const cat = showClimb.cat || { label: 'CLIMB', cls: '' };

    if (inspected && inspected.climb !== view.activeClimb) {
      els.badge.className = `tr-cp-badge ${cat.cls || 'approach'}`;
      els.badge.textContent = `${cat.label} ${showClimb.index}/${showClimb.totalClimbs}`;
      els.title.textContent = inspected.done ? 'Done' : `In ${fmtDist(inspected.distToStart)}`;
      els.k1l.textContent = inspected.done ? 'len' : 'to start';
      els.k1v.textContent = inspected.done ? fmtDist(showClimb.lengthM) : fmtDist(inspected.distToStart);
      els.k2l.textContent = 'ascent';
      els.k2v.textContent = `+${fmtElev(showClimb.ascentM)}`;
      els.k3l.textContent = 'avg';
      els.k3v.textContent = `${showClimb.avgGrade.toFixed(1)}%`;
      els.k4Wrap.style.display = 'none';
      setCalloutPill(els, null);
    } else if (view.mode === 'summit') {
      els.badge.className = 'tr-cp-badge summit';
      els.badge.textContent = 'SUMMIT \u2713';
      els.title.textContent = `${cat.label} ${showClimb.index}/${showClimb.totalClimbs}`;
      els.k1l.textContent = 'len';
      els.k1v.textContent = fmtDist(showClimb.lengthM);
      els.k2l.textContent = 'gained';
      els.k2v.textContent = `+${fmtElev(showClimb.ascentM)}`;
      els.k3l.textContent = 'avg';
      els.k3v.textContent = `${showClimb.avgGrade.toFixed(1)}%`;
      els.k4Wrap.style.display = 'none';
      setCalloutPill(els, null);
    } else if (view.mode === 'active') {
      const remAvg = view.distLeft > 20
        ? clamp((view.ascentLeft / view.distLeft) * 100, -25, 35)
        : showClimb.avgGrade;
      els.badge.className = `tr-cp-badge ${cat.cls}`;
      els.badge.textContent = `${cat.label} ${showClimb.index}/${showClimb.totalClimbs}`;
      els.title.textContent = `${Math.round(view.progressFrac * 100)}%`;
      els.k1l.textContent = 'left';
      els.k1v.textContent = fmtDist(view.distLeft);
      els.k2l.textContent = 'elev';
      els.k2v.textContent = `+${fmtElev(view.ascentLeft)}`;
      els.k3l.textContent = 'rem';
      els.k3v.textContent = `${remAvg.toFixed(1)}%`;

      const showEta = isPreview || Boolean(S.show_eta);
      const etaSec = view.etaSec !== undefined
        ? view.etaSec
        : estimateSummitEtaSec(view.distLeft, view.ascentLeft, remAvg);
      if (showEta && etaSec !== null && etaSec > 0) {
        els.k4Wrap.style.display = '';
        els.k4l.textContent = 'eta';
        els.k4v.textContent = fmtEta(etaSec);
        if (vamEma && vamEma >= 150) {
          els.k4Wrap.title = `Estimated time to summit (VAM ${Math.round(vamEma)} m/h)`;
        }
      } else {
        els.k4Wrap.style.display = 'none';
      }

      const wantCallout = isPreview || Boolean(S.shift_callout);
      const callout = wantCallout
        ? (view.sampleCallout || computeShiftCallout(showClimb, view.distIntoClimb, view.distLeft, view.curGrade))
        : null;
      setCalloutPill(els, callout);
    } else {
      els.badge.className = 'tr-cp-badge approach';
      els.badge.textContent = `NEXT ${cat.label}`;
      els.title.textContent = `In ${fmtDist(view.distToStart)}`;
      els.k1l.textContent = 'len';
      els.k1v.textContent = fmtDist(showClimb.lengthM);
      els.k2l.textContent = 'elev';
      els.k2v.textContent = `+${fmtElev(showClimb.ascentM)}`;
      els.k3l.textContent = 'avg';
      els.k3v.textContent = `${showClimb.avgGrade.toFixed(1)}%`;
      els.k4Wrap.style.display = 'none';
      setCalloutPill(els, null);
    }

    renderDrawerList(els, view.allItems || [], view.activeClimb);
  }

  function makeSampleView() {
    const lengthM = 9340;
    const climb = {
      index: 1, totalClimbs: 1, startDist: 500, endDist: 500 + lengthM,
      lengthM, ascentM: 761, avgGrade: 8.1, score: 75654,
      cat: classifyClimb(lengthM, 8.1, 75654),
      segments: [],
      cumAscent: new Float64Array([0, 380, 761]),
      landmarks: [],
    };
    return {
      mode: 'active',
      climb,
      activeClimb: climb,
      progressFrac: 0.28,
      distIntoClimb: 2615,
      distLeft: 6725,
      ascentLeft: 548,
      etaSec: 1920,
      curGrade: 7.4,
      draft: { text: '0', pct: 0, color: '' },
      sampleCallout: { kind: 'steep', text: '\u2197 13% in 90m', bg: '#ef4444', darkText: false },
      allItems: [{ climb, distToStart: 0, done: false }],
    };
  }

  if (terra.settings && terra.settings.preview) {
    terra.settings.preview((slot) => {
      if (!slot) return;
      const pv = buildCard(true);
      pv.root.style.background = `rgba(0, 0, 0, ${(clamp(S.opacity, 30, 100) / 100 * 0.65).toFixed(2)})`;
      slot.appendChild(pv.root);
      renderView(pv, makeSampleView(), true);
    });
  }

  /* ---------- 3D Climb Start & Finish Gantry Arches (WebGPU Main Pass) ---------- */
  const ARCH_WGSL = /* wgsl */ `
struct ArchUniforms {
  viewProj: mat4x4f,
  originOff: vec4f, // x = anchorX - ox, y = 0, z = anchorZ - oz, w = isSrgbTarget
  sunDir: vec4f,    // xyz = unit sun direction, w = ambientBoost
  camPos: vec4f,    // xyz = camPos (origin-relative), w = unused
  fogParams: vec4f, // x = fogNear, y = fogFar, z = haze, w = hazeFar
  fogColor: vec4f,  // xyz = linear horizon fog color, w = unused
};
@group(0) @binding(0) var<uniform> u: ArchUniforms;
@group(0) @binding(1) var archSamp: sampler;
@group(0) @binding(2) var bannerTex: texture_2d_array<f32>;
@group(0) @binding(3) var signTex: texture_2d_array<f32>;

struct VsIn {
  @location(0) pos: vec3f,
  @location(1) norm: vec3f,
  @location(2) uv: vec2f,
  @location(3) col: vec4f, // rgb = sRGB color, a = 0 solid, >=1 banner layer (1+idx), <=-1 sign layer -(1+idx)
};
struct VsOut {
  @builtin(position) clipPos: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) norm: vec3f,
  @location(2) uv: vec2f,
  @location(3) col: vec4f,
};

fn srgbToLin(c: vec3f) -> vec3f {
  let lo = c / 12.92;
  let hi = pow(max((c + 0.055) / 1.055, vec3f(0.0)), vec3f(2.4));
  return select(hi, lo, c <= vec3f(0.04045));
}
fn linToSrgb(c: vec3f) -> vec3f {
  let clamped = max(c, vec3f(0.0));
  let lo = clamped * 12.92;
  let hi = 1.055 * pow(clamped, vec3f(1.0 / 2.4)) - 0.055;
  return clamp(select(hi, lo, clamped <= vec3f(0.0031308)), vec3f(0.0), vec3f(1.0));
}
fn fogWeight(fogDepth: f32) -> f32 {
  let beta = 2.5 * u.fogParams.z / max(u.fogParams.w, 1.0);
  let haze = 1.0 - exp(-beta * fogDepth);
  let melt = smoothstep(u.fogParams.x, u.fogParams.y, fogDepth);
  return 1.0 - (1.0 - haze) * (1.0 - melt);
}
fn tonemapSoftClip(c: vec3f) -> vec3f {
  let shoulder = 0.75;
  let white = 1.05;
  let range = white - shoulder;
  let peak = max(c.r, max(c.g, c.b));
  let over = max(peak - shoulder, 0.0);
  let mapped = min(peak, shoulder + range * (1.0 - exp(-over / range)));
  let scaled = c * (mapped / max(peak, 1e-4));
  let t = clamp(over / (range * 2.0), 0.0, 1.0);
  return mix(scaled, vec3f(mapped), t * t);
}

@vertex
fn vs(v: VsIn) -> VsOut {
  var o: VsOut;
  let relPos = vec3f(v.pos.x + u.originOff.x, v.pos.y, v.pos.z + u.originOff.z);
  let dist = distance(relPos, u.camPos.xyz);
  if (dist > u.fogParams.y + 12.0) {
    o.clipPos = vec4f(0.0, 0.0, 2.0, 1.0);
  } else {
    o.clipPos = u.viewProj * vec4f(relPos, 1.0);
  }
  o.worldPos = relPos;
  o.norm = v.norm;
  o.uv = v.uv;
  o.col = v.col;
  return o;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  // Sample both texture arrays in uniform control flow (WGSL requirement)
  let bannerLayer = u32(max(in.col.a - 1.0, 0.0) + 0.5);
  let signLayer = u32(max(-in.col.a - 1.0, 0.0) + 0.5);
  let bannerSrgb = textureSample(bannerTex, archSamp, in.uv, bannerLayer).rgb;
  let signSrgb = textureSample(signTex, archSamp, in.uv, signLayer).rgb;

  let N = normalize(in.norm);
  let L = normalize(u.sunDir.xyz);
  let V = normalize(u.camPos.xyz - in.worldPos);
  let H = normalize(L + V);
  let ndl = max(dot(N, L), 0.0);
  let hemi = mix(0.34, 0.68, N.y * 0.5 + 0.5);

  // Solid metallic truss / accent caps / road stripes
  let baseLin = srgbToLin(in.col.rgb);
  let spec = pow(max(dot(N, H), 0.0), 22.0) * 0.14 * select(1.0, 0.0, abs(N.y) > 0.92);
  let frameLit = baseLin * (hemi + 0.58 * ndl) + vec3f(spec);

  // Backlit overhead banners & high-contrast road signs
  let isBanner = step(0.5, in.col.a);
  let isSign = step(0.5, -in.col.a);
  let isTex = max(isBanner, isSign);
  let texSrgb = mix(bannerSrgb, signSrgb, isSign);
  let texLin = srgbToLin(texSrgb);
  let texLit = texLin * (0.68 + 0.34 * ndl + 0.08 * max(N.y, 0.0));

  let lit = mix(frameLit, texLit, isTex);
  let fogDepth = distance(in.worldPos, u.camPos.xyz);
  let fogged = mix(lit, u.fogColor.rgb, fogWeight(fogDepth));
  let toned = tonemapSoftClip(max(fogged, vec3f(0.0)));
  let outCol = select(linToSrgb(toned), toned, u.originOff.w > 0.5);
  return vec4f(outCol, 1.0);
}
`;

  const ARCH_SHADOW_MAX_VERTS = 8192;
  const ARCH_SHADOW_MAX_INDICES = 12288;
  const ARCH_SHADOW_RADIUS_M = 240;

  const arch3d = {
    eng: null,
    origRender: null,
    unhookFeature: null,
    featScope: null,
    gpu: null,
    origCreateTex: null,
    origUncaptured: undefined,
    disabled: false,
    loggedActive: false,
    depthFormat: null,
    sampleCount: 0,
    reverseZ: null,
    colorFormat: null,
    bgl: null,
    shaderMod: null,
    sampler: null,
    pipe: null,
    roadPipe: null,
    pipeKey: '',
    ubuf: null,
    uData: new Float32Array(36),
    vbuf: null,
    ibuf: null,
    bannerTex: null,
    signTex: null,
    bindGroup: null,
    solidIndexCount: 0,
    roadIndexCount: 0,
    indexCount: 0,
    anchorX: 0,
    anchorZ: 0,
    shadowParts: [],
    sourceRoute: null,
    orientRoute: null,
    orientedForRoute: false,
    sourceClimbs: [],
    previewStop: null,
    osmRoadObjects: [],
    sourceKey: '',
    builtKey: '',
    texBuiltKey: '',
  };

  // Native Biketerra `pools.misc` shadow-casting proxy for nearby 3D climb gantries
  // (`castsShadow: true, shadowOnly: true` pushed into renderQueue.draws).
  const archShadow = {
    disabled: false,
    misc: null,
    handle: null,
    dataMap: null,
    posOut: null,
    normOut: null,
    idxOut: new Uint32Array(ARCH_SHADOW_MAX_INDICES),
    bounds: [0, 0, 0, 0, 0, 0],
    draw: null,
    activeKey: '',
    hasGeo: false,
    uploading: false,
    loggedActive: false,
  };

  function archSlabsHas(slabs, slab) {
    if (!slabs || !slab) return false;
    if (typeof slabs.has === 'function') return slabs.has(slab);
    if (Array.isArray(slabs)) return slabs.indexOf(slab) !== -1;
    return false;
  }

  function ensureArchShadowAllocated(scope, eng) {
    if (archShadow.disabled || archShadow.handle) return !!archShadow.handle;
    const misc = eng && eng.pools && eng.pools.misc;
    if (!misc || !misc.slabs || !misc.format || !Array.isArray(misc.format.buffers) ||
        typeof misc.allocate !== 'function' || typeof misc.upload !== 'function') {
      return false;
    }
    let handle;
    try {
      handle = misc.allocate(scope, ARCH_SHADOW_MAX_VERTS, ARCH_SHADOW_MAX_INDICES);
    } catch (e) {
      terra.log('terra-climb pools.misc allocate for arch shadow failed:', e);
      archShadow.disabled = true;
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
        const arr = new Float32Array(ARCH_SHADOW_MAX_VERTS * comp);
        if (comp === 3 && !posOut) {
          posOut = arr;
        } else if (comp === 3 && !normOut) {
          normOut = arr;
        }
        dataMap[field] = arr;
      }
    }
    if (!posOut) {
      archShadow.disabled = true;
      return false;
    }
    archShadow.misc = misc;
    archShadow.handle = handle;
    archShadow.dataMap = dataMap;
    archShadow.posOut = posOut;
    archShadow.normOut = normOut;
    return true;
  }

  function updateAndBuildArchShadowDraw(draws, camWorldX, camWorldZ) {
    if (!archShadow.handle || !archShadow.misc || !arch3d.shadowParts.length) return null;

    const r2 = ARCH_SHADOW_RADIUS_M * ARCH_SHADOW_RADIUS_M;
    const nearParts = [];
    for (let i = 0; i < arch3d.shadowParts.length; i++) {
      const part = arch3d.shadowParts[i];
      const dx = part.cx - camWorldX;
      const dz = part.cz - camWorldZ;
      const d2 = dx * dx + dz * dz;
      if (d2 <= r2) {
        nearParts.push({ idx: i, part, d2 });
      }
    }
    if (!nearParts.length) return null;

    // Prioritize closest shadow casters first if the buffer fills in dense areas,
    // then sort selected indices ascending so activeKey stays stable as parts stay in range.
    nearParts.sort((a, b) => a.d2 - b.d2);
    const picked = [];
    let availV = 0;
    let availI = 0;
    for (let p = 0; p < nearParts.length; p++) {
      const item = nearParts[p];
      const pVertCount = item.part.verts.length / 6;
      const pIdxCount = item.part.indices.length;
      if (availV + pVertCount > ARCH_SHADOW_MAX_VERTS || availI + pIdxCount > ARCH_SHADOW_MAX_INDICES) {
        continue;
      }
      availV += pVertCount;
      availI += pIdxCount;
      picked.push(item);
    }
    if (!picked.length) return null;
    picked.sort((a, b) => a.idx - b.idx);
    let keyParts = arch3d.builtKey;
    for (let p = 0; p < picked.length; p++) {
      keyParts += '|' + picked[p].idx;
    }

    if (archShadow.activeKey !== keyParts && !archShadow.uploading) {
      const po = archShadow.posOut;
      const no = archShadow.normOut;
      const io = archShadow.idxOut;
      let vOff = 0;
      let iOff = 0;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

      for (let p = 0; p < picked.length; p++) {
        const part = picked[p].part;
        const pv = part.verts;
        const pi = part.indices;
        const pVertCount = pv.length / 6;
        for (let k = 0; k < pVertCount; k++) {
          const s = k * 6;
          const d3 = (vOff + k) * 3;
          const wx = pv[s];
          const wy = pv[s + 1];
          const wz = pv[s + 2];
          po[d3] = wx;
          po[d3 + 1] = wy;
          po[d3 + 2] = wz;
          if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
          if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
          if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
          if (no) {
            no[d3] = pv[s + 3];
            no[d3 + 1] = pv[s + 4];
            no[d3 + 2] = pv[s + 5];
          }
        }
        for (let k = 0; k < pi.length; k++) {
          io[iOff + k] = pi[k] + vOff;
        }
        vOff += pVertCount;
        iOff += pi.length;
      }

      if (vOff === 0 || iOff === 0) {
        archShadow.hasGeo = false;
        archShadow.activeKey = keyParts;
        return null;
      }

      // Collapse unused tail vertices/indices to a degenerate point inside bounds
      for (let k = vOff; k < ARCH_SHADOW_MAX_VERTS; k++) {
        const d3 = k * 3;
        po[d3] = minX; po[d3 + 1] = minY; po[d3 + 2] = minZ;
      }
      for (let k = iOff; k < ARCH_SHADOW_MAX_INDICES; k++) {
        io[k] = 0;
      }

      archShadow.bounds[0] = minX; archShadow.bounds[1] = minY; archShadow.bounds[2] = minZ;
      archShadow.bounds[3] = maxX; archShadow.bounds[4] = maxY; archShadow.bounds[5] = maxZ;
      archShadow.hasGeo = true;
      archShadow.uploading = true;
      try {
        const payload = { ...archShadow.dataMap, indices: io };
        const res = archShadow.misc.upload(archShadow.handle, payload, { ox: 0, oz: 0 });
        if (res && typeof res.then === 'function') {
          res.then(
            () => { archShadow.uploading = false; archShadow.activeKey = keyParts; },
            () => { archShadow.uploading = false; }
          );
        } else {
          archShadow.uploading = false;
          archShadow.activeKey = keyParts;
        }
      } catch {
        archShadow.uploading = false;
      }
    }

    if (!archShadow.hasGeo) return null;

    const slabs = archShadow.misc.slabs;
    let ref = null;
    let fallbackNonInst = null;
    let fallbackAny = null;
    for (let i = 0; i < draws.length; i++) {
      const d = draws[i];
      if (!d || !d.geometry || !archSlabsHas(slabs, d.geometry.slab) || !d.pipeline || !d.groups) continue;
      if (!fallbackAny) fallbackAny = d;
      if (d.instances == null) {
        if (!fallbackNonInst) fallbackNonInst = d;
        if (d.castsShadow !== false) {
          ref = d;
          break;
        }
      }
    }
    ref = ref || fallbackNonInst || fallbackAny;
    if (!ref) return null;

    if (!archShadow.draw) {
      archShadow.draw = {
        pipeline: ref.pipeline,
        index: ref.index,
        geometry: archShadow.handle,
        instances: null,
        groups: ref.groups,
        shadowGroups: ref.shadowGroups ?? null,
        bounds: archShadow.bounds,
        shadowIndex: ref.shadowIndex ?? 0,
        castsShadow: true,
        shadowOnly: true,
      };
    } else {
      archShadow.draw.pipeline = ref.pipeline;
      archShadow.draw.index = ref.index;
      archShadow.draw.geometry = archShadow.handle;
      archShadow.draw.groups = ref.groups;
      archShadow.draw.shadowGroups = ref.shadowGroups ?? null;
      archShadow.draw.bounds = archShadow.bounds;
      archShadow.draw.shadowIndex = ref.shadowIndex ?? 0;
      archShadow.draw.castsShadow = true;
      archShadow.draw.shadowOnly = true;
    }
    return archShadow.draw;
  }

  function hexToRgb01(hex) {
    if (typeof hex !== 'string') return [0.95, 0.45, 0.2];
    const h = hex.replace('#', '').trim();
    if (h.length === 3) {
      return [
        parseInt(h[0] + h[0], 16) / 255,
        parseInt(h[1] + h[1], 16) / 255,
        parseInt(h[2] + h[2], 16) / 255,
      ];
    }
    if (h.length >= 6) {
      return [
        parseInt(h.slice(0, 2), 16) / 255,
        parseInt(h.slice(2, 4), 16) / 255,
        parseInt(h.slice(4, 6), 16) / 255,
      ];
    }
    return [0.95, 0.45, 0.2];
  }

  function sampleRoutePos3d(route, targetDist) {
    const srcPts = (route.hasExplicitCenter && route.centerPts) ? route.centerPts : route.pts;
    const { widths, dist, totalLen, n } = route;
    const d = clamp(targetDist, 0, totalLen);
    let lo = 0, hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (dist[mid] <= d) lo = mid;
      else hi = mid;
    }
    const segLen = dist[hi] - dist[lo];
    const t = segLen > 1e-6 ? clamp((d - dist[lo]) / segLen, 0, 1) : 0;
    const w0 = widths ? widths[lo] : 6.0;
    const w1 = widths ? widths[hi] : 6.0;
    return {
      x: srcPts[lo].x + (srcPts[hi].x - srcPts[lo].x) * t,
      y: srcPts[lo].y + (srcPts[hi].y - srcPts[lo].y) * t,
      z: srcPts[lo].z + (srcPts[hi].z - srcPts[lo].z) * t,
      roadW: w0 + (w1 - w0) * t,
    };
  }

  function sampleRoadPose(route, targetDist) {
    const c = sampleRoutePos3d(route, targetDist);
    // Tight ±2.5m tangent window keeps arches & painted lines perpendicular even on tight curves
    const pBack = sampleRoutePos3d(route, Math.max(0, targetDist - 2.5));
    const pFwd = sampleRoutePos3d(route, Math.min(route.totalLen, targetDist + 2.5));
    let fx = pFwd.x - pBack.x;
    let fz = pFwd.z - pBack.z;
    const fl = Math.hypot(fx, fz);
    if (fl > 1e-4) { fx /= fl; fz /= fl; }
    else { fx = 0; fz = -1; }
    // Right-handed Y-up: F x (0, 1, 0) = (-fz, 0, fx) -> +R is road-right, -R is road-left
    const rx = -fz;
    const rz = fx;
    const shift = Number.isFinite(route.laneCenterShift) ? route.laneCenterShift : -1.75;
    const halfSpan = clamp(c.roadW * 0.5 + 0.65, 3.65, 6.8);
    const pLineBack = sampleRoutePos3d(route, Math.max(0, targetDist - 0.55));
    const pLineFwd = sampleRoutePos3d(route, Math.min(route.totalLen, targetDist + 0.55));
    return {
      x: c.x + rx * shift,
      y: c.y,
      z: c.z + rz * shift,
      fx, fz, rx, rz,
      halfSpan,
      roadHalfW: Math.min(c.roadW * 0.46, 5.4),
      yBack: pLineBack.y,
      yFwd: pLineFwd.y,
    };
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function drawFittedBannerText(ctx, text, x, y, maxW, weight, maxPx, minPx) {
    let px = maxPx;
    ctx.font = `${weight} ${px}px system-ui, -apple-system, Segoe UI, sans-serif`;
    const measured = ctx.measureText(text).width;
    if (measured > maxW && measured > 0) {
      px = Math.max(minPx, Math.floor(px * (maxW / measured)));
      ctx.font = `${weight} ${px}px system-ui, -apple-system, Segoe UI, sans-serif`;
    }
    ctx.fillText(text, x, y, maxW);
  }

  function drawStartBannerCell(ctx, ox, oy, cellW, cellH, climb) {
    ctx.save();
    ctx.translate(ox, oy);
    ctx.beginPath();
    ctx.rect(0, 0, cellW, cellH);
    ctx.clip();

    // Deep carbon background with subtle vertical sheen
    const bgGrad = ctx.createLinearGradient(0, 0, 0, cellH);
    bgGrad.addColorStop(0, '#101827');
    bgGrad.addColorStop(0.5, '#0b1220');
    bgGrad.addColorStop(1, '#141e30');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, cellW, cellH);

    // Subtle category-colored top & bottom accent bars
    const accent = (climb.cat && climb.cat.bg) || '#f97316';
    const badgeFg = (climb.cat && climb.cat.fg) || '#ffffff';
    ctx.fillStyle = accent;
    ctx.fillRect(0, 0, cellW, 11);
    ctx.fillRect(0, cellH - 11, cellW, 11);

    // Subtle diagonal racing stripes on far left
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    for (let sx = -40; sx < 240; sx += 34) {
      ctx.beginPath();
      ctx.moveTo(sx, cellH);
      ctx.lineTo(sx + 16, cellH);
      ctx.lineTo(sx + 52, 0);
      ctx.lineTo(sx + 36, 0);
      ctx.closePath();
      ctx.fill();
    }

    // Category pill badge on left
    drawRoundedRectPath(ctx, 22, 26, 178, cellH - 52, 16);
    ctx.fillStyle = accent;
    ctx.fill();

    // Small mountain icon inside badge top
    ctx.fillStyle = badgeFg;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.moveTo(92, 60);
    ctx.lineTo(111, 35);
    ctx.lineTo(130, 60);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.fillStyle = badgeFg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    drawFittedBannerText(ctx, (climb.cat && climb.cat.label) || 'CLIMB', 111, 100, 158, 900, 40, 26);

    // Mini color-coded elevation/grade profile chart on the right (reserved clear gutter for text)
    const px = 706, py = 26, pw = 294, ph = cellH - 52;
    const textX = 220;
    const textMaxW = px - textX - 20;

    // Main title + live stats (auto-fitted so long numbers never touch the elevation graph)
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    const title = climb.totalClimbs > 1
      ? `CLIMB ${climb.index}/${climb.totalClimbs} START`
      : 'CLIMB START';
    drawFittedBannerText(ctx, title, textX, 58, textMaxW, 900, 46, 30);

    const lenStr = fmtDist(climb.lengthM);
    const grdStr = `${climb.avgGrade.toFixed(1)}% AVG`;
    const gainStr = `+${fmtElev(climb.ascentM)}`;
    ctx.fillStyle = '#cbd5e1';
    drawFittedBannerText(ctx, `${lenStr} · ${grdStr} · ${gainStr}`, textX, 112, textMaxW, 700, 31, 21);

    drawRoundedRectPath(ctx, px, py, pw, ph, 12);
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 2;
    ctx.stroke();

    const segs = Array.isArray(climb.segments) && climb.segments.length ? climb.segments : null;
    if (segs && climb.lengthM > 0) {
      const innerX = px + 14;
      const innerY = py + 14;
      const innerW = pw - 28;
      const innerH = ph - 24;
      const elevPts = [0];
      let acc = 0;
      let minE = 0, maxE = 0;
      for (let i = 0; i < segs.length; i++) {
        acc += (segs[i].grade / 100) * segs[i].lenM;
        elevPts.push(acc);
        if (acc < minE) minE = acc;
        if (acc > maxE) maxE = acc;
      }
      const spanE = Math.max(1, maxE - minE);
      const baseBottom = innerY + innerH;

      let cumD = 0;
      for (let i = 0; i < segs.length; i++) {
        const x0 = innerX + (cumD / climb.lengthM) * innerW;
        cumD += segs[i].lenM;
        const x1 = innerX + Math.min(1, cumD / climb.lengthM) * innerW;
        const y0 = baseBottom - ((elevPts[i] - minE) / spanE) * (innerH * 0.86) - innerH * 0.08;
        const y1 = baseBottom - ((elevPts[i + 1] - minE) / spanE) * (innerH * 0.86) - innerH * 0.08;
        ctx.beginPath();
        ctx.moveTo(x0, baseBottom);
        ctx.lineTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.lineTo(x1, baseBottom);
        ctx.closePath();
        ctx.fillStyle = segs[i].color || gradeColor(segs[i].grade);
        ctx.fill();
      }
      // Crisp white top profile outline
      ctx.beginPath();
      cumD = 0;
      for (let i = 0; i <= segs.length; i++) {
        const x = innerX + (cumD / climb.lengthM) * innerW;
        const y = baseBottom - ((elevPts[i] - minE) / spanE) * (innerH * 0.86) - innerH * 0.08;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        if (i < segs.length) cumD += segs[i].lenM;
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.92)';
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    ctx.restore();
  }

  function drawSummitBannerCell(ctx, ox, oy, cellW, cellH, climb) {
    ctx.save();
    ctx.translate(ox, oy);
    ctx.beginPath();
    ctx.rect(0, 0, cellW, cellH);
    ctx.clip();

    // Rich dark summit slate
    const bgGrad = ctx.createLinearGradient(0, 0, 0, cellH);
    bgGrad.addColorStop(0, '#131b2c');
    bgGrad.addColorStop(0.5, '#0b101b');
    bgGrad.addColorStop(1, '#151e31');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, cellW, cellH);

    // Classic black & white checkered race finish borders (left & right)
    const sq = 20;
    const cols = 3;
    for (let r = 0; r * sq < cellH; r++) {
      for (let c = 0; c < cols; c++) {
        const isW = ((r + c) & 1) === 0;
        ctx.fillStyle = isW ? '#f8fafc' : '#0f172a';
        ctx.fillRect(c * sq, r * sq, sq, sq);
        ctx.fillRect(cellW - (cols - c) * sq, r * sq, sq, sq);
      }
    }

    // Subtle KOM polka-dot motif on inner side wings
    ctx.fillStyle = 'rgba(239, 68, 68, 0.22)';
    const dotXs = [92, 138, 184, cellW - 92, cellW - 138, cellW - 184];
    for (let i = 0; i < dotXs.length; i++) {
      ctx.beginPath();
      ctx.arc(dotXs[i], 38 + (i % 2) * 28, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(dotXs[i], cellH - 38 - (i % 2) * 24, 11, 0, Math.PI * 2);
      ctx.fill();
    }

    // Crisp crimson/gold top & bottom KOM trim rails
    const accent = (climb.cat && climb.cat.bg) || '#ef4444';
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(cols * sq, 0, cellW - cols * sq * 2, 11);
    ctx.fillRect(cols * sq, cellH - 11, cellW - cols * sq * 2, 11);

    // Left KOM badge (white pill with red polka dots & bold KOM text)
    drawRoundedRectPath(ctx, 84, 28, 148, cellH - 56, 16);
    ctx.fillStyle = '#f8fafc';
    ctx.fill();
    ctx.save();
    drawRoundedRectPath(ctx, 84, 28, 148, cellH - 56, 16);
    ctx.clip();
    ctx.fillStyle = '#ef4444';
    const pd = [[98, 42], [142, 36], [192, 46], [220, 38], [102, 118], [154, 124], [208, 116]];
    for (const [dx, dy] of pd) {
      ctx.beginPath();
      ctx.arc(dx, dy, 10, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    ctx.fillStyle = '#0f172a';
    ctx.font = '900 42px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('KOM', 158, cellH * 0.5 + 2);

    // Center headline (fitted cleanly between left KOM badge and right CAT badge)
    const centerMaxW = 520;
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    const title = climb.totalClimbs > 1
      ? `CLIMB ${climb.index} SUMMIT`
      : 'SUMMIT FINISH';
    drawFittedBannerText(ctx, title, cellW * 0.5, 56, centerMaxW, 900, 46, 30);

    const elevStr = `ELEV ${fmtElev(Math.round(climb.endElev))}`;
    const gainStr = `+${fmtElev(climb.ascentM)} GAIN`;
    ctx.fillStyle = '#e2e8f0';
    drawFittedBannerText(ctx, `${elevStr} · ${gainStr}`, cellW * 0.5, 112, centerMaxW, 700, 29, 20);

    // Right category badge
    drawRoundedRectPath(ctx, cellW - 232, 28, 148, cellH - 56, 16);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.fillStyle = (climb.cat && climb.cat.fg) || '#ffffff';
    ctx.textAlign = 'center';
    drawFittedBannerText(ctx, (climb.cat && climb.cat.label) || 'TOP', cellW - 158, cellH * 0.5 + 2, 134, 900, 36, 24);

    ctx.restore();
  }

  const boardStyle = /^(guide|route|restriction|warning|prop|barrier|traffic_calming|emergency|transit|sign|city_limit|height_restrictor|information|viewpoint):/;
  const exactRoadObjectTypes = /^(bench|stop|yield|signal|street_lamp|bus_stop|platform|bus_station|shelter|crossing|rail_crossing|milestone|speed_camera|bicycle_parking|drinking_water|telephone|waste_basket|information|viewpoint|emergency_access_point|fire_hydrant)$/;
  const routeSymbols = new Map();

  function loadRouteSymbols(objects) {
    for (const { appearance, symbolUrl } of objects) {
      if (typeof appearance !== 'string' || !appearance.startsWith('route:') || typeof symbolUrl !== 'string' ||
          !/^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\//.test(symbolUrl) ||
          routeSymbols.has(appearance)) continue;
      const image = new Image();
      routeSymbols.set(appearance, image);
      image.crossOrigin = 'anonymous';
      image.onload = () => { if (!cleaned) arch3d.builtKey = null; };
      image.src = symbolUrl;
    }
  }

  const TRAFFIC_SIGN_CODES = {
    // Stop
    'fi:232': 'stop', 'fi:b6': 'stop', 'se:b2': 'stop', 'no:204': 'stop', 'dk:b13': 'stop',
    'de:206': 'stop', 'at:52.24': 'stop', 'ch:3.01': 'stop', 'nl:b7': 'stop', 'nl:b07': 'stop',
    'be:b5': 'stop', 'fr:ab4': 'stop', 'es:r2': 'stop', 'it:ii.37': 'stop', 'pl:b-20': 'stop',
    'cz:p6': 'stop', 'gb:601.1': 'stop', 'ie:rus 027': 'stop', 'us:r1-1': 'stop',
    // Yield / Give Way
    'fi:231': 'yield', 'fi:b5': 'yield', 'se:b1': 'yield', 'no:202': 'yield', 'dk:b11': 'yield',
    'de:205': 'yield', 'at:52.23': 'yield', 'ch:3.02': 'yield', 'nl:b6': 'yield', 'nl:b06': 'yield',
    'be:b1': 'yield', 'fr:ab3a': 'yield', 'es:r1': 'yield', 'it:ii.36': 'yield', 'pl:a-7': 'yield',
    'cz:p4': 'yield', 'gb:602': 'yield', 'ie:rus 026': 'yield', 'us:r1-2': 'yield',
    // Priority Road / End Priority
    'fi:211': 'priority', 'fi:b1': 'priority', 'se:b4': 'priority', 'no:206': 'priority', 'dk:b16': 'priority',
    'de:306': 'priority', 'ch:3.03': 'priority', 'nl:b1': 'priority', 'be:b9': 'priority',
    'fr:ab6': 'priority', 'pl:d-1': 'priority', 'cz:p2': 'priority',
    'fi:212': 'end_priority', 'fi:b2': 'end_priority', 'se:b5': 'end_priority', 'no:208': 'end_priority', 'dk:b17': 'end_priority',
    'de:307': 'end_priority', 'ch:3.04': 'end_priority', 'nl:b2': 'end_priority', 'be:b11': 'end_priority',
    'fr:ab7': 'end_priority', 'pl:d-2': 'end_priority', 'cz:p3': 'end_priority',
    // Speed Limits, Zones & End Speed
    'fi:361': 'speed', 'fi:c32': 'speed', 'se:c31': 'speed', 'no:362': 'speed', 'dk:c55': 'speed',
    'de:274': 'speed', 'at:52.10a': 'speed', 'ch:2.30': 'speed', 'nl:a1': 'speed', 'be:c43': 'speed',
    'fr:b14': 'speed', 'es:r301': 'speed', 'it:ii.50': 'speed', 'pl:b-33': 'speed', 'cz:b20a': 'speed',
    'gb:670': 'speed', 'ie:rus 021': 'speed', 'us:r2-1': 'speed',
    'fi:362': 'end_speed', 'fi:c33': 'end_speed', 'se:c32': 'end_speed', 'de:278': 'end_speed',
    'at:52.10b': 'end_speed', 'fr:b31': 'end_speed', 'fr:b33': 'end_speed',
    'fi:363': 'zone_speed', 'fi:c34': 'zone_speed', 'se:e20': 'zone_speed', 'de:274.1': 'zone_speed',
    'fr:b30': 'zone_speed', 'nl:a1-zb': 'zone_speed',
    'fi:364': 'end_zone_speed', 'fi:c35': 'end_zone_speed', 'de:274.2': 'end_zone_speed',
    // Height Limits
    'fi:342': 'height', 'fi:c25': 'height', 'de:265': 'height', 'fr:b12': 'height', 'nl:c19': 'height',
    // Prohibitory & Turn Restrictions
    'fi:311': 'no_vehicles', 'fi:c1': 'no_vehicles', 'fi:391': 'no_vehicles', 'fi:c45': 'no_vehicles',
    'se:c2': 'no_vehicles', 'no:306.0': 'no_vehicles', 'de:250': 'no_vehicles', 'at:52.1': 'no_vehicles',
    'ch:2.01': 'no_vehicles', 'nl:c1': 'no_vehicles', 'nl:c01': 'no_vehicles', 'be:c3': 'no_vehicles',
    'fr:b0': 'no_vehicles', 'pl:b-1': 'no_vehicles', 'cz:b1': 'no_vehicles',
    'fi:312': 'no_motor', 'fi:c2': 'no_motor', 'no:306.1': 'no_motor', 'de:251': 'no_motor',
    'de:253': 'no_motor', 'de:260': 'no_motor',
    'fi:322': 'no_cycle', 'fi:c11': 'no_cycle', 'de:254': 'no_cycle', 'nl:c14': 'no_cycle',
    'fr:b9b': 'no_cycle', 'pl:b-9': 'no_cycle',
    'fi:323': 'no_ped', 'fi:c12': 'no_ped', 'de:259': 'no_ped', 'nl:c16': 'no_ped', 'fr:b9a': 'no_ped',
    'fi:331': 'no_entry', 'fi:c17': 'no_entry', 'se:c1': 'no_entry', 'no:302': 'no_entry', 'dk:c19': 'no_entry',
    'de:267': 'no_entry', 'ch:2.02': 'no_entry', 'nl:c2': 'no_entry', 'nl:c02': 'no_entry', 'be:c1': 'no_entry',
    'fr:b1': 'no_entry', 'es:r101': 'no_entry', 'it:ii.47': 'no_entry', 'pl:b-2': 'no_entry',
    'cz:b2': 'no_entry', 'gb:616': 'no_entry', 'ie:rus 014': 'no_entry', 'us:r5-1': 'no_entry',
    // No Left Turn (all equivalent country codes -> shared EU "No left turn" circle)
    'fi:332': 'no_left_turn', 'fi:c18': 'no_left_turn', 'se:c25-1': 'no_left_turn',
    'no:330.2': 'no_left_turn', 'dk:c11.2': 'no_left_turn', 'fr:b2a': 'no_left_turn',
    'be:c31a': 'no_left_turn', 'be:c32a': 'no_left_turn', 'es:r303': 'no_left_turn',
    'es:r-303': 'no_left_turn', 'pl:b-21': 'no_left_turn', 'cz:b24b': 'no_left_turn',
    'gb:613': 'no_left_turn', 'ie:rus 013': 'no_left_turn', 'us:r3-2': 'no_left_turn',
    // No Right Turn
    'fi:333': 'no_right_turn', 'fi:c19': 'no_right_turn', 'se:c25-2': 'no_right_turn',
    'no:330.1': 'no_right_turn', 'dk:c11.1': 'no_right_turn', 'fr:b2b': 'no_right_turn',
    'be:c31b': 'no_right_turn', 'be:c32b': 'no_right_turn', 'es:r302': 'no_right_turn',
    'es:r-302': 'no_right_turn', 'pl:b-22': 'no_right_turn', 'cz:b24a': 'no_right_turn',
    'gb:612': 'no_right_turn', 'ie:rus 012': 'no_right_turn', 'us:r3-1': 'no_right_turn',
    // No U-Turn
    'fi:334': 'no_u_turn', 'fi:c20': 'no_u_turn', 'se:c26': 'no_u_turn', 'no:332': 'no_u_turn',
    'dk:c12': 'no_u_turn', 'de:272': 'no_u_turn', 'fr:b2c': 'no_u_turn', 'be:c33': 'no_u_turn',
    'es:r304': 'no_u_turn', 'es:r-304': 'no_u_turn', 'pl:b-23': 'no_u_turn', 'cz:b25': 'no_u_turn',
    'gb:614': 'no_u_turn', 'us:r3-4': 'no_u_turn',
    // No Stopping / No Parking
    'fi:371': 'no_stopping', 'fi:c37': 'no_stopping', 'se:c39': 'no_stopping', 'no:370': 'no_stopping',
    'de:283': 'no_stopping', 'nl:e2': 'no_stopping', 'nl:e02': 'no_stopping', 'be:e3': 'no_stopping',
    'fr:b6d': 'no_stopping', 'pl:b-36': 'no_stopping', 'cz:b28': 'no_stopping',
    'fi:372': 'no_parking', 'fi:c38': 'no_parking', 'se:c35': 'no_parking', 'no:372': 'no_parking',
    'de:286': 'no_parking', 'nl:e1': 'no_parking', 'nl:e01': 'no_parking', 'be:e1': 'no_parking',
    'fr:b6a1': 'no_parking', 'pl:b-35': 'no_parking', 'cz:b29': 'no_parking',
    'fi:373': 'zone_no_parking', 'fi:c39': 'zone_no_parking', 'de:290.1': 'zone_no_parking',
    'fi:374': 'end_zone_no_parking', 'fi:c40': 'end_zone_no_parking', 'de:290.2': 'end_zone_no_parking',
    // Mandatory Directions (Left Turn, Right Turn, Straight, Ahead+Left/Right, Left/Right)
    'fi:411': 'dir:right', 'fi:d1.1': 'dir:right', 'fi:d1.2': 'dir:left',
    'fi:412': 'dir:straight', 'fi:d1.3': 'dir:straight',
    'fi:413': 'dir:right', 'fi:d1.4': 'dir:right', 'fi:d1.5': 'dir:left',
    'fi:414': 'dir:ahead_right', 'fi:d1.6': 'dir:ahead_right', 'fi:d1.7': 'dir:ahead_left',
    'fi:415': 'dir:left_right', 'fi:d1.8': 'dir:left_right', 'fi:d1.9': 'dir:ahead_left_right',
    'fi:d1': 'dir:straight',
    'se:d1-1': 'dir:left', 'se:d1-2': 'dir:right', 'se:d1-3': 'dir:straight',
    'se:d1-4': 'dir:left', 'se:d1-5': 'dir:right', 'se:d1-6': 'dir:ahead_left',
    'se:d1-7': 'dir:ahead_right', 'se:d1-8': 'dir:left_right', 'se:d1': 'dir:straight',
    'no:402.1': 'dir:right', 'no:402.2': 'dir:left', 'no:402.3': 'dir:straight',
    'dk:d11.1': 'dir:straight', 'dk:d11.2': 'dir:left', 'dk:d11.3': 'dir:right', 'dk:d11.4': 'dir:left_right',
    'de:209': 'dir:right', 'de:209-10': 'dir:left', 'de:209-20': 'dir:right', 'de:209-30': 'dir:straight',
    'de:211': 'dir:right', 'de:211-10': 'dir:left', 'de:211-20': 'dir:right',
    'de:214': 'dir:ahead_right', 'de:214-10': 'dir:ahead_left', 'de:214-20': 'dir:ahead_right', 'de:214-30': 'dir:left_right',
    'at:52.15a': 'dir:straight', 'at:52.15b': 'dir:right', 'at:52.15c': 'dir:left',
    'ch:2.42': 'dir:right', 'ch:2.43': 'dir:left', 'ch:2.44': 'dir:straight',
    'fr:b21-1': 'dir:right', 'fr:b21-2': 'dir:left', 'fr:b21b': 'dir:straight',
    'fr:b21c1': 'dir:ahead_right', 'fr:b21c2': 'dir:ahead_left',
    'fr:b21d1': 'dir:ahead_right', 'fr:b21d2': 'dir:ahead_left', 'fr:b21e': 'dir:left_right',
    'nl:d4': 'dir:straight', 'nl:d5': 'dir:right', 'nl:d5l': 'dir:left', 'nl:d5r': 'dir:right',
    'nl:d6': 'dir:ahead_right', 'nl:d7': 'dir:left_right',
    'be:d1a': 'dir:straight', 'be:d1b': 'dir:right', 'be:d1c': 'dir:left',
    'be:d1d': 'dir:ahead_right', 'be:d1e': 'dir:ahead_left', 'be:d1f': 'dir:left_right',
    'es:r400a': 'dir:right', 'es:r400b': 'dir:left', 'es:r400c': 'dir:straight',
    'es:r400d': 'dir:right', 'es:r400e': 'dir:left',
    'es:r401a': 'dir:ahead_right', 'es:r401b': 'dir:ahead_left', 'es:r401c': 'dir:left_right',
    'it:ii.80a': 'dir:straight', 'it:ii.80b': 'dir:right', 'it:ii.80c': 'dir:left',
    'it:ii.81a': 'dir:left_right', 'it:ii.81b': 'dir:ahead_right', 'it:ii.81c': 'dir:ahead_left',
    'pl:c-1': 'dir:right', 'pl:c-2': 'dir:right', 'pl:c-3': 'dir:left', 'pl:c-4': 'dir:left',
    'pl:c-5': 'dir:straight', 'pl:c-6': 'dir:ahead_right', 'pl:c-7': 'dir:ahead_left', 'pl:c-8': 'dir:left_right',
    'cz:c2a': 'dir:straight', 'cz:c2b': 'dir:right', 'cz:c2c': 'dir:left',
    'cz:c2d': 'dir:ahead_right', 'cz:c2e': 'dir:ahead_left', 'cz:c2f': 'dir:left_right',
    'gb:606': 'dir:straight', 'us:r3-5l': 'dir:left', 'us:r3-5r': 'dir:right',
    'us:r3-7l': 'dir:left', 'us:r3-7r': 'dir:right',
    // Keep Left / Right / Pass Either & Roundabout
    'fi:416': 'roundabout', 'fi:d2': 'roundabout', 'se:d3': 'roundabout', 'no:406': 'roundabout', 'dk:d15': 'roundabout',
    'de:215': 'roundabout', 'fr:ab25': 'roundabout', 'nl:d1': 'roundabout', 'es:r402': 'roundabout',
    'it:ii.84': 'roundabout', 'pl:c-12': 'roundabout', 'gb:611.1': 'roundabout',
    'fi:417': 'keep_right', 'fi:d3': 'keep_right', 'fi:d3.1': 'keep_right', 'fi:d3.2': 'keep_left',
    'se:d2': 'keep_right', 'se:d2-1': 'keep_right', 'se:d2-2': 'keep_left', 'se:d2-3': 'pass_either',
    'no:404': 'keep_right', 'no:404.1': 'keep_right', 'no:404.2': 'keep_left',
    'de:222': 'keep_right', 'de:222-10': 'keep_left', 'de:222-20': 'keep_right',
    'fr:b21a1': 'keep_right', 'fr:b21a2': 'keep_left',
    'pl:c-9': 'keep_right', 'pl:c-10': 'keep_left', 'pl:c-11': 'pass_either',
    'cz:c4a': 'keep_right', 'cz:c4b': 'keep_left', 'gb:610': 'keep_right',
    'us:r4-7': 'keep_right', 'us:r4-8': 'keep_left', 'fi:418': 'pass_either', 'fi:d3.3': 'pass_either',
    // Cycleways & Footpaths
    'fi:421': 'footpath', 'fi:d4': 'footpath', 'se:d5': 'footpath', 'de:239': 'footpath',
    'nl:g7': 'footpath', 'be:d9': 'footpath', 'fr:b22b': 'footpath', 'pl:c-16': 'footpath', 'cz:c7a': 'footpath',
    'fi:422': 'cycle', 'fi:d5': 'cycle', 'se:d4': 'cycle', 'de:237': 'cycle', 'nl:g11': 'cycle',
    'nl:g12a': 'cycle', 'be:d7': 'cycle', 'fr:b22a': 'cycle', 'es:r407a': 'cycle',
    'pl:c-13': 'cycle', 'cz:c8a': 'cycle', 'gb:955': 'cycle', 'gb:956': 'cycle',
    'fi:423': 'shared_cycle_foot', 'fi:d6': 'shared_cycle_foot', 'se:d6': 'shared_cycle_foot', 'no:522': 'shared_cycle_foot',
    'de:240': 'shared_cycle_foot', 'at:52.17a-a': 'shared_cycle_foot', 'be:d10': 'shared_cycle_foot', 'pl:c-13/16': 'shared_cycle_foot',
    'fi:424': 'split_cycle_ped', 'fi:d7': 'split_cycle_ped', 'fi:d7.1': 'split_cycle_ped',
    'fi:425': 'split_ped_cycle', 'fi:d7.2': 'split_ped_cycle', 'se:d7': 'split_cycle_ped',
    'de:241': 'split_cycle_ped', 'de:241-30': 'split_cycle_ped', 'de:241-31': 'split_ped_cycle',
    // Pedestrian Crossing (EU Vienna E12a)
    'fi:511': 'crossing', 'fi:e1': 'crossing', 'se:b3': 'crossing', 'no:516': 'crossing', 'dk:e17': 'crossing',
    'de:350': 'crossing', 'de:350-10': 'crossing', 'de:350-20': 'crossing', 'de:350-40': 'crossing',
    'at:53.2a': 'crossing', 'ch:4.11': 'crossing', 'nl:l2': 'crossing', 'nl:l02': 'crossing',
    'be:f49': 'crossing', 'fr:c20a': 'crossing', 'es:s13': 'crossing', 'it:ii.303': 'crossing',
    'pl:d-6': 'crossing', 'cz:ip6': 'crossing', 'us:w11-2': 'crossing',
    // Parking, Bus, Tram, One-way, City Limit
    'fi:521': 'parking', 'fi:e2': 'parking', 'se:e19': 'parking', 'no:552': 'parking', 'de:314': 'parking',
    'nl:e4': 'parking', 'nl:e04': 'parking', 'fr:c1a': 'parking', 'pl:d-18': 'parking',
    'fi:531': 'bus_stop', 'fi:e6': 'bus_stop', 'se:e22': 'bus_stop', 'no:512': 'bus_stop',
    'de:224': 'bus_stop', 'fr:c6': 'bus_stop', 'pl:d-15': 'bus_stop', 'cz:ij4': 'bus_stop', 'cz:ij4a': 'bus_stop',
    'fi:533': 'tram_stop', 'fi:e8': 'tram_stop',
    'fi:541a': 'bus_lane', 'fi:541': 'bus_lane', 'fi:e9.1': 'bus_lane',
    'fi:541b': 'bus_taxi_lane', 'fi:e9.2': 'bus_taxi_lane',
    'fi:543a': 'tram_lane', 'fi:543': 'tram_lane', 'fi:e11.1': 'tram_lane',
    'fi:543b': 'tram_taxi_lane', 'fi:e11.2': 'tram_taxi_lane',
    'fi:551': 'oneway_up', 'fi:e14.1': 'oneway_up', 'fi:e14.2': 'oneway_up',
    'de:220': 'oneway_right', 'de:220-10': 'oneway_left', 'de:220-20': 'oneway_right',
    'fr:c12': 'oneway_up', 'nl:c3': 'oneway_up', 'pl:d-3': 'oneway_up', 'cz:ip4b': 'oneway_up',
    'fi:571': 'city_limit', 'fi:e22': 'city_limit', 'fi:e23': 'city_limit', 'fi:kuntaraja': 'city_limit',
    'se:e5': 'city_limit', 'dk:e55': 'city_limit', 'de:310': 'city_limit', 'at:53.17a': 'city_limit',
    'nl:h1': 'city_limit', 'be:f1a': 'city_limit', 'fr:eb10': 'city_limit', 'pl:d-42': 'city_limit', 'cz:is12a': 'city_limit',
    // Warnings
    'fi:142': 'warn_roadwork', 'fi:a15': 'warn_roadwork', 'de:123': 'warn_roadwork', 'se:a20': 'warn_roadwork', 'fr:ak5': 'warn_roadwork', 'nl:j16': 'warn_roadwork',
    'fi:151': 'warn_crossing', 'fi:a16': 'warn_crossing', 'de:133-10': 'warn_crossing', 'de:133-20': 'warn_crossing', 'se:a13': 'warn_crossing', 'nl:j22': 'warn_crossing',
    'fi:152': 'warn_children', 'fi:a17': 'warn_children', 'de:136': 'warn_children', 'se:a14': 'warn_children', 'nl:j21': 'warn_children',
    'fi:153': 'warn_cyclists', 'fi:a18': 'warn_cyclists', 'de:138': 'warn_cyclists', 'se:a15': 'warn_cyclists', 'nl:j24': 'warn_cyclists',
    'fi:165': 'warn_signals', 'fi:a25': 'warn_signals', 'de:131': 'warn_signals', 'se:a18': 'warn_signals',
    'fi:167': 'warn_tram', 'fi:a27': 'warn_tram', 'de:151': 'warn_tram', 'se:a17': 'warn_tram',
    'fi:187': 'warn_twoway', 'fi:a22': 'warn_twoway', 'de:125': 'warn_twoway', 'se:a11': 'warn_twoway',
    'fi:pelastustie': 'fire_lane'
  };

  function signSpecFromCanonical(canon, arg, argLow, numStr) {
    if (!canon) return null;
    if (canon === 'stop') return { kind: 'sign', shape: 'octagon', scaleW: 0.98, scaleH: 0.98, atlasKey: 'stop' };
    if (canon === 'yield') return { kind: 'sign', shape: 'inv_tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'yield' };
    if (canon === 'priority') return { kind: 'sign', shape: 'diamond', scaleW: 1.0, scaleH: 1.0, atlasKey: 'eu_prio:priority' };
    if (canon === 'end_priority') return { kind: 'sign', shape: 'diamond', scaleW: 1.0, scaleH: 1.0, atlasKey: 'eu_prio:end_priority' };
    if (canon === 'speed') {
      return numStr ? { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: `speed:${Math.round(Number(numStr))}` } : null;
    }
    if (canon === 'end_speed') {
      return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: `eu_prohib:end_speed:${numStr ? Math.round(Number(numStr)) : ''}` };
    }
    if (canon === 'zone_speed') {
      return { kind: 'sign', shape: 'tall_rect', scaleW: 0.98, scaleH: 0.98, atlasKey: `eu_zone:speed:${numStr ? Math.round(Number(numStr)) : '40'}` };
    }
    if (canon === 'end_zone_speed') {
      return { kind: 'sign', shape: 'tall_rect', scaleW: 0.98, scaleH: 0.98, atlasKey: `eu_zone:end_speed:${numStr ? Math.round(Number(numStr)) : '40'}` };
    }
    if (canon === 'height') {
      return numStr ? { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: `height:${numStr}` } : null;
    }
    if (canon === 'no_vehicles') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_vehicles' };
    if (canon === 'no_motor') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_motor' };
    if (canon === 'no_cycle') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_cycle' };
    if (canon === 'no_ped') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_ped' };
    if (canon === 'no_entry') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No entry' };
    if (canon === 'no_left_turn') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No left turn' };
    if (canon === 'no_right_turn') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No right turn' };
    if (canon === 'no_u_turn') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No u-turn' };
    if (canon === 'no_straight') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No straight ahead' };
    if (canon === 'no_stopping') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_stopping' };
    if (canon === 'no_parking') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_parking' };
    if (canon === 'zone_no_parking') return { kind: 'sign', shape: 'tall_rect', scaleW: 0.98, scaleH: 0.98, atlasKey: 'eu_zone:no_parking' };
    if (canon === 'end_zone_no_parking') return { kind: 'sign', shape: 'tall_rect', scaleW: 0.98, scaleH: 0.98, atlasKey: 'eu_zone:end_no_parking' };
    if (canon.startsWith('dir:')) {
      const dir = argLow.includes('left') && argLow.includes('right') ? 'left_right'
        : argLow.includes('ahead') && argLow.includes('left') ? 'ahead_left'
          : argLow.includes('ahead') && argLow.includes('right') ? 'ahead_right'
            : argLow.includes('left') ? 'left'
              : argLow.includes('right') ? 'right'
                : (argLow.includes('ahead') || argLow.includes('straight')) ? 'straight'
                  : canon.slice(4);
      return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: `eu_mand:dir:${dir}` };
    }
    if (canon === 'roundabout') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:roundabout' };
    if (canon === 'keep_left' || canon === 'keep_right') {
      const side = argLow.includes('left') ? 'left' : argLow.includes('right') ? 'right' : canon.slice(5);
      return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: `eu_mand:keep_${side}` };
    }
    if (canon === 'pass_either') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:pass_either' };
    if (canon === 'footpath') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:footpath' };
    if (canon === 'cycle') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:cycle' };
    if (canon === 'shared_cycle_foot') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:shared_cycle_foot' };
    if (canon === 'split_cycle_ped') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:split_cycle_ped' };
    if (canon === 'split_ped_cycle') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:split_ped_cycle' };
    if (canon === 'crossing') return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, atlasKey: 'crossing' };
    if (canon === 'parking') return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, atlasKey: 'eu_info:parking' };
    if (canon === 'bus_stop') return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, atlasKey: 'bus_stop' };
    if (canon === 'tram_stop') return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, atlasKey: 'eu_info:tram' };
    if (canon === 'bus_lane') return { kind: 'sign', shape: 'square', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_info:bus_lane' };
    if (canon === 'bus_taxi_lane') return { kind: 'sign', shape: 'square', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_info:bus_taxi_lane' };
    if (canon === 'tram_lane') return { kind: 'sign', shape: 'square', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_info:tram_lane' };
    if (canon === 'tram_taxi_lane') return { kind: 'sign', shape: 'square', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_info:tram_taxi_lane' };
    if (canon === 'oneway_left' || canon === 'oneway_right' || canon === 'oneway_up') {
      const dir = argLow.includes('left') ? 'left' : argLow.includes('right') ? 'right' : canon.slice(7);
      if (dir === 'left' || dir === 'right') {
        return { kind: 'sign', shape: 'plaque', scaleW: 1.15, scaleH: 1.15, atlasKey: `eu_info:oneway_${dir}` };
      }
      return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, atlasKey: 'eu_info:oneway_up' };
    }
    if (canon === 'city_limit') return { kind: 'sign', shape: 'city_limit', scaleW: 1.32, scaleH: 1.32, twinPost: true, atlasKey: `city_limit:${arg || 'CITY'}` };
    if (canon === 'warn_curve') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Curve' };
    if (canon === 'warn_roadwork') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Road work' };
    if (canon === 'warn_crossing') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Crossing' };
    if (canon === 'warn_children') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Children' };
    if (canon === 'warn_cyclists') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Cyclists' };
    if (canon === 'warn_signals') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Signals' };
    if (canon === 'warn_tram') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Tram' };
    if (canon === 'warn_rail') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Rail' };
    if (canon === 'warn_twoway') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Two-way' };
    if (canon === 'warn_danger') return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'warning:Danger' };
    if (canon === 'fire_lane') return { kind: 'sign', shape: 'plaque', scaleW: 1.12, scaleH: 1.12, atlasKey: 'eu_plaque:fire_lane' };
    return null;
  }

  function classifyTrafficSignCode(rawText) {
    const tokens = String(rawText || '').split(/[;,/]+/).map(s => s.trim()).filter(Boolean);
    for (const tok of tokens) {
      const pm = /^([a-z]{2}):\s*(.+)$/i.exec(tok);
      const isBareFi = !pm && /^[a-h]\d+(?:\.\d+)?(?:\[|$)/i.test(tok);
      if (!pm && !isBareFi) continue;

      let cc = pm ? pm[1].toLowerCase() : 'fi';
      if (cc === 'uk') cc = 'gb';
      const stripped = (pm ? pm[2] : tok).trim();
      const bm = /^([^\[\]]+?)(?:\[([^\]]*)\])?$/.exec(stripped);
      if (!bm) continue;

      const code = bm[1].trim().toLowerCase().replace(/\s+/g, ' ');
      const arg = (bm[2] || '').trim();
      const argLow = arg.toLowerCase();
      const numMatch = /(\d+(?:[.,]\d+)?)/.exec(arg);
      let numStr = numMatch ? numMatch[1].replace(',', '.') : '';

      const lookupCc = (country, c) => {
        let canon = TRAFFIC_SIGN_CODES[`${country}:${c}`];
        if (!canon && country === 'sk') canon = TRAFFIC_SIGN_CODES[`cz:${c}`];
        return canon || null;
      };

      let canon = lookupCc(cc, code);
      if (!canon) {
        const zb = /^(.+?)-(\d+)-zb$/.exec(code);
        if (zb) {
          canon = lookupCc(cc, `${zb[1]}-zb`);
          if (canon && !numStr) numStr = zb[2];
        }
      }
      if (!canon) {
        const hm = /^(.+?)-(\d+)$/.exec(code);
        if (hm) {
          canon = lookupCc(cc, hm[1]);
          if (canon && !numStr) {
            const val = Number(hm[2]);
            numStr = (cc === 'se' && (hm[1] === 'c31' || hm[1] === 'c32') && val >= 2 && val <= 14)
              ? String(val * 10)
              : hm[2];
          }
        }
      }
      if (!canon && cc === 'fi') {
        if (/^(11[1-6]|a[1-3])$/.test(code)) canon = 'warn_curve';
        else if (/^(17[1-7]|a(?:29|3[0-2]))$/.test(code)) canon = 'warn_rail';
        else if (/^(1\d\d|a\d+)$/.test(code)) canon = 'warn_danger';
        else if (/^(8\d\d|h\d)/.test(code) || code.includes('siirtokehotus')) {
          const text = arg || (code.includes('siirtokehotus') ? 'SIIRTOKEHOTUS' : stripped.toUpperCase());
          return { kind: 'sign', shape: 'plaque', scaleW: 1.05, scaleH: 1.05, atlasKey: `eu_plaque:text:${text}` };
        }
      }

      const spec = signSpecFromCanonical(canon, arg, argLow, numStr);
      if (spec) return spec;
      if (pm && cc === 'fi') {
        return { kind: 'sign', shape: 'square', scaleW: 0.94, scaleH: 0.94, atlasKey: `sign:${stripped}` };
      }
    }
    return null;
  }

  function classifySignText(rawText, fullAppearance) {
    const t = String(rawText || '').trim();
    const pipeIdx = t.indexOf('|');
    const main = (pipeIdx >= 0 ? t.slice(0, pipeIdx) : t).trim();
    const sub = (pipeIdx >= 0 ? t.slice(pipeIdx + 1) : '').trim();
    const mLow = main.toLowerCase();

    const codeSpec = classifyTrafficSignCode(main) || classifyTrafficSignCode(t);
    if (codeSpec) return codeSpec;

    if (/city[_\s-]?limit|built[_\s-]?up/.test(mLow)) {
      return { kind: 'sign', shape: 'city_limit', scaleW: 1.32, scaleH: 1.32, twinPost: true, atlasKey: 'city_limit:' + sub };
    }
    if (/\bstop\b/.test(mLow)) return { kind: 'sign', shape: 'octagon', scaleW: 0.98, scaleH: 0.98, atlasKey: 'stop' };
    if (/\b(give[_\s-]?way|yield)\b/.test(mLow)) return { kind: 'sign', shape: 'inv_tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'yield' };
    if (/no[_\s-]?entry/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No entry' };
    if (/no[_\s-]?left[_\s-]?turn/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No left turn' };
    if (/no[_\s-]?right[_\s-]?turn/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No right turn' };
    if (/no[_\s-]?u[_\s-]?turn/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No u-turn' };
    if (/no[_\s-]?straight/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'restriction:No straight ahead' };
    if (/no[_\s-]?stopping/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_stopping' };
    if (/no[_\s-]?parking/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_parking' };
    if (/no[_\s-]?(?:bicycles?|cycling|cyclists?)/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_cycle' };
    if (/no[_\s-]?pedestrians?/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_prohib:no_ped' };
    if (/(?:pedestrian|zebra)[_\s-]?crossing/.test(mLow)) return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, atlasKey: 'crossing' };
    if (/roundabout/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:roundabout' };
    if (/keep[_\s-]?left/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:keep_left' };
    if (/keep[_\s-]?right/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:keep_right' };
    if (/(?:turn[_\s-]?left|left[_\s-]?turn|mandatory[_\s-]?left)/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:dir:left' };
    if (/(?:turn[_\s-]?right|right[_\s-]?turn|mandatory[_\s-]?right)/.test(mLow)) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: 'eu_mand:dir:right' };
    if (/one[_\s-]?way.*left/.test(mLow)) return { kind: 'sign', shape: 'plaque', scaleW: 1.15, scaleH: 1.15, atlasKey: 'eu_info:oneway_left' };
    if (/one[_\s-]?way.*right/.test(mLow)) return { kind: 'sign', shape: 'plaque', scaleW: 1.15, scaleH: 1.15, atlasKey: 'eu_info:oneway_right' };
    if (/one[_\s-]?way/.test(mLow)) return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, atlasKey: 'eu_info:oneway_up' };
    if (/priority[_\s-]?road/.test(mLow)) return { kind: 'sign', shape: 'diamond', scaleW: 1.0, scaleH: 1.0, atlasKey: 'eu_prio:priority' };
    const hm = /(?:maxheight|height)[^\d]*(\d+(?:\.\d+)?)/i.exec(t);
    if (hm) return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: `height:${hm[1]}` };
    const sm = /(?:maxspeed|speed|274)[:=\s-]*(\d{1,3})/i.exec(t);
    if (sm && Number(sm[1]) > 0 && Number(sm[1]) <= 200) {
      return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: `speed:${Number(sm[1])}` };
    }
    return { kind: 'sign', shape: 'square', scaleW: 1.0, scaleH: 1.0, atlasKey: fullAppearance };
  }

  function classifyRoadObject(appearance = 'stop') {
    const raw = String(appearance || 'stop').trim();
    if (raw === 'bench') return { kind: 'bench', atlasKey: null };
    if (raw === 'signal') return { kind: 'signal', atlasKey: null };
    if (raw === 'stop') return { kind: 'sign', shape: 'octagon', scaleW: 0.98, scaleH: 0.98, atlasKey: 'stop' };
    if (raw === 'yield') return { kind: 'sign', shape: 'inv_tri', scaleW: 1.12, scaleH: 1.12, atlasKey: 'yield' };
    if (/^speed:[1-9]\d{0,2}( mph)?$/.test(raw)) {
      return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: raw };
    }
    if (raw === 'street_lamp') return { kind: 'street_lamp', atlasKey: null };
    if (raw === 'bus_stop' || raw === 'platform') return { kind: 'bus_stop', atlasKey: 'bus_stop' };
    if (raw === 'bus_station' || raw === 'shelter') return { kind: 'shelter', isBus: raw === 'bus_station', atlasKey: raw === 'bus_station' ? 'bus_stop' : null };
    if (raw === 'crossing') return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, beacon: true, atlasKey: 'crossing' };
    if (raw === 'rail_crossing') return { kind: 'rail_crossing', atlasKey: null };
    if (raw === 'milestone') return { kind: 'milestone', atlasKey: null };
    if (raw === 'speed_camera') return { kind: 'speed_camera', atlasKey: null };
    if (raw === 'bicycle_parking') return { kind: 'bicycle_parking', atlasKey: 'bicycle_parking' };
    if (raw === 'drinking_water') return { kind: 'drinking_water', atlasKey: null };
    if (raw === 'telephone') return { kind: 'telephone', variant: 'phone', atlasKey: null };
    if (raw === 'emergency_access_point') return { kind: 'telephone', variant: 'sos', atlasKey: null };
    if (raw === 'waste_basket') return { kind: 'waste_basket', atlasKey: null };
    if (raw === 'fire_hydrant') return { kind: 'hydrant', atlasKey: null };
    if (raw === 'information') return { kind: 'information', label: '', atlasKey: 'information:' };
    if (raw === 'viewpoint') return { kind: 'viewpoint', label: '', atlasKey: 'viewpoint:' };

    const split = raw.indexOf(':');
    if (split > 0) {
      const prefix = raw.slice(0, split).toLowerCase();
      const body = raw.slice(split + 1).trim();
      const pipeIdx = body.indexOf('|');
      const head = (pipeIdx >= 0 ? body.slice(0, pipeIdx) : body).trim();
      const headLow = head.toLowerCase();
      const sub = (pipeIdx >= 0 ? body.slice(pipeIdx + 1) : '').trim();

      if (prefix === 'route') return { kind: 'sign', shape: 'route', scaleW: 1.08, scaleH: 1.08, atlasKey: raw };
      if (prefix === 'restriction') return { kind: 'sign', shape: 'circle', scaleW: 0.94, scaleH: 0.94, atlasKey: raw };
      if (prefix === 'warning') {
        if (headLow === 'tunnel') return { kind: 'sign', shape: 'square', scaleW: 0.94, scaleH: 0.94, atlasKey: raw };
        if (headLow === 'rail crossing') return { kind: 'rail_crossing', atlasKey: null };
        return { kind: 'sign', shape: 'tri', scaleW: 1.12, scaleH: 1.12, atlasKey: raw };
      }
      if (prefix === 'city_limit') {
        return { kind: 'sign', shape: 'city_limit', scaleW: 1.32, scaleH: 1.32, twinPost: true, atlasKey: 'city_limit:' + body };
      }
      if (prefix === 'height_restrictor') {
        return { kind: 'height_restrictor', label: body, atlasKey: 'height:' + body };
      }
      if (prefix === 'information') return { kind: 'information', label: body, atlasKey: 'information:' + body };
      if (prefix === 'viewpoint') return { kind: 'viewpoint', label: body, atlasKey: 'viewpoint:' + body };
      if (prefix === 'sign') return classifySignText(body, raw);
      if (prefix === 'transit') return { kind: 'bus_stop', atlasKey: 'bus_stop:' + sub };
      if (prefix === 'barrier') {
        if (/height/.test(headLow)) return { kind: 'height_restrictor', label: sub, atlasKey: 'height:' + sub };
        if (/swing|gate/.test(headLow)) return { kind: 'barrier', variant: 'gate', atlasKey: null };
        if (/wall/.test(headLow)) return { kind: 'barrier', variant: 'wall', atlasKey: null };
        if (/fence/.test(headLow)) return { kind: 'barrier', variant: 'fence', atlasKey: null };
        if (/hedge/.test(headLow)) return { kind: 'barrier', variant: 'hedge', atlasKey: null };
        if (/cycle/.test(headLow)) return { kind: 'barrier', variant: 'cycle_barrier', atlasKey: null };
        if (/block|jersey/.test(headLow)) return { kind: 'barrier', variant: 'block', atlasKey: null };
        return { kind: 'barrier', variant: 'bollard', atlasKey: null };
      }
      if (prefix === 'traffic_calming') {
        if (/rumble/.test(headLow)) return { kind: 'traffic_calming', variant: 'rumble_strip', atlasKey: null };
        if (/chicane|island/.test(headLow)) return { kind: 'traffic_calming', variant: 'island', atlasKey: null };
        return { kind: 'traffic_calming', variant: 'hump', atlasKey: null };
      }
      if (prefix === 'emergency') {
        if (/hydrant/.test(headLow)) return { kind: 'hydrant', atlasKey: null };
        if (/phone/.test(headLow)) return { kind: 'telephone', variant: 'sos', atlasKey: null };
        return { kind: 'emergency_box', atlasKey: null };
      }
      if (prefix === 'prop') return classifyRoadObject(body);
      if (prefix === 'guide') {
        if (/^[→←↑↶]/.test(head)) {
          return { kind: 'sign', shape: 'guide', scaleW: 1.75, scaleH: 1.75, twinPost: true, atlasKey: raw };
        }
        if (headLow === 'street lamp') return { kind: 'street_lamp', atlasKey: null };
        if (headLow === 'bus stop' || headLow === 'platform' || headLow.startsWith('transit ')) {
          return { kind: 'bus_stop', atlasKey: 'bus_stop:' + sub };
        }
        if (headLow === 'bus station' || headLow === 'shelter') {
          return { kind: 'shelter', isBus: headLow === 'bus station', atlasKey: headLow === 'bus station' ? 'bus_stop:' + sub : null };
        }
        if (headLow === 'crossing') return { kind: 'sign', shape: 'square', scaleW: 0.92, scaleH: 0.92, beacon: true, atlasKey: 'crossing' };
        if (headLow === 'rail crossing') return { kind: 'rail_crossing', atlasKey: null };
        if (headLow === 'milestone') return { kind: 'milestone', atlasKey: null };
        if (headLow === 'speed camera') return { kind: 'speed_camera', atlasKey: null };
        if (headLow === 'emergency access point') return { kind: 'telephone', variant: 'sos', atlasKey: null };
        if (headLow === 'bicycle parking') return { kind: 'bicycle_parking', atlasKey: 'bicycle_parking' };
        if (headLow === 'drinking water') return { kind: 'drinking_water', atlasKey: null };
        if (headLow === 'telephone') return { kind: 'telephone', variant: 'phone', atlasKey: null };
        if (headLow === 'waste basket') return { kind: 'waste_basket', atlasKey: null };
        if (headLow === 'information') return { kind: 'information', label: sub, atlasKey: 'information:' + sub };
        if (headLow === 'viewpoint') return { kind: 'viewpoint', label: sub, atlasKey: 'viewpoint:' + sub };
        if (headLow.startsWith('barrier ')) return classifyRoadObject('barrier:' + body.slice(8));
        if (headLow.startsWith('traffic calming ')) return classifyRoadObject('traffic_calming:' + body.slice(16));
        if (headLow.startsWith('emergency ')) return classifyRoadObject('emergency:' + body.slice(10));
        if (headLow.startsWith('sign ') || headLow === 'directional traffic sign') {
          return classifySignText(headLow.startsWith('sign ') ? body.slice(5) : body, raw);
        }
        const codeBody = classifyTrafficSignCode(body);
        if (codeBody) return codeBody;
        return { kind: 'sign', shape: 'guide', scaleW: 1.55, scaleH: 1.55, twinPost: true, atlasKey: raw };
      }
      const directCode = classifyTrafficSignCode(raw);
      if (directCode) return directCode;
    }
    return { kind: 'sign', shape: 'guide', scaleW: 1.4, scaleH: 1.4, twinPost: false, atlasKey: raw };
  }

  function roadObjectAtlasKey(appearance) {
    return classifyRoadObject(appearance).atlasKey;
  }

  function roadSignOutline(shape) {
    if (shape === 'route' || shape === 'city_limit' || shape === 'guide') {
      return [[-0.38, 0.22], [0.38, 0.22], [0.38, -0.22], [-0.38, -0.22]];
    }
    if (shape === 'plaque') {
      return [[-0.38, 0.18], [0.38, 0.18], [0.38, -0.18], [-0.38, -0.18]];
    }
    if (shape === 'tall_rect') {
      return [[-0.28, 0.36], [0.28, 0.36], [0.28, -0.36], [-0.28, -0.36]];
    }
    if (shape === 'square') {
      return [[-0.35, 0.35], [0.35, 0.35], [0.35, -0.35], [-0.35, -0.35]];
    }
    if (shape === 'diamond') {
      return [[0, 0.36], [0.36, 0], [0, -0.36], [-0.36, 0]];
    }
    if (shape === 'inv_tri') return [[-0.38, 0.30], [0.38, 0.30], [0, -0.36]];
    if (shape === 'tri') return [[0, 0.36], [0.38, -0.30], [-0.38, -0.30]];
    const count = shape === 'octagon' ? 8 : 32;
    return Array.from({ length: count }, (_, i) => {
      const angle = -(i + 0.5) * 2 * Math.PI / count;
      return [0.38 * Math.cos(angle), 0.38 * Math.sin(angle)];
    });
  }

  function drawSignPolygon(ctx, outline, scaleRatio, fillColor, strokeColor, lineW) {
    ctx.beginPath();
    for (let i = 0; i < outline.length; i++) {
      const px = 80 + outline[i][0] * scaleRatio * 200;
      const py = 80 - outline[i][1] * scaleRatio * 200;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    if (fillColor) {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineW || 4;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
  }

  function drawPedestrianGlyph(ctx, cx, cy, s, color) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(s, s);
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.arc(0, -24, 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 6.5;
    ctx.beginPath();
    ctx.moveTo(0, -16); ctx.lineTo(-1, 6);
    ctx.moveTo(-1, 6); ctx.lineTo(-11, 28);
    ctx.moveTo(-1, 6); ctx.lineTo(11, 28);
    ctx.stroke();
    ctx.lineWidth = 4.8;
    ctx.beginPath();
    ctx.moveTo(-13, -2); ctx.lineTo(0, -13); ctx.lineTo(13, 0);
    ctx.stroke();
    ctx.restore();
  }

  function drawBicycleGlyph(ctx, cx, cy, s, color) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(s, s);
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3.8;
    ctx.beginPath(); ctx.arc(-18, 9, 10.5, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.arc(18, 9, 10.5, 0, Math.PI * 2); ctx.stroke();
    ctx.lineWidth = 3.4;
    ctx.beginPath();
    ctx.moveTo(-18, 9); ctx.lineTo(-5, -8); ctx.lineTo(13, -8); ctx.lineTo(18, 9);
    ctx.moveTo(-5, -8); ctx.lineTo(1, 9); ctx.lineTo(-18, 9);
    ctx.moveTo(1, 9); ctx.lineTo(13, -8);
    ctx.moveTo(-8, -11); ctx.lineTo(-2, -11);
    ctx.moveTo(11, -13); ctx.lineTo(17, -13);
    ctx.stroke();
    ctx.restore();
  }

  function drawCarGlyph(ctx, cx, cy, s, color) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(s, s);
    ctx.fillStyle = color;
    drawRoundedRectPath(ctx, -20, -16, 40, 18, 6);
    ctx.fill();
    drawRoundedRectPath(ctx, -26, -2, 52, 16, 4);
    ctx.fill();
    ctx.fillRect(-22, 13, 10, 6);
    ctx.fillRect(12, 13, 10, 6);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(-15, -12, 30, 9);
    ctx.beginPath(); ctx.arc(-17, 6, 3.8, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(17, 6, 3.8, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  function drawTramGlyph(ctx, cx, cy, s, color) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(s, s);
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(-7, -28); ctx.lineTo(0, -21); ctx.lineTo(7, -28);
    ctx.moveTo(-10, -28); ctx.lineTo(10, -28);
    ctx.stroke();
    drawRoundedRectPath(ctx, -16, -20, 32, 36, 5);
    ctx.fill();
    ctx.fillStyle = '#0f4c9a';
    ctx.fillRect(-11, -14, 22, 13);
    ctx.fillStyle = '#ffffff';
    ctx.beginPath(); ctx.arc(0, 8, 3.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.moveTo(-12, 17); ctx.lineTo(-18, 26); ctx.lineTo(-12, 26); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(12, 17); ctx.lineTo(18, 26); ctx.lineTo(12, 26); ctx.closePath(); ctx.fill();
    ctx.restore();
  }

  function drawStemArrow(ctx, x1, y1, x2, y2, lw, headLen, headW, color) {
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const px = -uy, py = ux;
    const bx = x2 - ux * headLen, by = y2 - uy * headLen;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = lw;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(bx + px * headW, by + py * headW);
    ctx.lineTo(bx - px * headW, by - py * headW);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function paintRoadSign(ctx, atlasKey) {
    const red = '#c8141c';
    const euBlue = '#0f4c9a';
    const euGreen = '#006b45';
    const dark = '#16181c';

    // Exact EU Stop (B2a)
    if (atlasKey === 'stop') {
      const oct = roadSignOutline('octagon');
      ctx.fillStyle = red;
      ctx.fillRect(0, 0, 160, 160);
      drawSignPolygon(ctx, oct, 0.90, red, '#ffffff', 5.5);
      ctx.fillStyle = '#ffffff';
      ctx.font = '900 46px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('STOP', 80, 82, 114);
      return;
    }

    // Exact EU Yield / Give Way (B1)
    if (atlasKey === 'yield') {
      const tri = roadSignOutline('inv_tri');
      ctx.fillStyle = red;
      ctx.fillRect(0, 0, 160, 160);
      drawSignPolygon(ctx, tri, 0.96, red, '#ffffff', 3);
      ctx.save();
      ctx.translate(0, -6);
      drawSignPolygon(ctx, tri, 0.68, '#ffffff');
      ctx.restore();
      return;
    }

    // EU Speed Limit (C14)
    if (atlasKey.startsWith('speed:')) {
      const label = atlasKey.slice(6);
      const isMph = label.endsWith(' mph');
      const digits = label.replace(' mph', '');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 160);
      ctx.beginPath();
      ctx.arc(80, 80, 74, 0, Math.PI * 2);
      ctx.fillStyle = red;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(80, 80, 58, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.fillStyle = dark;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `900 ${digits.length > 2 ? 56 : 74}px system-ui, sans-serif`;
      ctx.fillText(digits, 80, isMph ? 70 : 82, 102);
      if (isMph) {
        ctx.font = '800 18px system-ui, sans-serif';
        ctx.fillText('mph', 80, 108);
      }
      return;
    }

    // EU Height Limit (C17)
    if (atlasKey.startsWith('height:')) {
      const val = atlasKey.slice(7).trim();
      const label = val ? (/m$/i.test(val) ? val : `${val}m`) : 'MAX H';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 160);
      ctx.beginPath();
      ctx.arc(80, 80, 74, 0, Math.PI * 2);
      ctx.fillStyle = red;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(80, 80, 58, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.fillStyle = dark;
      ctx.beginPath();
      ctx.moveTo(68, 28); ctx.lineTo(92, 28); ctx.lineTo(80, 44); ctx.closePath(); ctx.fill();
      ctx.beginPath();
      ctx.moveTo(68, 132); ctx.lineTo(92, 132); ctx.lineTo(80, 116); ctx.closePath(); ctx.fill();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `900 ${label.length > 4 ? 32 : 40}px system-ui, sans-serif`;
      ctx.fillText(label, 80, 81, 96);
      return;
    }

    // EU Prohibitory & Turn Restrictions (C1a / C11 / C12)
    if (atlasKey.startsWith('restriction:')) {
      const text = atlasKey.slice(12).trim();
      const low = text.toLowerCase();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 160);
      if (low === 'no entry') {
        ctx.beginPath();
        ctx.arc(80, 80, 74, 0, Math.PI * 2);
        ctx.fillStyle = red;
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(26, 68, 108, 24);
        return;
      }
      ctx.beginPath();
      ctx.arc(80, 80, 74, 0, Math.PI * 2);
      ctx.fillStyle = red;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(80, 80, 58, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = dark;
      ctx.fillStyle = dark;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (low === 'no right turn' || low === 'no left turn') {
        const dir = low === 'no right turn' ? 1 : -1;
        ctx.lineWidth = 12;
        ctx.beginPath();
        ctx.moveTo(80 - 16 * dir, 118);
        ctx.lineTo(80 - 16 * dir, 72);
        ctx.quadraticCurveTo(80 - 16 * dir, 56, 80, 56);
        ctx.lineTo(80 + 26 * dir, 56);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(80 + 40 * dir, 56);
        ctx.lineTo(80 + 18 * dir, 40);
        ctx.lineTo(80 + 18 * dir, 72);
        ctx.closePath();
        ctx.fill();
      } else if (low === 'no u-turn') {
        ctx.lineWidth = 11;
        ctx.beginPath();
        ctx.moveTo(60, 112);
        ctx.lineTo(60, 62);
        ctx.arc(80, 62, 20, Math.PI, 0, false);
        ctx.lineTo(100, 96);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(100, 114);
        ctx.lineTo(85, 92);
        ctx.lineTo(115, 92);
        ctx.closePath();
        ctx.fill();
      } else if (low === 'no straight ahead') {
        ctx.lineWidth = 12;
        ctx.beginPath();
        ctx.moveTo(80, 118);
        ctx.lineTo(80, 54);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(80, 36);
        ctx.lineTo(62, 60);
        ctx.lineTo(98, 60);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = 'bold 20px system-ui, sans-serif';
        ctx.fillText(text, 80, 80, 104);
      }
      // Red diagonal slash
      ctx.strokeStyle = red;
      ctx.lineWidth = 12;
      ctx.beginPath();
      ctx.moveTo(35, 35);
      ctx.lineTo(125, 125);
      ctx.stroke();
      return;
    }

    // EU Warnings (Type A upright triangle, or E11a blue square for Tunnel)
    if (atlasKey.startsWith('warning:')) {
      const label = atlasKey.slice(8).trim();
      const low = label.toLowerCase();
      if (low === 'tunnel') {
        ctx.fillStyle = euBlue;
        ctx.fillRect(0, 0, 160, 160);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 5;
        ctx.strokeRect(14, 14, 132, 132);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(28, 34, 104, 92);
        ctx.fillStyle = dark;
        ctx.beginPath();
        ctx.moveTo(42, 122);
        ctx.lineTo(42, 78);
        ctx.arc(80, 78, 38, Math.PI, 0, false);
        ctx.lineTo(118, 122);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(58, 122); ctx.lineTo(72, 92);
        ctx.moveTo(102, 122); ctx.lineTo(88, 92);
        ctx.stroke();
        return;
      }
      const tri = roadSignOutline('tri');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 160);
      drawSignPolygon(ctx, tri, 0.98, red, '#ffffff', 3);
      ctx.save();
      ctx.translate(0, 8);
      drawSignPolygon(ctx, tri, 0.68, '#ffffff');
      ctx.restore();
      ctx.fillStyle = dark;
      ctx.strokeStyle = dark;
      if (low.includes('road work') || low.includes('construction')) {
        // Vienna A16 worker + shovel + gravel pile
        ctx.beginPath();
        ctx.moveTo(74, 124); ctx.lineTo(118, 124); ctx.lineTo(100, 104); ctx.lineTo(86, 108); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.arc(68, 76, 7.5, 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 7; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(68, 86); ctx.lineTo(64, 106); ctx.lineTo(54, 124); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(64, 106); ctx.lineTo(76, 124); ctx.stroke();
        ctx.lineWidth = 5;
        ctx.beginPath(); ctx.moveTo(66, 90); ctx.lineTo(86, 100); ctx.lineTo(94, 110); ctx.stroke();
      } else if (low.includes('bridge')) {
        // Hump / narrow bridge arch
        ctx.fillRect(46, 114, 68, 8);
        ctx.beginPath();
        ctx.moveTo(46, 114); ctx.lineTo(52, 94); ctx.lineTo(108, 94); ctx.lineTo(114, 114); ctx.closePath(); ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath(); ctx.arc(80, 114, 16, Math.PI, 0, false); ctx.fill();
      } else if (low.includes('child')) {
        drawPedestrianGlyph(ctx, 71, 102, 0.56, dark);
        drawPedestrianGlyph(ctx, 91, 107, 0.45, dark);
      } else if (low.includes('cyclist') || low.includes('cycle')) {
        drawBicycleGlyph(ctx, 80, 102, 0.72, dark);
      } else if (low.includes('crossing') || low.includes('pedestrian')) {
        drawPedestrianGlyph(ctx, 80, 99, 0.58, dark);
        for (const sx of [56, 70, 84, 98]) ctx.fillRect(sx, 120, 8, 5);
      } else if (low.includes('tram')) {
        drawTramGlyph(ctx, 80, 102, 0.72, dark);
      } else if (low.includes('signal')) {
        ctx.fillRect(72, 74, 16, 44);
        for (const [cy, col] of [[83, red], [96, '#eab308'], [109, '#16a34a']]) {
          ctx.fillStyle = col;
          ctx.beginPath(); ctx.arc(80, cy, 4.5, 0, Math.PI * 2); ctx.fill();
        }
      } else if (low.includes('two-way')) {
        drawStemArrow(ctx, 70, 118, 70, 80, 5.5, 11, 8, dark);
        drawStemArrow(ctx, 90, 80, 90, 118, 5.5, 11, 8, dark);
      } else if (low.includes('curve')) {
        ctx.lineWidth = 8; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(72, 120); ctx.lineTo(72, 102); ctx.quadraticCurveTo(72, 86, 92, 82);
        ctx.stroke();
        drawStemArrow(ctx, 82, 85, 96, 78, 7, 11, 8, dark);
      } else if (low.includes('rail')) {
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(64, 78); ctx.lineTo(64, 120);
        ctx.moveTo(96, 78); ctx.lineTo(96, 120);
        for (const ry of [86, 98, 110]) { ctx.moveTo(57, ry); ctx.lineTo(103, ry); }
        ctx.stroke();
      } else {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = '900 54px system-ui, sans-serif';
        ctx.fillText('!', 80, 98);
      }
      return;
    }

    // EU / Swedish Pedestrian Crossing (Vienna E12a / SE:B3)
    if (atlasKey === 'crossing') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 160);
      ctx.fillStyle = euBlue;
      drawRoundedRectPath(ctx, 14, 14, 132, 132, 5);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(80, 17);
      ctx.lineTo(143, 132);
      ctx.lineTo(17, 132);
      ctx.closePath();
      ctx.fill();

      // Perspective-slanted crosswalk stripes along triangle base
      ctx.fillStyle = dark;
      for (const [tx0, tx1, bx0, bx1] of [
        [39, 50, 33, 46],
        [58, 69, 56, 68],
        [86, 97, 88, 100],
        [109, 120, 114, 127]
      ]) {
        ctx.beginPath();
        ctx.moveTo(tx0, 115);
        ctx.lineTo(tx1, 115);
        ctx.lineTo(bx1, 128);
        ctx.lineTo(bx0, 128);
        ctx.closePath();
        ctx.fill();
      }

      // Left-facing side-profile walking pedestrian silhouette
      ctx.beginPath();
      ctx.ellipse(78, 42, 6.2, 7.6, -0.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(76, 48);
      ctx.lineTo(83, 48);
      ctx.lineTo(86, 55);
      ctx.lineTo(91, 61);
      ctx.lineTo(95, 76);
      ctx.lineTo(91, 84);
      ctx.lineTo(87, 74);
      ctx.lineTo(87, 86);
      ctx.lineTo(91, 98);
      ctx.lineTo(101, 109);
      ctx.lineTo(98, 116);
      ctx.lineTo(84, 104);
      ctx.lineTo(79, 92);
      ctx.lineTo(62, 116);
      ctx.lineTo(52, 113);
      ctx.lineTo(54, 110);
      ctx.lineTo(59, 111);
      ctx.lineTo(75, 80);
      ctx.lineTo(73, 64);
      ctx.lineTo(66, 75);
      ctx.lineTo(61, 72);
      ctx.lineTo(71, 56);
      ctx.closePath();
      ctx.fill();
      return;
    }

    // EU Bus Stop Badge
    if (atlasKey === 'bus_stop' || atlasKey.startsWith('bus_stop:')) {
      ctx.fillStyle = euBlue;
      ctx.fillRect(0, 0, 160, 160);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 5;
      ctx.strokeRect(14, 14, 132, 132);
      ctx.fillStyle = '#ffffff';
      drawRoundedRectPath(ctx, 42, 34, 76, 72, 12);
      ctx.fill();
      ctx.fillStyle = euBlue;
      ctx.fillRect(50, 44, 60, 28);
      ctx.fillRect(52, 84, 12, 10);
      ctx.fillRect(96, 84, 12, 10);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(52, 104, 12, 10);
      ctx.fillRect(96, 104, 12, 10);
      ctx.font = '900 18px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('BUS', 80, 130);
      return;
    }

    // EU Cycle Parking Sign
    if (atlasKey === 'bicycle_parking') {
      ctx.fillStyle = euBlue;
      ctx.fillRect(0, 0, 160, 160);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 5;
      ctx.strokeRect(14, 14, 132, 132);
      ctx.fillStyle = '#ffffff';
      ctx.font = '900 44px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('P', 80, 48);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4.5;
      ctx.beginPath(); ctx.arc(54, 112, 14, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(106, 112, 14, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(54, 112); ctx.lineTo(74, 92); ctx.lineTo(98, 92); ctx.lineTo(106, 112);
      ctx.moveTo(74, 92); ctx.lineTo(80, 112); ctx.lineTo(54, 112);
      ctx.stroke();
      return;
    }

    // EU City Limit (Town Entry Board)
    if (atlasKey.startsWith('city_limit:')) {
      const town = atlasKey.slice(11).trim();
      ctx.fillStyle = '#fafafa';
      ctx.fillRect(0, 0, 160, 160);
      ctx.strokeStyle = dark;
      ctx.lineWidth = 4;
      ctx.strokeRect(7, 39, 146, 82);
      ctx.fillStyle = dark;
      // Compact EU town skyline silhouette
      ctx.fillRect(36, 56, 16, 14);
      ctx.beginPath(); ctx.moveTo(34, 56); ctx.lineTo(44, 46); ctx.lineTo(54, 56); ctx.closePath(); ctx.fill();
      ctx.fillRect(60, 52, 12, 18);
      ctx.beginPath(); ctx.moveTo(60, 52); ctx.lineTo(66, 42); ctx.lineTo(72, 52); ctx.closePath(); ctx.fill();
      ctx.fillRect(80, 58, 22, 12);
      ctx.fillRect(108, 54, 16, 16);
      ctx.beginPath(); ctx.moveTo(106, 54); ctx.lineTo(116, 46); ctx.lineTo(126, 54); ctx.closePath(); ctx.fill();
      ctx.fillRect(24, 71, 112, 2.5);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `900 ${town.length > 10 ? 22 : 28}px system-ui, sans-serif`;
      ctx.fillText(town || 'TOWN', 80, 97, 134);
      return;
    }

    // Trailhead Information Board Texture
    if (atlasKey.startsWith('information:')) {
      const title = atlasKey.slice(12).trim();
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 0, 160, 160);
      ctx.fillStyle = euBlue;
      ctx.fillRect(6, 36, 148, 28);
      ctx.beginPath(); ctx.arc(24, 50, 10, 0, Math.PI * 2); ctx.fillStyle = '#ffffff'; ctx.fill();
      ctx.fillStyle = euBlue;
      ctx.font = '900 15px serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('i', 24, 51);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 13px system-ui, sans-serif';
      ctx.fillText(title || 'INFORMATION', 88, 51, 104);
      // Stylized green/tan map + blue river + red route path
      ctx.fillStyle = '#d9ead3';
      ctx.fillRect(10, 68, 140, 50);
      ctx.strokeStyle = '#3b82f6'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(14, 108); ctx.quadraticCurveTo(70, 80, 146, 102); ctx.stroke();
      ctx.strokeStyle = red; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(22, 82); ctx.quadraticCurveTo(85, 114, 138, 78); ctx.stroke();
      ctx.strokeStyle = dark; ctx.lineWidth = 3;
      ctx.strokeRect(6, 36, 148, 88);
      return;
    }

    // Scenic Viewpoint Heritage Badge
    if (atlasKey.startsWith('viewpoint:')) {
      const title = atlasKey.slice(10).trim();
      ctx.fillStyle = '#6b4423';
      ctx.fillRect(0, 0, 160, 160);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.strokeRect(8, 38, 144, 84);
      ctx.fillStyle = '#ffffff';
      // Viewpoint fan rays
      for (const a of [-0.75, -0.38, 0, 0.38, 0.75]) {
        ctx.beginPath();
        ctx.moveTo(80, 82);
        ctx.lineTo(80 + Math.sin(a) * 34, 82 - Math.cos(a) * 30);
        ctx.lineTo(80 + Math.sin(a + 0.14) * 34, 82 - Math.cos(a + 0.14) * 30);
        ctx.closePath();
        ctx.fill();
      }
      ctx.font = 'bold 15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(title || 'VIEWPOINT', 80, 103, 132);
      return;
    }

    // EU Route Shields (E-routes, Irish N/M/R/L, Continental A/B/D/N)
    if (atlasKey.startsWith('route:')) {
      const label = atlasKey.slice(6).trim();
      const parts = label.split(/\s+/).filter(Boolean);
      const ref = parts.at(-1) || label;
      const low = label.toLowerCase();
      let bg = euGreen, fg = '#ffffff', border = '#ffffff';
      if (/\bmotorway\b/i.test(low) || /^m\d/i.test(ref) || /^(de:a|uk:m|es:a|nl:a)/i.test(low)) {
        bg = '#004a99';
      } else if (/^(fr:a|fr:n|be:n)/i.test(low)) {
        bg = red;
      } else if (/^(d|b)\d/i.test(ref) || /^(fr:d|de:b)/i.test(low)) {
        bg = '#f4c430'; fg = dark; border = dark;
      } else if (/^[rl]\d/i.test(ref) || /\bregional\b|\blocal\b/i.test(low)) {
        bg = '#fafafa'; fg = dark; border = dark;
      }
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, 160, 160);
      ctx.strokeStyle = border;
      ctx.lineWidth = 4;
      ctx.strokeRect(8, 40, 144, 80);
      const symbol = routeSymbols.get(atlasKey);
      if (symbol?.complete && symbol.naturalWidth && symbol.naturalHeight) {
        const fit = Math.min(134 / symbol.naturalWidth, 72 / symbol.naturalHeight);
        const w = symbol.naturalWidth * fit, h = symbol.naturalHeight * fit;
        ctx.drawImage(symbol, 80 - w / 2, 80 - h / 2, w, h);
        return;
      }
      ctx.fillStyle = fg;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `900 ${ref.length > 4 ? 38 : 48}px system-ui, sans-serif`;
      ctx.fillText(ref, 80, 81, 130);
      return;
    }

    // EU Priority Road Diamond (B1 / B2, FI:211 / FI:212)
    if (atlasKey.startsWith('eu_prio:')) {
      const kind = atlasKey.slice(8);
      const diam = roadSignOutline('diamond');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 160);
      drawSignPolygon(ctx, diam, 0.94, '#ffffff', dark, 3.5);
      drawSignPolygon(ctx, diam, 0.62, '#f5c400', dark, 2);
      if (kind === 'end_priority') {
        ctx.save();
        ctx.strokeStyle = dark;
        ctx.lineWidth = 6.5;
        for (const off of [-10, 0, 10]) {
          ctx.beginPath();
          ctx.moveTo(36 + off, 124 + off);
          ctx.lineTo(124 + off, 36 + off);
          ctx.stroke();
        }
        ctx.restore();
      }
      return;
    }

    // EU Blue Mandatory Discs (D1..D7, FI:411..425)
    if (atlasKey.startsWith('eu_mand:')) {
      const kind = atlasKey.slice(8);
      ctx.fillStyle = euBlue;
      ctx.fillRect(0, 0, 160, 160);
      ctx.beginPath();
      ctx.arc(80, 80, 74, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(80, 80, 68, 0, Math.PI * 2);
      ctx.fillStyle = euBlue;
      ctx.fill();

      if (kind === 'keep_right' || kind === 'keep_left') {
        const s = kind === 'keep_left' ? -1 : 1;
        drawStemArrow(ctx, 80 - s * 32, 48, 80 + s * 34, 114, 13, 24, 18, '#ffffff');
      } else if (kind === 'pass_either') {
        drawStemArrow(ctx, 80, 44, 48, 108, 10, 18, 13, '#ffffff');
        drawStemArrow(ctx, 80, 44, 112, 108, 10, 18, 13, '#ffffff');
      } else if (kind === 'dir:straight') {
        drawStemArrow(ctx, 80, 126, 80, 34, 13, 24, 18, '#ffffff');
      } else if (kind === 'dir:left' || kind === 'dir:right') {
        const s = kind === 'dir:left' ? -1 : 1;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 13;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(80 - s * 14, 120);
        ctx.lineTo(80 - s * 14, 72);
        ctx.quadraticCurveTo(80 - s * 14, 58, 80, 58);
        ctx.stroke();
        drawStemArrow(ctx, 80 - s * 4, 58, 80 + s * 42, 58, 13, 22, 16, '#ffffff');
      } else if (kind === 'dir:ahead_right' || kind === 'dir:ahead_left') {
        const s = kind === 'dir:ahead_left' ? -1 : 1;
        drawStemArrow(ctx, 80, 126, 80, 34, 11, 20, 15, '#ffffff');
        drawStemArrow(ctx, 80, 84, 80 + s * 38, 84, 11, 18, 13, '#ffffff');
      } else if (kind === 'dir:left_right') {
        drawStemArrow(ctx, 80, 122, 80, 74, 11, 0, 0, '#ffffff');
        drawStemArrow(ctx, 80, 74, 36, 74, 11, 18, 13, '#ffffff');
        drawStemArrow(ctx, 80, 74, 124, 74, 11, 18, 13, '#ffffff');
      } else if (kind === 'dir:ahead_left_right') {
        drawStemArrow(ctx, 80, 126, 80, 34, 10, 18, 13, '#ffffff');
        drawStemArrow(ctx, 80, 86, 36, 86, 10, 16, 12, '#ffffff');
        drawStemArrow(ctx, 80, 86, 124, 86, 10, 16, 12, '#ffffff');
      } else if (kind === 'roundabout') {
        ctx.strokeStyle = '#ffffff';
        ctx.fillStyle = '#ffffff';
        ctx.lineWidth = 9;
        for (let i = 0; i < 3; i++) {
          const a0 = i * (Math.PI * 2 / 3) + 0.25;
          const a1 = a0 + 1.35;
          ctx.beginPath();
          ctx.arc(80, 80, 36, a0, a1);
          ctx.stroke();
          const ex = 80 + Math.cos(a1) * 36, ey = 80 + Math.sin(a1) * 36;
          const tx = -Math.sin(a1), ty = Math.cos(a1);
          ctx.beginPath();
          ctx.moveTo(ex + tx * 12, ey + ty * 12);
          ctx.lineTo(ex - tx * 6 + Math.cos(a1) * 10, ey - ty * 6 + Math.sin(a1) * 10);
          ctx.lineTo(ex - tx * 6 - Math.cos(a1) * 10, ey - ty * 6 - Math.sin(a1) * 10);
          ctx.closePath();
          ctx.fill();
        }
      } else if (kind === 'footpath') {
        drawPedestrianGlyph(ctx, 80, 80, 1.45, '#ffffff');
      } else if (kind === 'cycle') {
        drawBicycleGlyph(ctx, 80, 80, 1.55, '#ffffff');
      } else if (kind === 'shared_cycle_foot') {
        drawPedestrianGlyph(ctx, 80, 56, 0.92, '#ffffff');
        drawBicycleGlyph(ctx, 80, 108, 1.15, '#ffffff');
      } else if (kind === 'split_cycle_ped' || kind === 'split_ped_cycle') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(77, 14, 6, 132);
        if (kind === 'split_cycle_ped') {
          drawBicycleGlyph(ctx, 48, 80, 0.88, '#ffffff');
          drawPedestrianGlyph(ctx, 110, 80, 1.05, '#ffffff');
        } else {
          drawPedestrianGlyph(ctx, 50, 80, 1.05, '#ffffff');
          drawBicycleGlyph(ctx, 112, 80, 0.88, '#ffffff');
        }
      }
      return;
    }

    // EU Prohibitory & Parking Restrictions (C1/C2/C11/C12/C33/C37/C38)
    if (atlasKey.startsWith('eu_prohib:')) {
      const kind = atlasKey.slice(10);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 160);
      if (kind === 'no_stopping' || kind === 'no_parking') {
        ctx.beginPath(); ctx.arc(80, 80, 74, 0, Math.PI * 2); ctx.fillStyle = red; ctx.fill();
        ctx.beginPath(); ctx.arc(80, 80, 56, 0, Math.PI * 2); ctx.fillStyle = euBlue; ctx.fill();
        ctx.strokeStyle = red;
        ctx.lineWidth = 14;
        ctx.beginPath();
        ctx.moveTo(36, 36); ctx.lineTo(124, 124);
        if (kind === 'no_stopping') { ctx.moveTo(124, 36); ctx.lineTo(36, 124); }
        ctx.stroke();
        return;
      }
      if (kind.startsWith('end_speed:')) {
        const digits = kind.slice(10);
        ctx.beginPath(); ctx.arc(80, 80, 74, 0, Math.PI * 2); ctx.fillStyle = '#ffffff'; ctx.fill();
        ctx.strokeStyle = dark; ctx.lineWidth = 4; ctx.stroke();
        if (digits) {
          ctx.fillStyle = '#64748b';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.font = `900 ${digits.length > 2 ? 52 : 68}px system-ui, sans-serif`;
          ctx.fillText(digits, 80, 82, 100);
        }
        ctx.strokeStyle = dark; ctx.lineWidth = 5;
        for (const off of [-14, -7, 0, 7, 14]) {
          ctx.beginPath(); ctx.moveTo(32 + off, 128 + off); ctx.lineTo(128 + off, 32 + off); ctx.stroke();
        }
        return;
      }
      ctx.beginPath(); ctx.arc(80, 80, 74, 0, Math.PI * 2); ctx.fillStyle = red; ctx.fill();
      ctx.beginPath(); ctx.arc(80, 80, 58, 0, Math.PI * 2); ctx.fillStyle = '#ffffff'; ctx.fill();
      if (kind === 'no_motor') drawCarGlyph(ctx, 80, 80, 1.32, dark);
      else if (kind === 'no_cycle') {
        drawBicycleGlyph(ctx, 80, 80, 1.25, dark);
        ctx.strokeStyle = red; ctx.lineWidth = 9;
        ctx.beginPath(); ctx.moveTo(38, 38); ctx.lineTo(122, 122); ctx.stroke();
      } else if (kind === 'no_ped') {
        drawPedestrianGlyph(ctx, 80, 80, 1.22, dark);
        ctx.strokeStyle = red; ctx.lineWidth = 9;
        ctx.beginPath(); ctx.moveTo(38, 38); ctx.lineTo(122, 122); ctx.stroke();
      }
      return;
    }

    // EU Regulatory Zone Boards (FI:363 / FI:364 / FI:373 / FI:374)
    if (atlasKey.startsWith('eu_zone:')) {
      const kind = atlasKey.slice(8);
      const isEnd = kind.startsWith('end_');
      const base = isEnd ? kind.slice(4) : kind;
      ctx.fillStyle = '#fafafa';
      ctx.fillRect(0, 0, 160, 160);
      ctx.strokeStyle = dark;
      ctx.lineWidth = 4;
      ctx.strokeRect(24, 8, 112, 144);
      if (base.startsWith('speed:')) {
        const digits = base.slice(6) || '40';
        ctx.beginPath(); ctx.arc(80, 62, 40, 0, Math.PI * 2); ctx.fillStyle = isEnd ? '#94a3b8' : red; ctx.fill();
        ctx.beginPath(); ctx.arc(80, 62, 29, 0, Math.PI * 2); ctx.fillStyle = '#ffffff'; ctx.fill();
        ctx.fillStyle = isEnd ? '#64748b' : dark;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = '900 34px system-ui, sans-serif';
        ctx.fillText(digits, 80, 64, 52);
      } else {
        ctx.beginPath(); ctx.arc(80, 62, 40, 0, Math.PI * 2); ctx.fillStyle = isEnd ? '#94a3b8' : red; ctx.fill();
        ctx.beginPath(); ctx.arc(80, 62, 29, 0, Math.PI * 2); ctx.fillStyle = isEnd ? '#cbd5e1' : euBlue; ctx.fill();
        ctx.strokeStyle = isEnd ? '#64748b' : red; ctx.lineWidth = 8;
        ctx.beginPath(); ctx.moveTo(56, 38); ctx.lineTo(104, 86); ctx.stroke();
      }
      ctx.fillStyle = isEnd ? '#64748b' : dark;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '900 22px system-ui, sans-serif';
      ctx.fillText('ZONE', 80, 126, 94);
      if (isEnd) {
        ctx.strokeStyle = dark; ctx.lineWidth = 4.5;
        for (const off of [-10, 0, 10]) {
          ctx.beginPath(); ctx.moveTo(28 + off, 142); ctx.lineTo(124 + off, 18); ctx.stroke();
        }
      }
      return;
    }

    // EU Info / Lane / Parking / One-way Signs (FI:521 / 533 / 541 / 543 / 551)
    if (atlasKey.startsWith('eu_info:')) {
      const kind = atlasKey.slice(8);
      ctx.fillStyle = euBlue;
      ctx.fillRect(0, 0, 160, 160);
      if (kind === 'oneway_left' || kind === 'oneway_right') {
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 4;
        ctx.strokeRect(6, 44, 148, 72);
        if (kind === 'oneway_left') drawStemArrow(ctx, 136, 80, 24, 80, 16, 28, 22, '#ffffff');
        else drawStemArrow(ctx, 24, 80, 136, 80, 16, 28, 22, '#ffffff');
        return;
      }
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 5;
      ctx.strokeRect(14, 14, 132, 132);
      if (kind === 'parking') {
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = '900 94px system-ui, sans-serif';
        ctx.fillText('P', 80, 84);
      } else if (kind === 'oneway_up') {
        drawStemArrow(ctx, 80, 130, 80, 30, 18, 32, 24, '#ffffff');
      } else if (kind === 'tram' || kind === 'tram_lane' || kind === 'tram_taxi_lane') {
        drawTramGlyph(ctx, 80, kind.endsWith('taxi_lane') ? 66 : 80, 1.38, '#ffffff');
        if (kind.endsWith('taxi_lane')) {
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.font = '900 22px system-ui, sans-serif';
          ctx.fillText('TAXI', 80, 126);
        }
      } else if (kind === 'bus_lane' || kind === 'bus_taxi_lane') {
        ctx.fillStyle = '#ffffff';
        drawRoundedRectPath(ctx, 44, 32, 72, 68, 11); ctx.fill();
        ctx.fillStyle = euBlue;
        ctx.fillRect(51, 41, 58, 26);
        ctx.fillRect(53, 79, 11, 9); ctx.fillRect(96, 79, 11, 9);
        if (kind === 'bus_taxi_lane') {
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.font = '900 22px system-ui, sans-serif';
          ctx.fillText('TAXI', 80, 124);
        }
      }
      return;
    }

    // EU Supplementary Plaques & Fire Lane Boards (FI:pelastustie, FI:871[...])
    if (atlasKey.startsWith('eu_plaque:')) {
      const rest = atlasKey.slice(10);
      ctx.fillStyle = '#fafafa';
      ctx.fillRect(0, 0, 160, 160);
      if (rest === 'fire_lane') {
        ctx.strokeStyle = red; ctx.lineWidth = 6;
        ctx.strokeRect(7, 45, 146, 70);
        ctx.fillStyle = dark;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = '900 20px system-ui, sans-serif';
        ctx.fillText('PELASTUSTIE', 80, 80, 130);
        return;
      }
      const label = rest.startsWith('text:') ? rest.slice(5) : rest;
      ctx.strokeStyle = dark; ctx.lineWidth = 4;
      ctx.strokeRect(7, 45, 146, 70);
      ctx.fillStyle = dark;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      const lines = label.split(/\s*[|·]\s*/).filter(Boolean).slice(0, 2);
      const spacing = Math.min(24, 54 / Math.max(1, lines.length));
      ctx.font = `800 ${Math.min(20, spacing)}px system-ui, sans-serif`;
      lines.forEach((line, i) => ctx.fillText(line, 80, 80 + (i - (lines.length - 1) / 2) * spacing, 132));
      return;
    }

    // EU Green Directional Guide Board (or generic white/blue sign fallback)
    const split = atlasKey.indexOf(':');
    const prefix = split >= 0 ? atlasKey.slice(0, split).toLowerCase() : 'guide';
    const label = split >= 0 ? atlasKey.slice(split + 1).trim() : atlasKey;
    const isDirectional = prefix === 'guide';
    ctx.fillStyle = isDirectional ? '#0b6641' : '#fafafa';
    ctx.fillRect(0, 0, 160, 160);
    ctx.strokeStyle = isDirectional ? '#ffffff' : euBlue;
    ctx.lineWidth = 4;
    if (isDirectional) ctx.strokeRect(8, 40, 144, 80);
    else ctx.strokeRect(14, 14, 132, 132);
    const lines = label.split(/\s*[|·]\s*/).filter(Boolean).slice(0, 3);
    ctx.fillStyle = isDirectional ? '#ffffff' : dark;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const spacing = Math.min(28, (isDirectional ? 68 : 104) / Math.max(1, lines.length));
    ctx.font = `bold ${Math.min(24, spacing)}px system-ui, sans-serif`;
    lines.forEach((line, i) => ctx.fillText(line, 80, 80 + (i - (lines.length - 1) / 2) * spacing, 128));
  }

  function getOrientPoints(orientRoute) {
    if (!orientRoute) return null;
    const raw = orientRoute.centerPts?.length >= 2
      ? orientRoute.centerPts
      : (orientRoute.pts?.length >= 2 ? orientRoute.pts : (Array.isArray(orientRoute) ? orientRoute : null));
    if (!raw || raw.length < 2) return null;
    const pts = [];
    for (let i = 0; i < raw.length; i++) {
      const node = raw[i];
      const inner = node?.pathNode || node;
      const p = inner?.p || inner?.pos || inner?.position || inner;
      if (p && Number.isFinite(p.x) && Number.isFinite(p.z)) pts.push(p);
    }
    return pts.length >= 2 ? pts : null;
  }

  function nearestRouteSegment(routePts, x, z) {
    if (!routePts || routePts.length < 2) return null;
    let best = null;
    for (let i = 0; i < routePts.length - 1; i++) {
      const a = routePts[i], b = routePts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-6) continue;
      const t = clamp(((x - a.x) * dx + (z - a.z) * dz) / len2, 0, 1);
      const cx = a.x + dx * t, cz = a.z + dz * t;
      const d2 = (x - cx) * (x - cx) + (z - cz) * (z - cz);
      if (!best || d2 < best.d2) {
        const len = Math.sqrt(len2);
        best = { cx, cz, tx: dx / len, tz: dz / len, d2 };
      }
    }
    return best;
  }

  function buildArchesGeometry(route, climbs, maxClimbs, stops, tiles, orientRoute = null, anchorHintX = NaN, anchorHintZ = NaN, maxSignLayers = 256) {
    const usedClimbs = climbs.slice(0, maxClimbs);
    if (!stops.length && (!usedClimbs.length || !route?.pts?.length)) {
      return null;
    }
    const orientPts = stops.length ? getOrientPoints(orientRoute || route) : null;
    const fallbackAnchor = route?.pts?.[0] ?? stops[0];
    const anchorX = Number.isFinite(anchorHintX) ? Math.round(anchorHintX) : fallbackAnchor.x;
    const anchorZ = Number.isFinite(anchorHintZ) ? Math.round(anchorHintZ) : fallbackAnchor.z;
    const verts = [];
    const indices = [];
    const roadIndices = [];
    const shadowParts = [];

    const pushV = (x, y, z, nx, ny, nz, u, v, r, g, b, mode) => {
      const idx = verts.length / 12;
      verts.push(x, y, z, nx, ny, nz, u, v, r, g, b, mode);
      return idx;
    };

    // Outward-CCW quad (i0 -> i3 -> i2 -> i1) matching frontFace: 'ccw', cullMode: 'back'
    const pushQuad = (p0, p1, p2, p3, nx, ny, nz, uv0, uv1, uv2, uv3, col, mode, targetIndices = indices) => {
      const i0 = pushV(p0[0], p0[1], p0[2], nx, ny, nz, uv0[0], uv0[1], col[0], col[1], col[2], mode);
      const i1 = pushV(p1[0], p1[1], p1[2], nx, ny, nz, uv1[0], uv1[1], col[0], col[1], col[2], mode);
      const i2 = pushV(p2[0], p2[1], p2[2], nx, ny, nz, uv2[0], uv2[1], col[0], col[1], col[2], mode);
      const i3 = pushV(p3[0], p3[1], p3[2], nx, ny, nz, uv3[0], uv3[1], col[0], col[1], col[2], mode);
      targetIndices.push(i0, i3, i2, i0, i2, i1);
    };

    // Outward-CCW shadow quad pushed in full world space into per-arch shadow mesh
    const pushShadowQuad = (sv, si, p0, p1, p2, p3, nx, ny, nz) => {
      const base = sv.length / 6;
      sv.push(
        p0[0] + anchorX, p0[1], p0[2] + anchorZ, nx, ny, nz,
        p1[0] + anchorX, p1[1], p1[2] + anchorZ, nx, ny, nz,
        p2[0] + anchorX, p2[1], p2[2] + anchorZ, nx, ny, nz,
        p3[0] + anchorX, p3[1], p3[2] + anchorZ, nx, ny, nz
      );
      si.push(base, base + 3, base + 2, base, base + 2, base + 1);
    };

    // Outward-CCW shadow polygon fan (pts wound CW in sign (r, h) plane, normal -pose.fx, 0, -pose.fz)
    const pushShadowPoly = (sv, si, pts, nx, ny, nz) => {
      if (pts.length < 3) return;
      const base = sv.length / 6;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        sv.push(p[0] + anchorX, p[1], p[2] + anchorZ, nx, ny, nz);
      }
      for (let i = 1; i < pts.length - 1; i++) {
        si.push(base, base + i + 1, base + i);
      }
    };

    // Lean 8-vertex shadow box (outward-CCW faces) for roadside props
    const pushShadowHex = (sv, si, corners, cnx, cny, cnz) => {
      const base = sv.length / 6;
      for (let i = 0; i < 8; i++) {
        const p = corners[i];
        sv.push(p[0] + anchorX, p[1], p[2] + anchorZ, cnx, cny, cnz);
      }
      // corners: 0:(r0,y1,f0) 1:(r1,y1,f0) 2:(r1,y0,f0) 3:(r0,y0,f0)
      //          4:(r0,y1,f1) 5:(r1,y1,f1) 6:(r1,y0,f1) 7:(r0,y0,f1)
      si.push(
        base + 0, base + 3, base + 2, base + 0, base + 2, base + 1, // -F
        base + 5, base + 6, base + 7, base + 5, base + 7, base + 4, // +F
        base + 4, base + 7, base + 3, base + 4, base + 3, base + 0, // -R
        base + 1, base + 2, base + 6, base + 1, base + 6, base + 5, // +R
        base + 4, base + 0, base + 1, base + 4, base + 1, base + 5, // +Y
        base + 3, base + 7, base + 6, base + 3, base + 6, base + 2  // -Y
      );
    };

    // Axis-aligned box in gantry local space (r = road-right, y = vertical up, f = road-forward)
    const pushLocalBox = (pose, r0, r1, y0, y1, f0, f1, col, sv = null, si = null, leanShadow = false) => {
      const bx = pose.x - anchorX;
      const by = pose.y;
      const bz = pose.z - anchorZ;
      const toW = (r, y, f) => [
        bx + pose.rx * r + pose.fx * f,
        by + y,
        bz + pose.rz * r + pose.fz * f,
      ];
      const u0 = [0, 0];
      const faces = [
        [toW(r0, y1, f0), toW(r1, y1, f0), toW(r1, y0, f0), toW(r0, y0, f0), -pose.fx, 0, -pose.fz], // Front (-F)
        [toW(r1, y1, f1), toW(r0, y1, f1), toW(r0, y0, f1), toW(r1, y0, f1),  pose.fx, 0,  pose.fz], // Back (+F)
        [toW(r0, y1, f1), toW(r0, y1, f0), toW(r0, y0, f0), toW(r0, y0, f1), -pose.rx, 0, -pose.rz], // Left (-R)
        [toW(r1, y1, f0), toW(r1, y1, f1), toW(r1, y0, f1), toW(r1, y0, f0),  pose.rx, 0,  pose.rz], // Right (+R)
        [toW(r0, y1, f1), toW(r1, y1, f1), toW(r1, y1, f0), toW(r0, y1, f0),  0, 1, 0],             // Top (+Y)
        [toW(r0, y0, f0), toW(r1, y0, f0), toW(r1, y0, f1), toW(r0, y0, f1),  0, -1, 0],            // Bottom (-Y)
      ];
      for (let i = 0; i < faces.length; i++) {
        const f = faces[i];
        pushQuad(f[0], f[1], f[2], f[3], f[4], f[5], f[6], u0, u0, u0, u0, col, 0);
        if (sv && si && !leanShadow) pushShadowQuad(sv, si, f[0], f[1], f[2], f[3], f[4], f[5], f[6]);
      }
      if (sv && si && leanShadow) {
        pushShadowHex(sv, si, [
          toW(r0, y1, f0), toW(r1, y1, f0), toW(r1, y0, f0), toW(r0, y0, f0),
          toW(r0, y1, f1), toW(r1, y1, f1), toW(r1, y0, f1), toW(r0, y0, f1),
        ], 0, 1, 0);
      }
    };

    const addGantryAt = (pose, accentCol, bannerLayer, isSummit) => {
      const darkSteel = [0.13, 0.16, 0.21];
      const lightSteel = [0.24, 0.28, 0.35];
      const whitePaint = [0.95, 0.96, 0.98];
      const blackPaint = [0.07, 0.08, 0.10];

      const hs = pose.halfSpan;       // pillar center distance from road centerline (~3.65m on 6m road)
      const pw = 0.19;                // pillar half-width (0.38m wide)
      const pd = 0.21;                // pillar half-depth (0.42m deep)
      const clearH = 4.15;            // overhead clearance below sign
      const boardH = clamp((hs - pw) * 0.36, 1.18, 1.45); // keeps crisp ~5.6:1 banner aspect ratio
      const topH = clearH + boardH;

      const sv = [];
      const si = [];

      // Left & right vertical steel gantry towers (planted -1.5m into ground so they never float on slopes)
      pushLocalBox(pose, -hs - pw, -hs + pw, -1.5, topH + 0.22, -pd, pd, darkSteel, sv, si);
      pushLocalBox(pose,  hs - pw,  hs + pw, -1.5, topH + 0.22, -pd, pd, darkSteel, sv, si);

      // Subtle base collars near ground + colored beacon caps on top of both towers
      pushLocalBox(pose, -hs - pw - 0.08, -hs + pw + 0.08, -0.35, 0.55, -pd - 0.08, pd + 0.08, lightSteel, sv, si);
      pushLocalBox(pose,  hs - pw - 0.08,  hs + pw + 0.08, -0.35, 0.55, -pd - 0.08, pd + 0.08, lightSteel, sv, si);
      pushLocalBox(pose, -hs - pw - 0.05, -hs + pw + 0.05, topH + 0.22, topH + 0.44, -pd - 0.05, pd + 0.05, accentCol, sv, si);
      pushLocalBox(pose,  hs - pw - 0.05,  hs + pw + 0.05, topH + 0.22, topH + 0.44, -pd - 0.05, pd + 0.05, accentCol, sv, si);

      // Category-colored vertical accent stripes on both pillars (3.2cm proud of front face; omit from shadow proxy)
      pushLocalBox(pose, -hs - pw - 0.025, -hs + pw + 0.025, 1.0, 3.6, -pd - 0.032, -pd + 0.02, accentCol, null, null);
      pushLocalBox(pose,  hs - pw - 0.025,  hs + pw + 0.025, 1.0, 3.6, -pd - 0.032, -pd + 0.02, accentCol, null, null);

      // Top & bottom horizontal overhead truss beams
      pushLocalBox(pose, -hs, hs, topH, topH + 0.16, -0.18, 0.18, lightSteel, sv, si);
      pushLocalBox(pose, -hs, hs, clearH - 0.14, clearH, -0.16, 0.16, lightSteel, sv, si);

      // Corner knee braces connecting pillars to overhead beam
      pushLocalBox(pose, -hs + pw, -hs + pw + 0.55, clearH - 0.65, clearH - 0.14, -0.12, 0.12, darkSteel, sv, si);
      pushLocalBox(pose,  hs - pw - 0.55,  hs - pw, clearH - 0.65, clearH - 0.14, -0.12, 0.12, darkSteel, sv, si);

      // Overhead 3D sign box casing (recessed 5.5cm behind banner faces to eliminate distant Z-fighting)
      const boardHalfW = hs - pw - 0.06;
      const bd = 0.10;
      pushLocalBox(pose, -boardHalfW, boardHalfW, clearH, topH, -bd, bd, darkSteel, sv, si);

      shadowParts.push({
        cx: pose.x,
        cy: pose.y + 3.0,
        cz: pose.z,
        verts: new Float32Array(sv),
        indices: new Uint32Array(si),
      });

      // Textured Front & Back banner faces (100% left-to-right readable from both directions!)
      const bx = pose.x - anchorX;
      const by = pose.y;
      const bz = pose.z - anchorZ;
      const toW = (r, y, f) => [
        bx + pose.rx * r + pose.fx * f,
        by + y,
        bz + pose.rz * r + pose.fz * f,
      ];
      const padF = 0.155;
      const white = [1, 1, 1];
      const texMode = 1.0 + bannerLayer;
      const uMin = 0.5 / 1024;
      const uMax = 1 - uMin;
      const vMin = 0.5 / 160;
      const vMax = 1 - vMin;
      // Front face (-F, facing approaching riders): -R is left (uMin), +R is right (uMax), top is vMin, bottom is vMax
      pushQuad(
        toW(-boardHalfW, topH,   -padF),
        toW( boardHalfW, topH,   -padF),
        toW( boardHalfW, clearH, -padF),
        toW(-boardHalfW, clearH, -padF),
        -pose.fx, 0, -pose.fz,
        [uMin, vMin], [uMax, vMin], [uMax, vMax], [uMin, vMax],
        white, texMode
      );
      // Back face (+F, readable when looking back): +R is left (uMin), -R is right (uMax)
      pushQuad(
        toW( boardHalfW, topH,   padF),
        toW(-boardHalfW, topH,   padF),
        toW(-boardHalfW, clearH, padF),
        toW( boardHalfW, clearH, padF),
        pose.fx, 0, pose.fz,
        [uMin, vMin], [uMax, vMin], [uMax, vMax], [uMin, vMax],
        white, texMode
      );

      // Flush painted road line directly underneath the gantry (drawn with road depthBias & depthWrite=false)
      const rw = pose.roadHalfW;
      const yLift = 0.045;
      const roadPt = (r, fFrac) => {
        const fDist = (fFrac - 0.5) * 1.10; // -0.55m .. +0.55m along road
        const yRoad = pose.yBack + (pose.yFwd - pose.yBack) * fFrac;
        return [
          bx + pose.rx * r + pose.fx * fDist,
          yRoad + yLift,
          bz + pose.rz * r + pose.fz * fDist,
        ];
      };
      const u0 = [0, 0];
      if (isSummit) {
        // 2-row Tour-style black & white checkered finish line across the asphalt
        const squares = 14;
        for (let row = 0; row < 2; row++) {
          const fA = row * 0.5;
          const fB = (row + 1) * 0.5;
          for (let colIdx = 0; colIdx < squares; colIdx++) {
            const rA = -rw + (colIdx / squares) * (rw * 2);
            const rB = -rw + ((colIdx + 1) / squares) * (rw * 2);
            const cPaint = ((row + colIdx) & 1) === 0 ? whitePaint : blackPaint;
            pushQuad(
              roadPt(rA, fB), roadPt(rB, fB), roadPt(rB, fA), roadPt(rA, fA),
              0, 1, 0, u0, u0, u0, u0, cPaint, 0, roadIndices
            );
          }
        }
      } else {
        // Crisp start line: white outer rails + category-colored center band
        pushQuad(roadPt(-rw, 0.25), roadPt(rw, 0.25), roadPt(rw, 0.05), roadPt(-rw, 0.05), 0, 1, 0, u0, u0, u0, u0, whitePaint, 0, roadIndices);
        pushQuad(roadPt(-rw, 0.75), roadPt(rw, 0.75), roadPt(rw, 0.25), roadPt(-rw, 0.25), 0, 1, 0, u0, u0, u0, u0, accentCol, 0, roadIndices);
        pushQuad(roadPt(-rw, 0.95), roadPt(rw, 0.95), roadPt(rw, 0.75), roadPt(-rw, 0.75), 0, 1, 0, u0, u0, u0, u0, whitePaint, 0, roadIndices);
      }
    };

    const appearances = new Map();
    for (const { appearance = 'stop' } of stops) {
      const ak = roadObjectAtlasKey(appearance);
      if (ak && !appearances.has(ak)) appearances.set(ak, appearances.size);
    }

    for (let i = 0; i < usedClimbs.length; i++) {
      const climb = usedClimbs[i];
      const catRgb = hexToRgb01((climb.cat && climb.cat.bg) || '#f97316');

      const startPose = sampleRoadPose(route, climb.startDist);
      addGantryAt(startPose, catRgb, i * 2, false);

      const summitPose = sampleRoadPose(route, climb.endDist);
      addGantryAt(summitPose, [0.94, 0.27, 0.27], i * 2 + 1, true);
    }

    const groundAt = (wx, wz) => {
      if (typeof tiles?.tileAt === 'function' && typeof tiles.heightAt === 'function' && tiles.tileAt(wx, wz)) {
        const h = tiles.heightAt(wx, wz);
        if (Number.isFinite(h)) return h;
      }
      return undefined;
    };

    const pushLocalCylinder = (pose, cr, cf, y0, y1, rBot, rTop, segs, col, shadowSv = null, shadowSi = null) => {
      const bx = pose.x - anchorX, by = pose.y, bz = pose.z - anchorZ;
      const toW = (r, y, f) => [bx + pose.rx * r + pose.fx * f, by + y, bz + pose.rz * r + pose.fz * f];
      const dy = Math.max(1e-4, y1 - y0);
      const slopeN = (rBot - rTop) / dy;
      const step = (2 * Math.PI) / segs;
      for (let i = 0; i < segs; i++) {
        const a0 = i * step, a1 = (i + 1) * step, am = (a0 + a1) * 0.5;
        const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
        const cm = Math.cos(am), sm = Math.sin(am);
        const nLen = Math.hypot(cm, slopeN, sm) || 1;
        const nx = (pose.rx * cm + pose.fx * sm) / nLen;
        const ny = slopeN / nLen;
        const nz = (pose.rz * cm + pose.fz * sm) / nLen;
        const p0 = toW(cr + c0 * rTop, y1, cf + s0 * rTop);
        const p1 = toW(cr + c1 * rTop, y1, cf + s1 * rTop);
        const p2 = toW(cr + c1 * rBot, y0, cf + s1 * rBot);
        const p3 = toW(cr + c0 * rBot, y0, cf + s0 * rBot);
        pushQuad(p0, p1, p2, p3, nx, ny, nz, [0, 0], [0, 0], [0, 0], [0, 0], col, 0);
      }
      if (rTop > 0.002) {
        const cIdx = pushV(...toW(cr, y1, cf), 0, 1, 0, 0, 0, ...col, 0);
        for (let i = 0; i < segs; i++) {
          const a = i * step;
          pushV(...toW(cr + Math.cos(a) * rTop, y1, cf + Math.sin(a) * rTop), 0, 1, 0, 0, 0, ...col, 0);
          indices.push(cIdx, cIdx + 1 + i, cIdx + 1 + ((i + 1) % segs));
        }
      }
      if (rBot > 0.002) {
        const bIdx = pushV(...toW(cr, y0, cf), 0, -1, 0, 0, 0, ...col, 0);
        for (let i = 0; i < segs; i++) {
          const a = i * step;
          pushV(...toW(cr + Math.cos(a) * rBot, y0, cf + Math.sin(a) * rBot), 0, -1, 0, 0, 0, ...col, 0);
          indices.push(bIdx, bIdx + 1 + ((i + 1) % segs), bIdx + 1 + i);
        }
      }
      const emitStandalone = shadowSv === true;
      const sv = Array.isArray(shadowSv) ? shadowSv : (emitStandalone ? [] : null);
      const si = Array.isArray(shadowSi) ? shadowSi : (emitStandalone ? [] : null);
      if (sv && si) {
        const rm = Math.max(rBot, rTop);
        pushShadowHex(sv, si, [
          toW(cr - rm, y1, cf - rm), toW(cr + rm, y1, cf - rm), toW(cr + rm, y0, cf - rm), toW(cr - rm, y0, cf - rm),
          toW(cr - rm, y1, cf + rm), toW(cr + rm, y1, cf + rm), toW(cr + rm, y0, cf + rm), toW(cr - rm, y0, cf + rm),
        ], 0, 1, 0);
        if (emitStandalone) {
          shadowParts.push({ cx: pose.x, cy: pose.y + (y0 + y1) * 0.5, cz: pose.z, verts: new Float32Array(sv), indices: new Uint32Array(si) });
        }
      }
    };

    const pushLocalSlopeBox = (pose, r0, r1, y00, y10, y01, y11, f0, f1, col, sv = null, si = null) => {
      const bx = pose.x - anchorX, by = pose.y, bz = pose.z - anchorZ;
      const toW = (r, y, f) => [bx + pose.rx * r + pose.fx * f, by + y, bz + pose.rz * r + pose.fz * f];
      const u0 = [0, 0];
      const df = Math.max(1e-4, f1 - f0);
      const topSlope = (y10 - y11) / df;
      const tLen = Math.hypot(topSlope, 1);
      const topNx = (pose.fx * topSlope) / tLen, topNy = 1 / tLen, topNz = (pose.fz * topSlope) / tLen;
      pushQuad(toW(r0, y10, f0), toW(r1, y10, f0), toW(r1, y00, f0), toW(r0, y00, f0), -pose.fx, 0, -pose.fz, u0, u0, u0, u0, col, 0);
      pushQuad(toW(r1, y11, f1), toW(r0, y11, f1), toW(r0, y01, f1), toW(r1, y01, f1), pose.fx, 0, pose.fz, u0, u0, u0, u0, col, 0);
      pushQuad(toW(r0, y11, f1), toW(r0, y10, f0), toW(r0, y00, f0), toW(r0, y01, f1), -pose.rx, 0, -pose.rz, u0, u0, u0, u0, col, 0);
      pushQuad(toW(r1, y10, f0), toW(r1, y11, f1), toW(r1, y01, f1), toW(r1, y00, f0), pose.rx, 0, pose.rz, u0, u0, u0, u0, col, 0);
      pushQuad(toW(r0, y11, f1), toW(r1, y11, f1), toW(r1, y10, f0), toW(r0, y10, f0), topNx, topNy, topNz, u0, u0, u0, u0, col, 0);
      pushQuad(toW(r0, y00, f0), toW(r1, y00, f0), toW(r1, y01, f1), toW(r0, y01, f1), 0, -1, 0, u0, u0, u0, u0, col, 0);
      if (sv && si) {
        pushShadowHex(sv, si, [
          toW(r0, y10, f0), toW(r1, y10, f0), toW(r1, y00, f0), toW(r0, y00, f0),
          toW(r0, y11, f1), toW(r1, y11, f1), toW(r1, y01, f1), toW(r0, y01, f1),
        ], topNx, topNy, topNz);
      }
    };

    const pushLocalBeam = (pose, r0, y0, f0, r1, y1, f1, halfT, col, sv = null, si = null) => {
      const bx = pose.x - anchorX, by = pose.y, bz = pose.z - anchorZ;
      const toW = (r, y, f) => [bx + pose.rx * r + pose.fx * f, by + y, bz + pose.rz * r + pose.fz * f];
      const dr = r1 - r0, dy = y1 - y0, df = f1 - f0;
      const len = Math.hypot(dr, dy, df);
      if (len < 1e-4) return;
      const vr = dr / len, vy = dy / len, vf = df / len;
      let ar = 0, ay = 1, af = 0;
      if (Math.abs(vy) > 0.9) { ar = 0; ay = 0; af = 1; }
      let br = vy * af - vf * ay, by1 = vf * ar - vr * af, bf = vr * ay - vy * ar;
      const bl = Math.hypot(br, by1, bf) || 1;
      br /= bl; by1 /= bl; bf /= bl;
      const cr = vy * bf - vf * by1, cy = vf * br - vr * bf, cf = vr * by1 - vy * br;
      const offs = [
        [-br - cr, -by1 - cy, -bf - cf],
        [ br - cr,  by1 - cy,  bf - cf],
        [ br + cr,  by1 + cy,  bf + cf],
        [-br + cr, -by1 + cy, -bf + cf],
      ];
      const u0 = [0, 0];
      for (let i = 0; i < 4; i++) {
        const a = offs[i], b = offs[(i + 1) % 4];
        const nr = (a[0] + b[0]) * 0.5, ny = (a[1] + b[1]) * 0.5, nf = (a[2] + b[2]) * 0.5;
        const nl = Math.hypot(nr, ny, nf) || 1;
        const wx = (pose.rx * nr + pose.fx * nf) / nl, wy = ny / nl, wz = (pose.rz * nr + pose.fz * nf) / nl;
        // Swap (p1, p3) so outward-CCW pushQuad produces outward triangles matching (wx, wy, wz)
        const p0 = toW(r0 + a[0] * halfT, y0 + a[1] * halfT, f0 + a[2] * halfT);
        const p1 = toW(r0 + b[0] * halfT, y0 + b[1] * halfT, f0 + b[2] * halfT);
        const p2 = toW(r1 + b[0] * halfT, y1 + b[1] * halfT, f1 + b[2] * halfT);
        const p3 = toW(r1 + a[0] * halfT, y1 + a[1] * halfT, f1 + a[2] * halfT);
        pushQuad(p0, p1, p2, p3, wx, wy, wz, u0, u0, u0, u0, col, 0);
        if (sv && si) pushShadowQuad(sv, si, p0, p1, p2, p3, wx, wy, wz);
      }
      pushQuad(
        toW(r0 + offs[0][0] * halfT, y0 + offs[0][1] * halfT, f0 + offs[0][2] * halfT),
        toW(r0 + offs[3][0] * halfT, y0 + offs[3][1] * halfT, f0 + offs[3][2] * halfT),
        toW(r0 + offs[2][0] * halfT, y0 + offs[2][1] * halfT, f0 + offs[2][2] * halfT),
        toW(r0 + offs[1][0] * halfT, y0 + offs[1][1] * halfT, f0 + offs[1][2] * halfT),
        -pose.rx * vr - pose.fx * vf, -vy, -pose.rz * vr - pose.fz * vf, u0, u0, u0, u0, col, 0
      );
      pushQuad(
        toW(r1 + offs[3][0] * halfT, y1 + offs[3][1] * halfT, f1 + offs[3][2] * halfT),
        toW(r1 + offs[0][0] * halfT, y1 + offs[0][1] * halfT, f1 + offs[0][2] * halfT),
        toW(r1 + offs[1][0] * halfT, y1 + offs[1][1] * halfT, f1 + offs[1][2] * halfT),
        toW(r1 + offs[2][0] * halfT, y1 + offs[2][1] * halfT, f1 + offs[2][2] * halfT),
        pose.rx * vr + pose.fx * vf, vy, pose.rz * vr + pose.fz * vf, u0, u0, u0, u0, col, 0
      );
    };

    const pushSignPlate3d = (pose, cr, cy, fFront, scaleW, scaleH, outline, atlasKey, postClamp = true, sv = null, si = null) => {
      const cell = appearances.get(atlasKey);
      if (cell === undefined) return;
      const layer = Math.min(cell, Math.max(0, maxSignLayers - 1));
      const bx = pose.x - anchorX, by = pose.y, bz = pose.z - anchorZ;
      const toW = (r, y, f) => [bx + pose.rx * r + pose.fx * f, by + y, bz + pose.rz * r + pose.fz * f];
      const fBack = fFront + 0.036;
      const backCol = [0.64, 0.67, 0.70];
      const rimCol = [0.34, 0.37, 0.41];
      const white = [0.98, 0.98, 0.98];
      const texMode = -(1.0 + layer);
      const n = outline.length;

      // Textured front face (-F, outward CCW) + aluminum back face (+F, outward CCW)
      for (const [fPos, side, col, mode] of [[fFront, 1, white, texMode], [fBack, -1, backCol, 0]]) {
        const vertex = (r, h) => {
          const u = clamp((80 + r * 200) / 160, 0.5 / 256, 1 - 0.5 / 256);
          const v = clamp((80 - h * 200) / 160, 0.5 / 256, 1 - 0.5 / 256);
          return pushV(
            ...toW(cr + r * scaleW, cy + h * scaleH, fPos),
            -pose.fx * side, 0, -pose.fz * side,
            u, v,
            ...col, mode
          );
        };
        const center = vertex(0, 0);
        for (let i = 0; i < n; i++) {
          vertex(...outline[i]);
          if (side > 0) {
            indices.push(center, center + 1 + ((i + 1) % n), center + 1 + i);
          } else {
            indices.push(center, center + 1 + i, center + 1 + ((i + 1) % n));
          }
        }
      }

      // 3D extruded bevel rim connecting front & back (all outlines wind CW in (r, h), outward normal is (-dh, dr))
      for (let i = 0; i < n; i++) {
        const a = outline[i], b = outline[(i + 1) % n];
        const dr = (b[0] - a[0]) * scaleW, dh = (b[1] - a[1]) * scaleH;
        const el = Math.hypot(dr, dh) || 1;
        const nr = -dh / el, ny = dr / el;
        const wx = pose.rx * nr, wz = pose.rz * nr;
        pushQuad(
          toW(cr + a[0] * scaleW, cy + a[1] * scaleH, fBack),
          toW(cr + b[0] * scaleW, cy + b[1] * scaleH, fBack),
          toW(cr + b[0] * scaleW, cy + b[1] * scaleH, fFront),
          toW(cr + a[0] * scaleW, cy + a[1] * scaleH, fFront),
          wx, ny, wz, [0, 0], [0, 0], [0, 0], [0, 0], rimCol, 0
        );
      }

      if (sv && si) {
        const fMid = (fFront + fBack) * 0.5;
        const maxPoly = 10;
        const m = n > maxPoly ? maxPoly : n;
        const pts = [];
        for (let k = 0; k < m; k++) {
          const p = outline[n > maxPoly ? Math.floor((k * n) / maxPoly) : k];
          pts.push(toW(cr + p[0] * scaleW, cy + p[1] * scaleH, fMid));
        }
        pushShadowPoly(sv, si, pts, -pose.fx, 0, -pose.fz);
      }

      if (postClamp) {
        pushLocalBox(pose, cr - 0.048, cr + 0.048, cy - 0.06, cy + 0.06, fBack + 0.001, 0.038, [0.22, 0.25, 0.28]);
      }
    };

    const steel = [0.58, 0.61, 0.65];
    const darkSteel = [0.22, 0.24, 0.28];
    const concrete = [0.64, 0.64, 0.62];
    const euRed = [0.78, 0.10, 0.12];
    const euWhite = [0.95, 0.96, 0.97];
    const euYellow = [0.92, 0.72, 0.12];
    const euOrange = [0.91, 0.36, 0.08];
    const euBlue = [0.08, 0.30, 0.60];

    for (const { x, y, z, bearing: rawBearing, hasDirection = false, appearance = 'stop' } of stops) {
      const rawApp = String(appearance || 'stop').trim();
      const spec = classifyRoadObject(rawApp);
      let bearing = Number.isFinite(rawBearing) ? rawBearing : 0;
      const hasExplicitBearing = hasDirection === true || (Number.isFinite(rawBearing) && rawBearing !== 0);
      const isPreOriented = rawApp === 'stop' || rawApp === 'yield' || rawApp === 'signal' || /^speed:/.test(rawApp);
      if (!hasExplicitBearing && orientPts && (rawBearing == null || !isPreOriented)) {
        const seg = nearestRouteSegment(orientPts, x, z);
        if (seg && seg.d2 <= 85 * 85) {
          if (spec.kind === 'street_lamp') {
            const dx = seg.cx - x, dz = seg.cz - z;
            if (dx * dx + dz * dz > 0.04) bearing = Math.atan2(dx, -dz) * 180 / Math.PI;
          } else if (spec.kind === 'sign' || spec.kind === 'signal' || spec.kind === 'bus_stop' ||
                     spec.kind === 'rail_crossing' || spec.kind === 'speed_camera' ||
                     spec.kind === 'information' || spec.kind === 'viewpoint') {
            bearing = Math.atan2(-seg.tx, seg.tz) * 180 / Math.PI;
          }
        }
      }
      const angle = bearing * Math.PI / 180;
      const nx = Math.sin(angle), nz = -Math.cos(angle);
      const pose = { x, y, z, fx: -nx, fz: -nz, rx: nz, rz: -nx };
      const sv = [];
      const si = [];
      let shadowCy = pose.y + 1.5;

      if (spec.kind === 'bench') {
        const metal = [0.20, 0.23, 0.24];
        const wood = [0.47, 0.28, 0.15];
        const ends = [-0.62, 0.62];
        const legs = [
          { front: -0.20, back: -0.13, top: 0.46 },
          { front: 0.16, back: 0.23, top: 0.86 },
        ];
        const ground = ends.flatMap(end => legs.map(({ front, back }) => {
          const depth = (front + back) / 2;
          return groundAt(x + pose.rx * end + pose.fx * depth, z + pose.rz * end + pose.fz * depth);
        }));
        const grounded = ground.every(Number.isFinite);
        if (grounded) pose.y = Math.max(...ground);
        shadowCy = pose.y + 0.5;
        let foot = 0;
        for (const end of ends) {
          for (const { front, back, top } of legs) {
            const bottom = grounded ? ground[foot] - pose.y - 0.03 : -0.10;
            pushLocalBox(pose, end - 0.035, end + 0.035, bottom, top, front, back, metal, sv, si, true);
            foot++;
          }
          pushLocalBox(pose, end - 0.045, end + 0.045, 0.39, 0.44, -0.20, 0.23, metal);
        }
        for (const front of [-0.24, -0.12, 0, 0.12]) {
          pushLocalBox(pose, -0.85, 0.85, 0.44, 0.48, front, front + 0.105, wood);
        }
        pushShadowHex(sv, si, [
          [pose.x - anchorX + pose.rx * -0.85 + pose.fx * -0.24, pose.y + 0.48, pose.z - anchorZ + pose.rz * -0.85 + pose.fz * -0.24],
          [pose.x - anchorX + pose.rx *  0.85 + pose.fx * -0.24, pose.y + 0.48, pose.z - anchorZ + pose.rz *  0.85 + pose.fz * -0.24],
          [pose.x - anchorX + pose.rx *  0.85 + pose.fx * -0.24, pose.y + 0.44, pose.z - anchorZ + pose.rz *  0.85 + pose.fz * -0.24],
          [pose.x - anchorX + pose.rx * -0.85 + pose.fx * -0.24, pose.y + 0.44, pose.z - anchorZ + pose.rz * -0.85 + pose.fz * -0.24],
          [pose.x - anchorX + pose.rx * -0.85 + pose.fx *  0.225, pose.y + 0.48, pose.z - anchorZ + pose.rz * -0.85 + pose.fz *  0.225],
          [pose.x - anchorX + pose.rx *  0.85 + pose.fx *  0.225, pose.y + 0.48, pose.z - anchorZ + pose.rz *  0.85 + pose.fz *  0.225],
          [pose.x - anchorX + pose.rx *  0.85 + pose.fx *  0.225, pose.y + 0.44, pose.z - anchorZ + pose.rz *  0.85 + pose.fz *  0.225],
          [pose.x - anchorX + pose.rx * -0.85 + pose.fx *  0.225, pose.y + 0.44, pose.z - anchorZ + pose.rz * -0.85 + pose.fz *  0.225],
        ], 0, 1, 0);
        for (const bottom of [0.61, 0.75]) {
          pushLocalBox(pose, -0.85, 0.85, bottom, bottom + 0.12, 0.125, 0.16, wood, sv, si, true);
        }
      } else if (spec.kind === 'signal') {
        const h = 3.6;
        shadowCy = pose.y + h * 0.55;
        pushLocalCylinder(pose, 0, 0, -0.35, 0.18, 0.11, 0.09, 8, darkSteel);
        pushLocalCylinder(pose, 0, 0, -0.30, h + 0.35, 0.05, 0.045, 10, darkSteel, sv, si);
        pushLocalCylinder(pose, 0, 0, h + 0.34, h + 0.39, 0.06, 0.04, 8, darkSteel);
        // Contrast backing & dark signal housing (clean non-overlapping f ranges)
        pushLocalBox(pose, -0.22, 0.22, h - 0.56, h + 0.56, -0.035, -0.005, euWhite, sv, si, true);
        pushLocalBox(pose, -0.18, 0.18, h - 0.52, h + 0.52, -0.17, -0.035, [0.13, 0.14, 0.16], sv, si, true);
        // 3 lenses 2.5cm proud of housing + 3D angled visor hoods
        for (const [ly, lCol] of [[h + 0.31, [0.92, 0.18, 0.16]], [h, [0.95, 0.62, 0.10]], [h - 0.31, [0.16, 0.82, 0.36]]]) {
          // Front circular lens disc facing -f
          const bx = pose.x - anchorX, by = pose.y, bz = pose.z - anchorZ;
          const toW = (r, yr, f) => [bx + pose.rx * r + pose.fx * f, by + yr, bz + pose.rz * r + pose.fz * f];
          const cIdx = pushV(...toW(0, ly, -0.195), -pose.fx, 0, -pose.fz, 0, 0, ...lCol, 0);
          for (let k = 0; k < 14; k++) {
            const a = (k / 14) * Math.PI * 2;
            pushV(...toW(Math.cos(a) * 0.105, ly + Math.sin(a) * 0.105, -0.195), -pose.fx, 0, -pose.fz, 0, 0, ...lCol, 0);
            indices.push(cIdx, cIdx + 1 + k, cIdx + 1 + ((k + 1) % 14));
          }
          // Visor hood (top + side cheeks clear of housing front -0.17)
          pushLocalSlopeBox(pose, -0.13, 0.13, ly + 0.07, ly + 0.10, ly + 0.12, ly + 0.15, -0.32, -0.17, [0.11, 0.12, 0.14]);
          pushLocalBox(pose, -0.13, -0.105, ly - 0.02, ly + 0.13, -0.30, -0.17, [0.11, 0.12, 0.14]);
          pushLocalBox(pose,  0.105, 0.13, ly - 0.02, ly + 0.13, -0.30, -0.17, [0.11, 0.12, 0.14]);
        }
      } else if (spec.kind === 'street_lamp') {
        shadowCy = pose.y + 3.0;
        pushLocalCylinder(pose, 0, 0, -0.35, 0.65, 0.12, 0.095, 10, darkSteel);
        pushLocalCylinder(pose, 0, 0, 0.65, 5.4, 0.085, 0.05, 10, darkSteel, sv, si);
        // Outreach swan-neck arm + luminaire head + glowing lens (2.5cm proud below head)
        pushLocalBeam(pose, 0, 5.25, 0, 0, 5.95, -0.58, 0.042, darkSteel, sv, si);
        pushLocalBeam(pose, 0, 5.95, -0.58, 0, 6.08, -1.22, 0.038, darkSteel, sv, si);
        pushLocalSlopeBox(pose, -0.14, 0.14, 5.98, 6.13, 6.02, 6.15, -1.72, -1.16, darkSteel, sv, si);
        pushLocalBox(pose, -0.10, 0.10, 5.955, 5.982, -1.64, -1.24, [1.0, 0.95, 0.78]);
      } else if (spec.kind === 'bus_stop') {
        shadowCy = pose.y + 1.4;
        pushLocalCylinder(pose, 0, 0, -0.35, 0.14, 0.10, 0.085, 8, darkSteel);
        pushLocalCylinder(pose, 0, 0, -0.30, 2.72, 0.036, 0.036, 10, steel, sv, si);
        pushLocalCylinder(pose, 0, 0, 2.71, 2.74, 0.042, 0.03, 8, darkSteel);
        // Timetable display cabinet clamped mid-pole (clean 2.2-2.5cm layer separation)
        pushLocalBox(pose, -0.20, 0.20, 1.18, 1.76, -0.08, 0.02, darkSteel, sv, si, true);
        pushLocalBox(pose, -0.17, 0.17, 1.22, 1.72, -0.105, -0.078, euWhite);
        pushLocalBox(pose, -0.14, 0.14, 1.62, 1.69, -0.125, -0.102, euBlue);
        pushSignPlate3d(pose, 0, 2.45, -0.084, 0.85, 0.85, roadSignOutline('square'), spec.atlasKey, true, sv, si);
      } else if (spec.kind === 'shelter') {
        shadowCy = pose.y + 1.2;
        const w = 1.25, fFront = -0.58, fBack = 0.62;
        const corners = [[-w, fFront], [w, fFront], [-w, fBack], [w, fBack]];
        for (const [cr, cf] of corners) {
          const gy = groundAt(x + pose.rx * cr + pose.fx * cf, z + pose.rz * cr + pose.fz * cf);
          const bot = gy !== undefined ? gy - pose.y - 0.25 : -0.35;
          pushLocalCylinder(pose, cr, cf, bot, 2.28, 0.045, 0.045, 8, darkSteel, sv, si);
        }
        // Rear & side glass panels with frames
        const glass = [0.48, 0.60, 0.68];
        pushLocalBox(pose, -w + 0.04, w - 0.04, 0.18, 2.15, fBack - 0.015, fBack + 0.015, glass, sv, si, true);
        pushLocalBox(pose, -0.03, 0.03, 0.15, 2.22, fBack - 0.03, fBack + 0.03, darkSteel);
        pushLocalBox(pose, -w - 0.015, -w + 0.015, 0.18, 2.15, fFront + 0.08, fBack - 0.04, glass, sv, si, true);
        pushLocalBox(pose, w - 0.015, w + 0.015, 0.18, 2.15, fFront + 0.08, fBack - 0.04, glass, sv, si, true);
        // Sloped canopy roof + non-overlapping ceiling soffit underneath
        pushLocalSlopeBox(pose, -w - 0.18, w + 0.18, 2.26, 2.38, 2.16, 2.26, fFront - 0.22, fBack + 0.14, darkSteel, sv, si);
        pushLocalSlopeBox(pose, -w - 0.14, w + 0.14, 2.21, 2.24, 2.11, 2.14, fFront - 0.18, fBack + 0.10, [0.76, 0.79, 0.82]);
        // Inner passenger bench
        pushLocalBox(pose, -0.88, 0.88, 0.44, 0.49, 0.18, 0.48, [0.47, 0.28, 0.15], sv, si, true);
        pushLocalBox(pose, -0.72, -0.64, -0.15, 0.44, 0.26, 0.42, darkSteel);
        pushLocalBox(pose, 0.64, 0.72, -0.15, 0.44, 0.26, 0.42, darkSteel);
        if (spec.isBus && spec.atlasKey) {
          pushLocalCylinder(pose, w + 0.35, fFront, -0.30, 2.65, 0.035, 0.035, 8, steel, sv, si);
          pushSignPlate3d(pose, w + 0.35, 2.42, fFront - 0.082, 0.80, 0.80, roadSignOutline('square'), spec.atlasKey, true, sv, si);
        }
      } else if (spec.kind === 'rail_crossing') {
        shadowCy = pose.y + 1.4;
        // Red & white striped post + 3D St. Andrew's Cross (Andreaskreuz)
        for (let s = 0; s < 5; s++) {
          const sy0 = s === 0 ? -0.35 : s * 0.50;
          const sy1 = (s + 1) * 0.50;
          pushLocalCylinder(pose, 0, 0, sy0, sy1, 0.042, 0.042, 10, s % 2 === 0 ? euRed : euWhite);
        }
        pushShadowHex(sv, si, [
          [pose.x - anchorX + pose.rx * -0.042 + pose.fx * -0.042, pose.y + 2.50, pose.z - anchorZ + pose.rz * -0.042 + pose.fz * -0.042],
          [pose.x - anchorX + pose.rx *  0.042 + pose.fx * -0.042, pose.y + 2.50, pose.z - anchorZ + pose.rz *  0.042 + pose.fz * -0.042],
          [pose.x - anchorX + pose.rx *  0.042 + pose.fx * -0.042, pose.y - 0.35, pose.z - anchorZ + pose.rz *  0.042 + pose.fz * -0.042],
          [pose.x - anchorX + pose.rx * -0.042 + pose.fx * -0.042, pose.y - 0.35, pose.z - anchorZ + pose.rz * -0.042 + pose.fz * -0.042],
          [pose.x - anchorX + pose.rx * -0.042 + pose.fx *  0.042, pose.y + 2.50, pose.z - anchorZ + pose.rz * -0.042 + pose.fz *  0.042],
          [pose.x - anchorX + pose.rx *  0.042 + pose.fx *  0.042, pose.y + 2.50, pose.z - anchorZ + pose.rz *  0.042 + pose.fz *  0.042],
          [pose.x - anchorX + pose.rx *  0.042 + pose.fx *  0.042, pose.y - 0.35, pose.z - anchorZ + pose.rz *  0.042 + pose.fz *  0.042],
          [pose.x - anchorX + pose.rx * -0.042 + pose.fx *  0.042, pose.y - 0.35, pose.z - anchorZ + pose.rz * -0.042 + pose.fz *  0.042],
        ], 0, 1, 0);
        // Two crossed diagonal blades (slightly staggered in f so blades don't Z-fight at center)
        for (const signR of [1, -1]) {
          const cf = signR > 0 ? -0.065 : -0.085;
          pushLocalBeam(pose, -0.44 * signR, 2.10, cf, -0.26 * signR, 2.22, cf, 0.055, euRed);
          pushLocalBeam(pose, -0.26 * signR, 2.22, cf,  0.26 * signR, 2.52, cf, 0.055, euWhite);
          pushLocalBeam(pose,  0.26 * signR, 2.52, cf,  0.44 * signR, 2.64, cf, 0.055, euRed);
          const bx = pose.x - anchorX, by = pose.y, bz = pose.z - anchorZ;
          const toW = (r, yr, f) => [bx + pose.rx * r + pose.fx * f, by + yr, bz + pose.rz * r + pose.fz * f];
          pushShadowQuad(sv, si,
            toW(-0.44 * signR, 2.16, cf), toW(0.44 * signR, 2.70, cf),
            toW(0.44 * signR, 2.58, cf), toW(-0.44 * signR, 2.04, cf),
            -pose.fx, 0, -pose.fz
          );
        }
      } else if (spec.kind === 'height_restrictor') {
        shadowCy = pose.y + 1.4;
        const hs = 1.65, topH = 2.45;
        for (const sr of [-hs, hs]) {
          const gy = groundAt(x + pose.rx * sr, z + pose.rz * sr);
          const bot = gy !== undefined ? gy - pose.y - 0.25 : -0.35;
          pushLocalBox(pose, sr - 0.08, sr + 0.08, bot, topH + 0.18, -0.08, 0.08, euYellow, sv, si, true);
          pushLocalBox(pose, sr - 0.10, sr + 0.10, 0.15, 0.45, -0.10, 0.10, darkSteel);
          pushLocalBox(pose, sr - 0.10, sr + 0.10, 0.75, 1.05, -0.10, 0.10, darkSteel);
        }
        // Striped overhead crossbar
        const segs = 10, segW = (hs * 2) / segs;
        for (let i = 0; i < segs; i++) {
          pushLocalBox(pose, -hs + i * segW, -hs + (i + 1) * segW, topH - 0.10, topH + 0.10, -0.07, 0.07, i % 2 === 0 ? euRed : euWhite);
        }
        pushShadowHex(sv, si, [
          [pose.x - anchorX + pose.rx * -hs + pose.fx * -0.07, pose.y + topH + 0.10, pose.z - anchorZ + pose.rz * -hs + pose.fz * -0.07],
          [pose.x - anchorX + pose.rx *  hs + pose.fx * -0.07, pose.y + topH + 0.10, pose.z - anchorZ + pose.rz *  hs + pose.fz * -0.07],
          [pose.x - anchorX + pose.rx *  hs + pose.fx * -0.07, pose.y + topH - 0.10, pose.z - anchorZ + pose.rz *  hs + pose.fz * -0.07],
          [pose.x - anchorX + pose.rx * -hs + pose.fx * -0.07, pose.y + topH - 0.10, pose.z - anchorZ + pose.rz * -hs + pose.fz * -0.07],
          [pose.x - anchorX + pose.rx * -hs + pose.fx *  0.07, pose.y + topH + 0.10, pose.z - anchorZ + pose.rz * -hs + pose.fz *  0.07],
          [pose.x - anchorX + pose.rx *  hs + pose.fx *  0.07, pose.y + topH + 0.10, pose.z - anchorZ + pose.rz *  hs + pose.fz *  0.07],
          [pose.x - anchorX + pose.rx *  hs + pose.fx *  0.07, pose.y + topH - 0.10, pose.z - anchorZ + pose.rz *  hs + pose.fz *  0.07],
          [pose.x - anchorX + pose.rx * -hs + pose.fx *  0.07, pose.y + topH - 0.10, pose.z - anchorZ + pose.rz * -hs + pose.fz *  0.07],
        ], 0, 1, 0);
        if (spec.atlasKey) {
          pushSignPlate3d(pose, 0, topH, -0.122, 0.82, 0.82, roadSignOutline('circle'), spec.atlasKey, false, sv, si);
        }
      } else if (spec.kind === 'barrier') {
        shadowCy = pose.y + 0.6;
        if (spec.variant === 'gate') {
          const halfW = 1.45;
          const gyL = groundAt(x - pose.rx * halfW, z - pose.rz * halfW);
          const gyR = groundAt(x + pose.rx * halfW, z + pose.rz * halfW);
          pushLocalCylinder(pose, -halfW, 0, (gyL !== undefined ? gyL - pose.y - 0.25 : -0.35), 1.15, 0.06, 0.06, 8, darkSteel, sv, si);
          pushLocalCylinder(pose,  halfW, 0, (gyR !== undefined ? gyR - pose.y - 0.25 : -0.35), 1.08, 0.05, 0.05, 8, darkSteel, sv, si);
          const segs = 8, sw = (halfW * 2) / segs;
          for (let i = 0; i < segs; i++) {
            const col = i % 2 === 0 ? euRed : euWhite;
            pushLocalBox(pose, -halfW + i * sw, -halfW + (i + 1) * sw, 0.90, 1.02, -0.03, 0.03, col);
            pushLocalBox(pose, -halfW + i * sw, -halfW + (i + 1) * sw, 0.42, 0.50, -0.025, 0.025, col);
          }
          const bx = pose.x - anchorX, by = pose.y, bz = pose.z - anchorZ;
          const toW = (r, yr, f) => [bx + pose.rx * r + pose.fx * f, by + yr, bz + pose.rz * r + pose.fz * f];
          pushShadowHex(sv, si, [
            toW(-halfW, 1.02, -0.03), toW(halfW, 1.02, -0.03), toW(halfW, 0.90, -0.03), toW(-halfW, 0.90, -0.03),
            toW(-halfW, 1.02,  0.03), toW(halfW, 1.02,  0.03), toW(halfW, 0.90,  0.03), toW(-halfW, 0.90,  0.03),
          ], 0, 1, 0);
          pushShadowHex(sv, si, [
            toW(-halfW, 0.50, -0.025), toW(halfW, 0.50, -0.025), toW(halfW, 0.42, -0.025), toW(-halfW, 0.42, -0.025),
            toW(-halfW, 0.50,  0.025), toW(halfW, 0.50,  0.025), toW(halfW, 0.42,  0.025), toW(-halfW, 0.42,  0.025),
          ], 0, 1, 0);
          pushLocalBeam(pose, -halfW, 0.22, 0, halfW * 0.45, 0.94, 0, 0.026, steel);
          pushLocalBox(pose, halfW - 0.08, halfW + 0.08, 0.45, 0.95, -0.04, 0.04, euYellow);
        } else if (spec.variant === 'wall') {
          const w = 1.45;
          const stone = [0.54, 0.53, 0.49];
          const stoneDark = [0.43, 0.42, 0.39];
          const gyL = groundAt(x - pose.rx * w, z - pose.rz * w);
          const gyR = groundAt(x + pose.rx * w, z + pose.rz * w);
          const bot = Math.min(gyL !== undefined ? gyL - pose.y : 0, gyR !== undefined ? gyR - pose.y : 0) - 0.25;
          pushLocalSlopeBox(pose, -w, w, bot, 0.96, bot, 0.96, -0.22, 0.22, stone, sv, si);
          for (let i = -3; i <= 3; i++) {
            pushLocalBox(pose, i * 0.40 - 0.18, i * 0.40 + 0.18, 0.96, 1.09, -0.24, 0.24, i % 2 === 0 ? stoneDark : stone);
          }
        } else if (spec.variant === 'fence') {
          const wood = [0.46, 0.31, 0.18];
          const postRs = [-1.35, 0, 1.35];
          for (const pr of postRs) {
            const gy = groundAt(x + pose.rx * pr, z + pose.rz * pr);
            const bot = gy !== undefined ? gy - pose.y - 0.25 : -0.35;
            pushLocalBox(pose, pr - 0.06, pr + 0.06, bot, 1.10, -0.06, 0.06, wood, sv, si, true);
          }
          pushLocalBox(pose, -1.42, 1.42, 0.86, 0.97, -0.03, 0.03, wood, sv, si, true);
          pushLocalBox(pose, -1.42, 1.42, 0.46, 0.57, -0.03, 0.03, wood, sv, si, true);
        } else if (spec.variant === 'hedge') {
          pushLocalBox(pose, -1.40, 1.40, -0.25, 1.05, -0.34, 0.34, [0.16, 0.34, 0.14], sv, si, true);
          pushLocalBox(pose, -1.32, 1.32, 0.95, 1.22, -0.28, 0.28, [0.20, 0.40, 0.17], sv, si, true);
        } else if (spec.variant === 'cycle_barrier') {
          for (const [rOff, fOff] of [[-0.35, -0.35], [0.35, 0.35]]) {
            pushLocalCylinder(pose, rOff - 0.65, fOff, -0.25, 0.95, 0.03, 0.03, 8, steel, sv, si);
            pushLocalCylinder(pose, rOff + 0.65, fOff, -0.25, 0.95, 0.03, 0.03, 8, steel, sv, si);
            pushLocalBeam(pose, rOff - 0.65, 0.95, fOff, rOff + 0.65, 0.95, fOff, 0.03, steel, sv, si);
            pushLocalBeam(pose, rOff - 0.65, 0.52, fOff, rOff + 0.65, 0.52, fOff, 0.022, steel);
          }
        } else if (spec.variant === 'block') {
          pushLocalBox(pose, -0.65, 0.65, -0.15, 0.24, -0.28, 0.28, concrete, sv, si, true);
          pushLocalSlopeBox(pose, -0.65, 0.65, 0.24, 0.72, 0.24, 0.72, -0.20, 0.20, concrete, sv, si);
          pushLocalBox(pose, -0.12, 0.12, 0.72, 0.78, -0.10, 0.10, euYellow);
        } else {
          // EU Bollard
          pushLocalCylinder(pose, 0, 0, -0.25, 0.85, 0.075, 0.072, 12, darkSteel, sv, si);
          pushLocalCylinder(pose, 0, 0, 0.56, 0.66, 0.078, 0.078, 12, euRed);
          pushLocalCylinder(pose, 0, 0, 0.68, 0.77, 0.078, 0.078, 12, euWhite);
          pushLocalCylinder(pose, 0, 0, 0.85, 0.89, 0.072, 0.02, 12, darkSteel);
        }
      } else if (spec.kind === 'traffic_calming') {
        shadowCy = pose.y + 0.2;
        if (spec.variant === 'rumble_strip') {
          for (const rf of [-0.42, -0.14, 0.14, 0.42]) {
            pushLocalBox(pose, -1.15, 1.15, -0.04, 0.045, rf - 0.07, rf + 0.07, euYellow);
          }
        } else if (spec.variant === 'island') {
          pushLocalBox(pose, -0.45, 0.45, -0.10, 0.14, -0.95, 0.95, concrete);
          pushLocalCylinder(pose, 0, 0, 0.14, 0.92, 0.08, 0.07, 10, euBlue, sv, si);
          pushLocalCylinder(pose, 0, 0, 0.74, 0.88, 0.085, 0.085, 10, euWhite);
        } else {
          // Speed hump / cushion
          pushLocalSlopeBox(pose, -1.15, 1.15, -0.06, 0.09, -0.06, 0.09, -0.52, 0.52, [0.18, 0.19, 0.21]);
          for (const rMark of [-0.72, -0.24, 0.24, 0.72]) {
            pushLocalBox(pose, rMark - 0.10, rMark + 0.10, 0.07, 0.115, -0.28, 0.28, euYellow);
          }
        }
      } else if (spec.kind === 'waste_basket') {
        shadowCy = pose.y + 0.6;
        pushLocalCylinder(pose, 0, 0, -0.25, 0.92, 0.035, 0.035, 8, darkSteel);
        pushLocalCylinder(pose, 0, 0, 0.30, 0.88, 0.20, 0.21, 12, [0.12, 0.36, 0.22], sv, si);
        pushLocalCylinder(pose, 0, 0, 0.98, 1.14, 0.22, 0.12, 12, darkSteel, sv, si);
        pushLocalBox(pose, -0.06, 0.06, 0.86, 1.00, 0.15, 0.20, darkSteel);
      } else if (spec.kind === 'drinking_water') {
        shadowCy = pose.y + 0.6;
        pushLocalCylinder(pose, 0, 0, -0.25, 0.12, 0.20, 0.18, 10, concrete);
        pushLocalCylinder(pose, 0, 0, 0.12, 0.94, 0.11, 0.09, 10, [0.12, 0.32, 0.22], sv, si);
        pushLocalCylinder(pose, 0, -0.18, 0.62, 0.72, 0.10, 0.16, 10, [0.16, 0.38, 0.26], sv, si);
        pushLocalBox(pose, -0.025, 0.025, 0.76, 0.82, -0.18, -0.05, [0.80, 0.64, 0.24]);
        pushLocalCylinder(pose, 0, 0, 0.94, 1.04, 0.10, 0.02, 10, [0.12, 0.32, 0.22]);
      } else if (spec.kind === 'bicycle_parking') {
        shadowCy = pose.y + 1.0;
        for (const hr of [-0.72, 0, 0.72]) {
          pushLocalCylinder(pose, hr, -0.34, -0.25, 0.78, 0.025, 0.025, 8, steel, sv, si);
          pushLocalCylinder(pose, hr,  0.34, -0.25, 0.78, 0.025, 0.025, 8, steel, sv, si);
          pushLocalBeam(pose, hr, 0.78, -0.34, hr, 0.78, 0.34, 0.025, steel, sv, si);
        }
        pushLocalCylinder(pose, 1.08, 0, -0.25, 2.25, 0.032, 0.032, 8, steel, sv, si);
        pushSignPlate3d(pose, 1.08, 2.02, -0.080, 0.78, 0.78, roadSignOutline('square'), spec.atlasKey, true, sv, si);
      } else if (spec.kind === 'telephone') {
        shadowCy = pose.y + 1.1;
        const bodyCol = spec.variant === 'sos' ? euOrange : [0.22, 0.44, 0.72];
        pushLocalBox(pose, -0.22, 0.22, -0.25, 0.95, -0.16, 0.16, darkSteel, sv, si, true);
        pushLocalBox(pose, -0.26, 0.26, 0.95, 2.02, -0.22, 0.22, bodyCol, sv, si, true);
        pushLocalBox(pose, -0.18, 0.18, 1.15, 1.72, -0.245, -0.215, darkSteel);
        pushLocalBox(pose, -0.28, 0.28, 2.02, 2.14, -0.26, 0.24, euWhite, sv, si, true);
      } else if (spec.kind === 'hydrant') {
        shadowCy = pose.y + 0.5;
        pushLocalCylinder(pose, 0, 0, -0.20, 0.06, 0.14, 0.14, 10, darkSteel);
        pushLocalCylinder(pose, 0, 0, 0.06, 0.76, 0.10, 0.095, 12, euRed, sv, si);
        pushLocalCylinder(pose, 0, 0, 0.76, 0.85, 0.11, 0.04, 12, euRed);
        pushLocalBox(pose, -0.16, 0.16, 0.48, 0.58, -0.045, 0.045, steel);
        pushLocalBox(pose, -0.045, 0.045, 0.48, 0.58, -0.16, -0.05, steel);
      } else if (spec.kind === 'emergency_box') {
        shadowCy = pose.y + 1.0;
        pushLocalCylinder(pose, 0, 0, -0.25, 1.55, 0.036, 0.036, 8, steel, sv, si);
        pushLocalBox(pose, -0.22, 0.22, 1.15, 1.62, -0.12, 0.06, [0.10, 0.62, 0.28], sv, si, true);
        // Non-overlapping 3-piece white cross, 2.5cm proud of green housing
        pushLocalBox(pose, -0.10, 0.10, 1.35, 1.41, -0.145, -0.118, euWhite);
        pushLocalBox(pose, -0.03, 0.03, 1.41, 1.48, -0.145, -0.118, euWhite);
        pushLocalBox(pose, -0.03, 0.03, 1.28, 1.35, -0.145, -0.118, euWhite);
      } else if (spec.kind === 'milestone') {
        shadowCy = pose.y + 0.5;
        pushLocalBox(pose, -0.18, 0.18, -0.20, 0.72, -0.10, 0.10, euWhite, sv, si, true);
        pushLocalBox(pose, -0.18, 0.18, 0.72, 0.94, -0.10, 0.10, euRed, sv, si, true);
        pushLocalBox(pose, -0.14, 0.14, 0.42, 0.56, -0.122, -0.098, darkSteel);
      } else if (spec.kind === 'speed_camera') {
        shadowCy = pose.y + 1.8;
        pushLocalCylinder(pose, 0, 0, -0.35, 3.05, 0.065, 0.055, 10, steel, sv, si);
        pushLocalBox(pose, -0.22, 0.22, 2.75, 3.36, -0.18, 0.18, euYellow, sv, si, true);
        pushLocalBox(pose, -0.24, 0.24, 3.36, 3.43, -0.25, 0.19, darkSteel, sv, si, true);
        pushLocalBox(pose, -0.09, 0.09, 3.10, 3.24, -0.208, -0.178, darkSteel);
        pushLocalBox(pose, -0.08, 0.08, 2.86, 3.00, -0.208, -0.178, [0.95, 0.90, 0.65]);
      } else if (spec.kind === 'information') {
        shadowCy = pose.y + 1.2;
        const w = 0.58;
        const wood = [0.42, 0.27, 0.15];
        for (const pr of [-w, w]) {
          const gy = groundAt(x + pose.rx * pr, z + pose.rz * pr);
          pushLocalBox(pose, pr - 0.055, pr + 0.055, gy !== undefined ? gy - pose.y - 0.25 : -0.35, 2.08, -0.055, 0.055, wood, sv, si, true);
        }
        pushLocalSlopeBox(pose, -w - 0.14, w + 0.14, 2.08, 2.20, 2.04, 2.14, -0.22, 0.22, wood, sv, si);
        pushLocalBox(pose, -w + 0.04, w - 0.04, 1.05, 1.95, -0.03, 0.03, wood, sv, si, true);
        pushSignPlate3d(pose, 0, 1.50, -0.078, 1.40, 1.40, roadSignOutline('route'), spec.atlasKey, false, sv, si);
      } else if (spec.kind === 'viewpoint') {
        shadowCy = pose.y + 1.0;
        pushLocalBox(pose, -0.32, 0.32, -0.25, 0.96, -0.22, 0.22, concrete, sv, si, true);
        pushLocalSlopeBox(pose, -0.36, 0.36, 0.96, 1.04, 1.06, 1.14, -0.26, 0.26, [0.46, 0.34, 0.20], sv, si);
        pushLocalCylinder(pose, 0.56, 0, -0.25, 2.15, 0.032, 0.032, 8, steel, sv, si);
        pushSignPlate3d(pose, 0.56, 1.92, -0.080, 0.98, 0.98, roadSignOutline('route'), spec.atlasKey, true, sv, si);
      } else {
        // Default / EU Road Sign on single or twin tubular steel posts
        const signH = 2.38;
        shadowCy = pose.y + 1.4;
        const outline = roadSignOutline(spec.shape);
        if (spec.twinPost) {
          for (const pr of [-0.34, 0.34]) {
            const gy = groundAt(x + pose.rx * pr, z + pose.rz * pr);
            pushLocalCylinder(pose, pr, 0, gy !== undefined ? gy - pose.y - 0.25 : -0.35, signH + 0.12, 0.032, 0.032, 8, steel, sv, si);
            pushLocalCylinder(pose, pr, 0, signH + 0.11, signH + 0.135, 0.038, 0.025, 8, darkSteel);
          }
          pushLocalBox(pose, -0.36, 0.36, signH - 0.12, signH - 0.08, -0.035, 0.032, darkSteel);
          pushLocalBox(pose, -0.36, 0.36, signH + 0.08, signH + 0.12, -0.035, 0.032, darkSteel);
          pushSignPlate3d(pose, 0, signH, -0.082, spec.scaleW, spec.scaleH, outline, spec.atlasKey, false, sv, si);
        } else {
          const postTop = spec.beacon ? signH + 0.62 : signH + 0.18;
          pushLocalCylinder(pose, 0, 0, -0.35, postTop, 0.034, 0.034, 10, steel, sv, si);
          pushLocalCylinder(pose, 0, 0, postTop - 0.01, postTop + 0.02, 0.04, 0.028, 8, darkSteel);
          if (spec.beacon) {
            pushLocalCylinder(pose, 0, 0, postTop + 0.02, postTop + 0.28, 0.12, 0.12, 10, [0.98, 0.72, 0.10], sv, si);
          }
          pushSignPlate3d(pose, 0, signH, -0.082, spec.scaleW, spec.scaleH, outline, spec.atlasKey, true, sv, si);
        }
      }

      if (si.length > 0) {
        shadowParts.push({
          cx: pose.x,
          cy: shadowCy,
          cz: pose.z,
          verts: new Float32Array(sv),
          indices: new Uint32Array(si),
        });
      }
    }

    const solidIndexCount = indices.length;
    const roadIndexCount = roadIndices.length;
    const idxData = new Uint32Array(solidIndexCount + roadIndexCount);
    idxData.set(indices, 0);
    idxData.set(roadIndices, solidIndexCount);

    return {
      anchorX,
      anchorZ,
      vertData: new Float32Array(verts),
      idxData,
      solidIndexCount,
      roadIndexCount,
      indexCount: idxData.length,
      shadowParts,
      usedClimbs,
      appearances,
    };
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

  function probeArchDepthFormat(eng) {
    if (!eng || arch3d.depthFormat) return;
    const seen = new Set();
    const queue = [{ obj: eng, depth: 0 }];
    while (queue.length > 0 && seen.size < 240) {
      const { obj, depth } = queue.shift();
      if (!obj || typeof obj !== 'object' || seen.has(obj)) continue;
      seen.add(obj);
      if (typeof obj.format === 'string' && typeof obj.width === 'number' && typeof obj.height === 'number') {
        if (obj.format.startsWith('depth')) {
          arch3d.depthFormat = obj.format;
          if (typeof obj.sampleCount === 'number' && obj.sampleCount >= 1) {
            arch3d.sampleCount = obj.sampleCount;
          }
          return;
        }
      }
      if (depth >= 3) continue;
      let keys;
      try { keys = Object.keys(obj); } catch { continue; }
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'window' || k === 'document' || k === 'parent' || k === 'canvas') continue;
        let val;
        try { val = obj[k]; } catch { continue; }
        if (val && typeof val === 'object' && !Array.isArray(val) && !ArrayBuffer.isView(val)) {
          queue.push({ obj: val, depth: depth + 1 });
        }
      }
    }
  }

  function restoreArchGpuHooks() {
    if (arch3d.gpu) {
      if (arch3d.origCreateTex) {
        try { arch3d.gpu.createTexture = arch3d.origCreateTex; } catch {}
      }
      if (arch3d.origUncaptured !== undefined) {
        try { arch3d.gpu.onuncapturederror = arch3d.origUncaptured; } catch {}
      }
    }
    arch3d.origCreateTex = null;
    arch3d.origUncaptured = undefined;
  }

  function installArchGpuHooks(gpu) {
    if (!gpu || arch3d.gpu === gpu) return;
    restoreArchGpuHooks();
    arch3d.gpu = gpu;

    if (typeof gpu.createTexture === 'function') {
      const origCreate = gpu.createTexture.bind(gpu);
      arch3d.origCreateTex = gpu.createTexture;
      gpu.createTexture = function (desc) {
        try {
          if (desc && typeof desc.format === 'string' && desc.format.startsWith('depth')) {
            arch3d.depthFormat = desc.format;
            if (typeof desc.sampleCount === 'number' && desc.sampleCount >= 1) {
              arch3d.sampleCount = desc.sampleCount;
            }
          }
        } catch {}
        return origCreate(desc);
      };
    }

    const prior = gpu.onuncapturederror;
    arch3d.origUncaptured = prior;
    gpu.onuncapturederror = (ev) => {
      try {
        const msg = String((ev && ev.error && ev.error.message) || (ev && ev.message) || '');
        if (msg.includes('terra_climb_arch')) {
          const fm = msg.match(/TextureFormat::(Depth[A-Za-z0-9]+)/i);
          if (fm) {
            const parsed = mapValidationDepthFormat(fm[1]);
            if (parsed && parsed !== arch3d.depthFormat) {
              arch3d.depthFormat = parsed;
              arch3d.pipe = null;
              arch3d.roadPipe = null;
              arch3d.pipeKey = '';
            }
          }
          const sm = msg.match(/sample\s*count\s*\((\d+)\)/i) || msg.match(/sampleCount\s*\((\d+)\)/i);
          if (sm) {
            const sc = Number(sm[1]);
            if ((sc === 1 || sc === 4) && sc !== arch3d.sampleCount) {
              arch3d.sampleCount = sc;
              arch3d.pipe = null;
              arch3d.roadPipe = null;
              arch3d.pipeKey = '';
            }
          }
        }
      } catch {}
      if (typeof prior === 'function') return prior(ev);
    };
  }

  function destroyArchDynamicBuffers(keepTextures = false) {
    if (arch3d.vbuf) { try { arch3d.vbuf.destroy(); } catch {} arch3d.vbuf = null; }
    if (arch3d.ibuf) { try { arch3d.ibuf.destroy(); } catch {} arch3d.ibuf = null; }
    if (!keepTextures) {
      if (arch3d.bannerTex) { try { arch3d.bannerTex.destroy(); } catch {} arch3d.bannerTex = null; }
      if (arch3d.signTex) { try { arch3d.signTex.destroy(); } catch {} arch3d.signTex = null; }
      arch3d.texBuiltKey = '';
    }
    arch3d.bindGroup = null;
    arch3d.solidIndexCount = 0;
    arch3d.roadIndexCount = 0;
    arch3d.indexCount = 0;
    arch3d.shadowParts = [];
    archShadow.activeKey = '';
    archShadow.hasGeo = false;
  }

  function uploadTextureArrayWithMips(gpu, label, width, height, layerCount, drawLayerFn) {
    const count = Math.max(1, layerCount);
    const mipLevels = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const tex = gpu.createTexture({
      label,
      size: [width, height, count],
      mipLevelCount: mipLevels,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });

    const canvases = [];
    const ctxs = [];
    for (let lvl = 0; lvl < mipLevels; lvl++) {
      const mw = Math.max(1, width >> lvl);
      const mh = Math.max(1, height >> lvl);
      const c = document.createElement('canvas');
      c.width = mw;
      c.height = mh;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
      }
      canvases.push(c);
      ctxs.push(ctx);
    }

    for (let layer = 0; layer < count; layer++) {
      const ctx0 = ctxs[0];
      if (ctx0) {
        ctx0.save();
        ctx0.clearRect(0, 0, width, height);
        if (drawLayerFn) drawLayerFn(ctx0, layer, width, height);
        ctx0.restore();
      }
      for (let lvl = 0; lvl < mipLevels; lvl++) {
        const mw = canvases[lvl].width;
        const mh = canvases[lvl].height;
        if (lvl > 0 && ctxs[lvl]) {
          ctxs[lvl].clearRect(0, 0, mw, mh);
          ctxs[lvl].drawImage(canvases[lvl - 1], 0, 0, mw, mh);
        }
        gpu.queue.copyExternalImageToTexture(
          { source: canvases[lvl] },
          { texture: tex, mipLevel: lvl, origin: [0, 0, layer] },
          [mw, mh, 1]
        );
      }
    }
    return tex;
  }

  function uploadArchResources(gpu, camWorldX = NaN, camWorldZ = NaN) {
    const climbs = S.climb_arches_3d ? arch3d.sourceClimbs : [];
    const stops = arch3d.previewStop ? [...arch3d.osmRoadObjects, arch3d.previewStop] : arch3d.osmRoadObjects;
    if (!stops.length && (!arch3d.sourceRoute || !climbs.length)) {
      destroyArchDynamicBuffers(false);
      arch3d.builtKey = arch3d.sourceKey;
      return false;
    }
    const maxLayers = Math.max(1, (gpu.limits && gpu.limits.maxTextureArrayLayers) || 256);
    const maxClimbs = Math.min(32, Math.floor(maxLayers / 2));
    const orientRoute = arch3d.sourceRoute || arch3d.orientRoute || cachedRoute || resolveRoute()?.route || window.btApp?.route?.routeData?.pathNodes || null;
    const geo = buildArchesGeometry(arch3d.sourceRoute, climbs, maxClimbs, stops, window.btApp?.tiles, orientRoute, camWorldX, camWorldZ, maxLayers);
    arch3d.orientedForRoute = Boolean(getOrientPoints(orientRoute));
    if (!geo || geo.indexCount === 0) {
      destroyArchDynamicBuffers(false);
      arch3d.builtKey = arch3d.sourceKey;
      return false;
    }

    const needTextures = arch3d.texBuiltKey !== arch3d.sourceKey || !arch3d.bannerTex || !arch3d.signTex;
    destroyArchDynamicBuffers(!needTextures);

    if (needTextures) {
      const bannerCount = geo.usedClimbs.length * 2;
      arch3d.bannerTex = uploadTextureArrayWithMips(
        gpu, 'terra_climb_arch_banners', 1024, 160, bannerCount,
        geo.usedClimbs.length > 0
          ? (ctx, layer, w, h) => {
              const climb = geo.usedClimbs[layer >> 1];
              if (!climb) return;
              if ((layer & 1) === 0) drawStartBannerCell(ctx, 0, 0, w, h, climb);
              else drawSummitBannerCell(ctx, 0, 0, w, h, climb);
            }
          : null
      );

      const signKeys = Array.from(geo.appearances.keys()).slice(0, maxLayers);
      arch3d.signTex = uploadTextureArrayWithMips(
        gpu, 'terra_climb_arch_signs', 256, 256, signKeys.length,
        signKeys.length > 0
          ? (ctx, layer, w, h) => {
              const key = signKeys[layer];
              if (!key) return;
              ctx.scale(w / 160, h / 160);
              paintRoadSign(ctx, key);
            }
          : null
      );
      arch3d.texBuiltKey = arch3d.sourceKey;
    }

    arch3d.anchorX = geo.anchorX;
    arch3d.anchorZ = geo.anchorZ;
    arch3d.solidIndexCount = geo.solidIndexCount;
    arch3d.roadIndexCount = geo.roadIndexCount;
    arch3d.indexCount = geo.indexCount;
    arch3d.shadowParts = geo.shadowParts || [];

    arch3d.vbuf = gpu.createBuffer({
      label: 'terra_climb_arch_vb',
      size: Math.max(48, (geo.vertData.byteLength + 3) & ~3),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    gpu.queue.writeBuffer(arch3d.vbuf, 0, geo.vertData);

    arch3d.ibuf = gpu.createBuffer({
      label: 'terra_climb_arch_ib',
      size: Math.max(12, (geo.idxData.byteLength + 3) & ~3),
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    gpu.queue.writeBuffer(arch3d.ibuf, 0, geo.idxData);

    arch3d.bindGroup = gpu.createBindGroup({
      label: 'terra_climb_arch_bg',
      layout: arch3d.bgl,
      entries: [
        { binding: 0, resource: { buffer: arch3d.ubuf } },
        { binding: 1, resource: arch3d.sampler },
        { binding: 2, resource: arch3d.bannerTex.createView({ dimension: '2d-array' }) },
        { binding: 3, resource: arch3d.signTex.createView({ dimension: '2d-array' }) },
      ],
    });

    arch3d.builtKey = arch3d.sourceKey;
    return true;
  }

  function ensureArchPipeline(gpu, colorFormat, depthFormat, sampleCount, reverseZ) {
    if (typeof GPUShaderStage === 'undefined' || typeof GPUBufferUsage === 'undefined' || typeof GPUTextureUsage === 'undefined') {
      arch3d.disabled = true;
      return false;
    }
    if (!arch3d.bgl) {
      arch3d.bgl = gpu.createBindGroupLayout({
        label: 'terra_climb_arch_bgl',
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        ],
      });
      arch3d.shaderMod = gpu.createShaderModule({ label: 'terra_climb_arch_shader', code: ARCH_WGSL });
      arch3d.sampler = gpu.createSampler({
        label: 'terra_climb_arch_samp',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        maxAnisotropy: 8,
      });
      arch3d.ubuf = gpu.createBuffer({
        label: 'terra_climb_arch_ub',
        size: arch3d.uData.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }

    const key = `${colorFormat}|${depthFormat}|${sampleCount}|${reverseZ ? 'rev' : 'std'}`;
    if (arch3d.pipe && arch3d.roadPipe && arch3d.pipeKey === key) return true;

    const layout = gpu.createPipelineLayout({ bindGroupLayouts: [arch3d.bgl] });
    const vertex = {
      module: arch3d.shaderMod,
      entryPoint: 'vs',
      buffers: [{
        arrayStride: 48,
        attributes: [
          { shaderLocation: 0, offset: 0,  format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x3' },
          { shaderLocation: 2, offset: 24, format: 'float32x2' },
          { shaderLocation: 3, offset: 32, format: 'float32x4' },
        ],
      }],
    };
    const fragment = {
      module: arch3d.shaderMod,
      entryPoint: 'fs',
      targets: [{ format: colorFormat }],
    };

    arch3d.pipe = gpu.createRenderPipeline({
      label: 'terra_climb_arch_pipe',
      layout,
      vertex,
      fragment,
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: true,
        depthCompare: reverseZ ? 'greater' : 'less',
      },
      multisample: { count: sampleCount },
    });

    arch3d.roadPipe = gpu.createRenderPipeline({
      label: 'terra_climb_arch_road_pipe',
      layout,
      vertex,
      fragment,
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: false,
        depthCompare: reverseZ ? 'greater-equal' : 'less-equal',
        depthBias: reverseZ ? 6 : -6,
        depthBiasSlopeScale: reverseZ ? 2 : -2,
      },
      multisample: { count: sampleCount },
    });

    arch3d.pipeKey = key;
    return true;
  }

  function installArchRenderHook(env) {
    const eng = env && env.engine;
    if (!eng || typeof eng.render !== 'function' || arch3d.eng === eng) return;
    if (arch3d.eng && arch3d.origRender) {
      try { arch3d.eng.render = arch3d.origRender; } catch {}
    }
    const origRender = eng.render;
    arch3d.eng = eng;
    arch3d.origRender = origRender;

    eng.render = function (fs, rq) {
      if (cleaned || arch3d.disabled ||
          (!arch3d.previewStop && !arch3d.osmRoadObjects.length && (!S.climb_arches_3d || !arch3d.sourceClimbs.length))) {
        return origRender.call(this, fs, rq);
      }
      if (!fs || !fs.camera || !fs.camera.viewProj || !fs.origin) {
        return origRender.call(this, fs, rq);
      }

      const dev = this.device;
      const gpu = dev && dev.gpu;
      const ctx = dev && dev.context;
      if (!gpu || !ctx || typeof gpu.createCommandEncoder !== 'function') {
        return origRender.call(this, fs, rq);
      }

      installArchGpuHooks(gpu);
      probeArchDepthFormat(this);

      let colorFormat = dev.format || 'bgra8unorm';
      try {
        const swapTex = typeof ctx.getCurrentTexture === 'function' ? ctx.getCurrentTexture() : null;
        if (swapTex && swapTex.format) colorFormat = swapTex.format;
      } catch {}

      const ox = Number.isFinite(fs.origin[0]) ? fs.origin[0] : 0;
      const oz = Number.isFinite(fs.origin[1]) ? fs.origin[1] : 0;
      const cp = fs.camera.position || fs.camera.pos;
      const camX = cp && Number.isFinite(cp[0]) ? cp[0] : (cp && Number.isFinite(cp.x) ? cp.x : 0);
      const camY = cp && Number.isFinite(cp[1]) ? cp[1] : (cp && Number.isFinite(cp.y) ? cp.y : 2);
      const camZ = cp && Number.isFinite(cp[2]) ? cp[2] : (cp && Number.isFinite(cp.z) ? cp.z : 0);
      const camWorldX = ox + camX;
      const camWorldZ = oz + camZ;

      // Ensure base uniform/layout exists and rebuild mesh/textures when changed or rider moves >2 km from anchor
      const preDepthFmt = arch3d.depthFormat || 'depth24plus';
      const preSamples = arch3d.sampleCount || 4;
      const preRevZ = arch3d.reverseZ !== null ? arch3d.reverseZ : false;
      if (!ensureArchPipeline(gpu, colorFormat, preDepthFmt, preSamples, preRevZ)) {
        return origRender.call(this, fs, rq);
      }
      const needReanchor = arch3d.indexCount > 0 &&
        Math.hypot(camWorldX - arch3d.anchorX, camWorldZ - arch3d.anchorZ) > 2000;
      if (arch3d.builtKey !== arch3d.sourceKey || !arch3d.bindGroup || needReanchor) {
        try {
          if (!uploadArchResources(gpu, camWorldX, camWorldZ)) return origRender.call(this, fs, rq);
        } catch (e) {
          terra.log('terra-climb 3D arch build error:', e);
          arch3d.builtKey = arch3d.sourceKey;
          return origRender.call(this, fs, rq);
        }
      }
      if (!arch3d.bindGroup || !arch3d.vbuf || !arch3d.ibuf || arch3d.indexCount <= 0) {
        return origRender.call(this, fs, rq);
      }

      const vp = fs.camera.viewProj;
      const u = arch3d.uData;
      for (let i = 0; i < 16; i++) u[i] = vp[i];
      u[16] = arch3d.anchorX - ox;
      u[17] = 0;
      u[18] = arch3d.anchorZ - oz;
      u[19] = colorFormat.endsWith('-srgb') ? 1.0 : 0.0;
      const sd = fs.lighting && fs.lighting.sunDirection;
      u[20] = sd && Number.isFinite(sd[0]) ? sd[0] : 0.44;
      u[21] = sd && Number.isFinite(sd[1]) ? sd[1] : 0.80;
      u[22] = sd && Number.isFinite(sd[2]) ? sd[2] : 0.40;
      u[23] = 1.0;
      u[24] = camX;
      u[25] = camY;
      u[26] = camZ;
      u[27] = 0;
      const fog = fs.fog;
      const fogFar = fog && Number.isFinite(fog.far) && fog.far > 10 ? fog.far : 3500;
      const fogNear = fog && Number.isFinite(fog.near) ? fog.near : fogFar * 0.45;
      const fogHaze = fog && Number.isFinite(fog.haze) ? fog.haze : 0.35;
      const fogHazeFar = fog && Number.isFinite(fog.hazeFar) && fog.hazeFar > 10 ? fog.hazeFar : fogFar;
      u[28] = fogNear;
      u[29] = fogFar;
      u[30] = fogHaze;
      u[31] = fogHazeFar;
      const cc = fs.lighting && fs.lighting.clearColor;
      u[32] = cc && Number.isFinite(cc[0]) ? cc[0] : 0.56;
      u[33] = cc && Number.isFinite(cc[1]) ? cc[1] : 0.68;
      u[34] = cc && Number.isFinite(cc[2]) ? cc[2] : 0.82;
      u[35] = 0;
      gpu.queue.writeBuffer(arch3d.ubuf, 0, u);

      // Inject native Biketerra shadow-only proxy draw for nearby arches so pillars & signs cast real sun shadows
      let renderRq = rq;
      if (rq && Array.isArray(rq.draws) && arch3d.featScope && arch3d.shadowParts.length > 0) {
        if (ensureArchShadowAllocated(arch3d.featScope, this)) {
          const shDraw = updateAndBuildArchShadowDraw(rq.draws, camWorldX, camWorldZ);
          if (shDraw) {
            renderRq = { ...rq, draws: rq.draws.concat([shDraw]) };
            if (!archShadow.loggedActive) {
              archShadow.loggedActive = true;
              terra.log('terra-climb 3D arch native shadow proxy active');
            }
          }
        }
      }

      const rawCreateEncoder = gpu.createCommandEncoder;
      let injectedThisFrame = false;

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
                arch3d.reverseZ = ds.depthClearValue < 0.5;
              }
              const hasResolve = !!desc.colorAttachments[0].resolveTarget;
              const sampleCount = arch3d.sampleCount || (hasResolve ? 4 : 1);
              const depthFormat = arch3d.depthFormat || 'depth24plus';
              const reverseZ = arch3d.reverseZ !== null ? arch3d.reverseZ : false;

              const origEnd = pass.end.bind(pass);
              pass.end = function () {
                try {
                  if (ensureArchPipeline(gpu, colorFormat, depthFormat, sampleCount, reverseZ) && arch3d.bindGroup) {
                    pass.setBindGroup(0, arch3d.bindGroup);
                    pass.setVertexBuffer(0, arch3d.vbuf);
                    pass.setIndexBuffer(arch3d.ibuf, 'uint32');
                    if (arch3d.solidIndexCount > 0) {
                      pass.setPipeline(arch3d.pipe);
                      pass.drawIndexed(arch3d.solidIndexCount, 1, 0, 0, 0);
                    }
                    if (arch3d.roadIndexCount > 0 && arch3d.roadPipe) {
                      pass.setPipeline(arch3d.roadPipe);
                      pass.drawIndexed(arch3d.roadIndexCount, 1, arch3d.solidIndexCount, 0, 0);
                    }
                    injectedThisFrame = true;
                    if (!arch3d.loggedActive) {
                      arch3d.loggedActive = true;
                      terra.log(`terra-climb 3D arches active (${arch3d.sourceClimbs.length} climbs, ${arch3d.indexCount / 3} tris, ${colorFormat}, ${depthFormat}, ${sampleCount}x, revZ=${reverseZ})`);
                    }
                  }
                } catch (e) {
                  terra.log('terra-climb 3D arch draw error:', e);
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
        return origRender.call(this, fs, renderRq);
      } finally {
        gpu.createCommandEncoder = rawCreateEncoder;
      }
    };
  }

  function ensureArchHook() {
    if (cleaned || arch3d.disabled || (!S.climb_arches_3d && !arch3d.previewStop && !arch3d.osmRoadObjects.length)) return;
    const bt = window.btApp;
    if (!bt) return;
    if (!arch3d.unhookFeature && typeof bt.addFeature === 'function') {
      try {
        arch3d.unhookFeature = bt.addFeature((scope, env) => {
          arch3d.featScope = scope;
          return {
            frame() {
              if (!cleaned && env && env.engine) installArchRenderHook(env);
            },
          };
        });
      } catch {}
    }
    if (bt.engine && typeof bt.engine.render === 'function' && arch3d.eng !== bt.engine) {
      installArchRenderHook({ engine: bt.engine });
    }
  }

  function syncArchSource(route, climbs) {
    arch3d.orientRoute = route || null;
    if (route && arch3d.osmRoadObjects.length && !arch3d.orientedForRoute) {
      arch3d.builtKey = null;
      ensureArchHook();
    }
    const unitsKey = S.units === 'imperial' ? 'imp' : 'met';
    const nextKey = route && climbs && climbs.length
      ? `${route.totalLen.toFixed(1)}|${route.n}|${cachedClimbsKey}|${unitsKey}|${S.climb_arches_3d}|${climbs.length}|${climbs[0].startDist.toFixed(1)}`
      : 'empty';
    if (arch3d.sourceKey !== nextKey) {
      arch3d.sourceRoute = route || null;
      arch3d.sourceClimbs = climbs ? climbs.slice() : [];
      arch3d.sourceKey = nextKey;
    }
    if (S.climb_arches_3d && arch3d.sourceClimbs.length > 0) {
      ensureArchHook();
    }
  }

  function cleanupArches3d() {
    if (arch3d.unhookFeature) {
      try { arch3d.unhookFeature(); } catch {}
      arch3d.unhookFeature = null;
    }
    arch3d.featScope = null;
    if (arch3d.eng && arch3d.origRender) {
      try { arch3d.eng.render = arch3d.origRender; } catch {}
    }
    arch3d.eng = null;
    arch3d.origRender = null;
    arch3d.pipe = null;
    arch3d.roadPipe = null;
    arch3d.pipeKey = '';
    archShadow.misc = null;
    archShadow.handle = null;
    archShadow.dataMap = null;
    archShadow.posOut = null;
    archShadow.normOut = null;
    archShadow.draw = null;
    archShadow.activeKey = '';
    archShadow.hasGeo = false;
    archShadow.uploading = false;
    restoreArchGpuHooks();
    destroyArchDynamicBuffers(false);
    if (arch3d.ubuf) { try { arch3d.ubuf.destroy(); } catch {} arch3d.ubuf = null; }
  }

  async function reloadSettings() {
    try {
      const all = await terra.settings.all();
      S = { ...DEFAULTS, ...all };
      applyBoxStyle();
      syncRoadGauges();
      if (cachedRoute) syncArchSource(cachedRoute, cachedClimbs);
    } catch {}
  }

  function tick() {
    if (cleaned) return;
    syncDock();
    const resolved = resolveRoute();
    if (!resolved) {
      syncArchSource(null, []);
      renderView(ui, null);
      return;
    }

    const { route, focal, prev } = resolved;
    const modeKey = S.detection_mode === 'processgpx' ? 'processgpx' : 'climbpro';
    const sensKey = SENSITIVITY_CFG[S.sensitivity] ? S.sensitivity : 'all';
    const pgpxPower = clamp(parseFloat(S.processgpx_power), 0.25, 3.0);
    const cacheKey = modeKey === 'processgpx'
      ? `processgpx|${sensKey}|${pgpxPower.toFixed(2)}`
      : `climbpro|${sensKey}`;
    if (cachedClimbsKey !== cacheKey) {
      cachedClimbs = detectClimbs(route, modeKey, sensKey, pgpxPower);
      cachedClimbsKey = cacheKey;
      overlayBuiltKey = '';
      inspectedClimbIndex = null;
      lastActiveClimb = null;
      summitHold = null;
    }
    syncArchSource(route, cachedClimbs);

    const { curDist } = findFocalDistance(route, focal, prev);
    const live = sampleRawAtDist(route, curDist);
    const curGrade = readLiveGrade(live.grade);
    const draft = readLiveDraft(focal);

    const tNow = nowMs();
    updatePaceTracker(tNow, focal, curDist, live.y, curGrade);

    let active = null;
    for (const c of cachedClimbs) {
      if (curDist >= c.startDist && curDist <= c.endDist) {
        active = c;
        break;
      }
    }

    if (active) {
      lastActiveClimb = active;
      summitHold = null;
    } else if (lastActiveClimb) {
      const pastTop = curDist - lastActiveClimb.endDist;
      if (pastTop > 0 && pastTop <= 180) {
        summitHold = { climb: lastActiveClimb, untilMs: tNow + 4500 };
      }
      lastActiveClimb = null;
    }
    if (summitHold && (tNow > summitHold.untilMs || curDist < summitHold.climb.endDist || curDist > summitHold.climb.endDist + 250)) {
      summitHold = null;
    }

    const allItems = cachedClimbs.map((c) => {
      if (active === c) return { climb: c, distToStart: 0, done: false };
      if (c.startDist > curDist) return { climb: c, distToStart: c.startDist - curDist, done: false };
      if (route.isLoop) return { climb: c, distToStart: (c.startDist - curDist) + route.totalLen, done: false };
      return { climb: c, distToStart: 0, done: true };
    });

    const upcoming = allItems.filter((it) => !it.done && it.climb !== active)
      .sort((a, b) => a.distToStart - b.distToStart);

    if (active) {
      const distIntoClimb = Math.max(0, curDist - active.startDist);
      const frac = clamp(distIntoClimb / Math.max(1, active.lengthM), 0, 1);
      renderView(ui, {
        mode: 'active',
        route,
        curDist,
        climb: active,
        activeClimb: active,
        progressFrac: frac,
        distIntoClimb,
        distLeft: Math.max(0, active.endDist - curDist),
        ascentLeft: ascentLeftOnClimb(active, frac),
        curGrade,
        draft,
        allItems,
      });
    } else if (summitHold) {
      renderView(ui, {
        mode: 'summit',
        route,
        curDist,
        climb: summitHold.climb,
        activeClimb: null,
        curGrade,
        draft,
        allItems,
      });
    } else if (upcoming.length > 0) {
      const next = upcoming[0];
      renderView(ui, {
        mode: 'approach',
        route,
        curDist,
        climb: next.climb,
        activeClimb: null,
        distToStart: next.distToStart,
        curGrade,
        draft,
        allItems,
      });
    } else {
      renderView(ui, {
        mode: 'none',
        route,
        curDist,
        climb: null,
        activeClimb: null,
        curGrade,
        draft,
        allItems,
      });
    }
  }

  if (terra.settings && terra.settings.onChange) terra.settings.onChange(reloadSettings);
  const previewStopSign = (placement = null) => {
    if (placement) {
      const { x, y, z, bearing } = placement;
      if (![x, y, z, bearing].every(Number.isFinite)) {
        throw new TypeError('Provide scene coordinates x, y, z and the face bearing in degrees clockwise from north');
      }
      if (!window.btApp?.engine || arch3d.disabled) {
        return 'The WebGPU ride renderer is unavailable. Try again once the ride has loaded.';
      }
      arch3d.previewStop = { x, y, z, bearing, hasDirection: true };
      ensureArchHook();
    } else {
      arch3d.previewStop = null;
      if (!arch3d.osmRoadObjects.length && (!S.climb_arches_3d || !arch3d.sourceClimbs.length)) destroyArchDynamicBuffers(false);
    }
    arch3d.builtKey = null;
    arch3d.texBuiltKey = null;
    return arch3d.previewStop && { ...arch3d.previewStop };
  };
  window.terraPreviewStopSign = previewStopSign;
  const setOsmRoadObjects = (stops) => {
    arch3d.osmRoadObjects = (Array.isArray(stops) ? stops : []).slice(0, 64).filter(({ x, y, z, bearing, appearance }) =>
      [x, y, z].every(Number.isFinite) &&
      (bearing == null || Number.isFinite(bearing)) &&
      typeof appearance === 'string' &&
      (exactRoadObjectTypes.test(appearance) ||
       /^speed:[1-9]\d{0,2}( mph)?$/.test(appearance) ||
       (boardStyle.test(appearance) && appearance.length <= 160))
    );
    loadRouteSymbols(arch3d.osmRoadObjects);
    arch3d.builtKey = null;
    arch3d.texBuiltKey = null;
    if (arch3d.osmRoadObjects.length) ensureArchHook();
    else if (!arch3d.previewStop && (!S.climb_arches_3d || !arch3d.sourceClimbs.length)) {
      destroyArchDynamicBuffers(false);
    }
  };
  window.terraSetOsmRoadObjects = setOsmRoadObjects;
  reloadSettings().then(() => {
    if (cleaned) return;
    tick();
    timer = setInterval(tick, 100);
  });

  terra.onCleanup(() => {
    cleaned = true;
    if (window.terraSetOsmRoadObjects === setOsmRoadObjects) delete window.terraSetOsmRoadObjects;
    if (window.terraPreviewStopSign === previewStopSign) delete window.terraPreviewStopSign;
    if (timer) clearInterval(timer);
    cleanupArches3d();
    for (const off of graphClickCleanups) { try { off(); } catch {} }
    graphClickCleanups.length = 0;
    currentOverlayMeta = null;
    restoreElevationSvg(true);
    clearGraphOverlays();
    if (hiddenGaugesRow) {
      try { hiddenGaugesRow.classList.remove('tr-cp-hide-gauges'); } catch {}
      hiddenGaugesRow = null;
    }
    if (dockedPanel) {
      try { dockedPanel.classList.remove('tr-cp-profile-host'); } catch {}
      dockedPanel = null;
    }
    if (ui.root.parentNode) ui.root.remove();
  });

  terra.log('terra-climb (Terra ClimbPro v0.5.8) ready');
})();
