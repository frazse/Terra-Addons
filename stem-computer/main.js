const GPU_DRAW = '/src/lib/3d/render/webgpu/engine/draw.js';
const RIDER_POSE = '/src/lib/3d/render/webgpu/riders/pose.js';
let page = 0;
let imperial = false;
let settingsRead = 0;
let dataFont = 1;
let chatFont = 1;
let chatNameFormat;
const DEFAULT_MAP_FIELDS = 'Speed, Power, Heart rate';
let mapFields = parseLayout(DEFAULT_MAP_FIELDS,DEFAULT_MAP_FIELDS);
let mapOptions = {position:'Bottom',range:MAP_RANGES.Standard,source:'Biketerra minimap'};
let riderOptions = {nameSize:29,detailSize:21,perScreen:4,power:true,gap:true};
let layouts = DEFAULT_LAYOUTS.map(value => parseLayout(value,value));
let autoClimb = true;
let climb;
let promptedClimb;
let loadedWorkout;
const CLIMB_APPROACH_METRES = 150;
const CLIMB_REARM_METRES = 250;
const NO_CLIMBS = {mode:'none'};
let previewSlot;
let closed = false;
let computerActive = false;
let app;
let removeFeature;
let posePrototype;
let originalTransforms;
let mount;
let frame = terra.ride.latest();
const graphHistory = [];
if (isNumber(frame?.timestamp)) graphHistory.push(frame);
let lastError;

function report(error) {
  const message = String(error);
  if (message === lastError) return;
  lastError = message;
  try { terra.log('Stem Computer:',message); } catch {}
}

function ownRider() {
  const roster = app?.riderController;
  return roster?.ego ?? null;
}

const ROAD = { anchor:[.817,.963,0], clamp:[.817,.921,0] };
const GRAVEL = { anchor:[.854,.963,0], clamp:[.854,.921,0] };
const HARDTAIL = { anchor:[.907,1.008,0], clamp:[.907,.966,0] };
const FULL_SUSPENSION = { anchor:[.909,1.002,0], clamp:[.909,.960,0] };
const RECUMBENT = { anchor:[.670,1.232,0], clamp:[.670,1.190,0] };

function cockpitFit(rigName, model) {
  if (rigName === 'Terra.Recumbent') return RECUMBENT;
  if (rigName === 'Terra.FullSuspension') return FULL_SUSPENSION;
  if (rigName === 'Terra.Hardtail' || rigName === 'Terra.MountainBike') return HARDTAIL;
  if (rigName === 'Terra.Gravel' || model === 'TerraGravel') return GRAVEL;
  return ROAD;
}

function captureTransforms(origin) {
  const result = originalTransforms.apply(this,arguments);
  if (closed) return result;
  try {
    const rider = ownRider();
    const sim = rider?.sim;
    const pos = sim?.position;
    const bike = this.bikeSkeleton;
    if (!pos || !origin || sim.rowing || sim.running || !bike?.bones.length) return result;
    let root = bike.bones[0];
    while (root && root.name !== 'rider_root') root = root.parent;
    const world = root?.worldMatrix;
    if (!world || Math.hypot(world[12]-(pos.x-origin[0]),world[13]-pos.y,world[14]-(pos.z-origin[1])) > .025) {
      return result;
    }
    const steering = bike.bones.findIndex(bone => bone.name === 'Bike.Wheel');
    if (steering < 0) return result;
    mount = {
      rider,
      origin: [origin[0],origin[1]],
      position: [pos.x,pos.y,pos.z],
      bike,
      steering,
      fit: cockpitFit(bike.bones[0].name,rider.config?.bike?.model),
    };
  } catch (error) {
    report(error);
  }
  return result;
}

function installPoseHook() {
  if (posePrototype) return;
  const prototype = globalThis.__modules?.require(RIDER_POSE)?.default?.prototype;
  if (typeof prototype?.updateTransforms !== 'function') throw new Error('Bike pose module unavailable');
  originalTransforms = prototype.updateTransforms;
  prototype.updateTransforms = captureTransforms;
  posePrototype = prototype;
}

let nativeChat;
let tryChatAfter = 0;

function readNativeChat(active,now) {
  if (!nativeChat && now >= tryChatAfter) {
    tryChatAfter = now+1000;
    try {
      nativeChat = globalThis.__modules?.require('/src/lib/ride/chat-feed.runes.js');
    } catch {}
  }
  const unread = nativeChat?.unread?.value;
  if (active && unread > 0) nativeChat.markSeen?.();
  return {
    unread:active ? 0 : isNumber(unread) ? Math.max(0,Math.floor(unread)) : 0,
    messages:active ? chatReadout(nativeChat?.messages?.value) : [],
  };
}

let rideState;

function nativeRideState() {
  if (!rideState) {
    try { rideState = globalThis.__modules?.require('/src/lib/state.runes.js'); } catch {}
  }
  return rideState;
}

function workoutData(state) {
  return state?.workout?.value ?? state?.workoutClass?.value?.data;
}

function applyAutomaticPages(workoutIdentity, status) {
  const newWorkout = workoutIdentity && workoutIdentity !== loadedWorkout;
  loadedWorkout = workoutIdentity;
  if (!workoutIdentity && page === WORKOUT_PAGE) page = 0;

  const key = status.mode === 'none' ? null :
    [status.pathId,status.riderId,status.index,status.startDist].join(':');
  if (promptedClimb !== key || (status.mode === 'approach' && status.distance > CLIMB_REARM_METRES)) {
    promptedClimb = undefined;
  }
  const nearClimb = status.mode === 'active' ||
    (status.mode === 'approach' && isNumber(status.distance) && status.distance <= CLIMB_APPROACH_METRES);
  if (newWorkout) page = WORKOUT_PAGE;
  else if (autoClimb && nearClimb && key !== promptedClimb) page = CLIMB_PAGE;
  if ((newWorkout || autoClimb) && nearClimb) promptedClimb = key;
}

const XERT_NAMES = {
  'magic-buckets':'Magic Buckets',
  'signature-test':"What's My Signature",
};
let xertState;
let nextXertLookup = 0;

function readXertWorkout(state) {
  const session = state?.activity?.value?.data?.xert;
  const mode = session?.mode;
  if (!Object.hasOwn(XERT_NAMES,mode)) return null;
  if (!xertState && Date.now() >= nextXertLookup) {
    nextXertLookup = Date.now()+1000;
    try {
      xertState = globalThis.__modules?.require('/src/lib/integrations/xert/engine.runes.js');
    } catch {}
  }
  const cue = xertState?.xertMode?.value === mode ? xertState.xertCue?.value : null;
  const metrics = mode === 'magic-buckets' ? xertState?.xertMetrics?.value : null;
  const signature = xertState?.xertSetup?.value?.signature;
  function effortFraction(watts) {
    return isNumber(watts) && signature?.pp > signature?.ftp
      ? Math.max(0,Math.min(1,(watts-signature.ftp)/(signature.pp-signature.ftp))) : null;
  }
  const buckets = mode === 'magic-buckets' ? xertState?.xertBuckets?.value : null;
  const rows = Array.isArray(buckets) ? buckets
    .filter(bucket => ['low','high','peak'].includes(bucket?.system)).map(bucket => ({
      name:bucket.system.toUpperCase(),
      fill:bucket.left === 0 ? 1 : isNumber(bucket.share) ? Math.max(0,Math.min(1,bucket.share)) : 0,
    })) : [];
  return {
    mode,name:XERT_NAMES[mode],line:cue?.line || 'Waiting for Xert guidance',next:cue?.next ?? '',
    phase:Number.isInteger(cue?.phase) && cue.phase >= 0 ? cue.phase : null,
    ring:isNumber(cue?.ring) ? Math.max(0,Math.min(1,cue.ring)) : null,
    buckets:rows,
    metrics:metrics ? {
      limit:metrics.mpa, limitFill:effortFraction(metrics.mpa), powerFill:effortFraction(metrics.power),
      xss:metrics.xss?.total, difficulty:metrics.difficulty, carbs:metrics.carbs, fat:metrics.fat,
    } : null,
  };
}

const workoutProfiles = new WeakMap();

function workoutProfile(steps) {
  let profile = workoutProfiles.get(steps);
  if (!profile) {
    profile = steps.flatMap(step => {
      if (!isNumber(step.startTime) || !isNumber(step.duration) || step.duration <= 0) return [];
      const free = step.type === 'FreeRide';
      const low = !free && isNumber(step.powerLow) ? Math.max(0,step.powerLow) : 0;
      const high = !free && isNumber(step.powerHigh) ? Math.max(0,step.powerHigh) : low;
      return [{start:step.startTime,end:step.startTime+step.duration,low,high,free}];
    });
    workoutProfiles.set(steps,profile);
  }
  return profile;
}

function readWorkout(state) {
  const workout = state?.workoutClass?.value;
  const data = workoutData(state);
  if (!Array.isArray(data?.steps) || !data.steps.length || !(data.duration > 0) || !workout) return readXertWorkout(state);
  const elapsed = isNumber(workout.elapsed?.value) ? Math.max(0,workout.elapsed.value) : 0;
  const complete = elapsed >= data.duration;
  const index = Math.max(0,Math.min(data.steps.length-1,workout.stepIndex ?? 0));
  const step = data.steps[index];
  const next = data.steps[index+1];
  const target = !complete && step.type !== 'FreeRide' ? workout.calcCurrentStepPower?.() : null;
  const ftp = data.ftp*(1+(state.powerBias?.value ?? 0)/100);
  return {
    name:shortText(data.name || 'Workout',28),
    status:complete ? 'COMPLETE' : workout.status?.value === 'started' ? 'IN PROGRESS' : elapsed > 0 ? 'PAUSED' : 'READY',
    elapsed,duration:data.duration,index,count:data.steps.length,profile:workoutProfile(data.steps),
    remaining:complete ? 0 : Math.max(0,step.startTime+step.duration-elapsed),
    target:isNumber(target) ? Math.max(0,Math.round(target)) : null,
    next:next ? workout.getPowerLabel?.(next,ftp) ?? null : null,
  };
}

function currentGear(doc = document, state = nativeRideState()) {
  const mode = state?.controlMode?.value;
  const watts = state?.targetPower?.value;
  if (mode === 'erg' && isNumber(watts) && watts >= 0) return 'ERG '+Math.round(watts)+' W';
  const realistic = doc.getElementById('terra-gear-hud');
  if ((mode == null || mode === 'gear') && realistic && realistic.style.display !== 'none') {
    const value = realistic.querySelector('#tg-gear-index')?.textContent?.trim();
    if (/^\d+[-–/]\d+$/.test(value ?? '')) return value;
  }
  if (mode === 'gear' && isNumber(state.gear?.value)) return String(state.gear.value);
  for (const readout of doc.querySelectorAll('.road-readout, .gear-indicator, .virtual-gear')) {
    if (readout.closest('#terra-gear-hud,[hidden]')) continue;
    const label = readout.querySelector('.readout-label')?.textContent ?? readout.textContent;
    const erg = /^\s*(?:ERG\s+)?(\d+)\s*W\s*$/i.exec(label ?? '') ||
      (/^\s*\d+\s*$/.test(label ?? '') && /^\s*W\s*$/i.test(readout.querySelector('.readout-unit')?.textContent ?? '')
        ? [null,label.trim()] : null);
    if (erg && (mode == null || mode === 'erg')) return 'ERG '+erg[1]+' W';
    const match = /^\s*Gear\s+(\d+)\s*$/i.exec(label ?? '');
    if (match && (mode == null || mode === 'gear')) return match[1];
  }
  return mode === 'erg' ? 'ERG' : '–';
}

const LIVE_MINIMAP_CLASS = 'terra-stem-live-minimap';

function keepMinimapLayout(active) {
  document.documentElement?.classList.toggle(LIVE_MINIMAP_CLASS,active);
}

function nativeMinimap(doc = document) {
  const canvas = doc.querySelector('.minimap-wrap .map-container canvas');
  return canvas?.width > 0 && canvas.height > 0 ? canvas : null;
}

function makeCoarseTerrainSource() {
  let service;
  let baseMap;
  let waterType;
  let requested;
  let pending = false;
  function sample(x,z) {
    return service?.peekElevationAtZoom(x,z,12) ?? service?.peekElevationAtZoom(x,z,10);
  }
  function waterAt(x,z) {
    if (waterType === undefined) return undefined;
    const type = baseMap?.getGroundType(x,z);
    return type == null ? undefined : type === waterType;
  }
  return {
    waterAt,
    prepare(position,range) {
      if (!isNumber(position?.x) || !isNumber(position?.z)) return null;
      if (!service) {
        try {
          service = globalThis.__modules?.require('/src/lib/3d/world/map/elevation-service.js')?.default;
          const requireModule = globalThis.__modules?.require;
          baseMap = requireModule?.('/src/lib/3d/world/map/base-service.js')?.default;
          waterType = requireModule?.('/src/lib/3d/world/map/tile-service-config.js')?.GROUND_TYPE?.WATER;
        } catch {}
      }
      if (typeof service?.peekElevationAtZoom !== 'function' ||
          typeof service.requestElevationForRect !== 'function') return null;

      const cell = 512;
      const x = Math.round(position.x/cell)*cell, z = Math.round(position.z/cell)*cell;
      const key = x+':'+z+':'+range;
      if (!pending && key !== requested) {
        requested = key;
        pending = true;
        const radius = Math.ceil((range*4+cell/2)/cell)*cell;
        Promise.resolve().then(() => service.requestElevationForRect({
          minX:x-radius,maxX:x+radius,minZ:z-radius,maxZ:z+radius,zoom:12,
        },'low')).catch(report).finally(() => { pending = false; });
      }
      return sample;
    },
  };
}

const BACKLIGHT_LEVELS = {Low:.42,Medium:.72,High:1.04};
let backlight = 'Auto';

function screenBacklight(state) {
  if (Object.hasOwn(BACKLIGHT_LEVELS,backlight)) return BACKLIGHT_LEVELS[backlight];
  return state.rig?.inTunnel || state.lighting?.isDark ? .72 : .96;
}

function patchBacklightShader(descriptor) {
  const marker = 'let baseColor = texColor * mat.baseColor;';
  if (descriptor?.label !== 'skinned' || typeof descriptor.code !== 'string' ||
      !descriptor.code.includes(marker) || !descriptor.code.includes('fn linearToSRGB(')) return descriptor;
  return {...descriptor,code:descriptor.code.replace(marker,marker+
    '\nif (mat.rider < -0.5 && all(in.uv >= vec2<f32>(0.0))) {\n'+
    '  return vec4<f32>(linearToSRGB(clamp(baseColor * mat.emissiveIntensity, vec3<f32>(0.0), vec3<f32>(1.0))), mat.opacity);\n'+
    '}\n')};
}

function installBacklightRenderer(scope,engine,getDraw) {
  const {gpu,format} = engine.device;
  const originalRender = engine.render;
  const pipelines = new Map();
  let active = true;

  function pipelineFor(count) {
    if (!pipelines.has(count)) {
      pipelines.set(count,null);
      Promise.resolve().then(async () => {
        if (!active) return;
        const path = '/src/lib/3d/render/webgpu/engine/';
        const {PIPELINES,DEPTH_FORMAT} = globalThis.__modules.require(path+'pipelines.js');
        const {getPipelineDescriptor} = globalThis.__modules.require(path+'pipeline-descriptor.js');
        const spec = PIPELINES.find(spec => spec.id === 'skinned');
        const stock = {label:spec.id,code:spec.code.join('\n')};
        const screen = patchBacklightShader(stock);
        if (screen === stock) throw new Error('Bike shader no longer has the backlight insertion point');
        const descriptor = getPipelineDescriptor(gpu,{
          ...screen,label:'terra_stem_backlight',groups:spec.groups,
          vertex:{entryPoint:'vs_main',buffers:spec.vertex},
          fragment:{entryPoint:'fs_main',targets:[{format,blend:{
            color:{srcFactor:'src-alpha',dstFactor:'one-minus-src-alpha'},
            alpha:{srcFactor:'one',dstFactor:'one-minus-src-alpha'},
          }}]},
          depthStencil:{format:DEPTH_FORMAT,depthWriteEnabled:true,depthCompare:'less'},
          primitive:{topology:'triangle-list',cullMode:'back',frontFace:'ccw'},
          multisample:{count},
        },engine.layouts);
        const pipeline = await gpu.createRenderPipelineAsync(descriptor);
        if (active) pipelines.set(count,pipeline);
      }).catch(report);
    }
    return pipelines.get(count);
  }

  function render(state,queue) {
    const draw = active && getDraw();
    if (!draw || !queue?.draws?.includes(draw)) return originalRender.call(this,state,queue);
    const originalCreateEncoder = gpu.createCommandEncoder;
    function createCommandEncoder(...args) {
      const encoder = originalCreateEncoder.apply(this,args);
      const begin = encoder.beginRenderPass;
      encoder.beginRenderPass = function (descriptor) {
        const pass = begin.call(this,descriptor);
        if (descriptor.label !== 'main') return pass;
        const pipeline = pipelineFor(descriptor.colorAttachments[0].resolveTarget ? 4 : 1);
        if (!pipeline) return pass;
        const {setPipeline,setBindGroup,drawIndexed} = pass;
        let currentPipeline;
        let entityGroup;
        pass.setPipeline = function (next) {
          currentPipeline = next;
          return setPipeline.call(this,next);
        };
        pass.setBindGroup = function (index,group,...offsets) {
          if (index === 1) entityGroup = group;
          return setBindGroup.call(this,index,group,...offsets);
        };
        pass.drawIndexed = function (...drawArgs) {
          if (entityGroup !== draw.groups[1] || !currentPipeline) return drawIndexed.apply(this,drawArgs);
          // Both pipelines use the same explicit layouts, so the existing bindings carry over.
          setPipeline.call(this,pipeline);
          try { return drawIndexed.apply(this,drawArgs); }
          finally { setPipeline.call(this,currentPipeline); }
        };
        return pass;
      };
      return encoder;
    }
    gpu.createCommandEncoder = createCommandEncoder;
    try { return originalRender.call(this,state,queue); }
    finally {
      if (gpu.createCommandEncoder === createCommandEncoder) gpu.createCommandEncoder = originalCreateEncoder;
    }
  }

  engine.render = render;
  scope.onRelease(() => {
    active = false;
    pipelines.clear();
    if (engine.render === render) engine.render = originalRender;
  });
}

function makeComputer(scope,engine,fit) {
  const {createDraw,createGeometry} = globalThis.__modules.require(GPU_DRAW);
  const dev = engine.device;
  const geometry = createGeometry(dev,scope,{label:'terra_stem_computer',...computerGeometry(fit)});
  const bones = dev.buffer(scope,{label:'terra_stem_matrix',size:4096,
    usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  const material = dev.buffer(scope,{label:'terra_stem_material',
    data:new Float32Array([1,1,1,1,0,0,0,1,-1,0,0,0]),usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  const screen = dev.texture(scope,{label:'terra_stem_screen',size:[WIDTH,HEIGHT],
    format:'rgba8unorm-srgb',usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT});
  const sampler = dev.gpu.createSampler({magFilter:'linear',minFilter:'linear'});
  const draw = createDraw({
    pipeline:'skinned',geometry,castsShadow:false,bounds:[0,0,0,0,0,0],
    groups:{
      1:engine.bindGroup('skinnedEntity',[{binding:0,resource:{buffer:bones}},{binding:1,resource:{buffer:material}}]),
      3:engine.bindGroup('skinnedTextures',[{binding:0,resource:screen.createView()},{binding:7,resource:sampler}]),
    },
  });
  const canvas = new OffscreenCanvas(WIDTH,HEIGHT);
  const ctx = canvas.getContext('2d',{alpha:false});
  const matrix = new Float32Array(16);
  const brightness = new Float32Array(1);
  let appliedBrightness;
  let repaintAt = 0;
  let previous;
  let previousPage;
  let previousSettings;
  let previousClimb;
  let previousWorkoutAvailable;
  let rosterSince = 0;
  const unreadableMinimaps = new WeakSet();
  const coarseTerrain = makeCoarseTerrainSource();
  return {
    draw,
    add(frameState,queue,attachment) {
      const {rider,bike,steering} = attachment;
      const {anchor} = fit;
      const now = performance.now();
      const state = nativeRideState();
      const workout = readWorkout(state);
      const workoutAvailable = workout !== null;
      const status = climbFor(rider);
      const workoutIdentity = workout?.mode ? state.activity.value.data.xert :
        workoutAvailable ? workoutData(state).steps : null;
      applyAutomaticPages(workoutIdentity,status);
      const visiblePage = page;
      const mirrorMinimap = visiblePage === MAP_PAGE && mapOptions.source === 'Biketerra minimap';
      keepMinimapLayout(mirrorMinimap);
      const climbPage = visiblePage === CLIMB_PAGE ? status : null;
      if (now >= repaintAt || previousPage !== page || previousSettings !== layouts || previousClimb !== climbPage || previousWorkoutAvailable !== workoutAvailable) {
        const wallTime = Date.now();
        const readings = [0,1].map(n => rideReadout(frame,rider,n,imperial,wallTime));
        const social = readNativeChat(visiblePage === CHAT_PAGE,now);
        if (visiblePage === RIDERS_PAGE && previousPage !== RIDERS_PAGE) rosterSince = now;
        const riders = visiblePage === RIDERS_PAGE
          ? riderListReadout(frame,rider,app.riderController,wallTime,now-rosterSince,riderOptions.perScreen) : null;
        const layout = visiblePage < CLIMB_PAGE ? layouts[visiblePage] : null;
        const isMap = visiblePage === MAP_PAGE;
        const showMapStats = isMap && mapOptions.position !== 'Hidden';
        const fields = showMapStats ? mapFields : layout;
        const gear = fields?.some(field => field.label === 'GEAR') ? currentGear(document,state) : undefined;
        const rows = layout ? displayRows(layout,readings,frame,rider,imperial,wallTime,graphHistory,gear) : null;
        const nativeCanvas = mirrorMinimap ? nativeMinimap() : null;
        const minimap = nativeCanvas && !unreadableMinimaps.has(nativeCanvas) ? nativeCanvas : null;
        const isTerrain = isMap && mapOptions.source === '3D terrain';
        const coarseHeight = isTerrain ? coarseTerrain.prepare(rider.sim.position,mapOptions.range) : null;
        const map = isMap && !minimap
          ? routeMapReadout(rider.sim,mapOptions.range,mapOptions.source.startsWith('3D '),
            isTerrain ? app?.tiles : undefined,coarseHeight,isTerrain ? coarseTerrain.waterAt : undefined) : null;
        const mapStats = showMapStats
          ? displayRows(mapFields,readings,frame,rider,imperial,wallTime,[],gear).flat().slice(0,3) : [];
        const workoutPage = visiblePage === WORKOUT_PAGE ? workout : null;
        const key = JSON.stringify([visiblePage,climbPage,imperial,rows,workoutAvailable,workoutPage,climbPage ? readings[0].fields : null,riders,riders ? riderOptions : null,social,dataFont,chatFont,chatNameFormat,map,mapStats,isMap ? mapOptions : null,Boolean(minimap)]);
        if (previous !== key || minimap) {
          if (climbPage) paintClimb(ctx,climbPage,imperial,readings[0].fields);
          else if (isMap) paintMap(ctx,map,mapStats,{...mapOptions,imperial},minimap);
          else if (workoutPage) paintWorkout(ctx,workoutPage,readings[0].fields);
          else if (riders) paintRiders(ctx,riders,imperial,riderOptions);
          else if (visiblePage === CHAT_PAGE) paintChat(ctx,social.messages,chatFont,chatNameFormat);
          else paintDisplay(ctx,rows,dataFont);
          paintPageIndicators(ctx,visiblePage,social.unread,workoutAvailable ? PAGE_COUNT+1 : PAGE_COUNT);
          try {
            dev.gpu.queue.copyExternalImageToTexture({source:canvas},{texture:screen},[WIDTH,HEIGHT]);
          } catch (error) {
            if (!minimap || error.name !== 'SecurityError') throw error;
            unreadableMinimaps.add(minimap);
            canvas.width = WIDTH;
            paintMap(ctx,routeMapReadout(rider.sim,mapOptions.range),mapStats,{...mapOptions,imperial});
            paintPageIndicators(ctx,visiblePage,social.unread,workoutAvailable ? PAGE_COUNT+1 : PAGE_COUNT);
            dev.gpu.queue.copyExternalImageToTexture({source:canvas},{texture:screen},[WIDTH,HEIGHT]);
          }
          previous = key;
        }
        repaintAt = now+250;
        previousPage = page;
        previousSettings = layouts;
        previousClimb = climbPage;
        previousWorkoutAvailable = workoutAvailable;
      }
      // Bike Type may finish steering after our pose wrapper returns.
      // Read the current bone matrix after all pose hooks have run.
      const offset = steering*16;
      const transform = bike.boneMatrices.subarray(offset,offset+16);
      matrix.set(transform);
      const pos = rider.sim.position;
      const delta = [pos.x-attachment.position[0],pos.y-attachment.position[1],pos.z-attachment.position[2]];
      for (let i=0;i<3;i++) {
        matrix[12+i] += delta[i]+transform[i]*anchor[0]+transform[4+i]*anchor[1]+transform[8+i]*anchor[2];
        const origin = i === 0 ? frameState.origin[0] : i === 2 ? frameState.origin[1] : 0;
        draw.bounds[i] = matrix[12+i]+origin-.35;
        draw.bounds[i+3] = matrix[12+i]+origin+.35;
      }
      if (!matrix.every(Number.isFinite)) return;
      const level = screenBacklight(frameState);
      if (level !== appliedBrightness) {
        brightness[0] = level;
        dev.write(material,7*Float32Array.BYTES_PER_ELEMENT,brightness);
        appliedBrightness = level;
      }
      dev.write(bones,0,matrix);
      queue.draws.push(draw);
    },
  };
}

function attachFeature(scope,{engine}) {
  let computer;
  let computerScope;
  let activeFit;
  let failed = false;
  installBacklightRenderer(scope,engine,() => computer?.draw);
  return {
    frame(state,queue) {
      try {
        const rider = ownRider();
        computerActive = !!(rider && !rider.sim?.rowing && !rider.sim?.running);
        if (!computerActive) keepMinimapLayout(false);
        if (!computerActive || rider.sim?.curLod === 0 || failed || !mount || mount.rider !== rider || !Array.isArray(queue?.draws)) return;
        const origin = state.origin;
        if (origin[0] !== mount.origin[0] || origin[1] !== mount.origin[1]) return;
        if (activeFit !== mount.fit) {
          computerScope?.release();
          computerScope = scope.child();
          computer = makeComputer(computerScope,engine,mount.fit);
          activeFit = mount.fit;
        }
        computer.add(state,queue,mount);
      } catch (error) {
        failed = true;
        report(error);
      }
    },
  };
}

function refresh() {
  if (closed) return;
  const next = window.btApp;
  if (app === next || typeof next?.addFeature !== 'function') return;
  try {
    installPoseHook();
    const remove = next.addFeature(attachFeature);
    removeFeature?.();
    removeFeature = remove;
    if (app) graphHistory.length = 0;
    promptedClimb = undefined;
    loadedWorkout = undefined;
    app = next;
    mount = undefined;
    computerActive = false;
  } catch (error) {
    report(error);
  }
}

function keydown(event) {
  if (!computerActive || event.defaultPrevented || event.repeat || !event.altKey ||
      event.ctrlKey || event.metaKey || event.shiftKey || event.code !== 'KeyB') return;
  const target = event.target;
  if (target?.isContentEditable || target?.closest?.('input, textarea, select')) return;
  if (nextPage()) event.preventDefault();
}

function nextPage() {
  if (!computerActive) return false;
  const count = PAGE_COUNT+(readWorkout(nativeRideState()) ? 1 : 0);
  page = (page+1)%count;
  return true;
}

function paintPreview(slot) {
  previewSlot = slot;
  if (!slot) return;
  slot.replaceChildren();
  const sample = {timestamp:0,ego:{speed:10.4,speedAvg:9.8,power:243,powerAvg:196,wkg:3.24,
    heartRate:151,heartRateAvg:139,cadence:93,cadenceAvg:88,distance:22540,distanceRemaining:3200,
    climb:419,climbRemaining:205,elevation:270,grade:.062,lat:59.33,lng:18.06,draftFactor:.34,
    lapCount:1,power2:239,leftPedalPercent:48.2,sport:'cycling'},
    riders:[{id:2,name:'Sam Rider',gap:-18,power:219,wkg:2.9,speed:9.8,cadence:91,heartRate:147,lapCount:1,sport:'cycling'}]};
  const rider = {simClock:4321};
  const data = [0,1].map(n => rideReadout(sample,rider,n,imperial,0));
  const history = Array.from({length:61},(_,i) => {
    const factor = 1+.11*Math.sin(i/5)+.07*Math.sin(i/1.8);
    const vary = object => Object.fromEntries(Object.entries(object).map(([key,value]) =>
      [key,isNumber(value) && key !== 'id' ? value*factor : value]));
    return {timestamp:(i-60)*1000,ego:vary(sample.ego),riders:sample.riders.map(vary)};
  });
  const previews = layouts.map((layout,index) => ctx => {
    paintDisplay(ctx,displayRows(layout,data,sample,rider,imperial,0,history,'14'),dataFont);
    paintPageIndicators(ctx,index,0);
  });
  previews.push(ctx => {
    paintRiders(ctx,{rows:[{name:'Alex Rider',own:true,gap:0,power:243},
      {name:'Sam Rider',gap:-18,power:219}],index:0,total:2,pages:1},imperial,riderOptions);
    paintPageIndicators(ctx,RIDERS_PAGE,0);
  });
  previews.push(ctx => {
    paintChat(ctx,[{name:'Alex Rider',text:'Good ride!'}],chatFont,chatNameFormat);
    paintPageIndicators(ctx,CHAT_PAGE,0);
  });
  previews.push(ctx => {
    const terrain = mapOptions.source === '3D terrain' ? Array.from({length:17},(_,row) =>
      Array.from({length:17},(_,column) => {
        const x = (column-8)*22, z = -52+row*22;
        return [x,z,.09*Math.max(0,z)+22*Math.sin(x/75)*Math.sin(z/110)];
      })) : null;
    paintMap(ctx,{terrain,trail:[[0,0],[-8,-32],[-20,-75]],ahead:[[0,0,0],[4,42,1],[30,68,7],[55,105,19],[48,155,27],[30,195,32]]},
      displayRows(mapFields,data,sample,rider,imperial,0,[],'14').flat().slice(0,3),{...mapOptions,imperial});
    paintPageIndicators(ctx,MAP_PAGE,0);
  });
  for (const [index,paint] of previews.entries()) {
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    canvas.style.cssText = 'width: min(45%, 144px); height: auto; margin: .25rem;';
    canvas.setAttribute('aria-label',index < 2 ? 'Stem Computer page '+(index+1)+' preview' : ['Rider List preview','Chat preview','Route Map preview'][index-2]);
    paint(canvas.getContext('2d'));
    slot.append(canvas);
  }
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Available data fields';
  details.append(summary);
  for (const [heading,names] of [
    ['Ride stats',[...FIELD_KEYS.keys(),...Object.keys(BROADCAST_FIELDS)]],
    ['Closest rider',Object.keys(RIDER_FIELDS).map(key => 'rider.'+key)],
    ['Broadcast',['rider count','timestamp','ego.<field>']],
  ]) {
    const label = document.createElement('strong');
    label.textContent = heading;
    const fields = document.createElement('ul');
    fields.style.cssText = 'columns: 2; margin: .25rem 0 .75rem; padding-left: 1.25rem;';
    for (const name of names) {
      const row = document.createElement('li');
      row.textContent = name;
      fields.append(row);
    }
    details.append(label,fields);
  }
  const hint = document.createElement('p');
  hint.textContent = 'Add :graph to chart the last 60 seconds of a numeric broadcast field. Example: Power:large:graph. Use ego.<field> for additional raw feed fields.';
  details.append(hint);
  slot.append(details);
}

function climbFor(rider) {
  const sim = rider?.sim;
  const pathId = sim?.currentPath?.id ?? sim?.pathId;
  if (!climb || (pathId != null && climb.pathId !== pathId) ||
      (climb.riderId != null && sim?.id !== climb.riderId)) return NO_CLIMBS;
  return climb;
}

function receiveClimb(next) {
  const valid = next && (next.mode === 'none' ||
    (['active','summit','approach'].includes(next.mode) && isNumber(next.index)));
  climb = valid ? next : null;

}

function readSettings() {
  const revision = ++settingsRead;
  return terra.settings.all().then(values => {
    if (closed || revision !== settingsRead) return;
    imperial = values.speed_unit === 'Imperial';
    backlight = values.backlight;
    autoClimb = values.climb_page !== false;
    const scale = value => Object.hasOwn(FONT_SCALES,value) ? FONT_SCALES[value] : 1;
    const riderScale = scale(values.rider_text_size ?? 'Large');
    dataFont = scale(values.data_text_size);
    chatFont = scale(values.chat_text_size);
    chatNameFormat = values.chat_name_format;
    const perScreen = Number(values.riders_per_screen);
    riderOptions = {
      nameFormat:values.rider_name_format,
      nameSize:Math.round(26*riderScale),
      detailSize:Math.round(19*riderScale),
      perScreen:[3,4,5].includes(perScreen) ? perScreen : 4,
      gap:values.rider_show_gap !== false,
      power:values.rider_show_power !== false,
    };
    layouts = ['page_one','page_two'].map((key,i) => parseLayout(values[key],DEFAULT_LAYOUTS[i]));
    mapFields = parseLayout(values.map_fields,DEFAULT_MAP_FIELDS).slice(0,3)
      .map(field => ({...field,span:2,graph:false}));
    mapOptions = {
      position:['Top','Bottom','Hidden'].includes(values.map_stats_position) ? values.map_stats_position : 'Bottom',
      source:['Route line','3D route','3D terrain'].includes(values.map_source) ? values.map_source : 'Biketerra minimap',
      range:Object.hasOwn(MAP_RANGES,values.map_zoom) ? MAP_RANGES[values.map_zoom] : MAP_RANGES.Standard,
    };
    if (previewSlot) paintPreview(previewSlot);
  }).catch(report);
}

// Keep the native canvas sized while the HUD is hidden. Visibility keeps
// the HUD off screen and out of keyboard navigation.
terra.ui.addStyle(`
  html.${LIVE_MINIMAP_CLASS} .hud.hidden:has(.minimap-wrap .map-container canvas) {
    display: grid !important;
    opacity: 0 !important;
  }
  html.${LIVE_MINIMAP_CLASS} .hud.hidden:has(.minimap-wrap .map-container canvas),
  html.${LIVE_MINIMAP_CLASS} .hud.hidden:has(.minimap-wrap .map-container canvas) * {
    visibility: hidden !important;
    pointer-events: none !important;
  }
`);

const refreshTimer = setInterval(refresh,350);
const unsubscribe = terra.ride.onRide(next => {
  frame = next;
  if (!isNumber(next?.timestamp) || next.timestamp <= (graphHistory.at(-1)?.timestamp ?? -Infinity)) return;
  graphHistory.push(next);
  while (graphHistory.length > 180 || graphHistory[0].timestamp < next.timestamp-GRAPH_SECONDS*1000) {
    graphHistory.shift();
  }
});
const unsubscribeClimb = terra.bus.on('terra-climb:computer',receiveClimb);
const unsubscribePage = terra.bus.on('stem-computer:next-page',nextPage);
terra.settings.onChange(readSettings);
terra.settings.preview(paintPreview);
window.addEventListener('keydown',keydown);
terra.onCleanup(() => {
  closed = true;
  keepMinimapLayout(false);
  clearInterval(refreshTimer);
  unsubscribe?.();
  unsubscribeClimb?.();
  unsubscribePage?.();
  previewSlot = undefined;
  window.removeEventListener('keydown',keydown);
  try { removeFeature?.(); } catch (error) { report(error); }
  if (posePrototype?.updateTransforms === captureTransforms) posePrototype.updateTransforms = originalTransforms;
  app = undefined;
  mount = undefined;
  computerActive = false;
});
readSettings();
refresh();
