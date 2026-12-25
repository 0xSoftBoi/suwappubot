"""
Software render of ladder.stl -> preview PNGs.

No Blender here, so this is a small orthographic rasteriser: auto-fitted camera,
backface culling, flat lambert shading, painter's algorithm, 2x supersampling.
It reads the exported STL, so what you see is the file, not the in-memory model.

    python3.11 render_preview.py            # writes preview.png, preview-front.png
    python3.11 render_preview.py --fit-check  # reports object margins, asserts none are clipped
"""
import math
import struct
import sys
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
SWEEP_TOP, SWEEP_BOT = (253, 249, 241), (238, 228, 210)
INERT = (0.929, 0.953, 0.976)      # same two materials the GLB declares
ACCENT = (0.898, 0.553, 0.169)
ACCENT_X = 86.0                    # level 04 starts here
BASE_TOP = 6.0                     # base slab is z 0..5; bars start above it
def part_of(tri):
    """Which part a triangle belongs to. The base is the only thing below BASE_TOP,
    so this classifies without needing shell analysis."""
    zs = [tri[0][2], tri[1][2], tri[2][2]]
    if max(zs) <= BASE_TOP:
        return -1, "base"
    xs = [tri[0][0], tri[1][0], tri[2][0]]
    return round(max(xs) // 10), ("level04" if min(xs) >= ACCENT_X else "inert")

MARGIN = 0.09                      # 9% air on the tight axis


def load_tris(path):
    data = path.read_bytes()
    n = struct.unpack_from("<I", data, 80)[0]
    return [(struct.unpack_from("<12f", data, 84 + i * 50)[3:6],
             struct.unpack_from("<12f", data, 84 + i * 50)[6:9],
             struct.unpack_from("<12f", data, 84 + i * 50)[9:12]) for i in range(n)]


sub = lambda a, b: (a[0] - b[0], a[1] - b[1], a[2] - b[2])
dot = lambda a, b: a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
cross = lambda a, b: (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def norm(v):
    ln = math.sqrt(dot(v, v)) or 1.0
    return (v[0] / ln, v[1] / ln, v[2] / ln)


def camera(az_deg, el_deg):
    az, el = math.radians(az_deg), math.radians(el_deg)
    fwd = norm((math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)))
    right = norm(cross((0.0, 0.0, 1.0), fwd))
    up = cross(fwd, right)
    return right, up, fwd


def render(tris, out_path, az_deg=-84.0, el_deg=15.0, width=1800, height=1125, ss=2, bg=None):
    right, up, fwd = camera(az_deg, el_deg)
    light = norm((-0.35, -0.5, 0.78))

    # project every vertex, then fit the frame to what actually came out
    flat = [p for t in tris for p in t]
    sx = [dot(p, right) for p in flat]
    sy = [dot(p, up) for p in flat]
    minx, maxx, miny, maxy = min(sx), max(sx), min(sy), max(sy)
    spanx, spany = maxx - minx, maxy - miny
    W, H = width * ss, height * ss
    scale = min(W * (1 - 2 * MARGIN) / spanx, H * (1 - 2 * MARGIN) / spany)
    cx = W / 2 - (minx + maxx) / 2 * scale
    cy = H / 2 + (miny + maxy) / 2 * scale

    def proj(p):
        return (cx + dot(p, right) * scale, cy - dot(p, up) * scale)

    # background: flat colour for --fit-check, otherwise a quiet studio sweep
    if bg:
        img = Image.new("RGB", (W, H), bg)
    else:
        col = Image.new("RGB", (1, H))
        d = ImageDraw.Draw(col)
        for y in range(H):
            t = y / max(1, H - 1)
            d.point((0, y), tuple(int(SWEEP_TOP[i] + (SWEEP_BOT[i] - SWEEP_TOP[i]) * t) for i in range(3)))
        img = col.resize((W, H))
    draw = ImageDraw.Draw(img)

    faces = []
    for a, b, c in tris:
        n = cross(sub(b, a), sub(c, a))
        if dot(n, fwd) <= 1e-9:
            continue                                   # cull: faces turned away
        nn = norm(n)
        mid = ((a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3)
        part, part_name = part_of((a, b, c))
        base = ACCENT if part_name == "level04" else INERT
        lam = max(0.0, dot(nn, light))
        # gentle vertical ambient so the base separates from the bars
        amb = 0.88 + 0.12 * min(1.0, mid[2] / 40.0)
        col = tuple(min(255, int(255 * base[i] * (0.60 + 0.40 * lam) * amb)) for i in range(3))
        order = 0 if part_name == "base" else 1
        faces.append(((order, dot(mid, fwd)), [proj(a), proj(b), proj(c)], col))

    faces.sort(key=lambda f: f[0])                     # far to near
    for _, poly, col in faces:
        draw.polygon(poly, fill=col)

    img = img.resize((width, height), Image.LANCZOS)
    img.save(out_path, optimize=True)
    return out_path


def fit_check(tris, views, tol=1):
    """Render on a chroma key and prove no object pixel touches the frame edge."""
    ok = True
    key = (255, 0, 255)
    for name, az, el in views:
        tmp = Path("/tmp") / f"fit-{name}.png"
        render(tris, tmp, az, el, width=900, height=560, ss=1, bg=key)
        im = Image.open(tmp).convert("RGB")
        px = im.load()
        w, h = im.size
        edges = 0
        for x in range(w):
            for y in (0, h - 1):
                r, g, b = px[x, y]
                edges += 0 if (r, g, b) == key else 1
        for y in range(h):
            for x in (0, w - 1):
                r, g, b = px[x, y]
                edges += 0 if (r, g, b) == key else 1
        print(f"  {name:14s} object pixels on the frame edge: {edges}")
        ok &= edges <= tol
    return ok


if __name__ == "__main__":
    tris = load_tris(HERE / "ladder.stl")
    views = (("preview", -84, 15), ("preview-front", -44, 32))

    if "--fit-check" in sys.argv:
        if not fit_check(tris, views):
            print("FAIL: the object is clipped by the frame")
            sys.exit(1)
        print("PASS: nothing is clipped")
        sys.exit(0)

    for name, az, el in views:
        p = render(tris, HERE / f"{name}.png", az_deg=az, el_deg=el)
        print(f"{p.name}  {p.stat().st_size // 1024} KiB")
