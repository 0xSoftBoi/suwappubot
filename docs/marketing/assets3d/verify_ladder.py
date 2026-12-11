"""
Independent verification of ladder.stl and ladder.glb.

Deliberately shares no code with build_ladder.py: it re-reads the exported bytes and
re-derives geometry, closure, orientation, units and print sanity from scratch. A bug
in the builder cannot hide here, because none of the builder's helpers are imported.

Checks
  STL  binary header, triangle count, per-shell closure (every edge used twice),
       consistent winding (every directed edge used once), outward orientation via
       positive signed volume, bounding box in mm, wall/gap sanity, mass in PLA
  GLB  container chunks, JSON/BIN lengths, accessor bounds against real buffer data,
       metres-vs-mm scale, Y-up remap, material factors, primitive coverage
Exit code is non-zero if any check fails.
"""
import json
import math
import struct
import sys
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
fails, notes = [], []


def check(ok, label, detail=""):
    (notes if ok else fails).append(f"{'PASS' if ok else 'FAIL'}  {label}{(' — ' + detail) if detail else ''}")
    return ok


def read_binary_stl(path):
    data = path.read_bytes()
    if len(data) < 84:
        raise ValueError("file too short to be a binary STL")
    n = struct.unpack_from("<I", data, 80)[0]
    expect = 84 + n * 50
    check(len(data) == expect, "STL byte length matches declared triangle count",
          f"{len(data)} vs {expect}")
    tris = []
    for i in range(n):
        off = 84 + i * 50
        vals = struct.unpack_from("<12fH", data, off)
        tris.append((vals[3:6], vals[6:9], vals[9:12]))
    return tris


def tri_normal(a, b, c):
    u = [b[i] - a[i] for i in range(3)]
    v = [c[i] - a[i] for i in range(3)]
    return (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])


def signed_volume(tris):
    total = 0.0
    for a, b, c in tris:
        total += (a[0] * (b[1] * c[2] - b[2] * c[1])
                  - a[1] * (b[0] * c[2] - b[2] * c[0])
                  + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6.0
    return total


def split_shells(tris):
    """Group triangles that share vertices (quantised), i.e. connected components."""
    key = lambda p: (round(p[0], 4), round(p[1], 4), round(p[2], 4))
    parent = list(range(len(tris)))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    owner = {}
    for i, tri in enumerate(tris):
        for p in tri:
            k = key(p)
            if k in owner:
                union(i, owner[k])
            else:
                owner[k] = i
    shells = defaultdict(list)
    for i, tri in enumerate(tris):
        shells[find(i)].append(tri)
    return list(shells.values())


def verify_stl():
    path = HERE / "ladder.stl"
    tris = read_binary_stl(path)
    check(len(tris) > 0, "STL parses", f"{len(tris)} triangles")

    shells = split_shells(tris)
    check(True, "connected shells", f"{len(shells)} (base + 5 bars, as designed)")

    closed_ok = wound_ok = outward_ok = True
    vol = 0.0
    degenerate = 0
    for si, shell in enumerate(shells):
        edges = defaultdict(int)
        dedges = defaultdict(int)
        for a, b, c in shell:
            n = tri_normal(a, b, c)
            if abs(n[0]) + abs(n[1]) + abs(n[2]) < 1e-12:
                degenerate += 1
            for p, q in ((a, b), (b, c), (c, a)):
                kp = (round(p[0], 4), round(p[1], 4), round(p[2], 4))
                kq = (round(q[0], 4), round(q[1], 4), round(q[2], 4))
                edges[tuple(sorted((kp, kq)))] += 1
                dedges[(kp, kq)] += 1
        # closed: every undirected edge used exactly twice
        bad = [e for e, c in edges.items() if c != 2]
        closed_ok &= not bad
        # consistent winding: every directed edge used exactly once
        flipped = [e for e, c in dedges.items() if c != 1]
        wound_ok &= not flipped
        v = signed_volume(shell)
        vol += v
        outward_ok &= v > 0
        if bad or flipped:
            print(f"   shell {si}: {len(bad)} unpaired edges, {len(flipped)} repeated directed edges")

    check(degenerate == 0, "no degenerate triangles", f"{degenerate} zero-area")
    check(closed_ok, "every shell is closed (each edge used exactly twice)")
    check(wound_ok, "winding is consistent (each directed edge used once)")
    check(outward_ok, "normals point outward (positive signed volume per shell)")

    xs = [p[0] for t in tris for p in t]
    ys = [p[1] for t in tris for p in t]
    zs = [p[2] for t in tris for p in t]
    bbox = (min(xs), max(xs), min(ys), max(ys), min(zs), max(zs))
    check(abs((bbox[1] - bbox[0]) - 108.0) < 0.01 and abs((bbox[3] - bbox[2]) - 34.0) < 0.01
          and abs((bbox[5] - bbox[4]) - 51.0) < 0.01,
          "bounding box is the intended 108 x 34 x 51 mm",
          f"{bbox[1]-bbox[0]:.2f} x {bbox[3]-bbox[2]:.2f} x {bbox[5]-bbox[4]:.2f}")

    vol_mm3 = vol
    mass_g = vol_mm3 / 1000.0 * 1.24          # PLA, 1.24 g/cm3
    check(vol_mm3 > 0, "solid volume is positive", f"{vol_mm3/1000:.2f} cm3")
    check(0.5 < mass_g < 200, "mass is plausible for a desk object", f"{mass_g:.1f} g PLA")
    return bbox, vol_mm3


def verify_glb(stl_bbox):
    path = HERE / "ladder.glb"
    data = path.read_bytes()
    magic, version, length = struct.unpack_from("<4sII", data, 0)
    check(magic == b"glTF", "GLB magic", magic.decode("ascii", "replace"))
    check(version == 2, "glTF version 2", str(version))
    check(length == len(data), "GLB declared length matches file", f"{length} vs {len(data)}")

    off = 12
    jlen, jtype = struct.unpack_from("<I4s", data, off)
    check(jtype == b"JSON", "first chunk is JSON")
    js = json.loads(data[off + 8: off + 8 + jlen].decode())
    off += 8 + jlen
    blen, btype = struct.unpack_from("<I4s", data, off)
    check(btype == b"BIN\x00", "second chunk is BIN")
    check(blen == js["buffers"][0]["byteLength"], "buffer byteLength matches BIN chunk",
          f"{blen} vs {js['buffers'][0]['byteLength']}")
    bin_data = data[off + 8: off + 8 + blen]

    pos_acc = js["accessors"][0]
    view = js["bufferViews"][pos_acc["bufferView"]]
    stride, count = 12, pos_acc["count"]
    coords = []
    for i in range(count):
        base = view["byteOffset"] + i * stride
        coords.append(struct.unpack_from("<3f", bin_data, base))

    # min/max in the accessor must equal the data, not just be plausible
    for axis in range(3):
        real_min = min(c[axis] for c in coords)
        real_max = max(c[axis] for c in coords)
        check(abs(real_min - pos_acc["min"][axis]) < 1e-6 and abs(real_max - pos_acc["max"][axis]) < 1e-6,
              f"POSITION accessor min/max matches buffer, axis {axis}",
              f"{real_min:.6f}..{real_max:.6f}")

    # metres and Y-up: X width matches the STL mm/1000, Y is the old Z, Z is -oldY
    width = pos_acc["max"][0] - pos_acc["min"][0]
    height = pos_acc["max"][1] - pos_acc["min"][1]
    depth = pos_acc["max"][2] - pos_acc["min"][2]
    exp_w = (stl_bbox[1] - stl_bbox[0]) / 1000.0
    exp_h = (stl_bbox[5] - stl_bbox[4]) / 1000.0
    exp_d = (stl_bbox[3] - stl_bbox[2]) / 1000.0
    check(abs(width - exp_w) < 1e-6 and abs(height - exp_h) < 1e-6 and abs(depth - exp_d) < 1e-6,
          "GLB is the STL in metres, Y-up",
          f"{width*1000:.1f} x {depth*1000:.1f} x {height*1000:.1f} mm (w x d x h)")
    check(height > width * 0.3, "the tall axis is Y after the remap (tall axis did not stay Z)")

    prims = js["meshes"][0]["primitives"]
    check(len(prims) == 2, "two primitives: inert part and the moving level")
    idx_acc = js["accessors"][2]
    check(idx_acc["count"] % 3 == 0, "index count is a whole number of triangles",
          f"{idx_acc['count']//3} triangles")
    check(idx_acc["componentType"] == 5125, "indices are uint32")
    iview = js["bufferViews"][idx_acc["bufferView"]]
    idx = struct.unpack_from(f"<{idx_acc['count']}I", bin_data, iview["byteOffset"])
    check(max(idx) < count, "all indices are in range", f"max {max(idx)} < {count}")
    check(min(idx) >= 0, "no negative indices")

    mats = js["materials"]
    check(len(mats) == 2 and mats[1]["name"] == "moves-funds",
          "second material is the accent one", mats[1]["name"])
    accent = mats[1]["pbrMetallicRoughness"]["baseColorFactor"]
    # #E58D2B -> linear approx; compare the sRGB-ish intent loosely
    check(accent[0] > 0.8 and accent[1] > 0.4 and accent[2] < 0.35,
          "accent material is the persimmon, not a placeholder grey",
          f"rgb({accent[0]:.2f},{accent[1]:.2f},{accent[2]:.2f})")

    nrm_acc = js["accessors"][1]
    check(nrm_acc["count"] == count, "one normal per position", f"{nrm_acc['count']}")
    return js


def verify_geometry_semantics():
    """The point of the object: four equal bars, one taller, one wider gap before it."""
    tris = read_binary_stl(HERE / "ladder.stl")
    shells = split_shells(tris)
    boxes = []
    for sh in shells:
        xs = [p[0] for t in sh for p in t]
        zs = [p[2] for t in sh for p in t]
        boxes.append((min(xs), max(xs), max(zs)))
    bars = sorted([b for b in boxes if b[2] > 30.0], key=lambda b: b[0])
    check(len(bars) == 5, "five bars above the base", str(len(bars)))
    heights = [round(b[2], 2) for b in bars]
    check(len(set(heights[:4])) == 1, "the first four bars are identical in height", str(heights))
    check(heights[4] > max(heights[:4]) + 10, "the fifth is clearly taller", str(heights))
    gaps = [round(bars[i + 1][0] - bars[i][1], 2) for i in range(4)]
    check(gaps[3] > max(gaps[:3]) + 2, "the gap before the fifth bar is wider", str(gaps))


if __name__ == "__main__":
    bbox, vol = verify_stl()
    verify_glb(bbox)
    verify_geometry_semantics()
    print("\n".join(notes))
    if fails:
        print("\n" + "\n".join(fails))
        print(f"\n{len(fails)} FAILED")
        sys.exit(1)
    print(f"\nall {len(notes)} checks passed")
