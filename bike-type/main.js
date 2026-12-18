const MODEL_MODULE = '/src/lib/ride/riders/bike-models.js';
const WEBGPU_RIDERS = '/src/lib/3d/render/webgpu/riders/';
const MODEL_KEYS = {
  'Hardtail MTB':'TerraHardtail',
  'Full-suspension MTB':'TerraFullSuspension',
  Gravel:'TerraGravel',
  Recumbent:'TerraRecumbent',
};
let chosen = 'Road';
let ended = false;
let active;
let catalog;
let prototype;
let originalPose;
let refreshing = false;
let warning;
let settingsRevision = 0;
let retryAfter = 0;
const models = new Map();

function poseBike(origin) {
  const result = originalPose.call(this,origin);
  try { updateCustomBike(this); }
  catch (error) {
    if (warning !== 'pose') {
      warning = 'pose';
      terra.log('Custom bike pose could not be applied',String(error));
    }
  }
  return result;
}

function restore() {
  if (!active) return;
  const {rider,own,original} = active;
  if (rider.config.bike?.model === own) {
    if (rider.config.bike === active.applied) rider.config.bike = original;
    else {
      const current = {...rider.config.bike};
      if (original && Object.hasOwn(original,'model')) current.model = original.model;
      else delete current.model;
      rider.config.bike = current;
    }
  }
  active = undefined;
}

async function register(type,requireModule) {
  if (models.has(type)) return;
  const road = catalog.Canyon;
  if (type !== 'Gravel' && type !== 'Recumbent' && !STOCK_REF) {
    const stock = await requireModule(WEBGPU_RIDERS+'glb.js').loadGlb(road.src);
    STOCK_REF = stockReference(stock);
    mtbCache.clear();
    terra.log('Bike Type stock reference',JSON.stringify(STOCK_REF));
  }
  const source = type === 'Gravel'
    ? stockBikeGeometry(await requireModule(WEBGPU_RIDERS+'glb.js').loadGlb(road.src))
    : customBikeGeometry(type);
  if (ended) return;
  const bytes = encodeBike(source);
  const url = URL.createObjectURL(new Blob([bytes],{type:'model/gltf-binary'}));
  const key = MODEL_KEYS[type];
  // Verify the exact game loader accepts the model before selecting it.
  try { await requireModule(WEBGPU_RIDERS+'glb.js').loadGlb(url); }
  catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  if (ended) {
    URL.revokeObjectURL(url);
    return;
  }
  const entry = {name:key,src:url,metrics:road.metrics};
  Object.defineProperty(catalog,key,{value:entry,configurable:true});
  models.set(type,{entry,url});
}

async function sync() {
  if (ended || refreshing) return;
  const rider = window.btApp?.riderController?.ego;
  if (active && (active.rider !== rider || active.own !== MODEL_KEYS[chosen] || rider?.sim?.rowing)) restore();
  if (!rider?.config || rider.sim?.rowing || !MODEL_KEYS[chosen] || Date.now() < retryAfter) return;
  const requireModule = globalThis.__modules?.require;
  if (!requireModule) return;
  refreshing = true;
  const type = chosen;
  try {
    catalog ??= requireModule(MODEL_MODULE).default;
    if (!catalog?.Canyon) throw new Error('Bike model catalog unavailable');
    await register(type,requireModule);
    if (ended || chosen !== type || window.btApp?.riderController?.ego !== rider || rider.sim?.rowing) return;
    if (type !== 'Gravel' && !prototype) {
      const target = requireModule(WEBGPU_RIDERS+'pose.js').default.prototype;
      if (typeof target.updateTransforms !== 'function') throw new Error('Rider pose unavailable');
      originalPose = target.updateTransforms;
      target.updateTransforms = poseBike;
      prototype = target;
    }
    const own = MODEL_KEYS[type];
    if (rider.config.bike?.model === own) return;
    const original = rider.config.bike;
    const applied = {...original,model:own};
    active = {rider,original,own,applied};
    rider.config.bike = applied;
    warning = undefined;
  } catch (error) {
    retryAfter = Date.now()+5000;
    if (warning !== type) {
      warning = type;
      terra.log('Bike Type could not load '+type,String(error));
    }
  } finally {
    refreshing = false;
  }
}

function readSetting() {
  const revision = ++settingsRevision;
  return terra.settings.get('bike').then(value => {
    if (ended || revision !== settingsRevision) return;
    chosen = Object.hasOwn(MODEL_KEYS,value) ? value : 'Road';
    retryAfter = 0;
    return sync();
  }).catch(error => terra.log('Bike Type setting unavailable',String(error)));
}

const timer = setInterval(sync,350);
terra.settings.onChange(readSetting);
terra.onCleanup(() => {
  ended = true;
  clearInterval(timer);
  restore();
  if (prototype?.updateTransforms === poseBike) prototype.updateTransforms = originalPose;
  for (const [type,{entry,url}] of models) {
    const key = MODEL_KEYS[type];
    if (catalog[key] === entry) delete catalog[key];
    URL.revokeObjectURL(url);
  }
  models.clear();
});
readSetting();
