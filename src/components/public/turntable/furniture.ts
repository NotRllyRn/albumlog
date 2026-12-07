import * as THREE from "three";
import { batch, blob, box, disc, group, line, mesh, paint, ring, texture, turned } from "./shapes";
import { landscape, pressing } from "./prints";
import { cabinet, cushion, displayStand } from "./cabinet";

export const spindle = { x: -2.41, y: 0.846, z: 0.49 };
export const recordBore = 0.067;

export function buildFurniture(scene: THREE.Object3D) {
  const fixed = group(scene);
  const cubbyLiner = cabinet(fixed);
  displayStand(fixed);
  const ink = paint("#282a2e"),
    rubber = paint("#29292c", 0.97);
  const nickel = paint("#c6c8c5", 0.29, 0.46);
  const black = paint("#323439", 0.81),
    graphite = paint("#424449", 0.79);
  const ivory = paint("#ede3ce", 0.86),
    biscuit = paint("#c7a984", 0.9);
  const pad = group(scene, [cushion.x, 0, cushion.z]);
  pad.scale.set(1.015, 0.95, 1.035);
  const felt = new THREE.MeshLambertMaterial({ color: "#fff4df" });
  felt.map = texture(256, 192, (c) => {
    c.fillStyle = "#819da0";
    c.fillRect(0, 0, 256, 192);
    for (let i = 0; i < 256; i += 38) {
      c.fillStyle = "#dae0c94a";
      c.fillRect(i, 0, 13, 192);
      c.fillRect(0, i, 256, 13);
      c.fillStyle = "#45686c38";
      c.fillRect(i + 18, 0, 2, 192);
      c.fillRect(0, i + 18, 256, 2);
    }
    for (let y = 0; y < 192; y += 3)
      for (let x = y % 2; x < 256; x += 4) {
        c.fillStyle = (x + y) % 3 ? "#f3f0da35" : "#505f5c22";
        c.fillRect(x, y, 2, 1);
      }
  });
  // A soft gusset, piped seam and little running stitches survive downsampling on phones.
  const cord = paint("#b9c8ad", 1);
  const bed = blob(pad, [1.18, 0.242, 0.72], felt, [0, 0.212, 0]);
  const vertices = bed.geometry.getAttribute("position"),
    uv = bed.geometry.getAttribute("uv");
  const rounded = (v: number) => Math.sign(v) * Math.pow(Math.abs(v), 0.66);
  for (let i = 0; i < vertices.count; i++) {
    const x = rounded(vertices.getX(i)),
      z = rounded(vertices.getZ(i)),
      y = vertices.getY(i);
    const pipingGroove = 1 - 0.022 * Math.exp(-100 * y * y);
    vertices.setXYZ(i, x * pipingGroove, rounded(y), z * pipingGroove);
    uv.setXY(i, 0.5 + x * 0.5, 0.5 + z * 0.5);
  }
  bed.geometry.computeVertexNormals();
  const dent = vertices.clone();
  const landingDent = vertices.clone();
  for (let i = 0; i < dent.count; i++) {
    const x = dent.getX(i),
      y = dent.getY(i),
      z = dent.getZ(i);
    // Only the upper cloth yields, deepest under the hip and shallow under the sternum.
    const pressure = Math.exp(-5.2 * (x - 0.44) ** 2 - 3.3 * (z + 0.18) ** 2);
    const crown = Math.max(0, y) ** 2;
    dent.setY(i, y - 0.36 * crown * pressure);
    const shoulderLoad = Math.exp(-3.7 * (x + 0.5) ** 2 - 2.8 * (z - 0.43) ** 2);
    landingDent.setY(i, y - 0.21 * crown * shoulderLoad);
  }
  bed.geometry.morphAttributes.position = [dent, landingDent];
  bed.updateMorphTargets();
  // Evaluate each sole's contact on the actual deformed cloth. The shadows stay
  // attached to its rounded surface as the forefeet and hind feet arrive in turn.
  const soles = Array.from({ length: 4 }, () => new THREE.Vector3(0, 100, 0));
  felt.onBeforeCompile = (shader) => {
    shader.uniforms.soles = { value: soles };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 clothPoint;")
      .replace("#include <project_vertex>", "clothPoint = transformed;\n#include <project_vertex>");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 clothPoint;\nuniform vec3 soles[4];")
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        float shade = 0.0;
        for (int i = 0; i < 4; i++) {
          vec3 offset = soles[i] - clothPoint;
          vec2 footprint = offset.xz * vec2(7.5, 6.2);
          float contact = 1.0 - smoothstep(0.05, 0.76, abs(offset.y));
          shade = max(shade, contact * exp(-dot(footprint, footprint)));
        }
        diffuseColor.rgb *= 1.0 - 0.53 * shade;`,
      );
  };
  function shadePaws(positions: readonly THREE.Vector3[]) {
    for (let i = 0; i < soles.length; i++) {
      if (positions[i]) {
        soles[i].copy(positions[i]).sub(pad.position).divide(pad.scale).sub(bed.position).divide(bed.scale);
      } else {
        soles[i].set(0, 100, 0);
      }
    }
  }
  // Contact darkening follows the curved cloth all the way around the resting flank.
  const clothShadow = new THREE.MeshBasicMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    map: texture(256, 256, (c) => {
      c.translate(124, 126);
      c.rotate(-0.63);
      c.scale(104, 74);
      const shadow = c.createRadialGradient(0, 0, 0.08, 0, 0, 1);
      shadow.addColorStop(0, "#3c3026ae");
      shadow.addColorStop(0.49, "#3e352d9c");
      shadow.addColorStop(0.77, "#44392e4c");
      shadow.addColorStop(1, "#4c433700");
      c.fillStyle = shadow;
      c.fillRect(-1, -1, 2, 2);
    }),
  });
  const paddedShadow = new THREE.Mesh(bed.geometry, clothShadow);
  paddedShadow.position.copy(bed.position);
  paddedShadow.position.y += 0.0015;
  paddedShadow.scale.copy(bed.scale);
  const seamPath = Array.from({ length: 65 }, (_, i) => {
    const a = (2 * Math.PI * i) / 64;
    return [1.168 * rounded(Math.cos(a)), 0.212, 0.713 * rounded(Math.sin(a))] as [number, number, number];
  });
  const stitching = group(pad);
  line(stitching, seamPath, 0.014, cord);
  for (let i = 0; i < 28; i++) {
    const a = (i * Math.PI) / 14,
      b = a + 0.052;
    line(
      stitching,
      [
        [1.15 * rounded(Math.cos(a)), 0.276, 0.704 * rounded(Math.sin(a))],
        [1.15 * rounded(Math.cos(b)), 0.276, 0.704 * rounded(Math.sin(b))],
      ],
      0.008,
      cord,
    );
  }

  const deck = group(fixed, [spindle.x + 0.42, 0, spindle.z + 0.02]);
  deck.scale.set(0.89, 1, 0.9);
  for (const x of [-1.8, 1.8])
    for (const z of [-1.16, 1.18]) {
      disc(deck, 0.218, 0.205, rubber, [x, 0.111, z]);
      disc(deck, 0.213, 0.055, nickel, [x, 0.198, z]);
    }
  box(deck, [4.35, 0.4, 2.87], 0.135, black, [0, 0.407, 0]);
  box(deck, [4.3, 0.12, 2.84], 0.055, graphite, [0, 0.641, 0]);
  // The upper panel has a narrow polished chamfer along its lamp-facing edge.
  const edgeFinish = paint("#48494c", 0.38, 0.35);
  line(
    deck,
    [
      [-2.09, 0.697, 0.4],
      [-2.09, 0.697, -1.21],
      [-2.075, 0.697, -1.32],
      [-1.99, 0.697, -1.36],
      [-1.86, 0.697, -1.36],
      [1.81, 0.697, -1.36],
    ],
    0.017,
    edgeFinish,
  );
  for (const x of [-1.68, 1.45]) {
    box(deck, [0.38, 0.15, 0.23], 0.046, black, [x, 0.73, -1.29]);
    const pin = disc(deck, 0.064, 0.35, nickel, [x, 0.78, -1.28]);
    pin.rotation.z = Math.PI / 2;
  }
  const start = box(deck, [0.36, 0.084, 0.23], 0.033, nickel, [-1.88, 0.738, 1.15]);
  start.rotation.y = -0.04;
  disc(deck, 0.105, 0.13, black, [-1.89, 0.767, 0.72]);
  disc(deck, 0.074, 0.031, nickel, [-1.89, 0.842, 0.72]);
  box(deck, [0.3, 0.055, 1.12], 0.026, black, [1.79, 0.73, 0.38]);
  box(deck, [0.04, 0.015, 0.98], 0.007, rubber, [1.79, 0.762, 0.38]);
  for (let i = 0; i < 9; i++)
    box(deck, [i % 2 ? 0.046 : 0.085, 0.008, 0.012], 0.003, nickel, [1.55, 0.71, -0.04 + i * 0.1]);
  box(deck, [0.37, 0.112, 0.175], 0.047, nickel, [1.79, 0.805, 0.4]);
  box(deck, [0.25, 0.012, 0.023], 0.005, ink, [1.79, 0.864, 0.4]);
  for (const x of [-1.42, -1.18]) box(deck, [0.18, 0.047, 0.11], 0.022, black, [x, 0.73, 1.28]);
  const legends = new THREE.MeshBasicMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    map: texture(384, 80, (c) => {
      c.fillStyle = "#dfded4";
      c.font = "600 36px sans-serif";
      c.fillText("AT–LP120X", 4, 39);
      c.font = "16px sans-serif";
      c.fillText("DIRECT DRIVE   /   STEREO", 6, 69);
    }),
  });
  const legend = mesh(deck, new THREE.PlaneGeometry(1.11, 0.22), legends, [0.8, 0.708, 1.18]);
  legend.rotation.x = -Math.PI / 2;
  const led = paint("#86533c", 0.45);
  box(deck, [0.84, 0.14, 0.037], 0.018, ink, [1.38, 0.406, 1.43]);
  for (let i = 0; i < 5; i++) box(deck, [0.104, 0.052, 0.031], 0.013, led, [1.1 + i * 0.139, 0.408, 1.448]);
  disc(fixed, 1.31, 0.055, nickel, [spindle.x, 0.713, spindle.z]);
  const platter = group(scene, [spindle.x, 0.755, spindle.z]);
  disc(platter, 1.28, 0.094, nickel);
  disc(platter, 1.238, 0.04, rubber, [0, 0.043, 0]);
  for (let i = 0; i < 72; i++) {
    const angle = (i * Math.PI) / 36;
    const dot = mesh(platter, new THREE.PlaneGeometry(0.042, 0.023), ink, [
      1.281 * Math.sin(angle),
      0,
      1.281 * Math.cos(angle),
    ]);
    dot.rotation.y = angle;
  }
  for (const r of [0.38, 0.69, 1.01, 1.18]) ring(fixed, r, 0.008, ink, [spindle.x, 0.818, spindle.z]);
  blob(fixed, [0.046, 0.1, 0.046], nickel, [spindle.x, 0.856, spindle.z]);

  const pivot: [number, number, number] = [spindle.x + 1.77, 0.971, spindle.z - 0.91];
  disc(fixed, 0.245, 0.16, rubber, [pivot[0], 0.78, pivot[2]]);
  disc(fixed, 0.175, 0.15, nickel, [pivot[0], 0.913, pivot[2]]);
  const arm = group(scene, pivot),
    swivel = group(arm);
  const weight = disc(swivel, 0.154, 0.33, black, [0, 0.07, -0.28]);
  weight.rotation.x = Math.PI / 2;
  const weightRing = disc(swivel, 0.15, 0.042, nickel, [0, 0.07, -0.405]);
  weightRing.rotation.x = Math.PI / 2;
  line(
    swivel,
    [
      [0, 0.075, -0.21],
      [0, 0.075, 0.21],
      [0.089, 0.07, 0.47],
      [0.093, 0.061, 0.71],
      [-0.07, 0.043, 0.92],
      [-0.156, 0.022, 1.12],
      [-0.3, 0.01, 1.34],
    ],
    0.048,
    nickel,
  );
  blob(swivel, [0.103, 0.072, 0.104], graphite, [0, 0.079, 0]);
  const headshell = box(swivel, [0.19, 0.1, 0.33], 0.04, black, [-0.3, 0.003, 1.32]);
  headshell.rotation.y = -0.45;
  const tip = box(swivel, [0.141, 0.067, 0.151], 0.022, paint("#91bd64"), [-0.35, -0.063, 1.39]);
  tip.rotation.y = -0.45;
  blob(swivel, [0.016, 0.026, 0.017], nickel, [-0.36, -0.078, 1.42]);
  box(fixed, [0.22, 0.25, 0.115], 0.045, black, [pivot[0] + 0.085, 0.83, pivot[2] + 0.67]);

  const contactInk = new THREE.MeshBasicMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    map: texture(128, 128, (c) => {
      const g = c.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, "#07080bd9");
      g.addColorStop(0.75, "#07080bb3");
      g.addColorStop(1, "#07080b00");
      c.fillStyle = g;
      c.fillRect(0, 0, 128, 128);
    }),
  });
  const contact = mesh(scene, new THREE.PlaneGeometry(2.52, 2.52), contactInk, [spindle.x, 0.829, spindle.z]);
  contact.castShadow = contact.receiveShadow = false;
  contact.rotation.x = -Math.PI / 2;
  const sleeve = group(scene);
  const paper = paint("#e6cba8", 0.86);
  box(sleeve, [2.57, 2.57, 0.042], 0.018, paper, [0, 0, -0.068]);
  box(sleeve, [2.57, 2.57, 0.042], 0.018, paper, [0, 0, 0.068]);
  box(sleeve, [0.055, 2.55, 0.15], 0.023, biscuit, [1.26, 0, 0]);
  for (const y of [-1.267, 1.267]) box(sleeve, [2.55, 0.036, 0.15], 0.015, paper, [0, y, 0]);
  const fallbackCover = landscape();
  const jacket = paint("#fffaf1", 0.87);
  jacket.map = fallbackCover;
  const jacketArt = mesh(sleeve, new THREE.PlaneGeometry(2.525, 2.525), jacket, [0, 0, 0.091]);
  jacketArt.castShadow = false;

  // Disc is modelled upright in the sleeve, face toward +Z. The mount rotates it onto the mat.
  const record = group(scene);
  const edge = turned(
    record,
    [
      [recordBore, -0.019],
      [1.202, -0.019],
      [1.215, -0.011],
      [1.215, 0.01],
      [1.203, 0.019],
      [recordBore, 0.019],
      [recordBore, -0.019],
    ],
    ink,
  );
  edge.rotation.x = Math.PI / 2;
  const grooves = paint("#f1eff2", 0.36, 0.13);
  grooves.map = pressing();
  // A real bore through every layer lets the horizontal disc settle over the pin.
  function face(radius: number) {
    const geo = new THREE.RingGeometry(recordBore, radius, 96),
      positions = geo.attributes.position,
      uv = geo.attributes.uv;
    for (let i = 0; i < positions.count; i++)
      uv.setXY(i, 0.5 + positions.getX(i) / (2 * radius), 0.5 + positions.getY(i) / (2 * radius));
    return geo;
  }
  mesh(record, face(1.204), grooves, [0, 0, 0.021]);
  const glint = new THREE.Mesh(
    new THREE.RingGeometry(1.168, 1.184, 36, 1, 0.76, 0.66),
    new THREE.MeshBasicMaterial({ color: "#e2dfd0", transparent: true, depthWrite: false }),
  );
  glint.position.z = 0.023;
  record.add(glint);
  const label = paint("#fff9e9", 0.8);
  label.map = fallbackCover;
  const labelSpin = group(record);
  mesh(labelSpin, face(0.378), ivory, [0, 0, 0.024]);
  mesh(labelSpin, face(0.351), label, [0, 0, 0.027]);
  // Full-round furnishings and studio pieces cast onto each other as well as the floor.
  batch(stitching);
  pad.add(paddedShadow);
  batch(fixed);
  batch(swivel);
  batch(platter);
  batch(sleeve);
  function pressCushion(impact: number, rest: number, shade: number, landing = 0) {
    // The fill spreads into the piping as the face bows beneath her weight.
    pad.scale.set(
      1.015 + 0.019 * landing + 0.014 * rest,
      0.95 - impact - 0.11 * rest,
      0.97 + 0.018 * landing + 0.014 * rest,
    );
    bed.morphTargetInfluences![0] = paddedShadow.morphTargetInfluences![0] = rest;
    bed.morphTargetInfluences![1] = paddedShadow.morphTargetInfluences![1] = landing;
    clothShadow.opacity = shade;
  }
  return {
    pad,
    pressCushion,
    shadePaws,
    cubbyLiner,
    edgeFinish,
    nickel,
    contact,
    contactInk,
    sleeve,
    record,
    glint,
    labelSpin,
    platter,
    arm,
    led,
    jacket,
    label,
    fallbackCover,
  };
}
