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
