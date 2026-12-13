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

export interface CityParams {
  seed: string;
  blockCount: number;
  parkDensity: number; // 0..1 chance per block
  theme: string; // 'auto' or a ThemeDef id
}

export interface FrontageFamily {
  bay: string;
  width: number;
  files: { file: string; height: number }[];
}

export interface CityContext {
  assets: AssetManager;
  index: CategoryIndex; // category -> GLB names (from public/assets/index.json)
  families: FrontageFamily[];
}

export interface CityResult {
  group: THREE.Group;
  dispose(): void;
  stats: { blocks: number; parks: number; landmarks: number; placements: number; themes: Record<string, number> };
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
  };

  const famByBay = new Map<string, FrontageFamily>();
  for (const f of ctx.families) famByBay.set(f.bay, f);

  const placements: Placement[] = [];
  const pads: Rect[] = [];
  const grass: Rect[] = [];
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
    const ox = (cx - (cols - 1) / 2) * cell;
    const oz = (cz - (rows - 1) / 2) * cell;

    // Normalised Chebyshev distance from grid centre: 0 centre → 1 edge.
    const distance = maxDist > 0 ? Math.max(Math.abs(cx - (cols - 1) / 2), Math.abs(cz - (rows - 1) / 2)) / maxDist : 0;

    const isPark = rng.chance(params.parkDensity);
    const theme = fixedTheme ?? autoTheme(rng, distance);
    themeCounts[theme.id] = (themeCounts[theme.id] ?? 0) + 1;

    if (isPark) {
      parkCount++;
      buildPark(rng, ox, oz, pools, add);
    } else {
      buildUrbanBlock(rng, theme, famByBay, ox, oz, { trees: pools.trees, planting: pools.planting, add });
    }

    // Rare landmark in the middle of a block, like a civic square centrepiece.
    if (landmarkNames.length > 0 && rng.chance(LANDMARK_CHANCE)) {
      landmarkCount++;
      add('landmarks', rng.pick(landmarkNames), ox, oz, Math.floor(rng.next() * 4) * (Math.PI / 2));
    }

    buildStreetFurniture(rng, pools, add, ox, oz);
  }

  // ---- Warm every requested asset (concurrency-limited, progress-tracked) ----
  const requested = new Set<string>();
  for (const p of placements) requested.add(`${p.category}/${p.name}`);
  await Promise.all(
    [...requested].map((key) => {
      const slash = key.indexOf('/');
      return ctx.assets.request(key.slice(0, slash), key.slice(slash + 1)).catch(() => null);
    })
  );

  // ---- Instantiate into the scene graph ----
  const group = new THREE.Group();
  const ownMaterials: THREE.Material[] = [];

  for (const p of placements) {
    const obj = ctx.assets.instantiate(p.category, p.name);
    if (!obj) continue; // load failed — skip silently
    obj.position.set(p.x, 0, p.z);
    obj.rotation.y = p.rotY;
    group.add(obj);
  }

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

  return {
    group,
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
  pools: { trees: string[]; planting: string[]; add: AddFn }
): void {
  const half = BLOCK / 2;
  const rowLength = BLOCK - EDGE_INSET * 2;

  // Facade rows on all four sides. Side rotations assume facade fronts face
  // -Z in model space; FACADE_FLIP corrects globally if that assumption is wrong.
  const sides: { rotY: number; fx: (t: number) => [number, number] }[] = [
    { rotY: 0, fx: (t) => [ox + t, oz - half] }, // north edge, faces -Z
    { rotY: Math.PI, fx: (t) => [ox + t, oz + half] }, // south edge, faces +Z
    { rotY: -Math.PI / 2, fx: (t) => [ox + half, oz + t] }, // east edge, faces +X
    { rotY: Math.PI / 2, fx: (t) => [ox - half, oz + t] }, // west edge, faces -X
  ];

  const pool = themeFamilies(theme, famByBay);
  if (pool.length === 0) return;

  for (const side of sides) {
    const modules = pickRowModules(rng, pool);
    if (modules.length === 0) continue;

    let t = -rowLength / 2;
    let mi = 0;
    while (t < rowLength / 2 - 0.5) {
      const mod = modules[mi % modules.length];
      mi++;
      const centre = Math.min(t + mod.width / 2, rowLength / 2 - mod.width / 2);
      const [x, z] = side.fx(centre);
      pools.add('frontages', mod.name, x, z, side.rotY + FACADE_FLIP);
      t += mod.width;
      // Rare alley gap between modules.
      if (rng.chance(0.04)) t += 2;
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

/** Choose the bay modules (name + bay width) for one facade row. */
function pickRowModules(rng: Rng, pool: FrontageFamily[]): { name: string; width: number }[] {
  // 1-2 families per side keeps rows coherent like real terraces.
  const families = rng.shuffle(pool.slice()).slice(0, Math.min(pool.length, rng.chance(0.6) ? 1 : 2));
  const modules = families.flatMap((f) => f.files.map((file) => ({ name: file.file, width: f.width })));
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