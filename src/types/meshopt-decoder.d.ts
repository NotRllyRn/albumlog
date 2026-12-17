declare module "three/addons/libs/meshopt_decoder.module.js" {
  import type { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

  export const MeshoptDecoder: Parameters<GLTFLoader["setMeshoptDecoder"]>[0];
}
