import * as THREE from "three";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { group, texture } from "./shapes";

export async function loadTabby(signal: AbortSignal) {
  const response = await fetch("/models/tabby-cat.glb?v=2", { signal });
  if (!response.ok) throw new Error("Could not load tabby model");
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  return loader.parseAsync(await response.arrayBuffer(), "");
}

export type CatClip = "walk_in" | "look_up" | "crouch" | "leap_up" | "land_settle" | "sleep" | "startle_and_bolt";

export function buildCat(scene: THREE.Object3D, asset: GLTF) {
  const cat = group(scene);
  cat.add(asset.scene);
  const mixer = new THREE.AnimationMixer(asset.scene);
  const clips = new Map(asset.animations.map((clip) => [clip.name, mixer.clipAction(clip)]));
  asset.scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    obj.castShadow = true;
    obj.receiveShadow = true;
    if (obj instanceof THREE.SkinnedMesh) obj.frustumCulled = false;
  });
  const head = asset.scene.getObjectByName("Head")!;
  const eye = asset.scene.getObjectByName("EyeLine");
  const forward = asset.scene.getObjectByName("EyeForward");
  const baked = new THREE.Quaternion();
  const delta = new THREE.Quaternion();
  const origin = new THREE.Vector3(),
    direction = new THREE.Vector3(),
    goal = new THREE.Vector3();
  let aimed = false;
  function lookAtRecord(record: THREE.Object3D, weight: number) {
    if (!eye || !forward || weight <= 0) return;
    baked.copy(head.quaternion);
    // Work in the neck frame. Iterate because pitching the skull also moves the eye origins.
    for (let i = 0; i < 3; i++) {
      head.parent!.worldToLocal(eye.getWorldPosition(origin));
      head.parent!.worldToLocal(forward.getWorldPosition(direction)).sub(origin).normalize();
      head.parent!.worldToLocal(record.getWorldPosition(goal)).sub(origin).normalize();
      head.quaternion.premultiply(delta.setFromUnitVectors(direction, goal));
    }
    head.quaternion.slerp(baked, 1 - weight);
    aimed = true;
  }
  let current: THREE.AnimationAction | undefined;
  function sample(clip: CatClip, t: number) {
    if (aimed) {
      head.quaternion.copy(baked);
      aimed = false;
    }
    const action = clips.get(clip)!;
    if (current !== action) {
      current?.stop();
      action.reset().setLoop(THREE.LoopOnce, 1).play();
      action.paused = true;
      current = action;
    }
    action.time = t * action.getClip().duration;
    mixer.update(0);
  }
  const alert = new THREE.Sprite(
    new THREE.SpriteMaterial({
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      map: texture(80, 96, (c) => {
        c.font = "bold 85px sans-serif";
        c.textAlign = "center";
        c.lineWidth = 10;
        c.lineJoin = "round";
        c.strokeStyle = "#fff3cc";
        c.strokeText("!", 39, 78);
        c.fillStyle = "#e35b31";
        c.fillText("!", 39, 78);
      }),
    }),
  );
  const floorShade = new THREE.Mesh(
    new THREE.PlaneGeometry(2.3, 1.24),
    new THREE.MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      map: texture(96, 96, (c) => {
        const g = c.createRadialGradient(48, 48, 0, 48, 48, 48);
        g.addColorStop(0, "#39302cb0");
        g.addColorStop(0.53, "#39302c78");
        g.addColorStop(1, "#39302c00");
        c.fillStyle = g;
        c.fillRect(0, 0, 96, 96);
      }),
    }),
  );
  floorShade.rotation.x = -Math.PI / 2;
  scene.add(alert, floorShade);
  const feet = group(scene);
  const pawShadows = ["PawFL", "PawFR", "PawHL", "PawHR"].map((name) => {
    const patch = new THREE.Mesh(floorShade.geometry, floorShade.material.clone());
    patch.rotation.x = -Math.PI / 2;
    feet.add(patch);
    return { bone: asset.scene.getObjectByName(name)!, patch };
  });
  const pawPositions = pawShadows.map(() => new THREE.Vector3());
  function groundPaws(onFloor: boolean, floor: number) {
    feet.visible = onFloor;
    if (!cat.visible) return;
    for (const [i, { bone, patch }] of pawShadows.entries()) {
      const sole = pawPositions[i];
      scene.worldToLocal(bone.getWorldPosition(sole));
      sole.x -= 0.076 * Math.cos(cat.rotation.y);
      sole.y -= 0.13 * cat.scale.y;
      sole.z += 0.076 * Math.sin(cat.rotation.y);
      if (!onFloor) continue;
      const lift = Math.max(0, sole.y - floor);
      patch.position.set(sole.x, floor + 0.016, sole.z);
      patch.scale.set(0.145 + 0.16 * lift, 0.17 + 0.14 * lift, 1);
      patch.material.opacity = 0.82 * Math.max(0, 1 - lift / 0.25) ** 2;
    }
  }
  return { cat, head, sample, lookAtRecord, alert, floorShade, groundPaws, pawPositions, mixer };
}

export function buildMotes(scene: THREE.Object3D, sleeping: boolean) {
  const symbol = texture(96, 96, (c) => {
    c.lineCap = "round";
    c.lineJoin = "round";
    c.strokeStyle = "#fff4d7";
    c.lineWidth = 18;
    c.beginPath();
    if (sleeping) {
      c.moveTo(26, 29);
      c.lineTo(69, 29);
      c.lineTo(29, 68);
      c.lineTo(72, 68);
    } else {
      c.moveTo(53, 65);
      c.lineTo(53, 23);
      c.quadraticCurveTo(75, 29, 71, 42);
    }
    c.stroke();
    c.lineWidth = 10;
    c.strokeStyle = sleeping ? "#a3c4b9" : "#975432";
    c.stroke();
    if (!sleeping) {
      c.fillStyle = "#fff4d7";
      c.beginPath();
      c.ellipse(43, 65, 19, 14, -0.4, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = "#975432";
      c.beginPath();
      c.ellipse(43, 65, 14, 9, -0.4, 0, Math.PI * 2);
      c.fill();
    }
  });
  return Array.from({ length: 3 }, () => {
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: symbol, transparent: true, depthWrite: false, toneMapped: false }),
    );
    scene.add(sprite);
    return sprite;
  });
}
