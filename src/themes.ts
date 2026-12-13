// Themes map to real London architectural typologies, grounded in the
// parametric facade families in the bundled model library (frontages.json bays).
// Each theme lists the facade bay families it draws from; the generator
// resolves bay → concrete GLB file names via the manifest at runtime.

import type { Rng } from './rng';

export interface ThemeDef {
  id: string;
  name: string;
  blurb: string;
  /** Bay family names as they appear in frontages.json ("" = any family). */
  families: string[];
}

export const THEMES: ThemeDef[] = [
  {
    id: 'city-centre',
    name: 'City Centre — Oxford St / Strand',
    blurb: 'Grand retail arcades, department stores and curtain-wall shops.',
    families: ['DepartmentStore', 'CurtainWall', 'BalconyRetail', 'BrickRetail', 'TerracottaRetail', 'IonicStore'],
  },
  {
    id: 'westminster',
    name: 'Westminster — civic & Gothic revival',
    blurb: 'Whitehall civic offices, stone arches and mansion hotels.',
    families: ['StoneArch', 'AdmiraltyOffice', 'MansionHotel', 'CarltonTerrace'],
  },
  {
    id: 'mayfair',
    name: 'Mayfair & Belgravia — regency stucco',
    blurb: 'Nash terraces, ornate pavilions and stuccoed mansion blocks.',
    families: ['NashTerrace', 'CarltonTerrace', 'CarltonPavilion', 'MansionBlock', 'Townhouse'],
  },
  {
    id: 'business',
    name: 'Business District — glass offices',
    blurb: 'Plate-glass curtain walls and banded office ranges.',
    families: ['CurtainWall', 'AdmiraltyOffice', 'MansionBlock'],
  },
  {
    id: 'dockside',
    name: 'Dockside — City glass & mansards',
    blurb: 'Modern City glass beside Victorian mansard blocks.',
    families: ['CurtainWall', 'AdmiraltyOffice', 'TerracottaRetail', 'MansionBlock'],
  },
  {
    id: 'suburb',
    name: 'Suburb — Edwardian parade',
    blurb: 'Edwardian bays, local parades and low shops.',
    families: ['EdwardianBay', 'OrielTerrace', 'Parade', 'LowShop', 'WestHouse'],
  },
  {
    id: 'residential',
    name: 'Residential — mews & Tudor',
    blurb: 'Mews coach houses, Tudor courts and narrow townhouses.',
    families: ['Mews', 'TudorCourt', 'NarrowTownhouse', 'MansionBlock', 'BrickShop'],
  },
  {
    id: 'warehouse',
    name: 'Warehouse Lofts — Victorian brick',
    blurb: 'Brick retail vaults and converted warehouse frontages.',
    families: ['BrickShop', 'BrickRetail', 'LowShop', 'Parade'],
  },
];

const AUTO_THEME_ID = 'auto';

export function themeById(id: string): ThemeDef | undefined {
  return THEMES.find((t) => t.id === id);
}

export const ALL_THEME_IDS = [AUTO_THEME_ID, ...THEMES.map((t) => t.id)];

// Auto themes by ring distance from grid centre (0 = centre, 1 = edge).
const CENTRE_THEMES = ['city-centre', 'westminster', 'mayfair', 'business'];
const MID_THEMES = ['mayfair', 'suburb', 'residential', 'dockside'];
const EDGE_THEMES = ['suburb', 'residential', 'warehouse', 'dockside'];

/** Blend of themes weighted by distance from the centre of the grid. */
export function autoTheme(rng: Rng, distance: number): ThemeDef {
  const pool =
    distance < 0.34 ? CENTRE_THEMES : distance < 0.67 ? MID_THEMES : EDGE_THEMES;
  return themeById(rng.pick(pool))!;
}

export { AUTO_THEME_ID };