## 0.4.15
- Move blocked traffic lights to a clear shoulder while preserving the approach bearing.

## 0.4.14
- Check the rendered route and ambient roads before placing signs and traffic lights.

## 0.4.13
- Face benches, information boards and other unrotated roadside objects toward approaching riders. Honor explicitly mapped bearings.

## 0.4.12
- Automatically prepare scenery for uncached routes and events. Show the retry button only after a preparation failure.

## 0.4.11
- Identify the route or event in cache messages for both compressed and legacy storage.

## 0.4.10
- Prepare uncached route scenery in one corridor query, split explicit resource-limit failures, and pause on server capacity errors.

## 0.4.9
- Prepare route scenery in sequential, resumable area downloads with progress and pause controls.

## 0.4.8
- Import a saved Overpass export into the current route or event cache for reuse on later rides.

## 0.4.7
- Read and update dedicated OSM cache files by stable route or event ID, with legacy cache support.

## 0.4.6
- Use bounding-box Overpass filters and log timing and failures for each endpoint.

## 0.4.5
- Fetch OSM roadside data along the route, cache responses in addon storage, and retain Biketerra tile placements during lookup failures.

## 0.4.4
- Ground offline roadside objects using loaded Biketerra terrain and refresh previews as tiles stream in.

## 0.4.3
- Send mapped benches to Terra Climb as 3D objects instead of labeled boards.

## 0.4.2
- Preview offline scenery within 80 m of the route and report road clearance failures.
- Move mapped bus stop markers clear of pavement while retaining their mapped side of the road.

## 0.4.1
- Expand the offline OSM export and preview supported roadside objects, with placement diagnostics for skipped features.

## 0.4.0
- Place direction boards, route markers, single-movement turn restrictions and road warnings from Biketerra tiles.

## 0.3.2
- Check nearby road widths before placing speed signs, and search along the shoulder when the initial position overlaps pavement.

## 0.3.1
- Log each placed object's type, approximate distance from the route start, and road name when available.

## 0.3.0
- Use nearby Biketerra road tiles for automatic speed-limit placement. Keep saved Overpass JSON imports for explicitly mapped road controls.

## 0.2.5
- Load saved Overpass JSON through the console for offline placement tests and back off progressively after live lookup failures.

## 0.2.4
- Bound parent-way geometry to the lookup area, shorten Overpass deadlines, and include the failing server in transport diagnostics.

## 0.2.3
- Retry on the backup Overpass server after Terra RPC timeouts and HTTP transport failures.

## 0.2.2
- Log startup prerequisites, Overpass requests and fallback, candidate counts, and renderer submissions.

## 0.2.1
- Use GET for Overpass lookups and retry once on a second public instance after HTTP 502, 503, or 504. Keep using the instance that last responded successfully.

## 0.2.0
- Render yield signs, mapped numeric speed limits and static traffic lights alongside stop signs.
- Identify the addon to Overpass and stop retrying if the server responds with HTTP 406.

## 0.1.0
- Load directional OpenStreetMap stop controls near the ride and place stop signs on the approach shoulder using Terra Climb’s 3D renderer.
