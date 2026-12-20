// POV Camera — first-person camera experiments.
//  - Field of view: the camera rig (camera-rig.js, default export) returns its camera
//    state from update(); in first person it eases state.fov toward 60° (vertical)
//    plus a speed widening. We wrap update() and add an offset, taking it off again
//    before the rig eases so the offset never compounds.
//  - Near clip: the rig's state.near (0.2 m) slices the arms open near the eye;
//    in first person we lower it (same undo-before-update as the fov).
//  - Arms: in first person riders.js marks the focal rider's body draw shadowOnly.
//    Our feature runs after the riders each frame, so we clear that flag again.
//    Back-face culling hides the inside of the head around the camera.
// frame() must never throw: the game treats any exception as a fatal GPU failure.

const RIG = '/src/lib/3d/scene/camera-rig.js';
const POSE = '/src/lib/3d/render/webgpu/riders/pose.js';
// Chest mount: 3 cm in front of the upper chest, in the rider mesh's bind space
// (+X forward, +Y up). Measured on rider_m / rider_f: chest surface x 0.09-0.10 at
// y 1.40. It rides the spine.3 bone, so it follows leaning, standing and sprinting.
const CHEST_BONE = 'spine.3';
const CHEST_POINT = [0.13, 1.40, 0];
const GAME_FOV = 60; // the rig's first-person base (vertical degrees)

let S = { fov: 110, showBody: true, near: 0.03, forward: 0.08, down: 0.05, tilt: 8, mount: 'Chest', chestForward: 0, chestDown: 0 };
let ended = false;
let proto = null, origUpdate = null, removeFeature = null;
let poseProto = null, origPose = null;
let focalSkel = null; // the focal rider's skeleton, caught while the game poses it
let chest = null; // { rider, dx, dy, dz }: chest mount minus sim.position, from the last pose
const rootOf = new WeakMap(); // skeleton -> its "rider_root" node
const boneOf = new WeakMap(); // skeleton -> index of CHEST_BONE
const applied = new WeakMap(); // rig -> { cam, off, near } we changed last frame
const logged = new Set();
const logOnce = (k, ...a) => { if (!logged.has(k)) { logged.add(k); terra.log(...a); } };

const readSettings = () => terra.settings.all().then(v => { S = Object.assign({}, S, v); })
  .catch(e => terra.log('settings unavailable', String(e)));

// Vertical FOV (degrees) giving `h` degrees horizontally at the window's aspect.
function verticalFov(h) {
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  const v = 2 * Math.atan(Math.tan(h * Math.PI / 360) / aspect) * 180 / Math.PI;
  return Math.max(20, Math.min(150, v));
}

function wrappedUpdate(...args) {
  const prev = applied.get(this);
  if (prev) { prev.cam.fov -= prev.off; prev.cam.near = prev.near; applied.delete(this); }
  const cam = origUpdate.apply(this, args);
  try {
    const h = +S.fov, near = +S.near;
    if (!ended && cam && this.flags && this.flags.hideFocalRider) {
      const off = h > 0 ? verticalFov(h) - GAME_FOV : 0;
      const prevNear = cam.near;
      cam.fov += off;
      // The game clips at 0.2 m; the shoulders and upper arms are closer than that.
      if (near > 0) cam.near = Math.max(0.001, Math.min(prevNear, near));
      // Move the eye from inside the torso out to the chest: forward along the
      // camera's heading (flattened, so looking up/down doesn't lift it) and down.
      // The rig rebuilds worldPosition every frame, so this never accumulates.
      const wp = cam.worldPosition, r = cam.rotation;
      const focal = window.btApp?.riderController?.focalRider;
      const useChest = S.mount !== 'Game eye' && chest && focal && chest.rider === focal && focal.sim?.position;
      if (wp && r && useChest) {
        let fx = -r[6], fz = -r[8];
        const len = Math.hypot(fx, fz);
        if (len > 1e-6) { fx /= len; fz /= len; } else { fx = fz = 0; }
        const p = focal.sim.position, fwd = +S.chestForward || 0;
        wp.x = p.x + chest.dx + fx * fwd;
        wp.y = p.y + chest.dy - (+S.chestDown || 0);
        wp.z = p.z + chest.dz + fz * fwd;
      } else if (wp && r) {
        let fx = -r[6], fz = -r[8];
        const len = Math.hypot(fx, fz);
        if (len > 1e-6) { fx /= len; fz /= len; } else { fx = fz = 0; }
        const fwd = +S.forward || 0, down = +S.down || 0;
        wp.x += fx * fwd;
        wp.z += fz * fwd;
        wp.y -= down;
      }
      // Tilt down about the camera's right axis. rotation is a column-major 3x3:
      // columns right (0-2), up (3-5), back (6-8); forward = -back.
      const a = (+S.tilt || 0) * Math.PI / 180;
      if (a) {
        const c = Math.cos(a), s = Math.sin(a);
        for (let i = 0; i < 3; i++) {
          const up = r[3 + i], back = r[6 + i];
          r[3 + i] = up * c - back * s;
          r[6 + i] = back * c + up * s;
        }
      }
      applied.set(this, { cam, off, near: prevNear });
    }
  } catch (e) { logOnce('fov', 'POV Camera: fov failed', String(e)); }
  return cam;
}

// Wraps the pose prototype's updateTransforms(origin) just to spot the focal
// rider's skeleton: its "rider_root" node sits at sim.position - origin.
function wrappedPose(origin) {
  const out = origPose.call(this, origin);
  try {
    const focal = window.btApp?.riderController?.focalRider;
    const skel = this.riderSkeleton, p = focal?.sim?.position;
    if (!ended && skel && p && origin) {
      let root = rootOf.get(skel);
      if (root === undefined) {
        root = skel.bones[0];
        while (root && root.name !== 'rider_root') root = root.parent;
        rootOf.set(skel, root || null);
      }
      if (root && Math.abs(root.position.x + origin[0] - p.x) < 1e-3 && Math.abs(root.position.z + origin[1] - p.z) < 1e-3)
        focalSkel = skel;
    }
  } catch (e) { logOnce('pose', 'POV Camera: pose hook failed', String(e)); }
  return out;
}

// After the riders are posed this frame: where is the chest mount, relative to
// the rider's sim position? (bone matrices are relative to the floating origin)
function measureChest(frameState) {
  const focal = window.btApp?.riderController?.focalRider;
  const skel = focalSkel, p = focal?.sim?.position, o = frameState?.origin;
  if (!skel || !p || !o) return;
  let i = boneOf.get(skel);
  if (i === undefined) { i = skel.bones.findIndex(b => b.name === CHEST_BONE); boneOf.set(skel, i); }
  if (i < 0) return;
  const m = skel.boneMatrices, k = i * 16, [x, y, z] = CHEST_POINT;
  const wx = m[k] * x + m[k + 4] * y + m[k + 8] * z + m[k + 12];
  const wy = m[k + 1] * x + m[k + 5] * y + m[k + 9] * z + m[k + 13];
  const wz = m[k + 2] * x + m[k + 6] * y + m[k + 10] * z + m[k + 14];
  if (![wx, wy, wz].every(Number.isFinite)) return;
  chest = { rider: focal, dx: wx + o[0] - p.x, dy: wy - p.y, dz: wz + o[1] - p.z };
}

function showFocalBody(frameState, rq) {
  if (!S.showBody || !frameState?.rig?.hideFocalRider) return;
  const rc = window.btApp?.riderController;
  const p = rc?.focalRider?.sim?.position;
  const draws = rq?.draws;
  if (!p || !Array.isArray(draws)) return;
  for (let i = 0; i < draws.length - 1; i++) {
    const d = draws[i], b = d && d.bounds;
    if (!b || d.pipeline !== 'skinned' || draws[i + 1].bounds !== b) continue;
    // body is pushed right before its bike; both share bounds centred on sim.position
    if (Math.abs((b[0] + b[3]) / 2 - p.x) < 0.01 && Math.abs((b[2] + b[5]) / 2 - p.z) < 0.01) {
      d.shadowOnly = false;
      return;
    }
  }
}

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

terra.onCleanup(() => {
  ended = true;
  if (proto && proto.update === wrappedUpdate) proto.update = origUpdate;
  // If another addon (Bike Type) wrapped on top of us, ours stays in its chain but
  // passes straight through now that `ended` is set.
  if (poseProto && poseProto.updateTransforms === wrappedPose) poseProto.updateTransforms = origPose;
  if (removeFeature) removeFeature();
});
terra.settings.onChange(readSettings);

await readSettings();
const bt = await waitForBT().catch(e => { if (!ended) terra.log('POV Camera:', String(e)); return null; });
if (bt && !ended) {
  try {
    const Rig = globalThis.__modules.require(RIG).default;
    if (typeof Rig?.prototype?.update !== 'function') throw new Error('camera rig update() not found');
    proto = Rig.prototype;
    origUpdate = proto.update;
    proto.update = wrappedUpdate;
  } catch (e) { terra.log('POV Camera: field of view unavailable (game update?)', String(e)); }
  try {
    const Pose = globalThis.__modules.require(POSE).default;
    if (typeof Pose?.prototype?.updateTransforms !== 'function') throw new Error('rider pose not found');
    poseProto = Pose.prototype;
    origPose = poseProto.updateTransforms;
    poseProto.updateTransforms = wrappedPose;
  } catch (e) { terra.log('POV Camera: chest mount unavailable (game update?)', String(e)); }
  removeFeature = bt.addFeature(() => ({
    frame(frameState, renderQueue) {
      if (ended) return;
      try { measureChest(frameState); showFocalBody(frameState, renderQueue); }
      catch (e) { logOnce('body', 'POV Camera: show body failed', String(e)); }
    },
  }));
  terra.log('POV Camera ready');
}
