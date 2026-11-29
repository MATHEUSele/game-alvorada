import * as THREE from 'three';
import {
  dungeonAssetLibrary,
  type DungeonAssetKey,
} from '../world/DungeonAssets';
import type { SkeletonArchetype } from './SkeletonEnemy';

export type LootRarity = 'common' | 'rare' | 'epic' | 'legendary';
export type LootKind = 'gold' | 'potion' | 'equipment';

export interface CollectedEquipmentItem {
  id: number;
  name: string;
  rarity: LootRarity;
  rarityLabel: string;
  bonusText: string;
  assetKey: DungeonAssetKey;
  floor: number;
}

export interface LootPickupResult {
  kind: LootKind;
  goldAmount?: number;
  potionPicked?: boolean;
  equipment?: CollectedEquipmentItem;
  toastText: string;
  rarity: LootRarity;
}

interface RarityVisualMeta {
  label: string;
  color: string;
  beamHeight: number;
  beamOpacity: number;
}

const RARITY_META: Record<LootRarity, RarityVisualMeta> = {
  common: {
    label: 'Comum',
    color: '#cbd5e1',
    beamHeight: 1.0,
    beamOpacity: 0.16,
  },
  rare: {
    label: 'Raro',
    color: '#38bdf8',
    beamHeight: 1.65,
    beamOpacity: 0.28,
  },
  epic: {
    label: 'Épico',
    color: '#c084fc',
    beamHeight: 2.25,
    beamOpacity: 0.38,
  },
  legendary: {
    label: 'Lendário',
    color: '#fbbf24',
    beamHeight: 2.9,
    beamOpacity: 0.48,
  },
};

interface EquipmentTemplate {
  baseName: string;
  assetKey: DungeonAssetKey;
  targetHeight: number;
  statKind: string;
  baseStat: number;
}

const EQUIPMENT_CATALOG: readonly EquipmentTemplate[] = [
  {
    baseName: 'Claymore da Alvorada',
    assetKey: 'sword_claymore',
    targetHeight: 0.95,
    statKind: 'ATK',
    baseStat: 8,
  },
  {
    baseName: 'Escudo Celta Real',
    assetKey: 'shield_golden',
    targetHeight: 0.72,
    statKind: 'DEF',
    baseStat: 6,
  },
  {
    baseName: 'Elmo do Guardião',
    assetKey: 'helmet_knight',
    targetHeight: 0.56,
    statKind: 'HP',
    baseStat: 18,
  },
  {
    baseName: 'Peitoral de Couro Reforçado',
    assetKey: 'armor_leather',
    targetHeight: 0.74,
    statKind: 'AGI',
    baseStat: 5,
  },
  {
    baseName: 'Couraça Dourada',
    assetKey: 'armor_golden',
    targetHeight: 0.78,
    statKind: 'DEF',
    baseStat: 10,
  },
];

const RARITY_PREFIX: Record<LootRarity, readonly string[]> = {
  common: ['Gasto', 'de Ferro', 'Simples'],
  rare: ['Rúnico', 'Temperado', 'da Vigília'],
  epic: ['Arcano', 'das Catacumbas', 'Real'],
  legendary: ['Solar', 'da Alvorada Suprema', 'Imortal'],
};

const RARITY_MULTIPLIER: Record<LootRarity, number> = {
  common: 1.0,
  rare: 1.5,
  epic: 2.15,
  legendary: 3.1,
};

interface ActiveDrop {
  group: THREE.Group;
  spinGroup: THREE.Group;
  ringMat: THREE.MeshBasicMaterial;
  beamMat: THREE.MeshBasicMaterial;
  kind: LootKind;
  rarity: LootRarity;
  goldAmount: number;
  equipment?: CollectedEquipmentItem;
  velX: number;
  velY: number;
  velZ: number;
  landed: boolean;
  age: number;
  phase: number;
}

export class LootDropManager {
  public readonly group = new THREE.Group();

  private readonly drops: ActiveDrop[] = [];
  private readonly sharedRingGeo = new THREE.RingGeometry(0.28, 0.42, 24);
  private readonly sharedBeamGeo = new THREE.CylinderGeometry(
    0.06,
    0.22,
    1,
    12,
    1,
    true,
  );
  private nextEquipId = 1;
  private disposed = false;

  constructor() {
    this.sharedBeamGeo.translate(0, 0.5, 0);
  }

  private rollRarity(
    rng: () => number,
    minTier: 'common' | 'rare',
    floor: number,
  ): LootRarity {
    const floorBonus = Math.min(0.18, (floor - 1) * 0.045);
    const r = rng();
    if (minTier === 'rare') {
      if (r < 0.16 + floorBonus) return 'legendary';
      if (r < 0.48 + floorBonus) return 'epic';
      return 'rare';
    }
    if (r < 0.04 + floorBonus * 0.6) return 'legendary';
    if (r < 0.16 + floorBonus) return 'epic';
    if (r < 0.44 + floorBonus) return 'rare';
    return 'common';
  }

  private buildEquipment(
    rarity: LootRarity,
    floor: number,
    rng: () => number,
  ): { item: CollectedEquipmentItem; targetHeight: number } {
    const tpl =
      EQUIPMENT_CATALOG[Math.floor(rng() * EQUIPMENT_CATALOG.length)];
    const prefixes = RARITY_PREFIX[rarity];
    const suffix = prefixes[Math.floor(rng() * prefixes.length)];
    const statValue = Math.round(
      tpl.baseStat * RARITY_MULTIPLIER[rarity] * (1 + (floor - 1) * 0.2),
    );
    const meta = RARITY_META[rarity];

    return {
      item: {
        id: this.nextEquipId++,
        name: `${tpl.baseName} ${suffix}`,
        rarity,
        rarityLabel: meta.label,
        bonusText: `+${statValue} ${tpl.statKind}`,
        assetKey: tpl.assetKey,
        floor,
      },
      targetHeight: tpl.targetHeight,
    };
  }

  private spawnDrop(
    kind: LootKind,
    rarity: LootRarity,
    assetKey: DungeonAssetKey,
    targetHeight: number,
    x: number,
    z: number,
    launchAngle: number,
    launchDistSpeed: number,
    goldAmount = 0,
    equipment?: CollectedEquipmentItem,
  ): void {
    const dropGroup = new THREE.Group();
    dropGroup.position.set(x, 0.35, z);

    const spinGroup = new THREE.Group();
    spinGroup.position.y = 0.18;
    dropGroup.add(spinGroup);

    const visualColor =
      kind === 'gold'
        ? '#fbbf24'
        : kind === 'potion'
          ? '#fb7185'
          : RARITY_META[rarity].color;

    const beamHeight =
      kind === 'equipment'
        ? RARITY_META[rarity].beamHeight
        : kind === 'potion'
          ? 0.95
          : 0.72;
    const beamOpacity =
      kind === 'equipment' ? RARITY_META[rarity].beamOpacity : 0.18;

    const ringMat = new THREE.MeshBasicMaterial({
      color: visualColor,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(this.sharedRingGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    dropGroup.add(ring);

    const beamMat = new THREE.MeshBasicMaterial({
      color: visualColor,
      transparent: true,
      opacity: beamOpacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const beam = new THREE.Mesh(this.sharedBeamGeo, beamMat);
    beam.scale.set(1, beamHeight, 1);
    dropGroup.add(beam);

    dungeonAssetLibrary.spawnProp(assetKey, spinGroup, {
      x: 0,
      y: 0,
      z: 0,
      rotY: 0,
      targetHeight,
      castShadow: true,
      receiveShadow: false,
      isDisposed: () => this.disposed,
      onMissingFallback: () => {
        const fb = new THREE.Mesh(
          new THREE.OctahedronGeometry(0.24, 0),
          new THREE.MeshStandardMaterial({
            color: visualColor,
            emissive: visualColor,
            emissiveIntensity: 0.6,
          }),
        );
        fb.position.y = 0.25;
        return fb;
      },
    });

    this.group.add(dropGroup);
    this.drops.push({
      group: dropGroup,
      spinGroup,
      ringMat,
      beamMat,
      kind,
      rarity,
      goldAmount,
      equipment,
      velX: Math.cos(launchAngle) * launchDistSpeed,
      velY: 4.8 + Math.random() * 1.6,
      velZ: Math.sin(launchAngle) * launchDistSpeed,
      landed: false,
      age: 0,
      phase: Math.random() * Math.PI * 2,
    });
  }

  public spawnEnemyLoot(
    archetype: SkeletonArchetype,
    floor: number,
    x: number,
    z: number,
    rng: () => number,
  ): void {
    const baseAngle = rng() * Math.PI * 2;
    let slot = 0;
    const nextAngle = () => baseAngle + slot++ * 1.45 + (rng() - 0.5) * 0.4;

    if (archetype === 'champion') {
      for (let i = 0; i < 2; i++) {
        const gold = 65 + Math.floor(rng() * 32) + (floor - 1) * 15;
        this.spawnDrop(
          'gold',
          'rare',
          'bag_gold',
          0.55,
          x,
          z,
          nextAngle(),
          3.4 + rng() * 1.4,
          gold,
        );
      }
      for (let i = 0; i < 2; i++) {
        this.spawnDrop(
          'potion',
          'rare',
          'potion_health',
          0.48,
          x,
          z,
          nextAngle(),
          3.1 + rng() * 1.2,
        );
      }
      const rarities: LootRarity[] = [
        rng() < 0.45 ? 'legendary' : 'epic',
        this.rollRarity(rng, 'rare', floor),
      ];
      for (const r of rarities) {
        const { item, targetHeight } = this.buildEquipment(r, floor, rng);
        this.spawnDrop(
          'equipment',
          r,
          item.assetKey,
          targetHeight,
          x,
          z,
          nextAngle(),
          3.8 + rng() * 1.4,
          0,
          item,
        );
      }
      return;
    }

    const goldChance = archetype === 'warrior' ? 1.0 : 0.85;
    if (rng() < goldChance) {
      const isBag = archetype === 'warrior' && rng() < 0.5;
      const gold = isBag
        ? 28 + Math.floor(rng() * 20) + (floor - 1) * 5
        : 12 + Math.floor(rng() * 15) + (floor - 1) * 3;
      this.spawnDrop(
        'gold',
        isBag ? 'rare' : 'common',
        isBag ? 'bag_gold' : 'coin_gold',
        isBag ? 0.5 : 0.36,
        x,
        z,
        nextAngle(),
        2.3 + rng() * 1.1,
        gold,
      );
    }

    const potionChance = archetype === 'warrior' ? 0.35 : 0.28;
    if (rng() < potionChance) {
      this.spawnDrop(
        'potion',
        'common',
        'potion_health',
        0.46,
        x,
        z,
        nextAngle(),
        2.4 + rng() * 1.0,
      );
    }

    const equipChance = archetype === 'warrior' ? 0.36 : 0.22;
    if (rng() < equipChance) {
      const rarity = this.rollRarity(rng, 'common', floor);
      const { item, targetHeight } = this.buildEquipment(rarity, floor, rng);
      this.spawnDrop(
        'equipment',
        rarity,
        item.assetKey,
        targetHeight,
        x,
        z,
        nextAngle(),
        2.7 + rng() * 1.2,
        0,
        item,
      );
    }
  }

  public spawnChestLoot(
    floor: number,
    centerX: number,
    centerZ: number,
    minLaunchSpeed: number,
    rng: () => number,
  ): void {
    const baseAngle = rng() * Math.PI * 2;
    let slot = 0;
    const nextAngle = () => baseAngle + slot++ * 1.12 + (rng() - 0.5) * 0.25;

    const goldCount = 2 + (rng() > 0.45 ? 1 : 0);
    for (let i = 0; i < goldCount; i++) {
      const gold = 30 + Math.floor(rng() * 35) + (floor - 1) * 10;
      this.spawnDrop(
        'gold',
        'rare',
        i === 0 ? 'bag_gold' : 'coin_gold',
        i === 0 ? 0.54 : 0.38,
        centerX,
        centerZ,
        nextAngle(),
        minLaunchSpeed + 0.8 + rng() * 1.2,
        gold,
      );
    }

    this.spawnDrop(
      'potion',
      'rare',
      'potion_health',
      0.48,
      centerX,
      centerZ,
      nextAngle(),
      minLaunchSpeed + 1.1,
    );

    const equipCount = 1 + (rng() > 0.38 ? 1 : 0);
    for (let i = 0; i < equipCount; i++) {
      const rarity = this.rollRarity(rng, 'rare', floor);
      const { item, targetHeight } = this.buildEquipment(rarity, floor, rng);
      this.spawnDrop(
        'equipment',
        rarity,
        item.assetKey,
        targetHeight,
        centerX,
        centerZ,
        nextAngle(),
        minLaunchSpeed + 1.2 + rng() * 1.0,
        0,
        item,
      );
    }
  }

  public updateAndCollect(
    dt: number,
    elapsed: number,
    playerPos: THREE.Vector3,
    canPickPotion: boolean,
  ): LootPickupResult[] {
    const results: LootPickupResult[] = [];

    for (let i = this.drops.length - 1; i >= 0; i--) {
      const drop = this.drops[i];
      drop.age += dt;
      drop.spinGroup.rotation.y += dt * 1.9;

      if (!drop.landed) {
        drop.velY -= 16.0 * dt;
        drop.group.position.x += drop.velX * dt;
        drop.group.position.y += drop.velY * dt;
        drop.group.position.z += drop.velZ * dt;

        if (drop.group.position.y <= 0) {
          drop.group.position.y = 0;
          drop.landed = true;
        }
      } else {
        drop.spinGroup.position.y =
          0.2 + Math.sin(elapsed * 3.4 + drop.phase) * 0.07;
      }

      if (drop.age < 0.42) continue;
      if (drop.kind === 'potion' && !canPickPotion) continue;

      const dx = playerPos.x - drop.group.position.x;
      const dz = playerPos.z - drop.group.position.z;
      const distSq = dx * dx + dz * dz;

      if (distSq <= 2.6 * 2.6) {
        const pullAlpha = 1 - Math.exp(-10 * dt);
        drop.group.position.x += dx * pullAlpha;
        drop.group.position.z += dz * pullAlpha;
      }

      if (distSq <= 1.15 * 1.15) {
        if (drop.kind === 'gold') {
          results.push({
            kind: 'gold',
            goldAmount: drop.goldAmount,
            toastText: `+${drop.goldAmount} Ouro`,
            rarity: drop.rarity,
          });
        } else if (drop.kind === 'potion') {
          results.push({
            kind: 'potion',
            potionPicked: true,
            toastText: '+1 Poção de Vida',
            rarity: 'rare',
          });
        } else if (drop.equipment) {
          results.push({
            kind: 'equipment',
            equipment: drop.equipment,
            toastText: `[${drop.equipment.rarityLabel}] ${drop.equipment.name} (${drop.equipment.bonusText})`,
            rarity: drop.equipment.rarity,
          });
        }

        this.group.remove(drop.group);
        drop.ringMat.dispose();
        drop.beamMat.dispose();
        this.drops.splice(i, 1);
      }
    }

    return results;
  }

  public dispose(): void {
    this.disposed = true;
    for (const d of this.drops) {
      this.group.remove(d.group);
      d.ringMat.dispose();
      d.beamMat.dispose();
    }
    this.drops.length = 0;
    this.sharedRingGeo.dispose();
    this.sharedBeamGeo.dispose();
  }
}
