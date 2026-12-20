// Race Bib — the bib painter. Pure canvas drawing, no game access, so it can be
// tested headlessly and reused by the cog-menu preview.

// Where the lower back sits in the rider texture atlas (UV 0..1, v grows downward).
// Measured from rider_m / rider_f / rider_n: the back panel spans u 0.10-0.47 and
// v 0.60 (shoulders)-0.98 (waist); u = 0.28 is the spine. The rect below is the
// bottom of the jersey at the waist (like a pinned race number), about 20 x 9 cm.
const BIB_UV = { u0: 0.1475, u1: 0.4125, v0: 0.870, v1: 0.980 };
// The atlas stretches the back slightly more horizontally (u/m) than vertically (v/m).
const BIB_UV_ASPECT = 1.06;
const BIB_FONT = '"Arial Narrow","Roboto Condensed","Liberation Sans Narrow","DejaVu Sans Condensed",Arial,sans-serif';

function bibInk(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '#fff';
  const n = parseInt(m[1], 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 160 ? '#111' : '#fff';
}

function bibRoundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Largest font size (px) <= max at which every line fits in width.
function bibFit(ctx, lines, weight, max, width) {
  let size = max;
  for (const line of lines) {
    ctx.font = weight + ' ' + max + 'px ' + BIB_FONT;
    const w = ctx.measureText(line).width;
    if (w > width) size = Math.min(size, max * width / w);
  }
  return Math.max(1, Math.floor(size));
}

// Paint a bib filling (0,0,W,H) of ctx. opts: {name, header, accent}.
function paintBibCard(ctx, W, H, { name = '', header = '', accent = '#d81e2c' } = {}) {
  const r = H * 0.06;
  ctx.save();
  // Paper
  bibRoundRect(ctx, 0, 0, W, H, r);
  ctx.fillStyle = '#f7f5ef';
  ctx.fill();
  ctx.save();
  ctx.clip();
  // Header band + thin footer strip
  const bandH = H * 0.24, footH = H * 0.07;
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, W, bandH);
  ctx.fillRect(0, H - footH, W, footH);
  ctx.restore();
  // Edge
  bibRoundRect(ctx, H * 0.012, H * 0.012, W - H * 0.024, H - H * 0.024, r);
  ctx.lineWidth = H * 0.024;
  ctx.strokeStyle = 'rgba(0,0,0,0.28)';
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Header text, kept clear of the safety pins
  if (header) {
    ctx.fillStyle = bibInk(accent);
    const size = bibFit(ctx, [header], '700', bandH * 0.72, W * 0.66);
    ctx.font = '700 ' + size + 'px ' + BIB_FONT;
    ctx.fillText(header, W / 2, bandH * 0.54);
  }
  // Name: one line, or two (first / rest) when one line would get too small
  if (name) {
    const top = bandH, bottom = H - footH, room = bottom - top, width = W * 0.9;
    let lines = [name];
    let size = bibFit(ctx, lines, '900', room * 0.78, width);
    const sp = name.indexOf(' ');
    if (sp > 0 && size < room * 0.5) {
      const two = [name.slice(0, sp), name.slice(sp + 1)];
      const size2 = bibFit(ctx, two, '900', room * 0.44, width);
      if (size2 > size) { lines = two; size = size2; }
    }
    ctx.fillStyle = '#111';
    ctx.font = '900 ' + size + 'px ' + BIB_FONT;
    const step = room / lines.length;
    lines.forEach((line, i) => ctx.fillText(line, W / 2, top + step * (i + 0.5) + size * 0.04));
  }
  // Safety pins in the four corners
  const pin = H * 0.045, inset = H * 0.11;
  for (const [x, y] of [[inset, inset], [W - inset, inset], [inset, H - inset], [W - inset, H - inset]]) {
    ctx.beginPath();
    ctx.arc(x, y, pin, 0, Math.PI * 2);
    ctx.fillStyle = '#b8bcc2';
    ctx.fill();
    ctx.lineWidth = pin * 0.45;
    ctx.strokeStyle = '#55595f';
    ctx.stroke();
  }
  ctx.restore();
}

// Paint the bib into the UV rect of a rider texture canvas of size `size`.
// The card is drawn upright at body proportions, then stretched into the rect.
function paintBibOnTexture(ctx, size, opts, makeCanvas) {
  const x = Math.round(BIB_UV.u0 * size), y = Math.round(BIB_UV.v0 * size);
  const w = Math.round(BIB_UV.u1 * size) - x, h = Math.round(BIB_UV.v1 * size) - y;
  const SS = 2; // supersample, then let drawImage filter it down
  const cw = Math.round(w * SS / BIB_UV_ASPECT), ch = h * SS;
  const card = makeCanvas(cw, ch);
  const cctx = card.getContext('2d');
  paintBibCard(cctx, cw, ch, opts);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(card, x, y, w, h);
  ctx.restore();
}

/* ── saddle plate ──────────────────────────────────────────────────────────
   A thin plate hung under the back of the saddle, in the stock road bike's bind
   space (metres; +X forward, +Y up, +Z to the rider's right). The saddle tail is at
   x 0.05, y 1.0; the seatpost taillight sits at x 0.12-0.15, y 0.90-0.95. */
const PLATE = { x: 0.050, yTop: 0.925, h: 0.075, w: 0.17, t: 0.004 };
// Mount: a clamp round the seatpost (axis runs from x 0.27, y 0.75 up to x 0.21,
// y 0.92), an arm back under the taillight, and a bracket on the plate's front.
const PLATE_MOUNT = {
  clamp: { x0: 0.211, x1: 0.239, y0: 0.871, y1: 0.893, z: 0.0135 },
  arm: { y0: 0.876, y1: 0.888, z: 0.006 },
  bracket: { t: 0.006, y0: 0.866, y1: 0.906, z: 0.022 },
};
// Texture layout. Faces use u 0.02-0.98 / v 0.53-0.954 (same aspect as the plate);
// the edges sample the dark band at v 0.985. Everything stays below v 0.5 so the bike
// shader's taillight glow (u >= 15/16, v <= 0.5) can never light the plate.
const PLATE_UV = { u0: 0.02, u1: 0.98, v0: 0.53, v1: 0.954, edge: [0.5, 0.985] };

// Mesh in the game's rider-mesh format: positions, normals, uvs, skin (per vertex
// 4 x u8 joint + 4 x f32 weight), indices. All vertices ride joint 0 (Bike.Main).
// Move the whole plate + mount by (dx, dy) in bike space. `post` moves the clamp
// along the arm (clampDx) and sizes it (clampR) for seatposts that are not where
// the stock bike's is; the arm stretches to reach it.
function shiftPlate(dx, dy, post = {}) {
  const P = { ...PLATE, x: PLATE.x + dx, yTop: PLATE.yTop + dy };
  const m = PLATE_MOUNT;
  const mid = (m.clamp.x0 + m.clamp.x1) / 2 + dx + (post.clampDx || 0);
  const half = post.clampR || (m.clamp.x1 - m.clamp.x0) / 2;
  const M = {
    clamp: { x0: mid - half, x1: mid + half, y0: m.clamp.y0 + dy, y1: m.clamp.y1 + dy, z: post.clampR || m.clamp.z },
    arm: { ...m.arm, y0: m.arm.y0 + dy, y1: m.arm.y1 + dy },
    bracket: { ...m.bracket, y0: m.bracket.y0 + dy, y1: m.bracket.y1 + dy },
  };
  return { P, M };
}
// Bike Type's bikes, measured from its builder. Its MTBs carry the stock saddle +
// light on a 15.8 mm-radius post that sits ~5 cm ahead of where the stock bike's
// post would be after the shift; its gravel bike is the stock bike stretched 4.5%.
const PLATE_POSTS = {
  TerraHardtail: { clampDx: -0.0506, clampR: 0.0195 },
  TerraFullSuspension: { clampDx: -0.0480, clampR: 0.0195 },
  TerraGravel: { clampDx: 0.004 },
};
// Bike Type's recumbent has no saddle or rear light: bolt the mount to the back
// of the seat shell instead (seat line passes x 0.22 at y 0.83), above the wheel.
const RECUMBENT_SHIFT = [-0.02, -0.05];

function plateMesh(P = PLATE, M = PLATE_MOUNT) {
  const pos = [], nrm = [], uv = [], idx = [];
  const x0 = P.x, x1 = P.x + P.t, y0 = P.yTop - P.h, y1 = P.yTop, z0 = -P.w / 2, z1 = P.w / 2;
  const U = PLATE_UV;
  const quad = (corners, n, uvs) => {
    const b = pos.length / 3;
    corners.forEach((c, i) => { pos.push(...c); nrm.push(...n); uv.push(...uvs[i]); });
    const [a, c1, c2] = corners;
    const e1 = [c1[0]-a[0], c1[1]-a[1], c1[2]-a[2]], e2 = [c2[0]-a[0], c2[1]-a[1], c2[2]-a[2]];
    const cr = [e1[1]*e2[2]-e1[2]*e2[1], e1[2]*e2[0]-e1[0]*e2[2], e1[0]*e2[1]-e1[1]*e2[0]];
    const ccw = cr[0]*n[0] + cr[1]*n[1] + cr[2]*n[2] > 0; // front faces are CCW
    idx.push(...(ccw ? [b, b+1, b+2, b, b+2, b+3] : [b, b+2, b+1, b, b+3, b+2]));
  };
  // Rear face (seen from behind): left of the viewer is -Z.
  quad([[x0,y1,z0],[x0,y1,z1],[x0,y0,z1],[x0,y0,z0]], [-1,0,0],
    [[U.u0,U.v0],[U.u1,U.v0],[U.u1,U.v1],[U.u0,U.v1]]);
  // Front face (seen from the front): left of the viewer is +Z.
  quad([[x1,y1,z1],[x1,y1,z0],[x1,y0,z0],[x1,y0,z1]], [1,0,0],
    [[U.u0,U.v0],[U.u1,U.v0],[U.u1,U.v1],[U.u0,U.v1]]);
  const e = [U.edge, U.edge, U.edge, U.edge];
  quad([[x0,y1,z0],[x1,y1,z0],[x1,y1,z1],[x0,y1,z1]], [0,1,0], e);
  quad([[x0,y0,z0],[x0,y0,z1],[x1,y0,z1],[x1,y0,z0]], [0,-1,0], e);
  quad([[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0]], [0,0,-1], e);
  quad([[x0,y0,z1],[x0,y1,z1],[x1,y1,z1],[x1,y0,z1]], [0,0,1], e);
  // Plain dark boxes for the mount.
  const box = (ax, bx, ay, by, az, bz) => {
    quad([[ax,ay,az],[ax,by,az],[ax,by,bz],[ax,ay,bz]], [-1,0,0], e);
    quad([[bx,ay,az],[bx,ay,bz],[bx,by,bz],[bx,by,az]], [1,0,0], e);
    quad([[ax,by,az],[bx,by,az],[bx,by,bz],[ax,by,bz]], [0,1,0], e);
    quad([[ax,ay,az],[ax,ay,bz],[bx,ay,bz],[bx,ay,az]], [0,-1,0], e);
    quad([[ax,ay,az],[bx,ay,az],[bx,by,az],[ax,by,az]], [0,0,-1], e);
    quad([[ax,ay,bz],[ax,by,bz],[bx,by,bz],[bx,ay,bz]], [0,0,1], e);
  };
  box(x1, x1 + M.bracket.t, M.bracket.y0, M.bracket.y1, -M.bracket.z, M.bracket.z);
  box(x1 + M.bracket.t, M.clamp.x0, M.arm.y0, M.arm.y1, -M.arm.z, M.arm.z);
  box(M.clamp.x0, M.clamp.x1, M.clamp.y0, M.clamp.y1, -M.clamp.z, M.clamp.z);
  const n = pos.length / 3;
  const skin = new Uint8Array(n * 20), dv = new DataView(skin.buffer);
  for (let i = 0; i < n; i++) dv.setFloat32(i * 20 + 4, 1, true); // joint 0, weight 1
  return { positions: new Float32Array(pos), normals: new Float32Array(nrm), uvs: new Float32Array(uv),
    skin, indices: new Uint16Array(idx) };
}

// Paint the plate texture (size x size): dark band for the edges, card on the face.
function paintPlateTexture(ctx, size, opts, makeCanvas) {
  const U = PLATE_UV;
  ctx.fillStyle = '#2a2a2a';
  ctx.fillRect(0, size / 2, size, size / 2);
  const x = Math.round(U.u0 * size), y = Math.round(U.v0 * size);
  const w = Math.round(U.u1 * size) - x, h = Math.round(U.v1 * size) - y;
  const SS = 2;
  const card = makeCanvas(w * SS, h * SS);
  paintBibCard(card.getContext('2d'), w * SS, h * SS, opts);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(card, x, y, w, h);
  ctx.restore();
}
