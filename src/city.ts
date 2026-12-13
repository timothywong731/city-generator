// Procedural city-block generator.
//
// Layout: a grid of blocks, each BLOCK metres square, separated by streets
// STREET metres wide. Every building block is lined around its perimeter with
// facade rows tiled from the theme's parametric bay families; parks get trees,
// hedges, flowerbeds and park furniture. Street furniture (lamps, trees,
// bollards, signs) runs along the street edges. Landmarks are placed rarely.
//
// Everything deterministic comes from the seed: same seed → same city.

import * as THREE from 'three';
import { createRng, type Rng } from './rng';
import type { AssetManager, CategoryIndex } from './assets';
import { themeById, autoTheme, type ThemeDef } from './themes';
import type { FrontageFileMeta } from './assets';

export interface CityParams {
  seed: string;
  blockCount: number;
  parkDensity: number; // 0..1 chance per block
  theme: string; // 'auto' or a ThemeDef id
}

export interface FrontageFamily {
  bay: string;
  width: number;
  files: FrontageFileMeta[];
}

export interface CityContext {
  assets: AssetManager;
  index: CategoryIndex; // category -> GLB names (from public/assets/index.json)
  families: FrontageFamily[];
}

export interface CityResult {
  group: THREE.Group;
  dispose(): void;
  /** Per-frame animation for pedestrians and traffic. Call from the render loop. */
  update(dt: number): void;
  stats: { blocks: number; parks: number; landmarks: number; placements: number; actors: number; themes: Record<string, number> };
}

interface Placement {
  category: string;
  name: string;
  x: number;
  z: number;
  rotY: number;
}

interface Rect {
  x: number;
  z: number;
  w: number;
  d: number;
  y: number;
}

const BLOCK = 64; // facade block size (m)
const STREET = 26; // street width between blocks (m)
const EDGE_INSET = 2; // pull facade rows off block corners (reads as alleys)
const LANDMARK_CHANCE = 0.07;
const MASS_DEPTH = 9; // depth of the procedural building mass behind facade rows (m)
const MASS_INSET = 0.3; // gap between the boundary line and the mass face (m)
const CORNER_MASS = 12; // size of the corner mass boxes (m)
const CORNER_INSET = 0.5; // corners sit slightly deeper than row fronts (no coplanar faces)

// If placed facades end up facing away from the street, flip every row by
// setting this to Math.PI.
const FACADE_FLIP = 0;

/** Name pools used by the block builders, resolved from the runtime index. */
interface Pools {
  trees: string[];
  planting: string[];
  hedges: string[];
  parkFurniture: string[];
  lamps: string[];
  bollards: string[];
  signs: string[];
  signals: string[];
  pedestrians: string[];
  vehicles: string[];
}

type AddFn = (category: string, name: string, x: number, z: number, rotY: number) => void;

// ---------------------------------------------------------------------------
// Helpers

/** Build a name → category lookup from the index (first category wins). */
function buildCategoryLookup(index: CategoryIndex): Map<string, string> {
  const map = new Map<string, string>();
  for (const [category, names] of Object.entries(index)) {
    for (const name of names) {
      if (!map.has(name)) map.set(name, category);
    }
  }
  return map;
}

function filterNames(index: CategoryIndex, categories: string[], test: RegExp): string[] {
  const out: string[] = [];
  for (const category of categories) {
    for (const name of index[category] ?? []) {
      if (!name.endsWith('-lod1') && test.test(name)) out.push(name);
    }
  }
  return out;
}

/** Merge axis-aligned quads into a single BufferGeometry (top faces only). */
function quadsGeometry(rects: Rect[]): THREE.BufferGeometry | null {
  if (rects.length === 0) return null;
  const positions = new Float32Array(rects.length * 4 * 3);
  const normals = new Float32Array(rects.length * 4 * 3);
  const uvs = new Float32Array(rects.length * 4 * 2);
  const indices = new Uint32Array(rects.length * 6);
  rects.forEach((r, i) => {
    const hx = r.w / 2;
    const hz = r.d / 2;
    const x0 = r.x - hx;
    const x1 = r.x + hx;
    const z0 = r.z - hz;
    const z1 = r.z + hz;
    const v = i * 4;
    // (x0,y,z0) (x1,y,z0) (x1,y,z1) (x0,y,z1) — wound for +Y normal
    positions.set([x0, r.y, z0, x1, r.y, z0, x1, r.y, z1, x0, r.y, z1], v * 3);
    normals.set([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], v * 3);
    uvs.set([0, 0, 1, 0, 1, 1, 0, 1], v * 2);
    const o = i * 6;
    indices.set([v, v + 2, v + 1, v, v + 3, v + 2], o);
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  return geo;
}

// ---------------------------------------------------------------------------
// Procedural building masses & roofs (vertex-coloured, flat-shaded)
//
// Facade GLBs are thin panels with no roof and no interior mass, so every row
// gets a solid box behind it plus a roof treatment chosen from the frontages
// manifest. One GeoBuilder accumulates the whole city's masses into a single
// draw call.

type V3 = [number, number, number];

class GeoBuilder {
  private pos: number[] = [];
  private col: number[] = [];
  private idx: number[] = [];

  /** One quad as two triangles; winding decides the facing. */
  quad(p0: V3, p1: V3, p2: V3, p3: V3, color: THREE.Color): void {
    const base = this.pos.length / 3;
    for (const p of [p0, p1, p2, p3]) {
      this.pos.push(p[0], p[1], p[2]);
      this.col.push(color.r, color.g, color.b);
    }
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.col), 3));
    geo.setIndex(this.pos.length / 3 > 65535 ? new THREE.BufferAttribute(new Uint32Array(this.idx), 1) : new THREE.BufferAttribute(new Uint16Array(this.idx), 1));
    geo.computeVertexNormals();
    return geo;
  }
}

const WALL_TONES = [0x8f7a63, 0x9c8267, 0x7c6b58, 0xa89877, 0xc9bfa8, 0x87705c];
const ROOF_TONES = [0x3c4148, 0x4a3f3a, 0x54463c, 0x2f343b, 0x6b4a3f];
const ROOF_KINDS = ['gable', 'flat', 'parapet', 'mansard'] as const;

function tone(rng: Rng, hex: number, jitter = 0.05): THREE.Color {
  const c = new THREE.Color(hex);
  const hsl = { h: 0, s: 0, l: 0 };
  c.getHSL(hsl);
  return new THREE.Color().setHSL(hsl.h, hsl.s, THREE.MathUtils.clamp(hsl.l + rng.range(-jitter, jitter), 0.02, 0.98));
}

/**
 * Solid mass behind a facade row: walls from ground to eaves, then a roof
 * treatment (gable / flat / parapet / mansard) on top. Axis-aligned.
 */
function pushMass(
  gb: GeoBuilder,
  rng: Rng,
  cx: number,
  cz: number,
  w: number,
  d: number,
  eaves: number,
  roofKind: string
): void {
  const wall = tone(rng, WALL_TONES[rng.int(WALL_TONES.length)]);
  const roof = tone(rng, ROOF_TONES[rng.int(ROOF_TONES.length)]);
  const x0 = cx - w / 2;
  const x1 = cx + w / 2;
  const z0 = cz - d / 2;
  const z1 = cz + d / 2;
  const yTop = Math.max(eaves, 2);

  // Walls (all four faces; only the outward ones are ever seen).
  gb.quad([x0, 0, z0], [x1, 0, z0], [x1, yTop, z0], [x0, yTop, z0], wall);
  gb.quad([x1, 0, z1], [x0, 0, z1], [x0, yTop, z1], [x1, yTop, z1], wall);
  gb.quad([x0, 0, z1], [x0, 0, z0], [x0, yTop, z0], [x0, yTop, z1], wall);
  gb.quad([x1, 0, z0], [x1, 0, z1], [x1, yTop, z1], [x1, yTop, z0], wall);

  const kind = roofKind === 'gable' || roofKind === 'flat' || roofKind === 'parapet' || roofKind === 'mansard' ? roofKind : rng.pick([...ROOF_KINDS]);

  if (kind === 'flat' || kind === 'parapet') {
    // Roof deck, then a low parapet rim.
    gb.quad([x0, yTop, z0], [x1, yTop, z0], [x1, yTop, z1], [x0, yTop, z1], roof);
    if (kind === 'parapet') {
      const rim = 0.7;
      gb.quad([x0, yTop, z0], [x0, yTop, z1], [x0, yTop + rim, z1], [x0, yTop + rim, z0], roof);
      gb.quad([x1, yTop, z1], [x1, yTop, z0], [x1, yTop + rim, z0], [x1, yTop + rim, z1], roof);
      gb.quad([x0, yTop, z0], [x1, yTop, z0], [x1, yTop + rim, z0], [x0, yTop + rim, z0], roof);
      gb.quad([x1, yTop, z1], [x0, yTop, z1], [x0, yTop + rim, z1], [x1, yTop + rim, z1], roof);
    }
    return;
  }

  if (kind === 'gable') {
    // Ridge along the longer axis; two pitched slopes + triangular ends.
    const rise = Math.min(w, d) * 0.32;
    if (w >= d) {
      const zr = (z0 + z1) / 2;
      gb.quad([x0, yTop, z0], [x1, yTop, z0], [x1, yTop + rise, zr], [x0, yTop + rise, zr], roof);
      gb.quad([x1, yTop, z1], [x0, yTop, z1], [x0, yTop + rise, zr], [x1, yTop + rise, zr], roof);
      // Gable-end triangles (approximated as slim quads to the ridge).
      gb.quad([x0, yTop, z0], [x0, yTop, z1], [x0, yTop + rise, zr], [x0, yTop + rise, zr], wall);
      gb.quad([x1, yTop, z1], [x1, yTop, z0], [x1, yTop + rise, zr], [x1, yTop + rise, zr], wall);
    } else {
      const xr = (x0 + x1) / 2;
      gb.quad([x0, yTop, z0], [x0, yTop, z1], [xr, yTop + rise, z1], [xr, yTop + rise, z0], roof);
      gb.quad([x1, yTop, z1], [x1, yTop, z0], [xr, yTop + rise, z0], [xr, yTop + rise, z1], roof);
      gb.quad([x0, yTop, z1], [x1, yTop, z1], [xr, yTop + rise, z1], [xr, yTop + rise, z1], wall);
      gb.quad([x1, yTop, z0], [x0, yTop, z0], [xr, yTop + rise, z0], [xr, yTop + rise, z0], wall);
    }
    return;
  }

  // Mansard: sloped sides up to an inset flat top.
  const inset = Math.min(w, d) * 0.18;
  const rise = 2.2;
  const tx0 = x0 + inset;
  const tx1 = x1 - inset;
  const tz0 = z0 + inset;
  const tz1 = z1 - inset;
  gb.quad([x0, yTop, z0], [x1, yTop, z0], [tx1, yTop + rise, tz0], [tx0, yTop + rise, tz0], roof);
  gb.quad([x1, yTop, z1], [x0, yTop, z1], [tx0, yTop + rise, tz1], [tx1, yTop + rise, tz1], roof);
  gb.quad([x0, yTop, z1], [x0, yTop, z0], [tx0, yTop + rise, tz0], [tx0, yTop + rise, tz1], roof);
  gb.quad([x1, yTop, z0], [x1, yTop, z1], [tx1, yTop + rise, tz1], [tx1, yTop + rise, tz0], roof);
  gb.quad([tx0, yTop + rise, tz0], [tx1, yTop + rise, tz0], [tx1, yTop + rise, tz1], [tx0, yTop + rise, tz1], roof);
}

// ---------------------------------------------------------------------------
// Street network & moving actors
//
// Street centre lines sit midway between block cell centres. Actors move along
// these lines: pedestrians near the kerb, vehicles in the carriageway. A
// model's own forward axis is derived per instance (vehicle models vary in
// which axis is their length), so yaw is computed from it, never assumed.

interface ActorRecord {
  obj: THREE.Object3D;
  axis: 'x' | 'z';
  /** Street centre-line coordinate, perpendicular to travel. */
  fixed: number;
  /** Positive lateral offset from the centre line; sign flips with dir. */
  lane: number;
  min: number;
  max: number;
  pos: number;
  speed: number;
  dir: number;
  /** The model's forward axis in its own space ('x' or 'z'). */
  fwd: 'x' | 'z';
  /** Vertical offset that grounds the model (negated bbox min y). */
  yOff: number;
}

interface ActorPath {
  axis: 'x' | 'z';
  fixed: number;
  lane: number;
  min: number;
  max: number;
  speed: number;
  dir: number;
}

/** Centre-line coordinates of the streets between blocks, plus city extent. */
function streetLines(
  cols: number,
  rows: number,
  cell: number
): { vLines: number[]; hLines: number[]; extent: number } {
  const vLines: number[] = [];
  for (let c = 0; c <= cols - 2; c++) vLines.push((c + 0.5 - (cols - 1) / 2) * cell);
  const hLines: number[] = [];
  for (let r = 0; r <= rows - 2; r++) hLines.push((r + 0.5 - (rows - 1) / 2) * cell);
  const extent = ((Math.max(cols, rows) - 1) / 2) * cell + BLOCK / 2 + STREET * 0.5;
  return { vLines, hLines, extent };
}

/** Choose a street path for one actor; null when the city has no streets. */
function pickActorPath(
  rng: Rng,
  vLines: number[],
  hLines: number[],
  extent: number,
  kind: 'pedestrian' | 'vehicle'
): ActorPath | null {
  // Prefer one street orientation, fall back to the other when it is empty
  // (single-column / single-row cities).
  const order = rng.chance(0.5) ? [vLines, hLines] : [hLines, vLines];
  for (const lines of order) {
    if (lines.length === 0) continue;
    const fixed = rng.pick(lines);
    const lateral =
      kind === 'pedestrian' ? STREET * 0.42 * rng.range(0.85, 1.15) : STREET * 0.2 * rng.range(0.7, 1.3);
    const speed = kind === 'pedestrian' ? rng.range(1.1, 1.9) : rng.range(6, 11);
    // vLines are constant-X streets → travel runs along Z; hLines likewise.
    const axis: 'x' | 'z' = lines === vLines ? 'z' : 'x';
    return { axis, fixed, lane: lateral, min: -extent, max: extent, speed, dir: rng.chance(0.5) ? 1 : -1 };
  }
  return null;
}

/**
 * Carriageways, centre-line dashes, zebra crossings and traffic signals for
 * the streets between blocks. Deterministic from the seed.
 */
function buildRoadNetwork(
  asphalt: Rect[],
  markings: Rect[],
  cols: number,
  rows: number,
  cell: number,
  rng: Rng,
  pools: Pools,
  add: AddFn
): void {
  const { vLines, hLines, extent } = streetLines(cols, rows, cell);
  const roadW = STREET * 1.15;
  const half = extent;

  // Carriageway strips along every street line.
  for (const x of vLines) asphalt.push({ x, z: 0, w: roadW, d: half * 2, y: 0.02 });
  for (const z of hLines) asphalt.push({ x: 0, z, w: half * 2, d: roadW, y: 0.02 });

  // Centre dashes: 3 m dash, 5 m gap, 0.35 m wide.
  const dashLen = 3;
  const dashW = 0.35;
  const pitch = dashLen + 5;
  for (const x of vLines) {
    for (let z = -half; z < half - dashLen; z += pitch) {
      markings.push({ x, z: z + dashLen / 2, w: dashW, d: dashLen, y: 0.06 });
    }
  }
  for (const z of hLines) {
    for (let x = -half; x < half - dashLen; x += pitch) {
      markings.push({ x: x + dashLen / 2, z, w: dashLen, d: dashW, y: 0.06 });
    }
  }

  // Zebra crossings at a minority of intersections, on one randomly chosen
  // street through each: bars perpendicular to traffic, spanning ~70% of the
  // carriageway, 4-6 bars spaced ~1.1 m along travel.
  for (const vx of vLines) {
    for (const hz of hLines) {
      if (!rng.chance(0.35)) continue;
      const vertical = rng.chance(0.5);
      const nBars = 4 + rng.int(3);
      const barW = 0.5;
      const span = roadW * 0.7;
      if (vertical) {
        for (let b = 0; b < nBars; b++) {
          markings.push({ x: vx, z: hz + (b - (nBars - 1) / 2) * 1.1, w: span, d: barW, y: 0.06 });
        }
      } else {
        for (let b = 0; b < nBars; b++) {
          markings.push({ x: vx + (b - (nBars - 1) / 2) * 1.1, z: hz, w: barW, d: span, y: 0.06 });
        }
      }
    }
  }

  // Traffic signals at the majority of intersections, on a random corner,
  // rotated to face the crossing.
  if (pools.signals.length > 0) {
    for (const vx of vLines) {
      for (const hz of hLines) {
        if (!rng.chance(0.6)) continue;
        const corner = rng.int(4);
        const sx = corner % 2 === 0 ? -1 : 1;
        const sz = corner < 2 ? -1 : 1;
        const x = vx + sx * STREET * 0.45;
        const z = hz + sz * STREET * 0.45;
        add('urban', rng.pick(pools.signals), x, z, Math.atan2(-sx, -sz));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Generator

export async function generateCity(params: CityParams, ctx: CityContext): Promise<CityResult> {
  const rng = createRng(params.seed);
  const index = ctx.index;
  const catOf = buildCategoryLookup(index);

  const n = Math.max(1, Math.round(params.blockCount));
  const cols = Math.max(1, Math.round(Math.sqrt(n)));
  const rows = Math.ceil(n / cols);
  const cell = BLOCK + STREET;

  const pools: Pools = {
    trees: filterNames(index, ['urban'], /^tree-/),
    planting: filterNames(index, ['urban'], /shrub|flowerbed|grass-tuft|meadow|wildflowers|clump/),
    hedges: filterNames(index, ['urban'], /^hedge/),
    parkFurniture: filterNames(index, ['urban'], /bench|bin|kiosk|fountain|pavilion|hut|bandstand|drinking/),
    lamps: filterNames(index, ['urban', 'street'], /lamp|lantern/),
    bollards: filterNames(index, ['urban', 'street'], /bollard/),
    signs: filterNames(index, ['street', 'urban'], /sign|beacon|shelter|hire-dock|pay-and-display/),
    signals: filterNames(index, ['urban'], /road-signal|pedestrian-signal/),
    pedestrians: [...filterNames(index, ['pedestrians', 'people'], /./), ...filterNames(index, ['urban'], /^pedestrian-|^person-|^people-$/)],
    vehicles: [...filterNames(index, ['vehicles', 'cars'], /./)],
  };

  const famByBay = new Map<string, FrontageFamily>();
  for (const f of ctx.families) famByBay.set(f.bay, f);

  const placements: Placement[] = [];
  const pads: Rect[] = [];
  const grass: Rect[] = [];
  const asphalt: Rect[] = [];
  const markings: Rect[] = [];
  const gb = new GeoBuilder();
  const themeCounts: Record<string, number> = {};
  const landmarkNames = index['landmarks'] ?? [];
  let parkCount = 0;
  let landmarkCount = 0;

  const fixedTheme = params.theme !== 'auto' ? themeById(params.theme) : undefined;
  const maxDist = Math.max(cols, rows) / 2;

  const add: AddFn = (category, name, x, z, rotY) => {
    // Resolve the true category per placed name; names can exist in more than
    // one category, and the lookup picks the first.
    placements.push({ category: catOf.get(name) ?? category, name, x, z, rotY });
  };

  for (let i = 0; i < n; i++) {
    const cx = i % cols;
    const cz = Math.floor(i / cols);
    // Per-block jitter breaks the grid lock: blocks sit slightly off their
    // cell centres, so street widths vary block to block.
    const ox = (cx - (cols - 1) / 2) * cell + rng.range(-1, 1) * STREET * 0.14;
    const oz = (cz - (rows - 1) / 2) * cell + rng.range(-1, 1) * STREET * 0.14;

    // Normalised Chebyshev distance from grid centre: 0 centre → 1 edge.
    const distance = maxDist > 0 ? Math.max(Math.abs(cx - (cols - 1) / 2), Math.abs(cz - (rows - 1) / 2)) / maxDist : 0;

    const isPark = rng.chance(params.parkDensity);
    const theme = fixedTheme ?? autoTheme(rng, distance);
    themeCounts[theme.id] = (themeCounts[theme.id] ?? 0) + 1;

    if (isPark) {
      parkCount++;
      buildPark(rng, ox, oz, pools, add);
    } else {
      buildUrbanBlock(rng, theme, famByBay, ox, oz, gb, { trees: pools.trees, planting: pools.planting, add });
    }

    // Rare landmark in the middle of a block, like a civic square centrepiece.
    if (landmarkNames.length > 0 && rng.chance(LANDMARK_CHANCE)) {
      landmarkCount++;
      add('landmarks', rng.pick(landmarkNames), ox, oz, Math.floor(rng.next() * 4) * (Math.PI / 2));
    }

    buildStreetFurniture(rng, pools, add, ox, oz);
  }

  buildRoadNetwork(asphalt, markings, cols, rows, cell, rng, pools, add);

  // ---- Animated life: pedestrians on pavements, vehicles on carriageways ----
  // Names are picked here, before the warm-up, so their GLBs are cached by
  // instantiation time (instantiate is synchronous and returns null for
  // templates that were never requested).
  const nPedestrians = Math.min(96, n * 3);
  const nVehicles = Math.min(48, Math.round(n * 1.5));
  const actorNames: Array<{ name: string; kind: 'pedestrian' | 'vehicle' }> = [];
  for (let i = 0; i < nPedestrians && pools.pedestrians.length > 0; i++) {
    actorNames.push({ name: rng.pick(pools.pedestrians), kind: 'pedestrian' });
  }
  for (let i = 0; i < nVehicles && pools.vehicles.length > 0; i++) {
    actorNames.push({ name: rng.pick(pools.vehicles), kind: 'vehicle' });
  }

  // ---- Warm every requested asset (concurrency-limited, progress-tracked) ----
  const requested = new Set<string>();
  for (const p of placements) requested.add(`${p.category}/${p.name}`);
  for (const a of actorNames) {
    const category = catOf.get(a.name) ?? (a.kind === 'pedestrian' ? 'pedestrians' : 'vehicles');
    requested.add(`${category}/${a.name}`);
  }
  await Promise.all(
    [...requested].map((key) => {
      const slash = key.indexOf('/');
      return ctx.assets.request(key.slice(0, slash), key.slice(slash + 1)).catch(() => null);
    })
  );

  // ---- Instantiate into the scene graph ----
  const group = new THREE.Group();
  const ownMaterials: THREE.Material[] = [];

  const box = new THREE.Box3();
  for (const p of placements) {
    const obj = ctx.assets.instantiate(p.category, p.name);
    if (!obj) continue; // load failed — skip silently
    obj.rotation.y = p.rotY;
    if (p.category === 'landmarks') {
      // Landmark GLBs have chaotic origins (floating, off-centre). Ground each
      // one on its computed bounding box and scale oversized ones to fit a block.
      obj.scale.setScalar(1);
      obj.updateMatrixWorld(true);
      box.setFromObject(obj);
      const sx = box.max.x - box.min.x;
      const sz = box.max.z - box.min.z;
      const fit = Math.max(sx, sz);
      if (fit > 52) obj.scale.setScalar(52 / fit);
      obj.updateMatrixWorld(true);
      box.setFromObject(obj);
      obj.position.set(p.x - (box.min.x + box.max.x) / 2, -box.min.y, p.z - (box.min.z + box.max.z) / 2);
    } else {
      obj.position.set(p.x, 0, p.z);
    }
    group.add(obj);
  }

  // ---- Animated life: pedestrians on pavements, vehicles on carriageways ----
  const { vLines, hLines, extent } = streetLines(cols, rows, cell);
  const actors: ActorRecord[] = [];
  const spawnActor = (name: string, kind: 'pedestrian' | 'vehicle') => {
    const category = catOf.get(name) ?? (kind === 'pedestrian' ? 'pedestrians' : 'vehicles');
    const obj = ctx.assets.instantiate(category, name);
    if (!obj) return;
    const spec = pickActorPath(rng, vLines, hLines, extent, kind);
    if (!spec) return; // single-block city has no streets
    // Ground on the computed bbox: model origins are unreliable. The forward
    // axis is derived per instance — vehicle models differ in which horizontal
    // axis is their length; pedestrian footprints are near-square so keep 'z'.
    obj.scale.setScalar(1);
    obj.updateMatrixWorld(true);
    const abox = new THREE.Box3().setFromObject(obj);
    const sizeX = abox.max.x - abox.min.x;
    const sizeZ = abox.max.z - abox.min.z;
    const fwd: 'x' | 'z' = kind === 'vehicle' ? (sizeX >= sizeZ ? 'x' : 'z') : 'z';
    group.add(obj);
    actors.push({ obj, ...spec, pos: rng.range(spec.min, spec.max), fwd, yOff: -abox.min.y });
  };
  for (const a of actorNames) spawnActor(a.name, a.kind);

  const addMerged = (rects: Rect[], color: number) => {
    const geo = quadsGeometry(rects);
    if (!geo) return;
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 1 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    group.add(mesh);
    ownMaterials.push(mat);
    if (!group.userData.ownedGeometries) group.userData.ownedGeometries = [];
    (group.userData.ownedGeometries as THREE.BufferGeometry[]).push(geo);
  };
  addMerged(pads, 0x3a3f46); // block paving
  addMerged(grass, 0x4a6b3f); // park grass
  addMerged(asphalt, 0x2e3033); // road carriageway
  addMerged(markings, 0xd9d9cf); // road markings

  // ---- Procedural building masses + roofs behind the facade rows ----
  const massGeo = gb.build();
  if (massGeo) {
    const massMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
    const massMesh = new THREE.Mesh(massGeo, massMat);
    massMesh.castShadow = true;
    massMesh.receiveShadow = true;
    group.add(massMesh);
    ownMaterials.push(massMat);
    if (!group.userData.ownedGeometries) group.userData.ownedGeometries = [];
    (group.userData.ownedGeometries as THREE.BufferGeometry[]).push(massGeo);
  }

  const update = (dt: number) => {
    for (const a of actors) {
      a.pos += a.speed * a.dir * dt;
      if (a.pos > a.max) {
        a.pos = a.max;
        a.dir = -1;
      } else if (a.pos < a.min) {
        a.pos = a.min;
        a.dir = 1;
      }
      // Opposing flows keep to opposite sides of the street; the lateral
      // offset flips with dir (actors U-turn at the city edge).
      const lateral = a.lane * a.dir;
      const moveX = a.axis === 'x';
      const restX = a.fwd === 'x';
      // Yaw that points the model's forward axis along its direction of
      // travel: restX/moveX agree → along ±X needs 0/π; disagree → ±π/2.
      let yaw: number;
      if (restX === moveX) yaw = a.dir > 0 ? 0 : Math.PI;
      else if (restX) yaw = a.dir > 0 ? -Math.PI / 2 : Math.PI / 2;
      else yaw = a.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
      a.obj.rotation.y = yaw;
      if (moveX) a.obj.position.set(a.pos, a.yOff, a.fixed + lateral);
      else a.obj.position.set(a.fixed + lateral, a.yOff, a.pos);
    }
  };

  return {
    group,
    update,
    dispose() {
      const geos = (group.userData.ownedGeometries as THREE.BufferGeometry[]) ?? [];
      for (const g of geos) g.dispose();
      for (const m of ownMaterials) m.dispose();
      group.userData.ownedGeometries = [];
    },
    stats: {
      blocks: n,
      parks: parkCount,
      landmarks: landmarkCount,
      placements: placements.length,
      actors: actors.length,
      themes: themeCounts,
    },
  };
}

// ---------------------------------------------------------------------------
// Block builders

function buildUrbanBlock(
  rng: Rng,
  theme: ThemeDef,
  famByBay: Map<string, FrontageFamily>,
  ox: number,
  oz: number,
  gb: GeoBuilder,
  pools: { trees: string[]; planting: string[]; add: AddFn }
): void {
  const half = BLOCK / 2;
  const rowLength = BLOCK - EDGE_INSET * 2;

  // Facade rows on all four sides. Side rotations assume facade fronts face
  // -Z in model space; FACADE_FLIP corrects globally if that assumption is
  // wrong. `along` is the world axis the row runs on; (ix, iz) points from
  // the block boundary line inboard, where the solid mass sits.
  const sides: { rotY: number; fx: (t: number) => [number, number]; along: 'x' | 'z'; ix: number; iz: number }[] = [
    { rotY: 0, fx: (t) => [ox + t, oz - half], along: 'x', ix: 0, iz: 1 }, // north edge, faces -Z
    { rotY: Math.PI, fx: (t) => [ox + t, oz + half], along: 'x', ix: 0, iz: -1 }, // south edge, faces +Z
    { rotY: -Math.PI / 2, fx: (t) => [ox + half, oz + t], along: 'z', ix: -1, iz: 0 }, // east edge, faces +X
    { rotY: Math.PI / 2, fx: (t) => [ox - half, oz + t], along: 'z', ix: 1, iz: 0 }, // west edge, faces -X
  ];

  const pool = themeFamilies(theme, famByBay);
  if (pool.length === 0) return;

  for (const side of sides) {
    const modules = pickRowModules(rng, pool);
    if (modules.length === 0) continue;

    const alongX = side.along === 'x';
    let t = -rowLength / 2;
    let mi = 0;
    while (t < rowLength / 2 - 0.5) {
      const mod = modules[mi % modules.length];
      mi++;
      const centre = Math.min(t + mod.width / 2, rowLength / 2 - mod.width / 2);
      const [x, z] = side.fx(centre);
      pools.add('frontages', mod.name, x, z, side.rotY + FACADE_FLIP);
      // Solid mass + roof behind the facade panel, on the block-interior side
      // of the boundary line (MASS_INSET keeps faces from being coplanar).
      const cx = x + side.ix * (MASS_DEPTH / 2 + MASS_INSET);
      const cz = z + side.iz * (MASS_DEPTH / 2 + MASS_INSET);
      pushMass(gb, rng, cx, cz, alongX ? mod.width : MASS_DEPTH, alongX ? MASS_DEPTH : mod.width, mod.eaves, mod.roof);
      t += mod.width;
      // Rare alley gap between modules.
      if (rng.chance(0.04)) t += 2;
    }
  }

  // Corner masses fill the corners the facade rows leave open (EDGE_INSET
  // pulls every row short of the corner).
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const cx = ox + sx * (half - CORNER_MASS / 2 - CORNER_INSET);
      const cz = oz + sz * (half - CORNER_MASS / 2 - CORNER_INSET);
      pushMass(gb, rng, cx, cz, CORNER_MASS, CORNER_MASS, rng.range(5, 9), '');
    }
  }

  // Occasional courtyard planting inside the block.
  const courtyard = [...pools.trees, ...pools.planting];
  if (courtyard.length > 0 && rng.chance(0.5)) {
    const count = 2 + rng.int(5);
    for (let i = 0; i < count; i++) {
      pools.add('urban', rng.pick(courtyard), ox + rng.range(-20, 20), oz + rng.range(-20, 20), rng.range(0, Math.PI * 2));
    }
  }
}

function themeFamilies(theme: ThemeDef, famByBay: Map<string, FrontageFamily>): FrontageFamily[] {
  if (theme.families.length === 0) return [...famByBay.values()];
  return theme.families.map((bay) => famByBay.get(bay)).filter((f): f is FrontageFamily => !!f);
}

/** Choose the bay modules (name, bay width, roof kind, eaves height) for one facade row. */
function pickRowModules(
  rng: Rng,
  pool: FrontageFamily[]
): { name: string; width: number; roof: string; eaves: number }[] {
  // 1-2 families per side keeps rows coherent like real terraces.
  const families = rng.shuffle(pool.slice()).slice(0, Math.min(pool.length, rng.chance(0.6) ? 1 : 2));
  const modules = families.flatMap((f) =>
    f.files.map((file) => ({ name: file.file, width: f.width, roof: file.roof ?? '', eaves: file.eaves ?? file.height }))
  );
  return rng.shuffle(modules);
}

function buildPark(
  rng: Rng,
  ox: number,
  oz: number,
  pools: { trees: string[]; planting: string[]; hedges: string[]; parkFurniture: string[] },
  add: AddFn
): void {
  const size = BLOCK;
  const half = size / 2;

  // Tree clusters + scatter.
  if (pools.trees.length > 0) {
    const clusters = 2 + rng.int(3);
    for (let c = 0; c < clusters; c++) {
      const tx = ox + rng.range(-half + 8, half - 8);
      const tz = oz + rng.range(-half + 8, half - 8);
      const species = rng.pick(pools.trees);
      const count = 3 + rng.int(8);
      for (let i = 0; i < count; i++) {
        add('urban', rng.chance(0.8) ? species : rng.pick(pools.trees), tx + rng.range(-7, 7), tz + rng.range(-7, 7), rng.range(0, Math.PI * 2));
      }
    }
  }

  // Hedgerow border with a gap (entrance) at the middle of each side.
  if (pools.hedges.length > 0) {
    for (let side = 0; side < 4; side++) {
      let t = -half + 2;
      while (t < half - 2) {
        if (Math.abs(t) < 4) {
          t += 8;
          continue;
        }
        const [x, z] = hedgePos(side, ox, oz, half, t);
        add('urban', rng.pick(pools.hedges), x, z, side % 2 === 0 ? 0 : Math.PI / 2);
        t += 2.2;
      }
    }
  }

  // Flowerbeds, shrubs, grass tufts scattered around.
  if (pools.planting.length > 0) {
    const count = 6 + rng.int(14);
    for (let i = 0; i < count; i++) {
      add('urban', rng.pick(pools.planting), ox + rng.range(-half + 4, half - 4), oz + rng.range(-half + 4, half - 4), rng.range(0, Math.PI * 2));
    }
  }

  // Park furniture scattered, plus one formal anchor piece near the centre.
  if (pools.parkFurniture.length > 0) {
    const count = 2 + rng.int(5);
    for (let i = 0; i < count; i++) {
      add('urban', rng.pick(pools.parkFurniture), ox + rng.range(-half + 6, half - 6), oz + rng.range(-half + 6, half - 6), Math.floor(rng.next() * 4) * (Math.PI / 2));
    }
    const anchors = pools.parkFurniture.filter((nm) => /fountain|bandstand|pavilion|hut|kiosk/.test(nm));
    if (anchors.length > 0) {
      add('urban', rng.pick(anchors), ox + rng.range(-6, 6), oz + rng.range(-6, 6), Math.floor(rng.next() * 4) * (Math.PI / 2));
    }
  }
}

function hedgePos(side: number, ox: number, oz: number, half: number, t: number): [number, number] {
  switch (side) {
    case 0:
      return [ox + t, oz - half];
    case 1:
      return [ox + t, oz + half];
    case 2:
      return [ox + half, oz + t];
    default:
      return [ox - half, oz + t];
  }
}

/** Lamps, street trees, bollards and signs along the streets around a block. */
function buildStreetFurniture(rng: Rng, pools: Pools, add: AddFn, ox: number, oz: number): void {
  const half = BLOCK / 2;
  const pavementOffset = STREET * 0.34; // trees on the pavement side
  const roadOffset = STREET * 0.5; // lamps near the carriageway centre

  const scatterLine = (fixedIsX: boolean, side: -1 | 1, treeChance: number, lampChance: number, bollardChance: number) => {
    let t = -half + rng.range(4, 12);
    while (t < half - 4) {
      const pos = (along: number, across: number): [number, number] =>
        fixedIsX ? [ox + across, oz + along] : [ox + along, oz + across];

      if (pools.trees.length > 0 && rng.chance(treeChance)) {
        const [x, z] = pos(t, side * pavementOffset);
        add('urban', rng.pick(pools.trees), x, z, rng.range(0, Math.PI * 2));
      }
      if (pools.lamps.length > 0 && rng.chance(lampChance)) {
        const [x, z] = pos(t + rng.range(-2, 2), side * roadOffset);
        add('street', rng.pick(pools.lamps), x, z, rng.chance(0.5) ? 0 : Math.PI);
      }
      if (pools.bollards.length > 0 && rng.chance(bollardChance)) {
        const [x, z] = pos(t, side * pavementOffset);
        add('urban', rng.pick(pools.bollards), x, z, 0);
      }
      t += rng.range(10, 24);
    }
  };

  // Streets on all four sides of the block.
  scatterLine(false, -1, 0.75, 0.5, 0);
  scatterLine(false, 1, 0.75, 0.5, 0);
  scatterLine(true, -1, 0.6, 0.4, 0.15);
  scatterLine(true, 1, 0.6, 0.4, 0.15);

  // The odd sign at a corner.
  if (pools.signs.length > 0 && rng.chance(0.5)) {
    const corner = rng.int(4);
    const sx = corner % 2 === 0 ? -1 : 1;
    const sz = corner < 2 ? -1 : 1;
    add('street', rng.pick(pools.signs), ox + sx * (half + STREET * 0.4), oz + sz * (half + STREET * 0.4), rng.chance(0.5) ? 0 : Math.PI / 2);
  }
}