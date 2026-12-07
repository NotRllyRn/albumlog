import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export type Point = [number, number, number];
type Material = THREE.Material;
const origin: Point = [0, 0, 0];

export function paint(color: string, roughness = 0.72, metalness = 0) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

export function group(parent: THREE.Object3D, position: Point = origin) {
  const result = new THREE.Group();
  result.position.set(...position);
  parent.add(result);
  return result;
}

export function mesh(parent: THREE.Object3D, geo: THREE.BufferGeometry, mat: Material, position: Point = origin) {
  const result = new THREE.Mesh(geo, mat);
  result.position.set(...position);
  result.castShadow = result.receiveShadow = true;
  parent.add(result);
  return result;
}

export function box(parent: THREE.Object3D, size: Point, radius: number, mat: Material, position: Point = origin) {
  return mesh(parent, new RoundedBoxGeometry(...size, 3, radius), mat, position);
}

export function blob(parent: THREE.Object3D, radii: Point, mat: Material, position: Point = origin) {
  const result = mesh(parent, new THREE.SphereGeometry(1, 32, 24), mat, position);
  result.scale.set(...radii);
  return result;
}

/** A turned part with rounded shoulders. The profile runs from the bottom center to the top. */
export function turned(parent: THREE.Object3D, profile: [number, number][], mat: Material, position: Point = origin) {
  return mesh(parent, new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), 80), mat, position);
}

export function disc(parent: THREE.Object3D, radius: number, height: number, mat: Material, position: Point = origin) {
  const bevel = Math.min(height * 0.35, radius * 0.1);
  return turned(parent, [[0, -height / 2], [radius - bevel, -height / 2], [radius, bevel - height / 2],
    [radius, height / 2 - bevel], [radius - bevel, height / 2], [0, height / 2]], mat, position);
}

export function line(parent: THREE.Object3D, points: Point[], radius: number, mat: Material) {
  const path = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(...p)));
  return mesh(parent, new THREE.TubeGeometry(path, Math.max(12, points.length * 5), radius, 8, false), mat);
}

export function ring(parent: THREE.Object3D, radius: number, thickness: number, mat: Material, position: Point) {
  const obj = mesh(parent, new THREE.TorusGeometry(radius, thickness, 8, 80), mat, position);
  obj.rotation.x = -Math.PI / 2;
  return obj;
}

export function texture(width: number, height: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  draw(ctx);
  const result = new THREE.CanvasTexture(canvas);
  result.colorSpace = THREE.SRGBColorSpace;
  result.anisotropy = 4;
  return result;
}

/** Bake rigid pieces together by finish so the little details cost few draw calls. */
export function batch(root: THREE.Group) {
  root.updateWorldMatrix(true, true);
  const inverse = root.matrixWorld.clone().invert();
  const byFinish = new Map<Material, THREE.BufferGeometry[]>();
  root.traverse(item => {
    if (!(item instanceof THREE.Mesh) || Array.isArray(item.material)) return;
    const input = item.geometry as THREE.BufferGeometry;
    const geo = input.index ? input.toNonIndexed() : input.clone();
    geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inverse, item.matrixWorld));
    const parts = byFinish.get(item.material) ?? [];
    parts.push(geo);
    byFinish.set(item.material, parts);
    input.dispose();
  });
  root.clear();
  for (const [mat, parts] of byFinish) {
    const merged = mergeGeometries(parts);
    if (merged) mesh(root, merged, mat);
    for (const part of parts) part.dispose();
  }
}
