const WIDTH = 384;
const HEIGHT = 512;
const isNumber = value => typeof value === 'number' && Number.isFinite(value);

function rideReadout(frame, rider, page, imperial, now) {
  const age = now - frame?.timestamp;
  const live = age >= -1000 && age < 3000 ? frame.ego : undefined;
  const sim = rider?.sim;
  const value = (primary, fallback) => isNumber(primary) ? primary : fallback;
  const distanceUnit = imperial ? 'mi' : 'km';
  const speed = value(live?.speed,sim?.speed);
  const distance = live?.distance;
  const grade = value(live?.grade,sim?.grade);
  const elapsed = rider?.simClock;
  const seconds = isNumber(elapsed) && elapsed >= 0 ? Math.floor(elapsed) : null;
  const pace = !isNumber(speed) ? '–' : (Math.max(0,speed)*(imperial ? 2.236936 : 3.6)).toFixed(1);
  const number = n => isNumber(n) && n >= 0 ? String(Math.round(n)) : '–';
  const elapsedText = seconds === null ? '–' : [
    Math.floor(seconds/3600), Math.floor(seconds/60)%60, seconds%60,
  ].map((n,i) => i ? String(n).padStart(2,'0') : String(n)).join(':');

  if (page === 1) return {
    main:['DISTANCE',isNumber(distance) ? (distance/(imperial ? 1609.344 : 1000)).toFixed(2) : '–',distanceUnit],
    fields:[
      ['TIME',elapsedText,''],
      ['GRADE',isNumber(grade) ? (Math.tan(grade)*100).toFixed(1) : '–','%'],
    ],
  };
  return {
    main:['SPEED',pace,imperial ? 'mph' : 'km/h'],
    fields:[
      ['POWER',number(value(live?.power,sim?.power)),'W'],
      ['HEART',number(live?.heartRate > 0 ? live.heartRate : null),'bpm'],
      ['CADENCE',number(live?.cadence),'rpm'],
    ],
  };
}

const DEFAULT_LAYOUTS = [
  'Speed:large, Power:small, Heart rate:small, Cadence:small',
  'Distance:large, Time:medium, Grade:medium',
];
const FIELD_KEYS = new Map([
  ['speed','SPEED'], ['power','POWER'], ['heart rate','HEART'], ['cadence','CADENCE'],
  ['distance','DISTANCE'], ['time','TIME'], ['grade','GRADE'], ['gear','GEAR'],
]);
const BROADCAST_FIELDS = {
  'average speed':['speedAvg','AVG SPEED','speed'],
  'average power':['powerAvg','AVG POWER','watts'],
  'watts per kg':['wkg','W/KG','wkg'],
  'average cadence':['cadenceAvg','AVG CADENCE','rpm'],
  'average heart rate':['heartRateAvg','AVG HEART','bpm'],
  'distance remaining':['distanceRemaining','DIST LEFT','distance'],
  'climb':['climb','ASCENT','elevation'],
  'climb remaining':['climbRemaining','ASCENT LEFT','elevation'],
  'elevation':['elevation','ELEVATION','elevation'],
  'latitude':['lat','LATITUDE','coordinate'],
  'longitude':['lng','LONGITUDE','coordinate'],
  'draft factor':['draftFactor','DRAFT FACTOR','decimal'],
  'lap count':['lapCount','LAPS','integer'],
  'secondary power':['power2','POWER 2','watts'],
  'left pedal balance':['leftPedalPercent','LEFT BALANCE','percent'],
  'sport':['sport','SPORT','raw'],
};
const EGO_FIELDS = {
  speed:['SPEED','speed'],power:['POWER','watts'],heartRate:['HEART','bpm'],cadence:['CADENCE','rpm'],
  distance:['DISTANCE','distance'],grade:['GRADE','grade'],
  ...Object.fromEntries(Object.values(BROADCAST_FIELDS).map(([key,label,format])=>[key,[label,format]])),
};
const RIDER_FIELDS = {
  id:['RIDER ID','raw'],name:['RIDER','raw'],power:['RIDER POWER','watts'],wkg:['RIDER W/KG','wkg'],
  speed:['RIDER SPEED','speed'],cadence:['RIDER CADENCE','rpm'],heartRate:['RIDER HEART','bpm'],
  gap:['RIDER GAP','elevation'],lapCount:['RIDER LAPS','integer'],sport:['RIDER SPORT','raw'],
};
const FONT_SCALES = {'Extra small':.72,Small:.84,Compact:.94,Medium:1,Large:1.10,
  'Extra large':1.23,Huge:1.36};
const RAW_FIELD = /^(ego|rider)\.([a-z][a-z0-9_]*)$/;

function fieldMeta(name) {
  if (FIELD_KEYS.has(name)) return {label:FIELD_KEYS.get(name)};
  if (Object.hasOwn(BROADCAST_FIELDS,name)) {
    const [key,label,format] = BROADCAST_FIELDS[name];
    return {source:'ego',key,label,format};
  }
  if (name === 'timestamp' || name === 'rider count') {
    return {source:'frame',key:name,label:name.toUpperCase(),format:name === 'timestamp' ? 'timestamp' : 'integer'};
  }
  const raw = RAW_FIELD.exec(name);
  if (!raw) return null;
  const [,source,key] = raw;
  const catalog = source === 'ego' ? EGO_FIELDS : RIDER_FIELDS;
  const canonical = Object.keys(catalog).find(field => field.toLowerCase() === key) ?? key;
  const [label,format] = catalog[canonical] ?? [key.toUpperCase(),'raw'];
  return {source,key:canonical,label,format};
}

function broadcastField(meta, frame, rider, imperial, now) {
  const age = now-frame?.timestamp;
  const fresh = age >= -1000 && age < 3000;
  let value;
  if (fresh && meta.source === 'ego') {
    const source = frame?.ego;
    const key = Object.keys(source ?? {}).find(field => field.toLowerCase() === meta.key.toLowerCase());
    value = key === undefined ? undefined : source[key];
  } else if (fresh && meta.source === 'rider') {
    const id = rider?.sim?.athleteId ?? rider?.userData?.id;
    const nearest = (Array.isArray(frame.riders) ? frame.riders : []).reduce((best,row) => {
      if (!row || (id != null && String(row.id) === String(id))) return best;
      return !best || Math.abs(row.gap ?? Infinity) < Math.abs(best.gap ?? Infinity) ? row : best;
    },null);
    const key = Object.keys(nearest ?? {}).find(field => field.toLowerCase() === meta.key.toLowerCase());
    value = key === undefined ? undefined : nearest[key];
  } else if (fresh && meta.source === 'frame') {
    value = meta.key === 'timestamp' ? frame.timestamp : Array.isArray(frame.riders) ? frame.riders.length : undefined;
  }
  const [scale,precision,unit] = {
    speed:[imperial ? 2.236936 : 3.6,1,imperial ? 'mph' : 'km/h'],
    distance:[1/(imperial ? 1609.344 : 1000),2,imperial ? 'mi' : 'km'],
    elevation:[imperial ? 3.28084 : 1,0,imperial ? 'ft' : 'm'],
    watts:[1,0,'W'], rpm:[1,0,'rpm'], bpm:[1,0,'bpm'], wkg:[1,2,'W/kg'],
    percent:[1,1,'%'], coordinate:[1,5,'°'], decimal:[1,2,''], integer:[1,0,''], grade:[100,1,'%'],
  }[meta.format] ?? [1,2,''];
  let text = '–';
  if (isNumber(value) && !(meta.format === 'bpm' && value <= 0)) {
    if (meta.format === 'timestamp') text = new Date(value).toLocaleTimeString();
    else if (meta.format === 'raw') text = String(value);
    else text = ((meta.format === 'grade' ? Math.tan(value) : value)*scale).toFixed(precision);
  } else if (meta.format === 'raw' && (typeof value === 'string' || typeof value === 'boolean')) {
    text = shortText(value,24) || '–';
  }
  return [meta.label,text,unit];
}

const FIELD_SPANS = { small:2, medium:3, large:6 };

function parseLayout(input, fallback) {
  function parse(text) {
    return (typeof text === 'string' ? text : '').split(',').slice(0,6).flatMap(entry => {
      const [name,size='small',...modifiers] = entry.trim().toLowerCase().split(':').map(part => part.trim());
      const font = modifiers.find(value => /^\d{2,3}%$/.test(value));
      const meta = fieldMeta(name);
      const zoom = /^\d{2,3}%$/.test(font ?? '') ? Math.max(.60,Math.min(1.50,parseInt(font,10)/100)) : undefined;
      return meta && Object.hasOwn(FIELD_SPANS,size)
        ? [{...meta,span:FIELD_SPANS[size],...(zoom !== undefined && {zoom}),
            ...(modifiers.includes('graph') && {graph:true})}] : [];
    });
  }
  const fields = parse(input);
  return fields.length ? fields : parse(fallback);
}

function displayRows(layout, readouts, frame, rider, imperial, now, history = [], gear = '–') {
  const values = new Map(readouts.flatMap(data => [data.main,...data.fields]).map(field => [field[0],field]));
  const erg = /^ERG(?: (\d+) W)?$/.exec(gear);
  values.set('GEAR',erg ? ['ERG',erg[1] ?? '–',erg[1] === undefined ? '' : 'W'] : ['GEAR',gear,'']);
  const rows = [];
  let row, used = 6;
  for (const item of layout) {
    const {label,span,zoom} = item;
    if (used+span > 6) {
      row = [];
      rows.push(row);
      used = 0;
    }
    const field = item.source ? broadcastField(item,frame,rider,imperial,now) : values.get(label);
    const series = item.graph ? graphSeries(item,history,rider,imperial,now) : undefined;
    row.push({field,span,zoom,series});
    used += span;
  }
  return rows;
}

const GRAPH_SECONDS = 60;

function graphSeries(item, history, rider, imperial, now) {
  const match = Object.entries(EGO_FIELDS).find(([,meta]) => meta[0] === item.label);
  const meta = item.source ? item : match && { source:'ego',key:match[0],format:match[1][1] };
  if (!meta || meta.format === 'timestamp') return [];
  return history.flatMap(frame => {
    const age = (now-frame.timestamp)/1000;
    if (!isNumber(age) || age < -1 || age > GRAPH_SECONDS) return [];
    const [,text] = broadcastField(meta,frame,rider,imperial,frame.timestamp);
    const value = Number(text);
    return [[1-Math.max(0,age)/GRAPH_SECONDS,Number.isFinite(value) ? value : null]];
  });
}

function paintGraph(ctx,series,left,top,width,height) {
  const chartX = left+7, chartY = top+height*.31;
  const chartWidth = width-14, chartHeight = height*.56;
  ctx.fillStyle = '#294044';
  ctx.fillRect(chartX,chartY,chartWidth,1);
  ctx.fillRect(chartX,chartY+chartHeight,chartWidth,1);
  const values = series.map(point => point[1]).filter(isNumber);
  if (!values.length) {
    displayText(ctx,'NO DATA',left+width/2,chartY+chartHeight/2,Math.min(15,chartHeight*.35),'#a7c7c4',600,width-12);
    return;
  }
  const low = Math.min(...values), high = Math.max(...values);
  const pad = Math.max((high-low)*.10,.01);
  const span = high-low+2*pad;
  ctx.beginPath();
  let connected = false;
  let previousX;
  for (const [frac,value] of series) {
    if (!isNumber(value)) { connected = false; continue; }
    const x = chartX+frac*chartWidth;
    const y = chartY+chartHeight*(1-(value-low+pad)/span);
    if (connected && x-previousX < chartWidth*.06) ctx.lineTo(x,y);
    else ctx.moveTo(x,y);
    connected = true;
    previousX = x;
  }
  ctx.strokeStyle = '#96d4cf';
  ctx.lineWidth = 2;
  ctx.stroke();
}

function displayFrame(ctx) {
  ctx.fillStyle = '#181e22';
  ctx.fillRect(0,0,WIDTH,HEIGHT);
  ctx.fillStyle = '#384449';
  ctx.fillRect(17,17,350,HEIGHT-34);
  ctx.fillStyle = '#111d20';
  ctx.fillRect(23,23,338,HEIGHT-46);
  ctx.fillStyle = '#96d4cf';
  ctx.fillRect(24,24,336,7);
}

function displayText(ctx,value,x,y,size,color,weight=600,maxWidth=316) {
  ctx.fillStyle = color;
  ctx.font = `${weight} ${size}px monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(value,x,y,maxWidth);
}

function paintDisplay(ctx, rows, fontScale = 1) {
  displayFrame(ctx);
  const height = 388/rows.length;
  for (const [j,row] of rows.entries()) {
    const top = 38+j*height;
    if (j) {
      ctx.fillStyle = '#405859';
      ctx.fillRect(24,top,336,2);
    }
    let left = 24;
    for (const [i,{field:[label,value,unit],span,zoom,series}] of row.entries()) {
      const width = 336*span/6;
      if (i) {
        ctx.fillStyle = '#405859';
        ctx.fillRect(left,top+7,2,height-14);
      }
      const x = left+width/2;
      const small = height < 85;
      const scale = zoom ?? fontScale;
      if (series) {
        displayText(ctx,label+' '+value+(unit ? ' '+unit : ''),x,top+height*.17,
          Math.min(20*scale,height*.26),'#f1fffa',700,width-12);
        paintGraph(ctx,series,left,top,width,height);
        left += width;
        continue;
      }
      displayText(ctx,label,x,top+height*.19,Math.min((span === 2 ? 19 : 26)*scale,height*.31),'#a7c7c4',600,width-12);
      displayText(ctx,unit && small ? value+' '+unit : value,x,top+height*.54,
        Math.min((span === 2 ? 46 : span === 3 ? 62 : 92)*scale,height*.50),'#f1fffa',800,width-13);
      if (unit && !small) displayText(ctx,unit,x,top+height*.83,Math.min(25*scale,height*.24),'#a7c7c4');
      left += width;
    }
  }
}

const CLIMB_PAGE = 2;
const RIDERS_PAGE = 3;
const CHAT_PAGE = 4;
const MAP_PAGE = 5;
const WORKOUT_PAGE = 6;
const PAGE_COUNT = 6;

function paintPageIndicators(ctx, page, unread, count = PAGE_COUNT) {
  if (page === MAP_PAGE) {
    ctx.fillStyle = 'rgba(16,28,32,.82)';
    ctx.fillRect(192-count*12,456,count*24,20);
  }
  for (let i=0;i<count;i++) {
    ctx.fillStyle = i === page ? '#96d4cf' : '#405859';
    ctx.beginPath();
    ctx.arc(192+(i-(count-1)/2)*24,466,4,0,Math.PI*2);
    ctx.fill();
  }
  if (unread <= 0) return;
  const badge = unread > 99 ? '99+' : String(unread);
  ctx.beginPath();
  ctx.arc(335,54,23,0,Math.PI*2);
  ctx.fillStyle = '#c42a37';
  ctx.fill();
  displayText(ctx,badge,335,55,badge.length > 2 ? 17 : 23,'#fff',800,40);
}

function listText(ctx,value,x,y,align,size,maxWidth,color='#f1fffa') {
  ctx.font = `700 ${size}px monospace`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(value,x,y,maxWidth);
}

function shortText(value, limit) {
  const clean = String(value ?? '').replace(/\s+/gu,' ').trim();
  const chars = Array.from(clean);
  return chars.length > limit ? chars.slice(0,limit-1).join('')+'…' : clean;
}

function riderListReadout(frame, rider, roster, now, elapsed, perScreen = 4) {
  function nameOf(entry) {
    const data = entry?.userData;
    const config = entry?.config;
    return [data?.first_name ?? config?.first_name,data?.last_name ?? config?.last_name]
      .filter(Boolean).join(' ');
  }
  const ownId = rider?.sim?.athleteId ?? rider?.userData?.id;
  const fresh = isNumber(frame?.timestamp) && Math.abs(frame.timestamp-now) <= 3500;
  const broadcast = fresh && Array.isArray(frame.riders) ? frame.riders : null;
  const people = broadcast ?? (roster?.humansList ?? []).map(entry => ({
    id:entry.sim?.athleteId ?? entry.userData?.id,name:nameOf(entry),power:entry.sim?.power,
  }));
  const ownRow = {name:nameOf(rider) || 'Rider',own:true,power:readPower(rider?.sim?.power),gap:0};
  const others = people.filter(row => row?.name && (ownId == null || String(row.id) !== String(ownId)))
    .map(row => ({name:String(row.name),gap:isNumber(row.gap) ? row.gap : null,power:readPower(row.power)}));
  const all = [ownRow,...others];
  const pages = Math.ceil(all.length/perScreen);
  const index = Math.floor(elapsed/5000)%pages;
  return {rows:all.slice(index*perScreen,(index+1)*perScreen),index,total:all.length,pages};
}

function readPower(value) {
  return isNumber(value) && value >= 0 ? Math.round(value) : null;
}

function chatReadout(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.flatMap(entry => {
    const row = entry?.row;
    if (!Array.isArray(row) || row[0] === -1 || typeof row[1] !== 'string' || !row[1].trim()) return [];
    return [{ name:String(row[0] ?? '').trim() || 'Rider', text:shortText(row[1],54) }];
  }).slice(-4);
}

function formatRiderName(name, format) {
  const clean = String(name ?? '').trim().replace(/\s+/gu,' ');
  const split = clean.indexOf(' ');
  if (split < 0) return clean;
  const first = clean.slice(0,split), last = clean.slice(split+1);
  const firstInitial = Array.from(first)[0], lastInitial = Array.from(last)[0];
  switch (format) {
    case 'J.Nilsson': return firstInitial+'.'+last;
    case 'Josef N': return first+' '+lastInitial;
    case 'J.N': return firstInitial+'.'+lastInitial;
    default: return clean;
  }
}

function paintRiderName(ctx, name, y, size, width, color = '#f1fffa') {
  ctx.font = `700 ${size}px sans-serif`;
  ctx.fillStyle = color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let label = name;
  if (ctx.measureText(label).width > width) {
    const chars = Array.from(label);
    do {
      chars.pop();
      label = chars.join('')+'…';
    } while (chars.length && ctx.measureText(label).width > width);
  }
  ctx.fillText(label,38,y);
}

function paintRiders(ctx, list, imperial, options) {
  displayFrame(ctx);
  displayText(ctx,'RIDER LIST',175,56,24,'#96d4cf');
  const {rows,index,total,pages} = list;
  const count = total === 1 ? '1 RIDER' : total+' RIDERS';
  displayText(ctx,pages > 1 ? count+' · '+(index+1)+'/'+pages : count,192,421,17,'#a7c7c4');
  for (const [i,row] of rows.entries()) {
    const y = 109+i*(302/options.perScreen);
    paintRiderName(ctx,formatRiderName(row.name,options.nameFormat),y,options.nameSize,options.gap ? 210 : 307);
    const gap = row.gap == null ? '–' :
      (row.gap > 0 ? '+' : '')+Math.round(row.gap*(imperial ? 3.28084 : 1))+(imperial ? ' ft' : ' m');
    if (options.gap) listText(ctx,gap,345,y,'right',options.detailSize,97,'#a7c7c4');
    const detail = [row.own ? 'YOU' : '',options.power && row.power != null ? row.power+' W' : '']
      .filter(Boolean).join(' · ');
    if (detail) listText(ctx,detail,38,y+27,'left',options.detailSize,250,'#a7c7c4');
  }
}

function paintChat(ctx, messages, scale = 1, nameFormat) {
  displayFrame(ctx);
  displayText(ctx,'CHAT',192,56,25,'#96d4cf');
  if (!messages.length) displayText(ctx,'NO MESSAGES',192,200,26,'#a7c7c4');
  let y = 104;
  for (const message of messages) {
    const chars = Array.from(message.text);
    let split = 22;
    if (chars.length > split) {
      const space = chars.slice(0,split+1).lastIndexOf(' ');
      if (space > 12) split = space;
    }
    const wrapped = chars.length > split;
    paintRiderName(ctx,formatRiderName(message.name,nameFormat),y,Math.min(31,25*scale),307,'#96d4cf');
    listText(ctx,chars.slice(0,split).join(''),38,y+27,'left',Math.min(30,23*scale),307);
    if (wrapped) listText(ctx,shortText(chars.slice(split).join('').trim(),22),38,y+51,'left',Math.min(30,23*scale),307);
    y += wrapped ? 83 : 59;
  }
}

function paintClimbProfile(ctx, profile, progress) {
  if (!Array.isArray(profile) || profile.length < 2 ||
      !profile.every(point => Array.isArray(point) && isNumber(point[0]))) return;
  const elevations = profile.map(point => point[0]);
  const low = Math.min(...elevations);
  const height = Math.max(12,Math.max(...elevations)-low);
  const left = 35, width = 314, bottom = 445;
  const x = i => left+width*i/(profile.length-1);
  const y = elevation => bottom-6-101*(elevation-low)/height;
  const path = (points) => {
    ctx.beginPath();
    for (const [i,[px,py]] of points.entries()) {
      if (i) ctx.lineTo(px,py);
      else ctx.moveTo(px,py);
    }
  };
  ctx.fillStyle = '#18292c';
  ctx.fillRect(left,332,width,bottom-332);
  for (let i=1;i<profile.length;i++) {
    path([[x(i-1),bottom],[x(i-1),y(elevations[i-1])],[x(i),y(elevations[i])],[x(i),bottom]]);
    ctx.closePath();
    ctx.fillStyle = profile[i-1][1] || '#69ada8';
    ctx.fill();
  }
  path(elevations.map((elevation,i) => [x(i),y(elevation)]));
  ctx.strokeStyle = '#ebfffb';
  ctx.lineWidth = 2;
  ctx.stroke();
  const cursor = Math.max(0,Math.min(1,progress || 0))*(profile.length-1);
  const index = Math.min(profile.length-2,Math.floor(cursor));
  const elevation = elevations[index]+(elevations[index+1]-elevations[index])*(cursor-index);
  path([[x(cursor),bottom],[x(cursor),y(elevation)]]);
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x(cursor),y(elevation),6,0,Math.PI*2);
  ctx.fillStyle = '#f1fffa';
  ctx.fill();
}

function paintClimb(ctx, climb, imperial, fields) {
  displayFrame(ctx);
  const text = (value,y,size,color='#f1fffa') => displayText(ctx,value,192,y,size,color,800);
  const distance = Math.max(0,climb.distance || 0);
  text('CLIMBPRO',52,24,'#96d4cf');
  const approach = climb.mode === 'approach';
  if (climb.mode === 'none') text('NO CLIMBS',140,39);
  else if (climb.mode === 'summit') text('SUMMIT COMPLETE',92,34);
  else {
    text(approach ? 'COMING UP · '+climb.index : 'CLIMB '+climb.index,92,34);
    text((distance/(imperial ? 1609.344 : 1000)).toFixed(2),149,56);
    text((imperial ? 'mi' : 'km')+(approach ? ' TO START' : ' TO SUMMIT'),192,20,'#a7c7c4');
    const ascent = isNumber(climb.ascent) ? '+'+Math.round(climb.ascent*(imperial ? 3.28084 : 1))+(imperial ? ' ft' : ' m') : '–';
    const grade = isNumber(climb.grade) ? climb.grade.toFixed(1)+'%' : '–';
    text(ascent+'   '+grade,230,25);
  }
  for (const [label,x] of [['POWER',104],['HEART',280]]) {
    const [,value,unit] = fields.find(field => field[0] === label);
    displayText(ctx,label === 'HEART' ? 'HEART RATE' : label,x,260,18,'#a7c7c4');
    displayText(ctx,value === '–' ? value : value+' '+unit,x,296,29,'#f1fffa',800,148);
  }
  paintClimbProfile(ctx,climb.profile,climb.progress);
}

const routeMapCache = new WeakMap();
const MAP_RANGES = {Close:180,Standard:420,Wide:850};

function routeMapReadout(sim, range, includeElevation = false, tiles, coarseHeight, coarseWater) {
  const nodes = sim?.currentPath?.nodes;
  const position = sim?.position;
  if (!Array.isArray(nodes) || nodes.length < 2 || !isNumber(position?.x) || !isNumber(position?.z)) return null;
  let route = routeMapCache.get(nodes);
  if (!route) {
    const points = [];
    let distance = 0;
    for (const [index,node] of nodes.entries()) {
      const p = node?.pathNode?.p ?? node?.p;
      if (!isNumber(p?.x) || !isNumber(p?.z)) continue;
      const previous = points.at(-1);
      if (previous) distance += Math.hypot(p.x-previous.x,p.z-previous.z);
      const pathDistance = node.pathNode?.distance ?? node.distance;
      points.push({x:p.x,y:isNumber(p.y) ? p.y : null,z:p.z,distance,index,pathDistance});
    }
    const first = points[0], last = points.at(-1);
    const loop = points.length > 20 && Math.hypot(first.x-last.x,first.z-last.z) < 12;
    route = {points,loop,lastIndex:0,terrainSamples:new Map()};
    routeMapCache.set(nodes,route);
  }
  const {points,loop} = route;
  if (points.length < 2) return null;
  const nodeIndex = sim.currentPathNode?.i;
  const hint = Number.isInteger(nodeIndex) ? Math.min(points.length-2,Math.max(0,nodeIndex)) : route.lastIndex;
  function nearest(from,to) {
    let best;
    for (let i=from;i<to;i++) {
      const a = points[i], b = points[i+1];
      const dx = b.x-a.x, dz = b.z-a.z;
      const t = Math.max(0,Math.min(1,((position.x-a.x)*dx+(position.z-a.z)*dz)/(dx*dx+dz*dz || 1)));
      const error = Math.hypot(position.x-a.x-t*dx,position.z-a.z-t*dz);
      if (!best || error < best.error) best = {i,t,error};
    }
    return best;
  }
  let match;
  const progress = sim.currentPathDistance;
  if (includeElevation && isNumber(progress)) {
    for (let i=Math.max(0,hint-8);i<Math.min(points.length-1,hint+9);i++) {
      const start = points[i].pathDistance, end = points[i+1].pathDistance;
      if (isNumber(start) && isNumber(end) && end > start && progress >= start && progress <= end) {
        match = {i,t:(progress-start)/(end-start)};
        break;
      }
    }
  }
  if (!match) {
    match = nearest(Math.max(0,hint-8),Math.min(points.length-1,hint+9));
    if (!match || match.error > 45) match = nearest(0,points.length-1);
  }
  if (!match) return null;
  const {i,t} = match;
  route.lastIndex = i;
  const first = points[i], next = points[i+1];
  const distance = first.distance+t*(next.distance-first.distance);
  const total = points.at(-1).distance;
  const routeHeight = first.y != null && next.y != null ? first.y+t*(next.y-first.y) : first.y ?? next.y;
  const height = routeHeight ?? (isNumber(position.y) ? position.y : 0);
  const startPoint = {x:first.x+t*(next.x-first.x),y:height,z:first.z+t*(next.z-first.z)};

  function pointAt(target) {
    if (loop && total > 0) target = (target%total+total)%total;
    else target = Math.max(0,Math.min(total,target));
    let lo = 0, hi = points.length-1;
    while (lo+1 < hi) {
      const mid = (lo+hi)>>1;
      if (points[mid].distance <= target) lo = mid;
      else hi = mid;
    }
    const a = points[lo], b = points[hi];
    const blend = (target-a.distance)/(b.distance-a.distance || 1);
    return {x:a.x+blend*(b.x-a.x), y:(a.y ?? height)+blend*((b.y ?? height)-(a.y ?? height)),
      z:a.z+blend*(b.z-a.z)};
  }
  const behind = includeElevation ? pointAt(distance-6) : first;
  const forward = includeElevation ? pointAt(distance+12) : next;
  const tangent = Math.atan2(forward.z-behind.z,forward.x-behind.x);
  const heading = !includeElevation && isNumber(sim.heading) ? sim.heading : tangent;
  const forwardX = Math.cos(heading), forwardZ = Math.sin(heading);
  const origin = includeElevation ? startPoint : position;
  const scale = 200/range;
  function project(p) {
    const dx = p.x-origin.x, dz = p.z-origin.z;
    // The path tangent gives the 3D view a world-space right axis. The
    // flat view still uses Biketerra's steering-heading convention.
    const right = dz*forwardX-dx*forwardZ;
    const xy = [Math.round((includeElevation ? right : -right)*scale),Math.round((dx*forwardX+dz*forwardZ)*scale)];
    if (includeElevation) xy.push(Math.round(((p.y ?? height)-height)*scale*10)/10);
    return xy;
  }
  const trail = [], ahead = [];
  const count = points.length;
  const budget = Math.min(count-1,240);
  function collect(out,start,step,limit) {
    out.push(project(startPoint));
    let offset = 0, index = start;
    for (let n=0;n<budget;n++,index+=step) {
      if (index < 0 || index >= count) {
        if (!loop) break;
        offset += step*total;
        index = index < 0 ? count-1 : 0;
      }
      const point = points[index];
      out.push(project(point));
      if (Math.abs(point.distance+offset-distance) >= limit) break;
    }
  }
  collect(trail,i,-1,range*.62);
  if (!includeElevation) {
    collect(ahead,i+1,1,range*1.35);
    return {trail,ahead};
  }
  const lookAhead = range*3;
  const end = loop ? distance+lookAhead : Math.min(total,distance+lookAhead);
  ahead.push(project(startPoint));
  for (let cursor=distance;cursor<end;) {
    // Keep detail near the rider and use wider spacing on the distant road.
    const spacing = Math.max(3,range/100)+(cursor-distance)*.029;
    cursor = Math.min(end,cursor+spacing);
    ahead.push(project(pointAt(cursor)));
  }
  const marks = [];
  const spacing = range <= MAP_RANGES.Close ? 20 : range <= MAP_RANGES.Standard ? 40 : 80;
  for (let mark=Math.floor(distance/spacing)*spacing+spacing;mark<=end;mark+=spacing) {
    marks.push(project(pointAt(mark)));
  }
  const terrain = sampleMapTerrain(tiles,startPoint,forwardX,forwardZ,range,coarseHeight,coarseWater,route.terrainSamples);
  return {trail,ahead,marks,terrain,terrainDatum:height*scale};
}

function sampleMapTerrain(tiles,origin,forwardX,forwardZ,range,coarseHeight,coarseWater,cache = new Map()) {
  const hasDetailedTiles = typeof tiles?.tileAt === 'function' && typeof tiles.heightAt === 'function';
  if (!hasDetailedTiles && !coarseHeight) return null;
  const scale = 200/range;
  const cell = Math.round(range/8);
  const corners = [-.7,3.35].flatMap(ahead => [-3.6,3.6].map(side => [
    origin.x+range*(forwardX*ahead-forwardZ*side),
    origin.z+range*(forwardZ*ahead+forwardX*side),
  ]));
  const bounds = axis => [Math.floor(Math.min(...corners.map(p => p[axis]))/cell),
    Math.ceil(Math.max(...corners.map(p => p[axis]))/cell)];
  const [minX,maxX] = bounds(0), [minZ,maxZ] = bounds(1);
  const grid = [];
  for (let row=minZ;row<=maxZ;row++) {
    const samples = [];
    for (let column=minX;column<=maxX;column++) {
      const x = column*cell, z = row*cell;
      const dx = x-origin.x, dz = z-origin.z;
      const side = dz*forwardX-dx*forwardZ, forward = dx*forwardX+dz*forwardZ;
      const depth = Math.max(.62,1+forward*scale/370);
      // The display frustum gets wider with depth. Keep one cell of margin.
      if (forward < -.7*range-cell || forward > 3.35*range+cell ||
          Math.abs(side)*scale > 203*depth+cell*scale*2) {
        samples.push(null);
        continue;
      }
      const key = cell+':'+column+':'+row;
      let sample = cache.get(key);
      if (!sample) {
        let height, water;
        try {
          if (hasDetailedTiles && tiles.tileAt(x,z)) {
            height = tiles.heightAt(x,z);
            const land = tiles.getLand?.(x,z);
            const wet = land?.getWaterHeight?.(x,z);
            if (isNumber(wet) && (!isNumber(height) || wet >= height-.15)) {
              height = wet;
              water = true;
            } else if (land?.getWaterHeight) water = false;
          }
          if (!isNumber(height) && coarseHeight) height = coarseHeight(x,z);
          if (water === undefined) water = coarseWater?.(x,z);
        } catch {}
        if (isNumber(height)) {
          sample = {height,water};
          // Wait for the water mask before freezing the cell.
          if (water !== undefined) cache.set(key,sample);
        }
      }
      samples.push(sample ? [side*scale,forward*scale,(sample.height-origin.y)*scale,sample.water] : null);
    }
    grid.push(samples);
  }
  while (cache.size > 7000) cache.delete(cache.keys().next().value);
  return grid;
}

function paintMapTerrain(ctx,grid,project,range = MAP_RANGES.Standard,datum = 0) {
  const scale = 200/range;
  const contourStep = (range >= MAP_RANGES.Wide ? 20 : 10)*scale;
  const lowColor = [31,78,79], midColor = [69,104,75], highColor = [165,142,91];
  const clamp = (value,min,max) => Math.max(min,Math.min(max,value));

  function contours(points) {
    const low = Math.min(...points.map(p => p[2]));
    const high = Math.max(...points.map(p => p[2]));
    const step = contourStep*Math.max(1,Math.ceil((high-low)/contourStep/12));
    const first = Math.floor((low+datum)/step)+1;
    const last = Math.floor((high+datum)/step);
    for (let level=first;level<=last;level++) {
      const height = level*step-datum;
      const crossings = [];
      for (let i=0;i<3;i++) {
        const a = points[i], b = points[(i+1)%3];
        if ((a[2]<height) === (b[2]<height)) continue;
        const t = (height-a[2])/(b[2]-a[2]);
        crossings.push(project([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,height]));
      }
      if (crossings.length !== 2) continue;
      ctx.beginPath();
      ctx.moveTo(crossings[0][0],crossings[0][1]);
      ctx.lineTo(crossings[1][0],crossings[1][1]);
      ctx.strokeStyle = level%5 === 0 ? 'rgba(238,232,189,.56)' : 'rgba(18,34,32,.48)';
      ctx.lineWidth = level%5 === 0 ? 1.35 : .85;
      ctx.stroke();
    }
  }

  function polygon(points,color) {
    ctx.beginPath();
    for (const [i,[x,y]] of points.entries()) {
      if (i) ctx.lineTo(x,y);
      else ctx.moveTo(x,y);
    }
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = .55;
    ctx.stroke();
  }

  function triangle(a,b,c,pa,pb,pc) {
    if (!a || !b || !c) return;
    const dx = a[0]-b[0], dy = a[1]-b[1], dz = (a[2]-b[2])*2.7;
    const ex = a[0]-c[0], ey = a[1]-c[1], ez = (a[2]-c[2])*2.7;
    const nx = dy*ez-dz*ey, ny = dz*ex-dx*ez, nz = dx*ey-dy*ex;
    const direction = nz < 0 ? -1 : 1;
    const slope = direction*(nx*.70-ny*.44+nz*.56)/(Math.hypot(nx,ny,nz) || 1);
    const elevation = ((a[2]+b[2]+c[2])/3+datum)/scale-100;
    const amount = elevation < 0 ? clamp(-elevation/100,0,1) : clamp(elevation/175,0,1);
    const tint = elevation < 0 ? lowColor : highColor;
    const shade = (slope-.56)*69;
    const rgb = midColor.map((base,i) => Math.round(clamp(base+(tint[i]-base)*amount+shade,0,255)));
    const landColor = 'rgb('+rgb.join(',')+')';
    const points = [a,b,c];
    polygon([pa,pb,pc],landColor);
    if (!points.some(point => point[3])) {
      contours(points);
      return;
    }
    const surface = [];
    for (let i=0;i<points.length;i++) {
      const current = points[i], next = points[(i+1)%points.length];
      if (current[3]) surface.push(project(current));
      if (Boolean(current[3]) !== Boolean(next[3])) {
        const wet = current[3] ? current : next;
        surface.push(project([(current[0]+next[0])/2,(current[1]+next[1])/2,wet[2]]));
      }
    }
    polygon(surface,'#397eac');
  }

  const screen = grid.map(row => row.map(point => point && project(point)));
  const triangles = [];
  function queue(points,projected) {
    if (points.every(Boolean)) triangles.push({points,projected,depth:
      (points[0][1]+points[1][1]+points[2][1])/3});
  }
  for (let row=0;row<grid.length-1;row++) {
    for (let column=0;column+1<grid[row].length;column++) {
      const a = grid[row][column], b = grid[row][column+1];
      const c = grid[row+1][column], d = grid[row+1][column+1];
      const pa = screen[row][column], pb = screen[row][column+1];
      const pc = screen[row+1][column], pd = screen[row+1][column+1];
      queue([a,b,c],[pa,pb,pc]);
      queue([b,d,c],[pb,pd,pc]);
    }
  }
  triangles.sort((a,b) => b.depth-a.depth);
  for (const {points,projected} of triangles) triangle(...points,...projected);
}

function routePerspective([side,forward,elevation=0],x,y,terrainView = false) {
  const perspective = 1/Math.max(.62,1+forward/370);
  // Foreshorten the nearby ground a little more without pulling the far
  // edge back into the display, and give hill relief more vertical room.
  const ground = forward*(terrainView ? 1.55 : .92)-24*Math.tanh(forward/160);
  return [x+side*perspective,y-(ground+elevation*3.2)*perspective,perspective];
}

function paintRoutePerspective(ctx,map,left,top,width,height,range) {
  const x = left+width/2, y = top+height*.67;
  ctx.save();
  ctx.beginPath();
  ctx.rect(left,top,width,height);
  ctx.clip();
  const project = point => routePerspective(point,x,y,Boolean(map.terrain));
  function line(a,b) {
    ctx.beginPath();
    ctx.moveTo(a[0],a[1]);
    ctx.lineTo(b[0],b[1]);
    ctx.stroke();
  }
  ctx.strokeStyle = '#294044';
  ctx.lineWidth = 1;
  for (let side=-360;side<=360;side+=60) line(project([side,-140]),project([side,1100]));
  for (let distance=-120;distance<=1100;distance+=60) {
    line(project([-420,distance]),project([420,distance]));
  }
  if (map.terrain) paintMapTerrain(ctx,map.terrain,project,range,map.terrainDatum);

  function road(points,color,edge) {
    const screen = points.map(project);
    for (let i=screen.length-1;i>0;i--) {
      const a = screen[i-1], b = screen[i];
      const length = Math.hypot(b[0]-a[0],b[1]-a[1]);
      if (length < .01) continue;
      const normalX = (b[1]-a[1])/length, normalY = (a[0]-b[0])/length;
      const from = 6*a[2], to = 6*b[2];
      ctx.beginPath();
      ctx.moveTo(a[0]+normalX*from,a[1]+normalY*from);
      ctx.lineTo(b[0]+normalX*to,b[1]+normalY*to);
      ctx.lineTo(b[0]-normalX*to,b[1]-normalY*to);
      ctx.lineTo(a[0]-normalX*from,a[1]-normalY*from);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = edge;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  ctx.strokeStyle = '#3e5a5d';
  for (let i=4;i<map.ahead.length;i+=7) {
    const point = map.ahead[i];
    if (Math.abs(point[2] ?? 0) > 2) line(project(point),project([point[0],point[1],0]));
  }
  road(map.trail,'#485d62','#789195');
  road(map.ahead,'#5caeaa','#abf2e7');
  ctx.fillStyle = '#d6fff5';
  for (const point of map.marks ?? []) {
    const [mx,my,depth] = project(point);
    ctx.beginPath();
    ctx.arc(mx,my,2.4*depth,0,Math.PI*2);
    ctx.fill();
  }

  ctx.beginPath();
  ctx.moveTo(x,y-14);
  ctx.lineTo(x+10,y+9);
  ctx.lineTo(x,y+5);
  ctx.lineTo(x-10,y+9);
  ctx.closePath();
  ctx.fillStyle = '#f1fffa';
  ctx.fill();
  ctx.strokeStyle = '#102023';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

function paintMap(ctx,map,stats,options,minimap) {
  displayFrame(ctx);
  const left = 23, top = 23, width = WIDTH-46, height = HEIGHT-46, bottom = top+height;
  ctx.fillStyle = '#18292c';
  ctx.fillRect(left,top,width,height);
  if (minimap) {
    const scale = Math.max(width/minimap.width,height/minimap.height);
    const mapWidth = minimap.width*scale, mapHeight = minimap.height*scale;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left,top,width,height);
    ctx.clip();
    ctx.drawImage(minimap,left+(width-mapWidth)/2,top+(height-mapHeight)/2,mapWidth,mapHeight);
    ctx.restore();
    const labelWidth = 122;
    ctx.fillStyle = 'rgba(24,41,44,.82)';
    ctx.fillRect(left+width-labelWidth,bottom-16,labelWidth,16);
    listText(ctx,'© OpenStreetMap',left+width-4,bottom-8,'right',11,labelWidth-8,'#f1fffa');
  } else if (map && (options.source === '3D route' || options.source === '3D terrain')) {
    paintRoutePerspective(ctx,map,left,top,width,height,options.range);
  } else if (map) {
    const x = 192, y = top+height*.70;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left,top,width,height);
    ctx.clip();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let gx=left+20;gx<left+width;gx+=40) {
      ctx.fillStyle = '#263d40';
      ctx.fillRect(gx,top,1,height);
    }
    for (let gy=top+20;gy<bottom;gy+=40) ctx.fillRect(left,gy,width,1);
    function line(points,color,strokeWidth) {
      if (points.length < 2) return;
      ctx.beginPath();
      for (const [i,[side,forward]] of points.entries()) {
        if (i) ctx.lineTo(x+side,y-forward);
        else ctx.moveTo(x+side,y-forward);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = strokeWidth;
      ctx.stroke();
    }
    line(map.trail,'#526c71',5);
    line(map.ahead,'#102023',11);
    line(map.ahead,'#96d4cf',6);
    ctx.beginPath();
    ctx.moveTo(x,y-12);
    ctx.lineTo(x+8,y+8);
    ctx.lineTo(x,y+4);
    ctx.lineTo(x-8,y+8);
    ctx.closePath();
    ctx.fillStyle = '#f1fffa';
    ctx.fill();
    ctx.restore();
    const length = options.imperial ? 100/1.0936133 : 100;
    const label = options.imperial ? '100 yd' : '100 m';
    ctx.fillStyle = '#a7c7c4';
    const scaleWidth = 200*length/options.range;
    ctx.fillRect(40,bottom-12,scaleWidth,2);
    listText(ctx,label,43+scaleWidth,bottom-11,'left',12,75,'#a7c7c4');
  } else displayText(ctx,'NO ROUTE',192,top+height/2,24,'#a7c7c4');
  if (stats.length && options.position !== 'Hidden') {
    const overlayY = options.position === 'Top' ? 72 : 386;
    const statY = overlayY+15;
    ctx.fillStyle = 'rgba(16,28,32,.82)';
    ctx.fillRect(left+6,overlayY,width-12,65);
    const span = (width-12)/stats.length;
    for (const [index,{field:[label,value,unit]}] of stats.entries()) {
      const x = left+6+span*(index+.5);
      displayText(ctx,label,x,statY,15,'#a7c7c4',600,span-8);
      displayText(ctx,value+(unit ? ' '+unit : ''),x,statY+25,23,'#f1fffa',800,span-8);
    }
  }
}

function paintMagicBuckets(ctx,workout,readings) {
  displayFrame(ctx);
  const number = value => isNumber(value) ? String(Math.round(value)) : '–';
  const {metrics,buckets} = workout;
  displayText(ctx,'MAGIC BUCKETS',178,54,23,'#96d4cf');
  displayText(ctx,isNumber(metrics?.limit) ? number(metrics.limit)+' W LIMIT' : '– W LIMIT',192,94,34,'#f1fffa',800);
  ctx.fillStyle = '#405859';
  ctx.fillRect(40,123,304,8);
  if (isNumber(metrics?.limitFill)) {
    ctx.fillStyle = '#6e6040';
    ctx.fillRect(40,123,304*metrics.limitFill,8);
    ctx.fillStyle = '#f6c76c';
    ctx.fillRect(Math.min(340,40+304*metrics.limitFill),121,4,12);
  }
  if (isNumber(metrics?.powerFill)) {
    ctx.fillStyle = '#96d4cf';
    ctx.fillRect(40,125,304*metrics.powerFill,4);
  }
  const totals = [['XSS',metrics?.xss],['DIFF',metrics?.difficulty],
    ['CARBS',metrics?.carbs],['FAT',metrics?.fat]];
  for (const [index,[label,value]] of totals.entries()) {
    const x = 68+index*82;
    displayText(ctx,label,x,151,15,'#a7c7c4');
    const unit = index >= 2 && isNumber(value) ? ' g' : '';
    displayText(ctx,number(value)+unit,x,176,22,'#f1fffa',750,75);
  }

  const guidance = workout.line === workout.name ? workout.next : workout.line;
  const detail = workout.line === workout.name ? '' : workout.next;
  displayText(ctx,guidance,192,218,22,'#f1fffa',750,316);
  if (detail) displayText(ctx,detail,192,248,17,'#a7c7c4',600,316);
  for (const [index,label] of ['POWER','HEART'].entries()) {
    const [,value,unit] = readings.find(field => field[0] === label);
    const x = 109+166*index;
    displayText(ctx,label === 'HEART' ? 'HEART RATE' : label,x,291,16,'#a7c7c4');
    displayText(ctx,value === '–' ? value : value+' '+unit,x,320,24,'#f1fffa',800,145);
  }
  for (const [index,name] of ['LOW','HIGH','PEAK'].entries()) {
    const x = 36+109*index;
    const fill = buckets.find(bucket => bucket.name === name)?.fill;
    displayText(ctx,name,x+48,360,16,'#a7c7c4');
    displayText(ctx,isNumber(fill) ? Math.floor(fill*100)+'%' : '–',x+48,389,24,'#f1fffa',800);
    ctx.fillStyle = '#405859';
    ctx.fillRect(x,411,96,8);
    ctx.fillStyle = {LOW:'#78aaff',HIGH:'#f6c76c',PEAK:'#ed777d'}[name];
    ctx.fillRect(x,411,96*(fill ?? 0),8);
  }
}

function paintXertWorkout(ctx, workout, readings) {
  if (workout.mode === 'magic-buckets') return paintMagicBuckets(ctx,workout,readings);
  displayFrame(ctx);
  const text = (value,y,size,color='#f1fffa') => displayText(ctx,value,192,y,size,color,750);
  const wrapped = (value,y,size,color) => {
    const words = String(value).trim().split(/\s+/);
    const lines = [''];
    ctx.font = `750 ${size}px monospace`;
    for (const word of words) {
      const row = lines.length-1, line = lines[row] ? lines[row]+' '+word : word;
      if (lines[row] && ctx.measureText(line).width > 304 && lines.length < 3) lines.push(word);
      else lines[row] = line;
    }
    for (let i=0;i<lines.length;i++) text(lines[i],y+i*(size+4),size,color);
  };
  text('XERT WORKOUT',54,23,'#96d4cf');
  text(workout.name,88,23);
  const showCue = workout.line.trim() !== workout.name.trim();
  if (showCue) wrapped(workout.line,134,25,'#f1fffa');
  if (workout.next) wrapped(workout.next,showCue ? 223 : 145,18,'#a7c7c4');
  for (const [label,x] of [['POWER',106],['HEART',278]]) {
    const [,value,unit] = readings.find(field => field[0] === label);
    displayText(ctx,label === 'HEART' ? 'HEART RATE' : label,x,306,17,'#a7c7c4');
    displayText(ctx,value === '–' ? value : value+' '+unit,x,341,25,'#f1fffa',800,148);
  }
  for (const [index,bucket] of workout.buckets.entries()) {
    const x = 33+index*109;
    displayText(ctx,bucket.name,x+49,382,16,'#a7c7c4');
    ctx.fillStyle = '#405859';
    ctx.fillRect(x,404,98,8);
    ctx.fillStyle = {LOW:'#78aaff',HIGH:'#f6c76c',PEAK:'#ed777d'}[bucket.name];
    ctx.fillRect(x,404,98*bucket.fill,8);
  }
  if (workout.phase != null) {
    text('PHASE '+(workout.phase+1)+' / 5',390,18,'#a7c7c4');
    if (workout.ring != null) {
      ctx.fillStyle = '#405859';
      ctx.fillRect(40,413,304,8);
      ctx.fillStyle = '#96d4cf';
      ctx.fillRect(40,413,304*workout.ring,8);
    }
  }
}

const WORKOUT_ZONES = [
  [.55,'#9e9e9e'],[.75,'#4a90e2'],[.9,'#4caf50'],[1.05,'#ffc107'],
  [1.2,'#ff9800'],[1.5,'#f44336'],[Infinity,'#8b0000'],
];

function paintWorkoutProfile(ctx,workout) {
  const {profile,elapsed,duration} = workout;
  const left = 40, width = 304, top = 371, bottom = 416;
  const peak = profile.reduce((max,step) => Math.max(max,step.low,step.high),1);
  const x = time => left+width*Math.max(0,Math.min(1,time/duration));
  const y = power => bottom-3-(bottom-top-6)*power/peak;
  ctx.fillStyle = '#294044';
  ctx.fillRect(left,top,width,bottom-top);
  for (const step of profile) {
    const start = x(step.start), end = x(step.end);
    ctx.beginPath();
    ctx.moveTo(start,bottom);
    ctx.lineTo(start,y(step.low));
    ctx.lineTo(end,y(step.high));
    ctx.lineTo(end,bottom);
    ctx.closePath();
    ctx.fillStyle = step.free ? '#71858d' : WORKOUT_ZONES.find(([limit]) => (step.low+step.high)/2 < limit)[1];
    ctx.fill();
  }
  ctx.fillStyle = '#f1fffa';
  ctx.fillRect(Math.min(left+width-2,x(elapsed)),top,2,bottom-top);
}

function paintWorkout(ctx, workout, readings) {
  if (workout.mode) return paintXertWorkout(ctx,workout,readings);
  displayFrame(ctx);
  const text = (value,y,size,color='#f1fffa') => displayText(ctx,value,192,y,size,color,750);
  const clock = value => {
    const seconds = Math.max(0,Math.ceil(value));
    return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
  };
  text('WORKOUT',54,23,'#96d4cf');
  text(workout.name,88,24);
  text(workout.status+' · '+(workout.index+1)+'/'+workout.count,122,17,'#a7c7c4');
  text(workout.status === 'COMPLETE' ? 'DONE' :
    workout.target == null ? 'FREE RIDE' : workout.target+' W',181,workout.target == null ? 34 : 54);
  text(clock(workout.remaining)+' LEFT IN STEP',233,21,'#a7c7c4');
  for (const [label,x] of [['POWER',106],['HEART',278]]) {
    const [,value,unit] = readings.find(field => field[0] === label);
    displayText(ctx,label === 'HEART' ? 'HEART RATE' : label,x,274,17,'#a7c7c4');
    displayText(ctx,value === '–' ? value : value+' '+unit,x,310,25,'#f1fffa',800,148);
  }
  if (workout.next && workout.status !== 'COMPLETE') text('NEXT '+workout.next,355,21);
  paintWorkoutProfile(ctx,workout);
  text(clock(workout.elapsed)+' / '+clock(workout.duration),431,14,'#a7c7c4');
}

function computerGeometry({anchor,clamp}) {
  const positions = [], normals = [], uvs = [], indices = [];
  function quad(vertices, normal, texture) {
    const base = positions.length/3;
    for (const [i,p] of vertices.entries()) {
      positions.push(...p);
      normals.push(...normal);
      uvs.push(...(texture?.[i] ?? [-1,-1]));
    }
    indices.push(base,base+1,base+2,base,base+2,base+3);
  }
  function box(x0,x1,y0,y1,z0,z1,display=false) {
    quad([[x1,y1,z0],[x0,y1,z0],[x0,y1,z1],[x1,y1,z1]],[0,1,0],
      display ? [[0,0],[0,1],[1,1],[1,0]] : null);
    quad([[x0,y0,z0],[x1,y0,z0],[x1,y0,z1],[x0,y0,z1]],[0,-1,0]);
    quad([[x1,y0,z0],[x1,y1,z0],[x1,y1,z1],[x1,y0,z1]],[1,0,0]);
    quad([[x0,y1,z0],[x0,y0,z0],[x0,y0,z1],[x0,y1,z1]],[-1,0,0]);
    quad([[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]],[0,0,1]);
    quad([[x1,y0,z0],[x0,y0,z0],[x0,y1,z0],[x1,y1,z0]],[0,0,-1]);
  }
  box(-.073,.073,-.017,0,-.055,.055,true);
  // Tilt only the screen case slightly toward the rider.
  const cos = Math.cos(.24), sin = Math.sin(.24);
  for (const arr of [positions,normals]) {
    for (let i=0;i<arr.length;i+=3) {
      const [x,y] = [arr[i],arr[i+1]];
      arr[i] = x*cos-y*sin;
      arr[i+1] = x*sin+y*cos;
    }
  }
  // A low-profile pad sits on the stem directly below the case.
  const [dx,dy] = [clamp[0]-anchor[0],clamp[1]-anchor[1]];
  box(dx-.028,dx+.028,dy-.007,-.014,-.023,.023);
  const skin = new Uint8Array(positions.length/3*20);
  const data = new DataView(skin.buffer);
  for (let i=0;i<skin.length;i+=20) data.setFloat32(i+4,1,true);
  return {vertices:[Float32Array.from(positions),Float32Array.from(normals),
    Float32Array.from(uvs),skin],indices:Uint16Array.from(indices)};
}
