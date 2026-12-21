const recumbentBind = new WeakMap();
// Recumbent foot-down: per bike, how far the left foot is toward the ground.
const recumbentStop = new WeakMap();
const FOOT_DOWN = {speed:.5, down:.35, up:.5, circumference:2.1};

// 0..1: eased toward 1 while the bike is (nearly) stopped. The game turns
// the wheels' rotation.x by speed/circumference*2pi each frame.
function footDownAmount(bike) {
  const now = performance.now()/1000, spin = bike.bones[JOINT.rear].rotation.x;
  let s = recumbentStop.get(bike);
  if (!s || !Number.isFinite(s.spin)) { s = {time:now,spin,amount:0,speed:0}; recumbentStop.set(bike,s); }
  const dt = Math.min(.1,Math.max(0,now-s.time));
  if (dt > 0 && Number.isFinite(spin)) {
    const speed = Math.abs(spin-s.spin)/dt*FOOT_DOWN.circumference/(2*Math.PI);
    s.speed += (speed-s.speed)*Math.min(1,dt*15);
    const stopped = s.speed < FOOT_DOWN.speed;
    s.amount = Math.max(0,Math.min(1,s.amount+(stopped ? dt/FOOT_DOWN.down : -dt/FOOT_DOWN.up)));
  }
  s.time = now; if (Number.isFinite(spin)) s.spin = spin;
  return s.amount*s.amount*(3-2*s.amount);
}

// Rotation part of a, turned toward b by w (0..1) about their relative axis.
function blendRotation(a, b, w) {
  const at = [a[0],a[4],a[8],0, a[1],a[5],a[9],0, a[2],a[6],a[10],0, 0,0,0,1];
  const r = matrixProduct(b,at);
  const angle = Math.acos(Math.max(-1,Math.min(1,(r[0]+r[5]+r[10]-1)/2)));
  if (angle < 1e-5) return [...a.slice(0,12),0,0,0,1];
  const axis = unit([r[6]-r[9],r[8]-r[2],r[1]-r[4]]);
  if (!axis.every(Number.isFinite) || Math.hypot(...axis) < .5) return w < .5 ? [...a.slice(0,12),0,0,0,1] : [...b.slice(0,12),0,0,0,1];
  return matrixProduct(axisRotation(axis,angle*w),[...a.slice(0,12),0,0,0,1]);
}

function rotationBetween(a, b) {
  const x = unit(a), y = unit(b), c = dot(x,y);
  let axis = cross(x,y);
  if (c < -.99999) axis = unit(cross(x,Math.abs(x[1]) < .9 ? [0,1,0] : [1,0,0]));
  const s = Math.hypot(...axis);
  if (s < 1e-8) return IDENTITY;
  axis = mul(axis,1/s);
  const rotate = v => add(add(mul(v,c),mul(cross(axis,v),c < -.99999 ? 0 : s)),mul(axis,dot(axis,v)*(1-c)));
  return [...rotate([1,0,0]),0, ...rotate([0,1,0]),0, ...rotate([0,0,1]),0, 0,0,0,1];
}

function moveJoint(rotation, from, to) {
  const shift = sub(to,matrixVector(rotation,from));
  return [...rotation.slice(0,12),...shift,1];
}

function jointBend(a,b,first,second,pole) {
  const delta = sub(b,a);
  const dir = unit(delta);
  const length = Math.max(.001,Math.min(Math.hypot(...delta),first+second-.001));
  const part = Math.max(-first,Math.min(first,(length*length+first*first-second*second)/(2*length)));
  const bend = unit(sub(pole,mul(dir,dot(pole,dir))));
  return add(add(a,mul(dir,part)),mul(bend,Math.sqrt(Math.max(0,first*first-part*part))));
}

function updateRecumbent(pose) {
  const bike = pose.bikeSkeleton;
  if (bike?.bones[0]?.name !== 'Terra.Recumbent') return;
  const rider = pose.riderSkeleton;
  let rig = recumbentBind.get(rider);
  if (!rig) {
    const bind = rider.boneInverses.map(inverseRig);
    const index = new Map(rider.bones.map((bone,i) => [bone.name,i]));
    rig = {bind,index};
    recumbentBind.set(rider,rig);
  }
  const {bind,index} = rig;
  const g = RECUMBENT;
  const p = name => index.has(name) ? bind[index.get(name)].slice(12,15) : undefined;
  const transforms = new Map();
  const bicycle = bike.boneMatrices.subarray(0,16);
  const toBike = inverseRig(bicycle);
  // The game's animated skin transform of a bone, in bike space.
  const animated = name => { const i = index.get(name); return matrixProduct(toBike,rider.boneMatrices.subarray(i*16,i*16+16)); };
  const steering = matrixProduct(toBike,bike.boneMatrices.subarray(JOINT.steer*16, (JOINT.steer+1)*16));
  // Torso along the 40° backrest, hips in the pan; neck and head come back
  // toward upright so the rider looks up the road.
  const lean = rotationBetween([0,1,0],g.rest);
  const hips = mix(p('upperLeg.l'),p('upperLeg.r'),.5);
  const torso = moveJoint(lean,hips,g.hip);
  for (const name of ['root','spine.1','spine.2','spine.3','shoulder.l','shoulder.r']) transforms.set(name,torso);
  const neck = moveJoint(rotationBetween([0,1,0],unit(mix(g.rest,[0,1,0],.45))),p('neck'),matrixPoint(torso,p('neck')));
  transforms.set('neck',neck);
  transforms.set('head',moveJoint(rotationBetween([0,1,0],[-.24,.97,0]),p('head'),matrixPoint(neck,p('head'))));
  // Feet toes-up on the pedals (rotated with the front triangle).
  const toesUp = matrixProduct(steering,axisRotation([0,0,1],72*DEG));
  // Stopped: left foot down on the ground beside the front wheel.
  const down = footDownAmount(bike);

  for (const [side,sign,pedal] of [['l',-1,JOINT.left],['r',1,JOINT.right]]) {
    const leg = 'upperLeg.'+side, shin = 'lowerLeg.'+side, foot = 'foot.'+side;
    const arm = 'upperArm.'+side, forearm = 'forearm.'+side, hand = 'hand.'+side;
    const hip = matrixPoint(torso,p(leg));
    const pedalPosition = matrixPoint(toBike,bike.bones[pedal].worldMatrix.slice(12,15));
    let ankle = sub(pedalPosition,matrixVector(toesUp,g.pedalSole));
    let footRotation = toesUp, pole = [0,1,sign*.04];
    if (side === 'l' && down > 0) {
      // Out sideways first, then down, so the foot clears the wheel.
      const ground = g.footDown, out = Math.min(1,down*2);
      ankle = [ankle[0]+(ground[0]-ankle[0])*down, ankle[1]+(ground[1]-ankle[1])*down,
        ankle[2]+(ground[2]-ankle[2])*out*out*(3-2*out)];
      footRotation = blendRotation(toesUp,axisRotation([0,1,0],10*DEG),down);
      pole = mix(pole,[.4,1,-.5],down);
    }
    const knee = jointBend(hip,ankle,Math.hypot(...sub(p(shin),p(leg))),
      Math.hypot(...sub(p(foot),p(shin))),pole);
    // Rough arm toward the grip; gripArms below wraps the hands round it.
    const shoulder = matrixPoint(torso,p(arm));
    const wrist = matrixPoint(steering,sub([g.grip[0],g.grip[1],sign*g.grip[2]],mul(g.reach,GRIP.palmDepth)));
    const elbow = jointBend(shoulder,wrist,Math.hypot(...sub(p(forearm),p(arm))),
      Math.hypot(...sub(p(hand),p(forearm))),[0,-1,sign*.6]);
    const lower = rotationBetween(sub(p(hand),p(forearm)),sub(wrist,elbow));
    transforms.set(arm,moveJoint(rotationBetween(sub(p(forearm),p(arm)),sub(elbow,shoulder)),p(arm),shoulder));
    transforms.set(forearm,moveJoint(lower,p(forearm),elbow));
    transforms.set(hand,moveJoint(lower,p(hand),wrist));

    for (const [bone,next,start,end] of [[leg,shin,hip,knee],[shin,foot,knee,ankle]]) {
      transforms.set(bone,moveJoint(rotationBetween(sub(p(next),p(bone)),sub(end,start)),p(bone),start));
    }
    transforms.set(foot,moveJoint(footRotation,p(foot),ankle));
  }

  for (const [i,bone] of rider.bones.entries()) {
    let source = bone;
    while (source && !transforms.has(source.name)) source = source.parent;
    if (!source) continue;
    const skin = matrixProduct(bicycle,transforms.get(source.name));
    const world = matrixProduct(skin,bind[i]);
    // Carry over other visual changes relative to the original posed joint.
    const delta = matrixProduct(world,inverseRig(bone.worldMatrix));
    const offset = i*16;
    rider.boneMatrices.set(matrixProduct(delta,rider.boneMatrices.subarray(offset,offset+16)),offset);
    bone.worldMatrix.set(world);
  }
  // Hands on the hoods, handshake grip: fingers along the forearm wrapping
  // round the post, thumb up, back of the hand outward, wrist straight.
  const steer = bike.boneMatrices.subarray(JOINT.steer*16,(JOINT.steer+1)*16);
  const steerVector = v => unit(matrixVector(steer,v));
  const reject = (v,axis) => sub(v,mul(axis,dot(v,axis)));
  const P = GRIP;
  const handFrame = sign => {
    const F = steerVector(g.reach);
    const T = unit(reject(steerVector(g.post),F));
    const back = cross(F,T);
    const B = dot(back,steerVector([0,0,sign])) >= 0 ? back : mul(back,-1);
    const barCenter = matrixPoint(steer,[g.grip[0],g.grip[1],sign*g.grip[2]]);
    return {F,T,B,barCenter,lateral:mul(T,-1),
      goal:add(add(barCenter,mul(B,P.palmHeight)),mul(F,-P.palmDepth))};
  };
  gripArms(rider,new Map(rider.bones.map((bone,i) => [bone.name,i])),handFrame,steerVector,P);
}

const MTB_BY_RIG = new Map(Object.keys(MTB).map(type => [MTB[type].name,type]));

const gripDiagnosed = new Set();
const DEG = Math.PI/180;
// Extra forward lean when pedalling out of the saddle (not sprinting).
const STAND_LEAN = 11*DEG;
// MTB aero tuck (at full 'drops'): hands this far from the bar centre,
// elbows bent and tucked in.
// Sprinting keeps the grip of 0.1.24: less elbow flare, the thumb hanging
// lower and no wrist limit (wristLimit 0), so the hands
// stay locked on the grips while the game rocks the bike under the rider
// instead of following the swinging forearms and turning in.
const SPRINT_GRIP = {flare:15*DEG, thumbDown:.35, forearmShare:.5};
const AERO = {gripZ:.15, elbowBend:70*DEG, flare:5*DEG, thumbDown:-.25, splay:0, lean:5*DEG};
// Flat-bar grip shape (metres / radians).
const GRIP = {pitch:.45, splay:.15, thumbDown:0, palmHeight:.021, palmDepth:.108,
  flare:30*DEG, maxWrist:15*DEG, forearmShare:.6, elbowBend:25*DEG, maxLift:15*DEG, wrap:.020, tipLength:.016,
  thumbAt:[-.010,-.022,-.038], thumbTip:[.020,-.018,-.020]};

function alignMountainBikeGrips(pose, type) {
  const geometry = mtbGeometry(MTB_BY_RIG.get(type));
  const gripPoint = geometry.hand;
  const bike = pose.bikeSkeleton;
  const rider = pose.riderSkeleton;
  const byName = new Map(rider.bones.map((bone,i) => [bone.name,i]));
  const steer = bike.boneMatrices.subarray(JOINT.steer*16,(JOINT.steer+1)*16);
  const position = index => rider.bones[index].worldMatrix.slice(12,15);
  // The game poses the rider around the stock road bike's bottom bracket;
  // move the whole rider onto this bike's bottom bracket.
  const frame = bike.boneMatrices.subarray(0,16);
  const drop = matrixVector(frame,geometry.riderDrop);
  // Rigid move: into bike space, onto this bike's crank (and lower), then
  // with the frame's suspension sink/pitch back out to the world.
  const standing = standingAmount(rider,byName,bike);
  // Fast seated riding: the game drops the road rider onto the drops; on
  // the MTB tuck instead (lower torso, bent elbows, hands toward the stem).
  const aero = aeroAmount(rider,byName,bike);
  const sprint = sprintAmount(rider,byName,bike);
  const base = bike.bones[JOINT.frame].parent?.worldMatrix;
  const offset = add(geometry.riderShift,geometry.riderDrop);
  const carry = base ? matrixProduct(frame,matrixProduct([1,0,0,0, 0,1,0,0, 0,0,1,0, ...offset,1],inverseRig(base)))
    : [1,0,0,0, 0,1,0,0, 0,0,1,0, ...matrixVector(frame,offset),1];
  if (carry.every(Number.isFinite)) {
    for (const [i,bone] of rider.bones.entries()) {
      const at = i*16;
      rider.boneMatrices.set(matrixProduct(carry,rider.boneMatrices.subarray(at,at+16)),at);
      bone.worldMatrix.set(matrixProduct(carry,bone.worldMatrix));
    }
  }
  // Flat-bar grip. The hand rolls palm-down over the bar; that roll is split
  // between an outward elbow flare (no skin twist at all), the forearm and the
  // wrist, so no single joint twists much. Fingers then wrap round the front
  // of the grip one segment at a time and the thumb closes underneath.
  const P = aero > 0 ? {...GRIP, elbowBend:GRIP.elbowBend+(AERO.elbowBend-GRIP.elbowBend)*aero,
    flare:GRIP.flare+(AERO.flare-GRIP.flare)*aero, thumbDown:GRIP.thumbDown+(AERO.thumbDown-GRIP.thumbDown)*aero,
    splay:GRIP.splay+(AERO.splay-GRIP.splay)*aero} : sprint > 0 ? {...GRIP,
    flare:GRIP.flare+(SPRINT_GRIP.flare-GRIP.flare)*sprint, thumbDown:GRIP.thumbDown+(SPRINT_GRIP.thumbDown-GRIP.thumbDown)*sprint,
    forearmShare:GRIP.forearmShare+(SPRINT_GRIP.forearmShare-GRIP.forearmShare)*sprint,
    wristLimit:1-sprint} : GRIP;
  const turn = (v,axis,a) => add(add(mul(v,Math.cos(a)),mul(cross(axis,v),Math.sin(a))),mul(axis,dot(axis,v)*(1-Math.cos(a))));
  const reject = (v,axis) => sub(v,mul(axis,dot(v,axis)));
  const steerVector = v => unit(matrixVector(steer,v));
  const bar = geometry.bar(geometry.gripZ+(AERO.gripZ-geometry.gripZ)*aero);
  const twistAngle = (from,to,axis) => {
    const a = unit(reject(from,axis)), b = unit(reject(to,axis));
    return Math.atan2(dot(cross(a,b),axis),dot(a,b));
  };
  // Wanted hand frame (bike/steer space): fingers forward and a bit down,
  // thumb inward and down, back of the hand up; and the wrist goal.
  const handFrame = sign => {
    const F = steerVector([1,-P.pitch,sign*P.splay]);
    const T = unit(reject(steerVector([0,-P.thumbDown,-sign]),F));
    const back = cross(F,T);
    const B = dot(back,steerVector([0,1,0])) >= 0 ? back : mul(back,-1);
    const barCenter = matrixPoint(steer,[bar[0],bar[1],sign*bar[2]]);
    return {F,T,B,barCenter,goal:add(add(barCenter,mul(B,P.palmHeight)),mul(F,-P.palmDepth))};
  };
  // The hips sit lower (riderDrop); keep the feet on the pedals by re-bending
  // the knees with the game's own knee direction as the pole.
  if (drop.every(Number.isFinite) && drop.some(v => v !== 0)) keepFeetOnPedals(rider,byName,drop);
  // XC posture: the flat bar is closer and higher than the road hoods the
  // game poses for, so hinge the upper body up through the spine until the
  // arms reach the grips with only a slight elbow bend (capped).
  liftTorso(rider,byName,handFrame,matrixVector(bike.boneMatrices.subarray(0,16),[0,0,1]),P);
  // Standing pedalling (not sprinting): the game rocks the bike under the
  // rider, so lean a little further forward to keep both grips in reach.
  if (aero > 0) hingeSpine(rider,byName,matrixVector(bike.boneMatrices.subarray(0,16),[0,0,1]),-AERO.lean*aero);
  if (standing > 0) hingeSpine(rider,byName,matrixVector(bike.boneMatrices.subarray(0,16),[0,0,1]),-STAND_LEAN*standing);
  gripArms(rider,byName,handFrame,steerVector,P);
}

// Grip a transverse bar with both hands (rider world space). handFrame(sign)
// gives the wanted fingers/thumb/back directions, the bar centre under the
// palm and the wrist goal; steerVector maps bike directions to the world.
function gripArms(rider, byName, handFrame, steerVector, P = GRIP) {
  const position = index => rider.bones[index].worldMatrix.slice(12,15);
  const turn = (v,axis,a) => add(add(mul(v,Math.cos(a)),mul(cross(axis,v),Math.sin(a))),mul(axis,dot(axis,v)*(1-Math.cos(a))));
  const reject = (v,axis) => sub(v,mul(axis,dot(v,axis)));
  const twistAngle = (from,to,axis) => {
    const a = unit(reject(from,axis)), b = unit(reject(to,axis));
    return Math.atan2(dot(cross(a,b),axis),dot(a,b));
  };
  for (const [side,sign] of [['l',-1],['r',1]]) {
    const id = name => byName.get(name+'.'+side);
    const upper = id('upperArm'), lower = id('forearm'), hand = id('hand');
    const fingers = id('fingers'), thumb = id('thumb');
    if ([upper,lower,hand,fingers,thumb].some(i => i === undefined)) continue;
    const chain = ['fingers','fingersMid','fingersTip'].map(id).filter(i => i !== undefined);
    const thumbs = ['thumb','thumbTip'].map(id).filter(i => i !== undefined);
    const shoulder = position(upper), elbow = position(lower), wrist = position(hand);
    const first = Math.hypot(...sub(elbow,shoulder)), second = Math.hypot(...sub(wrist,elbow));
    // Current hand frame: along the hand, and toward the thumb.
    const along = unit(sub(position(fingers),wrist));
    const thumbSide = unit(reject(sub(position(thumb),wrist),along));
    // Wanted hand frame (bike/steer space): fingers forward and a bit down,
    // thumb inward and down, back of the hand up.
    let {F,T,B,barCenter,goal,lateral} = handFrame(sign);
    const outward = steerVector([0,0,sign]);
    const solve = goal => {
      const reach = sub(goal,shoulder);
      const target = add(shoulder,mul(unit(reach),Math.min(Math.hypot(...reach),first+second-.004)));
      // Elbow pole flared outward about the shoulder-wrist line.
      const line = unit(sub(target,shoulder));
      let pole = reject(sub(elbow,mix(shoulder,wrist,.5)),line);
      const flare = dot(cross(pole,outward),line) >= 0 ? P.flare : -P.flare;
      pole = turn(pole,line,flare);
      return {target,bend:jointBend(shoulder,target,first,second,pole)};
    };
    let {target,bend} = solve(goal);
    // Keep the wrist near straight: turn the fingers toward the forearm
    // (the palm rolls further over the bar) until the bend is P.maxWrist.
    for (let pass = 0; pass < 3; pass++) {
      const axis = unit(sub(target,bend)), angle = Math.acos(Math.max(-1,Math.min(1,dot(F,axis))));
      const limit = P.wristLimit ?? 1;
      if (!(angle > P.maxWrist) || !(limit > 0)) break;
      const pivot = cross(F,axis);
      if (Math.hypot(...pivot) < 1e-6) break;
      const back = B;
      F = unit(turn(F,unit(pivot),(angle-P.maxWrist)*limit));
      T = unit(reject(T,F));
      const b = cross(F,T);
      B = dot(b,back) >= 0 ? b : mul(b,-1);
      ({target,bend} = solve(add(add(barCenter,mul(B,P.palmHeight)),mul(F,-P.palmDepth))));
    }
    const upperRotation = rotationBetween(sub(elbow,shoulder),sub(bend,shoulder));
    // Carry the upper arm's roll so the elbow flare doesn't twist the elbow.
    const upperTwist = twistAngle(matrixVector(upperRotation,sub(wrist,elbow)),sub(target,bend),unit(sub(bend,shoulder)));
    const upperFull = matrixProduct(axisRotation(unit(sub(bend,shoulder)),upperTwist),upperRotation);
    const forearmAxis = unit(sub(target,bend));
    const carried = rotationBetween(matrixVector(upperFull,sub(wrist,elbow)),sub(target,bend));
    let lowerRotation = matrixProduct(carried,upperFull);
    // Hand: absolute orientation from the wanted frame.
    const handRotation = frameRotation(along,thumbSide,F,T);
    // Split the remaining roll: part into the forearm.
    const roll = twistAngle(matrixVector(lowerRotation,thumbSide),T,forearmAxis);
    lowerRotation = matrixProduct(axisRotation(forearmAxis,roll*P.forearmShare),lowerRotation);
    const upperMove = moveJoint(upperFull,shoulder,shoulder);
    const lowerMove = moveJoint(lowerRotation,elbow,bend);
    const handMove = moveJoint(handRotation,wrist,target);
    const moves = new Map([[upper,upperMove],[lower,lowerMove],[hand,handMove]]);
    // Fingers: each joint steps round a circle about the bar (in the hand's
    // own plane), so the segments wrap the grip instead of closing a fist.
    const aim = (bone,from,to,parent) => {
      const at = matrixPoint(parent,position(bone));
      const now = sub(matrixPoint(parent,position(from)),at);
      return matrixProduct(moveJoint(rotationBetween(now,sub(to,at)),at,at),parent);
    };
    const across = cross(F,B); // bar-ish axis through the hand plane
    const flat = v => sub(v,mul(across,dot(sub(v,barCenter),across)));
    const wrapRadius = Math.max(P.wrap,Math.hypot(...sub(flat(matrixPoint(handMove,position(fingers))),barCenter)));
    let parent = handMove;
    for (let k=0; k<chain.length; k++) {
      const bone = chain[k];
      const at = flat(matrixPoint(parent,position(bone)));
      const radial = sub(at,barCenter), r = Math.hypot(...radial);
      const length = k+1 < chain.length ? Math.hypot(...sub(position(chain[k+1]),position(bone))) : P.tipLength;
      const step = 2*Math.asin(Math.min(1,length/(r+wrapRadius)));
      // Rotate forward-and-down about the bar: from B toward F, then -B.
      const next = add(barCenter,turn(mul(unit(radial),wrapRadius),across,-step));
      const tip = k+1 < chain.length ? chain[k+1] : null;
      const joint = matrixPoint(parent,position(bone));
      const direction = sub(next,flat(joint));
      const current = tip !== null ? sub(matrixPoint(parent,position(tip)),joint)
        : matrixVector(parent,sub(position(bone),position(chain[k-1] ?? hand)));
      parent = matrixProduct(moveJoint(rotationBetween(current,direction),joint,joint),parent);
      moves.set(bone,parent);
    }
    // Thumb: under the bar on the inside (on top for a hood post), tip
    // pointing forward/outward.
    const side3 = lateral ?? steerVector([0,0,sign]);
    const local = v => add(barCenter,add(add(mul(F,v[0]),mul(B,v[1])),mul(side3,v[2])));
    if (thumbs.length) {
      let move = aim(thumbs[0],thumbs[1] ?? thumbs[0],local(P.thumbAt),handMove);
      moves.set(thumbs[0],move);
      if (thumbs[1] !== undefined) {
        const at = matrixPoint(move,position(thumbs[1]));
        const dir = matrixVector(move,sub(position(thumbs[1]),position(thumbs[0])));
        move = matrixProduct(moveJoint(rotationBetween(dir,sub(local(P.thumbTip),at)),at,at),move);
        moves.set(thumbs[1],move);
      }
    }
    const finite = [...moves.values()].every(m => m.every(Number.isFinite));
    if (!gripDiagnosed.has(side)) {
      gripDiagnosed.add(side);
      const r = v => v.map(n => +n.toFixed(3));
      terra.log('Bike Type grip IK '+side,JSON.stringify({finite,shoulder:r(shoulder),target:r(target),bend:r(bend),
        roll:+(roll*180/Math.PI).toFixed(1)}));
    }
    if (!finite) continue;
    for (const [i,transform] of moves) {
      const offset = i*16;
      rider.boneMatrices.set(matrixProduct(transform,rider.boneMatrices.subarray(offset,offset+16)),offset);
      rider.bones[i].worldMatrix.set(matrixProduct(transform,rider.bones[i].worldMatrix));
    }
  }
}

// Hinge spine.1-3 (and everything above) about the lateral axis, spread over
// the three joints, by the smallest angle that gives GRIP.elbowBend.
function liftTorso(rider, byName, handFrame, lateral, P = GRIP) {
  const spine = ['spine.1','spine.2','spine.3'].map(n => byName.get(n));
  const arms = [['l',-1],['r',1]].map(([side,sign]) => {
    const [upper,lower,hand] = ['upperArm','forearm','hand'].map(n => byName.get(n+'.'+side));
    return {upper,lower,hand,sign};
  });
  if (spine.some(i => i === undefined) || arms.some(a => [a.upper,a.lower,a.hand].some(i => i === undefined))) return;
  const position = i => rider.bones[i].worldMatrix.slice(12,15);
  const axis = unit(lateral);
  // Cumulative transforms for the three spine joints at total angle a.
  const transforms = a => {
    const out = [];
    let move = IDENTITY;
    for (const i of spine) {
      const at = matrixPoint(move,position(i));
      move = matrixProduct(moveJoint(axisRotation(axis,a/spine.length),at,at),move);
      out.push(move);
    }
    return out;
  };
  // Shoulder-to-wrist distance that gives the wanted elbow bend.
  const want = arms.map(a => {
    const s = position(a.upper), e = position(a.lower), w = position(a.hand);
    const first = Math.hypot(...sub(e,s)), second = Math.hypot(...sub(w,e));
    return Math.sqrt(first*first+second*second+2*first*second*Math.cos(P.elbowBend));
  });
  const goals = arms.map(a => handFrame(a.sign).goal);
  const short = a => {
    const top = transforms(a)[spine.length-1];
    return Math.max(...arms.map((arm,k) => want[k]-Math.hypot(...sub(goals[k],matrixPoint(top,position(arm.upper))))));
  };
  if (!(short(0) > 0)) return;
  let lo = 0, hi = P.maxLift;
  if (short(hi) > 0) lo = hi;
  else for (let k=0; k<12; k++) { const mid = (lo+hi)/2; if (short(mid) > 0) lo = mid; else hi = mid; }
  const angle = lo === hi ? lo : hi;
  const moves = transforms(angle);
  if (!moves.every(m => m.every(Number.isFinite))) return;
  for (const [i,bone] of rider.bones.entries()) {
    let k = spine.indexOf(i);
    if (k < 0) {
      // Descendants of spine.3 move with it.
      let b = bone.parent;
      while (b && b.name !== 'spine.3') b = b.parent;
      if (!b) continue;
      k = spine.length-1;
    }
    const offset = i*16;
    rider.boneMatrices.set(matrixProduct(moves[k],rider.boneMatrices.subarray(offset,offset+16)),offset);
    bone.worldMatrix.set(matrixProduct(moves[k],bone.worldMatrix));
  }
  liftTorso.last = angle;
}

// 0..1 how far the game has put the (seated) rider onto the drops: from its
// hand height below the hips (rider root space), -.072 m on the hoods and
// -.171 m fully on the drops. Out of the saddle it is 0.
function aeroAmount(rider, byName, bike) {
  const [hip,left,right] = ['upperLeg.l','hand.l','hand.r'].map(n => byName.get(n));
  if ([hip,left,right].some(i => i === undefined)) return 0;
  const outer = bike.bones[JOINT.frame].parent?.parent?.worldMatrix;
  const local = i => { const at = rider.bones[i].worldMatrix.slice(12,15); return outer ? matrixPoint(inverseRig(outer),at) : at; };
  const h = local(hip), l = local(left), r = local(right);
  // Ramp from -.080 (just below the hoods' -.065..-.073 range) to -.148,
  // three quarters of the way to the drops' -.171: the game's bend clips
  // (lean.dropped.*, lean.knee.*) lift the hands by up to 18% of that while
  // tucked, which must not move the grips along the bar.
  const drop = (-.080-((l[1]+r[1])/2-h[1]))/.068;
  // Seated the hips sit at x .204 (tucked or not); standing up moves them
  // forward. Fade the tuck out over the first 4 cm of that, so the hands are
  // back on the normal grips early in the rise into a sprint or standing.
  const up = Math.max(0,Math.min(1,(.245-h[0])/.040));
  const seated = up*up*(3-2*up);
  const amount = Math.max(0,Math.min(1,drop))*seated;
  return Number.isFinite(amount) ? amount : 0;
}

// 1 in the game's sprint (hips ~.328 m forward in rider-root space), 0
// seated (.204, and the tuck fades out by .245) and standing (.41).
function sprintAmount(rider, byName, bike) {
  const hip = byName.get('upperLeg.l');
  if (hip === undefined) return 0;
  const outer = bike.bones[JOINT.frame].parent?.parent?.worldMatrix;
  const at = rider.bones[hip].worldMatrix.slice(12,15);
  const x = (outer ? matrixPoint(inverseRig(outer),at) : at)[0];
  const amount = Math.min(1,(x-.25)/.07,(.40-x)/.07);
  return Number.isFinite(amount) ? Math.max(0,amount) : 0;
}

// 0 seated or sprinting, 1 standing: from the game's hip position (rider
// root space): seated ~.20 m, sprint ~.33 m, standing ~.41 m forward.
function standingAmount(rider, byName, bike) {
  const hip = byName.get('upperLeg.l');
  if (hip === undefined) return 0;
  const outer = bike.bones[JOINT.frame].parent?.parent?.worldMatrix;
  const at = rider.bones[hip].worldMatrix.slice(12,15);
  const local = outer ? matrixPoint(inverseRig(outer),at) : at;
  const amount = (local[0]-.33)/(.41-.33);
  return Number.isFinite(amount) ? Math.max(0,Math.min(1,amount)) : 0;
}

// Hinge spine.1-3 (and everything above) about an axis by angle, spread
// over the three joints.
function hingeSpine(rider, byName, lateral, angle) {
  const spine = ['spine.1','spine.2','spine.3'].map(n => byName.get(n));
  if (spine.some(i => i === undefined)) return;
  const position = i => rider.bones[i].worldMatrix.slice(12,15);
  const axis = unit(lateral);
  const moves = [];
  let move = IDENTITY;
  for (const i of spine) {
    const at = matrixPoint(move,position(i));
    move = matrixProduct(moveJoint(axisRotation(axis,angle/spine.length),at,at),move);
    moves.push(move);
  }
  if (!moves.every(m => m.every(Number.isFinite))) return;
  for (const [i,bone] of rider.bones.entries()) {
    let k = spine.indexOf(i);
    if (k < 0) {
      let b = bone.parent;
      while (b && b.name !== 'spine.3') b = b.parent;
      if (!b) continue;
      k = spine.length-1;
    }
    const offset = i*16;
    rider.boneMatrices.set(matrixProduct(moves[k],rider.boneMatrices.subarray(offset,offset+16)),offset);
    bone.worldMatrix.set(matrixProduct(moves[k],bone.worldMatrix));
  }
}

function keepFeetOnPedals(rider, byName, drop) {
  const position = i => rider.bones[i].worldMatrix.slice(12,15);
  for (const side of ['l','r']) {
    const [thigh,shin,foot] = ['upperLeg','lowerLeg','foot'].map(n => byName.get(n+'.'+side));
    if ([thigh,shin,foot].some(i => i === undefined)) continue;
    const hip = position(thigh), knee = position(shin), ankle = position(foot);
    const goal = sub(ankle,drop);
    const first = Math.hypot(...sub(knee,hip)), second = Math.hypot(...sub(ankle,knee));
    const bend = jointBend(hip,goal,first,second,sub(knee,mix(hip,ankle,.5)));
    const moves = [[thigh,moveJoint(rotationBetween(sub(knee,hip),sub(bend,hip)),hip,hip)],
      [shin,moveJoint(rotationBetween(sub(ankle,knee),sub(goal,bend)),knee,bend)],
      [foot,moveJoint(IDENTITY,ankle,goal)]];
    if (!moves.every(([,m]) => m.every(Number.isFinite))) continue;
    for (const [i,transform] of moves) {
      const offset = i*16;
      rider.boneMatrices.set(matrixProduct(transform,rider.boneMatrices.subarray(offset,offset+16)),offset);
      rider.bones[i].worldMatrix.set(matrixProduct(transform,rider.bones[i].worldMatrix));
    }
  }
}

function axisRotation(axis, angle) {
  const c = Math.cos(angle), s = Math.sin(angle), t = 1-c, [x,y,z] = axis;
  return [t*x*x+c,t*x*y+s*z,t*x*z-s*y,0, t*x*y-s*z,t*y*y+c,t*y*z+s*x,0, t*x*z+s*y,t*y*z-s*x,t*z*z+c,0, 0,0,0,1];
}

// Rotation taking the orthonormal pair (a1,a2) onto (b1,b2).
function frameRotation(a1, a2, b1, b2) {
  const a3 = cross(a1,a2), b3 = cross(b1,b2);
  const m = [0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,1];
  for (let c=0; c<3; c++) for (let r=0; r<3; r++) m[c*4+r] = b1[r]*a1[c]+b2[r]*a2[c]+b3[r]*a3[c];
  return m;
}

// The game drives every bike's 'Bike.Pedals' bone with
// crank.rotation.x = phase - PI/2; on the stock road bike's rig that puts the
// right crank arm at side-view angle -phase. Use the same angle so the MTB
// cranks match the road bike exactly (riding and idle).
// Suspension: a spring-damper per bike, driven by the rider's hips. Standing
// raises the hips above the saddle (pedal.seated keeps root at 1.119 m in
// bike space; standing ~1.16, sprinting ~1.18) and the standing clip bobs
// the hips twice per crank turn, so the bob drives the compression in sync.
const SUSPENSION = {seated:1.119, hz:2.6, damping:.6};
const suspensionState = new WeakMap();

function updateSuspension(pose, type, crankAngle) {
  const bike = pose.bikeSkeleton, rider = pose.riderSkeleton;
  if (bike.bones.length <= JOINT.shaft || !rider) return;
  const g = mtbGeometry(type), links = g.links;
  const frame = bike.bones[JOINT.frame];
  const now = (typeof performance !== 'undefined' ? performance.now() : Date.now())/1000;
  let s = suspensionState.get(pose);
  if (!s) {
    s = {time:now,mean:0,amp:0,front:0,rear:0,vFront:0,vRear:0,
      root:rider.bones.findIndex(b => b.name === 'root')};
    suspensionState.set(pose,s);
  }
  const dt = Math.min(.1,Math.max(0,now-s.time));
  s.time = now;
  const clamp = (v,lo,hi) => Math.max(lo,Math.min(hi,v));
  let hip = 0;
  if (s.root >= 0) {
    const base = frame.parent?.worldMatrix;
    const world = rider.bones[s.root].worldMatrix.slice(12,15);
    hip = (base ? matrixPoint(inverseRig(base),world)[1] : world[1])-SUSPENSION.seated;
  }
  if (!Number.isFinite(hip)) hip = 0;
  const follow = tau => 1-Math.exp(-dt/tau);
  s.mean += (hip-s.mean)*follow(.35);
  const dev = hip-s.mean;
  s.amp += (Math.abs(dev)-s.amp)*follow(.5);
  const standing = clamp((s.mean-.012)/.02,0,1), sprint = clamp((s.mean-.045)/.012,0,1);
  const bob = clamp(-dev/Math.max(s.amp*1.5,.004),-1.2,1.2);
  const seatedBob = (1-standing)*.0015*(.5-.5*Math.cos(2*crankAngle));
  const frontGoal = standing*.006+bob*(standing*.008+sprint*.004)+seatedBob*.5;
  const rearGoal = links ? standing*.003+bob*(standing*.010+sprint*.006)+seatedBob : 0;
  const w = 2*Math.PI*SUSPENSION.hz;
  for (let left = dt; left > 1e-6; left -= 1/120) {
    const h = Math.min(left,1/120);
    s.vFront += (w*w*(frontGoal-s.front)-2*SUSPENSION.damping*w*s.vFront)*h;
    s.vRear += (w*w*(rearGoal-s.rear)-2*SUSPENSION.damping*w*s.vRear)*h;
    s.front += s.vFront*h;
    s.rear += s.vRear*h;
  }
  if (![s.front,s.rear,s.vFront,s.vRear,s.mean,s.amp].every(Number.isFinite)) Object.assign(s,{front:0,rear:0,vFront:0,vRear:0,mean:0,amp:0});
  const front = clamp(s.front,-.008,g.travel*.5), rear = clamp(s.rear,-.008,.04);
  const setZ = (bone,angle,p) => {
    bone.quaternion.set([0,0,Math.sin(angle/2),Math.cos(angle/2)]);
    bone.eulerDirty = false;
    if (p) { bone.position.x = p[0]; bone.position.y = p[1]; bone.position.z = p[2]; }
  };
  const turnZ = (v,a) => [v[0]*Math.cos(a)-v[1]*Math.sin(a),v[0]*Math.sin(a)+v[1]*Math.cos(a),v[2]];
  const angleOf = v => Math.atan2(v[1],v[0]);
  // Frame sinks onto the compressed suspension (wheels stay on the road).
  const pitch = -(front-rear)/(g.front[0]-g.rear[0]);
  setZ(frame,pitch,sub(sub(g.rear,[0,rear,0]),turnZ(g.rear,pitch)));
  // Fork lowers slide up the steering axis.
  setZ(bike.bones[JOINT.fork],0,add(sub(g.front,g.crown),mul(g.up,front/g.up[1])));
  s.debug = {front,rear,standing,sprint};
  if (!links) return;
  // Swingarm about the main pivot lifts the axle by `rear`.
  const arm = sub(g.rear,links.stayPivot), reach = Math.hypot(arm[0],arm[1]);
  const lifted = arm[1]+rear;
  const swing = Math.atan2(lifted,-Math.sqrt(Math.max(0,reach*reach-lifted*lifted)))-angleOf(arm);
  setZ(bike.bones[JOINT.swing],swing);
  const dropout = add(links.stayPivot,turnZ(arm,swing));
  // Rocker angle that keeps the seatstay length.
  const stay = sub(links.stayEye,g.rear), stayLength = Math.hypot(stay[0],stay[1]);
  const eye = a => add(links.pivot,turnZ(sub(links.stayEye,links.pivot),a));
  const error = a => Math.hypot(...sub(eye(a),dropout).slice(0,2))-stayLength;
  let lo = -.6, hi = .6, rocker = 0;
  if (error(lo)*error(hi) < 0) {
    for (let k=0; k<30; k++) { const mid = (lo+hi)/2; if (error(lo)*error(mid) <= 0) hi = mid; else lo = mid; }
    rocker = (lo+hi)/2;
  }
  setZ(bike.bones[JOINT.rocker],rocker);
  const stayEye = eye(rocker);
  const stayTurn = angleOf(sub(stayEye,dropout))-angleOf(stay);
  setZ(bike.bones[JOINT.seatstay],stayTurn,add(dropout,turnZ(stay,stayTurn)));
  // Shock: body pivots on its front eye, shaft follows the rocker eye.
  const shockEye = add(links.pivot,turnZ(sub(links.shockEye,links.pivot),rocker));
  const shockTurn = angleOf(sub(shockEye,links.shockFront))-angleOf(sub(links.shockEye,links.shockFront));
  setZ(bike.bones[JOINT.shockBody],shockTurn);
  setZ(bike.bones[JOINT.shaft],shockTurn,shockEye);
  Object.assign(s.debug,{swing,rocker,shock:Math.hypot(...sub(shockEye,links.shockFront))});
}

// Bars turn this much more than the game's steer angle, capped. The recumbent
// steers with the cranks and feet too, so it stays closer to the real angle.
const STEER = {gain:2, max:35*Math.PI/180};
const RECUMBENT_STEER = {gain:1.25, max:20*Math.PI/180};
const roadBikeCrankAngle = crank => -(crank.rotation.x+Math.PI/2);

function updateCustomBike(pose) {
  const bike = pose.bikeSkeleton;
  const type = bike?.bones[0]?.name;
  if (type !== 'Terra.Recumbent' && !MTB_BY_RIG.has(type)) return;
  const crank = bike.bones[JOINT.crank];
  const spin = (bone,angle) => {
    const s = Math.sin(angle/2)*Math.SQRT1_2;
    const c = Math.cos(angle/2)*Math.SQRT1_2;
    // The engine advances local X, but these joints' bind X points along
    // the transverse axle. Apply the rotation in that bind basis.
    bone.quaternion.set([s,-c,s,c]);
    bone.eulerDirty = false;
  };
  const angle = roadBikeCrankAngle(crank);
  spin(crank,angle);
  // The game advances rotation.x as the bike rolls; in our basis that is
  // backward, so negate it (tyre tops move forward).
  for (const joint of [JOINT.front,JOINT.rear]) {
    const wheel = bike.bones[joint];
    spin(wheel,-wheel.rotation.x);
  }
  for (const joint of [JOINT.left,JOINT.right]) {
    const pedal = bike.bones[joint];
    pedal.quaternion.set([Math.sin(-angle/2),0,0,Math.cos(-angle/2)]);
    pedal.eulerDirty = false;
  }
  {
    // The game writes the steer angle to Bike.Wheel's euler Y. The stock bone
    // has that axis along the head tube, pointing down toward the axle; ours
    // is unrotated, so turn about our own steering axis the same way.
    const steer = bike.bones[JOINT.steer];
    const down = type === 'Terra.Recumbent' ? RECUMBENT.down : mtbGeometry(MTB_BY_RIG.get(type)).down;
    // Exaggerated so the bars read clearly in bends (see STEER).
    const raw = Number.isFinite(steer.rotation.y) ? steer.rotation.y : 0;
    const limits = type === 'Terra.Recumbent' ? RECUMBENT_STEER : STEER;
    const half = Math.max(-limits.max,Math.min(limits.max,raw*limits.gain))/2;
    steer.quaternion.set([down[0]*Math.sin(half),down[1]*Math.sin(half),down[2]*Math.sin(half),Math.cos(half)]);
    steer.eulerDirty = false;
    if (type !== 'Terra.Recumbent') updateSuspension(pose,MTB_BY_RIG.get(type),angle);
  }
  const root = bike.bones[JOINT.frame].parent;
  (root ?? bike.bones[JOINT.frame]).updateMatrixWorld();
  bike.update();
  if (type === 'Terra.Recumbent') updateRecumbent(pose);
  else alignMountainBikeGrips(pose,type);
}
