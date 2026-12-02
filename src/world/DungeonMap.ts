/// <reference types="vite/client" />
import * as THREE from 'three';
import type { PlayerAttackHitbox } from '../entities/Player';
import {
  LootDropManager,
  type LootPickupResult,
} from '../entities/LootDrop';
import {
  createQualitySettings,
  type QualitySettings,
} from '../core/PerformanceProfile';
import {
  SkeletonEnemy,
  skeletonAssetLibrary,
  type EnemyMeleeStrike,
  type SkeletonArchetype,
} from '../entities/SkeletonEnemy';
import {
  findNearbyInteraction,
  type BoxCollider,
  type CircleCollider,
  type InteractionPrompt,
  type InteractionZone,
} from './Collision';
import { dungeonAssetLibrary } from './DungeonAssets';
import type { DungeonTextureSet } from './ProceduralTextures';

export type DungeonRoomKind = 'entrance' | 'chamber' | 'treasure' | 'sanctum';

export interface DungeonRoom {
  id: number;
  gx: number;
  gz: number;
  w: number;
  h: number;
  centerX: number;
  centerZ: number;
  connections: number[];
  kind: DungeonRoomKind;
}

export interface DungeonCorridor {
  gx: number;
  gz: number;
  w: number;
  h: number;
  fromRoomId: number;
  toRoomId: number;
}

export interface MergedWallRect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  lowCutaway: boolean;
}

export interface DungeonLayout {
  seed: number;
  seedCode: string;
  gridSize: number;
  cellSize: number;
  originGx: number;
  originGz: number;
  grid: Uint8Array;
  rooms: DungeonRoom[];
  corridors: DungeonCorridor[];
  walls: MergedWallRect[];
  spawnYaw: number;
}

const GRID_SIZE = 104;
const CELL_SIZE = 2.4;

const CELL_EMPTY = 0;
const CELL_ROOM = 1;
const CELL_CORRIDOR = 2;
const CELL_WALL_LOW = 3;
const CELL_WALL_HIGH = 4;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function canPlaceRoom(
  gx: number,
  gz: number,
  w: number,
  h: number,
  rooms: readonly DungeonRoom[],
): boolean {
  if (gx < 3 || gz < 3 || gx + w > GRID_SIZE - 3 || gz + h > GRID_SIZE - 3) {
    return false;
  }

  const margin = 3;
  for (let i = 0; i < rooms.length; i++) {
    const r = rooms[i];
    const separated =
      gx + w + margin <= r.gx ||
      r.gx + r.w + margin <= gx ||
      gz + h + margin <= r.gz ||
      r.gz + r.h + margin <= gz;
    if (!separated) return false;
  }
  return true;
}

function isRectEmpty(
  grid: Uint8Array,
  gx: number,
  gz: number,
  w: number,
  h: number,
): boolean {
  for (let z = gz; z < gz + h; z++) {
    for (let x = gx; x < gx + w; x++) {
      if (grid[z * GRID_SIZE + x] !== CELL_EMPTY) return false;
    }
  }
  return true;
}

function carveRect(
  grid: Uint8Array,
  gx: number,
  gz: number,
  w: number,
  h: number,
  cellType: number,
): void {
  for (let z = gz; z < gz + h; z++) {
    for (let x = gx; x < gx + w; x++) {
      grid[z * GRID_SIZE + x] = cellType;
    }
  }
}

function gridToWorldX(gx: number, originGx: number): number {
  return (gx - originGx) * CELL_SIZE;
}

function gridToWorldZ(gz: number, originGz: number): number {
  return (gz - originGz) * CELL_SIZE;
}

/**
 * Gera um layout randômico conectado em grade 104x104 com salas amplas (8..11 células),
 * corredores largos de 3 células e paredes fundidas (greedy 2D) com recorte cutaway.
 */
export function generateDungeonLayout(
  rawSeed: number = (Math.random() * 0xffffffff) >>> 0,
): DungeonLayout {
  const baseSeed = (rawSeed >>> 0) || 1;

  for (let attempt = 0; attempt < 16; attempt++) {
    const seed = (baseSeed + attempt * 0x9e3779b9) >>> 0;
    const layout = tryGenerateLayout(seed);
    if (layout && layout.rooms.length >= 6) {
      return layout;
    }
  }

  return tryGenerateLayout(baseSeed, true)!;
}

function tryGenerateLayout(
  seed: number,
  forceFallback = false,
): DungeonLayout | null {
  const rng = mulberry32(seed);
  const grid = new Uint8Array(GRID_SIZE * GRID_SIZE);

  const startW = 8;
  const startH = 8;
  const startGx = 48;
  const startGz = 48;
  const originGx = startGx + startW * 0.5;
  const originGz = startGz + startH * 0.5;

  const rooms: DungeonRoom[] = [
    {
      id: 0,
      gx: startGx,
      gz: startGz,
      w: startW,
      h: startH,
      centerX: 0,
      centerZ: 0,
      connections: [],
      kind: 'entrance',
    },
  ];
  carveRect(grid, startGx, startGz, startW, startH, CELL_ROOM);

  const corridors: DungeonCorridor[] = [];
  const targetRooms = 6 + Math.floor(rng() * 3); // 6 a 8 salas amplas
  const dirs: ReadonlyArray<[number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const tryExpandFromRoom = (
    parent: DungeonRoom,
    deterministic: boolean,
  ): boolean => {
    const dirList = deterministic ? dirs : shuffled(dirs, rng);
    const gapCandidates = deterministic
      ? [3, 4, 5]
      : [3 + Math.floor(rng() * 3), 3, 4, 5];
    const sizePairs: Array<[number, number]> = deterministic
      ? [
          [8, 8],
          [7, 7],
        ]
      : [
          [8 + Math.floor(rng() * 4), 8 + Math.floor(rng() * 4)],
          [9, 8],
          [8, 9],
          [8, 8],
        ];
    const offsetCandidates = deterministic
      ? [0]
      : shuffled([-2, -1, 0, 1, 2], rng);

    for (const [dx, dz] of dirList) {
      for (const gap of gapCandidates) {
        for (const [cw, ch] of sizePairs) {
          for (const latOffset of offsetCandidates) {
            let cgx = 0;
            let cgz = 0;
            let corGx = 0;
            let corGz = 0;
            let corW = 0;
            let corH = 0;

            if (dx !== 0) {
              cgx = dx > 0 ? parent.gx + parent.w + gap : parent.gx - gap - cw;
              const idealZ =
                parent.gz + Math.floor((parent.h - ch) / 2) + latOffset;
              cgz = idealZ;

              const overlapMin = Math.max(parent.gz, cgz);
              const overlapMax = Math.min(parent.gz + parent.h, cgz + ch);
              if (overlapMax - overlapMin < 3) continue;

              const corStartZ =
                overlapMin + Math.floor((overlapMax - overlapMin - 3) / 2);
              corGx = dx > 0 ? parent.gx + parent.w : cgx + cw;
              corGz = corStartZ;
              corW = gap;
              corH = 3;
            } else {
              cgz = dz > 0 ? parent.gz + parent.h + gap : parent.gz - gap - ch;
              const idealX =
                parent.gx + Math.floor((parent.w - cw) / 2) + latOffset;
              cgx = idealX;

              const overlapMin = Math.max(parent.gx, cgx);
              const overlapMax = Math.min(parent.gx + parent.w, cgx + cw);
              if (overlapMax - overlapMin < 3) continue;

              const corStartX =
                overlapMin + Math.floor((overlapMax - overlapMin - 3) / 2);
              corGx = corStartX;
              corGz = dz > 0 ? parent.gz + parent.h : cgz + ch;
              corW = 3;
              corH = gap;
            }

            if (!canPlaceRoom(cgx, cgz, cw, ch, rooms)) continue;
            if (!isRectEmpty(grid, corGx, corGz, corW, corH)) continue;

            const newId = rooms.length;
            const child: DungeonRoom = {
              id: newId,
              gx: cgx,
              gz: cgz,
              w: cw,
              h: ch,
              centerX: gridToWorldX(cgx + cw * 0.5, originGx),
              centerZ: gridToWorldZ(cgz + ch * 0.5, originGz),
              connections: [parent.id],
              kind: 'chamber',
            };
            parent.connections.push(newId);
            rooms.push(child);

            carveRect(grid, cgx, cgz, cw, ch, CELL_ROOM);
            carveRect(grid, corGx, corGz, corW, corH, CELL_CORRIDOR);
            corridors.push({
              gx: corGx,
              gz: corGz,
              w: corW,
              h: corH,
              fromRoomId: parent.id,
              toRoomId: newId,
            });
            return true;
          }
        }
      }
    }
    return false;
  };

  for (let step = 0; step < 36 && rooms.length < targetRooms; step++) {
    let added = false;

    if (step < 4) {
      for (let idx = rooms.length - 1; idx >= 0 && !added; idx--) {
        added = tryExpandFromRoom(rooms[idx], false);
      }
    } else {
      const candidates = shuffled(
        rooms.map((r) => r.id),
        rng,
      );
      for (const roomId of candidates) {
        if (tryExpandFromRoom(rooms[roomId], false)) {
          added = true;
          break;
        }
      }
    }

    if (!added) {
      for (let idx = rooms.length - 1; idx >= 0; idx--) {
        if (tryExpandFromRoom(rooms[idx], true)) {
          added = true;
          break;
        }
      }
    }

    if (!added) break;
  }

  if (rooms.length < 6 && !forceFallback) {
    return null;
  }

  const dist = new Array<number>(rooms.length).fill(-1);
  dist[0] = 0;
  const queue: number[] = [0];
  let qHead = 0;
  while (qHead < queue.length) {
    const cur = queue[qHead++];
    for (const nxt of rooms[cur].connections) {
      if (dist[nxt] === -1) {
        dist[nxt] = dist[cur] + 1;
        queue.push(nxt);
      }
    }
  }

  let sanctumId = rooms.length - 1;
  let maxDist = -1;
  for (let i = 1; i < rooms.length; i++) {
    if (dist[i] > maxDist) {
      maxDist = dist[i];
      sanctumId = i;
    }
  }
  rooms[sanctumId].kind = 'sanctum';

  let treasureAssigned = false;
  for (let i = 1; i < rooms.length; i++) {
    if (i === sanctumId) continue;
    if (rooms[i].connections.length === 1) {
      rooms[i].kind = 'treasure';
      treasureAssigned = true;
    }
  }
  if (!treasureAssigned && rooms.length >= 3) {
    const midIdx = Math.max(1, Math.floor(rooms.length / 2));
    if (midIdx !== sanctumId) {
      rooms[midIdx].kind = 'treasure';
    }
  }

  const isWalkable = (gx: number, gz: number): boolean => {
    if (gx < 0 || gz < 0 || gx >= GRID_SIZE || gz >= GRID_SIZE) return false;
    const c = grid[gz * GRID_SIZE + gx];
    return c === CELL_ROOM || c === CELL_CORRIDOR;
  };

  for (let gz = 1; gz < GRID_SIZE - 1; gz++) {
    for (let gx = 1; gx < GRID_SIZE - 1; gx++) {
      if (grid[gz * GRID_SIZE + gx] !== CELL_EMPTY) continue;

      let touchesWalkable = false;
      for (let dz = -1; dz <= 1 && !touchesWalkable; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dz === 0) continue;
          if (isWalkable(gx + dx, gz + dz)) {
            touchesWalkable = true;
            break;
          }
        }
      }
      if (!touchesWalkable) continue;

      const blocksIsoView =
        isWalkable(gx - 1, gz) ||
        isWalkable(gx, gz - 1) ||
        isWalkable(gx - 1, gz - 1) ||
        isWalkable(gx - 2, gz - 2);

      grid[gz * GRID_SIZE + gx] = blocksIsoView ? CELL_WALL_LOW : CELL_WALL_HIGH;
    }
  }

  const walls: MergedWallRect[] = [];
  const visited = new Uint8Array(GRID_SIZE * GRID_SIZE);

  for (const wallType of [CELL_WALL_HIGH, CELL_WALL_LOW]) {
    const lowCutaway = wallType === CELL_WALL_LOW;

    for (let gz = 0; gz < GRID_SIZE; gz++) {
      for (let gx = 0; gx < GRID_SIZE; gx++) {
        const idx = gz * GRID_SIZE + gx;
        if (visited[idx] || grid[idx] !== wallType) continue;

        let rw = 1;
        while (
          gx + rw < GRID_SIZE &&
          !visited[gz * GRID_SIZE + (gx + rw)] &&
          grid[gz * GRID_SIZE + (gx + rw)] === wallType
        ) {
          rw++;
        }

        let rh = 1;
        outer: while (gz + rh < GRID_SIZE) {
          for (let dx = 0; dx < rw; dx++) {
            const cIdx = (gz + rh) * GRID_SIZE + (gx + dx);
            if (visited[cIdx] || grid[cIdx] !== wallType) {
              break outer;
            }
          }
          rh++;
        }

        for (let dz = 0; dz < rh; dz++) {
          for (let dx = 0; dx < rw; dx++) {
            visited[(gz + dz) * GRID_SIZE + (gx + dx)] = 1;
          }
        }

        walls.push({
          minX: gridToWorldX(gx, originGx),
          maxX: gridToWorldX(gx + rw, originGx),
          minZ: gridToWorldZ(gz, originGz),
          maxZ: gridToWorldZ(gz + rh, originGz),
          lowCutaway,
        });
      }
    }
  }

  const firstRoom = rooms[1] ?? rooms[0];
  const spawnYaw =
    firstRoom.id !== 0
      ? Math.atan2(firstRoom.centerX, firstRoom.centerZ)
      : Math.PI * 0.25;

  return {
    seed,
    seedCode: (seed & 0xffff).toString(16).toUpperCase().padStart(4, '0'),
    gridSize: GRID_SIZE,
    cellSize: CELL_SIZE,
    originGx,
    originGz,
    grid,
    rooms,
    corridors,
    walls,
    spawnYaw,
  };
}

interface AnimatedFlame {
  mesh: THREE.Mesh;
  baseScaleY: number;
  phase: number;
}

interface FireSource {
  x: number;
  y: number;
  z: number;
  phase: number;
  baseIntensity: number;
}

interface MistLayer {
  mesh: THREE.Mesh;
  baseX: number;
  baseZ: number;
  speedX: number;
  speedZ: number;
}

interface HitSpark {
  mesh: THREE.Mesh;
  velX: number;
  velY: number;
  velZ: number;
  life: number;
  maxLife: number;
}

interface InteractiveChest {
  id: number;
  x: number;
  z: number;
  onPedestal: boolean;
  opened: boolean;
  sector: DungeonSector;
  zone: InteractionZone;
  closedAnchor: THREE.Group;
  openAnchor: THREE.Group;
}

interface PortalLightEntry {
  light: THREE.PointLight;
  baseIntensity: number;
}

interface DungeonSector {
  id: string;
  index: number;
  kind: 'room' | 'corridor';
  roomId: number | null;
  connectedRoomIds: number[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  centerX: number;
  centerZ: number;
  group: THREE.Group;
  active: boolean;
  boxColliders: BoxCollider[];
  circleColliders: CircleCollider[];
  interactionZones: InteractionZone[];
  fireSources: FireSource[];
  flames: AnimatedFlame[];
  portalRings: THREE.Mesh[];
  rotatingCrystals: THREE.Mesh[];
  portalLights: PortalLightEntry[];
  chests: InteractiveChest[];
  enemies: SkeletonEnemy[];
}

export class DungeonMap {
  public readonly group = new THREE.Group();
  public readonly circleColliders: CircleCollider[] = [];
  public readonly boxColliders: BoxCollider[] = [];
  public readonly boundsRadius = 500;
  public readonly enemies: SkeletonEnemy[] = [];

  public readonly floorNumber: number;
  public readonly seed: number;
  public readonly seedCode: string;
  public readonly roomCount: number;
  public readonly spawnPosition = new THREE.Vector3(0, 0, 0);
  public readonly spawnYaw: number;

  private quality: QualitySettings;
  private readonly layout: DungeonLayout;
  private readonly sectors: DungeonSector[] = [];
  private readonly roomSectorMap = new Map<number, DungeonSector>();
  private readonly corridorSectors: DungeonSector[] = [];
  private readonly enemySectorMap = new Map<number, DungeonSector>();
  private readonly enemyMidAccum = new Map<number, number>();
  private readonly activeSectorScratch = new Set<DungeonSector>();
  private activeSectorSignature = '';

  private readonly activeInteractionZones: InteractionZone[] = [];
  private readonly activeFireSources: FireSource[] = [];
  private readonly activeFlames: AnimatedFlame[] = [];
  private readonly activePortalRings: THREE.Mesh[] = [];
  private readonly activeCrystals: THREE.Mesh[] = [];

  private hemiLight!: THREE.HemisphereLight;
  private readonly keyLight: THREE.DirectionalLight;
  private currentShadowMapSize = 2048;
  private readonly lastKeyLightFocus = new THREE.Vector3(Infinity, 0, Infinity);
  private readonly torchLightPool: THREE.PointLight[] = [];
  private readonly torchBestIdx: number[] = [];
  private readonly torchBestDistSq: number[] = [];
  private torchUpdateAccum = Infinity;
  private readonly lastTorchPlayerPos = new THREE.Vector3(Infinity, 0, Infinity);
  private readonly mistLayers: MistLayer[] = [];

  private readonly enemyHitIds = new Map<number, Set<number>>();
  private readonly enemyColliderBuffer: CircleCollider[] = [];
  private readonly lastPlayerPos = new THREE.Vector3();
  private readonly pendingEnemyStrikes: EnemyMeleeStrike[] = [];
  private readonly interactiveChests: InteractiveChest[] = [];
  private readonly lootManager = new LootDropManager();
  private readonly lootRng: () => number;
  private nextChestId = 1;
  private readonly hitSparks: HitSpark[] = [];
  private readonly sparkGeo: THREE.BufferGeometry;
  private readonly sparkMat: THREE.MeshBasicMaterial;

  private readonly emberCount = 190;
  private activeEmberCount = 190;
  private emberPoints!: THREE.Points;
  private emberPositions!: Float32Array;
  private emberSeeds!: Float32Array;

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly ownedClonedTextures: THREE.Texture[] = [];
  private disposed = false;

  private boundsMinX = -20;
  private boundsMaxX = 20;
  private boundsMinZ = -20;
  private boundsMaxZ = 20;

  constructor(
    textures: DungeonTextureSet,
    floorNumber = 1,
    seed?: number,
    quality?: QualitySettings,
  ) {
    this.quality = quality ?? createQualitySettings('high', false);
    this.floorNumber = floorNumber;
    this.layout = generateDungeonLayout(seed);
    this.seed = this.layout.seed;
    this.seedCode = this.layout.seedCode;
    this.lootRng = mulberry32((this.seed ^ 0x51f15e3d) >>> 0);
    this.roomCount = this.layout.rooms.length;
    this.spawnYaw = this.layout.spawnYaw;

    this.sparkGeo = this.trackGeo(new THREE.OctahedronGeometry(0.11, 0));
    this.sparkMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: '#fde68a',
        transparent: true,
        opacity: 0.95,
      }),
    );

    dungeonAssetLibrary.preload([
      'pillar_decorated',
      'torch_mounted',
      'candle_triple',
      'barrel_decorated',
      'crates_stacked',
      'rubble_large',
      'banner_royal',
      'chest_gold',
      'chest_closed',
      'chest_open',
      'coin_gold',
      'bag_gold',
      'potion_health',
      'armor_golden',
      'armor_leather',
      'helmet_knight',
      'shield_golden',
      'sword_claymore',
      'coin_stack',
      'wall_arched',
      'column_broken',
      'candelabrum_tall',
      'cave_wall_rocks',
      'boulder_large',
      'mountain_group_1',
      'mountain_group_2',
    ]);
    skeletonAssetLibrary.preloadAll();

    this.group.add(this.lootManager.group);
    this.computeWorldBounds();
    this.buildSectors();
    this.keyLight = this.buildLighting();
    this.buildArchitecture(textures);
    this.buildSubterraneanFoundations();
    this.buildMountainCavernBackdrop(textures);
    this.buildFeaturesAndProps();
    this.buildSkeletonEnemies();
    this.buildSubterraneanLightShafts(textures);
    this.buildEmberParticles();
    this.applyQuality(this.quality);
    this.updateActiveSectors(
      this.spawnPosition,
      Math.sin(this.spawnYaw),
      Math.cos(this.spawnYaw),
    );
  }

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.ownedGeometries.push(geo);
    return geo;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.ownedMaterials.push(mat);
    return mat;
  }

  private trackTex<T extends THREE.Texture>(tex: T): T {
    this.ownedClonedTextures.push(tex);
    return tex;
  }

  private computeWorldBounds(): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (const r of this.layout.rooms) {
      const rx0 = gridToWorldX(r.gx, this.layout.originGx);
      const rx1 = gridToWorldX(r.gx + r.w, this.layout.originGx);
      const rz0 = gridToWorldZ(r.gz, this.layout.originGz);
      const rz1 = gridToWorldZ(r.gz + r.h, this.layout.originGz);
      minX = Math.min(minX, rx0);
      maxX = Math.max(maxX, rx1);
      minZ = Math.min(minZ, rz0);
      maxZ = Math.max(maxZ, rz1);
    }

    this.boundsMinX = minX - CELL_SIZE * 1.5;
    this.boundsMaxX = maxX + CELL_SIZE * 1.5;
    this.boundsMinZ = minZ - CELL_SIZE * 1.5;
    this.boundsMaxZ = maxZ + CELL_SIZE * 1.5;
  }

  private createSector(
    id: string,
    kind: 'room' | 'corridor',
    roomId: number | null,
    connectedRoomIds: number[],
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
  ): DungeonSector {
    const sectorGroup = new THREE.Group();
    this.group.add(sectorGroup);
    return {
      id,
      index: this.sectors.length,
      kind,
      roomId,
      connectedRoomIds,
      minX,
      maxX,
      minZ,
      maxZ,
      centerX: (minX + maxX) * 0.5,
      centerZ: (minZ + maxZ) * 0.5,
      group: sectorGroup,
      active: true,
      boxColliders: [],
      circleColliders: [],
      interactionZones: [],
      fireSources: [],
      flames: [],
      portalRings: [],
      rotatingCrystals: [],
      portalLights: [],
      chests: [],
      enemies: [],
    };
  }

  private buildSectors(): void {
    for (const room of this.layout.rooms) {
      const minX = gridToWorldX(room.gx, this.layout.originGx);
      const maxX = gridToWorldX(room.gx + room.w, this.layout.originGx);
      const minZ = gridToWorldZ(room.gz, this.layout.originGz);
      const maxZ = gridToWorldZ(room.gz + room.h, this.layout.originGz);
      const sector = this.createSector(
        `room-${room.id}`,
        'room',
        room.id,
        [...room.connections],
        minX,
        maxX,
        minZ,
        maxZ,
      );
      this.sectors.push(sector);
      this.roomSectorMap.set(room.id, sector);
    }

    for (let i = 0; i < this.layout.corridors.length; i++) {
      const cor = this.layout.corridors[i];
      const minX = gridToWorldX(cor.gx, this.layout.originGx);
      const maxX = gridToWorldX(cor.gx + cor.w, this.layout.originGx);
      const minZ = gridToWorldZ(cor.gz, this.layout.originGz);
      const maxZ = gridToWorldZ(cor.gz + cor.h, this.layout.originGz);
      const sector = this.createSector(
        `cor-${i}`,
        'corridor',
        null,
        [cor.fromRoomId, cor.toRoomId],
        minX,
        maxX,
        minZ,
        maxZ,
      );
      this.sectors.push(sector);
      this.corridorSectors.push(sector);
    }
  }

  private sectorContainsPoint(
    sector: DungeonSector,
    wx: number,
    wz: number,
    pad = 0,
  ): boolean {
    return (
      wx >= sector.minX - pad &&
      wx <= sector.maxX + pad &&
      wz >= sector.minZ - pad &&
      wz <= sector.maxZ + pad
    );
  }

  private sectorDistanceSq(
    sector: DungeonSector,
    wx: number,
    wz: number,
  ): number {
    const cx = Math.max(sector.minX, Math.min(wx, sector.maxX));
    const cz = Math.max(sector.minZ, Math.min(wz, sector.maxZ));
    const dx = wx - cx;
    const dz = wz - cz;
    return dx * dx + dz * dz;
  }

  private findSectorForPoint(wx: number, wz: number): DungeonSector {
    for (let i = 0; i < this.sectors.length; i++) {
      const s = this.sectors[i];
      if (s.kind === 'room' && this.sectorContainsPoint(s, wx, wz, 0.35)) {
        return s;
      }
    }
    for (let i = 0; i < this.corridorSectors.length; i++) {
      const s = this.corridorSectors[i];
      if (this.sectorContainsPoint(s, wx, wz, 0.35)) {
        return s;
      }
    }
    let best = this.sectors[0];
    let bestDistSq = Infinity;
    for (let i = 0; i < this.sectors.length; i++) {
      const s = this.sectors[i];
      const dSq = this.sectorDistanceSq(s, wx, wz);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = s;
      }
    }
    return best;
  }

  private findSectorForRect(rect: MergedWallRect): DungeonSector {
    const cx = (rect.minX + rect.maxX) * 0.5;
    const cz = (rect.minZ + rect.maxZ) * 0.5;
    let best = this.sectors[0];
    let bestScore = Infinity;

    for (let i = 0; i < this.sectors.length; i++) {
      const s = this.sectors[i];
      const dx = Math.max(s.minX - rect.maxX, rect.minX - s.maxX, 0);
      const dz = Math.max(s.minZ - rect.maxZ, rect.minZ - s.maxZ, 0);
      const rectDistSq = dx * dx + dz * dz;
      const centerDistSq = this.sectorDistanceSq(s, cx, cz);
      const roomBias = s.kind === 'room' ? -0.05 : 0;
      const score = rectDistSq * 100 + centerDistSq + roomBias;
      if (score < bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  }

  private buildLighting(): THREE.DirectionalLight {
    // Iluminação clara e legível mantendo a paleta fria x âmbar subterrânea
    this.hemiLight = new THREE.HemisphereLight('#9ec0ff', '#4b3d63', 1.38);
    this.group.add(this.hemiLight);

    const keyLight = new THREE.DirectionalLight('#cfe2ff', 1.95);
    keyLight.position.set(18, 24, -14);
    keyLight.castShadow = this.quality.shadowsEnabled;
    this.currentShadowMapSize = this.quality.shadowMapSize;
    keyLight.shadow.mapSize.set(
      this.quality.shadowMapSize,
      this.quality.shadowMapSize,
    );
    keyLight.shadow.camera.near = 2;
    keyLight.shadow.camera.far = 85;
    const d = 32;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0004;
    this.group.add(keyLight);
    this.group.add(keyLight.target);

    const rimLight = new THREE.DirectionalLight('#7c68b8', 0.72);
    rimLight.position.set(-18, -8, 18);
    this.group.add(rimLight);

    // Pool fixo de 6 PointLights quentes sem sombras nem alocações por frame
    for (let i = 0; i < 6; i++) {
      const torchLight = new THREE.PointLight('#ffac5c', 0, 19.5, 1.4);
      torchLight.castShadow = false;
      torchLight.visible = false;
      torchLight.position.set(0, -50, 0);
      this.group.add(torchLight);
      this.torchLightPool.push(torchLight);
    }

    return keyLight;
  }

  private buildArchitecture(textures: DungeonTextureSet): void {
    const stoneWallMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: textures.stoneWallMap,
        color: '#b0c0de',
        roughness: 0.68,
        metalness: 0.1,
      }),
    );

    const lowWallTrimMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#3d4b69',
        roughness: 0.54,
        metalness: 0.2,
      }),
    );

    const darkGoldMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#c4963f',
        roughness: 0.32,
        metalness: 0.8,
      }),
    );

    for (const room of this.layout.rooms) {
      const worldW = room.w * CELL_SIZE;
      const worldH = room.h * CELL_SIZE;
      const floorGeo = this.trackGeo(new THREE.PlaneGeometry(worldW, worldH));

      const floorMap = this.trackTex(textures.stoneFloorMap.clone());
      floorMap.needsUpdate = true;
      floorMap.repeat.set(room.w * 0.5, room.h * 0.5);

      const floorBump = this.trackTex(textures.stoneFloorBump.clone());
      floorBump.needsUpdate = true;
      floorBump.repeat.set(room.w * 0.5, room.h * 0.5);

      const roomMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          map: floorMap,
          bumpMap: floorBump,
          bumpScale: 0.045,
          roughness: 0.58,
          metalness: 0.08,
        }),
      );

      const roomSector = this.roomSectorMap.get(room.id)!;
      const floorMesh = new THREE.Mesh(floorGeo, roomMat);
      floorMesh.rotation.x = -Math.PI / 2;
      floorMesh.position.set(room.centerX, 0, room.centerZ);
      floorMesh.receiveShadow = true;
      roomSector.group.add(floorMesh);

      const trimGeo = this.trackGeo(
        new THREE.RingGeometry(
          Math.min(worldW, worldH) * 0.42,
          Math.min(worldW, worldH) * 0.436,
          room.kind === 'sanctum' ? 8 : 4,
        ),
      );
      const trimMat = this.trackMat(
        new THREE.MeshBasicMaterial({
          color:
            room.kind === 'sanctum'
              ? '#b782f6'
              : room.kind === 'treasure'
                ? '#e0af4c'
                : '#5782c4',
          transparent: true,
          opacity: 0.26,
          depthWrite: false,
        }),
      );
      const ringDecal = new THREE.Mesh(trimGeo, trimMat);
      ringDecal.rotation.x = -Math.PI / 2;
      ringDecal.rotation.z = Math.PI / 4;
      ringDecal.position.set(room.centerX, 0.012, room.centerZ);
      roomSector.group.add(ringDecal);
    }

    for (let i = 0; i < this.layout.corridors.length; i++) {
      const cor = this.layout.corridors[i];
      const corSector = this.corridorSectors[i];
      const worldW = cor.w * CELL_SIZE;
      const worldH = cor.h * CELL_SIZE;
      const corGeo = this.trackGeo(new THREE.PlaneGeometry(worldW, worldH));
      const corMap = this.trackTex(textures.corridorFloorMap.clone());
      corMap.needsUpdate = true;
      corMap.repeat.set(cor.w * 0.5, cor.h * 0.5);

      const corMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          map: corMap,
          roughness: 0.62,
          metalness: 0.12,
        }),
      );

      const cx = gridToWorldX(cor.gx + cor.w * 0.5, this.layout.originGx);
      const cz = gridToWorldZ(cor.gz + cor.h * 0.5, this.layout.originGz);
      const mesh = new THREE.Mesh(corGeo, corMat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(cx, 0, cz);
      mesh.receiveShadow = true;
      corSector.group.add(mesh);
    }

    for (const wRect of this.layout.walls) {
      const sector = this.findSectorForRect(wRect);
      const width = wRect.maxX - wRect.minX;
      const depth = wRect.maxZ - wRect.minZ;
      const height = wRect.lowCutaway ? 1.08 : 3.6;
      const cx = (wRect.minX + wRect.maxX) * 0.5;
      const cz = (wRect.minZ + wRect.maxZ) * 0.5;

      const wallGeo = this.trackGeo(new THREE.BoxGeometry(width, height, depth));
      const wallMesh = new THREE.Mesh(
        wallGeo,
        wRect.lowCutaway ? lowWallTrimMat : stoneWallMat,
      );
      wallMesh.position.set(cx, height * 0.5, cz);
      wallMesh.castShadow = !wRect.lowCutaway;
      wallMesh.receiveShadow = true;
      sector.group.add(wallMesh);

      if (wRect.lowCutaway) {
        const capGeo = this.trackGeo(
          new THREE.BoxGeometry(width + 0.04, 0.12, depth + 0.04),
        );
        const cap = new THREE.Mesh(capGeo, darkGoldMat);
        cap.position.set(cx, height + 0.04, cz);
        sector.group.add(cap);
      } else {
        const topRimGeo = this.trackGeo(
          new THREE.BoxGeometry(width + 0.08, 0.22, depth + 0.08),
        );
        const topRim = new THREE.Mesh(topRimGeo, lowWallTrimMat);
        topRim.position.set(cx, height - 0.06, cz);
        sector.group.add(topRim);
      }

      sector.boxColliders.push({
        minX: wRect.minX,
        maxX: wRect.maxX,
        minZ: wRect.minZ,
        maxZ: wRect.maxZ,
      });
    }
  }

  private buildSubterraneanFoundations(): void {
    const foundationDepth = 13.5;
    const baseMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#222d44',
        roughness: 0.86,
        metalness: 0.08,
      }),
    );
    const ledgeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#334363',
        roughness: 0.7,
        metalness: 0.15,
      }),
    );

    const addFoundationSlab = (
      sector: DungeonSector,
      cx: number,
      cz: number,
      w: number,
      h: number,
    ) => {
      const ledgeGeo = this.trackGeo(
        new THREE.BoxGeometry(w + 0.72, 0.44, h + 0.72),
      );
      const ledge = new THREE.Mesh(ledgeGeo, ledgeMat);
      ledge.position.set(cx, -0.24, cz);
      ledge.receiveShadow = true;
      sector.group.add(ledge);

      const pillarGeo = this.trackGeo(
        new THREE.BoxGeometry(w + 0.42, foundationDepth, h + 0.42),
      );
      const slab = new THREE.Mesh(pillarGeo, baseMat);
      slab.position.set(cx, -foundationDepth * 0.5 - 0.04, cz);
      slab.receiveShadow = true;
      sector.group.add(slab);
    };

    for (const room of this.layout.rooms) {
      addFoundationSlab(
        this.roomSectorMap.get(room.id)!,
        room.centerX,
        room.centerZ,
        room.w * CELL_SIZE,
        room.h * CELL_SIZE,
      );
    }

    for (let i = 0; i < this.layout.corridors.length; i++) {
      const cor = this.layout.corridors[i];
      const cx = gridToWorldX(cor.gx + cor.w * 0.5, this.layout.originGx);
      const cz = gridToWorldZ(cor.gz + cor.h * 0.5, this.layout.originGz);
      addFoundationSlab(
        this.corridorSectors[i],
        cx,
        cz,
        cor.w * CELL_SIZE,
        cor.h * CELL_SIZE,
      );
    }
  }

  private buildMountainCavernBackdrop(textures: DungeonTextureSet): void {
    const midX = (this.boundsMinX + this.boundsMaxX) * 0.5;
    const midZ = (this.boundsMinZ + this.boundsMaxZ) * 0.5;
    const spanX = this.boundsMaxX - this.boundsMinX;
    const spanZ = this.boundsMaxZ - this.boundsMinZ;
    const outerRadius = Math.max(spanX, spanZ) * 0.62;
    const abyssY = -13.5;

    const rockMap = this.trackTex(textures.cavernRockMap.clone());
    rockMap.needsUpdate = true;
    rockMap.repeat.set(34, 34);

    const bedRadius = Math.max(210, outerRadius + 95);
    const cavernBed = new THREE.Mesh(
      this.trackGeo(new THREE.CircleGeometry(bedRadius, 48)),
      this.trackMat(
        new THREE.MeshStandardMaterial({
          map: rockMap,
          color: '#889dc2',
          roughness: 0.92,
          metalness: 0.04,
        }),
      ),
    );
    cavernBed.rotation.x = -Math.PI / 2;
    cavernBed.position.set(midX, abyssY, midZ);
    cavernBed.receiveShadow = true;
    this.group.add(cavernBed);

    const rng = mulberry32(this.seed ^ 0x5f3759df);
    const fissureColors = ['#2e78c9', '#9152bd', '#c46632'];
    for (let i = 0; i < 8; i++) {
      const ang = (i / 8) * Math.PI * 2 + rng() * 0.45;
      const dist = 14 + rng() * (outerRadius + 24);
      const fx = midX + Math.cos(ang) * dist;
      const fz = midZ + Math.sin(ang) * dist;

      const fissure = new THREE.Mesh(
        this.trackGeo(new THREE.RingGeometry(1.8, 3.2 + rng() * 2.2, 12)),
        this.trackMat(
          new THREE.MeshBasicMaterial({
            color: fissureColors[i % fissureColors.length],
            transparent: true,
            opacity: 0.25,
            depthWrite: false,
          }),
        ),
      );
      fissure.rotation.x = -Math.PI / 2;
      fissure.position.set(fx, abyssY + 0.06, fz);
      this.group.add(fissure);
    }

    const mistSpecs: Array<[number, number, string, number, number, number]> = [
      [-9.2, bedRadius * 0.65, '#1f3359', 0.16, 0.24, 0.16],
      [-5.2, bedRadius * 0.55, '#28406e', 0.1, -0.18, 0.22],
    ];
    for (const [my, rad, color, opacity, sx, sz] of mistSpecs) {
      const mist = new THREE.Mesh(
        this.trackGeo(new THREE.CircleGeometry(rad, 36)),
        this.trackMat(
          new THREE.MeshBasicMaterial({
            color,
            transparent: true,
            opacity,
            depthWrite: false,
          }),
        ),
      );
      mist.rotation.x = -Math.PI / 2;
      mist.position.set(midX, my, midZ);
      this.group.add(mist);
      this.mistLayers.push({
        mesh: mist,
        baseX: midX,
        baseZ: midZ,
        speedX: sx,
        speedZ: sz,
      });
    }

    const cliffRockMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#25334d',
        roughness: 0.9,
        metalness: 0.06,
      }),
    );

    const isNearPlayable = (wx: number, wz: number, minRoomPad: number): boolean => {
      for (const r of this.layout.rooms) {
        const rx0 = gridToWorldX(r.gx, this.layout.originGx) - minRoomPad;
        const rx1 = gridToWorldX(r.gx + r.w, this.layout.originGx) + minRoomPad;
        const rz0 = gridToWorldZ(r.gz, this.layout.originGz) - minRoomPad;
        const rz1 = gridToWorldZ(r.gz + r.h, this.layout.originGz) + minRoomPad;
        if (wx >= rx0 && wx <= rx1 && wz >= rz0 && wz <= rz1) return true;
      }
      for (const c of this.layout.corridors) {
        const cx0 = gridToWorldX(c.gx, this.layout.originGx) - minRoomPad;
        const cx1 = gridToWorldX(c.gx + c.w, this.layout.originGx) + minRoomPad;
        const cz0 = gridToWorldZ(c.gz, this.layout.originGz) - minRoomPad;
        const cz1 = gridToWorldZ(c.gz + c.h, this.layout.originGz) + minRoomPad;
        if (wx >= cx0 && wx <= cx1 && wz >= cz0 && wz <= cz1) return true;
      }
      return false;
    };

    const peakCount = 20;
    for (let i = 0; i < peakCount; i++) {
      const t = i / (peakCount - 1);
      const deg = 105 + t * 245;
      const rad = (deg * Math.PI) / 180;
      const ringRadius = outerRadius + 16 + (i % 3) * 8 + rng() * 8;
      const mx = midX + Math.cos(rad) * ringRadius;
      const mz = midZ + Math.sin(rad) * ringRadius;
      if (isNearPlayable(mx, mz, 10)) continue;

      const peakH = 24 + rng() * 16;
      const rotY = rng() * Math.PI * 2;
      const key = i % 2 === 0 ? 'mountain_group_1' : 'mountain_group_2';

      const baseRock = new THREE.Mesh(
        this.trackGeo(new THREE.ConeGeometry(10.5 + rng() * 4.5, peakH * 0.7, 6)),
        cliffRockMat,
      );
      baseRock.position.set(mx, abyssY + peakH * 0.35, mz);
      baseRock.rotation.y = rotY;
      this.group.add(baseRock);

      dungeonAssetLibrary.spawnProp(key, this.group, {
        x: mx,
        y: abyssY,
        z: mz,
        rotY,
        targetHeight: peakH,
        scaleXZ: 1.35,
        castShadow: false,
        receiveShadow: true,
        isDisposed: () => this.disposed,
      });
    }

    const crystalCyanMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#7dd3fc',
        emissive: '#38bdf8',
        emissiveIntensity: 1.1,
        roughness: 0.2,
        metalness: 0.25,
      }),
    );
    const crystalVioletMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#d8b4fe',
        emissive: '#a855f7',
        emissiveIntensity: 1.1,
        roughness: 0.2,
        metalness: 0.25,
      }),
    );

    const isWalkableCell = (gx: number, gz: number): boolean => {
      if (gx < 0 || gz < 0 || gx >= GRID_SIZE || gz >= GRID_SIZE) return false;
      const cell = this.layout.grid[gz * GRID_SIZE + gx];
      return cell === CELL_ROOM || cell === CELL_CORRIDOR;
    };

    const blocksCameraBehind = (wx: number, wz: number): boolean => {
      const gx = Math.round(wx / CELL_SIZE + this.layout.originGx);
      const gz = Math.round(wz / CELL_SIZE + this.layout.originGz);
      for (let dz = -6; dz <= 1; dz++) {
        for (let dx = -6; dx <= 1; dx++) {
          if (isWalkableCell(gx + dx, gz + dz)) return true;
        }
      }
      return false;
    };

    let placedProps = 0;
    for (let attempt = 0; attempt < 110 && placedProps < 38; attempt++) {
      const wx = this.boundsMinX - 18 + rng() * (spanX + 36);
      const wz = this.boundsMinZ - 18 + rng() * (spanZ + 36);

      if (isNearPlayable(wx, wz, 5.5)) continue;

      const onCamForeground = blocksCameraBehind(wx, wz);
      const maxTopY = onCamForeground ? -1.15 : 4.6;
      const plateauH = 6.8 + rng() * 5.4;
      const topY = Math.min(maxTopY, abyssY + plateauH + 1.8);

      const spireRadius = 1.8 + rng() * 2.1;
      const spireH = topY - abyssY;
      const spire = new THREE.Mesh(
        this.trackGeo(
          new THREE.CylinderGeometry(spireRadius * 0.72, spireRadius * 1.2, spireH, 7),
        ),
        cliffRockMat,
      );
      spire.position.set(wx, abyssY + spireH * 0.5, wz);
      spire.rotation.y = rng() * Math.PI * 2;
      spire.receiveShadow = true;
      this.group.add(spire);

      const roll = rng();
      if (roll < 0.42) {
        dungeonAssetLibrary.spawnProp('boulder_large', this.group, {
          x: wx,
          y: topY - 0.3,
          z: wz,
          rotY: rng() * Math.PI * 2,
          targetHeight: onCamForeground ? 1.1 : 2.8 + rng() * 1.9,
          castShadow: false,
          receiveShadow: true,
          isDisposed: () => this.disposed,
        });
      } else if (roll < 0.68 && !onCamForeground) {
        dungeonAssetLibrary.spawnProp('cave_wall_rocks', this.group, {
          x: wx,
          y: topY - 0.2,
          z: wz,
          rotY: rng() * Math.PI * 2,
          targetHeight: 3.6 + rng() * 2.4,
          castShadow: false,
          receiveShadow: true,
          isDisposed: () => this.disposed,
        });
      } else if (roll < 0.84 && !onCamForeground) {
        dungeonAssetLibrary.spawnProp('column_broken', this.group, {
          x: wx,
          y: topY - 0.1,
          z: wz,
          rotY: rng() * Math.PI * 2,
          targetHeight: 2.5 + rng() * 1.3,
          castShadow: false,
          receiveShadow: true,
          isDisposed: () => this.disposed,
        });
      } else {
        const cH = onCamForeground ? 1.0 : 1.8 + rng() * 1.4;
        const crystal = new THREE.Mesh(
          this.trackGeo(new THREE.OctahedronGeometry(cH * 0.4, 0)),
          placedProps % 2 === 0 ? crystalCyanMat : crystalVioletMat,
        );
        crystal.scale.set(0.75, 1.65, 0.75);
        crystal.position.set(wx, topY + cH * 0.48, wz);
        crystal.rotation.y = rng() * Math.PI;
        this.group.add(crystal);
      }

      placedProps++;
    }
  }

  private buildFeaturesAndProps(): void {
    const stoneDarkMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#394661',
        roughness: 0.62,
        metalness: 0.16,
      }),
    );
    const goldMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#d4a348',
        roughness: 0.28,
        metalness: 0.85,
      }),
    );
    const steelMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#6b7c9c',
        roughness: 0.4,
        metalness: 0.72,
      }),
    );

    const rng = mulberry32(this.seed ^ 0xa511e9b3);
    this.mountHighWallDecorations(rng);
    let bonusChestBudget = 2;

    for (let i = 0; i < this.layout.rooms.length; i++) {
      const room = this.layout.rooms[i];
      const sector = this.roomSectorMap.get(room.id)!;
      const halfW = room.w * CELL_SIZE * 0.5;
      const halfH = room.h * CELL_SIZE * 0.5;

      if (room.kind === 'entrance') {
        this.buildEntranceRoom(room, sector, stoneDarkMat, goldMat);
      } else if (room.kind === 'sanctum') {
        this.buildSanctumRoom(room, sector, stoneDarkMat, goldMat);
      } else if (room.kind === 'treasure') {
        this.buildTreasurePedestal(room, sector, stoneDarkMat, goldMat);
      } else if (
        room.kind === 'chamber' &&
        bonusChestBudget > 0 &&
        room.w >= 9 &&
        room.h >= 9 &&
        rng() < 0.72
      ) {
        const chestX = room.centerX + (rng() < 0.5 ? -2.2 : 2.2);
        const chestZ = room.centerZ + (rng() < 0.5 ? -2.2 : 2.2);
        if (!this.isNearRoomCorridor(room.id, chestX, chestZ, 2.8)) {
          sector.circleColliders.push({ x: chestX, z: chestZ, radius: 0.65 });
          this.createInteractiveChest(
            chestX,
            chestZ,
            0,
            rng() * Math.PI * 2,
            false,
            goldMat,
            sector,
          );
          bonusChestBudget--;
        }
      }

      // Colunas decoradas nos 4 cantos internos de salas amplas (>= 8x8), evitando aberturas de corredor
      if (room.kind !== 'entrance' && room.w >= 8 && room.h >= 8) {
        const pxOff = halfW - 2.8;
        const pzOff = halfH - 2.8;
        const corners: Array<[number, number]> = [
          [room.centerX - pxOff, room.centerZ - pzOff],
          [room.centerX + pxOff, room.centerZ - pzOff],
          [room.centerX - pxOff, room.centerZ + pzOff],
          [room.centerX + pxOff, room.centerZ + pzOff],
        ];
        for (const [cx, cz] of corners) {
          if (!this.isNearRoomCorridor(room.id, cx, cz, 3.6)) {
            this.addDecoratedPillar(cx, cz, stoneDarkMat, goldMat, sector);
          }
        }
      }

      // Dois braseiros em cantos opostos nas salas amplas para iluminação quente uniforme
      this.addBrazier(
        room.centerX - halfW + 1.8,
        room.centerZ - halfH + 1.8,
        steelMat,
        i * 1.37,
        sector,
      );
      if (room.w >= 8 && room.kind !== 'entrance') {
        this.addBrazier(
          room.centerX + halfW - 1.8,
          room.centerZ + halfH - 1.8,
          steelMat,
          i * 1.37 + 2.1,
          sector,
        );
      }

      if (room.kind === 'chamber' || room.kind === 'entrance') {
        this.populateRoomCorners(room, sector, rng);
      }
    }
  }

  private isNearRoomCorridor(
    roomId: number,
    wx: number,
    wz: number,
    threshold: number,
  ): boolean {
    for (const cor of this.layout.corridors) {
      if (cor.fromRoomId !== roomId && cor.toRoomId !== roomId) continue;
      const cx = gridToWorldX(cor.gx + cor.w * 0.5, this.layout.originGx);
      const cz = gridToWorldZ(cor.gz + cor.h * 0.5, this.layout.originGz);
      if (Math.hypot(wx - cx, wz - cz) < threshold) return true;
    }
    return false;
  }

  private mountHighWallDecorations(rng: () => number): void {
    const wallMountSpots: Array<{
      x: number;
      z: number;
      rotY: number;
    }> = [];

    for (let gz = 1; gz < GRID_SIZE - 1; gz++) {
      for (let gx = 1; gx < GRID_SIZE - 1; gx++) {
        if (this.layout.grid[gz * GRID_SIZE + gx] !== CELL_WALL_HIGH) continue;

        const roomEast = this.layout.grid[gz * GRID_SIZE + (gx + 1)] === CELL_ROOM;
        const roomSouth = this.layout.grid[(gz + 1) * GRID_SIZE + gx] === CELL_ROOM;

        if (roomSouth && !roomEast) {
          wallMountSpots.push({
            x: gridToWorldX(gx + 0.5, this.layout.originGx),
            z: gridToWorldZ(gz + 1, this.layout.originGz) + 0.08,
            rotY: 0,
          });
        } else if (roomEast && !roomSouth) {
          wallMountSpots.push({
            x: gridToWorldX(gx + 1, this.layout.originGx) + 0.08,
            z: gridToWorldZ(gz + 0.5, this.layout.originGz),
            rotY: Math.PI * 0.5,
          });
        }
      }
    }

    const placed: Array<{ x: number; z: number }> = [];
    for (let i = 0; i < wallMountSpots.length; i++) {
      const spot = wallMountSpots[i];
      let tooClose = false;
      for (const p of placed) {
        if (Math.hypot(spot.x - p.x, spot.z - p.z) < 5.0) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;
      placed.push({ x: spot.x, z: spot.z });

      if (placed.length % 2 === 1) {
        const sector = this.findSectorForPoint(spot.x, spot.z);
        dungeonAssetLibrary.spawnProp('torch_mounted', sector.group, {
          x: spot.x,
          y: 1.78,
          z: spot.z,
          rotY: spot.rotY,
          targetHeight: 0.96,
          castShadow: false,
          receiveShadow: true,
          isDisposed: () => this.disposed,
        });

        const fwdX = Math.sin(spot.rotY) * 0.24;
        const fwdZ = Math.cos(spot.rotY) * 0.24;
        const flame = this.createFlameMesh(0.13, 0.34, i * 0.9, sector);
        flame.position.set(spot.x + fwdX, 2.58, spot.z + fwdZ);
        sector.group.add(flame);

        sector.fireSources.push({
          x: spot.x + fwdX,
          y: 2.58,
          z: spot.z + fwdZ,
          phase: i * 1.1,
          baseIntensity: 3.1,
        });
      } else {
        const sector = this.findSectorForPoint(spot.x, spot.z);
        dungeonAssetLibrary.spawnProp('banner_royal', sector.group, {
          x: spot.x,
          y: 0.95 + rng() * 0.15,
          z: spot.z,
          rotY: spot.rotY,
          targetHeight: 1.9,
          castShadow: false,
          receiveShadow: true,
          isDisposed: () => this.disposed,
        });
      }
    }
  }

  private populateRoomCorners(
    room: DungeonRoom,
    sector: DungeonSector,
    rng: () => number,
  ): void {
    const halfW = room.w * CELL_SIZE * 0.5;
    const halfH = room.h * CELL_SIZE * 0.5;
    const cornerCandidates: Array<[number, number, number]> = [
      [room.centerX - halfW + 1.15, room.centerZ + halfH - 1.15, Math.PI * 0.25],
      [room.centerX + halfW - 1.15, room.centerZ + halfH - 1.15, -Math.PI * 0.25],
      [room.centerX + halfW - 1.15, room.centerZ - halfH + 1.15, -Math.PI * 0.75],
    ];

    const keys = [
      'barrel_decorated',
      'crates_stacked',
      'rubble_large',
      'column_broken',
    ] as const;

    let count = 0;
    for (const [px, pz, rotY] of cornerCandidates) {
      if (count >= 2) break;
      if (rng() > 0.7) continue;
      if (this.isNearRoomCorridor(room.id, px, pz, 4.6)) continue;

      let overlapsFeature = false;
      for (const z of sector.interactionZones) {
        if (Math.hypot(px - z.x, pz - z.z) < 2.4) overlapsFeature = true;
      }
      for (const c of sector.circleColliders) {
        if (Math.hypot(px - c.x, pz - c.z) < 1.8) overlapsFeature = true;
      }
      if (overlapsFeature) continue;

      const chosen = keys[Math.floor(rng() * keys.length)];
      const isRubble = chosen === 'rubble_large';
      dungeonAssetLibrary.spawnProp(chosen, sector.group, {
        x: px,
        y: 0,
        z: pz,
        rotY: rotY + (rng() - 0.5) * 0.4,
        targetHeight: isRubble ? 0.68 : chosen === 'crates_stacked' ? 1.4 : 1.2,
        castShadow: true,
        receiveShadow: true,
        isDisposed: () => this.disposed,
      });

      if (!isRubble) {
        sector.circleColliders.push({ x: px, z: pz, radius: 0.55 });
      }
      count++;
    }
  }

  private buildEntranceRoom(
    room: DungeonRoom,
    sector: DungeonSector,
    stoneMat: THREE.Material,
    goldMat: THREE.Material,
  ): void {
    const arrivalRing = new THREE.Mesh(
      this.trackGeo(new THREE.RingGeometry(1.3, 1.58, 32)),
      this.trackMat(
        new THREE.MeshBasicMaterial({
          color: '#79bdff',
          transparent: true,
          opacity: 0.52,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      ),
    );
    arrivalRing.rotation.x = -Math.PI / 2;
    arrivalRing.position.set(room.centerX, 0.02, room.centerZ);
    sector.group.add(arrivalRing);

    const nextRoom =
      this.layout.rooms[room.connections[0]] ?? this.layout.rooms[1] ?? room;
    let dirX = nextRoom.centerX - room.centerX;
    let dirZ = nextRoom.centerZ - room.centerZ;
    const len = Math.hypot(dirX, dirZ) || 1;
    dirX /= len;
    dirZ /= len;

    const px = room.centerX - dirX * 5.2;
    const pz = room.centerZ - dirZ * 5.2;
    const facingYaw = Math.atan2(dirX, dirZ);

    const portal = this.createArcanePortalMesh(
      '#58a8ff',
      '#8ad6ff',
      stoneMat,
      goldMat,
      true,
      sector,
    );
    portal.position.set(px, 0, pz);
    portal.rotation.y = facingYaw;
    sector.group.add(portal);

    const perpX = Math.cos(facingYaw) * 1.75;
    const perpZ = -Math.sin(facingYaw) * 1.75;
    for (const side of [-1, 1]) {
      const cx = px + perpX * side;
      const cz = pz + perpZ * side;
      dungeonAssetLibrary.spawnProp('candelabrum_tall', sector.group, {
        x: cx,
        y: 0,
        z: cz,
        rotY: facingYaw,
        targetHeight: 1.95,
        castShadow: true,
        receiveShadow: true,
        isDisposed: () => this.disposed,
      });
      sector.fireSources.push({
        x: cx,
        y: 1.95,
        z: cz,
        phase: side * 0.8,
        baseIntensity: 2.6,
      });
    }

    sector.interactionZones.push({
      x: px,
      z: pz,
      radiusSq: 2.4 * 2.4,
      label: 'Portal da Alvorada — Retornar ao Salão Real',
      action: 'exit-dungeon',
      actionLabel: 'Voltar ao Salão',
    });
  }

  private buildSanctumRoom(
    room: DungeonRoom,
    sector: DungeonSector,
    stoneMat: THREE.Material,
    goldMat: THREE.Material,
  ): void {
    const parentId = room.connections[0] ?? 0;
    const parent = this.layout.rooms[parentId] ?? this.layout.rooms[0];

    const dx = room.centerX - parent.centerX;
    const dz = room.centerZ - parent.centerZ;
    const len = Math.hypot(dx, dz) || 1;
    const fwdX = dx / len;
    const fwdZ = dz / len;

    // Empurra os marcos para o fundo da grande arena do Santuário, deixando o centro para o Campeão Esqueleto
    const backAnchorX = room.centerX + fwdX * 3.4;
    const backAnchorZ = room.centerZ + fwdZ * 3.4;

    const sepAlongX = Math.abs(dz) >= Math.abs(dx);
    const halfSpan = 3.8;

    const riftX = backAnchorX + (sepAlongX ? -halfSpan : 0);
    const riftZ = backAnchorZ + (sepAlongX ? 0 : -halfSpan);

    const sealX = backAnchorX + (sepAlongX ? halfSpan : 0);
    const sealZ = backAnchorZ + (sepAlongX ? 0 : halfSpan);

    const rift = this.createArcanePortalMesh(
      '#b366ff',
      '#e2b6ff',
      stoneMat,
      goldMat,
      true,
      sector,
    );
    rift.position.set(riftX, 0, riftZ);
    rift.rotation.y = Math.atan2(parent.centerX - riftX, parent.centerZ - riftZ);
    sector.group.add(rift);

    dungeonAssetLibrary.spawnProp('candle_triple', sector.group, {
      x: riftX + (sepAlongX ? -1.45 : 0),
      y: 0,
      z: riftZ + (sepAlongX ? 0 : -1.45),
      rotY: 0,
      targetHeight: 0.55,
      castShadow: false,
      receiveShadow: true,
      isDisposed: () => this.disposed,
    });

    sector.interactionZones.push({
      x: riftX,
      z: riftZ,
      radiusSq: 2.3 * 2.3,
      label: 'Fenda Abissal — Profundezas Instáveis',
      action: 'next-dungeon-floor',
      actionLabel: `Descer ao Andar ${this.floorNumber + 1}`,
    });

    const sealGroup = new THREE.Group();
    sealGroup.position.set(sealX, 0, sealZ);

    const dais = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(1.15, 1.32, 0.24, 16)),
      stoneMat,
    );
    dais.position.y = 0.12;
    dais.receiveShadow = true;
    sealGroup.add(dais);

    const pedestal = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.45, 0.58, 0.95, 8)),
      goldMat,
    );
    pedestal.position.y = 0.72;
    pedestal.castShadow = true;
    sealGroup.add(pedestal);

    const crystal = new THREE.Mesh(
      this.trackGeo(new THREE.OctahedronGeometry(0.42, 0)),
      this.trackMat(
        new THREE.MeshStandardMaterial({
          color: '#7cc5ff',
          emissive: '#38bdf8',
          emissiveIntensity: 1.35,
          roughness: 0.15,
          metalness: 0.2,
        }),
      ),
    );
    crystal.position.y = 1.65;
    sealGroup.add(crystal);
    sector.rotatingCrystals.push(crystal);

    sector.group.add(sealGroup);
    sector.circleColliders.push({ x: sealX, z: sealZ, radius: 0.65 });

    sector.interactionZones.push({
      x: sealX,
      z: sealZ,
      radiusSq: 2.3 * 2.3,
      label: 'Selo da Alvorada — Retornar à Home',
      action: 'exit-dungeon',
      actionLabel: 'Voltar ao Salão',
    });
  }

  private buildTreasurePedestal(
    room: DungeonRoom,
    sector: DungeonSector,
    stoneMat: THREE.Material,
    goldMat: THREE.Material,
  ): void {
    const pedGroup = new THREE.Group();
    pedGroup.position.set(room.centerX, 0, room.centerZ);

    const base = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(1.25, 1.48, 0.24, 14)),
      stoneMat,
    );
    base.position.y = 0.12;
    base.receiveShadow = true;
    pedGroup.add(base);

    const trim = new THREE.Mesh(
      this.trackGeo(new THREE.TorusGeometry(1.22, 0.045, 8, 24)),
      goldMat,
    );
    trim.rotation.x = Math.PI / 2;
    trim.position.y = 0.24;
    pedGroup.add(trim);

    sector.group.add(pedGroup);
    sector.circleColliders.push({ x: room.centerX, z: room.centerZ, radius: 0.85 });

    this.createInteractiveChest(
      room.centerX,
      room.centerZ,
      0.24,
      Math.PI * 0.25,
      true,
      goldMat,
      sector,
    );

    dungeonAssetLibrary.spawnProp('coin_stack', pedGroup, {
      x: -0.82,
      y: 0.24,
      z: 0.56,
      rotY: 0.5,
      targetHeight: 0.44,
      castShadow: true,
      receiveShadow: true,
      isDisposed: () => this.disposed,
    });

    dungeonAssetLibrary.spawnProp('candle_triple', pedGroup, {
      x: 0.82,
      y: 0.24,
      z: -0.52,
      rotY: -0.4,
      targetHeight: 0.48,
      castShadow: false,
      receiveShadow: true,
      isDisposed: () => this.disposed,
    });

    sector.fireSources.push({
      x: room.centerX + 0.82,
      y: 0.85,
      z: room.centerZ - 0.52,
      phase: 2.1,
      baseIntensity: 2.9,
    });
  }

  private createInteractiveChest(
    x: number,
    z: number,
    baseY: number,
    rotY: number,
    onPedestal: boolean,
    goldMat: THREE.Material,
    sector: DungeonSector,
  ): void {
    const chestId = this.nextChestId++;
    const closedAnchor = new THREE.Group();
    closedAnchor.position.set(x, baseY, z);
    closedAnchor.rotation.y = rotY;
    sector.group.add(closedAnchor);

    const openAnchor = new THREE.Group();
    openAnchor.position.set(x, baseY, z);
    openAnchor.rotation.y = rotY;
    openAnchor.visible = false;
    sector.group.add(openAnchor);

    const makeFallback = (opened: boolean) => {
      const fb = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(0.92, opened ? 0.42 : 0.64, 0.62)),
        goldMat,
      );
      fb.position.y = opened ? 0.21 : 0.32;
      fb.castShadow = true;
      return fb;
    };

    dungeonAssetLibrary.spawnProp('chest_closed', closedAnchor, {
      x: 0,
      y: 0,
      z: 0,
      rotY: 0,
      targetHeight: 0.92,
      castShadow: true,
      receiveShadow: true,
      isDisposed: () => this.disposed,
      onMissingFallback: () => makeFallback(false),
    });

    dungeonAssetLibrary.spawnProp('chest_open', openAnchor, {
      x: 0,
      y: 0,
      z: 0,
      rotY: 0,
      targetHeight: 0.98,
      castShadow: true,
      receiveShadow: true,
      isDisposed: () => this.disposed,
      onMissingFallback: () => makeFallback(true),
    });

    const zoneRadius = onPedestal ? 2.55 : 2.25;
    const zone: InteractionZone = {
      x,
      z,
      radiusSq: zoneRadius * zoneRadius,
      label: onPedestal ? 'Baú Real de Relíquias' : 'Baú Antigo',
      actionLabel: 'Abrir Baú',
      action: 'open-chest',
      targetId: chestId,
    };
    sector.interactionZones.push(zone);

    const chest: InteractiveChest = {
      id: chestId,
      x,
      z,
      onPedestal,
      opened: false,
      sector,
      zone,
      closedAnchor,
      openAnchor,
    };
    sector.chests.push(chest);
    this.interactiveChests.push(chest);
  }

  private buildSkeletonEnemies(): void {
    const rng = mulberry32(this.seed ^ 0x3c6ef372);
    let nextEnemyId = 1;

    const addEnemy = (
      sector: DungeonSector,
      archetype: SkeletonArchetype,
      x: number,
      z: number,
      yaw: number,
    ) => {
      const enemy = new SkeletonEnemy(nextEnemyId++, archetype, x, z, yaw);
      this.enemies.push(enemy);
      sector.enemies.push(enemy);
      this.enemySectorMap.set(enemy.id, sector);
      this.group.add(enemy.group);
    };

    for (const room of this.layout.rooms) {
      if (room.kind === 'entrance') continue;
      const sector = this.roomSectorMap.get(room.id)!;

      if (room.kind === 'sanctum') {
        const parent = this.layout.rooms[room.connections[0] ?? 0] ?? this.layout.rooms[0];
        const faceYaw = Math.atan2(
          parent.centerX - room.centerX,
          parent.centerZ - room.centerZ,
        );
        addEnemy(sector, 'champion', room.centerX - Math.sin(faceYaw) * 0.8, room.centerZ - Math.cos(faceYaw) * 0.8, faceYaw);

        const perpX = Math.cos(faceYaw) * 3.4;
        const perpZ = -Math.sin(faceYaw) * 3.4;
        addEnemy(sector, 'warrior', room.centerX + perpX, room.centerZ + perpZ, faceYaw);
        addEnemy(sector, 'rogue', room.centerX - perpX, room.centerZ - perpZ, faceYaw);
        continue;
      }

      if (room.kind === 'treasure') {
        const guardCount = 3 + (rng() > 0.55 ? 1 : 0);
        const archetypes: SkeletonArchetype[] = ['warrior', 'rogue', 'minion', 'rogue'];
        const baseAngle = rng() * Math.PI * 2;
        for (let i = 0; i < guardCount; i++) {
          const ang = baseAngle + (i / guardCount) * Math.PI * 2;
          const dist = 3.8 + rng() * 0.9;
          const ex = room.centerX + Math.cos(ang) * dist;
          const ez = room.centerZ + Math.sin(ang) * dist;
          addEnemy(sector, archetypes[i % archetypes.length], ex, ez, ang + Math.PI);
        }
        continue;
      }

      // Salas de câmara amplas (8..11 células): 3 a 5 esqueletos patrulhando
      const count = 3 + Math.floor(rng() * 3);
      const pool: SkeletonArchetype[] = ['minion', 'minion', 'rogue', 'warrior'];
      const baseAngle = rng() * Math.PI * 2;
      for (let i = 0; i < count; i++) {
        const ang = baseAngle + (i / count) * Math.PI * 2 + (rng() - 0.5) * 0.4;
        const dist = 3.2 + rng() * 2.8;
        const ex = room.centerX + Math.cos(ang) * dist;
        const ez = room.centerZ + Math.sin(ang) * dist;
        const chosen = pool[Math.floor(rng() * pool.length)];
        addEnemy(sector, chosen, ex, ez, rng() * Math.PI * 2);
      }
    }
  }

  private createArcanePortalMesh(
    lightColor: string,
    ringColor: string,
    stoneMat: THREE.Material,
    goldMat: THREE.Material,
    withLight: boolean,
    sector: DungeonSector,
  ): THREE.Group {
    const g = new THREE.Group();

    const plinth = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(1.38, 1.56, 0.2, 16)),
      stoneMat,
    );
    plinth.position.y = 0.1;
    plinth.receiveShadow = true;
    g.add(plinth);

    for (const side of [-1, 1]) {
      const pillar = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(0.36, 2.75, 0.36)),
        stoneMat,
      );
      pillar.position.set(side * 0.96, 1.48, 0);
      pillar.castShadow = true;
      g.add(pillar);

      const cap = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(0.46, 0.16, 0.46)),
        goldMat,
      );
      cap.position.set(side * 0.96, 2.9, 0);
      g.add(cap);
    }

    const lintel = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(2.45, 0.36, 0.48)),
      stoneMat,
    );
    lintel.position.set(0, 3.12, 0);
    lintel.castShadow = true;
    g.add(lintel);

    const vortexRing = new THREE.Mesh(
      this.trackGeo(new THREE.TorusGeometry(0.76, 0.065, 10, 28)),
      this.trackMat(
        new THREE.MeshBasicMaterial({
          color: ringColor,
          transparent: true,
          opacity: 0.92,
        }),
      ),
    );
    vortexRing.position.set(0, 1.58, 0);
    g.add(vortexRing);
    sector.portalRings.push(vortexRing);

    const core = new THREE.Mesh(
      this.trackGeo(new THREE.CircleGeometry(0.66, 24)),
      this.trackMat(
        new THREE.MeshBasicMaterial({
          color: lightColor,
          transparent: true,
          opacity: 0.4,
          side: THREE.DoubleSide,
        }),
      ),
    );
    core.position.set(0, 1.58, 0);
    g.add(core);

    if (withLight) {
      const baseIntensity = 3.4;
      const light = new THREE.PointLight(lightColor, baseIntensity, 14.0, 1.45);
      light.castShadow = false;
      light.position.set(0, 1.9, 0.8);
      g.add(light);
      sector.portalLights.push({ light, baseIntensity });
    }

    return g;
  }

  private addDecoratedPillar(
    x: number,
    z: number,
    stoneMat: THREE.Material,
    goldMat: THREE.Material,
    sector: DungeonSector,
  ): void {
    dungeonAssetLibrary.spawnProp('pillar_decorated', sector.group, {
      x,
      y: 0,
      z,
      rotY: 0,
      targetHeight: 3.35,
      castShadow: true,
      receiveShadow: true,
      isDisposed: () => this.disposed,
      onMissingFallback: () => {
        const g = new THREE.Group();
        const shaft = new THREE.Mesh(
          this.trackGeo(new THREE.CylinderGeometry(0.32, 0.38, 2.8, 10)),
          stoneMat,
        );
        shaft.position.y = 1.4;
        shaft.castShadow = true;
        g.add(shaft);
        const cap = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(0.9, 0.2, 0.9)),
          goldMat,
        );
        cap.position.y = 2.85;
        g.add(cap);
        return g;
      },
    });
    sector.circleColliders.push({ x, z, radius: 0.56 });
  }

  private createFlameMesh(
    radius: number,
    height: number,
    phase: number,
    sector: DungeonSector,
  ): THREE.Mesh {
    const flame = new THREE.Mesh(
      this.trackGeo(new THREE.ConeGeometry(radius, height, 6)),
      this.trackMat(
        new THREE.MeshBasicMaterial({
          color: '#ffb05c',
          transparent: true,
          opacity: 0.94,
        }),
      ),
    );
    sector.flames.push({
      mesh: flame,
      baseScaleY: 1,
      phase,
    });
    return flame;
  }

  private addBrazier(
    x: number,
    z: number,
    metalMat: THREE.Material,
    phase: number,
    sector: DungeonSector,
  ): void {
    const bGroup = new THREE.Group();
    bGroup.position.set(x, 0, z);

    const bowl = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.36, 0.22, 0.56, 8)),
      metalMat,
    );
    bowl.position.y = 0.28;
    bowl.castShadow = true;
    bGroup.add(bowl);

    const flame = this.createFlameMesh(0.24, 0.64, phase, sector);
    flame.position.y = 0.85;
    bGroup.add(flame);

    sector.fireSources.push({
      x,
      y: 1.35,
      z,
      phase,
      baseIntensity: 3.6,
    });

    sector.group.add(bGroup);
    sector.circleColliders.push({ x, z, radius: 0.38 });
  }

  private buildSubterraneanLightShafts(textures: DungeonTextureSet): void {
    const shaftDir = new THREE.Vector3(-16, -20, 12).normalize();
    const downAxis = new THREE.Vector3(0, -1, 0);

    const shaftTargets = this.layout.rooms.filter(
      (r) => r.kind === 'entrance' || r.kind === 'treasure' || r.kind === 'sanctum',
    );

    const shaftMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        map: textures.lightShaftMap,
        color: '#a8d2ff',
        transparent: true,
        opacity: 0.16,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );

    const floorGlowMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: '#a8d2ff',
        transparent: true,
        opacity: 0.14,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );

    for (const room of shaftTargets) {
      const sector = this.roomSectorMap.get(room.id)!;
      const originX = room.centerX - shaftDir.x * 9.5;
      const originY = -shaftDir.y * 9.5;
      const originZ = room.centerZ - shaftDir.z * 9.5;

      const beamGroup = new THREE.Group();
      beamGroup.position.set(originX, originY, originZ);
      beamGroup.quaternion.setFromUnitVectors(downAxis, shaftDir);

      const p1 = new THREE.Mesh(
        this.trackGeo(new THREE.PlaneGeometry(4.0, 14.0)),
        shaftMat,
      );
      p1.position.y = -7.0;
      beamGroup.add(p1);

      const p2 = new THREE.Mesh(
        this.trackGeo(new THREE.PlaneGeometry(4.0, 14.0)),
        shaftMat,
      );
      p2.position.y = -7.0;
      p2.rotation.y = Math.PI * 0.5;
      beamGroup.add(p2);

      sector.group.add(beamGroup);

      const floorPatch = new THREE.Mesh(
        this.trackGeo(new THREE.CircleGeometry(2.6, 20)),
        floorGlowMat,
      );
      floorPatch.rotation.x = -Math.PI / 2;
      floorPatch.position.set(room.centerX, 0.014, room.centerZ);
      sector.group.add(floorPatch);
    }
  }

  private buildEmberParticles(): void {
    const geo = this.trackGeo(new THREE.BufferGeometry());
    this.emberPositions = new Float32Array(this.emberCount * 3);
    this.emberSeeds = new Float32Array(this.emberCount);

    const spanX = this.boundsMaxX - this.boundsMinX + 26;
    const spanZ = this.boundsMaxZ - this.boundsMinZ + 26;

    for (let i = 0; i < this.emberCount; i++) {
      this.emberPositions[i * 3 + 0] = this.boundsMinX - 13 + Math.random() * spanX;
      this.emberPositions[i * 3 + 1] = -4.5 + Math.random() * 10.0;
      this.emberPositions[i * 3 + 2] = this.boundsMinZ - 13 + Math.random() * spanZ;
      this.emberSeeds[i] = Math.random() * Math.PI * 2;
    }

    geo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.emberPositions, 3),
    );

    const mat = this.trackMat(
      new THREE.PointsMaterial({
        color: '#afd6ff',
        size: 0.1,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );

    this.emberPoints = new THREE.Points(geo, mat);
    this.group.add(this.emberPoints);
  }

  public getAliveEnemyColliders(): readonly CircleCollider[] {
    this.enemyColliderBuffer.length = 0;
    const fullRadiusSq = this.quality.enemyFullRadius * this.quality.enemyFullRadius;
    for (let i = 0; i < this.enemies.length; i++) {
      const e = this.enemies[i];
      if (!e.group.visible || !e.isAlive()) continue;
      if (this.distanceToPlayerSq(e) <= fullRadiusSq) {
        this.enemyColliderBuffer.push({
          x: e.group.position.x,
          z: e.group.position.z,
          radius: e.radius * 0.85,
        });
      }
    }
    return this.enemyColliderBuffer;
  }

  public applyPlayerHitboxes(hitboxes: readonly PlayerAttackHitbox[]): void {
    if (hitboxes.length === 0) return;

    const hitRadiusSq = this.quality.enemyMidRadius * this.quality.enemyMidRadius;
    for (let h = 0; h < hitboxes.length; h++) {
      const hb = hitboxes[h];
      for (let i = 0; i < this.enemies.length; i++) {
        const enemy = this.enemies[i];
        if (!enemy.group.visible || !enemy.isAlive()) continue;
        if (this.distanceToPlayerSq(enemy) > hitRadiusSq) continue;

        let seenIds = this.enemyHitIds.get(enemy.id);
        if (seenIds?.has(hb.id)) continue;

        const dx = enemy.group.position.x - hb.originX;
        const dz = enemy.group.position.z - hb.originZ;
        const reach = hb.radius + enemy.radius;
        const distSq = dx * dx + dz * dz;
        if (distSq > reach * reach) continue;

        const dist = Math.sqrt(distSq);
        const nx = dist > 1e-4 ? dx / dist : hb.dirX;
        const nz = dist > 1e-4 ? dz / dist : hb.dirZ;

        if (hb.type === 'arc' && dist > 0.35) {
          const dot = nx * hb.dirX + nz * hb.dirZ;
          if (dot < hb.minDot) continue;
        }

        if (!seenIds) {
          seenIds = new Set<number>();
          this.enemyHitIds.set(enemy.id, seenIds);
        }
        seenIds.add(hb.id);

        enemy.takeDamage(hb.damage, nx, nz, hb.knockback);
        this.spawnHitSparks(enemy.group.position.x, 1.05, enemy.group.position.z);
      }
    }
  }

  private spawnHitSparks(x: number, y: number, z: number): void {
    for (let i = 0; i < 6; i++) {
      const mesh = new THREE.Mesh(this.sparkGeo, this.sparkMat);
      mesh.position.set(x, y, z);
      const ang = (i / 6) * Math.PI * 2 + Math.random() * 0.5;
      const spd = 2.6 + Math.random() * 2.4;
      this.group.add(mesh);
      this.hitSparks.push({
        mesh,
        velX: Math.cos(ang) * spd,
        velY: 2.2 + Math.random() * 2.0,
        velZ: Math.sin(ang) * spd,
        life: 0.28,
        maxLife: 0.28,
      });
    }
  }

  public getNearbyInteractionPrompt(
    pos: THREE.Vector3,
  ): InteractionPrompt | null {
    return findNearbyInteraction(this.activeInteractionZones, pos);
  }

  public getSectorMetrics(): { total: number; active: number } {
    let active = 0;
    for (let i = 0; i < this.sectors.length; i++) {
      if (this.sectors[i].active) active += 1;
    }
    return { total: this.sectors.length, active };
  }

  public applyQuality(settings: QualitySettings): void {
    this.quality = settings;
    this.keyLight.castShadow = settings.shadowsEnabled;

    if (this.currentShadowMapSize !== settings.shadowMapSize) {
      this.currentShadowMapSize = settings.shadowMapSize;
      this.keyLight.shadow.mapSize.set(
        settings.shadowMapSize,
        settings.shadowMapSize,
      );
      if (this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        this.keyLight.shadow.map = null;
      }
    }

    // Compensa remoção/redução de sombras no celular mantendo legibilidade clara
    this.hemiLight.intensity = settings.shadowsEnabled
      ? settings.isMobile
        ? 1.48
        : 1.38
      : 1.66;

    for (let i = settings.torchLightCount; i < this.torchLightPool.length; i++) {
      const light = this.torchLightPool[i];
      light.intensity = 0;
      light.visible = false;
    }
    this.torchUpdateAccum = Infinity;

    const portalScale = settings.tier === 'low' && settings.isMobile ? 0.65 : 1;
    for (let i = 0; i < this.sectors.length; i++) {
      const s = this.sectors[i];
      for (let j = 0; j < s.portalLights.length; j++) {
        const entry = s.portalLights[j];
        entry.light.intensity = s.active ? entry.baseIntensity * portalScale : 0;
        entry.light.visible = s.active && entry.light.intensity > 0;
      }
    }

    this.activeEmberCount = Math.max(
      24,
      Math.round(this.emberCount * settings.emberRatio),
    );
    this.emberPoints.geometry.setDrawRange(0, this.activeEmberCount);
  }

  private updateActiveSectors(
    playerPos: THREE.Vector3,
    forwardX: number,
    forwardZ: number,
  ): void {
    this.activeSectorScratch.clear();

    let currentSector: DungeonSector | null = null;
    for (let i = 0; i < this.sectors.length; i++) {
      const s = this.sectors[i];
      if (this.sectorContainsPoint(s, playerPos.x, playerPos.z, 1.2)) {
        if (!currentSector || s.kind === 'room') {
          currentSector = s;
        }
      }
    }
    if (!currentSector) {
      currentSector = this.findSectorForPoint(playerPos.x, playerPos.z);
    }

    this.activeSectorScratch.add(currentSector);

    if (currentSector.kind === 'room' && currentSector.roomId !== null) {
      const curRoomId = currentSector.roomId;
      for (const corSector of this.corridorSectors) {
        if (corSector.connectedRoomIds.includes(curRoomId)) {
          this.activeSectorScratch.add(corSector);
        }
      }
      for (const neighborRoomId of currentSector.connectedRoomIds) {
        const neighbor = this.roomSectorMap.get(neighborRoomId);
        if (neighbor) {
          this.activeSectorScratch.add(neighbor);
        }
      }
    } else {
      for (const roomId of currentSector.connectedRoomIds) {
        const neighbor = this.roomSectorMap.get(roomId);
        if (neighbor) {
          this.activeSectorScratch.add(neighbor);
        }
        for (const corSector of this.corridorSectors) {
          if (corSector.connectedRoomIds.includes(roomId)) {
            this.activeSectorScratch.add(corSector);
          }
        }
      }
    }

    // Margem à frente da direção do jogador para evitar pop-in ao avançar
    const margin = this.quality.sectorForwardMargin;
    const aheadX = playerPos.x + forwardX * margin;
    const aheadZ = playerPos.z + forwardZ * margin;
    const nearMarginSq = (margin * 0.85) * (margin * 0.85);

    for (let i = 0; i < this.sectors.length; i++) {
      const s = this.sectors[i];
      if (this.activeSectorScratch.has(s)) continue;
      if (
        this.sectorContainsPoint(s, aheadX, aheadZ, 7.5) ||
        this.sectorDistanceSq(s, playerPos.x, playerPos.z) <= nearMarginSq
      ) {
        this.activeSectorScratch.add(s);
      }
    }

    let signature = '';
    for (let i = 0; i < this.sectors.length; i++) {
      signature += this.activeSectorScratch.has(this.sectors[i]) ? '1' : '0';
    }
    if (signature === this.activeSectorSignature) return;
    this.activeSectorSignature = signature;

    this.boxColliders.length = 0;
    this.circleColliders.length = 0;
    this.activeInteractionZones.length = 0;
    this.activeFireSources.length = 0;
    this.activeFlames.length = 0;
    this.activePortalRings.length = 0;
    this.activeCrystals.length = 0;

    const portalScale =
      this.quality.tier === 'low' && this.quality.isMobile ? 0.65 : 1;

    for (let i = 0; i < this.sectors.length; i++) {
      const s = this.sectors[i];
      const isActive = this.activeSectorScratch.has(s);
      s.active = isActive;
      s.group.visible = isActive;

      for (let j = 0; j < s.portalLights.length; j++) {
        const entry = s.portalLights[j];
        entry.light.intensity = isActive ? entry.baseIntensity * portalScale : 0;
        entry.light.visible = isActive && entry.light.intensity > 0;
      }

      if (!isActive) continue;

      for (let j = 0; j < s.boxColliders.length; j++) {
        this.boxColliders.push(s.boxColliders[j]);
      }
      for (let j = 0; j < s.circleColliders.length; j++) {
        this.circleColliders.push(s.circleColliders[j]);
      }
      for (let j = 0; j < s.interactionZones.length; j++) {
        this.activeInteractionZones.push(s.interactionZones[j]);
      }
      for (let j = 0; j < s.fireSources.length; j++) {
        this.activeFireSources.push(s.fireSources[j]);
      }
      for (let j = 0; j < s.flames.length; j++) {
        this.activeFlames.push(s.flames[j]);
      }
      for (let j = 0; j < s.portalRings.length; j++) {
        this.activePortalRings.push(s.portalRings[j]);
      }
      for (let j = 0; j < s.rotatingCrystals.length; j++) {
        this.activeCrystals.push(s.rotatingCrystals[j]);
      }
    }

    this.torchUpdateAccum = Infinity;
  }

  public openChest(chestId: number): boolean {
    const chest = this.interactiveChests.find((c) => c.id === chestId);
    if (!chest || chest.opened) return false;

    chest.opened = true;
    chest.closedAnchor.visible = false;
    chest.openAnchor.visible = true;

    const sectorZoneIdx = chest.sector.interactionZones.indexOf(chest.zone);
    if (sectorZoneIdx >= 0) {
      chest.sector.interactionZones.splice(sectorZoneIdx, 1);
    }
    const activeZoneIdx = this.activeInteractionZones.indexOf(chest.zone);
    if (activeZoneIdx >= 0) {
      this.activeInteractionZones.splice(activeZoneIdx, 1);
    }

    this.spawnHitSparks(chest.x, chest.z, 8);
    this.lootManager.spawnChestLoot(
      this.floorNumber,
      chest.x,
      chest.z,
      chest.onPedestal ? 3.1 : 2.3,
      this.lootRng,
    );
    return true;
  }

  public consumeEnemyStrikes(): EnemyMeleeStrike[] {
    if (this.pendingEnemyStrikes.length === 0) return [];
    const list = this.pendingEnemyStrikes.slice();
    this.pendingEnemyStrikes.length = 0;
    return list;
  }

  public updateLoot(
    dt: number,
    elapsed: number,
    playerPos: THREE.Vector3,
    canPickPotion: boolean,
  ): LootPickupResult[] {
    return this.lootManager.updateAndCollect(
      dt,
      elapsed,
      playerPos,
      canPickPotion,
    );
  }

  public update(
    dt: number,
    elapsed: number,
    playerPos: THREE.Vector3,
    cameraQuat?: THREE.Quaternion,
    playerYaw?: number,
  ): void {
    this.lastPlayerPos.copy(playerPos);
    const yaw = playerYaw ?? this.spawnYaw;
    this.updateActiveSectors(playerPos, Math.sin(yaw), Math.cos(yaw));

    const dxKey = playerPos.x - this.lastKeyLightFocus.x;
    const dzKey = playerPos.z - this.lastKeyLightFocus.z;
    if (dxKey * dxKey + dzKey * dzKey > 0.0625) {
      this.lastKeyLightFocus.copy(playerPos);
      this.keyLight.position.set(playerPos.x + 18, 24, playerPos.z - 14);
      this.keyLight.target.position.copy(playerPos);
    }

    for (let i = 0; i < this.activePortalRings.length; i++) {
      this.activePortalRings[i].rotation.z =
        elapsed * (i % 2 === 0 ? 0.55 : -0.62);
    }

    for (let i = 0; i < this.activeCrystals.length; i++) {
      const crystal = this.activeCrystals[i];
      crystal.rotation.y = elapsed * 1.1;
      crystal.position.y = 1.65 + Math.sin(elapsed * 2.4 + i) * 0.1;
    }

    for (let i = 0; i < this.activeFlames.length; i++) {
      const f = this.activeFlames[i];
      const flicker =
        Math.sin(elapsed * 8.5 + f.phase) * 0.14 +
        Math.sin(elapsed * 14.2 + f.phase * 1.7) * 0.07;
      f.mesh.scale.y = f.baseScaleY + flicker;
    }

    for (let i = 0; i < this.mistLayers.length; i++) {
      const m = this.mistLayers[i];
      m.mesh.position.x = m.baseX + Math.sin(elapsed * 0.22 + i) * 2.5 * m.speedX;
      m.mesh.position.z = m.baseZ + Math.cos(elapsed * 0.18 + i) * 2.5 * m.speedZ;
    }

    // Atualiza o pool fixo de tochas somente quando necessário (com throttling no mobile)
    this.torchUpdateAccum += dt;
    const dxTorch = playerPos.x - this.lastTorchPlayerPos.x;
    const dzTorch = playerPos.z - this.lastTorchPlayerPos.z;
    const torchMovedFar = dxTorch * dxTorch + dzTorch * dzTorch > 2.25;
    if (
      torchMovedFar ||
      this.torchUpdateAccum >= this.quality.torchUpdateInterval
    ) {
      this.torchUpdateAccum = 0;
      this.lastTorchPlayerPos.copy(playerPos);

      const poolCap = Math.min(
        this.torchLightPool.length,
        this.quality.torchLightCount,
      );
      this.torchBestIdx.length = 0;
      this.torchBestDistSq.length = 0;

      if (poolCap > 0 && this.activeFireSources.length > 0) {
        for (let i = 0; i < this.activeFireSources.length; i++) {
          const fs = this.activeFireSources[i];
          const dx = fs.x - playerPos.x;
          const dz = fs.z - playerPos.z;
          const dSq = dx * dx + dz * dz;

          if (this.torchBestIdx.length < poolCap) {
            this.torchBestIdx.push(i);
            this.torchBestDistSq.push(dSq);
          } else {
            let worstPos = 0;
            for (let k = 1; k < poolCap; k++) {
              if (this.torchBestDistSq[k] > this.torchBestDistSq[worstPos]) {
                worstPos = k;
              }
            }
            if (dSq < this.torchBestDistSq[worstPos]) {
              this.torchBestIdx[worstPos] = i;
              this.torchBestDistSq[worstPos] = dSq;
            }
          }
        }
      }

      for (let slot = 0; slot < this.torchLightPool.length; slot++) {
        const light = this.torchLightPool[slot];
        if (slot < this.torchBestIdx.length) {
          const fs = this.activeFireSources[this.torchBestIdx[slot]];
          const flicker =
            Math.sin(elapsed * 9.0 + fs.phase) * 0.28 +
            Math.sin(elapsed * 15.1 + fs.phase * 1.3) * 0.14;
          light.position.set(fs.x, fs.y, fs.z);
          light.intensity = fs.baseIntensity + flicker;
          light.visible = true;
        } else {
          light.intensity = 0;
          light.visible = false;
        }
      }
    }

    // Atualiza faíscas de impacto
    for (let i = this.hitSparks.length - 1; i >= 0; i--) {
      const s = this.hitSparks[i];
      s.life -= dt;
      if (s.life <= 0) {
        this.group.remove(s.mesh);
        this.hitSparks.splice(i, 1);
        continue;
      }
      s.velY -= 9.8 * dt;
      s.mesh.position.x += s.velX * dt;
      s.mesh.position.y += s.velY * dt;
      s.mesh.position.z += s.velZ * dt;
      s.mesh.scale.setScalar(s.life / s.maxLife);
    }

    // Atualiza inimigos esqueletos em 3 faixas de distância (LOD):
    // próximos (completo), médios (frequência reduzida), distantes (invisíveis e pausados)
    const camQuat = cameraQuat ?? new THREE.Quaternion();
    const fullSq = this.quality.enemyFullRadius * this.quality.enemyFullRadius;
    const midSq = this.quality.enemyMidRadius * this.quality.enemyMidRadius;
    const visSq =
      this.quality.enemyVisibleRadius * this.quality.enemyVisibleRadius;

    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      const enemySector = this.enemySectorMap.get(enemy.id);
      const distanceSq = this.distanceToPlayerSq(enemy);

      if (distanceSq > visSq || (enemySector && !enemySector.active && distanceSq > midSq)) {
        enemy.group.visible = false;
        this.enemyMidAccum.set(enemy.id, 0);
        enemy.consumePendingStrike();
        continue;
      }

      enemy.group.visible = true;

      if (distanceSq > fullSq) {
        const accum = (this.enemyMidAccum.get(enemy.id) ?? 0) + dt;
        if (accum < this.quality.enemyMidInterval) {
          this.enemyMidAccum.set(enemy.id, accum);
          continue;
        }
        this.enemyMidAccum.set(enemy.id, 0);
        enemy.update(
          accum,
          playerPos,
          camQuat,
          this.circleColliders,
          this.boxColliders,
          this.boundsRadius,
          this.enemies,
        );
        enemy.consumePendingStrike();
        continue;
      }

      this.enemyMidAccum.set(enemy.id, 0);
      enemy.update(
        dt,
        playerPos,
        camQuat,
        this.circleColliders,
        this.boxColliders,
        this.boundsRadius,
        this.enemies,
      );
      const strike = enemy.consumePendingStrike();
      if (strike) {
        this.pendingEnemyStrikes.push(strike);
      }
      if (!enemy.isAlive() && !enemy.lootDropped) {
        enemy.lootDropped = true;
        this.lootManager.spawnEnemyLoot(
          enemy.archetype,
          this.floorNumber,
          enemy.group.position.x,
          enemy.group.position.z,
          this.lootRng,
        );
      }
    }

    const posAttr = this.emberPoints.geometry.getAttribute(
      'position',
    ) as THREE.BufferAttribute;
    for (let i = 0; i < this.activeEmberCount; i++) {
      const idx = i * 3;
      const seed = this.emberSeeds[i];
      this.emberPositions[idx + 1] += dt * (0.24 + (i % 3) * 0.06);
      this.emberPositions[idx + 0] += Math.sin(elapsed * 0.9 + seed) * dt * 0.18;
      this.emberPositions[idx + 2] += Math.cos(elapsed * 0.8 + seed) * dt * 0.18;

      if (this.emberPositions[idx + 1] > 5.5) {
        this.emberPositions[idx + 1] = -4.2;
      }
    }
    posAttr.needsUpdate = true;
  }

  private distanceToPlayerSq(enemy: SkeletonEnemy): number {
    const dx = enemy.group.position.x - this.lastPlayerPos.x;
    const dz = enemy.group.position.z - this.lastPlayerPos.z;
    return dx * dx + dz * dz;
  }

  public renderMinimap(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    playerPos: THREE.Vector3,
    playerYaw: number,
  ): void {
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = 'rgba(10, 16, 30, 0.88)';
    ctx.fillRect(0, 0, width, height);

    const pad = 14;
    const minWorldX = this.boundsMinX;
    const maxWorldX = this.boundsMaxX;
    const minWorldZ = this.boundsMinZ;
    const maxWorldZ = this.boundsMaxZ;
    const midWorldX = (minWorldX + maxWorldX) * 0.5;
    const midWorldZ = (minWorldZ + maxWorldZ) * 0.5;
    const spanX = Math.max(1, maxWorldX - minWorldX);
    const spanZ = Math.max(1, maxWorldZ - minWorldZ);

    const diagSpan = (spanX + spanZ) * Math.SQRT1_2;
    const scale = Math.min(width - pad * 2, height - pad * 2) / Math.max(1, diagSpan);

    const toCanvas = (wx: number, wz: number): { x: number; y: number } => {
      const dx = wx - midWorldX;
      const dz = wz - midWorldZ;
      const rx = (dx - dz) * Math.SQRT1_2;
      const ry = (dx + dz) * Math.SQRT1_2;
      return {
        x: width * 0.5 + rx * scale,
        y: height * 0.5 + ry * scale,
      };
    };

    const drawIsoRect = (
      wx0: number,
      wz0: number,
      ww: number,
      wh: number,
      fillStyle: string,
      strokeStyle?: string,
    ): void => {
      const p1 = toCanvas(wx0, wz0);
      const p2 = toCanvas(wx0 + ww, wz0);
      const p3 = toCanvas(wx0 + ww, wz0 + wh);
      const p4 = toCanvas(wx0, wz0 + wh);

      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.lineTo(p3.x, p3.y);
      ctx.lineTo(p4.x, p4.y);
      ctx.closePath();
      ctx.fillStyle = fillStyle;
      ctx.fill();
      if (strokeStyle) {
        ctx.strokeStyle = strokeStyle;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    };

    for (const cor of this.layout.corridors) {
      const wx0 = gridToWorldX(cor.gx, this.layout.originGx);
      const wz0 = gridToWorldZ(cor.gz, this.layout.originGz);
      drawIsoRect(wx0, wz0, cor.w * CELL_SIZE, cor.h * CELL_SIZE, '#3d547d');
    }

    for (const room of this.layout.rooms) {
      const wx0 = gridToWorldX(room.gx, this.layout.originGx);
      const wz0 = gridToWorldZ(room.gz, this.layout.originGz);
      const rw = room.w * CELL_SIZE;
      const rh = room.h * CELL_SIZE;

      const fill =
        room.kind === 'sanctum'
          ? 'rgba(147, 82, 232, 0.58)'
          : room.kind === 'treasure'
            ? 'rgba(202, 148, 52, 0.55)'
            : room.kind === 'entrance'
              ? 'rgba(56, 134, 232, 0.48)'
              : '#4e6791';

      drawIsoRect(wx0, wz0, rw, rh, fill, 'rgba(182, 206, 245, 0.36)');

      if (room.kind === 'treasure' || room.kind === 'sanctum' || room.kind === 'entrance') {
        const c = toCanvas(room.centerX, room.centerZ);
        ctx.fillStyle =
          room.kind === 'sanctum'
            ? '#d8b4fe'
            : room.kind === 'treasure'
              ? '#fde047'
              : '#7dd3fc';
        ctx.beginPath();
        ctx.arc(c.x, c.y, 2.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Baús fechados no minimapa
    for (let i = 0; i < this.interactiveChests.length; i++) {
      const chest = this.interactiveChests[i];
      if (chest.opened) continue;
      const cc = toCanvas(chest.x, chest.z);
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(cc.x - 2.4, cc.y - 2.4, 4.8, 4.8);
    }

    // Esqueletos vivos no minimapa
    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy.isAlive()) continue;
      const ec = toCanvas(enemy.group.position.x, enemy.group.position.z);
      ctx.fillStyle = enemy.archetype === 'champion' ? '#e879f9' : '#f87171';
      ctx.beginPath();
      ctx.arc(
        ec.x,
        ec.y,
        enemy.archetype === 'champion' ? 2.6 : 1.7,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }

    const pCanvas = toCanvas(playerPos.x, playerPos.z);
    const fwdX = Math.sin(playerYaw);
    const fwdZ = Math.cos(playerYaw);
    const screenDirX = (fwdX - fwdZ) * Math.SQRT1_2;
    const screenDirY = (fwdX + fwdZ) * Math.SQRT1_2;
    const arrowAngle = Math.atan2(screenDirX, -screenDirY);

    ctx.save();
    ctx.translate(pCanvas.x, pCanvas.y);
    ctx.rotate(arrowAngle);

    ctx.fillStyle = '#fbbf24';
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(0, -5.5);
    ctx.lineTo(4, 4.5);
    ctx.lineTo(0, 2);
    ctx.lineTo(-4, 4.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  public dispose(): void {
    this.disposed = true;
    for (let i = 0; i < this.enemies.length; i++) {
      this.enemies[i].dispose();
    }
    this.enemies.length = 0;
    this.enemyHitIds.clear();
    this.enemySectorMap.clear();
    this.enemyMidAccum.clear();
    this.sectors.length = 0;
    this.roomSectorMap.clear();
    this.corridorSectors.length = 0;
    this.activeSectorScratch.clear();
    this.boxColliders.length = 0;
    this.circleColliders.length = 0;
    this.activeInteractionZones.length = 0;
    this.activeFireSources.length = 0;
    this.activeFlames.length = 0;
    this.activePortalRings.length = 0;
    this.activeCrystals.length = 0;
    this.torchLightPool.length = 0;
    this.torchBestIdx.length = 0;
    this.torchBestDistSq.length = 0;
    this.pendingEnemyStrikes.length = 0;
    this.interactiveChests.length = 0;
    this.hitSparks.length = 0;
    this.lootManager.dispose();

    for (const geo of this.ownedGeometries) {
      geo.dispose();
    }
    for (const mat of this.ownedMaterials) {
      mat.dispose();
    }
    for (const tex of this.ownedClonedTextures) {
      tex.dispose();
    }
    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
    this.ownedClonedTextures.length = 0;
  }
}
