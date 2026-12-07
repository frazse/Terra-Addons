const METRES_PER_DEGREE = 111320;
const QUERY_RADIUS = 900;
const REFRESH_DISTANCE = 350;
const MAX_ROUTE_DISTANCE = 20;
const SCENERY_DISTANCE = 80;
const RAD = Math.PI / 180;

function eastScale(lat) {
  return METRES_PER_DEGREE * Math.cos(lat * RAD);
}

function routePoint(entry) {
  const node = entry?.pathNode ?? entry;
  const point = node?.p ?? node?.pos ?? node?.position;
  return point && [point.x, point.y, point.z].every(Number.isFinite) ? { x: point.x, y: point.y, z: point.z, halfWidth: node.halfWidth ?? entry?.halfWidth } : null;
}

function approachBearing(dx, dz) {
  return (Math.atan2(-dx, dz) / RAD + 360) % 360;
}

function explicitBearing(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const direction = String(value).trim().toUpperCase();
  if (/^[+-]?\d+(?:\.\d+)?$/.test(direction)) {
    const degrees = Number(direction);
    if (Number.isFinite(degrees)) return ((degrees % 360) + 360) % 360;
  }
  const compass = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
    'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const index = compass.indexOf(direction);
  return index < 0 ? undefined : index * 22.5;
}

function nearestRoutePoint(points, x, z, maxDistance = MAX_ROUTE_DISTANCE) {
  let nearest = null;
  let bestDistance = maxDistance;
  let distanceFromStart = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (!a || !b) continue;
    const dx = b.x - a.x, dz = b.z - a.z;
    const dy = b.y - a.y;
    const segmentLength = Math.hypot(dx, dy, dz);
    const lengthSq = dx * dx + dz * dz;
    if (lengthSq) {
      const fraction = ((x - a.x) * dx + (z - a.z) * dz) / lengthSq;
      const t = Math.max(0, Math.min(1, fraction));
      const distance = Math.hypot(x - (a.x + t * dx), z - (a.z + t * dz));
      if (distance < bestDistance) {
        bestDistance = distance;
        const widthA = a.halfWidth ?? 3.2, widthB = b.halfWidth ?? 3.2;
        nearest = { distance, halfWidth: widthA + (widthB - widthA) * t, bearing: approachBearing(dx, dz), y: a.y + t * dy, routeMetres: distanceFromStart + t * segmentLength };
      }
    }
    distanceFromStart += segmentLength;
  }
  return nearest;
}

function signAppearance(tags) {
  const sign = tags.traffic_sign;
  if (tags.highway === 'traffic_signals') return 'signal';
  if (tags.highway === 'stop' || sign === 'stop') return 'stop';
  if (tags.highway === 'give_way' || sign === 'give_way') return 'yield';
  if (sign === 'maxspeed' || tags.maxspeed) {
    const speed = /^(\d{1,3})(?: ?(mph|km\/h))?$/.exec(tags.maxspeed ?? '');
    if (speed && Number(speed[1]) > 0) return `speed:${Number(speed[1])}${speed[2] === 'mph' ? ' mph' : ''}`;
  }
  return null;
}

const roadsideHighways = /^(stop|give_way|traffic_signals|bus_stop|platform|crossing|street_lamp|milestone|speed_camera|emergency_access_point)$/;
const roadsideAmenities = /^(bus_station|shelter|bench|bicycle_parking|drinking_water|telephone|waste_basket)$/;
const roadsideTourism = /^(information|viewpoint)$/;

function roadsideFeature(tags) {
  return tags.traffic_sign ? `Sign ${tags.traffic_sign}` :
    tags['traffic_sign:forward'] || tags['traffic_sign:backward'] ? 'Directional traffic sign' :
    roadsideHighways.test(tags.highway) ? tags.highway :
    tags.public_transport ? `Transit ${tags.public_transport}` :
    tags.barrier ? `Barrier ${tags.barrier}` :
    tags.traffic_calming ? `Traffic calming ${tags.traffic_calming}` :
    tags.railway === 'level_crossing' ? 'Rail crossing' :
    roadsideAmenities.test(tags.amenity) ? tags.amenity :
    roadsideTourism.test(tags.tourism) ? tags.tourism :
    tags.emergency ? `Emergency ${tags.emergency}` : null;
}

function osmRoadWidth(tags) {
  const width = Number(tags?.width);
  const lanes = Number(tags?.lanes);
  return width >= 2.5 && width <= 30 ? width :
    Number.isInteger(lanes) && lanes >= 1 && lanes <= 8 ? lanes * 3 : 6;
}

function busStopShoulders(x, z, blockers) {
  let nearest;
  for (const { a, b, halfWidth, name } of blockers) {
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    const dx = (b.x - a.x) / length, dz = (b.z - a.z) / length;
    const along = (x - a.x) * dx + (z - a.z) * dz;
    if (along < 0 || along > length) continue;
    const side = (z - a.z) * dx - (x - a.x) * dz;
    if (!nearest || Math.abs(side) < Math.abs(nearest.side)) {
      nearest = { dx, dz, side, halfWidth, name };
    }
  }
  if (!nearest || Math.abs(nearest.side) < 0.3) return [];
  const { dx, dz, side, halfWidth, name } = nearest;
  return [0, 0.75, 1.5, 2.25].map(extra => {
    const shift = Math.sign(side) * (halfWidth + 0.75 + extra) - side;
    return { x: x - dz * shift, z: z + dx * shift, name };
  });
}

function terrainElevation(tiles, x, z) {
  // heightAt returns zero for unloaded tiles. Check residency separately so sea level stays valid.
  if (typeof tiles?.tileAt !== 'function' || typeof tiles.heightAt !== 'function' ||
    !tiles.tileAt(x, z)) return undefined;
  const height = tiles.heightAt(x, z);
  return Number.isFinite(height) ? height : undefined;
}

function onRenderedRoad(tiles, x, z, routeMatch) {
  if (routeMatch && routeMatch.distance < routeMatch.halfWidth + .4) return true;
  const tileData = tiles?.tileAt?.(x, z)?.carve?.current?.tileData;
  const ambient = tileData?._btAmbQuery?.(x, z);
  if (ambient && ambient.edge < .4) return true;
  // Also cover native ambient roads when the enhanced-road spatial query is absent.
  if (!tileData?._btAmbQuery) {
    for (const { points, hw } of tileData?.ambientRoadPolylines ?? []) {
      if (!Number.isFinite(hw)) continue;
      for (let i = 1; i < points.length; i++) {
        if (onPavement(x, z, { a: points[i - 1], b: points[i], halfWidth: hw })) return true;
      }
    }
  }
  return false;
}

function placeSigns(elements, anchor, route, driveLeft, report, tiles) {
  const nodes = new Map(
    elements.filter(element => element.type === 'node').map(node => [node.id, node])
  );
  const parents = new Map();
  for (const way of elements) {
    if (way.type !== 'way' || !way.tags?.highway || !Array.isArray(way.nodes)) continue;
    for (let index = 0; index < way.nodes.length; index++) {
      const id = way.nodes[index];
      if (!nodes.has(id)) continue;
      if (!parents.has(id)) parents.set(id, []);
      parents.get(id).push({ way, index });
    }
  }

  const scale = eastScale(anchor.lat);
  const project = ({ lat, lon }) => ({
    x: anchor.x + ((lon - anchor.lng + 540) % 360 - 180) * scale,
    z: anchor.z + (anchor.lat - lat) * METRES_PER_DEGREE,
  });
  const hasCoordinates = point => point && [point.lat, point.lon].every(Number.isFinite);
  const pavement = [];
  for (const way of elements) {
    if (way.type !== 'way' || !way.tags?.highway || !Array.isArray(way.geometry)) continue;
    if (['platform', 'footway', 'steps', 'path', 'cycleway'].includes(way.tags.highway)) continue;
    const halfWidth = osmRoadWidth(way.tags) / 2;
    for (let i = 1; i < way.geometry.length; i++) {
      const a = way.geometry[i - 1], b = way.geometry[i];
      if (hasCoordinates(a) && hasCoordinates(b) && (a.lat !== b.lat || a.lon !== b.lon)) {
        pavement.push({ a: project(a), b: project(b), halfWidth, name: way.tags.name });
      }
    }
  }
  const placements = [];
  const seen = new Set();
  for (const node of elements) {
    const tags = node.tags ?? {};
    const appearance = node.type === 'node' ? signAppearance(tags) : null;
    const type = roadsideFeature(tags) ?? appearance;
    const id = `${node.type}/${node.id}`;
    if (!type || seen.has(id)) continue;
    seen.add(id);
    const candidate = { id, type, name: tags.name ?? tags.ref ?? null };
    report.push(candidate);
    const location = hasCoordinates(node) ? node : node.center;
    if (!hasCoordinates(location)) {
      candidate.reason = 'No point geometry';
      continue;
    }
    const { x, z } = project(location);
    const routePoint = nearestRoutePoint(route, x, z, SCENERY_DISTANCE);
    if (!routePoint) {
      candidate.reason = `Outside the ${SCENERY_DISTANCE} m scenery corridor`;
      continue;
    }
    candidate.routeMetres = Math.round(routePoint.routeMetres);
    candidate.metresFromRoute = Math.round(routePoint.distance);
    const direction = tags['traffic_signals:direction'] ?? tags['stop:direction'] ?? tags.direction;
    const rotation = explicitBearing(tags.rotation) ?? explicitBearing(direction);
    const place = (px, pz, bearing, source, road) => {
      const finalPoint = nearestRoutePoint(route, px, pz, SCENERY_DISTANCE);
      if (!finalPoint || onRenderedRoad(tiles, px, pz, finalPoint) || pavement.some(segment => onPavement(px, pz, segment))) return false;
      const label = (type.replaceAll('_', ' ') + (candidate.name ? ` | ${candidate.name}` : '')).slice(0, 100);
      const ground = terrainElevation(tiles, px, pz);
      const entry = { x: px, z: pz, ...finalPoint, y: ground ?? finalPoint.y, bearing: rotation ?? bearing ?? finalPoint.bearing,
        heightSource: ground === undefined ? 'route' : 'terrain',
        appearance: appearance ?? (type === 'bench' ? 'bench' : `guide:${label}`), roadName: road, source };
      placements.push(entry);
      (candidate.placements ??= []).push({ ...entry });
      return true;
    };
    if (!appearance) {
      const onRoadFeature = (node.type === 'node' && parents.has(node.id)) || tags.public_transport === 'stop_position';
      if (onRoadFeature) {
        candidate.reason = 'Needs placement specific to this feature';
      } else {
        if (place(x, z, undefined, node.type === 'node' ? 'mapped' : 'inferred')) continue;
        const blockers = pavement.filter(segment => onPavement(x, z, segment));
        candidate.blockingRoads = [...new Set(blockers.map(road => road.name ?? '(unnamed road)'))];
        if (node.type === 'node' && tags.highway === 'bus_stop' &&
          busStopShoulders(x, z, blockers).some(spot =>
            place(spot.x, spot.z, undefined, 'inferred', spot.name))) continue;
        candidate.reason = 'No clear roadside position';
      }
      continue;
    }
    const placeSignalOnShoulder = (px, pz, bearing, offset = 0, road) => {
      const angle = bearing * RAD;
      const upstreamX = Math.sin(angle), upstreamZ = -Math.cos(angle);
      const side = driveLeft ? -1 : 1;
      for (const setback of [0, 3, 6, 9]) {
        for (const extra of [0, 1, 2, 3.5, 5, 7, 9]) {
          const lateral = (offset + extra) * side;
          if (place(px + upstreamX * setback + upstreamZ * lateral,
            pz + upstreamZ * setback - upstreamX * lateral, bearing, 'inferred', road)) return true;
        }
      }
      return false;
    };
    const matches = parents.get(node.id);
    if (!matches) {
      if (!place(x, z, undefined, 'mapped') &&
          !(appearance === 'signal' && placeSignalOnShoulder(x, z, rotation ?? routePoint.bearing, 1))) {
        candidate.reason = 'No clear roadside position';
      }
      continue;
    }
    const junction = !direction && (appearance === 'signal' || tags.stop === 'all');
    if (!junction && matches.length !== 1) {
      if (!(appearance === 'signal' && placeSignalOnShoulder(x, z, rotation ?? routePoint.bearing, 1))) {
        candidate.reason = 'Ambiguous approach';
      }
      continue;
    }

    const bearings = [];
    for (const { way, index } of matches) {
      const oneWay = way.tags?.oneway ?? (way.tags?.junction === 'roundabout' ? 'yes' : undefined);
      const steps = direction === 'forward' ? [-1] : direction === 'backward' ? [1] :
        oneWay === 'yes' ? [-1] : oneWay === '-1' ? [1] : junction || rotation !== undefined ? [-1, 1] : [];
      const offset = (osmRoadWidth(way.tags) / 2 + 0.75) * (driveLeft ? -1 : 1);
      const setback = junction ? 8 : 1;
      for (const step of steps) {
        const upstream = way.geometry?.[index + step];
        if (!upstream || ![upstream.lat, upstream.lon].every(Number.isFinite)) continue;
        const east = (upstream.lon - node.lon) * scale;
        const south = (node.lat - upstream.lat) * METRES_PER_DEGREE;
        const length = Math.hypot(east, south);
        if (length < 0.5) continue;
        const nx = east / length, nz = south / length;
        const bearing = approachBearing(-nx, -nz);
        if (rotation !== undefined && direction !== 'forward' && direction !== 'backward' &&
            Math.abs((bearing - rotation + 540) % 360 - 180) > 90) continue;
        if (bearings.some(other => Math.abs((bearing - other + 540) % 360 - 180) < 15)) continue;
        if (appearance === 'signal') {
          const distance = Math.min(setback, length);
          if (placeSignalOnShoulder(x + nx * distance, z + nz * distance,
            bearing, Math.abs(offset), way.tags?.name)) bearings.push(bearing);
          continue;
        }
        for (const shift of [0, 3, 6, 9]) {
          const distance = Math.min(setback + shift, length);
          if (!place(x + nz * offset + nx * distance, z - nx * offset + nz * distance,
            bearing, 'inferred', way.tags?.name)) continue;
          bearings.push(bearing);
          break;
        }
      }
    }
    if (!candidate.placements &&
        !(appearance === 'signal' && placeSignalOnShoulder(x, z, rotation ?? routePoint.bearing, 1))) {
      candidate.reason = 'No clear shoulder or mapped approach direction';
    }
  }
  return placements;
}

function makeOverpassQuery({ lat, lng }) {
  // A rounded search center keeps the request independent of the exact rider fix.
  const center = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  const [centerLat, centerLng] = center.split(',').map(Number);
  const box = radius => {
    const latPad = radius / METRES_PER_DEGREE;
    const lngPad = radius / eastScale(centerLat);
    const west = centerLng - lngPad, east = centerLng + lngPad;
    return west < -180 || east > 180 ? '' :
      `(${[centerLat - latPad, west, centerLat + latPad, east].map(n => n.toFixed(5)).join(',')})`;
  };
  const area = box(QUERY_RADIUS) || `(around:${QUERY_RADIUS},${center})`;
  const bounds = box(QUERY_RADIUS + 150);
  return osmQuery(area, bounds, 15);
}

function osmQuery(area, bounds, timeout) {
  const filters = [
    '["traffic_sign"]', '["traffic_sign:forward"]', '["traffic_sign:backward"]',
    `["highway"~"${roadsideHighways.source}"]`, '["public_transport"]',
    '["barrier"]', '["traffic_calming"]', '["railway"="level_crossing"]', '["emergency"]',
    `["amenity"~"${roadsideAmenities.source}"]`, `["tourism"~"${roadsideTourism.source}"]`,
  ];
  const features = filters.map(filter => `nwr${area}${filter};`).join('') + `node${area}["maxspeed"];`;
  return `[out:json][timeout:${timeout}];(${features});out center;way${area}["highway"];out geom${bounds};`;
}

const OSM_CACHE_KEY = 'overpass-v1';
const OSM_CACHE_AGE = 7 * 86400 * 1000;
const OSM_ENDPOINTS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];

function validOverpassData(data) {
  return Array.isArray(data?.elements) && !data.remark &&
    data.elements.every(item => item && typeof item === 'object');
}

function osmDistance(a, b) {
  const longitude = ((a.lng - b.lng + 540) % 360) - 180;
  return Math.hypot(longitude * eastScale(a.lat), (a.lat - b.lat) * METRES_PER_DEGREE);
}

function parseBiketerraTarget(url) {
  const validId = /^[A-Za-z0-9_-]{1,64}$/;
  if (url.pathname.replace(/\/+$/, '') === '/ride') {
    for (const kind of ['route', 'event']) {
      const id = url.searchParams.get(kind);
      if (id && validId.test(id)) return { kind, id };
    }
  }
  const spectate = url.pathname.match(/^\/spectate\/([A-Za-z0-9_-]{1,64})\/?$/);
  return spectate ? { kind: 'event', id: spectate[1] } : null;
}

function writeRideOsmArea(target, center, data, fetchedAt = Date.now()) {
  const rounded = { lat: Number(center.lat.toFixed(3)), lng: Number(center.lng.toFixed(3)) };
  const key = `${rounded.lat},${rounded.lng}:${QUERY_RADIUS}`;
  return terra.osmCache.putArea(target.kind, target.id, {
    key, center: rounded, radiusM: QUERY_RADIUS, fetchedAt, data,
  });
}

function areaCoversCenter(record, center) {
  const centers = record?.data?.terraSceneryCenters;
  if (Array.isArray(centers)) return centers.some(point => osmDistance(center, point) < REFRESH_DISTANCE);
  return record?.center && osmDistance(center, record.center) < REFRESH_DISTANCE;
}

async function loadNearbyOsm(center, target, legacyRoute, signal) {
  const api = target && terra.osmCache;
  const covers = record => validOverpassData(record?.data) && areaCoversCenter(record, center);
  let cached;
  if (api) {
    try {
      const file = await api.get(target.kind, target.id);
      cached = file?.areas?.filter(covers).sort((a, b) => b.fetchedAt - a.fetchedAt)[0];
    } catch (error) {
      terra.log('Could not read per-ride OSM cache', String(error));
    }
  }
  let records = [];
  if (!cached) {
    const stored = await terra.storage.get(OSM_CACHE_KEY, []).catch(() => []);
    if (Array.isArray(stored)) records = stored;
    const legacy = records.find(record => covers(record) && record.route === legacyRoute);
    if (legacy) cached = { ...legacy, fetchedAt: legacy.savedAt };
  }
  if (signal.aborted) throw signal.reason;
  const saveArea = async (data, areaCenter, fetchedAt = Date.now()) => {
    try {
      if (api) {
        await writeRideOsmArea(target, areaCenter, data, fetchedAt);
      } else {
        const updated = [{ route: legacyRoute, center: areaCenter, data, savedAt: fetchedAt },
          ...records.filter(record => record?.route !== legacyRoute || !covers(record))].slice(0, 24);
        await terra.storage.set(OSM_CACHE_KEY, updated);
      }
    } catch (error) {
      terra.log('Could not save OSM cache', String(error));
    }
  };
  if (cached && Date.now() - cached.fetchedAt < OSM_CACHE_AGE) {
    if (api && !cached.key) await saveArea(cached.data, cached.center, cached.fetchedAt);
    return { data: cached.data, source: api ? `${target.kind}-${target.id} cache` : 'cache' };
  }

  let result;
  try {
    result = await fetchOsmArea(center, signal);
  } catch (error) {
    if (!signal.aborted && cached) return { data: cached.data, source: 'older cache', stale: true };
    throw error;
  }
  await saveArea(result.data, center);
  return result;
}

async function fetchOsmArea(center, signal, routeQuery) {
  const failures = [];
  for (const endpoint of OSM_ENDPOINTS) {
    if (signal.aborted) throw signal.reason;
    const url = new URL(endpoint);
    const started = Date.now();
    terra.log(`Looking up OSM roadside data on ${url.hostname}.`);
    try {
      const params = new URLSearchParams({ data: routeQuery ?? makeOverpassQuery(center) });
      const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(routeQuery ? 75000 : 35000)]) };
      if (routeQuery) {
        options.method = 'POST';
        options.body = params;
      } else url.search = params.toString();
      const response = await fetch(url, options);
      const body = await response.text();
      if (routeQuery && [429, 502, 503, 504].includes(response.status)) {
        throw Object.assign(new Error(`Overpass HTTP ${response.status}; waiting before retry`), { busy: true });
      }
      if (!response.ok) throw Object.assign(new Error(`Overpass HTTP ${response.status}`),
        { tooLarge: response.status === 413 });
      const data = JSON.parse(body);
      if (!validOverpassData(data)) {
        throw Object.assign(new Error(data?.remark || 'Incomplete Overpass response'),
          { tooLarge: /out of memory|query timed out|exceeded.*(?:memory|size)/i.test(data?.remark ?? '') });
      }
      if (signal.aborted) throw signal.reason;
      return { data, source: url.hostname };
    } catch (failure) {
      if (signal.aborted) throw signal.reason;
      const message = `${url.hostname} after ${Date.now() - started} ms: ${String(failure)}`;
      if (routeQuery && (failure.busy || failure.tooLarge)) throw failure;
      failures.push(message);
      terra.log(message);
    }
  }
  if (signal.aborted) throw signal.reason;
  throw new Error(failures.join(' | '));
}

const ROAD_ZOOM = 13;
const ROAD_TILES = 'https://tiles.biketerra.com/roads';
const tileCache = new Map();

function nearbyRoadTiles({ lat, lng }) {
  const size = 2 ** ROAD_ZOOM;
  const x = lon => Math.floor((lon + 180) / 360 * size);
  const y = latitude => {
    const clamped = Math.max(-85.05, Math.min(85.05, latitude));
    return Math.floor((1 - Math.asinh(Math.tan(clamped * RAD)) / Math.PI) / 2 * size);
  };
  const latPad = QUERY_RADIUS / METRES_PER_DEGREE;
  const lngPad = QUERY_RADIUS / eastScale(lat);
  const urls = [];
  for (let col = x(lng - lngPad); col <= x(lng + lngPad); col++) {
    for (let row = y(lat + latPad); row <= y(lat - latPad); row++) {
      urls.push(`${ROAD_TILES}/${ROAD_ZOOM}/${(col + size) % size}/${row}`);
    }
  }
  return urls;
}

async function fetchRoadTile(url) {
  const cached = tileCache.get(url);
  if (cached) return cached;
  const response = await fetch(url, { cache: 'force-cache', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Road tile HTTP ${response.status}`);
  const tile = await response.json();
  if (tile.type !== 'FeatureCollection' || !Array.isArray(tile.features)) {
    throw new Error('Invalid Biketerra road tile');
  }
  if (tileCache.size >= 24) tileCache.delete(tileCache.keys().next().value);
  if (!disposed) tileCache.set(url, tile.features);
  return tile.features;
}

function readRules(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  return Array.isArray(value) ? value : [];
}

function tileSpeedPlacement(features, center, origin, route, driveLeft) {
  const scale = eastScale(origin.lat);
  const segments = [];
  const pavement = [];
  const roads = [];
  const byId = new Map();
  for (const feature of features) {
    const properties = feature?.properties;
    const geometry = feature?.geometry;
    if (!properties || !geometry) continue;
    const lines = geometry.type === 'LineString' ? [geometry.coordinates] :
      geometry.type === 'MultiLineString' ? geometry.coordinates : [];
    const width = Number(properties.width);
    const narrow = ['service', 'living_street'].includes(properties.roadClass);
    const halfWidth = Math.max(narrow ? 1.8 : 3.2, Math.min(5.5, width > 0 ? width / 2 : 3.2));
    let points;
    for (const line of lines ?? []) {
      if (!Array.isArray(line)) continue;
      points = [];
      let length = 0;
      for (const coordinates of line) {
        if (!Array.isArray(coordinates) || coordinates.length < 2 ||
            !coordinates.slice(0, 2).every(Number.isFinite)) continue;
        const [lon, lat] = coordinates;
        const deltaLng = (lon - origin.lng + 540) % 360 - 180;
        const point = { x: origin.x + deltaLng * scale, z: origin.z + (origin.lat - lat) * METRES_PER_DEGREE };
        const previous = points.at(-1);
        const metres = previous ? Math.hypot(point.x - previous.x, point.z - previous.z) : 0;
        if (previous && metres < 0.001) continue;
        length += metres;
        points.push({ ...point, length });
        if (previous) pavement.push({ a: previous, b: point, halfWidth });
      }
    }
    // MultiLineString linear references can cross gaps, but their pavement still obstructs a sign.
    if (geometry.type !== 'LineString' || (points?.length ?? 0) < 2) continue;
    const length = points.at(-1).length;
    const offset = (halfWidth + 0.75) * (driveLeft ? -1 : 1);
    const restrictions = readRules(properties.access_restrictions);
    const road = { properties, points, length, offset, restrictions,
      connectors: new Map(readRules(properties.connectors).map(c => [c.connector_id, c.at])) };
    roads.push(road);
    if (properties.id) byId.set(properties.id, road);
    for (const rule of readRules(properties.speed_limits)) {
      if (Object.keys(rule?.when ?? {}).some(key => key !== 'heading')) continue;
      const speed = rule?.max_speed?.value;
      const unit = rule?.max_speed?.unit;
      if (!Number.isInteger(speed) || speed < 1 || speed > 999 || !['mph', 'km/h'].includes(unit)) continue;
      if (rule.between != null && !Array.isArray(rule.between)) continue;
      const [start, end] = rule.between ?? [0, 1];
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 1 || end <= start) continue;
      const appearance = `speed:${speed}${unit === 'mph' ? ' mph' : ''}`;
      for (const heading of ['forward', 'backward']) {
        if (rule.when?.heading && rule.when.heading !== heading) continue;
        if (restrictions.some(r => r?.access_type === 'denied' && r.when?.heading === heading &&
          Object.keys(r.when).length === 1 && !r.between)) continue;
        const forward = heading === 'forward';
        const startMetres = length * (forward ? start : end);
        const endMetres = length * (forward ? end : start);
        const from = sampleTileLine(points, startMetres, forward);
        const to = sampleTileLine(points, endMetres, !forward);
        segments.push({ from, to, appearance, offset, points, startMetres, endMetres,
          roadName: properties['@name'] });
      }
    }
  }

  for (const road of roads) addRoadBoards(road, byId, segments);
  const placements = [];
  const centerX = origin.x + ((center.lng - origin.lng + 540) % 360 - 180) * scale;
  const centerZ = origin.z + (origin.lat - center.lat) * METRES_PER_DEGREE;
  const seen = new Set();
  for (const segment of segments) {
    const { from, appearance, roadName } = segment;
    if (Math.hypot(from.x - centerX, from.z - centerZ) > QUERY_RADIUS) continue;
    // An equal limit on the incoming continuation does not require another sign.
    if (segments.some(({ to, appearance: incoming }) => incoming === appearance &&
        Math.hypot(to.x - from.x, to.z - from.z) < 1.5 &&
        to.dx * from.dx + to.dz * from.dz < -0.85)) continue;
    const key = [appearance, from.x.toFixed(1), from.z.toFixed(1), from.dx.toFixed(2), from.dz.toFixed(2)].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    const placement = findClearShoulder(segment, pavement, route, placements);
    if (!placement || placements.some(sign => sign.appearance === appearance &&
        Math.hypot(sign.x - placement.x, sign.z - placement.z) < 2 &&
        Math.abs((sign.bearing - placement.bearing + 540) % 360 - 180) < 15)) continue;
    placements.push({ ...placement, appearance, roadName, symbolUrl: segment.symbolUrl });
  }
  return placements;
}

function addRoadBoards(road, byId, segments) {
  const { properties, points, length, connectors, restrictions, offset } = road;
  function add(appearance, forward, at, until, symbolUrl) {
    const heading = forward ? 'forward' : 'backward';
    if (appearance !== 'restriction:No entry' && restrictions.some(r => r?.access_type === 'denied' &&
        r.when?.heading === heading && Object.keys(r.when).length === 1 && !r.between)) return;
    if (Math.abs(until - at) < 0.3) return;
    segments.push({ appearance, symbolUrl, from: sampleTileLine(points, at, forward),
      to: sampleTileLine(points, until, !forward), offset, points, startMetres: at,
      endMetres: until, roadName: properties['@name'] });
  }
  for (const rule of restrictions) {
    if (rule?.access_type !== 'denied' || !['forward', 'backward'].includes(rule.when?.heading) ||
        Object.keys(rule.when).length !== 1) continue;
    const range = rule.between ?? [0, 1];
    if (!Array.isArray(range) || !(0 <= range[0] && range[0] < range[1] && range[1] <= 1)) continue;
    const forward = rule.when.heading === 'forward';
    add('restriction:No entry', forward, length * range[forward ? 0 : 1], length * range[forward ? 1 : 0]);
  }
  for (const rule of readRules(properties.routes)) {
    if (!rule?.ref || rule.when || rule.between) continue;
    const label = [rule.network, rule.ref].filter(Boolean).join(' ').slice(0, 60);
    for (const forward of [true, false]) {
      add('route:' + label, forward, forward ? 0 : length, forward ? length : 0, rule.symbol);
    }
  }
  const warnings = { is_bridge: 'Bridge', is_tunnel: 'Tunnel', is_under_construction: 'Road works' };
  const flags = readRules(properties.road_flags);
  if (['bridge','tunnel'].includes(properties.brunnel)) flags.push({values:['is_' + properties.brunnel]});
  for (const rule of flags) {
    const range = rule?.between ?? [0, 1];
    if (rule?.when || !Array.isArray(range) || !(0 <= range[0] && range[0] < range[1] && range[1] <= 1)) continue;
    for (const flag of rule.values ?? []) {
      if (!warnings[flag]) continue;
      for (const forward of [true, false]) {
        const boundary = length * range[forward ? 0 : 1];
        const at = forward ? Math.max(0, boundary - 18) : Math.min(length, boundary + 18);
        add('warning:' + warnings[flag], forward, at, forward ? length * range[1] : length * range[0]);
      }
    }
  }
  const guides = new Map();
  for (const kind of ['destinations', 'prohibited_transitions']) {
    for (const rule of readRules(properties[kind])) {
      const heading = rule?.when?.heading;
      if (!['forward','backward'].includes(heading) || Object.keys(rule.when).length !== 1) continue;
      const forward = heading === 'forward';
      const restriction = kind === 'prohibited_transitions';
      if (restriction && rule.sequence?.length !== 1) continue;
      const id = restriction ? rule.sequence[0].connector_id : rule.from_connector_id;
      const at = connectors.get(id) * length;
      if (!Number.isFinite(at)) continue;
      const incoming = sampleTileLine(points, at, !forward);
      const next = byId.get(restriction ? rule.sequence[0].segment_id : rule.to_segment_id);
      const exitFraction = next?.connectors.get(rule.to_connector_id ?? id);
      let turn;
      if (Number.isFinite(exitFraction) && ['forward','backward'].includes(rule.final_heading)) {
        const out = sampleTileLine(next.points, exitFraction * next.length, rule.final_heading === 'forward');
        const angle = Math.atan2(incoming.dz * out.dx - incoming.dx * out.dz,
          -incoming.dx * out.dx - incoming.dz * out.dz) / RAD;
        turn = Math.abs(angle) > 155 ? 'U-turn' : Math.abs(angle) < 28 ? 'straight' : angle > 0 ? 'right' : 'left';
      }
      let line;
      if (restriction) {
        if (!turn) continue;
        line = 'restriction:' + ({ right:'No right turn', left:'No left turn', straight:'No straight ahead', 'U-turn':'No U-turn' })[turn];
      } else {
        const labels = (rule.labels ?? []).map(label => String(label.value ?? '').trim()).filter(Boolean);
        if (!labels.length) continue;
        const arrow = {right:'→',left:'←',straight:'↑','U-turn':'↶'}[turn] ?? '';
        line = 'guide:' + [arrow, labels.join(' · ')].filter(Boolean).join(' ').slice(0, 120);
      }
      const key = [id,heading,line].join('|');
      if (guides.has(key)) continue;
      guides.set(key,true);
      const before = forward ? Math.max(0, at - 24) : Math.min(length, at + 24);
      add(line, forward, before, at);
    }
  }
}

function findClearShoulder({ points, startMetres, endMetres, offset }, pavement, route, existing) {
  const travel = Math.sign(endMetres - startMetres);
  const maxShift = Math.min(20, Math.abs(endMetres - startMetres) - 0.25);
  for (let shift = 0; shift <= maxShift; shift += 4) {
    const point = sampleTileLine(points, startMetres + shift * travel, travel > 0);
    const routePoint = nearestRoutePoint(route, point.x, point.z);
    if (!routePoint) continue;
    for (const extra of [0, 0.75, 1.5]) {
      const sideways = offset + Math.sign(offset) * extra;
      const x = point.x - point.dz * sideways;
      const z = point.z + point.dx * sideways;
      if (existing.some(sign => Math.hypot(sign.x - x, sign.z - z) < 2)) continue;
      if (pavement.some(road => onPavement(x, z, road))) continue;
      const bearing = approachBearing(point.dx, point.dz);
      return { x, z, ...routePoint, bearing };
    }
  }
  return null;
}

function onPavement(x, z, { a, b, halfWidth }) {
  const clearance = halfWidth + 0.5;
  if (x < Math.min(a.x, b.x) - clearance || x > Math.max(a.x, b.x) + clearance ||
      z < Math.min(a.z, b.z) - clearance || z > Math.max(a.z, b.z) + clearance) return false;
  const dx = b.x - a.x, dz = b.z - a.z;
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz)));
  return Math.hypot(x - (a.x + t * dx), z - (a.z + t * dz)) < clearance;
}

function sampleTileLine(points, distance, forward) {
  let index = points.findIndex(point => forward ? point.length > distance : point.length >= distance);
  if (index < 0) index = points.length - 1;
  const a = points[Math.max(1, index) - 1], b = points[Math.max(1, index)];
  const length = b.length - a.length;
  const t = (distance - a.length) / length;
  const sign = forward ? 1 : -1;
  return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t,
    dx: sign * (b.x - a.x) / length, dz: sign * (b.z - a.z) / length };
}

const credit = document.createElement('a');
credit.textContent = '© OpenStreetMap contributors';
credit.href = 'https://www.openstreetmap.org/copyright';
credit.target = '_blank';
credit.rel = 'noopener noreferrer';
credit.style.cssText = 'position:fixed;bottom:2px;right:4px;z-index:1000;font:11px system-ui;color:#fff;background:#000b;padding:2px 4px';
credit.hidden = true;
document.body.append(credit);

let disposed = false;
let generation = 0;
let roadList;
let routePoints;
let anchor;
let fetchedAt;
let nextRequestAt = 0;
let requestPending = false;
let currentRenderer;
let placements = [];
let waitingMessage;
let offlineElements;
let offlineReport = [];
let automaticOsm;
let sessionUrl = new URL(location.href);
let osmTarget = parseBiketerraTarget(sessionUrl);
let osmRequest;
let nextOsmRequestAt = 0;
let tileSigns = [];
let failedLookups = 0;

function logWaiting(message) {
  if (waitingMessage === message) return;
  waitingMessage = message;
  terra.log(message);
}

function resetRoute() {
  preparation?.abort();
  preparation = undefined;
  checkedPreparation = false;
  prepareButton.hidden = true;
  prepareButton.textContent = 'Prepare scenery';
  generation++;
  osmRequest?.abort();
  automaticOsm = undefined;
  nextOsmRequestAt = 0;
  tileSigns = [];
  roadList = routePoints = anchor = fetchedAt = undefined;
  placements = [];
  offlineReport = [];
  currentRenderer?.([]);
  credit.hidden = true;
}

function publishSigns(signs, position, tiles = window.btApp?.tiles) {
  placements = signs
    .filter(sign => !onRenderedRoad(tiles, sign.x, sign.z,
      nearestRoutePoint(routePoints, sign.x, sign.z)))
    .sort((a, b) => Math.hypot(a.x - position.x, a.z - position.z) -
      Math.hypot(b.x - position.x, b.z - position.z))
    .slice(0, 64);
  const activeRenderer = window.terraSetOsmRoadObjects;
  activeRenderer?.(placements);
  credit.hidden = !placements.length || typeof activeRenderer !== 'function';
  if (!placements.length) {
    terra.log('No suitable roadside placements found near the ride route.');
  } else if (activeRenderer) {
    terra.log(`Sent ${placements.length} road objects to the renderer.`);
    for (const { sign, routeMetres, road } of placementDetails()) {
      terra.log(`${sign} at km ${(routeMetres / 1000).toFixed(2)} from route start${road ? ` near ${road}` : ''}`);
    }
  } else {
    terra.log(`Prepared ${placements.length} road objects. Waiting for the renderer.`);
  }
}

function placementDetails() {
  const labels = { bench: 'Bench', stop: 'Stop sign', yield: 'Yield sign', signal: 'Traffic light' };
  return placements.map(({ appearance, routeMetres, roadName }) => {
    const speed = appearance.startsWith('speed:') ? appearance.slice(6) : '';
    const sign = speed ? `Speed limit ${speed}${speed.endsWith(' mph') ? '' : ' km/h'}` : labels[appearance] ?? appearance.replace(':', ' — ');
    return { sign, routeMetres: Math.round(routeMetres), road: typeof roadName === 'string' ? roadName : null };
  }).sort((a, b) => a.routeMetres - b.routeMetres);
}

function publishOsm(elements, position, driveLeft, tiles, fallback = []) {
  offlineReport = [];
  const signs = placeSigns(elements, anchor, routePoints, driveLeft, offlineReport, tiles);
  const remaining = fallback.filter(sign => !signs.some(mapped =>
    mapped.appearance === sign.appearance && Math.hypot(mapped.x - sign.x, mapped.z - sign.z) < 15));
  publishSigns([...signs, ...remaining], position);
  terra.log(`OSM preview: ${offlineReport.length} candidates, ${signs.length} placements. Inspect terraOsmRoadSigns.report().`);
}

async function refreshAutomaticOsm(center, target, legacyRoute, position, driveLeft, tiles) {
  const controller = new AbortController();
  const epoch = generation;
  osmRequest = controller;
  try {
    const { data, source, stale } = await loadNearbyOsm(center, target, legacyRoute, controller.signal);
    if (disposed || generation !== epoch) return;
    automaticOsm = { center, elements: data.elements, stale };
    nextOsmRequestAt = Date.now() + (stale ? 90000 : 15000);
    terra.log(`Loaded ${data.elements.length} OSM elements from ${source}.`);
    publishOsm(data.elements, position, driveLeft, tiles, tileSigns);
  } catch (error) {
    if (!controller.signal.aborted) {
      nextOsmRequestAt = Date.now() + 90000;
      terra.log('Automatic OSM lookup failed. Retrying in 90 seconds.', String(error));
    }
  } finally {
    if (osmRequest === controller) osmRequest = undefined;
  }
}

async function update(frame) {
  const renderer = window.terraSetOsmRoadObjects;
  if (typeof renderer !== 'function') {
    credit.hidden = true;
    logWaiting('Waiting for the road-sign renderer. Terra Climb 0.5.6 or newer must be enabled.');
    return;
  }
  if (currentRenderer !== renderer) {
    currentRenderer = renderer;
    renderer(placements);
    credit.hidden = !placements.length;
  }

  const app = window.btApp;
  const controller = app?.riderController ?? app?.rideController;
  const sim = (controller?.focalRider ?? controller?.ego)?.sim;
  const previous = sim?.prevPathNode;
  const list = previous?.pathNode?.list ?? previous?.list;
  const position = sim?.midPosition ?? sim?.position;
  const fix = frame?.ego;
  if (!Array.isArray(list) || list.length < 2 || !position ||
      ![position.x, position.z].every(Number.isFinite)) {
    logWaiting('Waiting for the ride scene and route geometry.');
    return;
  }
  if (!fix || ![fix.lat, fix.lng].every(Number.isFinite) ||
      Math.abs(fix.lat) >= 85 || Math.abs(fix.lng) > 180) {
    logWaiting('Waiting for a usable rider GPS fix.');
    return;
  }
  waitingMessage = undefined;

  if (roadList !== list) {
    resetRoute();
    roadList = list;
    routePoints = list.map(routePoint);
    anchor = { lat: fix.lat, lng: fix.lng, x: position.x, z: position.z };
  }
  const center = { lat: fix.lat, lng: fix.lng };
  const driveLeft = Boolean(app.driveOnLeft || app.leftHandTraffic ||
    app.route?.driveOnLeft || app.route?.leftHandTraffic);
  const elements = offlineElements ?? automaticOsm?.elements;
  const terrainReady = elements && placements.some(({ x, z, heightSource }) =>
    heightSource === 'route' && terrainElevation(app.tiles, x, z) !== undefined);
  if (offlineElements) {
    if (terrainReady || !fetchedAt || osmDistance(center, fetchedAt) >= REFRESH_DISTANCE) {
      publishOsm(offlineElements, position, driveLeft, app.tiles);
      fetchedAt = center;
    }
    return;
  }
  if (!checkedPreparation && osmTarget && terra.osmCache) {
    checkedPreparation = true;
    void prepareScenery(true).catch(logPreparationFailure);
  }
  if (!preparation && !osmRequest && Date.now() >= nextOsmRequestAt &&
      (!automaticOsm || automaticOsm.stale || osmDistance(center, automaticOsm.center) >= REFRESH_DISTANCE)) {
    const legacyRoute = sessionUrl.pathname + sessionUrl.search;
    void refreshAutomaticOsm(center, osmTarget, legacyRoute, position, driveLeft, app.tiles);
  }
  if (terrainReady && elements) publishOsm(elements, position, driveLeft, app.tiles, tileSigns);
  if (fetchedAt && osmDistance(center, fetchedAt) < REFRESH_DISTANCE) return;

  const epoch = generation;
  if (requestPending || Date.now() < nextRequestAt) return;
  requestPending = true;
  nextRequestAt = Date.now() + 30000;
  try {
    const tiles = await Promise.allSettled(nearbyRoadTiles(center).map(fetchRoadTile));
    if (disposed || generation !== epoch) return;
    const loaded = tiles.filter(tile => tile.status === 'fulfilled');
    const failures = tiles.filter(tile => tile.status === 'rejected');
    if (!loaded.length) throw failures[0]?.reason ?? new Error('No road tiles available');
    const features = loaded.flatMap(tile => tile.value);
    const signs = tileSpeedPlacement(features, center, anchor, routePoints, driveLeft);
    terra.log(`Read ${loaded.length} Biketerra road tiles and found ${signs.length} road sign placements.`);
    tileSigns = signs;
    if (automaticOsm) publishOsm(automaticOsm.elements, position, driveLeft, app.tiles, tileSigns);
    else publishSigns(tileSigns, position);
    if (failures.length) {
      nextRequestAt = Date.now() + 30000;
      terra.log(`${failures.length} road tiles unavailable. Retrying in 30 seconds.`);
    } else {
      failedLookups = 0;
      fetchedAt = center;
    }
  } catch (error) {
    if (!disposed && generation === epoch) {
      const delay = Math.min(900, 30 * 2 ** failedLookups++);
      nextRequestAt = Date.now() + delay * 1000;
      terra.log('Biketerra road tiles unavailable', String(error), `Retrying in ${delay} seconds.`);
    }
  } finally {
    requestPending = false;
  }
}

// Keep every route point within the ride reader's 350 m cache-hit radius,
// allowing for rounding a query center to three decimal places.
function sceneryCenters(points, origin) {
  const spacing = 450;
  const centers = new Map();
  const add = (x, z) => {
    const lat = Number((origin.lat + (origin.z - z) / METRES_PER_DEGREE).toFixed(3));
    const lng = Number((((origin.lng + (x - origin.x) / eastScale(origin.lat) + 540) % 360) - 180).toFixed(3));
    centers.set(`${lat},${lng}`, { lat, lng });
  };
  let remaining = spacing;
  let previous;
  for (const point of points) {
    if (!point) {
      if (previous) add(previous.x, previous.z);
      previous = null;
      remaining = spacing;
      continue;
    }
    if (!previous) add(point.x, point.z);
    else {
      const dx = point.x - previous.x, dz = point.z - previous.z;
      const length = Math.hypot(dx, dz);
      let distance = remaining;
      for (; distance <= length; distance += spacing) {
        add(previous.x + dx * distance / length, previous.z + dz * distance / length);
      }
      remaining = distance - length;
    }
    previous = point;
  }
  if (previous) add(previous.x, previous.z);
  return [...centers.values()];
}

const prepareButton = document.createElement('button');
prepareButton.type = 'button';
prepareButton.textContent = 'Prepare scenery';
prepareButton.style.cssText = 'position:fixed;bottom:2rem;right:.5rem;z-index:1000';
prepareButton.hidden = true;
document.body.append(prepareButton);
let preparation;
let preparationRetryAt = 0;
let checkedPreparation = false;
async function prepareScenery(onlyIfEmpty = false) {
  if (preparation) {
    preparation.abort();
    return;
  }
  if (!anchor || !routePoints || !osmTarget || !terra.osmCache) {
    throw new Error('Waiting for a route ID, route geometry and the Terra cache API.');
  }
  const controller = new AbortController();
  const target = osmTarget;
  preparation = controller;
  osmRequest?.abort();
  prepareButton.hidden = true;
  try {
    const cache = await terra.osmCache.get(target.kind, target.id);
    controller.signal.throwIfAborted();
    if (onlyIfEmpty && cache?.areas?.some(area => validOverpassData(area.data))) return;
    if (Date.now() < preparationRetryAt) {
      throw new Error(`Overpass is busy. Retry in ${Math.ceil((preparationRetryAt - Date.now()) / 1000)} seconds.`);
    }
    const fresh = (cache?.areas ?? []).filter(area =>
      Date.now() - area.fetchedAt < OSM_CACHE_AGE && validOverpassData(area.data));
    const centers = sceneryCenters(routePoints, anchor);
    // Exact centers keep resume coverage consistent even near the edge of two cached sections.
    const keys = new Set(fresh.flatMap(area => area.data.terraSceneryCenters ?? (area.center ? [area.center] : []))
      .map(point => `${point.lat},${point.lng}`));
    const missing = centers.filter(point => !keys.has(`${point.lat},${point.lng}`));
    const queue = missing.length ? [missing] : [];
    while (queue.length) {
      controller.signal.throwIfAborted();
      const section = queue.shift();
      const line = section.map(point => `${point.lat},${point.lng}`).join(',');
      // 900 m covers the 450 m sampling interval plus scenery on either side of bends.
      const query = osmQuery(`(around:${QUERY_RADIUS},${line})`, '', 45);
      let result;
      try {
        result = await fetchOsmArea(section[0], controller.signal, query);
      } catch (error) {
        if (!error.tooLarge || section.length < 2) throw error;
        const middle = Math.ceil(section.length / 2);
        queue.unshift(section.slice(0, middle), section.slice(middle));
        terra.log('Overpass reported a query limit. Preparing smaller route sections.');
        continue;
      }
      controller.signal.throwIfAborted();
      // Keep coverage with the result. A point midway across a loop can be outside the queried corridor.
      const data = { ...result.data, terraSceneryCenters: section };
      const first = section[0], last = section.at(-1);
      const key = `path:${first.lat},${first.lng}:${last.lat},${last.lng}:${section.length}`;
      await terra.osmCache.putArea(target.kind, target.id, {
        key, center: first, radiusM: QUERY_RADIUS, fetchedAt: Date.now(), data,
      });
      terra.log(`Saved ${data.elements.length} elements to the cache for ${target.kind} ${target.id}.`);
    }
    controller.signal.throwIfAborted();
    automaticOsm = undefined;
    nextOsmRequestAt = 0;
    terra.log('Route scenery ready.');
  } catch (error) {
    if (!controller.signal.aborted) {
      nextOsmRequestAt = Date.now() + 90000;
      prepareButton.textContent = 'Retry scenery preparation';
      prepareButton.hidden = false;
      if (error.busy) preparationRetryAt = nextOsmRequestAt;
    }
    throw error;
  } finally {
    if (preparation === controller) preparation = undefined;
  }
}
function logPreparationFailure(error) {
  if (error?.name !== 'AbortError') terra.log('Scenery preparation paused', String(error));
}
prepareButton.onclick = () => prepareScenery().catch(logPreparationFailure);

let lastExport;

const roadSignsDebug = {
  prepare: prepareScenery,
  list: placementDetails,
  report() {
    return structuredClone(offlineReport).sort((a, b) =>
      (a.routeMetres ?? Infinity) - (b.routeMetres ?? Infinity));
  },
  query() {
    const fix = terra.ride.latest()?.ego;
    if (!fix || ![fix.lat, fix.lng].every(Number.isFinite) ||
        Math.abs(fix.lat) >= 85 || Math.abs(fix.lng) > 180) return 'Waiting for a usable rider GPS fix.';
    lastExport = { target: osmTarget, center: { lat: fix.lat, lng: fix.lng } };
    return makeOverpassQuery(fix);
  },
  importToCache(center) {
    const target = osmTarget;
    const exportedCenter = center ?? (lastExport?.target === target ? lastExport?.center : undefined);
    if (!target || !exportedCenter) {
      throw new Error('Run terraOsmRoadSigns.query() on this ride before importing its export.');
    }
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.json,application/json';
    picker.onchange = () => {
      const file = picker.files[0];
      if (file && target === osmTarget) void roadSignsDebug.load(file, { cache: true, center: exportedCenter }).catch(error =>
        terra.log('OSM cache import failed', String(error)));
    };
    picker.click();
  },
  async load(data, { cache = false, center } = {}) {
    const target = osmTarget;
    const exportedCenter = center ?? (lastExport?.target === target ? lastExport?.center : undefined);
    if (data instanceof Blob) data = await data.text();
    if (typeof data === 'string') data = JSON.parse(data);
    if (!validOverpassData(data)) {
      throw new TypeError('Expected a complete Overpass JSON export with an elements array.');
    }
    if (disposed) return;
    if (cache) {
      if (!target || target !== osmTarget) throw new Error('Open the matching ride or event before saving its export.');
      if (typeof terra.osmCache?.putArea !== 'function') {
        throw new Error('The per-ride cache API is unavailable. Fully restart the updated Terra build.');
      }
      if (!Number.isFinite(exportedCenter?.lat) || !Number.isFinite(exportedCenter?.lng) ||
          Math.abs(exportedCenter.lat) >= 85 || Math.abs(exportedCenter.lng) > 180) {
        throw new Error('Run query() on this ride first or supply the original query center.');
      }
    }
    offlineElements = data.elements;
    resetRoute();
    terra.log(`Loaded ${offlineElements.length} elements from an offline Overpass export.`);
    if (cache) {
      try {
        await writeRideOsmArea(target, exportedCenter, data);
        terra.log(`Saved OSM export to the cache for ${target.kind} ${target.id}.`);
      } finally {
        if (!disposed && target === osmTarget) await update(terra.ride.latest());
      }
      return placements.length;
    }
    await update(terra.ride.latest());
    return placements.length;
  },
  async resumeLive() {
    if (disposed) return;
    offlineElements = undefined;
    resetRoute();
    failedLookups = 0;
    nextRequestAt = 0;
    await update(terra.ride.latest());
  },
};
window.terraOsmRoadSigns = roadSignsDebug;

const unsubscribe = terra.ride.onRide(update);
terra.onNavigate(nextUrl => {
  const url = new URL(nextUrl ?? location.href, location.origin);
  const target = parseBiketerraTarget(url);
  if (!target && osmTarget && url.pathname.replace(/\/+$/, '') === '/ride' &&
      sessionUrl.pathname.replace(/\/+$/, '') === '/ride') return;
  if (target && target.kind === osmTarget?.kind && target.id === osmTarget.id) return;
  sessionUrl = url;
  osmTarget = target;
  offlineElements = undefined;
  resetRoute();
});
terra.onCleanup(() => {
  disposed = true;
  if (window.terraOsmRoadSigns === roadSignsDebug) delete window.terraOsmRoadSigns;
  unsubscribe();
  tileCache.clear();
  resetRoute();
  prepareButton.remove();
  credit.remove();
});
terra.log(`OSM Road Signs ${terra.version} ready.`);
void update(terra.ride.latest());
