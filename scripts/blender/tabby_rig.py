"""The tabby's rest skeleton and baked, in-place performance (Blender Z up, nose toward -X)."""

from math import cos, pi, sin, sqrt

import bpy
from mathutils import Euler, Matrix, Vector

V = Vector
TAU = 2 * pi
STRIDE = 1.52
TAIL_COUNT = 7
TAIL_LENGTH = 0.218
tail_base = V((0.76, 0, 0.83))
joints = {}
parents = {}


def bone(name, head, tail, parent=None):
    joints[name] = (V(head), V(tail))
    parents[name] = parent


bone("Hips", (0.50, 0, 0.82), (0.19, 0, 0.83))
bone("Spine", (0.19, 0, 0.83), (-0.19, 0, 0.86), "Hips")
bone("Chest", (-0.19, 0, 0.86), (-0.48, 0, 0.94), "Spine")
bone("Neck", (-0.48, 0, 0.94), (-0.61, 0, 1.12), "Chest")
bone("Head", (-0.61, 0, 1.12), (-1.05, 0, 1.19), "Neck")
legs = []
for side, tag in [(-1, "L"), (1, "R")]:
    base = (-0.65, side * 0.205, 1.44)
    bone("Ear" + tag, base, (-0.59, side * 0.28, 1.79), "Head")
    for fore in [True, False]:
        suffix = ("F" if fore else "H") + tag
        legs.append((suffix, fore, side))
        y = side * (0.164 if fore else 0.169)
        points = (
            [(-0.37, y, 0.85), (-0.26, y, 0.49), (-0.42, y, 0.135), (-0.55, y, 0.085)]
            if fore
            else [(0.53, y, 0.85), (0.389, y, 0.515), (0.603, y, 0.36), (0.51, y, 0.135), (0.38, y, 0.085)]
        )
        names = ["Upper", "Lower", "Paw"] if fore else ["Upper", "Lower", "Hock", "Paw"]
        parent = "Chest" if fore else "Hips"
        for i, name in enumerate(names):
            bone(name + suffix, points[i], points[i + 1], parent)
            parent = name + suffix
for i in range(TAIL_COUNT):
    a = tail_base + V((i * TAIL_LENGTH, 0, i * 0.019))
    bone("Tail" + str(i), a, a + V((TAIL_LENGTH, 0, 0.019)), "Hips" if i == 0 else "Tail" + str(i - 1))


def make_rig():
    arm = bpy.data.armatures.new("Tabby skeleton")
    rig = bpy.data.objects.new("Tabby", arm)
    bpy.context.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    rig.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    for name, (a, b) in joints.items():
        eb = arm.edit_bones.new(name)
        eb.head = a
        eb.tail = b
        if parents[name]:
            eb.parent = arm.edit_bones[parents[name]]
    bpy.ops.object.mode_set(mode="OBJECT")
    return rig


def smooth(t):
    t = max(0, min(1, t))
    return t * t * (3 - 2 * t)


def ramp(t, a, b):
    return smooth((t - a) / (b - a))


def mix(a, b, t):
    return a + (b - a) * t


# The terminal silhouette of each clip is the starting silhouette of its successor.
# Values control body compression, belly curl and gaze, not the root's stage trajectory.
def performance(clip, t):
    walk = look = coil = air = fold = startle = push = impact = rear = 0.0
    phase = 0.0
    breathe = 0.0
    flick = 0.0
    if clip == "walk_in":
        walk = 1.0
        phase = t
    if clip == "look_up":
        walk = 1 - ramp(t, 0, 0.58)
        look = ramp(t, 0.02, 0.84)
    if clip == "crouch":
        look = 1 - 0.48 * ramp(t, 0.15, 1)
        coil = ramp(t, 0, 0.85)
    if clip == "leap_up":
        look = 0.52 * (1 - ramp(t, 0.1, 0.65))
        coil = 1 - ramp(t, 0, 0.24)
        air = ramp(t, 0, 0.29) * (1 - 0.28 * ramp(t, 0.66, 1))
        push = ramp(t, 0.02, 0.40) * (1 - ramp(t, 0.53, 1))
    if clip == "land_settle":
        air = 0.72 * (1 - ramp(t, 0, 0.235))
        impact = sin(pi * ramp(t, 0, 0.33))
        rear = sin(pi * ramp(t, 0.12, 0.49))
        coil = 0.64 * ramp(t, 0.14, 0.28) * (1 - ramp(t, 0.40, 0.70))
        fold = ramp(t, 0.30, 0.94)
    if clip == "sleep":
        fold = 1.0
        breathe = sin(TAU * t)
        flick = sin(TAU * ramp(t, 0.64, 0.80)) * sin(pi * ramp(t, 0.64, 0.8))
    if clip == "startle_and_bolt":
        fold = 1 - ramp(t, 0.057, 0.196)
        startle = ramp(t, 0.05, 0.125) * (1 - ramp(t, 0.29, 0.46))
        look = ramp(t, 0.005, 0.070) * (1 - ramp(t, 0.405, 0.585))
        impact = 0.57 * sin(pi * ramp(t, 0.208, 0.34))
        coil = 0.38 * ramp(t, 0.22, 0.30) * (1 - ramp(t, 0.38, 0.50)) + 1.24 * ramp(t, 0.44, 0.55) * (
            1 - ramp(t, 0.607, 0.71)
        )
        push = ramp(t, 0.609, 0.714) * (1 - 0.42 * ramp(t, 0.84, 1))
        air = ramp(t, 0.61, 0.72) * (1 - 0.24 * ramp(t, 0.81, 0.96))
    return walk, phase, look, coil, air, fold, startle, push, impact, rear, breathe, flick


def solve_ik(origin, foot, a, b, bend, tuck=0.0):
    delta = foot - origin
    distance = max(0.0001, delta.length)
    axis = delta / distance
    normal = V((-axis.z, 0, axis.x)).normalized() * bend
    if tuck:
        # A folded elbow rests beside her rib cage. Rotating the pole toward the
        # horizontal bed keeps it above the fabric even when the paw is under her chin.
        beside = V((-axis.y, axis.x, 0)).normalized()
        if beside.x < 0:
            beside.negate()
        normal = normal.slerp(beside, tuck)
    reach = max(abs(a - b) + 0.00001, min(distance, a + b - 0.00001))
    along = (a * a - b * b + reach * reach) / (2 * reach)
    return origin + axis * along + normal * sqrt(max(0, a * a - along * along))


def animation_pose(clip, t):
    walk, phase, look, coil, air, fold, startle, push, impact, rear, breathe, flick = performance(clip, t)
    pose = {}

    def orient(name, center, rot):
        a, _ = joints[name]
        pose[name] = Matrix.Translation(center) @ rot.to_matrix().to_4x4() @ Matrix.Translation(-a)

    def direct(name, a, b):
        start, end = joints[name]
        orient(name, a, (end - start).rotation_difference(b - a))

    cycle = TAU * phase
    reaction = sin(pi * ramp(t, 0.064, 0.30)) if clip == "startle_and_bolt" else 0.0
    pelvis = V(
        (
            0.50 + 0.053 * reaction - 0.008 * fold,
            -0.10 * fold + 0.025 * walk * sin(cycle),
            0.82 - 0.614 * fold - 0.25 * coil - 0.25 * rear + 0.075 * air + 0.029 * walk * cos(2 * cycle),
        )
    )
    lumbar = V(
        (
            0.18 + 0.018 * fold,
            0.027 * fold,
            0.83
            - 0.508 * fold
            - 0.21 * coil
            - 0.18 * rear
            + 0.13 * air
            + 0.21 * startle
            + 0.018 * walk * cos(2 * cycle),
        )
    )
    chest = V(
        (
            -0.19 + 0.105 * reaction + 0.10 * fold,
            0.105 * fold,
            0.86
            - 0.548 * fold
            - 0.26 * coil
            - 0.29 * impact
            + 0.045 * look
            + 0.10 * startle
            + 0.024 * breathe
            + 0.021 * walk * sin(2 * cycle),
        )
    )
    neck = V(
        (
            -0.48 + 0.12 * reaction + 0.10 * fold,
            0.010 * fold,
            0.94
            - 0.548 * fold
            - 0.27 * coil
            - 0.28 * impact
            + 0.095 * look
            + 0.11 * startle
            + 0.021 * breathe,
        )
    )
    head = V(
        (
            -0.61 + 0.087 * reaction + 0.158 * fold - 0.135 * air,
            -0.24 * fold,
            1.12
            - 0.760 * fold
            - 0.27 * coil
            - 0.28 * impact
            + 0.105 * look
            + 0.13 * startle
            + 0.018 * breathe,
        )
    )
    if clip == "startle_and_bolt":
        # A wave through the thoracic and lumbar spine precedes the tail bristle.
        # Shorten the body between the planted hindquarters and recoiling shoulders.
        arch = sin(pi * ramp(t, 0.052, 0.236))
        pelvis.x -= 0.042 * arch
        lumbar.z += 0.145 * arch
        chest.z += 0.064 * arch
        neck.x += 0.093 * arch
        head.x += 0.10 * arch
        neck.z -= 0.028 * arch
    lead = 0.24 * sin(pi * ramp(t, 0.332, 0.50)) if clip == "startle_and_bolt" else 0.0
    if lead:
        # Shoulders swing first; the pelvis follows as she changes supporting diagonals.
        lumbar = pelvis + Matrix.Rotation(0.32 * lead, 3, "Z") @ (lumbar - pelvis)
        swing = Matrix.Rotation(lead, 3, "Z")
        chest, neck, head = [pelvis + swing @ (v - pelvis) for v in (chest, neck, head)]
    direct("Hips", pelvis, lumbar)
    direct("Spine", lumbar, chest)
    direct("Chest", chest, neck)
    direct("Neck", neck, head)
    # She rolls onto one haunch, with her chest on the cloth and forelegs folded to the side.
    for name, angle in [("Hips", -0.49), ("Spine", -0.40), ("Chest", -0.26)]:
        anchor = joints[name][0]
        pose[name] = (
            pose[name]
            @ Matrix.Translation(anchor)
            @ Matrix.Rotation(angle * fold, 4, "X")
            @ Matrix.Translation(-anchor)
        )
    head_turn = (
        0.41 + 1.00 * fold + 1.02 * look if clip != "startle_and_bolt" else 0.04 + 1.37 * fold - 0.15 * look
    )
    landing_focus = (
        ramp(t, 0.48, 0.95)
        if clip == "leap_up"
        else (1 - ramp(t, 0.03, 0.59) if clip == "land_settle" else 0)
    )
    head_turn += lead + 0.72 * landing_focus - 0.13 * walk
    if clip == "startle_and_bolt":
        # Lead the turn with her nose. Both hind feet can stay in support while
        # her shoulders and face point out through the front-right corner.
        head_turn += 0.26 * sin(pi * ramp(t, 0.36, 0.54))
    q = Euler(
        (
            -0.06 * fold + 0.065 * look,
            0.055 + 0.31 * look - 0.39 * fold + 0.125 * push - 0.09 * impact - 0.21 * landing_focus,
            head_turn,
        ),
        "XYZ",
    ).to_quaternion()
    # Spread the turn through the cervical joints. A rigid neck under a rotating
    # head wrinkles the skin right behind the jaw, especially in the look-up pose.
    neck_base = (head - neck).normalized()
    neck_turn = Matrix.Rotation(0.37 * head_turn, 3, neck_base)
    neck_q = neck_turn.to_quaternion() @ pose["Neck"].to_quaternion()
    orient("Neck", neck, neck_q)
    orient("Head", head, q)
    for side, tag in [(-1, "L"), (1, "R")]:
        name = "Ear" + tag
        ear_center = pose["Head"] @ joints[name][0]
        ear_rot = Euler(
            (
                side * (0.21 * fold + 0.21 * air - 0.13 * startle) + (0.16 * flick if side < 0 else 0),
                -0.26 * look + 0.22 * air,
                side * 0.29 * look,
            )
        ).to_quaternion()
        orient(name, ear_center, q @ ear_rot)
    for suffix, fore, side in legs:
        names = [
            prefix + suffix
            for prefix in (["Upper", "Lower", "Paw"] if fore else ["Upper", "Lower", "Hock", "Paw"])
        ]
        upper, lower = names[:2]
        paw = names[-1]
        shoulder = pose["Chest" if fore else "Hips"] @ joints[upper][0]
        foot = joints[paw][0].copy()
        # Four-beat lateral-sequence walk. During stance the foot retreats at root speed.
        offset = (phase + (0 if fore else 0.18) + (0.5 if side > 0 else 0)) % 1
        stance = 0.60
        if offset < stance:
            dx = STRIDE * (offset - stance / 2)
            height = 0.0
        else:
            swing = (offset - stance) / (1 - stance)
            dx = STRIDE * (stance * 0.5 + (1 - stance) * swing - smooth(swing))
            height = 0.148 * sin(pi * swing) ** 1.4
        foot.x += walk * dx
        foot.z += walk * height
        foot.x += (0.14 if fore else -0.13) * coil + (-0.41 if fore else 0.31) * air
        foot.z += (0.06 if fore else 0.165) * air + (0.12 if fore else -0.035) * push
        if clip == "startle_and_bolt":
            bounce = sin(pi * ramp(t, 0.055, 0.222))
            begin = 0.353 if fore == (side > 0) else 0.414
            replant = sin(pi * ramp(t, begin, begin + 0.086))
            foot.z += (0.115 if fore else 0.08) * replant
            foot.y += (0.072 if fore else -0.083) * replant
            if side > 0:
                foot.z += (-0.012 if fore else -0.018) * ramp(t, 0.418, 0.49) * (1 - ramp(t, 0.611, 0.65))
            foot.z += (0.205 if fore else 0.163) * bounce
            foot.x += (0.12 if fore else -0.12) * bounce
            if fore:
                # The front edge slopes down. Load the two front pads against
                # the cloth until the shoulders lift and the hindquarters extend.
                plant = ramp(t, 0.41, 0.505) * (1 - ramp(t, 0.601, 0.655))
                foot.z -= (0.097 if side > 0 else 0.038) * plant
                foot.x -= 0.21 * air
                foot.z += 0.245 * air - 0.16 * ramp(t, 0.74, 0.90)
                foot.x += side * 0.068 * ramp(t, 0.68, 0.85)
            else:
                # Both rear mittens remain anchored until the pelvis drives off the bed.
                foot.x += 0.13 * coil + 0.26 * air
                foot.z += 0.12 * air + (0.192 + 0.054 * side) * ramp(t, 0.74, 0.88)
        if not fore:
            foot.x += 0.27 * push
            foot.z += 0.085 * push * air

        if clip == "leap_up":
            reach = ramp(t, 0.59, 1)
            if fore:
                foot.x += 0.115 * reach
                foot.z += (-0.056 + (0.012 if side > 0 else -0.014)) * reach
            else:
                # Gather the rear feet beneath the flank to clear the cabinet lip.
                gather = sin(pi * ramp(t, 0.16, 0.95))
                foot.x -= 0.20 * reach + 0.28 * gather
                foot.z += 0.051 * reach + 0.23 * gather

        if clip == "land_settle":
            # End effectors inherit the precise touchdown pose. The chest and hips
            # can move independently over each support until the curl releases it.
            if fore:
                planted = 1 - ramp(t, 0.40, 0.75)
                foot.x = joints[paw][0].x + (-0.41 * 0.72 + 0.115) * planted
                foot.z = joints[paw][0].z + (0.06 * 0.72 - 0.056 + (0.012 if side > 0 else -0.014)) * planted
            else:
                touchdown = 0.16 if side < 0 else 0.34
                foot.x = joints[paw][0].x + (0.31 * 0.72 - 0.20) * (1 - ramp(t, 0, touchdown))
                foot.z = joints[paw][0].z + (0.165 * 0.72 + 0.051) * (1 - ramp(t, 0, touchdown))
                # The far sock unloads later. The near sock lands on the higher crown.
                foot.z += (
                    (0.019 if side < 0 else 0.025) * ramp(t, 0.01, touchdown) * (1 - ramp(t, 0.32, 0.55))
                )

        if clip == "startle_and_bolt" and not fore:
            # Extend the hips over fixed rear toes through push-off, then release.
            release = ramp(t, 0.701, 0.788)
            if 0.50 <= t <= 0.788:
                foot.x = mix(joints[paw][0].x, foot.x, release)
                foot.z = mix(joints[paw][0].z + (-0.018 if side > 0 else 0.009), foot.z, release)
        # Stagger the far and near hind feet at a halt so the two supports read separately.
        foot.x += (0.035 if fore else 0.096) * side * (1 - 0.78 * walk) * (1 - fold)
        foot.x += (0.15 if fore else -0.19 - 0.055 * side) * fold
        foot.y += (-0.16 if fore else -0.19) * fold + side * 0.042 * fold
        if fore and side < 0:
            # The near mitten is the pillow under her cheek.
            foot.x -= 0.18 * fold
            foot.y -= 0.045 * fold
        upper_len = (joints[upper][1] - joints[upper][0]).length
        lower_len = (joints[lower][1] - joints[lower][0]).length
        heel_len = 0.0 if fore else (joints["Hock" + suffix][1] - joints["Hock" + suffix][0]).length
        if air:
            reach = foot - shoulder
            limit = (upper_len + lower_len + heel_len) * 0.995
            if reach.length > limit:
                foot = shoulder + reach.normalized() * limit
        if fore:
            hock = foot
            knee = solve_ik(shoulder, foot, upper_len, lower_len, 1, fold)
        else:
            # https://docs.blender.org/manual/en/4.3/addons/rigging/rigify/rig_types/limbs.html#limbs-rear-paw
            # Rigify rear-paw geometry: thigh and metatarsal travel together. Solving a
            # virtual thigh of their combined length preserves the hock through the stride.
            virtual_knee = solve_ik(shoulder, foot, upper_len + heel_len, lower_len, -1)
            thigh = (virtual_knee - shoulder).normalized()
            knee = shoulder + upper_len * thigh
            hock = foot - heel_len * thigh
            # At rest the stifle folds forward and the ankle lies beside the rump.
            # Orient the plane of the leg toward the open flank, away from the midline.
            if fold:
                axis = (foot - shoulder).normalized()
                turn = Matrix.Rotation((0.56 if side < 0 else -0.31) * fold, 3, axis)
                knee = shoulder + turn @ (knee - shoulder)
                hock = foot + turn @ (hock - foot)
        direct(upper, shoulder, knee)
        direct(lower, knee, hock)
        if not fore:
            direct("Hock" + suffix, hock, foot)
        toe = foot + V(
            (
                -0.13,
                -0.018 * fold,
                -0.05
                + 0.048 * fold
                + 0.08 * air
                - 0.08 * push
                + walk * 0.055 * sin(pi * ramp(offset, stance, 1)),
            )
        )
        if fore and clip in ("leap_up", "land_settle"):
            flat = ramp(t, 0.72, 1) if clip == "leap_up" else 1 - ramp(t, 0.40, 0.75)
            toe.z = mix(toe.z, foot.z - 0.05, flat)
        direct(paw, foot, toe)
    base = pose["Hips"] @ tail_base
    sleep_angles = [-1.46, -2.11, -2.71, -3.22, -3.48, -3.66, -3.77]
    for i in range(TAIL_COUNT):
        u = i / (TAIL_COUNT - 1)
        yaw = mix(-0.10 - 0.13 * u + 0.16 * sin(cycle - 2 * u) * walk, sleep_angles[i], fold)
        pitch = mix(
            0.18 + 0.73 * sin(1.95 * u + 0.22) + 0.16 * walk * cos(cycle - 2.8 * u),
            [-0.18, -0.19, -0.11, 0.013, 0.072, 0.14, 0.16][i],
            fold,
        )
        pitch = mix(pitch, 0.11 + 0.1 * sin(4 * u) - 0.30 * u * push, air)
        land_tail = (
            ramp(t, 0.57, 0.98)
            if clip == "leap_up"
            else (1 - ramp(t, 0.18, 0.62) if clip == "land_settle" else 0)
        )
        # The tail counterbalances the approach out over the front of the pad.
        # It settles behind the hips only after the rear feet have taken weight.
        pitch += 0.27 * land_tail * (0.20 + 0.86 * u)
        yaw -= (0.40 + 1.10 * u) * land_tail
        pitch += 0.29 * startle * sin(pi * u) + 0.055 * breathe * fold * u
        whip = (
            sin(TAU * (ramp(t, 0.08, 0.36) - 0.16 * u)) * sin(pi * ramp(t, 0.06, 0.41))
            if clip == "startle_and_bolt"
            else 0.0
        )
        yaw += 0.64 * whip * u
        pitch += 0.35 * whip * u
        if clip == "startle_and_bolt":
            # Sweep the tail out toward the viewer while coiling, then let
            # the wave uncurl from root to tip once her back feet are airborne.
            gather = ramp(t, 0.35, 0.54) * (1 - ramp(t, 0.73 + 0.035 * u, 0.855 + 0.045 * u))
            yaw += (0.63 + 1.45 * u) * gather
            pitch -= 0.42 * gather * u
            # Momentum travels from the pelvis to the tip a few frames later.
            pitch += (
                0.21 * sin(pi * ramp(t, 0.615 + u * 0.047, 0.815 + u * 0.085)) * u
                + 0.20 * ramp(t, 0.78, 0.94) * u
            )
        tip = base + V((cos(yaw) * cos(pitch), sin(yaw) * cos(pitch), sin(pitch))) * sqrt(
            TAIL_LENGTH**2 + 0.019**2
        )
        direct("Tail" + str(i), base, tip)
        if clip == "startle_and_bolt":
            puff = 1 + 0.32 * startle * (1 - 0.55 * u)
            matrix = pose["Tail" + str(i)]
            root, _ = joints["Tail" + str(i)]
            pose["Tail" + str(i)] = (
                matrix
                @ Matrix.Translation(root)
                @ Matrix.Diagonal((1, puff, puff, 1))
                @ Matrix.Translation(-root)
            )
        base = tip
    return pose


CLIP_FRAMES = {
    "walk_in": 24,
    "look_up": 19,
    "crouch": 12,
    "leap_up": 26,
    "land_settle": 34,
    "sleep": 114,
    "startle_and_bolt": 66,
}


def stash(owner, action, clip, length):
    for fc in action.fcurves:
        for key in fc.keyframe_points:
            key.interpolation = "LINEAR"
    track = owner.animation_data.nla_tracks.new()
    track.name = clip
    strip = track.strips.new(clip, 0, action)
    strip.action_frame_start = 0
    strip.action_frame_end = length
    track.mute = True
    owner.animation_data.action = None


def bake_lids(keys):
    keys.animation_data_create()
    for clip, length in CLIP_FRAMES.items():
        action = bpy.data.actions.new(clip + " expression")
        keys.animation_data.action = action
        for frame in range(length + 1):
            t = frame / length
            blink = wide = 0.0
            if clip == "look_up":
                blink = 0.88 * sin(pi * ramp(t, 0.07, 0.32))
            elif clip == "land_settle":
                blink = 0.38 * sin(pi * ramp(t, 0, 0.24)) + ramp(t, 0.69, 0.96)
            elif clip == "sleep":
                blink = 1.0
            elif clip == "startle_and_bolt":
                blink = 1 - ramp(t, 0.002, 0.042)
                wide = ramp(t, 0.012, 0.062) * (1 - 0.87 * ramp(t, 0.49, 0.76))
            for name, value in [("Blink", blink), ("Alert", wide)]:
                key = keys.key_blocks[name]
                key.value = value
                key.keyframe_insert("value", frame=frame)
        stash(keys, action, clip, length)
    for key in keys.key_blocks:
        key.value = 0.0


def bake(rig):
    scene = bpy.context.scene
    scene.render.fps = 30
    rest = {bone.name: bone.matrix_local.copy() for bone in rig.data.bones}
    rig.animation_data_create()
    for clip, length in CLIP_FRAMES.items():
        action = bpy.data.actions.new(clip)
        rig.animation_data.action = action
        prev = {}
        for frame in range(length + 1):
            deformation = animation_pose(clip, frame / length)
            world = {n: deformation[n] @ rest[n] for n in joints}
            for name, parent in parents.items():
                local = (
                    rest[name].inverted() @ world[name]
                    if parent is None
                    else (rest[name].inverted() @ rest[parent] @ world[parent].inverted() @ world[name])
                )
                pos, rot, scale = local.decompose()
                if name in prev:
                    rot.make_compatible(prev[name])
                prev[name] = rot.copy()
                b = rig.pose.bones[name]
                b.rotation_mode = "QUATERNION"
                b.location = pos
                b.rotation_quaternion = rot
                if name.startswith("Tail"):
                    b.scale = scale
                    b.keyframe_insert("scale", frame=frame, group=name)
                b.keyframe_insert("location", frame=frame, group=name)
                b.keyframe_insert("rotation_quaternion", frame=frame, group=name)
        stash(rig, action, clip, length)
    for b in rig.pose.bones:
        b.matrix_basis = Matrix.Identity(4)
    scene.frame_set(0)
