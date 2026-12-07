"""Bake the hand-placed markings in rest space so they follow the skinned surface."""

from pathlib import Path

import bpy
import numpy as np
from PIL import Image


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def colours(x, y, z):
    side = np.abs(y)
    head = 1 - smooth(-0.62, -0.49, x)
    belly = 1 - smooth(0.58, 0.71, z + 0.032 * np.sin(x * 8))
    bib = (1 - smooth(-0.46, -0.11, x)) * (1 - smooth(0.96, 1.12, z))
    chin = (1 - smooth(-0.85, -0.60, x)) * (1 - smooth(1.10, 1.18, z))
    light = np.maximum(belly, np.maximum(bib, chin))
    base = np.array([124, 115, 105]) + np.expand_dims(np.clip((1.05 - z) * 1.6, -0.5, 0.48), -1) * np.array(
        [21, 17, 11]
    )
    # Guard hairs grow in quiet patches of grey and sable between the darker markings.
    ticking = np.sin(112 * x + 5 * np.sin(34 * z) + 28 * y) * np.cos(74 * z - 21 * y)
    base += (3.3 * ticking + 3.8 * np.sin(15 * x + 6 * z))[..., None]
    ink = np.zeros(x.shape)
    # Each mackerel bar has an independent root, bend, break and tapered tip.
    for i, (root, low, wide) in enumerate(
        [
            (-0.493, 0.72, 0.028),
            (-0.413, 0.66, 0.035),
            (-0.337, 0.83, 0.024),
            (-0.257, 0.77, 0.034),
            (-0.178, 0.69, 0.027),
            (-0.092, 0.85, 0.030),
            (-0.021, 0.68, 0.028),
            (0.071, 0.78, 0.032),
            (0.152, 0.69, 0.030),
            (0.231, 0.83, 0.025),
            (0.315, 0.74, 0.032),
            (0.396, 0.67, 0.029),
            (0.484, 0.80, 0.034),
            (0.574, 0.72, 0.025),
            (0.65, 0.69, 0.033),
            (0.738, 0.82, 0.026),
        ]
    ):
        u = np.clip((1.16 - z) / (0.001 + 1.16 - low), 0, 1)
        center = (
            root
            - (0.065 + 0.024 * np.cos(i * 1.8)) * np.sin((3.6 + 0.6 * np.sin(1.8 * i)) * u + i * 0.31)
            - 0.062 * u
            + 0.018 * np.sin(u * 6 + i)
        )
        center += 0.038 * np.sin(4.8 * u + 1.42 * i) * np.cos(10 * y + 0.37 * i)
        width = wide * (0.26 + 0.62 * np.maximum(0, np.sin(np.pi * u)) ** 0.65)
        v = (1 - smooth(width * 0.41, width, np.abs(x - center))) * smooth(low - 0.015, low + 0.062, z)
        if i % 3 != 0:
            v *= 1 - 0.97 * np.exp(-(((z - 0.898 - 0.062 * np.cos(i * 1.4)) / 0.055) ** 2))
        if i % 4 == 2:
            fork = center + 0.065 + 0.032 * np.sin(u * 5)
            v = np.maximum(
                v,
                0.84
                * (1 - smooth(0.008, 0.022, np.abs(x - fork)))
                * smooth(0.70, 0.75, z)
                * (1 - smooth(0.85, 0.94, z)),
            )
        ink = np.maximum(ink, v)
    # Small tapered islands beneath interrupted flank bars. The two sides differ.
    for cx, cz, rx, rz, lean in [
        (-0.27, 0.755, 0.030, 0.039, -0.28),
        (-0.02, 0.76, 0.034, 0.050, 0.35),
        (0.14, 0.706, 0.022, 0.033, 0.26),
        (0.29, 0.815, 0.027, 0.049, -0.39),
        (0.38, 0.723, 0.021, 0.028, 0.11),
        (0.65, 0.777, 0.030, 0.043, -0.36),
    ]:
        dz = z - cz - 0.027 * np.sin(13 * y + 9 * cx)
        dx = x - cx + lean * dz + 0.018 * np.sin(16 * y)
        mark = 1 - smooth(0.54, 1.02, np.hypot(dx / rx, dz / rz))
        ink = np.maximum(ink, 0.89 * mark)
    ink *= smooth(-0.55, -0.46, x) * (1 - smooth(0.81, 0.90, x))
    spine = (
        np.exp(-((side / 0.116) ** 2))
        * smooth(0.97, 1.09, z)
        * smooth(-0.5, -0.28, x)
        * (1 - smooth(0.72, 0.85, x))
    )
    ink = np.maximum(ink, spine)
    # M above the eyes, forked central stems, temple stripes sweeping toward the cheekbones.
    brow = 0.81 * head * (1 - smooth(-0.84, -0.73, x)) * smooth(1.285, 1.331, z)
    for a, b, width in [
        ((0.219, 1.305), (0.139, 1.426), 0.017),
        ((0.139, 1.426), (0.018, 1.333), 0.015),
        ((0.139, 1.426), (0.104, 1.544), 0.017),
    ]:
        dx, dz = b[0] - a[0], b[1] - a[1]
        u = np.clip(((side - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz), 0, 1)
        dist = np.hypot(side - a[0] - u * dx + 0.016 * np.sin(np.pi * u), z - a[1] - u * dz)
        ink = np.maximum(
            ink, brow * (1 - smooth(width * 0.10, width * 1.8 + 0.012, dist)) * (0.87 + 0.13 * ticking)
        )
    cheek = head * smooth(0.195, 0.276, side) * smooth(1.02, 1.13, z)
    for h in [1.095, 1.168, 1.262]:
        curve = h + 0.31 * (x + 0.76) + 0.105 * (side - 0.21) + 0.026 * np.sin(9 * (x + 0.7))
        ink = np.maximum(
            ink,
            0.87
            * cheek
            * smooth(-1.01, -0.87, x)
            * (1 - smooth(-0.63, -0.54, x))
            * (1 - smooth(0.007, 0.021, np.abs(z - curve))),
        )
    legs = (1 - smooth(0.58, 0.73, z)) * (1 - head)
    socks = np.where(x > 0.13, 0.414, 0.201) + 0.025 * np.cos(14 * y) + 0.016 * np.sin(18 * x)
    # Short slanted bars taper around the outside of the calf; the inner sock stays pale.
    phase = (z + 0.135 * x + 0.024 * np.sin(x * 17 + 0.9) + 0.027 * np.sin(y * 16 + 1.1)) * 22
    bars = 1 - smooth(0.11, 0.53, np.abs(np.sin(phase)))
    outer = smooth(0.10, 0.22, side) * (0.48 + 0.32 * smooth(0.25, 0.59, z))
    legink = bars * outer * (0.75 + 0.25 * np.cos(x * 13 + z * 8))
    ink = np.maximum(ink, legs * legink)
    light = light * (1 - legs) + (1 - smooth(socks - 0.018, socks + 0.015, z)) * legs
    tail = smooth(0.77, 0.92, x)
    ring_phase = (x - 0.81) * 31 + 0.38 * np.sin(4.2 * x + 13 * y) + 0.30 * np.sin(17 * z)
    ring = (1 - smooth(-0.62, 0.68, np.sin(ring_phase))) * (0.69 + 0.07 * np.sin(13 * x))
    ink = ink * (1 - tail) + tail * np.maximum(ring, smooth(2.16, 2.24, x))
    light *= 1 - tail
    # A little warm tipping along the cheek and flank without a fabric bump map.
    fleck = 1.35 * np.sin(135 * z + 8 * np.sin(51 * x)) * np.sin(124 * x + 50 * y)
    base += fleck[..., None]
    base -= smooth(0.86, 1.20, z)[..., None] * (1 - head[..., None]) * np.array([19, 19, 17])
    # Muted buff eye surround and white nose bridge, as in her face photograph.
    mask = (
        np.exp(-(((side - 0.16) / 0.14) ** 2) - ((z - 1.233) / 0.122) ** 2)
        * head
        * (1 - smooth(-0.78, -0.64, x))
    )
    base += mask[..., None] * np.array([33, 25, 13])
    whisker_pad = head * np.exp(-(((side - 0.19) / 0.18) ** 2) - ((z - 1.14) / 0.087) ** 2)
    base += whisker_pad[..., None] * np.array([30, 18, 6])
    blaze = np.exp(-((side / 0.070) ** 2) - ((z - 1.19) / 0.145) ** 2) * head * (1 - smooth(-0.89, -0.73, x))
    light = np.maximum(light, np.maximum(0.81 * blaze, 0.46 * whisker_pad))
    rgb = base * (1 - ink[..., None]) + np.array([53, 48, 43]) * ink[..., None]
    rgb = rgb * (1 - light[..., None]) + np.array([248, 241, 225]) * light[..., None]
    # Two short shadows on top of each white mitten follow the divisions of the toes.
    paw_x = np.where(x > 0.10, 0.51, -0.42)
    paw_y = np.where(x > 0.10, 0.169, 0.164)
    cleft = np.exp(-(((x - paw_x + 0.147) / 0.034) ** 2)) * np.exp(
        -(((np.abs(side - paw_y) - 0.022) / 0.006) ** 2)
    )
    rgb *= 1 - (0.16 * cleft * smooth(0.06, 0.103, z) * (1 - smooth(0.12, 0.145, z)))[..., None]
    return np.clip(rgb, 0, 255).astype("uint8")


def bake_coat(obj, mat, directory):
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=1.15, island_margin=0.011)
    bpy.ops.object.mode_set(mode="OBJECT")
    mesh = obj.data
    mesh.calc_loop_triangles()
    uv = mesh.uv_layers.active.data
    n = 1024
    filled = np.zeros((n, n), bool)
    pos = np.zeros((n, n, 3), dtype="float32")
    vertices = np.asarray([v.co[:] for v in mesh.vertices])
    for tri in mesh.loop_triangles:
        coords = np.asarray([uv[i].uv[:] for i in tri.loops]) * n - 0.5
        a, b, c = coords
        x0, y0 = np.maximum(np.floor(coords.min(axis=0)).astype(int), 0)
        x1, y1 = np.minimum(np.ceil(coords.max(axis=0)).astype(int), n - 1)
        yy, xx = np.mgrid[y0 : y1 + 1, x0 : x1 + 1]
        ax, ay = b - a
        bx, by = c - a
        den = ax * by - ay * bx
        if abs(den) < 1e-8:
            continue
        u = ((xx - a[0]) * by - (yy - a[1]) * bx) / den
        v = (ax * (yy - a[1]) - ay * (xx - a[0])) / den
        inside = (u >= -0.0001) & (v >= -0.0001) & (u + v <= 1.0001)
        pts = vertices[list(tri.vertices)]
        yi, xi = yy[inside], xx[inside]
        pos[yi, xi] = pts[0] + u[inside, None] * (pts[1] - pts[0]) + v[inside, None] * (pts[2] - pts[0])
        filled[yi, xi] = True
    rgb = np.full((n, n, 3), [152, 140, 123], dtype="uint8")
    rgb[filled] = colours(*pos[filled].T)
    for _ in range(7):
        old = filled.copy()
        for axis, direction in [(0, 1), (1, 1), (0, -1), (1, -1)]:
            neighbor = np.roll(old, direction, axis=axis) & ~filled
            rgb[neighbor] = np.roll(rgb, direction, axis=axis)[neighbor]
            filled |= neighbor
    filename = Path(directory) / "Mackerel coat.png"
    Image.fromarray(rgb[::-1]).save(filename)
    image = bpy.data.images.load(str(filename))
    image.pack()
    tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
    tex.image = image
    mat.node_tree.links.new(
        tex.outputs["Color"], mat.node_tree.nodes.get("Principled BSDF").inputs["Base Color"]
    )
