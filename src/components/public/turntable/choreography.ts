import * as THREE from "three";
import { spindle, type buildFurniture } from "./furniture";
import { cushion, floorY, stand } from "./cabinet";
import type { buildCat, buildMotes, CatClip } from "./cat";

export const durations = {
  enter_playing: 3.8,
  enter_idle: 5.2,
  idle_to_playing: 5.8,
  playing_to_idle: 8.35,
  track_change: 4.35,
  playing_settled: 1,
  idle_settled: 1,
};
export type Sequence = keyof typeof durations;
export type Demo = { sequence: Sequence; progress: number };
export function readDemo(search: string): Demo | null {
  const query = new URLSearchParams(search);
  const name = query.get("sceneDemo");
  if (!name || !Object.hasOwn(durations, name)) return null;
  const t = Number(query.get("t") ?? 1);
  return { sequence: name as Sequence, progress: Number.isFinite(t) ? THREE.MathUtils.clamp(t, 0, 1) : 1 };
}

type Model = ReturnType<typeof buildFurniture> &
  ReturnType<typeof buildCat> & {
    notes: ReturnType<typeof buildMotes>;
    dreams: ReturnType<typeof buildMotes>;
  };
const mix = THREE.MathUtils.lerp;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const interval = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const ease = (x: number) => x * x * (3 - 2 * x);
const ramp = (t: number, a: number, b: number) => ease(interval(t, a, b));
const arc = (x: number) => Math.sin(x * Math.PI);

/** Slide in the jacket's plane, tilt at fixed altitude, then lower along the physical bore. */
function placeAlbum(m: Model, t: number, seatFirst: boolean, stowing: boolean) {
  const fly = ramp(t, 0.071, 0.224);
  const cross = ramp(t, 0.121, 0.224);
  const extract = ramp(t, 0.27, seatFirst || stowing ? 0.407 : 0.44);
  const align = ramp(t, 0.455, 0.59);
  const flatten = ramp(t, 0.51, 0.64);
  const lower = ramp(t, 0.655, 0.75);
  const seat = seatFirst || stowing ? ramp(t, 0.212, 0.26) : ramp(t, 0.615, 0.715);
  const settle = arc(interval(t, 0.75, 0.786));
  const jacketBounce = seatFirst ? arc(interval(t, 0.255, 0.28)) : arc(interval(t, 0.715, 0.76));
  const hover = 2.42;
  // The jacket pockets behind the solid back panel. The backrest clears its lower
  // corners before it tips forward into the groove; pickup traverses the same path.
  const rise = ramp(t, 0.008, 0.125);
  m.sleeve.visible = t > 0;
  m.sleeve.position.set(
    mix(0.63, stand.x, fly) + 0.043 * arc(extract),
    mix(-4.02, hover, rise) + 0.34 * arc(cross) - (hover - stand.y) * seat + (stowing ? 0 : 0.021 * jacketBounce),
    mix(-3.37, stand.z - 0.145, cross),
  );
  m.sleeve.rotation.set(-0.14 - 0.5 * (1 - cross), 0.08 * (1 - fly), -0.13 * (1 - fly) + 0.013 * arc(extract));
  m.record.visible = extract > 0.001;
  m.record.position
    .set(-2.57 * extract, 0, 0)
    .applyQuaternion(m.sleeve.quaternion)
    .add(m.sleeve.position);
  // Clear the jacket and gain altitude before passing between the platter and the cat.
  const lift = seatFirst || stowing ? ramp(t, 0.407, 0.449) : 0;
  const present = seatFirst ? ramp(t, 0.449, 0.492) : 0;
  const delivery = seatFirst ? ramp(t, 0.497, 0.63) : align;
  m.record.position.x = mix(m.record.position.x - (seatFirst ? 0.98 : 0) * lift, spindle.x, delivery);
  m.record.position.z = mix(m.record.position.z + 3.65 * present, spindle.z, delivery);
  m.record.position.y = mix(m.record.position.y + (hover - stand.y) * lift, hover, align) + 0.13 * arc(align);
  m.record.position.y = mix(m.record.position.y, spindle.y, lower) + 0.032 * settle;
  const tilt = seatFirst ? ramp(t, 0.5, 0.637) : flatten;
  m.record.rotation.set(mix(m.sleeve.rotation.x, -Math.PI / 2, tilt), 0, m.sleeve.rotation.z * (1 - tilt));
  m.contact.visible = lower > 0.001;
  m.contact.scale.setScalar(mix(1.21, 1, lower));
  m.contactInk.opacity = 0.69 * lower * lower;
  m.arm.rotation.order = "YXZ";
  m.arm.rotation.y = -0.835 * ramp(t, 0.84, 0.934);
  m.arm.rotation.x = -0.22 * ramp(t, 0.785, 0.837) * (1 - ramp(t, 0.935, 0.977));
  const speed = ramp(t, 0.94, 1);
  m.led.emissive.setRGB(speed * 1.65, speed * 0.49, speed * 0.07);
  return speed;
}

const earPosition = new THREE.Vector3();
const catSize = 1.1;
const stride = 1.52 * catSize; // Root stride matches the in-place walk authored in Blender.

function placeCat(m: Model, t: number, time: number, leaving: boolean) {
  const p = leaving ? 1 - t : t;
  let clip: CatClip, phase: number;
  let dreams = 0,
    pop = 0;
  m.cat.visible = leaving ? p < 0.998 : p > 0.001;
  m.floorShade.visible = false;
  m.pressCushion(0, 0, 0);
  if (!m.cat.visible) {
    m.alert.visible = false;
    m.groundPaws(false, floorY);
    return 0;
  }
  m.cat.scale.setScalar(catSize);
  if (leaving) {
    const flight = interval(p, 0.701, 1);
    const bounce = interval(p, 0.051, 0.217);
    const spring = 4 * bounce * (1 - bounce);
    const land = arc(interval(p, 0.217, 0.325));
    const turn = ramp(p, 0.365, 0.493);
    const crouch = ramp(p, 0.472, 0.557) * (1 - ramp(p, 0.638, 0.709));
    const restWeight = 1 - ramp(p, 0.039, 0.105);
    const padLoad = 0.145 * land + 0.128 * crouch + 0.05 * ramp(p, 0.24, 0.31) * (1 - ramp(p, 0.661, 0.701));
    // One impulse from the hind paws. The horizontal velocity stays constant
    // after toe-off; gravity alone curves the jump. Finish turning on the pillow.
    const travelX = 18.2,
      travelZ = 3;
    const heading = Math.atan2(travelZ, -travelX);
    m.cat.position.set(
      cushion.x + 0.61 * turn + travelX * flight,
      cushion.y + 0.42 * spring + 11.4 * flight - 12.1 * flight * flight - 0.425 * padLoad - 0.052 * restWeight,
      cushion.z + 0.43 * turn + travelZ * flight,
    );
    const pitch = -0.43 * ramp(flight, 0, 0.14) + 0.95 * ramp(flight, 0.22, 0.85);
    m.cat.rotation.set(0, mix(0.56, heading, turn) + 0.25 * spring, pitch, "YXZ");
    clip = p === 0 ? "sleep" : "startle_and_bolt";
    phase = p === 0 ? (time % 3.8) / 3.8 : p;
    dreams = 1 - ramp(p, 0, 0.05);
    pop = ramp(p, 0.06, 0.11) * (1 - ramp(p, 0.23, 0.325));
    const shade = 0.82 * (1 - ramp(p, 0.045, 0.09)) + 0.68 * ramp(p, 0.173, 0.219) * (1 - ramp(p, 0.701, 0.755));
    m.pressCushion(padLoad, restWeight, shade);
  } else {
    const walkEnd = 0.423,
      lookEnd = 0.52,
      crouchEnd = 0.595,
      touch = 0.785;
    const clock = interval(p, 0, walkEnd);
    const brake = 0.15;
    const walk =
      clock < brake
        ? (clock * clock) / (2 * brake * (1 - brake))
        : clock > 1 - brake
          ? 1 - (1 - clock) ** 2 / (2 * brake * (1 - brake))
          : (clock - brake / 2) / (1 - brake);
    const flight = interval(p, crouchEnd, touch);
    // Front-load the rise so the gathered hocks clear the front silhouette
    // before the paws travel back over the cushion.
    const ascent = flight + 0.46 * flight * (1 - flight);
    const height = 4 * ascent * (1 - ascent);
    const landing = interval(p, touch, 0.985);
    const compression = 0.069 * arc(interval(landing, 0, 0.36)) + 0.041 * arc(interval(landing, 0.22, 0.58));
    // Carry the landing toward the front of the cushion. Both forepaws stay
    // planted through the delayed hind contacts, then she turns to fold them in.
    const approach = ramp(flight, 0.46, 1) * (1 - ramp(p, 0.865, 0.985));
    const walkYaw = 0.33;
    const remainingWalk = 5 * stride * (1 - walk);
    const floorX = 3.27 + remainingWalk * Math.cos(walkYaw);
    const floorZ = 3.25 - remainingWalk * Math.sin(walkYaw);
    m.cat.position.set(
      mix(floorX, cushion.x, ease(flight)) - 0.16 * arc(flight) ** 2 - 0.14 * approach,
      mix(floorY, cushion.y, ascent) + 3.54 * height - 0.84 * compression,
      mix(floorZ, cushion.z, ramp(flight, 0.51, 1)) + 0.66 * arc(flight) ** 2 + 0.17 * approach,
    );
    const restWeight = ramp(landing, 0.3, 0.93);
    m.cat.position.y -= 0.052 * restWeight;
    m.pressCushion(
      compression,
      restWeight,
      0.17 * ramp(flight, 0.5, 0.83) + 0.21 * ramp(p, touch - 0.024, touch + 0.012) + 0.5 * restWeight,
      compression / 0.069,
    );
    // Finish turning before the first paw touches. Keep that support fixed through the landing.
    const yaw =
      mix(walkYaw, -0.51, ramp(flight, 0, 0.38)) + 0.41 * ramp(flight, 0.58, 1) + 0.66 * ramp(p, 0.865, 0.985);
    m.cat.rotation.set(0, yaw, (-0.39 + 0.76 * flight) * height, "YXZ");
    if (p < walkEnd) {
      clip = "walk_in";
      phase = (walk * 5) % 1;
    } else if (p < lookEnd) {
      clip = "look_up";
      phase = interval(p, walkEnd, lookEnd);
    } else if (p < crouchEnd) {
      clip = "crouch";
      phase = interval(p, lookEnd, crouchEnd);
    } else if (p < touch) {
      clip = "leap_up";
      phase = flight;
    } else if (p < 0.985) {
      clip = "land_settle";
      phase = interval(p, touch, 0.985);
    } else {
      clip = "sleep";
      phase = (time % 3.8) / 3.8;
    }
    dreams = ramp(p, 0.943, 1);
    m.floorShade.visible = flight < 0.5;
    m.floorShade.position.set(m.cat.position.x, floorY + 0.011, m.cat.position.z);
    m.floorShade.scale.set(1 + 0.58 * flight, 1 + 0.58 * flight, 1);
    m.floorShade.material.opacity = 0.61 * (1 - ramp(flight, 0, 0.5));
  }
  m.sample(clip, phase);
  if (leaving) m.lookAtRecord(m.record, ramp(p, 0.006, 0.062) * (1 - ramp(p, 0.36, 0.454)));
  m.groundPaws(m.floorShade.visible, floorY);
  m.alert.visible = pop > 0.002;
  if (m.alert.visible) {
    m.head.getWorldPosition(earPosition);
    m.cat.parent!.worldToLocal(earPosition);
    m.alert.position.copy(earPosition);
    m.alert.position.y += 1.3;
    m.alert.position.x -= 0.18;
    m.alert.scale.setScalar(0.65 * (0.78 + 0.38 * pop));
    m.alert.material.opacity = pop;
  }
  return dreams;
}

function floatSymbols(sprites: THREE.Sprite[], origin: THREE.Vector3, amount: number, time: number, direction: number) {
  for (const [i, sprite] of sprites.entries()) {
    const phase = (time * 0.43 + i / sprites.length) % 1;
    sprite.visible = amount > 0.003;
    sprite.material.opacity = amount * 0.88 * arc(phase);
    sprite.material.rotation = direction * (-0.15 + phase * 0.32);
    sprite.position.set(
      origin.x + direction * (0.15 + phase * 0.54) + 0.07 * Math.sin(phase * 5),
      origin.y + 0.18 + phase * 0.87,
      origin.z,
    );
    sprite.scale.setScalar((direction > 0 ? 0.41 : 0.29) + phase * 0.14);
  }
}

const dreamOrigin = new THREE.Vector3(cushion.x - 0.94, 1.78, cushion.z + 0.64);
const noteOrigin = new THREE.Vector3(spindle.x + 1.2, 1.06, spindle.z + 0.25);

function timeline(sequence: Sequence, t: number) {
  let album = 0,
    cat = 0;
  switch (sequence) {
    case "enter_playing":
      album = t;
      break;
    case "enter_idle":
      cat = t;
      break;
    case "idle_to_playing":
      cat = 1 - interval(t, 0.405, 0.779);
      // Show the black disc first. Its ascent pauses for the cat’s double take.
      album = 0.492 * ramp(t, 0, 0.409) + 0.508 * interval(t, 0.737, 1);
      break;
    case "playing_to_idle": {
      const stowed = 1 - durations.enter_idle / durations.playing_to_idle;
      album = 1 - interval(t, 0, stowed);
      cat = interval(t, stowed, 1);
      break;
    }
    case "track_change":
      album = t < 0.47 ? 1 - interval(t, 0, 0.47) : interval(t, 0.47, 1);
      break;
    case "playing_settled":
      album = 1;
      break;
    case "idle_settled":
      cat = 1;
      break;
  }
  return { album, cat };
}

/** Integrate the same ramp used by live playback for arbitrary frozen review frames. */
export function demoSpin(sequence: Sequence, progress: number) {
  let turns = 0;
  for (let i = 0; i < 96; i++) {
    const { album } = timeline(sequence, (progress * (i + 0.5)) / 96);
    turns += ramp(album, 0.94, 1);
  }
  return ((3.49 * turns) / 96) * progress * durations[sequence];
}

export function pose(model: Model, sequence: Sequence, t: number, time: number) {
  const { album, cat } = timeline(sequence, t);
  const stowing = sequence === "playing_to_idle" || (sequence === "track_change" && t < 0.47);
  const speed = placeAlbum(model, album, sequence === "idle_to_playing", stowing);
  const startled = sequence === "idle_to_playing";
  const hover = startled ? ramp(t, 0.39, 0.44) * (1 - ramp(t, 0.7, 0.76)) : 0;
  const shimmer = 0.5 + 0.5 * Math.sin(time * 4.6);
  model.record.position.y += (0.87 + 0.105 * shimmer) * hover;
  model.record.rotation.y += 0.07 * Math.sin(time * 2.3) * hover;
  model.glint.visible = hover > 0;
  model.glint.rotation.z = -0.24 + 0.34 * shimmer;
  model.glint.material.opacity = (0.1 + 0.46 * shimmer) * hover;
  const sleep = placeCat(model, cat, time, startled);
  model.shadePaws(model.cat.visible ? model.pawPositions : []);
  floatSymbols(model.notes, noteOrigin, speed, time, 1);
  floatSymbols(model.dreams, dreamOrigin, sleep, time, -1);
  return speed;
}
