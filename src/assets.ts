// Asset loading: a tiny concurrency-limited queue over GLTFLoader with a
// permanent cache. Loaded GLB scenes are templates — placed copies are
// Object3D clones that share geometry and material references, so memory
// stays flat no matter how many trees we scatter.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export type CategoryIndex = Record<string, string[]>;

interface Job {
  key: string;
  category: string;
  name: string;
  resolve: (g: THREE.Group) => void;
  reject: (e: unknown) => void;
}

export class AssetManager {
  private loader = new GLTFLoader();
  private cache = new Map<string, THREE.Group>();
  private inflight = new Map<string, Promise<THREE.Group>>();
  private queue: Job[] = [];
  private active = 0;

  concurrency = 6;
  totalRequested = 0;
  totalFailed = 0;
  onProgress: (() => void) | null = null;

  constructor(private baseUrl: string) {
    // All shipped GLBs are meshopt-compressed; GLTFLoader refuses to decode
    // them until a decoder is registered.
    this.loader.setMeshoptDecoder(MeshoptDecoder);
  }

  isCached(category: string, name: string): boolean {
    return this.cache.has(`${category}/${name}`);
  }

  /** Resolve a cached template, or null if not loaded yet. */
  template(category: string, name: string): THREE.Group | null {
    return this.cache.get(`${category}/${name}`) ?? null;
  }

  /** Placed copy sharing geometry/materials with the cached template. */
  instantiate(category: string, name: string): THREE.Object3D | null {
    const t = this.template(category, name);
    return t ? t.clone(true) : null;
  }

  /** Enqueue a load. Resolves with the shared template group. */
  request(category: string, name: string): Promise<THREE.Group> {
    const key = `${category}/${name}`;
    const cached = this.cache.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const p = new Promise<THREE.Group>((resolve, reject) => {
      this.totalRequested++;
      this.queue.push({ key, category, name, resolve, reject });
    });
    this.inflight.set(key, p);
    this.pump();
    return p;
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.active++;
      const url = `${this.baseUrl}${job.category}/${job.name}.glb`;
      this.loader
        .loadAsync(url)
        .then((gltf) => {
          const root = gltf.scene as THREE.Group;
          root.traverse((o) => {
            const mesh = o as THREE.Mesh;
            if (mesh.isMesh) {
              mesh.castShadow = true;
              mesh.receiveShadow = true;
            }
          });
          this.cache.set(job.key, root);
          job.resolve(root);
        })
        .catch((err) => {
          console.warn(`[assets] failed to load ${url}`, err);
          this.totalFailed++;
          this.inflight.delete(job.key);
          job.reject(err);
        })
        .finally(() => {
          this.active--;
          this.onProgress?.();
          this.pump();
        });
    }
  }
}

/** One facade module entry as recorded in frontages.json. */
export interface FrontageFileMeta {
  file: string;
  height: number;
  /** Roof treatment: 'gable' | 'flat' | 'parapet' | 'mansard'. */
  roof?: string;
  /** Height of the eaves line (wall top) — roof geometry sits above it. */
  eaves?: number;
  storeys?: number;
}

/** Fetch the generated asset index + frontages manifest. */
export async function loadIndex(baseUrl: string): Promise<{
  index: CategoryIndex;
  families: { bay: string; width: number; files: FrontageFileMeta[] }[];
}> {
  const [indexRes, famRes] = await Promise.all([
    fetch(`${baseUrl}index.json`),
    fetch(`${baseUrl}manifest/frontages.json`),
  ]);
  if (!indexRes.ok) throw new Error(`index.json: ${indexRes.status}`);
  const index = (await indexRes.json()) as CategoryIndex;
  const famJson = (await famRes.json()) as { families: { bay: string; width: number; files: FrontageFileMeta[] }[] };
  return { index, families: famJson.families ?? [] };
}