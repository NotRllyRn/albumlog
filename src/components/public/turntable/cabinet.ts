import * as THREE from "three";
import { blob, box, group, mesh, paint, texture, turned } from "./shapes";
import { oakGrain } from "./prints";

// The front photograph measures 430 px across the deck, 335 px from deck to foot.
export const floorY = -6.4;
export const stageScale = 0.87;
// Center the block between the player’s right edge and the inner cheek in the three-quarter view.
export const stand = { x: 1.975, y: 1.58, z: -1.5 };
export const cushion = { x: 2.64, y: 0.403, z: 1.29 };

function canePanel() {
  // Paired fine binders and two broad diagonal passes form the open hexagonal cane.
  // Draw the short upper strand again at alternate crossings to show the over-under weave.
  const weave = texture(160, 128, (c) => {
    c.fillStyle = "#69452e";
    c.fillRect(0, 0, 160, 128);
    function reed(x: number, y: number, dx: number, dy: number, width: number, base: string, edge: string) {
      const len = Math.hypot(dx, dy),
        nx = -dy / len,
        ny = dx / len;
      c.lineCap = "butt";
      for (const [offset, color, lineWidth] of [
        [0, "#805b39", width + 1.5],
        [0, base, width],
        [-width * 0.25, edge, 1.8],
      ] as const) {
        c.beginPath();
        c.moveTo(x + nx * offset, y + ny * offset);
        c.lineTo(x + dx + nx * offset, y + dy + ny * offset);
        c.strokeStyle = color;
        c.lineWidth = lineWidth;
        c.stroke();
      }
    }
    for (let x = -240; x < 400; x += 40) {
      reed(x, 0, 160, 128, 6.5, "#bf8e59", "#e8c28c");
      reed(x, 0, -160, 128, 6.5, "#cca06c", "#edd0a0");
    }
    for (let y = 0; y <= 128; y += 32) {
      for (const offset of [-4, 4]) reed(0, y + offset, 160, 0, 3.1, "#bf925e", "#e6bf88");
      for (let x = 0; x <= 160; x += 40) {
        reed(x - 9, y - 7.2, 18, 14.4, 6.5, "#bd8b55", "#edc892");
        reed(x + 15, y + 20, 10, -8, 6.5, "#d1a36e", "#f0d1a2");
      }
    }
  });
  weave.wrapS = weave.wrapT = THREE.RepeatWrapping;
  return weave;
}

export function cabinet(parent: THREE.Group) {
  const oak = paint("#fff5e4");
  oak.map = oakGrain();
  const edge = paint("#ae7950"),
    liner = paint("#79583f");
  const brass = paint("#d1a96a", 0.31, 0.52);
  for (const x of [-3.27, 3.27])
    for (const z of [-1.39, 1.37]) {
      const leg = turned(
        parent,
        [
          [0, 0],
          [0.104, 0],
          [0.131, 0.03],
          [0.2, 1.31],
          [0.19, 1.36],
          [0, 1.36],
        ],
        oak,
        [x, floorY, z],
      );
      leg.rotation.z = x > 0 ? 0.15 : -0.15;
      leg.rotation.x = z > 0 ? -0.09 : 0.09;
    }
  box(parent, [8.18, 0.19, 3.87], 0.072, oak, [0, -0.095, 0]);
  box(parent, [8.13, 0.16, 3.79], 0.06, oak, [0, -5.14, 0]);
  box(parent, [8.04, 4.89, 0.11], 0.045, liner, [0, -2.62, -1.81]);
  for (const x of [-4, 0.79, 4]) box(parent, [0.14, 5.06, 3.75], 0.055, oak, [x, -2.64, 0]);
  // Side cheeks rise at the rounded rear shoulder, then taper into the front edge.
  for (const x of [-4, 4]) {
    const contour = new THREE.Shape();
    contour.moveTo(-1.89, -0.1);
    contour.lineTo(1.89, -0.1);
    contour.lineTo(1.89, 0.21);
    contour.quadraticCurveTo(1.88, 0.43, 1.67, 0.43);
    contour.bezierCurveTo(1.21, 0.43, 1.08, 0.13, 0.61, 0.1);
    contour.lineTo(-1.79, 0.08);
    contour.quadraticCurveTo(-1.9, 0.06, -1.89, -0.1);
    const lip = mesh(
      parent,
      new THREE.ExtrudeGeometry(contour, { depth: 0.11, bevelThickness: 0.025, bevelSize: 0.025, bevelSegments: 3 }),
      oak,
      [x - 0.055, 0, 0],
    );
    lip.rotation.y = Math.PI / 2;
  }
  const rattan = canePanel();
  function drawer(x: number, y: number, width: number, height: number, cane: boolean) {
    box(parent, [width, height, 0.18], 0.065, oak, [x, y, 1.79]);
    if (!cane) return;
    const fabric = paint("#ffebcc", 1);
    fabric.map = rattan.clone();
    fabric.map.repeat.set(width * 1.4, height * 0.82);
    fabric.map.needsUpdate = true;
    box(parent, [width - 0.58, height * 0.48, 0.038], 0.018, edge, [x, y, 1.886]);
    mesh(parent, new THREE.PlaneGeometry(width - 0.66, height * 0.43), fabric, [x, y, 1.907]);
    blob(parent, [0.143, 0.143, 0.104], brass, [x, y, 1.992]);
  }
  drawer(-1.6, -0.87, 4.65, 1.34, true);
  drawer(2.38, -0.56, 3.02, 0.72, false);
  drawer(2.38, -4.24, 3.02, 1.55, true);
  rattan.dispose();
  box(parent, [4.77, 0.1, 3.62], 0.032, oak, [-1.6, -1.64, 0.07]);
  for (const x of [-2.4, -0.81]) box(parent, [0.085, 3.39, 3.57], 0.034, oak, [x, -3.37, 0.07]);
  const glow = paint("#e16954");
  glow.emissive.set("#ff3426");
  glow.emissiveIntensity = 0.75;
  box(parent, [4.6, 0.038, 0.052], 0.016, glow, [-1.59, -1.703, 1.891]);
  const shelfWash = new THREE.MeshBasicMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    map: texture(32, 128, (c) => {
      const g = c.createLinearGradient(0, 0, 0, 128);
      g.addColorStop(0, "#fc7b4b99");
      g.addColorStop(0.4, "#e65e3c45");
      g.addColorStop(1, "#a5382400");
      c.fillStyle = g;
      c.fillRect(0, 0, 32, 128);
    }),
  });
  mesh(parent, new THREE.PlaneGeometry(4.67, 2.85), shelfWash, [-1.6, -3.13, -1.71]);
  const colors = ["#e6bd81", "#416e6b", "#854e42", "#d28760", "#594950", "#e0cdb1", "#809579", "#bf6e56"].map((c) =>
    paint(c),
  );
  // Jackets lean together in stacks, with a finger gap between neighboring stacks.
  const jacketGeometry = new THREE.BoxGeometry(1, 1, 1);
  const stackAngles = [
    [0.082, 0.022, -0.036],
    [-0.054, 0.016, 0.083],
    [0.048, 0.075, -0.041],
  ];
  for (let bay = 0; bay < 3; bay++) {
    const center = -3.18 + bay * 1.6;
    let footX = center - (bay === 1 ? 0.733 : 0.68) + Math.max(0, Math.sin(stackAngles[bay][0]) * 3.14);
    for (let stack = 0; stack < 3; stack++) {
      const count = 5 + ((bay + stack * 2) % 3);
      const angle = stackAngles[bay][stack];
      for (let i = 0; i < count; i++) {
        const width = 0.033 + 0.006 * ((i + stack) % 3),
          height = 3.035 + 0.12 * Math.sin(i * 2.7 + stack);
        // Each jacket is supported by its neighbor, with a slight fan at the top.
        const tilt = angle + (i - (count - 1) / 2) * 0.003;
        const jacket = mesh(parent, jacketGeometry, colors[(bay * 4 + stack * 3 + i * 7) % colors.length], [
          footX - (Math.sin(tilt) * height) / 2,
          -5.054 + (Math.cos(tilt) * height) / 2,
          0.19 + 0.1 * Math.sin(stack * 3 + i * 0.4),
        ]);
        jacket.scale.set(width, height, 2.83);
        jacket.rotation.z = tilt;
        if (i % 3 === 1) {
          const stamp = mesh(parent, jacketGeometry, colors[(i + 2 * bay + 3) % colors.length], [
            jacket.position.x - 0.3 * Math.sin(tilt),
            jacket.position.y + 0.3,
            jacket.position.z + 1.419,
          ]);
          stamp.scale.set(width * 0.74, 0.066, 0.01);
          stamp.rotation.z = tilt;
        }
        footX += width + 0.015;
      }
      if (stack < 2) footX += 0.048 + Math.max(0, Math.sin(stackAngles[bay][stack + 1]) - Math.sin(angle)) * 3.14;
    }
  }
  box(parent, [3.02, 0.115, 3.59], 0.043, oak, [2.38, -3.4, 0.06]);
  const veneer = paint("#ffe3b6", 0.9);
  veneer.map = texture(256, 192, (c) => {
    // Reflected light from the shelf picks out the grain on the back wall of the bay.
    const wash = c.createLinearGradient(40, 0, 156, 192);
    wash.addColorStop(0, "#795a46");
    wash.addColorStop(0.45, "#a58061");
    wash.addColorStop(1, "#caa47a");
    c.fillStyle = wash;
    c.fillRect(0, 0, 256, 192);
    for (let i = 0; i < 42; i++) {
      const x = (i * 91.37) % 257;
      c.beginPath();
      c.moveTo(x, 0);
      c.bezierCurveTo(x + 4, 65, x - 6, 119, x + 2, 192);
      c.strokeStyle = i % 4 ? "#60442e20" : "#f5d3a52e";
      c.lineWidth = 0.55 + (i % 3) * 0.24;
      c.stroke();
    }
    const edge = c.createLinearGradient(0, 0, 28, 0);
    edge.addColorStop(0, "#38261a52");
    edge.addColorStop(1, "#38261a00");
    c.fillStyle = edge;
    c.fillRect(0, 0, 28, 192);
  });
  veneer.emissiveMap = veneer.map;
  mesh(parent, new THREE.PlaneGeometry(3.03, 2.48), veneer, [2.38, -2.16, -1.742]);
  box(parent, [3.01, 0.047, 0.051], 0.018, edge, [2.38, -3.31, -1.69]);
  return veneer;
}

export function displayStand(parent: THREE.Group) {
  const block = group(parent, [stand.x, 0, stand.z]);
  block.scale.x = 0.88;
  const walnut = paint("#79462f"),
    cut = paint("#62412e"),
    lip = paint("#8b5136");
  box(block, [2.37, 0.24, 1.01], 0.071, walnut, [0, 0.12, -0.13]);
  const back = box(block, [2.35, 0.85, 0.37], 0.079, walnut, [0, 0.49, -0.32]);
  back.rotation.x = -0.13;
  box(block, [2.27, 0.045, 0.23], 0.017, cut, [0, 0.242, 0.12]);
  const front = group(block, [0, 0.25, 0.35]);
  front.rotation.x = -0.54;
  box(front, [2.38, 0.42, 0.22], 0.026, lip);
  box(front, [2.3, 0.019, 0.018], 0.008, paint("#bf8b60"), [0, 0.181, 0.107]);
  const engraved = new THREE.MeshStandardMaterial({
    transparent: true,
    depthWrite: false,
    roughness: 1,
    map: texture(512, 96, (c) => {
      c.font = "600 57px sans-serif";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillStyle = "#5d3427";
      c.fillText("NOW PLAYING", 257, 48);
      c.fillStyle = "#edc58c";
      c.fillText("NOW PLAYING", 256, 50);
    }),
  });
  mesh(front, new THREE.PlaneGeometry(2.24, 0.345), engraved, [0, 0, 0.112]);
}
