## 0.5.7
- Drone (FPV): dragging and zooming no longer tilt the view. The drone treated your input as hard acceleration and banked up to 25 degrees; the tilt now eases back in over 1.5 s after you let go.
- Drone: after a long game freeze the camera carries on beside the rider instead of being left metres behind, then chasing and braking hard.

## 0.5.6
- Drone: fixes the rider jerking back and forth on screen, most visible in FPV. The drone now flies on the game's own frame clock (the dt the game moves riders by) instead of wall-clock time, which drifted from it by up to a frame and showed up as up to ~1 m of jumps between rider and camera.
- Diagnostics: the F8 drone log now holds ~30 s at high frame rates and records which clock was used.

## 0.5.5
- Fix the Group View and Group Cam pills floating in the top-right corner: Biketerra's Dec 2026 HUD removed the `.people-status` bar they were mounted in. They now sit on the same line as the Public/Solo toggle, just left of it, and follow its width as the label changes.
- Drone: frame hitches (tile loading, GC) no longer make the camera surge or the FPV view lurch. Velocity estimates and the flight model now use the real time between frames instead of a time capped at 0.1 s, which made a 300 ms stall look like the pack had sped up 3x.
- Drone: a jump in a tracked point (relocation, focal swap) keeps the last velocity estimate instead of resetting it to zero.
- FPV: the tilt now follows the flight model's own (capped) acceleration rather than the rendered camera position, so ground clearance, the leash and relocations no longer jolt the horizon.
- Soft group membership uses real elapsed time too, so a hitch no longer briefly fades riders out.
- Diagnostics: press F8 to save the last ~25 s of drone flight data to `~/Downloads/Terra/drone-log-*.json`.

## 0.5.4
- Fix choppy camera when other riders are in view: Biketerra only refreshes a non-focal rider's mid position on its throttled full update (every 33 ms close by, up to every 1.5 s further away), so the group centre stair-stepped. Rider positions are now rebuilt every frame from the live, dead-reckoned position.

## 0.5.3
- Riders now fade in and out of the camera framing instead of popping in/out of the group: a rider losing ground starts fading from ~80% of the gap setting (earlier if the gap is opening fast), and a rider bridging across fades in before they arrive.
- Riders passing (or being passed) at a big speed difference are ignored by the framing.
- Group centre, spread and drone screen fit use the faded weights, so joins/leaves no longer make the camera jump.

## 0.5.2
- Focal rider outline now traces only the rider's avatar, not the bike.

## 0.5.1
- Fix the drone swaying left and right: it matched the rider's full velocity, so it copied (and slightly overshot) every weave and lane drift. It now matches only the speed along the road, taken from the route itself, and smooths sideways movement as before.

## 0.5.0
- Drone holds its set distance at any speed instead of trailing further behind the faster you ride (it matches the rider's / flight line's velocity).
- Corner hold brakes smoothly instead of stopping dead in a single frame.
- Drone speed and acceleration are capped like a real airframe.
- New "Drone style" setting: gimbal (level horizon, smooth operator aim; default) or FPV (banks and pitches with acceleration).
- Faint hover drift so the drone shot doesn't look perfectly locked.

## 0.4.9
- Show the focal rider outline only while Group Cam or Solo Drone is active.

## 0.4.8
- Add a color picker for the focal rider outline.

## 0.4.7
- Match the rider the same way as RunBike and support Biketerra’s dedicated rider vertex and index buffers.

## 0.4.6
- Show the focal outline render status in the Group Cam panel when the outline is enabled.

## 0.4.5
- Show the focal outline when the renderer supplies a different number of rider draws or origin-relative bounds. Make the outline easier to see.

## 0.4.4
- Add an optional gold outline around your rider or the rider currently being watched.
- Smooth small changes in the Drone’s vertical aim to reduce image vibration in close shots.
- Ease the Drone back down after clearing terrain and keep terrain corrections from triggering abrupt flight adjustments.

## 0.4.3
- Smooth Drone travel speed through tight shortcut bends and keep the banked follow camera moving on descents.
- Keep Drone motion steady as riders join or leave, and maintain ground clearance on normal routes.
- Raise the drone over the rendered terrain surface, including where the camera lens approaches a steep bank.

## 0.4.2
- Jump to the rider after a long relocation by default. Enable Teleport flyover to travel above the terrain instead.

## 0.4.1
- Add Solo Drone for the current rider without activating Group Cam.
- Aim Drone at the smoothed group center above the road and widen only when the group spreads out.
- Match native drag and scroll direction in route flight and keep the chosen zoom for a compact group.
- In Group Around Me, include riders within the selected radius of the current rider who share the same path ID.
- Toggle between speed-based route shortcuts and the original full-strength shortcuts.
- Scale route shortcuts with rider speed, from following the road at 8 km/h to the full shortcut at 36 km/h.
- Keep close zoom tight at riding speed in Solo Drone and groups with one rider.
- Glide across sudden camera position and angle changes during in-ride transitions.
- Keep taking route shortcuts after a manual rear orbit and ease back to the chosen rear view on the straight.
- Keep Group Drone Auto framing tighter by accounting for the space already created by follow lag.
- Adjust Drone height directly with vertical drag when Route shortcuts are enabled.
- Keep the chosen Group Drone viewing angle relative to the road, so a rear view follows bends.
- Fit Group Drone Auto framing to the riders on screen, with manual camera input taking priority.
- Allow Solo Drone to zoom closer than the normal camera, including on route shortcuts.
- Hold the current camera distance while dragging in Drone Auto framing.
- Apply group pull-back when Drone route flight starts and near route endpoints.
- Keep wheel zoom horizontal in both Drone modes. Drag vertically to change the camera height.
- Check for nearby buildings, streetlights, and tall vegetation along the camera’s flight path and dodge sideways or shorten the move. Climb gradually when the terrain rises.
- Temporarily fly closer to the rider when an obstacle blocks the requested framing, then ease back out when clear.
- Follow the edge of a blocking building around turns, with smaller sideways detours for other obstacles.

## 0.4.0
- Bank on lateral acceleration during Drone route flight, with less bank at lower rider speeds and a level horizon when flying straight.
- Allow manual orbit, tilt, and zoom while flying the simplified route.
- Fly the Drone along simplified route lines with rounded corners while independently aiming at the group. Turn off Route shortcuts to use the original banked follow path.
- Keep groups on a single rider path ID, even where opposite directions overlap.
- Add Native and Drone camera behaviors in Group Cam. Drone holds its world position briefly at corners while panning toward the group, then eases back into the follow position.

## 0.3.0
- Added a compact icon + live group count pill to the left of `Group Cam` in `.people-status` (and a toggle inside the Group Cam popover)
- Focal-anchored Group View always follows the pack around the current ego/focalRider (never switches focalRider away when other riders attack or drop)
- Added a dedicated `Slide speed` slider (`slideDuration`, default `0.7 s`) with a critically-damped transition slide for activating/deactivating Group Cam, switching groups/focal riders, and riders joining or leaving — works cleanly even with steady-state `Smoothing` set to `1.00` (zero shake)
- Listens to `group-spectate:toggle-ego` on `terra.bus` for Zwift Ride controller shortcut integration (default `LB + Right Power`)

## 0.2.1
- Initial release of Group Spectate camera addon
- Ctrl+click a rider-list group header or pick a live <25m pack from the Group Cam pill in `.people-status`
- Centers the camera on the arithmetic mean of the group with toggleable Fixed distance and Auto pull-back framing
- Automatically switches `focalRider` into the spectated group, excludes dropped riders, and follows the leader on splits
- Hooks `btApp.camera.update` so 3D scenery, tiles, and 2D nameplates stay aligned
