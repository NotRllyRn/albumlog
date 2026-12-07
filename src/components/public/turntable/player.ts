import * as THREE from "three";
import { buildCat, buildMotes } from "./cat";
import { demoSpin, durations, pose, readDemo, type Sequence } from "./choreography";
import { buildFurniture } from "./furniture";
import { landscape } from "./prints";
import { floorY, stageScale } from "./cabinet";
import { group, texture } from "./shapes";

export { loadTabby } from "./cat";

const CAM = { x: 4.2, y: 5.2, z: 17, look: -1.3, halfW: 5.5, halfH: 4.4 };

export type Playback = { checked: boolean; key: string | null; cover: string | null };

function lightStudio(scene: THREE.Scene, stage: THREE.Group) {
  const sky = new THREE.HemisphereLight("#fff1de", "#dac7bb", 1.38);
  scene.add(sky);
  const shelfLamp = new THREE.PointLight("#f86743", 0.96, 3.5, 2);
  shelfLamp.position.set(-1.45, -1.57, 1.37);
  scene.add(shelfLamp);
  const key = new THREE.DirectionalLight("#fff2df", 2.2);
  key.position.set(-4.5, 8.5, 5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  Object.assign(key.shadow.camera, { left: -6.7, right: 6.7, top: 6, bottom: -6, near: 0.1, far: 22 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.normalBias = 0.012;
  key.shadow.bias = -0.00027;
  key.shadow.radius = 3;
  scene.add(key);
  const rim = new THREE.DirectionalLight("#ffcda6", 1.25);
  rim.position.set(3, 3.8, -4.3);
  scene.add(rim);
  const fill = new THREE.DirectionalLight("#d8ebf3", 0.49);
  fill.position.set(4.5, 3, 6);
  scene.add(fill);
  const lampEdge = new THREE.DirectionalLight("#ffecd6", 0);
  lampEdge.position.set(-5.2, 1.7, -2.7);
  scene.add(lampEdge);
  const lamp = new THREE.PointLight("#ffc48e", 0, 12);
  lamp.position.set(2.8, 3.5, 1.7);
  scene.add(lamp);
  const contact = texture(128, 128, (c) => {
    const fade = c.createRadialGradient(64, 64, 2, 64, 64, 64);
    fade.addColorStop(0, "#493d3590");
    fade.addColorStop(0.5, "#493d354a");
    fade.addColorStop(1, "#493d3500");
    c.fillStyle = fade;
    c.fillRect(0, 0, 128, 128);
  });
  const floor = new THREE.MeshBasicMaterial({
    map: contact,
    transparent: true,
    opacity: 0.47,
    depthWrite: false,
    toneMapped: false,
  });
  function ground(x: number, z: number, width: number, depth: number) {
    const patch = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), floor);
    patch.rotation.x = -Math.PI / 2;
    patch.position.set(x, floorY - 0.01, z);
    stage.add(patch);
  }
  ground(0.13, 0.06, 9.25, 4.5);
  for (const x of [-3.3, 3.3]) for (const z of [-1.38, 1.38]) ground(x, z, 1.0, 0.64);

  return {
    shadow: key.shadow,
    setEvening(dark: boolean) {
      lamp.intensity = dark ? 20 : 0;
      shelfLamp.intensity = dark ? 1.65 : 0.96;
      lampEdge.intensity = dark ? 2.85 : 0;
      sky.color.set(dark ? "#d9d8d0" : "#fff1de");
      sky.groundColor.set(dark ? "#8a7767" : "#dac7bb");
      sky.intensity = dark ? 0.78 : 1.38;
      key.color.set(dark ? "#ffba83" : "#fff2df");
      key.intensity = dark ? 1.05 : 2.2;
      key.position.set(dark ? -3.8 : -4.5, dark ? 5.2 : 8.5, dark ? 4.2 : 5);
      rim.color.set(dark ? "#ffd391" : "#ffcda6");
      rim.intensity = dark ? 2.46 : 1.25;
      fill.color.set(dark ? "#ddd9ce" : "#d8ebf3");
      fill.intensity = dark ? 0.89 : 0.49;
      // On the dark page a full-strength patch reads as a halo; keep only a faint contact shadow.
      floor.opacity = dark ? 0.3 : 0.58;
      floor.color.set(dark ? "#000000" : "#ffffff");
    },
  };
}

export function disposeScene(scene: THREE.Object3D) {
  const materials = new Set<THREE.Material>();
  const skeletons = new Set<THREE.Skeleton>();
  const textures = new Set<THREE.Texture>();
  scene.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh) skeletons.add(obj.skeleton);
    if (obj instanceof THREE.Mesh) obj.geometry.dispose();
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Sprite) {
      for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) materials.add(mat);
    }
  });
  for (const mat of materials) {
    for (const prop of Object.values(mat)) if (prop instanceof THREE.Texture) textures.add(prop);
    mat.dispose();
  }
  for (const skeleton of skeletons) skeleton.dispose();
  for (const tex of textures) {
    if (typeof ImageBitmap !== "undefined" && tex.image instanceof ImageBitmap) tex.image.close();
    tex.dispose();
  }
}

export function startScene(
  host: HTMLDivElement,
  initial: Playback,
  asset: Parameters<typeof buildCat>[1],
) {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.shadowMap.enabled = true;
  // r187 folds soft PCF filtering into PCFShadowMap.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  const scene = new THREE.Scene();
  const stage = group(scene);
  stage.scale.setScalar(stageScale);
  const studio = lightStudio(scene, stage);
  const camera = new THREE.OrthographicCamera(-5, 5, 3, -3, 0.1, 50);
  // Low, near-frontal view: the cabinet face and the sleeve on its stand read straight on.
  camera.position.set(CAM.x, CAM.y, CAM.z);
  camera.lookAt(0, CAM.look, 0);
  const model = {
    ...buildFurniture(stage),
    ...buildCat(stage, asset),
    notes: buildMotes(stage, false),
    dreams: buildMotes(stage, true),
  };
  const canvas = renderer.domElement;
  host.appendChild(canvas);
  let demo = readDemo(window.location.search);
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let desired = initial;
  let target: Playback | null = null;
  let sequence: Sequence = "enter_idle";
  let elapsed = 0;
  let time = 0;
  let angle = 0;
  let lastShadowTime = -1;
  let frameId = 0;
  let lastFrame = 0;
  let visible = true;
  let disposed = false;
  let lost = false;
  let coverUrl: string | null = null;
  let liveTexture: THREE.Texture | null = null;
  let demoCover: THREE.Texture | null = null;
  let nextDemoCover: THREE.Texture | null = null;
  const moving = () => sequence !== "playing_settled" && sequence !== "idle_settled";
  function artwork(tex: THREE.Texture) {
    model.jacket.map = model.label.map = tex;
  }
  function cover(url: string | null) {
    if (url === coverUrl) return;
    coverUrl = url;
    artwork(model.fallbackCover);
    liveTexture?.dispose();
    liveTexture = null;
    if (!url) return;
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.onload = () => {
      if (disposed || url !== coverUrl) return;
      const tile = document.createElement("canvas");
      tile.width = tile.height = 512;
      const ctx = tile.getContext("2d");
      if (!ctx) return;
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      if (!side) return;
      ctx.drawImage(
        image,
        (image.naturalWidth - side) / 2,
        (image.naturalHeight - side) / 2,
        side,
        side,
        0,
        0,
        512,
        512,
      );
      liveTexture?.dispose();
      liveTexture = new THREE.CanvasTexture(tile);
      liveTexture.colorSpace = THREE.SRGBColorSpace;
      liveTexture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
      artwork(liveTexture);
      wake();
    };
    image.src = url;
  }

  // Finish a short mechanical action before taking the newest poll. A rapid stop/start thus
  // never teleports the record, while several pending polls coalesce to the latest request.
  function reconcile() {
    if (!desired.checked || demo) return;
    // First paint (and reduced motion) lands on the resting pose: the record already seated
    // on the platter, or the cat already asleep. Choreography only plays for real changes.
    if (motion.matches || !target) {
      target = desired;
      sequence = desired.key ? "playing_settled" : "idle_settled";
      if (desired.key) cover(desired.cover);
      elapsed = 0;
      return;
    }
    if (target && moving()) return;
    if (target && target.key === desired.key) {
      if (desired.key) cover(desired.cover);
      return;
    }
    if (!desired.key) sequence = "playing_to_idle";
    else sequence = target.key ? "track_change" : "idle_to_playing";
    target = desired;
    elapsed = 0;
    if (target.key && sequence !== "track_change") cover(target.cover);
  }

  function render(now: number) {
    frameId = 0;
    if (disposed || lost || document.hidden || !visible) return;
    // No background catch-up. A hidden tab resumes the choreography where the listener left it.
    if (lastFrame && !demo && !motion.matches && !moving() && now - lastFrame < 1000 / 30 - 1) {
      frameId = requestAnimationFrame(render);
      return;
    }
    const delta = lastFrame ? Math.min((now - lastFrame) / 1000, 0.35) : 0;
    lastFrame = now;
    reconcile();
    const live = target !== null;
    elapsed += delta;
    time += delta;
    const progress = demo?.progress ?? (live ? Math.min(1, elapsed / durations[sequence]) : 0);
    const phase = demo?.sequence ?? sequence;
    const clock = demo ? 1.45 + progress * durations[phase] : motion.matches ? 1.45 : time;
    const flipped = phase === "track_change" && progress >= 0.47;
    if (demo) {
      artwork(flipped ? (nextDemoCover ??= landscape("night")) : (demoCover ??= landscape("moss")));
    } else if (flipped && target) cover(target.cover);
    const speed = pose(model, phase, progress, clock);
    angle += delta * speed * 3.49; // 33⅓ RPM
    const spin = demo ? demoSpin(phase, progress) : angle;
    model.labelSpin.rotation.z = -spin;
    model.platter.rotation.y = -spin;
    if (demo || motion.matches || lastShadowTime < 0 || (moving() && time - lastShadowTime > 0.05)) {
      renderer.shadowMap.needsUpdate = true;
      lastShadowTime = time;
    }
    renderer.render(scene, camera);
    host.dataset.ready = "true";
    host.dataset.scene = phase;
    if (demo) host.dataset.progress = String(progress);
    else delete host.dataset.progress;
    if (!demo && live && progress === 1 && moving()) {
      sequence = target?.key ? "playing_settled" : "idle_settled";
      reconcile();
      lastShadowTime = -1;
    }
    if (!demo && live && !motion.matches) frameId = requestAnimationFrame(render);
  }
  function wake() {
    if (!frameId && !disposed && !lost && visible && !document.hidden) {
      lastFrame = 0;
      frameId = requestAnimationFrame(render);
    }
  }
  function suspend() {
    cancelAnimationFrame(frameId);
    frameId = lastFrame = 0;
  }
  function onVisible() {
    if (document.hidden || !visible) suspend();
    else wake();
  }
  function onLost(event: Event) {
    event.preventDefault();
    lost = true;
    delete host.dataset.ready;
    suspend();
  }
  function onRestore() {
    lost = false;
    lastShadowTime = -1;
    wake();
  }
  function onLocationChange() {
    const next = readDemo(window.location.search);
    if (!demo && !next) return;
    demo = next;
    artwork(model.fallbackCover);
    coverUrl = null;
    target = null;
    lastShadowTime = -1;
    wake();
  }
  function resize() {
    const { width, height } = host.getBoundingClientRect();
    if (!width || !height) return;
    // Fit the room's width, but never crop below the floor approach or above the tallest pressing.
    // Wide, short strips (phones) get extra headroom so the standing sleeve and the legs both fit.
    const halfHeight = width / height > 1.45 ? CAM.halfH * 1.12 : CAM.halfH;
    const halfWidth = Math.max(CAM.halfW, (halfHeight * width) / height);
    camera.left = -halfWidth;
    camera.right = halfWidth;
    camera.top = (halfWidth * height) / width;
    camera.bottom = -camera.top;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    wake();
  }
  function applyTheme() {
    const html = document.documentElement;
    const evening = html.dataset.theme === "dark" || html.classList.contains("dark");
    studio.setEvening(evening);
    model.cubbyLiner.emissive.set(evening ? "#956e54" : "#644c38");
    model.edgeFinish.emissive.set(evening ? "#aa8a68" : "#000000");
    model.nickel.emissive.set(evening ? "#493323" : "#000000");
    for (const dream of model.dreams) dream.material.color.set(evening ? "#ffffff" : "#abbfba");
    lastShadowTime = -1;
    wake();
  }
  const theme = new MutationObserver(applyTheme);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
  applyTheme();
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  const intersection = new IntersectionObserver((entries) => {
    visible = entries[0].isIntersecting;
    onVisible();
  });
  intersection.observe(host);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("popstate", onLocationChange);
  motion.addEventListener("change", wake);
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestore);
  resize();
  return {
    update(playback: Playback) {
      desired = playback;
      if (!demo) wake();
    },
    dispose() {
      disposed = true;
      suspend();
      observer.disconnect();
      intersection.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("popstate", onLocationChange);
      motion.removeEventListener("change", wake);
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestore);
      artwork(model.fallbackCover);
      liveTexture?.dispose();
      demoCover?.dispose();
      nextDemoCover?.dispose();
      model.mixer.stopAllAction();
      model.mixer.uncacheRoot(asset.scene);
      disposeScene(scene);
      theme.disconnect();
      studio.shadow.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      delete host.dataset.ready;
    },
  };
}
