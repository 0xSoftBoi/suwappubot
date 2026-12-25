"""
Suwappu execution ladder — a desk object that states the argument.

Four identical bars cannot move funds. The fifth is a different class, separated by
a gap wider than the pitch and tall enough to read as a step up: it is the only
level that can move money.

Geometry is built here, in millimetres, +Z up, origin at the centre of the base
footprint on z=0. Export:
  ladder.stl  binary STL, millimetres, +Z up      (print / CAD handoff)
  ladder.glb  glTF 2.0 binary, metres, +Y up      (web / real-time)

No CAD kernel is used and none is needed: every part is an axis-aligned prism, so
the mesh is emitted analytically. Shells are closed and outward-wound per part.
Run verify_ladder.py to check that with an independent reader.
"""
import math
import struct
from pathlib import Path

OUT = Path(__file__).resolve().parent

# ---------------------------------------------------------------- dimensions (mm)
BASE_W, BASE_D, BASE_T = 108.0, 34.0, 5.0
BAR_W, BAR_D = 14.0, 20.0
BAR_H = 30.0            # levels 00-03: identical, inert
TOP_BAR_H = 46.0        # level 04: the only one that can move funds
BAR_Y0 = (BASE_D - BAR_D) / 2
PITCH_GAP = 4.0
BREAK_GAP = 10.0        # the visual argument: one wider gap before the last bar
CORNER_R = 4.0
CHAMFER = 3.0           # top chamfer on the moving bar, 45 deg
ROUND_SEGS = 16         # per corner; chord error at R4 is ~0.005 mm
EMBED = 1.0             # bars sink into the base so slicers union them cleanly
                        # instead of relying on coplanar face contact

# bar x positions, left to right, laid out from the left margin
MARGIN = 8.0
xs = []
x = MARGIN
for i in range(5):
    xs.append((x, x + BAR_W))
    x += BAR_W
    if i < 3:
        x += PITCH_GAP
    elif i == 3:
        x += BREAK_GAP
assert abs(xs[-1][1] + MARGIN - BASE_W) < 1e-9, f"layout does not close: {xs[-1][1]}"


# ---------------------------------------------------------------- mesh helpers
class Mesh:
    def __init__(self):
        self.tris = []          # [(a, b, c)] each a 3-tuple, outward winding
        self.groups = []        # [(name, start, end)] triangle ranges

    def quad(self, a, b, c, d):
        """Two triangles for a planar quad given in CCW order seen from outside."""
        self.tris.append((a, b, c))
        self.tris.append((a, c, d))

    def box(self, x0, x1, y0, y1, z0, z1):
        # -Z bottom (seen from below, CCW), +Z top, then the four walls
        self.quad((x0, y0, z0), (x0, y1, z0), (x1, y1, z0), (x1, y0, z0))
        self.quad((x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1))
        self.quad((x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1))   # -Y
        self.quad((x1, y1, z0), (x0, y1, z0), (x0, y1, z1), (x1, y1, z1))   # +Y
        self.quad((x1, y0, z0), (x1, y1, z0), (x1, y1, z1), (x1, y0, z1))   # +X
        self.quad((x0, y1, z0), (x0, y0, z0), (x0, y0, z1), (x0, y1, z1))   # -X

    def chamfered_prism(self, x0, x1, y0, y1, z0, z_ch, z1, inset):
        """Box from z0 to z_ch, then a 45-degree shoulder in to z1, then a flat top."""
        self.quad((x0, y0, z0), (x0, y1, z0), (x1, y1, z0), (x1, y0, z0))   # bottom
        ix0, ix1, iy0, iy1 = x0 + inset, x1 - inset, y0 + inset, y1 - inset
        for (a, b, c, d) in (
            ((x0, y0, z_ch), (x1, y0, z_ch), (ix1, iy0, z1), (ix0, iy0, z1)),   # -Y shoulder
            ((x1, y1, z_ch), (x0, y1, z_ch), (ix0, iy1, z1), (ix1, iy1, z1)),   # +Y shoulder
            ((x1, y0, z_ch), (x1, y1, z_ch), (ix1, iy1, z1), (ix1, iy0, z1)),   # +X shoulder
            ((x0, y1, z_ch), (x0, y0, z_ch), (ix0, iy0, z1), (ix0, iy1, z1)),   # -X shoulder
            ((x0, y0, z0), (x1, y0, z0), (x1, y0, z_ch), (x0, y0, z_ch)),       # -Y wall
            ((x1, y1, z0), (x0, y1, z0), (x0, y1, z_ch), (x1, y1, z_ch)),       # +Y wall
            ((x1, y0, z0), (x1, y1, z0), (x1, y1, z_ch), (x1, y0, z_ch)),       # +X wall
            ((x0, y1, z0), (x0, y0, z0), (x0, y0, z_ch), (x0, y1, z_ch)),       # -X wall
        ):
            self.quad(a, b, c, d)
        self.quad((ix0, iy0, z1), (ix1, iy0, z1), (ix1, iy1, z1), (ix0, iy1, z1))  # top


def build() -> Mesh:
    m = Mesh()
    # base, as two caps + wall, written out directly (convex outline -> fan is fine)
    x0, x1 = 0.0, BASE_W
    y0, y1 = 0.0, BASE_D
    r = CORNER_R
    pts = []
    for cx, cy, a0 in ((x1 - r, y0 + r, -math.pi / 2), (x1 - r, y1 - r, 0.0),
                       (x0 + r, y1 - r, math.pi / 2), (x0 + r, y0 + r, math.pi)):
        for i in range(ROUND_SEGS + 1):
            a = a0 + (math.pi / 2) * (i / ROUND_SEGS)
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    n = len(pts)

    start = len(m.tris)
    for i in range(n):
        ax, ay = pts[i]
        bx, by = pts[(i + 1) % n]
        m.quad((ax, ay, 0.0), (bx, by, 0.0), (bx, by, BASE_T), (ax, ay, BASE_T))
    for i in range(1, n - 1):                                # top cap, +Z
        m.tris.append(((pts[0][0], pts[0][1], BASE_T),
                       (pts[i][0], pts[i][1], BASE_T),
                       (pts[i + 1][0], pts[i + 1][1], BASE_T)))
    for i in range(1, n - 1):                                # bottom cap, -Z
        m.tris.append(((pts[0][0], pts[0][1], 0.0),
                       (pts[i + 1][0], pts[i + 1][1], 0.0),
                       (pts[i][0], pts[i][1], 0.0)))
    m.groups.append(("base", start, len(m.tris)))

    for i, (bx0, bx1) in enumerate(xs):
        start = len(m.tris)
        if i == 4:
            m.chamfered_prism(bx0, bx1, BAR_Y0, BAR_Y0 + BAR_D,
                              BASE_T - EMBED, BASE_T + TOP_BAR_H - CHAMFER, BASE_T + TOP_BAR_H,
                              CHAMFER)
        else:
            m.box(bx0, bx1, BAR_Y0, BAR_Y0 + BAR_D, BASE_T - EMBED, BASE_T + BAR_H)
        m.groups.append((f"level{i:02d}", start, len(m.tris)))

    return m


# ---------------------------------------------------------------- writers
def write_stl(m: Mesh, path: Path) -> int:
    with path.open("wb") as f:
        f.write(b"Suwappu execution ladder - mm - +Z up".ljust(80, b" "))
        f.write(struct.pack("<I", len(m.tris)))
        for a, b, c in m.tris:
            u = [b[i] - a[i] for i in range(3)]
            v = [c[i] - a[i] for i in range(3)]
            nx = u[1] * v[2] - u[2] * v[1]
            ny = u[2] * v[0] - u[0] * v[2]
            nz = u[0] * v[1] - u[1] * v[0]
            ln = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
            f.write(struct.pack("<3f", nx / ln, ny / ln, nz / ln))
            for p in (a, b, c):
                f.write(struct.pack("<3f", *p))
            f.write(struct.pack("<H", 0))
    return path.stat().st_size


def flat_normals(m: Mesh):
    out = []
    for a, b, c in m.tris:
        u = [b[i] - a[i] for i in range(3)]
        v = [c[i] - a[i] for i in range(3)]
        nx = u[1] * v[2] - u[2] * v[1]
        ny = u[2] * v[0] - u[0] * v[2]
        nz = u[0] * v[1] - u[1] * v[0]
        ln = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
        out.append((nx / ln, ny / ln, nz / ln))
    return out


def to_gltf_axes(p):
    """mm Z-up -> metres Y-up: (x, y, z) -> (x/1000, z/1000, -y/1000)."""
    return (p[0] / 1000.0, p[2] / 1000.0, -p[1] / 1000.0)


def write_glb(m: Mesh, path: Path) -> int:
    """Two primitives: inert (base + levels 00-03) and moving (level 04)."""
    inert_idx, moving_idx = [], []
    for name, s, e in m.groups:
        target = moving_idx if name == "level04" else inert_idx
        for tri_i in range(s, e):
            target.append(tri_i)

    all_normals = flat_normals(m)
    pos, nrm, idx = [], [], []
    prims = []
    for sel, material in ((inert_idx, 0), (moving_idx, 1)):
        first = len(pos)
        vmap = {}
        tri_indices = []
        for tri_i in sel:
            tri = m.tris[tri_i]
            n = all_normals[tri_i]
            for p in tri:
                key = (round(p[0], 6), round(p[1], 6), round(p[2], 6), n)
                if key not in vmap:
                    vmap[key] = len(pos)
                    pos.append(to_gltf_axes(p))
                    nrm.append(n)
                tri_indices.append(vmap[key])
        idx.extend(tri_indices)
        prims.append({
            "attributes": {"POSITION": 0, "NORMAL": 1},
            "indices": 2,
            "material": material,
            "mode": 4,
            "_first": first,
            "_count": len(pos) - first,
            "_i_first": len(idx) - len(tri_indices),
            "_i_count": len(tri_indices),
        })

    # binary buffer: positions, normals, indices (uint32 to keep alignment trivial)
    buf = bytearray()
    offsets = {}

    def align4():
        while len(buf) % 4:
            buf.append(0)

    align4(); offsets["pos"] = len(buf)
    for p in pos:
        buf += struct.pack("<3f", *p)
    align4(); offsets["nrm"] = len(buf)
    for n_ in nrm:
        buf += struct.pack("<3f", *n_)
    align4(); offsets["idx"] = len(buf)
    for i in idx:
        buf += struct.pack("<I", i)
    align4()

    mins = [min(p[k] for p in pos) for k in range(3)]
    maxs = [max(p[k] for p in pos) for k in range(3)]

    accessors = [
        {"bufferView": 0, "componentType": 5126, "count": len(pos), "type": "VEC3",
         "min": mins, "max": maxs},
        {"bufferView": 1, "componentType": 5126, "count": len(nrm), "type": "VEC3"},
        {"bufferView": 2, "componentType": 5125, "count": len(idx), "type": "SCALAR"},
    ]
    bufferViews = [
        {"buffer": 0, "byteOffset": offsets["pos"], "byteLength": len(pos) * 12, "target": 34962},
        {"buffer": 0, "byteOffset": offsets["nrm"], "byteLength": len(nrm) * 12, "target": 34962},
        {"buffer": 0, "byteOffset": offsets["idx"], "byteLength": len(idx) * 4, "target": 34963},
    ]
    prims_clean = [{k: v for k, v in p.items() if not k.startswith("_")} for p in prims]

    gltf = {
        "asset": {"version": "2.0", "generator": "suwappu-ladder build_ladder.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "execution-ladder"}],
        "meshes": [{"name": "execution-ladder", "primitives": prims_clean}],
        "materials": [
            {"name": "inert", "pbrMetallicRoughness": {
                "baseColorFactor": [0.929, 0.953, 0.976, 1.0],
                "metallicFactor": 0.0, "roughnessFactor": 0.62}},
            {"name": "moves-funds", "pbrMetallicRoughness": {
                "baseColorFactor": [0.898, 0.553, 0.169, 1.0],
                "metallicFactor": 0.15, "roughnessFactor": 0.34}},
        ],
        "accessors": accessors,
        "bufferViews": bufferViews,
        "buffers": [{"byteLength": len(buf)}],
    }

    import json
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * ((4 - len(js) % 4) % 4)
    bin_chunk = bytes(buf)
    total = 12 + 8 + len(js) + 8 + len(bin_chunk)
    with path.open("wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(js), b"JSON")); f.write(js)
        f.write(struct.pack("<I4s", len(bin_chunk), b"BIN\x00")); f.write(bin_chunk)
    return path.stat().st_size


if __name__ == "__main__":
    mesh = build()
    stl = OUT / "ladder.stl"
    glb = OUT / "ladder.glb"
    write_stl(mesh, stl)
    write_glb(mesh, glb)
    print(f"triangles: {len(mesh.tris)}")
    for name, s, e in mesh.groups:
        print(f"  {name:8s} {e - s:4d} tris")
    print(f"ladder.stl {stl.stat().st_size / 1024:.0f} KiB")
    print(f"ladder.glb {glb.stat().st_size / 1024:.0f} KiB")
