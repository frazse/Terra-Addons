const add = (a, b) => a.map((v, i) => v + b[i]);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const mul = (a, n) => a.map(v => v * n);
const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const cross = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const unit = a => mul(a, 1 / (Math.hypot(...a) || 1));
const mix = (a, b, t) => add(a, mul(sub(b, a), t));
const PAINT = {
  frame: [0.03125, 0.03125], dark: [0.21875, 0.03125],
  metal: [0.53125, 0.03125], accent: [0.09375, 0.03125],
};
const JOINT = { frame: 0, crank: 1, left: 2, right: 3, steer: 4, front: 5, rear: 6, light: 7,
  // MTB suspension parts (see bikeRig / updateSuspension).
  fork: 8, swing: 9, rocker: 10, seatstay: 11, shockBody: 12, shaft: 13 };

function meshBuilder() {
  const mesh = { positions: [], normals: [], uvs: [], joints: [], weights: [], indices: [] };
  function vertex(p, n, material, joint) {
    mesh.positions.push(...p);
    mesh.normals.push(...n);
    mesh.uvs.push(...PAINT[material]);
    mesh.joints.push(joint, 0, 0, 0);
    mesh.weights.push(1, 0, 0, 0);
  }
  function tube(a, b, radius, material, joint = JOINT.frame, end = radius, sides = 10) {
    const axis = unit(sub(b, a));
    const u = unit(cross(axis, Math.abs(axis[2]) > .9 ? [0,1,0] : [0,0,1]));
    const v = cross(axis, u);
    const start = mesh.positions.length / 3;
    for (let i = 0; i < sides; i++) {
      const t = 2 * Math.PI * i / sides;
      const n = add(mul(u, Math.cos(t)), mul(v, Math.sin(t)));
      vertex(add(a, mul(n, radius)), n, material, joint);
      vertex(add(b, mul(n, end)), n, material, joint);
    }
    for (let i = 0; i < sides; i++) {
      const p = start + i*2, q = start + ((i+1)%sides)*2;
      mesh.indices.push(p,q,p+1,q,q+1,p+1);
      if (i > 0 && i < sides-1) mesh.indices.push(start,q,p,start+1,p+1,q+1);
    }
  }
  function torus(center, radius, section, halfWidth, material, joint) {
    const start = mesh.positions.length / 3;
    const rings = 48, sides = 8;
    for (let i = 0; i < rings; i++) {
      const a = i * 2 * Math.PI / rings;
      for (let j = 0; j < sides; j++) {
        const b = j * 2 * Math.PI / sides;
        const r = radius + section * Math.cos(b);
        vertex(add(center,[r*Math.cos(a),r*Math.sin(a),halfWidth*Math.sin(b)]),
          unit([Math.cos(a)*Math.cos(b)/section, Math.sin(a)*Math.cos(b)/section,
            Math.sin(b)/halfWidth]), material, joint);
      }
    }
    for (let i = 0; i < rings; i++) {
      for (let j = 0; j < sides; j++) {
        const p = start+i*sides+j, q = start+((i+1)%rings)*sides+j;
        const r = start+i*sides+(j+1)%sides, s = start+((i+1)%rings)*sides+(j+1)%sides;
        mesh.indices.push(p,q,r,q,s,r);
      }
    }
  }
  // Copy stock triangles (with their own UVs and joints), moved by delta.
  function paste(source, delta) {
    const start = mesh.positions.length / 3;
    for (let i = 0; i < source.positions.length/3; i++) {
      mesh.positions.push(...add(source.positions.slice(i*3,i*3+3),delta));
      mesh.normals.push(...source.normals.slice(i*3,i*3+3));
      mesh.uvs.push(...source.uvs.slice(i*2,i*2+2));
      mesh.joints.push(source.joints[i],0,0,0);
      mesh.weights.push(1,0,0,0);
    }
    for (const index of source.indices) mesh.indices.push(start+index);
  }
  // Two-sided surface through a grid of points (rows x columns).
  function sheet(rows, material, joint = JOINT.frame) {
    for (const flip of [1,-1]) {
      const start = mesh.positions.length / 3, cols = rows[0].length;
      rows.forEach((row,i) => row.forEach((p,k) => {
        const du = sub(rows[Math.min(i+1,rows.length-1)][k],rows[Math.max(i-1,0)][k]);
        const dv = sub(row[Math.min(k+1,cols-1)],row[Math.max(k-1,0)]);
        vertex(p,mul(unit(cross(dv,du)),flip),material,joint);
      }));
      for (let i = 0; i < rows.length-1; i++) for (let k = 0; k < cols-1; k++) {
        const a = start+i*cols+k, b = a+1, c = a+cols, d = c+1;
        if (flip > 0) mesh.indices.push(a,c,b,b,c,d); else mesh.indices.push(a,b,c,b,d,c);
      }
    }
  }
  return { mesh, tube, torus, paste, sheet };
}

function stockBikeGeometry(stock) {
  const primitive = stock.meshes[0].primitives[0];
  const positions = Float32Array.from(primitive.positions);
  const normals = Float32Array.from(primitive.normals);
  for (let i = 0; i < positions.length; i += 3) {
    const joint = primitive.skinIndices[i / 3 * 4];
    const x = positions[i], y = positions[i+1], z = positions[i+2];
    positions[i] = joint === JOINT.rear ? x : joint === JOINT.front ? x+.045*.987 : x*1.045;
    if (joint === JOINT.front || joint === JOINT.rear) {
      positions[i+2] *= 1.45;
      normals[i+2] /= 1.45;
    }
    if (joint === JOINT.steer && y < .93 && Math.abs(z) > .14) {
      const flare = Math.min(1, (.93-y)/.11) * Math.min(1, (Math.abs(z)-.14)/.05);
      positions[i+2] += Math.sign(z)*.046*flare;
    }
    normals.set(unit([normals[i]/(joint === JOINT.rear || joint === JOINT.front ? 1 : 1.045),normals[i+1],normals[i+2]]),i);
  }
  const main = stock.nodes[stock.scenes[stock.sceneIndex].nodes[0]];
  if (main?.name !== 'Bike Rig' || stock.skins[0].joints.length !== 8) throw new Error('Unsupported road bike rig');
  const nodes = stock.nodes.map(({name,children,translation,rotation,scale,mesh,skin}) => ({
    name, ...(children.length && {children}), ...(translation && {translation:[...translation]}),
    ...(rotation && {rotation}), ...(scale && {scale}), ...(mesh >= 0 && {mesh}), ...(skin >= 0 && {skin}),
  }));
  // Move each stock joint's bind pivot with the elongated mesh. Convert
  // world-space translation to each parent's original bind-space axes.
  const root = nodes[stock.scenes[stock.sceneIndex].nodes[0]];
  const inverse = Float32Array.from(stock.skins[0].inverseBindMatrices);
  const parents = new Map(nodes.flatMap((node,i) => (node.children ?? []).map(child => [child,i])));
  const inverseByNode = new Map(stock.skins[0].joints.map((node,i) => [node,inverse.slice(i*16,i*16+16)]));
  const shift = node => .045*inverseRig(inverseByNode.get(node))[12];
  root.translation[0] *= 1.045;
  for (const [node, bind] of inverseByNode) {
    const delta = shift(node);
    const parent = parents.get(node);
    const localShift = delta - (inverseByNode.has(parent) ? shift(parent) : .045*main.translation[0]);
    const parentInverse = inverseByNode.get(parent) ?? boneMatrix([0,0,0],true);
    nodes[node].translation = add(nodes[node].translation ?? [0,0,0],matrixVector(parentInverse,[localShift,0,0]));
    const i = stock.skins[0].joints.indexOf(node);
    for (let row=0; row<3; row++) inverse[i*16+12+row] -= bind[row]*delta;
  }
  return {
    mesh:{ positions,normals,uvs:primitive.uvs,joints:primitive.skinIndices,weights:primitive.skinWeights,indices:primitive.indices },
    nodes, roots:stock.scenes[stock.sceneIndex].nodes, joints:stock.skins[0].joints, inverse,
    extraMeshes:stock.meshes.slice(1).map(entry => entry.primitives[0]),
  };
}

// Mountain bikes, modelled on Scott's size-M geometry (metres, rear axle at
// x=0, ground at y=0). The Spark is modelled at ~25% sag: its static 42 mm BB
// drop sits ~18 mm lower when ridden, so its cranks land where the rider expects.
const MTB = {
  // Canyon Exceed CFR (size M): 100 mm fork, seatstays sweeping into the top
  // tube. Contact points (crank, saddle height, bar) kept from the previous
  // build (fit) so the rider doesn't move.
  'Hardtail MTB': {
    // chainstay 435 (Canyon's XL value) for a little more rear tyre clearance.
    name:'Terra.Hardtail', postAngle:Math.atan2(.430,.112)*180/Math.PI, hta:67, reach:.447, stack:.613, chainstay:.435, drop:.056,
    headTube:.105, offset:.044, seatTube:.455, travel:.100, stanchion:.016,
    fit:{hta:67.9, reach:.442, stack:.605, stem:.080},
  },
  // Canyon Lux World Cup CFR (size M): 120 mm fork, shock under the top tube
  // driven by a seat-tube rocker. The crank (chainstay/drop), saddle and bar
  // are the previous build's contact points (fit) so the rider doesn't move;
  // the frame is built between them with the Lux's head tube (66°, 455/597).
  'Full-suspension MTB': {
    name:'Terra.FullSuspension', postAngle:72.6, hta:66, reach:.455, stack:.597, chainstay:.4375, drop:.060,
    headTube:.095, offset:.044, seatTube:.44, travel:.120, stanchion:.017,
    fit:{hta:67.2, reach:.441, stack:.6025, stem:.080},
  },
};
const MTB_WHEEL = .372, MTB_SADDLE = [.27,.99,0], MTB_BAR = .74;
const mtbCache = new Map();
// Measured from the game's stock road bike at load time (see stockReference).
let STOCK_REF = null;
// The stock road bike's saddle, seatpost clamp and brake light (see stockSaddle).
let STOCK_SADDLE = null;
const SADDLE_DROP = .015; // sits this much lower than on the road bike
// Rider and saddle sit this much lower again (along the seat tube) so the knee
// keeps ~30° of bend at the bottom of the stroke instead of the stock ~20°.
const HIP_DROP = .016;

// Triangles of the road bike's saddle + clamp (frame joint, above the post)
// and its brake light (light joint), in stock bike coordinates.
function stockSaddle(primitive, crankX) {
  const P = primitive.positions, N = primitive.normals, UV = primitive.uvs;
  const J = primitive.skinIndices, I = primitive.indices;
  const keep = v => J[v*4] === JOINT.light || (J[v*4] === JOINT.frame && P[v*3] < crankX && P[v*3+1] > .905);
  const map = new Map(), out = {positions:[],normals:[],uvs:[],joints:[],indices:[]};
  for (let t = 0; t < I.length; t += 3) {
    const tri = [I[t],I[t+1],I[t+2]];
    if (!tri.every(keep)) continue;
    for (const v of tri) {
      if (!map.has(v)) {
        map.set(v,out.joints.length);
        out.positions.push(P[v*3],P[v*3+1],P[v*3+2]);
        out.normals.push(N[v*3],N[v*3+1],N[v*3+2]);
        out.uvs.push(UV[v*2],UV[v*2+1]);
        out.joints.push(J[v*4]);
      }
      out.indices.push(map.get(v));
    }
  }
  // Seatpost clamp: the lowest saddle-assembly point.
  let bottom = Infinity, x = 0, n = 0;
  for (let i = 0; i < out.joints.length; i++) if (out.joints[i] === JOINT.frame) bottom = Math.min(bottom,out.positions[i*3+1]);
  for (let i = 0; i < out.joints.length; i++) {
    if (out.joints[i] === JOINT.frame && out.positions[i*3+1] < bottom+.012) { x += out.positions[i*3]; n++; }
  }
  return out.indices.length > 30 && n ? {...out,clamp:[x/n,bottom,0]} : null;
}

// Bind positions of the stock road bike's crank and saddle top. The game poses
// the rider for this bike, so the MTBs line the rider up against it.
function stockReference(stock) {
  const inverse = stock.skins[0].inverseBindMatrices;
  const at = j => inverseRig(Array.from(inverse.slice(j*16,j*16+16))).slice(12,15);
  const crank = at(JOINT.crank);
  const primitive = stock.meshes[0].primitives[0];
  const P = primitive.positions, J = primitive.skinIndices;
  let top = -Infinity;
  for (let i=0; i<P.length/3; i++) {
    if (J[i*4] === JOINT.frame && P[i*3] < crank[0]) top = Math.max(top,P[i*3+1]);
  }
  let x = 0, n = 0;
  for (let i=0; i<P.length/3; i++) {
    if (J[i*4] === JOINT.frame && P[i*3] < crank[0] && P[i*3+1] > top-.01) { x += P[i*3]; n++; }
  }
  const saddle = [x/n,top,0];
  const sane = [...crank,...saddle].every(Number.isFinite) && saddle[1]-crank[1] > .4 && saddle[1]-crank[1] < 1;
  if (sane) {
    try { STOCK_SADDLE = stockSaddle(primitive,crank[0]); } catch { STOCK_SADDLE = null; }
  }
  return sane ? {crank:[crank[0],crank[1],0],saddle} : null;
}

function mtbGeometry(type) {
  if (mtbCache.has(type)) return mtbCache.get(type);
  const g = MTB[type], rad = Math.PI/180;
  const crank = [Math.sqrt(g.chainstay**2-g.drop**2),MTB_WHEEL-g.drop,0];
  const head = add(crank,[g.reach,g.stack,0]);
  const down = [Math.cos(g.hta*rad),-Math.sin(g.hta*rad),0]; // steering axis, toward the axle
  const up = mul(down,-1);
  const forward = [Math.sin(g.hta*rad),Math.cos(g.hta*rad),0];
  // Steering-axis length that puts the offset front axle at wheel height.
  const along = (MTB_WHEEL-head[1]-g.offset*forward[1])/down[1];
  const front = add(add(head,mul(down,along)),mul(forward,g.offset));
  const lowerHead = add(head,mul(down,g.headTube));
  const crown = add(lowerHead,mul(down,.012));
  const steerTop = add(head,mul(up,.035));
  // One-piece cockpit: -25° stem, flat 740 mm bar, 8° backsweep. The bar clamp
  // comes from the fit geometry; the stem then runs from this frame's steerer.
  const fit = g.fit || g, fitRad = fit.hta*rad;
  const fitTop = add(add(crank,[fit.reach,fit.stack,0]),[-.035*Math.cos(fitRad),.035*Math.sin(fitRad),0]);
  const stemAngle = (90-fit.hta-25)*rad;
  const clamp = add(fitTop,[fit.stem*Math.cos(stemAngle),fit.stem*Math.sin(stemAngle),0]);
  const bar = z => add(clamp,[-Math.max(0,Math.abs(z)-.06)*Math.tan(8*rad),0,z]);
  const gripZ = MTB_BAR/2-.065;
  const riderShift = STOCK_REF ? sub(crank,STOCK_REF.crank) : [0,0,0];
  // Saddle top where the shifted rider sits (the saddle tube is .018 thick).
  const saddle = STOCK_REF ? add(add(STOCK_REF.saddle,riderShift),[0,-.018,0]) : MTB_SADDLE;
  const seatLine = unit(sub(saddle,crank));
  const collar = add(crank,mul(seatLine,g.seatTube));
  const geometry = {...g,crank,head,front,rear:[0,MTB_WHEEL,0],down,up,forward,along,lowerHead,
    crown,steerTop,clamp,bar,gripZ,seatLine,collar,saddle,riderShift,riderDrop:[HIP_DROP/Math.tan(g.postAngle*rad),-HIP_DROP,0],hand:add(bar(gripZ),[-.050,.030,0])};
  mtbCache.set(type,geometry);
  return geometry;
}

// Seatpost along the seat tube line from the frame's top; the road bike's
// saddle (with its brake light) sits on it, SADDLE_DROP lower than on the road bike.
function saddleOnPost(g, tube, paste, top, postDir) {
  const lift = g.riderShift[1]-SADDLE_DROP-HIP_DROP;
  const clampY = STOCK_SADDLE.clamp[1]+lift;
  const postTop = add(top,mul(postDir,(clampY+.006-top[1])/postDir[1]));
  tube(add(top,mul(postDir,-.03)),postTop,.0158,'dark');
  paste(STOCK_SADDLE,[postTop[0]-STOCK_SADDLE.clamp[0],lift,0]);
}

function mountainBikeFrame(type, tube, paste) {
  const g = mtbGeometry(type);
  const suspension = type === 'Full-suspension MTB';
  const {crank,head,rear,up,down,lowerHead,collar,seatLine} = g;
  // Head tube: tapered 1.5" lower to 1 1/8" upper.
  tube(add(lowerHead,mul(down,.010)),add(head,mul(up,.006)),.031,'frame',JOINT.frame,.025);
  const ttFront = add(head,mul(down,.022));
  const dtFront = add(lowerHead,mul(up,.022));
  let seat = g.saddle;
  if (suspension) {
    // Frame points traced off Canyon's side photo (metres from the BB).
    const P = (x,y) => add(crank,[x,y,0]);
    // The upper seat tube and the seatpost share one straight line (72.6° on the photo).
    const postDir = [-Math.cos(72.6*Math.PI/180),Math.sin(72.6*Math.PI/180),0];
    const seatLow = P(.004,.111), pivot = P(-.007,.238), top = P(-.083,.409);
    const cluster = add(top,mul(postDir,-.074));
    // Seat tube: near-vertical below the rocker, kinking back to the collar.
    tube(add(crank,[0,-.010,0]),seatLow,.032,'frame',JOINT.frame,.030);
    tube(seatLow,pivot,.030,'frame',JOINT.frame,.026);
    tube(pivot,cluster,.026,'frame',JOINT.frame,.022);
    tube(cluster,top,.022,'frame',JOINT.frame,.019);
    // Top tube from the seat cluster to the head tube.
    tube(cluster,ttFront,.022,'frame',JOINT.frame,.027);
    // Down tube dips to a low knee ahead of the BB, then runs into it.
    const knee = P(.152,.055);
    tube(add(crank,[-.010,-.008,0]),knee,.030,'frame',JOINT.frame,.032);
    tube(knee,dtFront,.032,'frame',JOINT.frame,.029);
    // Rocker on the seat tube: rear arm takes the seatstays, upper arm the shock.
    const stayEye = P(-.062,.249), shockEye = P(0,.277);
    const K = JOINT.rocker;
    for (const z of [-.032,.032]) {
      tube(add(pivot,[0,0,z]),add(stayEye,[0,0,z]),.010,'dark',K);
      tube(add(pivot,[0,0,z]),add(shockEye,[0,0,z]),.010,'dark',K);
      tube(add(stayEye,[0,0,z]),add(shockEye,[0,0,z]),.007,'dark',K);
    }
    for (const p of [pivot,shockEye]) tube(add(p,[0,0,-.042]),add(p,[0,0,.042]),.007,'metal',K);
    // Seatstay eye: a short bolt per side (rocker plate to stay), no through-axle.
    for (const side of [-1,1]) tube(add(stayEye,[0,0,side*.026]),add(stayEye,[0,0,side*.050]),.007,'metal',K);
    // Shock: front eye on a lug under the top tube, air can forward, shaft to the rocker.
    const shockFront = P(.180,.395);
    const ttAt = mix(cluster,ttFront,(shockFront[0]-cluster[0])/(ttFront[0]-cluster[0]));
    tube(ttAt,add(shockFront,[0,.010,0]),.018,'frame',JOINT.frame,.014);
    tube(add(shockFront,[0,0,-.020]),add(shockFront,[0,0,.020]),.008,'metal');
    const axis = unit(sub(shockEye,shockFront));
    const canEnd = add(shockFront,mul(axis,.105));
    tube(add(shockFront,mul(axis,.012)),canEnd,.022,'metal',JOINT.shockBody,.022);
    tube(add(shockFront,mul(axis,.030)),add(shockFront,mul(axis,.060)),.0125,'dark',JOINT.shockBody,.0125);
    // The shaft starts inside the can so it can slide in under compression.
    tube(add(canEnd,mul(axis,-.030)),add(shockEye,mul(axis,-.012)),.014,'metal',JOINT.shaft);
    tube(add(canEnd,mul(axis,.010)),add(canEnd,mul(axis,.025)),.016,'dark',JOINT.shaft);
    tube(add(shockEye,[0,0,-.016]),add(shockEye,[0,0,.016]),.009,'metal',JOINT.shaft);
    // Chainstays pivot just above the BB (flip-chip).
    const stayPivot = P(0,.083);
    tube(crank,stayPivot,.026,'frame',JOINT.frame,.022);
    tube(add(stayPivot,[0,0,-.032]),add(stayPivot,[0,0,.032]),.010,'metal');
    for (const z of [-.067,.067]) {
      const dropout = add(rear,[0,0,z*1.1]);
      tube(dropout,add(stayPivot,[0,0,z*.54]),.015,'frame',JOINT.swing,.018);
      tube(dropout,add(stayEye,[0,0,z*.63]),.012,'frame',JOINT.seatstay,.013);
    }
    g.links = {stayPivot,pivot,stayEye,shockEye,shockFront};
    // Seatpost at Canyon's angle; the road bike's saddle sits on top of it
    // (its clamp on the post), slightly lower than on the road bike.
    if (STOCK_SADDLE) saddleOnPost(g,tube,paste,top,postDir);
    else {
      const postTop = add(top,mul(postDir,(g.saddle[1]-.022-top[1])/postDir[1]));
      tube(add(top,mul(postDir,-.03)),postTop,.0158,'dark');
      tube(add(postTop,[-.018,-.004,0]),add(postTop,[.018,.004,0]),.012,'dark');
      seat = [postTop[0]-.010,g.saddle[1],0];
      for (const z of [-.020,.020]) tube(add(seat,[-.060,-.016,z]),add(seat,[.050,-.016,z]),.0035,'metal');
    }
  } else {
    // Frame points traced off Canyon's Exceed side photo (metres from the BB).
    const P = (x,y) => add(crank,[x,y,0]);
    const top = P(-.112,.430), ttRear = P(-.081,.413), stayTop = P(-.074,.403);
    const postDir = unit(sub(top,crank));
    tube(add(crank,[0,-.010,0]),top,.031,'frame',JOINT.frame,.019);
    tube(ttRear,ttFront,.021,'frame',JOINT.frame,.026);
    // Down tube with a short bend into the BB.
    const knee = P(.075,.085);
    tube(add(crank,[-.006,-.010,0]),knee,.031,'frame',JOINT.frame,.033);
    tube(knee,dtFront,.033,'frame',JOINT.frame,.029);
    for (const z of [-.067,.067]) {
      const dropout = add(rear,[0,0,z*1.1]);
      tube(dropout,add(crank,[-.035,.005,z*.45]),.014,'frame',JOINT.frame,.012);
      // Seatstays sweep up past the seat tube into the top tube.
      tube(dropout,add(stayTop,[0,0,z*.33]),.010,'frame',JOINT.frame,.014);
    }
    if (STOCK_SADDLE) saddleOnPost(g,tube,paste,top,postDir);
    else {
      tube(add(top,mul(postDir,-.03)),add(seat,[0,-.02,0]),.0158,'dark');
      for (const z of [-.037,0,.037]) {
        tube(add(seat,[-.096,0,z]),add(seat,[.018,-.003,z*.58]),.018,'dark');
        tube(add(seat,[.018,-.003,z*.58]),add(seat,[.080,-.011,z*.24]),.018,'dark',JOINT.frame,.010);
      }
    }
  }
  // Bottom bracket shell.
  tube(add(crank,[0,0,-.038]),add(crank,[0,0,.038]),.024,'frame');
  return g;
}

function mountainBikeFront(g, tube) {
  const {front,up,down,forward,crown,head,steerTop,clamp,bar,gripZ} = g;
  const s = JOINT.steer;
  // Fork: legs parallel to the steering axis, offset forward at the crown.
  const axleToCrown = g.along-g.headTube-.012;
  const legTop = add(front,mul(up,axleToCrown));
  // Lowers top out ~80% of travel below the crown (fork at sag).
  const sealAlong = axleToCrown-g.travel*.75-.03;
  const seal = add(front,mul(up,sealAlong));
  // Stanchions 128 mm apart (Boost 110 lowers sit just outside the hub).
  const half = .064;
  // Crown: a solid bridge across the stanchion tops, swept up to the steerer.
  tube(add(legTop,[0,0,-half-.012]),add(legTop,[0,0,half+.012]),.021,'dark',s,.021);
  for (const z of [-half,half]) {
    tube(add(crown,[0,0,z*.25]),add(legTop,[0,0,z*.8]),.022,'dark',s,.024);
    tube(add(legTop,[0,0,z]),add(seal,[0,0,z]),g.stanchion,'metal',s);
    tube(add(seal,[0,0,z]),add(front,[0,0,z]),g.stanchion+.007,'dark',JOINT.fork,.018);
  }
  // The arch bows forward around the tyre (radius ~.375) instead of through it.
  const archAlong = sealAlong;
  const archAhead = Math.max(.03,Math.sqrt(Math.max(0,.382**2-(archAlong+.012)**2))+.012);
  const archAt = (ahead,z) => add(add(add(front,mul(up,archAlong)),mul(forward,ahead)),[0,0,z]);
  for (const side of [-1,1]) {
    tube(archAt(.012,side*half),archAt(archAhead*.7,side*half*.72),.011,'dark',JOINT.fork,.011);
    tube(archAt(archAhead*.7,side*half*.72),add(archAt(archAhead,0),mul(up,.012)),.011,'dark',JOINT.fork,.012);
  }
  // Steerer, spacers and integrated bar/stem.
  tube(add(head,mul(up,.004)),steerTop,.019,'dark',s);
  tube(steerTop,clamp,.019,'dark',s,.017);
  tube(bar(-.06),bar(.06),.0159,'dark',s);
  for (const side of [-1,1]) {
    const end = bar(side*MTB_BAR/2);
    tube(bar(side*.06),end,.0115,'dark',s,.011);
    tube(bar(side*(MTB_BAR/2-.13)),end,.016,'dark',s);
    const lever = bar(side*(gripZ-.09));
    tube(lever,add(lever,[.058,-.028,side*.045]),.006,'metal',s);
  }
}

// Drivetrain and brakes: 1x12 with a 34T ring, 10-52T cassette, rear
// derailleur, 180/160 mm six-arm rotors and two-piston calipers.
const CASSETTE = [52,42,36,32,28,24,21,18,16,14,12,10];
const sprocket = teeth => teeth*.0127/(2*Math.PI);

function mountainBikeDrivetrain(g, tube, torus, left, right) {
  const {crank,rear,front,up,forward} = g;
  const R = JOINT.rear, F = JOINT.front, C = JOINT.crank;
  // Rear-end parts ride on the swingarm (a hardtail's never moves).
  const B = g.links ? JOINT.swing : JOINT.frame;
  for (const [center,joint,radius] of [[front,F,.090],[rear,R,.080]]) {
    const z = -.052, hub = add(center,[0,0,z]);
    torus(hub,radius-.009,.009,.0011,'metal',joint);
    torus(hub,.024,.006,.003,'dark',joint);
    for (let i=0; i<6; i++) {
      const a = i*Math.PI/3, b = a+.5;
      tube(add(hub,[.024*Math.cos(a),.024*Math.sin(a),0]),
        add(hub,[(radius-.016)*Math.cos(b),(radius-.016)*Math.sin(b),0]),.0035,'metal',joint,.0035,4);
    }
  }
  // Calipers: post mount behind the fork leg, flat mount on the chainstay.
  const caliper = (center,radius,dir,joint) => {
    const at = add(center,add(mul(dir,radius-.006),[0,0,-.052]));
    const tangent = [-dir[1],dir[0],0];
    tube(add(at,mul(tangent,-.026)),add(at,mul(tangent,.026)),.013,'dark',joint,.013,8);
    tube(add(at,[0,0,-.010]),add(at,[0,0,.010]),.015,'dark',joint,.015,8);
  };
  caliper(front,.090,unit(sub(mul(up,.55),forward)),JOINT.fork);
  caliper(rear,.080,unit([.92,.40,0]),B);
  // Chainring with spider and teeth, drive side.
  const ring = sprocket(34), rz = .048, ringCenter = add(crank,[0,0,rz]);
  torus(ringCenter,ring-.010,.008,.0022,'dark',C);
  for (let i=0; i<34; i++) {
    const a = 2*Math.PI*i/34;
    tube(add(ringCenter,[(ring-.003)*Math.cos(a),(ring-.003)*Math.sin(a),0]),
      add(ringCenter,[(ring+.004)*Math.cos(a),(ring+.004)*Math.sin(a),0]),.0022,'dark',C,.0012,4);
  }
  for (let i=0; i<4; i++) {
    const a = Math.PI/4+i*Math.PI/2;
    tube(add(ringCenter,[0,0,.006]),add(ringCenter,[(ring-.016)*Math.cos(a),(ring-.016)*Math.sin(a),0]),
      .007,'dark',C,.005,6);
  }
  // Cassette: 52T inboard to 10T outboard.
  CASSETTE.forEach((teeth,i) => {
    torus(add(rear,[0,0,.024+i*.0037]),sprocket(teeth)-.003,.0035,.0010,'metal',R);
  });
  torus(add(rear,[0,0,.024]),sprocket(52)-.02,.012,.0015,'metal',R);
  // Rear derailleur hanging below the cassette.
  const dz = .066;
  const knuckle = add(rear,[.006,-.020,dz+.012]);
  const upper = add(rear,[-.004,-.072,dz]), lower = add(rear,[.030,-.150,dz]);
  tube(add(rear,[0,0,dz+.008]),knuckle,.010,'dark',B);
  tube(knuckle,add(upper,[0,.022,.006]),.014,'dark',B,.011);
  for (const p of [upper,lower]) torus(p,.012,.004,.004,'dark',B);
  for (const side of [-.007,.007]) tube(add(upper,[0,0,side]),add(lower,[0,0,side]),.008,'dark',B,.010);
  // Chain on the 24T cog.
  const cog = sprocket(24), cz = .024+5*.0037;
  const link = (a,b) => tube(a,b,.0032,'metal',B,.0032,6);
  link(add(crank,[0,ring,rz]),add(rear,[0,cog,cz]));
  link(add(rear,[0,-cog,cz]),add(upper,[-.010,.008,cz-dz]));
  link(add(upper,[.012,-.004,0]),add(lower,[-.012,.004,0]));
  link(add(lower,[.004,-.012,0]),add(crank,[0,-ring,rz]));
  // Crank arms, spindle and pedals laid out like the stock road bike's
  // (arms at z ±.054+, flat 21 mm pedals spanning z .039-.137) so the
  // game's feet sit on them the same way.
  const armZ = .060;
  tube(add(crank,[0,0,-armZ]),add(crank,[0,0,armZ]),.012,'metal',C);
  for (const [pedal,joint] of [[left,JOINT.left],[right,JOINT.right]]) {
    const side = Math.sign(pedal[2]);
    tube(add(crank,[0,0,side*armZ]),[pedal[0],pedal[1],side*armZ],.012,'dark',C,.009);
    const at = z => [pedal[0],pedal[1],side*z];
    tube(at(armZ-.004),at(.137),.005,'metal',joint);
    // Flat body: fore/aft rails either side of the axle, 21 mm thick overall.
    for (const fa of [-.011,.011]) tube(add(at(.068),[fa,0,0]),add(at(.134),[fa,0,0]),.0065,'dark',joint,.0065,6);
    for (const z of [.068,.134]) tube(add(at(z),[-.016,0,0]),add(at(z),[.016,0,0]),.006,'dark',joint,.006,6);
  }
}

// Cruzbike S40 (front-wheel drive, moving bottom bracket). Frame from the
// maker's side photo: 1130 mm wheelbase, 71° steering axis, 30 mm rake, 40°
// backrest, ~610 mm seat low point, 700x32c wheels. The boom/BB and bar are
// set for the game rider (1.81 m): ~25° knee bend at full extension.
const S40 = (() => {
  const rad = Math.PI/180, hta = 71*rad, back = 40*rad;
  const up = [-Math.cos(hta),Math.sin(hta),0], down = mul(up,-1);
  const forward = [Math.sin(hta),Math.cos(hta),0];
  const rear = [0,.344,0], front = [1.13,.344,0];
  const axis = sub(front,mul(forward,.030));
  const on = s => add(axis,mul(up,s));
  const rest = [-Math.cos(back),Math.sin(back),0];
  return { rear, front, up, down, forward, on, rest,
    crown:on(.33), headLow:on(.34), headTop:on(.52), steerTop:on(.70),
    // Pedal axle from the ankle in the foot frame: under the ball of the foot,
    // sole (105 mm) plus the pedal body radius (16 mm).
    crank:[1.259,.975,0], hip:[.52,.72,0], pedalSole:[.105,-.122,0],
    barCenter:[.67,1.19,0],
    // Hoods: a short post per side held in a handshake grip (palm in, thumb
    // on top, wrist straight). grip = post centre (+z side), reach = the
    // forearm-ish direction the fingers point, post = the post axis (up).
    grip:[.61,1.30,.185], reach:unit([.88,.47,0]), post:unit([-.226,.972,0]),
    // Seat centre line, front edge of the pan to the top of the backrest.
    seat:[[.74,.752,0],[.65,.676,0],[.56,.628,0],[.48,.634,0],[.40,.68,0],[.30,.764,0],[.18,.865,0],[.07,.957,0]],
    seatWidth:[.25,.29,.30,.31,.33,.34,.34,.31],
    headrest:[-.075,1.17,0],
    // Stopped: left ankle on the ground, ahead of the seat and outside the wheel.
    footDown:[.80,.105,-.32] };
})();
const RECUMBENT = S40;

function curve(points, steps = 6) {
  // Catmull-Rom through the points.
  const out = [];
  for (let i = 0; i < points.length-1; i++) {
    const p0 = points[Math.max(0,i-1)], p1 = points[i], p2 = points[i+1], p3 = points[Math.min(points.length-1,i+2)];
    for (let k = 0; k < steps; k++) {
      const t = k/steps, t2 = t*t, t3 = t2*t;
      out.push(p1.map((_,c) => .5*(2*p1[c]+(-p0[c]+p2[c])*t+(2*p0[c]-5*p1[c]+4*p2[c]-p3[c])*t2+(-p0[c]+3*p1[c]-3*p2[c]+p3[c])*t3)));
    }
  }
  out.push(points[points.length-1]);
  return out;
}

function recumbentFrame(tube, torus, sheet) {
  const g = S40, F = JOINT.frame, S = JOINT.steer;
  const path = (points, r0, r1, material, joint, sides = 10) => {
    const c = curve(points);
    for (let i = 0; i < c.length-1; i++)
      tube(c[i],c[i+1],r0+(r1-r0)*i/(c.length-1),material,joint,r0+(r1-r0)*(i+1)/(c.length-1),sides);
  };
  // Hydroformed main frame: head tube, down and back under the seat. Two
  // overlapping tubes give the tall oval section.
  const main = [add(g.headTop,[.012,-.03,0]),[.90,.676,0],[.78,.598,0],[.64,.552,0],[.50,.536,0],[.41,.542,0]];
  for (const dy of [-.012,.012]) path(main.map(p => add(p,[0,dy,0])),.034,.026,'frame',F,12);
  tube(g.headLow,g.headTop,.024,'frame',F,.024,12);
  // Rear triangle: lower stays from the frame end, seat stays up to the seat.
  for (const side of [-1,1]) {
    const drop = add(g.rear,[0,0,side*.062]);
    tube(add([.42,.54,0],[0,0,side*.022]),drop,.016,'frame',F,.011);
    tube(drop,[.25,.775,side*.07],.011,'frame',F,.013);
    tube(drop,add(drop,[.03,.012,0]),.014,'frame',F,.014);
  }
  tube([.25,.775,-.07],[.25,.775,.07],.010,'frame');
  // Seat mounts on the frame under the pan.
  for (const x of [.47,.60]) tube([x,.56,0],[x,x < .5 ? .60 : .625,0],.010,'metal');
  // Carbon shell with a mesh cushion on top, dished to the sides.
  const line = curve(g.seat,5), widths = curve(g.seatWidth.map(w => [w,0,0]),5).map(w => w[0]);
  const rows = (lift, scale) => line.map((c,i) => {
    const t = unit(sub(line[Math.min(i+1,line.length-1)],line[Math.max(i-1,0)]));
    const n = [-t[1],t[0],0];
    const row = [];
    for (let k = 0; k <= 8; k++) {
      const v = -1+k/4, w = widths[i]*scale/2;
      row.push(add(add(c,[0,0,v*w]),mul(n,lift+.045*v*v)));
    }
    return row;
  });
  sheet(rows(-.022,1),'dark',F);
  sheet(rows(-.004,.92),'dark',F);
  const edge = rows(-.013,1);
  for (const k of [0,8]) for (let i = 0; i < edge.length-1; i++) tube(edge[i][k],edge[i+1][k],.010,'dark',F,.010,6);
  for (let k = 0; k < 8; k++) for (const i of [0,edge.length-1]) tube(edge[i][k],edge[i][k+1],.010,'dark',F,.010,6);
  // Headrest on a stalk from the top of the backrest.
  const top = g.seat[g.seat.length-1];
  tube(add(top,mul([.643,.766,0],-.02)),add(g.headrest,[-.03,-.06,0]),.009,'metal');
  const pad = [];
  for (let i = 0; i <= 3; i++) {
    const row = [];
    for (let k = 0; k <= 6; k++) {
      const v = -1+k/3;
      row.push(add(g.headrest,[-.02*v*v+.012*(i-1.5)*(i-1.5)*.3,(i-1.5)*.035,v*.085]));
    }
    pad.push(row);
  }
  sheet(pad,'dark',F);
  // Steering: head tube bearing, fork, and the front triangle that carries the
  // bottom bracket (boom, chainstays) all turn with the bars.
  tube(add(g.headTop,mul(g.up,-.004)),g.steerTop,.016,'dark',S);
  for (const side of [-1,1]) {
    const crown = add(g.crown,[0,0,side*.048]), axle = add(g.front,[0,0,side*.054]);
    tube(add(g.crown,[0,0,side*.005]),crown,.016,'dark',S);
    tube(crown,axle,.016,'dark',S,.011);
    tube(add(g.crank,[0,0,side*.034]),axle,.015,'dark',S,.012);
  }
  tube(add(g.crown,[0,0,-.054]),add(g.crown,[0,0,.054]),.016,'dark',S);
  // Boom and bar: one sweep from the bottom bracket, through the steerer
  // clamp, up and back to the bar centre.
  const clamp = add(g.steerTop,mul(g.up,.012));
  path([add(g.crank,[.03,-.004,0]),g.crank,mix(g.crank,clamp,.55),clamp,mix(clamp,g.barCenter,.55),add(g.barCenter,[.01,-.01,0]),g.barCenter],.022,.014,'dark',S);
  tube(add(g.crank,[0,0,-.040]),add(g.crank,[0,0,.040]),.023,'dark',S);
  tube(add(clamp,mul(g.up,-.03)),add(clamp,mul(g.up,.02)),.024,'dark',S);
  for (const side of [-1,1]) {
    const z = v => [v[0],v[1],side*v[2]];
    const center = z(g.grip), top = add(center,mul(g.post,.05)), bottom = add(center,mul(g.post,-.075));
    // Bar out and back from the centre to the top of the hood.
    path([g.barCenter,z([g.barCenter[0]-.005,g.barCenter[1]+.03,.09]),add(top,[.03,.01,-side*.035]),top],.013,.012,'dark',S);
    // Hood post (taped), with a short forward hook at the bottom.
    tube(add(top,mul(g.post,.012)),bottom,.016,'dark',S,.016,12);
    path([bottom,add(bottom,add(mul(g.post,-.015),mul(g.reach,.012))),add(bottom,add(mul(g.post,-.02),mul(g.reach,.045)))],.013,.012,'dark',S);
    // Brake lever: from the hood top, out in front of the fingers and down.
    const pivot = add(top,mul(g.reach,.03));
    tube(add(top,mul(g.post,.01)),pivot,.010,'dark',S,.009);
    tube(pivot,add(add(pivot,mul(g.reach,.045)),mul(g.post,-.10)),.005,'metal',S,.004);
  }
  // Disc calipers.
  tube(add(g.front,[-.07,.05,-.06]),add(g.front,[-.02,.08,-.06]),.012,'dark',S);
  tube(add(g.rear,[.055,.055,-.07]),add(g.rear,[.09,.035,-.07]),.012,'dark',F);
  // Drivetrain on the front wheel: cassette, derailleur, chain.
  for (let i = 0; i < 6; i++) torus(add(g.front,[0,0,.022+i*.005]),.045-i*.004,.004,.0018,'metal',JOINT.front);
  const ring = .085, cog = .035, cz = .060;
  const mech = add(g.front,[.03,-.085,cz]);
  tube(add(g.front,[0,0,cz]),mech,.006,'dark',S);
  for (const d of [[0,0],[-.02,-.07]]) torus(add(mech,[d[0],d[1],0]),.016,.004,.003,'dark',S);
  for (const dz of [-.008,.008]) tube(add(mech,[0,0,dz]),add(mech,[-.02,-.07,dz]),.006,'dark',S,.006,6);
  const from = sub(g.front,g.crank), dir = unit(from), n = [-dir[1],dir[0],0];
  const link = (a,b) => tube(a,b,.003,'metal',S,.003,4);
  link(add(add(g.crank,mul(n,ring)),[0,0,.043]),add(add(g.front,mul(n,cog)),[0,0,cz]));
  link(add(add(g.crank,mul(n,-ring)),[0,0,.043]),add(add(mech,[0,.016,0]),[0,0,0]));
}

function customBikeGeometry(type) {
  const recumbent = type === 'Recumbent';
  const { mesh, tube, torus, paste, sheet } = meshBuilder();
  const mtb = recumbent ? null : mtbGeometry(type);
  const rear = recumbent ? S40.rear : mtb.rear;
  const front = recumbent ? S40.front : mtb.front;
  const crank = recumbent ? S40.crank : mtb.crank;
  const steer = recumbent ? S40.crown : mtb.crown;
  // 29 x 2.4" XC tyres on the MTBs; 700x32c on the recumbent.
  const tire = recumbent ? .016 : .030;
  for (const [center,joint] of [[rear,JOINT.rear],[front,JOINT.front]]) {
    torus(center,center[1]-tire,tire,tire*.94,'dark',joint);
    torus(center,center[1]-2*tire+.007,.011,.014,'metal',joint);
    if (!recumbent) {
      for (let i=0; i<36; i++) {
        const a = i*Math.PI/18;
        for (const z of [-.020,.020]) {
          const tread = add(center,[(center[1]-.010)*Math.cos(a),(center[1]-.010)*Math.sin(a),z]);
          const tangent = [-Math.sin(a)*.010,Math.cos(a)*.010,0];
          tube(sub(tread,tangent),add(tread,tangent),.006,'dark',joint,.006,4);
        }
      }
    }
    tube(add(center,[0,0,-.061]),add(center,[0,0,.061]),.021,'metal',joint);
    for (let i=0; i<20; i++) {
      const a = 2*Math.PI*i/20;
      const r = center[1]-2*tire;
      tube(add(center,[0,0,i%2 ? -.043 : .043]),
        add(center,[r*Math.cos(a),r*Math.sin(a),0]),.0015,'metal',joint,.0015,4);
    }
    if (recumbent) torus(add(center,[0,0,-.048]),.078,.006,.003,'metal',joint);
  }

  if (recumbent) recumbentFrame(tube,torus,sheet);
  else {
    mountainBikeFrame(type,tube,paste);
    mountainBikeFront(mtb,tube);
  }

  const left = add(crank,[-.171,0,-.095]), right = add(crank,[.171,0,.095]);
  if (!recumbent) {
    mountainBikeDrivetrain(mtb,tube,torus,left,right);
    return bikeRig(mesh,rear,front,crank,steer,left,right,type);
  }
  // 165 mm cranks, 1x 42T ring.
  const arm = .165;
  const l = add(crank,[-arm,0,-.115]), r = add(crank,[arm,0,.115]);
  // Arms inboard of the pedals (z ±.052), outside the BB shell; the foot is centred on the pedal.
  const armZ = .052;
  tube(add(crank,[0,0,-armZ]),add(crank,[0,0,armZ]),.012,'metal',JOINT.crank);
  for (const [pedal,joint] of [[l,JOINT.left],[r,JOINT.right]]) {
    const side = Math.sign(pedal[2]);
    tube(add(crank,[0,0,side*armZ]),[pedal[0],pedal[1],side*armZ],.012,'dark',JOINT.crank,.010);
    tube([pedal[0],pedal[1],side*(armZ-.006)],add(pedal,[0,0,side*.044]),.016,'dark',joint,.016,8);
  }
  torus(add(crank,[0,0,.043]),.085,.006,.003,'metal',JOINT.crank);
  for (let i = 0; i < 5; i++) tube(add(crank,[0,0,.044]),add(crank,[.075*Math.cos(i*1.2566),.075*Math.sin(i*1.2566),.044]),.006,'dark',JOINT.crank);
  return bikeRig(mesh,rear,front,crank,steer,l,r,type);
}

const SPIN = [0,-Math.SQRT1_2,0,Math.SQRT1_2];
const IDENTITY = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];

function matrixVector(m, p) {
  return [0,1,2].map(i => m[i]*p[0] + m[4+i]*p[1] + m[8+i]*p[2]);
}

function matrixPoint(m, p) {
  return add(matrixVector(m,p),[m[12],m[13],m[14]]);
}

function matrixProduct(a, b) {
  const result = [];
  for (let i=0; i<16; i+=4) {
    for (let j=0; j<4; j++) {
      result.push(a[j]*b[i]+a[j+4]*b[i+1]+a[j+8]*b[i+2]+a[j+12]*b[i+3]);
    }
  }
  return result;
}

function inverseRig(m) {
  const axes = [m.slice(0,3),m.slice(4,7),m.slice(8,11)];
  const rows = axes.map(axis => mul(axis,1/dot(axis,axis)));
  const p = m.slice(12,15);
  return [rows[0][0],rows[1][0],rows[2][0],0,
    rows[0][1],rows[1][1],rows[2][1],0,rows[0][2],rows[1][2],rows[2][2],0,
    -dot(rows[0],p),-dot(rows[1],p),-dot(rows[2],p),1];
}

function boneMatrix(p, spin) {
  return [...(spin ? [0,0,1,0, 0,1,0,0, -1,0,0,0] : IDENTITY.slice(0,12)), ...p, 1];
}

function bikeRig(mesh,rear,front,crank,steer,left,right,type) {
  const mtb = type !== 'Recumbent';
  const positions = [[0,0,0],crank,left,right,steer,front,rear,[0,0,0]];
  const names = [mtb ? MTB[type].name : 'Terra.Recumbent','Bike.Pedals',
    'Bike.Pedal.L','Bike.Pedal.R','Bike.Wheel','Bike.Tire.F','Bike.Tire.B','neutral_bone'];
  const crankParent = mtb ? 0 : 4;
  const parents = [-1,crankParent,1,1,0,4,0,0];
  const spinning = [false,true,true,true,false,true,true,false];
  if (mtb) {
    // Suspension: fork lowers slide on the steerer and carry the front
    // wheel; the swingarm carries the rear wheel. Links are posed directly.
    const g = mtbGeometry(type), l = g.links ?? {};
    const extra = [['Terra.Fork',front,4],['Terra.Swingarm',l.stayPivot ?? crank,0],
      ['Terra.Rocker',l.pivot ?? crank,0],['Terra.Seatstay',l.stayEye ?? crank,0],
      ['Terra.ShockBody',l.shockFront ?? crank,0],['Terra.ShockShaft',l.shockEye ?? crank,0]];
    for (const [name,p,parent] of extra) { names.push(name); positions.push(p); parents.push(parent); spinning.push(false); }
    parents[JOINT.front] = JOINT.fork;
    parents[JOINT.rear] = JOINT.swing;
  }
  const matrices = positions.map((p,i) => boneMatrix(p,spinning[i]));
  const inverses = matrices.map(inverseRig);
  const nodes = positions.map((p,i) => {
    const parent = parents[i];
    const children = parents.flatMap((id,k) => id === i ? [k] : []);
    return { name:names[i], translation:parent < 0 ? p : matrixPoint(inverses[parent],p),
      ...(spinning[i] && !spinning[parent] && { rotation:SPIN }),
      ...(children.length && { children }) };
  });
  nodes.push({ name:'Bike Mesh',mesh:0,skin:0 });
  return { mesh, nodes, roots:[0,names.length], joints:names.map((_,i)=>i), inverse:inverses.flat() };
}

function encodeBike({mesh,nodes,roots,joints,inverse,extraMeshes=[]}) {
  const chunks = [], bufferViews = [], accessors = [];
  let length = 0;
  function accessor(data, Type, componentType, type, components) {
    const arr = Type.from(data);
    const bytes = new Uint8Array(arr.buffer);
    const index = bufferViews.length;
    bufferViews.push({buffer:0,byteOffset:length,byteLength:bytes.length});
    accessors.push({bufferView:index,componentType,type,count:arr.length/components});
    chunks.push([length,bytes]);
    length += (bytes.length+3)&~3;
    return index;
  }
  const f = (data,type,components) => accessor(data,Float32Array,5126,type,components);
  const ind = data => accessor(data,Uint32Array,5125,'SCALAR',1);
  const main = {attributes:{
    POSITION:f(mesh.positions,'VEC3',3),NORMAL:f(mesh.normals,'VEC3',3),
    TEXCOORD_0:f(mesh.uvs,'VEC2',2),JOINTS_0:accessor(mesh.joints,Uint8Array,5121,'VEC4',4),
    WEIGHTS_0:f(mesh.weights,'VEC4',4),
  },indices:ind(mesh.indices)};
  const extras = extraMeshes.map(p => ({primitives:[{
    mode:p.mode,attributes:{POSITION:f(p.positions,'VEC3',3)},...(p.indices && {indices:ind(p.indices)}),
  }]}));
  const skins = [{joints,inverseBindMatrices:f(inverse,'MAT4',16)}];
  const json = new TextEncoder().encode(JSON.stringify({asset:{version:'2.0'},scene:0,
    scenes:[{nodes:roots}],nodes,meshes:[{primitives:[main]},...extras],skins,accessors,
    bufferViews,buffers:[{byteLength:length}]}));
  const jsonLength = (json.length+3)&~3;
  const bytes = new Uint8Array(28+jsonLength+length);
  const header = new DataView(bytes.buffer);
  for (const [offset,val] of [[0,0x46546c67],[4,2],[8,bytes.length],[12,jsonLength],
    [16,0x4e4f534a],[20+jsonLength,length],[24+jsonLength,0x004e4942]]) header.setUint32(offset,val,true);
  bytes.fill(32,20,20+jsonLength);
  bytes.set(json,20);
  for (const [offset,chunk] of chunks) bytes.set(chunk,28+jsonLength+offset);
  return bytes;
}
