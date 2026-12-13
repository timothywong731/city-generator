// Entry point: renderer, sky/lighting, camera modes (orbit + WASD fly-through),
// URL-hash state, and the regenerate loop.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { PointerLockControls } from 'three/examples/jsm/controls/PointerLockControls.js';
import { AssetManager, loadIndex } from './assets';
import { generateCity, type CityResult, type CityParams } from './city';
import { THEMES } from './themes';
import { buildPanel, type UiState } from './ui';

// ---------------------------------------------------------------------------
// State from URL hash (#seed=...&blocks=...&park=...&theme=...)

function stateFromHash(): UiState {
  const p = new URLSearchParams(location.hash.slice(1));
  const theme = p.get('theme') ?? 'auto';
  return {
    seed: p.get('seed') ?? 'foggy-mews-1',
    blockCount: clampInt(p.get('blocks'), 1, 144, 36),
    parkDensity: clampInt(p.get('park'), 0, 100, 25) / 100,
    theme: theme,
  };
}

function clampInt(raw: string | null, min: number, max: number, fallback: number): number {
  const n = raw === null ? NaN : parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// ---------------------------------------------------------------------------
// Scene scaffolding

const app = document.getElementById('app')!;

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9db4cc); // overcast London sky
scene.fog = new THREE.Fog(0x9db4cc, 300, 900);

const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.5, 2000);
camera.position.set(140, 120, 140);

// Hemisphere light gives soft overcast ambience; a low directional sun casts
// long-ish shadows without baking in a harsh midday look.
scene.add(new THREE.HemisphereLight(0xcfd8e4, 0x51584c, 0.9));
const sun = new THREE.DirectionalLight(0xfff2dd, 1.6);
sun.position.set(-180, 220, 120);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const shadowRadius = 320;
sun.shadow.camera.left = -shadowRadius;
sun.shadow.camera.right = shadowRadius;
sun.shadow.camera.top = shadowRadius;
sun.shadow.camera.bottom = -shadowRadius;
sun.shadow.camera.far = 900;
sun.shadow.bias = -0.0004;
scene.add(sun);
scene.add(sun.target);

// Ground plane stretches beyond the generated grid so the horizon never shows
// the void.
const ground = new THREE.Mesh(
  new THREE.CircleGeometry(1500, 48),
  new THREE.MeshStandardMaterial({ color: 0x555b52, roughness: 1 })
);
ground.rotation.x = -Math.PI / 2;
ground.position.y = -0.05;
ground.receiveShadow = true;
scene.add(ground);

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ---------------------------------------------------------------------------
// Cameras: orbit + fly-through (F toggles)

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.maxPolarAngle = Math.PI / 2 - 0.02; // never dip below the ground
orbit.maxDistance = 800;

const fly = new PointerLockControls(camera, renderer.domElement);
let flying = false;
const keys = new Set<string>();

addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (e.code === 'KeyF' && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLSelectElement)) {
    toggleFly();
  }
});
addEventListener('keyup', (e) => keys.delete(e.code));

function toggleFly(): void {
  flying = !flying;
  if (flying) {
    orbit.enabled = false;
    fly.lock();
    setStatus('Fly mode — WASD to move, F or Esc to exit');
  } else {
    fly.unlock();
    orbit.enabled = true;
    // Re-aim the orbit target at whatever we were looking at.
    const dir = new THREE.Vector3();
    camera.getWorldDirection(dir);
    orbit.target.copy(camera.position).addScaledVector(dir, 60);
    setStatus('Orbit mode');
  }
}

fly.addEventListener('unlock', () => {
  if (flying) toggleFly(); // user pressed Esc
});

const flyVelocity = new THREE.Vector3();
const FLY_SPEED = 40; // m/s
const FLY_DAMPING = 8;

function updateFly(dt: number): void {
  const forward = new THREE.Vector3();
  camera.getWorldDirection(forward);
  const right = new THREE.Vector3().crossVectors(forward, camera.up).normalize();

  const accel = new THREE.Vector3();
  if (keys.has('KeyW')) accel.add(forward);
  if (keys.has('KeyS')) accel.sub(forward);
  if (keys.has('KeyD')) accel.add(right);
  if (keys.has('KeyA')) accel.sub(right);
  if (keys.has('KeyE') || keys.has('Space')) accel.y += 1;
  if (keys.has('KeyQ')) accel.y -= 1;

  if (accel.lengthSq() > 0) accel.normalize().multiplyScalar(FLY_SPEED * FLY_DAMPING);
  flyVelocity.addScaledVector(accel, dt);
  flyVelocity.multiplyScalar(Math.max(0, 1 - FLY_DAMPING * dt));
  camera.position.addScaledVector(flyVelocity, dt);
  camera.position.y = Math.max(1.6, camera.position.y); // don't sink below street
}

// ---------------------------------------------------------------------------
// Status line + boot

const statusDiv = document.createElement('div');
statusDiv.id = 'citygen-status';
statusDiv.style.cssText =
  'position:fixed;bottom:10px;left:12px;z-index:10;font:12px system-ui,sans-serif;color:#cfe0f0;background:rgba(16,22,32,.7);padding:4px 10px;border-radius:6px;';
document.body.appendChild(statusDiv);

function setStatus(msg: string): void {
  statusDiv.textContent = msg;
}

async function boot(): Promise<void> {
  setStatus('Loading…');

  const initial = stateFromHash();

  buildPanel(
    app,
    [{ id: 'auto', label: 'Auto (themed by distance from centre)' }, ...THEMES.map((t) => ({ id: t.id, label: t.name }))],
    initial,
    {
      onRegenerate(state) {
        void regenerate(state);
      },
      onStatus(msg) {
        setStatus(msg);
      },
    }
  );

  await regenerate(initial);
  renderer.setAnimationLoop(tick);
}

let city: CityResult | null = null;
let generating = false;

async function regenerate(state: UiState): Promise<void> {
  if (generating) return;
  generating = true;

  // Reflect state in the URL so the address bar is always shareable.
  const hash = `#seed=${encodeURIComponent(state.seed)}&blocks=${state.blockCount}&park=${Math.round(state.parkDensity * 100)}&theme=${state.theme}`;
  history.replaceState(null, '', hash);

  setStatus('Generating…');
  const params: CityParams = {
    seed: state.seed,
    blockCount: state.blockCount,
    parkDensity: state.parkDensity,
    theme: state.theme,
  };

  const { index, families } = await loadIndex('assets/');
  const t0 = performance.now();
  const result = await generateCity(params, {
    assets: assetManager(),
    index,
    families,
  });
  const ms = Math.round(performance.now() - t0);

  if (city) {
    scene.remove(city.group);
    city.dispose();
  }
  city = result;
  scene.add(city.group);

  const themes = Object.entries(result.stats.themes)
    .map(([id, n]) => `${id}:${n}`)
    .join(' ');
  setStatus(
    `${result.stats.blocks} blocks · ${result.stats.parks} parks · ${result.stats.landmarks} landmarks · ${result.stats.placements} placements · ${result.stats.actors} actors · ${ms} ms — ${themes}`
  );
  generating = false;
}

let am: AssetManager | null = null;
function assetManager(): AssetManager {
  if (!am) am = new AssetManager('assets/');
  return am;
}

// ---------------------------------------------------------------------------
// Render loop

const clock = new THREE.Clock();
function tick(): void {
  const dt = Math.min(clock.getDelta(), 0.1);
  if (city) city.update(dt);
  if (flying) updateFly(dt);
  else orbit.update();

  // Keep the shadow camera following the viewpoint so shadows stay crisp.
  sun.target.position.set(camera.position.x, 0, camera.position.z);
  sun.position.set(camera.position.x - 180, 220, camera.position.z + 120);

  renderer.render(scene, camera);
}

void boot();