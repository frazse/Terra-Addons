## 0.2.6
- Keep the running animation and bike replacement attached to the correct rider when avatars overlap.

## 0.2.5
- Default the free runner to an ACCAD walk with the existing CMU run and sprint. The original CMU gait set is available in Runner motion capture.
- Bring the arms closer at idle and during the ACCAD walk. Mirror the walking arm swing with a half-stride offset.
- Walking motion adapted from Ohio State University’s [ACCAD Open Motion Project](https://accad.ohio-state.edu/research/motion-lab/mocap-system-and-data), Male2_B3_Walk, under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).

## 0.2.4
- Keep the free runner’s hands open with gently curved fingers, palms facing each other, and wrists aligned with the forearms.
- Respond faster to sharp bends and use shorter, quicker, slightly wider steps through tight turns.

## 0.2.3
- Narrow the free runner’s ankle spacing at landing to about 12 cm walking, 8 cm running, and 5 cm sprinting at standard avatar scale. Give the swing foot more room as the shoes pass.
- Move the hands clear of the thighs during walking. Use looser fingers while walking and a relaxed fist with a tucked thumb during running and sprinting.

## 0.2.2
- Add subtle inward lean through the free runner’s torso, arms, and pelvis in road bends, with a shorter inside stride and a longer outside stride.
- Turn the runner’s head into corners and widen the lateral hand swing during running and sprinting.
- Cornering references from the Carnegie Mellon University Graphics Lab Motion Capture Database, trials 16_48 and 16_49.

## 0.2.1
- Keep the free runner leaning forward through each stride and compensate for changes in road grade.
- Turn the shoulders with the forward-swinging arm during walking, running, and sprinting.

## 0.2.0
- Add full-body motion-captured walking, running, and sprinting for the free runner. Auto mode blends from walking to running, and the sprint blends in between 32 and 40 km/h.
- Refine foot contact, arm swing, hand clearance, and the runner's gaze.
- Refine the Fliz collar, rear wheel placement, and rider fit. Include the treadmill, Halfbike, and GlideCycle styles.
- Motion data from the Carnegie Mellon University Graphics Lab Motion Capture Database, trials 16_32, 16_36, and 16_46. The database was created with funding from NSF EIA-0196217.

## 0.1.0
- Initial release: 3D Lopifit-style treadmill bike mesh with moving running belt slats, fenders, front disc brake, rear luggage rack & battery pack, tall cruiser stem & swept-back handlebars
- Automatic activation when Biketerra Control mode is set to `HR to Power` (plus `always` / `off` override)
- Biomechanical 22-bone real avatar standing/walking/jogging/running IK solver with stopped kickstand idle pose, coasting stance, real shadow-map shadows, and corner leaning
