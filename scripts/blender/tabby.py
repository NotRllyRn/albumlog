"""Rebuild public/models/tabby-cat.glb with blender -b --python scripts/blender/tabby.py."""

import sys
from math import cos, pi, sin
from pathlib import Path
from tempfile import TemporaryDirectory

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True
from tabby_coat import bake_coat
from tabby_rig import (
    TAIL_COUNT,
    TAIL_LENGTH,
    bake,
    bake_lids,
    joints,
    legs,
    make_rig,
    tail_base,
)

bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete(use_global=False)
V = Vector
TAU = 2 * pi
rig = make_rig()


def material(name, hex_value, roughness=0.9):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    linear = lambda x: x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4
    rgb = [linear(int(hex_value[i : i + 2], 16) / 255) for i in (0, 2, 4)]
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (*rgb, 1)
    bsdf.inputs["Roughness"].default_value = roughness
    return mat


coat = material("Mackerel coat", "a19482")
pelage = material("Ear velvet", "75685e")
pink = material("Inner ear", "d99d95")
ivory = material("Chin and whiskers", "fff5e5")
nose = material("Rose leather", "b87569", 0.58)
liner = material("Sepia eyeliner", "3a3330")
iris = material("Sage iris", "b0cf85", 0.46)
iris_sun = material("Golden hazel", "d8d68b", 0.46)
pupil = material("Pupils", "282a29", 0.42)
shine = material("Catchlights", "fff9df", 0.35)
rosy = material("Muzzle freckles", "ae9986")


def objmesh(name, verts, faces, mat):
    data = bpy.data.meshes.new(name)
    data.from_pydata(verts, [], faces)
    data.update()
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    data.materials.append(mat)
    for poly in data.polygons:
        poly.use_smooth = True
    return obj


def apply(obj, modifier):
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.modifier_apply(modifier=modifier.name)


def subsurf(obj, levels):
    m = obj.modifiers.new("Sculpt smoothing", "SUBSURF")
    m.levels = levels
    apply(obj, m)


def loft(name, rings, mat, segments=20):
    """Loft section rings in their supplied plane; close each pole before subdivision."""
    verts = [tuple(p) for ring in rings for p in ring]
    faces = [tuple(range(segments - 1, -1, -1))]
    for j in range(len(rings) - 1):
        for i in range(segments):
            a = j * segments + i
            b = j * segments + (i + 1) % segments
            faces.append((a, b, b + segments, a + segments))
    faces.append(tuple(range(len(verts) - segments, len(verts))))
    return objmesh(name, verts, faces, mat)


def ellipsoid(name, at, scale, mat):
    n = 12 if max(scale) < 0.10 else 18
    rings = []
    for a in np.linspace(-pi / 2 + 0.012, pi / 2 - 0.012, 7 if n == 12 else 11):
        rings.append(
            [
                (
                    at[0] + scale[0] * cos(a) * cos(TAU * i / n),
                    at[1] + scale[1] * cos(a) * sin(TAU * i / n),
                    at[2] + scale[2] * sin(a),
                )
                for i in range(n)
            ]
        )
    return loft(name, rings, mat, n)


def bind(obj, bone):
    vg = obj.vertex_groups.new(name=bone)
    vg.add([v.index for v in obj.data.vertices], 1.0, "REPLACE")
    skin = obj.modifiers.new("Skeleton", "ARMATURE")
    skin.object = rig
    obj.parent = rig
    return obj


def tube(name, points, radii, mat, bone, segments=7):
    rings = []
    for j, p in enumerate(points):
        tangent = V(points[min(j + 1, len(points) - 1)]) - V(points[max(j - 1, 0)])
        tangent.normalize()
        n = tangent.cross(V((0, 0, 1)))
        if n.length < 0.001:
            n = V((1, 0, 0))
        n.normalize()
        b = tangent.cross(n)
        rings.append(
            [
                V(p) + float(radii[j]) * (n * cos(TAU * i / segments) + b * sin(TAU * i / segments))
                for i in range(segments)
            ]
        )
    return bind(loft(name, rings, mat, segments), bone)


# A continuous profile through the face, poll, throat, shoulders, tucked waist and hips.
sections = [
    (-1.104, 1.168, 0.048, 0.079),
    (-1.077, 1.183, 0.135, 0.165),
    (-1.008, 1.220, 0.242, 0.211),
    (-0.905, 1.231, 0.314, 0.255),
    (-0.776, 1.244, 0.348, 0.283),
    (-0.647, 1.249, 0.34, 0.273),
    (-0.561, 1.21, 0.285, 0.258),
    (-0.493, 1.075, 0.213, 0.241),
    (-0.450, 0.956, 0.212, 0.255),
    (-0.365, 0.866, 0.259, 0.296),
    (-0.191, 0.854, 0.275, 0.309),
    (0.025, 0.858, 0.257, 0.273),
    (0.234, 0.876, 0.208, 0.225),
    (0.375, 0.886, 0.199, 0.222),
    (0.505, 0.861, 0.246, 0.274),
    (0.66, 0.846, 0.257, 0.276),
    (0.766, 0.846, 0.213, 0.216),
    (0.841, 0.848, 0.137, 0.141),
    (0.882, 0.847, 0.052, 0.067),
]
rings = [
    [(x, ry * cos(TAU * i / 24), z + rz * sin(TAU * i / 24)) for i in range(24)] for x, z, ry, rz in sections
]
body = loft("Continuous tabby skin", rings, coat, 24)
subsurf(body, 2)
parts = [body]
for suffix, fore, side in legs:
    y = side * (0.164 if fore else 0.169)
    # Tapered pasterns and the distinctive backward hocks of a feline hind leg.
    profiles = (
        [
            (-0.36, 0.89, 0.189, 0.136),
            (-0.36, 0.76, 0.166, 0.138),
            (-0.30, 0.60, 0.132, 0.108),
            (-0.26, 0.49, 0.098, 0.089),
            (-0.32, 0.34, 0.082, 0.071),
            (-0.403, 0.18, 0.059, 0.056),
            (-0.424, 0.11, 0.07, 0.065),
        ]
        if fore
        else [
            (0.54, 0.94, 0.179, 0.127),
            (0.53, 0.83, 0.203, 0.150),
            (0.477, 0.699, 0.204, 0.148),
            (0.443, 0.60, 0.173, 0.136),
            (0.433, 0.531, 0.148, 0.118),
            (0.473, 0.475, 0.137, 0.111),
            (0.529, 0.417, 0.120, 0.101),
            (0.577, 0.367, 0.104, 0.089),
            (0.588, 0.335, 0.094, 0.080),
            (0.558, 0.248, 0.079, 0.068),
            (0.523, 0.155, 0.077, 0.068),
            (0.51, 0.105, 0.079, 0.066),
        ]
    )
    rings = [
        [(x + rx * cos(-TAU * i / 16), y + ry * sin(-TAU * i / 16), z) for i in range(16)]
        for x, z, rx, ry in profiles
    ]
    limb = loft("Haunch" if not fore else "Shoulder", rings, coat, 16)
    subsurf(limb, 2)
    parts.append(limb)
    pawx = joints["Paw" + suffix][0].x
    parts.append(ellipsoid("Mitten", (pawx - 0.054, y, 0.083), (0.131, 0.09, 0.078), coat))
    for offset in [-0.044, 0, 0.044]:
        toe_x = pawx - (0.126 if offset == 0 else 0.119)
        parts.append(ellipsoid("Toe", (toe_x, y + offset, 0.061), (0.064, 0.035, 0.050), coat))
# The root of the tapered tail grows out of the same sculpt as the hips.
rings = []
for j in range(25):
    u = j / 24
    x = tail_base.x + TAIL_LENGTH * TAIL_COUNT * u
    radius = 0.093 * (1 - 0.62 * u) * min(1, (1.015 - u) * 28)
    rings.append(
        [
            (x, radius * cos(TAU * i / 16), tail_base.z + 0.019 * TAIL_COUNT * u + radius * sin(TAU * i / 16))
            for i in range(16)
        ]
    )
parts.append(loft("Tail", rings, coat, 16))
bpy.ops.object.select_all(action="DESELECT")
for obj in parts:
    obj.select_set(True)
bpy.context.view_layer.objects.active = body
bpy.ops.object.join()
body.data.remesh_voxel_size = 0.023
bpy.ops.object.voxel_remesh()
relax = body.modifiers.new("Soften anatomy junctions", "SMOOTH")
relax.factor = 0.72
relax.iterations = 4
apply(body, relax)
simplify = body.modifiers.new("Subdivision cage", "DECIMATE")
simplify.ratio = min(1, 1150 / len(body.data.polygons))
apply(body, simplify)
subsurf(body, 1)
for face in body.data.polygons:
    face.use_smooth = True
body.data.materials.clear()
body.data.materials.append(coat)

# Skin envelopes are fitted in the rest pose; up to four influences per vertex.
pts = np.asarray([v.co[:] for v in body.data.vertices])
x, y, z = pts.T
names = list(joints)
scores = np.zeros((len(pts), len(names)))


def transition(a, b, v):
    t = np.clip((v - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


legmix = 1 - transition(0.48, 0.92, z)
# Keep the brisket attached to the rib cage. The scapula moves the lateral
# shoulder, but must not pull the skin between the two forelegs along with it.
sternum = (1 - transition(-0.17, 0.0, x)) * (1 - transition(0.055, 0.19, abs(y)))
legmix *= 1 - 0.83 * sternum * transition(0.42, 0.58, z)
tailmix = transition(0.73, 0.92, x) * transition(0.56, 0.77, z)
headmix = (1 - transition(-0.61, -0.48, x)) * transition(0.76, 0.97, z)
for i, name in enumerate(names):
    a, b = [np.asarray(v[:]) for v in joints[name]]
    delta = b - a
    u = np.clip(((pts - a) @ delta) / (delta @ delta), 0, 1)
    d = np.sum((pts - (a + u[:, None] * delta)) ** 2, axis=1)
    if name.startswith("Tail"):
        scores[:, i] = tailmix * np.exp(-d / (2 * 0.103**2))
    elif name in ["Hips", "Spine", "Chest", "Neck", "Head"]:
        if name == "Head":
            scores[:, i] = headmix * 5
        else:
            # Longitudinal blending avoids a crease across the chest when she looks up.
            axis_center = {"Hips": 0.56, "Spine": 0.14, "Chest": -0.29, "Neck": -0.48}[name]
            span = {"Hips": 0.20, "Spine": 0.20, "Chest": 0.135, "Neck": 0.082}[name]
            scores[:, i] = (
                (1 - tailmix) * (1 - legmix) * (1 - headmix) * np.exp(-0.5 * ((x - axis_center) / span) ** 2)
            )
    elif not name.startswith("Ear"):
        side = -1 if name.endswith("L") else 1
        span = 0.122 if name.startswith("Upper") else 0.080
        scores[:, i] = legmix * (1 - tailmix) * np.exp(-d / (2 * span**2)) * transition(-0.10, 0.10, side * y)
# The padded underside moves as one piece with its metacarpals.
for suffix, fore, side in legs:
    toe = (1 - transition(0.11, 0.18, z)) * (x < 0 if fore else x > 0) * (side * y > 0)
    scores *= 1 - toe[:, None]
    scores[:, names.index("Paw" + suffix)] += toe
# https://docs.blender.org/manual/en/4.3/sculpt_paint/weight_paint/editing.html#smooth
# Two normalized weight-smoothing passes over mesh edges preserve muscle volume at the
# thigh-to-flank junction. Keep toes and face locked, then limit to four glTF influences.
scores /= np.maximum(1e-12, scores.sum(axis=1, keepdims=True))
edges = np.array([edge.vertices[:] for edge in body.data.edges])
src, dst = np.concatenate((edges, edges[:, ::-1])).T
degree = np.bincount(dst, minlength=len(pts)).clip(min=1)
blend = (0.45 * transition(0.15, 0.30, z) * (1 - transition(0.84, 0.96, z)) * (1 - tailmix))[:, None]
for _ in range(2):
    adjacent = np.zeros_like(scores)
    np.add.at(adjacent, dst, scores[src])
    scores += blend * (adjacent / degree[:, None] - scores)
best = np.argsort(scores, axis=1)[:, -4:]
groups = [body.vertex_groups.new(name=n) for n in names]
for j, indices in enumerate(best):
    total = scores[j, indices].sum()
    for i in indices:
        if scores[j, i] > total * 1e-4:
            groups[i].add([j], float(scores[j, i] / total), "REPLACE")
skin = body.modifiers.new("Weighted skeleton", "ARMATURE")
skin.object = rig
body.parent = rig

# Fit all facial inlays to the subdivided skull, including their closed-eye shapes.
bvh = BVHTree.FromPolygons([v.co for v in body.data.vertices], [p.vertices[:] for p in body.data.polygons])


def front(y, z, raise_by=0):
    p, _, _, _ = bvh.ray_cast(V((-2, y, z)), V((1, 0, 0)))
    return ((p.x if p is not None else -0.94) - raise_by, y, z)


for side, tag in [(-1, "L"), (1, "R")]:
    n = "Ear" + tag
    # Sculpted triangular pinnae: an outer dark rim, pink bowl, and a rounded folded tip.
    boundary = [
        (-0.185, 0),
        (-0.121, 0.102),
        (0.042, 0.297),
        (0.103, 0.375),
        (0.126, 0.375),
        (0.148, 0.317),
        (0.161, 0.158),
        (0.159, 0.034),
        (0.117, -0.034),
        (-0.023, -0.066),
    ]

    def ear_pt(u, v, depth, side=side):
        # Each ear opens a little toward its own side. Its pink bowl remains
        # visible in a three-quarter turn and the outer rim catches the backlight.
        return (-0.72 + 0.22 * v + 0.34 * u + depth, side * (0.191 + 0.95 * u), 1.408 + v)

    ring_specs = [(0.86, 0.062), (1.0, 0.018), (0.97, -0.032), (0.73, -0.044), (0.58, -0.017), (0.22, 0.005)]
    verts = []
    faces = []
    nedge = len(boundary)
    for size, dep in ring_specs:
        verts.extend(
            [ear_pt(0.022 + (u - 0.022) * size, 0.114 + (v - 0.114) * size, dep) for u, v in boundary]
        )
    faces.append(tuple(range(nedge - 1, -1, -1)))
    for k in range(len(ring_specs) - 1):
        for i in range(nedge):
            a = k * nedge + i
            b = k * nedge + (i + 1) % nedge
            faces.append((a, b, b + nedge, a + nedge))
    faces.append(tuple(range(len(verts) - nedge, len(verts))))
    ear = objmesh(n + " velvet", verts, faces, pelage)
    ear.data.materials.append(pink)
    for poly in list(ear.data.polygons)[1 + 3 * nedge :]:
        poly.material_index = 1
    subsurf(ear, 2)
    bind(ear, n)

eye_verts = []
eye_closed = []
eye_wide = []
eye_faces = []
eye_mats = []


def eye_patch(side, cx, cz, w, h, material_index, depth, tilt=0, almond=0):
    # Enlarge the iris and rim together and fit them to the skull at their new coordinates.
    cx = 0.165 + 1.08 * (cx - 0.165)
    cz = 1.25 + 1.11 * (cz - 1.25)
    w *= 1.08
    h *= 1.11
    start = len(eye_verts)
    steps = 26
    for ring in [0, 0.35, 0.68, 1]:
        for i in range(steps):
            a = TAU * i / steps
            u = cos(a) * ring
            v = sin(a) * ring
            y = side * (cx + w * u)
            z = cz + h * v * (1 - almond * u * u) + tilt * u
            eye_verts.append(front(y, z, depth))
            wide_z = 1.250 + 1.23 * (z - 1.250)
            wide_y = y + side * (0.10 * (side * y - 0.153) if material_index in (3, 4) else 0)
            eye_wide.append(front(wide_y, wide_z, depth))
            u0 = (side * y - 0.159) / 0.095
            lidz = 1.238 + 0.018 * u0**2 + 0.011 * u0
            shrink = 0.055 if material_index == 0 else 0.002
            eye_closed.append(front(y, lidz + shrink * (z - 1.241), depth if material_index == 0 else 0.001))
    for k in range(3):
        for i in range(steps):
            a = start + k * steps + i
            b = start + k * steps + (i + 1) % steps
            eye_faces.append((a, b, b + steps, a + steps))
            eye_mats.append(material_index)


for side in [-1, 1]:
    # Multiple curved inlays give an almond rim and luminous irises without protruding eyes.
    eye_patch(side, 0.165, 1.250, 0.104, 0.087, 0, 0.007, 0.014, 0.26)
    eye_patch(side, 0.165, 1.247, 0.086, 0.071, 1, 0.009, 0.013, 0.23)
    eye_patch(side, 0.163, 1.229, 0.062, 0.048, 2, 0.011, 0.004)
    eye_patch(side, 0.153, 1.250, 0.048, 0.059, 3, 0.013, 0.004)
    eye_patch(side, 0.169, 1.277, 0.021, 0.020, 4, 0.016)
    eye_patch(side, 0.137, 1.224, 0.009, 0.008, 4, 0.017)
eyes = objmesh("Eyes", eye_verts, eye_faces, liner)
for mat in [iris, iris_sun, pupil, shine]:
    eyes.data.materials.append(mat)
for p, m in zip(eyes.data.polygons, eye_mats):
    p.material_index = m
# Ray-fitted inlays can approach grazing angles. Orient each polygon toward the nose.
import bmesh


def face_out(obj, vec):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.normal_update()
    for f in bm.faces:
        if f.normal.dot(V(vec)) < 0:
            f.normal_flip()
    bm.to_mesh(obj.data)
    bm.free()


face_out(eyes, (-1, 0, 0))
eyes.shape_key_add(name="Basis")
lid = eyes.shape_key_add(name="Blink")
for k, p in enumerate(eye_closed):
    lid.data[k].co = p
wide = eyes.shape_key_add(name="Alert")
for k, p in enumerate(eye_wide):
    wide.data[k].co = p
bind(eyes, "Head")

for side in [-1, 1]:
    cheek = ellipsoid("Whisker pad", (-1.070, side * 0.059, 1.133), (0.067, 0.088, 0.066), ivory)
    bind(cheek, "Head")
    for j in range(3):
        y = side * (0.075 + 0.022 * j)
        z = 1.135 + 0.011 * (j % 2)
        bind(ellipsoid("Freckle", (-1.127 + 0.006 * j, y, z), (0.005, 0.008, 0.006), rosy), "Head")
        root = V((-1.074, side * (0.115 + 0.019 * j), 1.129 - 0.018 * j))
        # Ease into a long fine tip, with a separate sweep for each vibrissa.
        pts = [
            root
            + V(
                (
                    -0.072 * sin(pi * u) + 0.04 * u,
                    side * (0.32 + 0.034 * j) * u,
                    (0.112 - 0.076 * j) * u - 0.027 * sin(pi * u),
                )
            )
            for u in np.linspace(0, 1, 9)
        ]
        tube("Whisker", pts, [0.0092 * (1 - 0.85 * u) for u in np.linspace(0, 1, 9)], ivory, "Head", 6)
    tube(
        "Smile",
        [(-1.130, 0, 1.117), (-1.129, side * 0.023, 1.100), (-1.119, side * 0.047, 1.104)],
        [0.006, 0.006, 0.002],
        nose,
        "Head",
    )
# Soft triangular leather nose.
nose_mesh = objmesh(
    "Rose nose",
    [
        (-1.133, -0.054, 1.163),
        (-1.133, 0.054, 1.163),
        (-1.147, 0, 1.111),
        (-1.104, 0, 1.147),
        (-1.151, 0, 1.151),
    ],
    [(0, 1, 4), (1, 2, 4), (2, 0, 4), (0, 3, 1), (1, 3, 2), (2, 3, 0)],
    nose,
)
subsurf(nose_mesh, 1)
for vertex in nose_mesh.data.vertices:
    vertex.co.x -= 0.008
    vertex.co.y *= 1.24
    vertex.co.z = 1.14 + (vertex.co.z - 1.14) * 1.20
bind(nose_mesh, "Head")
for suffix, _, side in legs:
    p = joints["Paw" + suffix][0]
    bind(ellipsoid("Central paw pad", (p.x - 0.067, p.y, 0.038), (0.047, 0.041, 0.015), pink), "Paw" + suffix)
    for offset in [-0.042, 0, 0.042]:
        bind(
            ellipsoid("Toe bean", (p.x - 0.135, p.y + offset, 0.037), (0.021, 0.015, 0.013), pink),
            "Paw" + suffix,
        )

with TemporaryDirectory() as tmp:
    bake_coat(body, coat, tmp)
# Scale the UV-painted skull and its facial inlays around the same neck pivot.
# Blending the existing neck weights keeps the enlarged cheek continuous with the shoulders.
head_center = joints["Head"][0]
head_names = {"Head", "EarL", "EarR"}
for obj in [o for o in bpy.context.scene.objects if o.type == "MESH"]:
    groups = {g.index for g in obj.vertex_groups if g.name in head_names}
    if not groups:
        continue
    for vertex in obj.data.vertices:
        weight = sum(g.weight for g in vertex.groups if g.group in groups)
        if weight == 0:
            continue
        factor = 0.22 * weight
        vertex.co += (vertex.co - head_center) * factor
        if obj.data.shape_keys:
            for key in obj.data.shape_keys.key_blocks:
                point = key.data[vertex.index]
                point.co += (point.co - head_center) * factor
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode="EDIT")
for name in ("EarL", "EarR"):
    ear = rig.data.edit_bones[name]
    a, b = joints[name]
    ear.head = head_center + 1.22 * (a - head_center)
    ear.tail = head_center + 1.22 * (b - head_center)
    joints[name] = (ear.head.copy(), ear.tail.copy())
bpy.ops.object.mode_set(mode="OBJECT")

# Each rigid detail carries the same rig. Batch them to avoid one draw call per whisker or toe.
bpy.ops.object.select_all(action="DESELECT")
parts = [o for o in bpy.context.scene.objects if o.type == "MESH" and o not in (body, eyes)]
for o in parts:
    o.select_set(True)
bpy.context.view_layer.objects.active = parts[0]
bpy.ops.object.join()
parts[0].name = "Face ears and pads"
# Rest-space sight line through the eyes. Export the two locators rigidly attached to
# the skull so the runtime can follow the actual sleeve artwork during the double take.
for n, x in [("EyeLine", -0.974), ("EyeForward", -1.54)]:
    ref = bpy.data.objects.new(n, None)
    bpy.context.collection.objects.link(ref)
    ref.parent = rig
    ref.parent_type = "BONE"
    ref.parent_bone = "Head"
    ref.location = rig.data.bones["Head"].matrix_local.inverted() @ (
        head_center + 1.22 * (V((x, 0, 1.244)) - head_center)
    )
    ref.location.y -= rig.data.bones["Head"].length
bake(rig)
bake_lids(eyes.data.shape_keys)
out = HERE.parent.parent / "public/models/tabby-cat.glb"
out.parent.mkdir(parents=True, exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=str(out),
    export_format="GLB",
    export_yup=True,
    export_animation_mode="NLA_TRACKS",
    export_force_sampling=True,
    export_frame_range=False,
    export_morph_normal=False,
    export_optimize_animation_size=True,
    export_skins=True,
)
print("Exported", out, out.stat().st_size)
