# The ladder — desktop object

A 1:1 model of the execution ladder: five bars on one base. Four are identical and inert;
the fifth is taller, warmer, chamfered, and separated by a gap wider than the pitch. The object
exists so the argument survives outside a browser tab.

## Spec

| | |
|---|---|
| Units | millimetres (STL carries no unit field — this document is the unit record) |
| Axes | model +Z up, +X along the row, +Y depth |
| Origin | base footprint centred on X, plate bottom at z = 0 |
| Bounding box | 108 × 34 × 51 mm |
| Tolerance | 0.2 mm handling clearance — no mating parts, so this only governs the 4 mm bar gaps |
| Corner rounding | R4 over 16 segments per corner, chord error ≈ 0.005 mm |
| Volume / mass | 65.90 cm³ → 81.7 g in PLA (1.24 g/cm³) |
| Overhangs | vertical walls; the only slope is the 45° chamfer on the tall bar, which self-supports |

Bars are embedded 1 mm into the plate rather than resting on it. Coplanar face contact is the most
common cause of slicers producing a non-manifold union; a real interpenetration avoids that.

## Files

| File | Purpose |
|---|---|
| `ladder.stl` | binary STL, mm, Z-up — print and CAD handoff |
| `ladder.glb` | glTF 2.0 binary, metres, Y-up — web, with the two materials and a chamfer |
| `preview.png` | near-frontal render, four equal bars legible as equal |
| `preview-front.png` | three-quarter render for a card |
| `build_ladder.py` | geometry and both writers; the model is analytic, no CAD kernel |
| `verify_ladder.py` | independent reader; shares no code with the builder |
| `render_preview.py` | software rasteriser (no Blender in this environment) |

## What was checked

`python3.11 verify_ladder.py` — 34 checks, exit non-zero on any failure:

```
PASS  connected shells — 6 (base + 5 bars, as designed)
PASS  every shell is closed (each edge used exactly twice)
PASS  winding is consistent (each directed edge used once)
PASS  normals point outward (positive signed volume per shell)
PASS  bounding box is the intended 108 x 34 x 51 mm
PASS  GLB is the STL in metres, Y-up — 108.0 x 34.0 x 51.0 mm
PASS  POSITION accessor min/max matches buffer, axis 0..2
PASS  the first four bars are identical in height — [35.0, 35.0, 35.0, 35.0, 51.0]
PASS  the gap before the fifth bar is wider — [4.0, 4.0, 4.0, 10.0]
```

The verifier was mutation-tested, because a checker that only ever passes proves nothing:

| Mutation | Result |
|---|---|
| one triangle removed | fails closure |
| one triangle rewound | fails winding consistency |
| whole mesh scaled to inches | fails bounding box |
| GLB accessor `min` falsified | fails buffer-vs-accessor agreement |

`python3.11 render_preview.py --fit-check` renders on a chroma key and asserts no object pixel touches
the frame edge — both views report 0.

## Known limitations

- **Six closed shells, not one boolean-unioned solid.** Each shell is closed and outward-wound, and the
  bars interpenetrate the plate, so slicers union it correctly; but if you need a single manifold
  (STEP-style feature tree, CAM toolpathing), union it in a real CAD kernel first.
- **STL has no units.** Every consumer must be told the file is in millimetres.
- **`preview*.png` is a software render**, not a physically based one: flat lambert per face, base drawn
  before bars to handle the 1 mm embed. Lighting in the GLB viewer will differ.
- The GLB carries flat per-face normals, so it is faceted by design; smooth normals would round the
  chamfer and soften the base without changing the silhouette.

## Rebuild

```bash
cd docs/marketing/assets3d
python3.11 build_ladder.py        # writes ladder.stl and ladder.glb
python3.11 verify_ladder.py       # 34 checks; non-zero exit on failure
python3.11 render_preview.py --fit-check && python3.11 render_preview.py
```

Needs `pillow` only, for the preview; the model and both exports are standard-library Python.
