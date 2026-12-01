/// <reference types="vite/client" />
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { SwordVfx, type SwordSkillType } from './SwordVfx';

function normalizeAngleDiff(target: number, current: number): number {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

const LOWER_BODY_BONES = new Set([
  'Hips',
  'LeftUpLeg',
  'LeftLeg',
  'LeftFoot',
  'LeftToeBase',
  'RightUpLeg',
  'RightLeg',
  'RightFoot',
  'RightToeBase',
]);

function splitClipByBodyHalf(clip: THREE.AnimationClip): {
  upper: THREE.AnimationClip;
  lower: THREE.AnimationClip;
} {
  const upperTracks: THREE.KeyframeTrack[] = [];
  const lowerTracks: THREE.KeyframeTrack[] = [];

  for (const track of clip.tracks) {
    const dotIdx = track.name.indexOf('.');
    const boneName = dotIdx >= 0 ? track.name.slice(0, dotIdx) : track.name;
    if (LOWER_BODY_BONES.has(boneName)) {
      lowerTracks.push(track);
    } else {
      upperTracks.push(track);
    }
  }

  return {
    upper: new THREE.AnimationClip(
      `${clip.name}_Upper`,
      clip.duration,
      upperTracks,
    ),
    lower: new THREE.AnimationClip(
      `${clip.name}_Lower`,
      clip.duration,
      lowerTracks,
    ),
  };
}

export interface PlayerEquipmentSockets {
  head: THREE.Group;
  chest: THREE.Group;
  back: THREE.Group;
  rightHand: THREE.Group;
  leftHand: THREE.Group;
}

export type SwordSkillSlot = SwordSkillType;
export type PlayerOneShotAction =
  | 'AttackSlash'
  | 'AttackSlash2'
  | 'AttackSlash3'
  | 'SkillSpin'
  | 'SkillThrust'
  | 'SkillUlt'
  | 'Dodge';

type SlashClipName = 'AttackSlash' | 'AttackSlash2' | 'AttackSlash3';
type FullBodyClipName = 'SkillSpin' | 'SkillThrust' | 'SkillUlt' | 'Dodge';

export interface SkillMeta {
  slot: SwordSkillSlot;
  clip: PlayerOneShotAction;
  label: string;
  cooldown: number;
  speedFactor: number;
  dashSpeed: number;
  dashDuration: number;
  lungeSpeed: number;
}

export const SKILL_CONFIG: Record<SwordSkillSlot, SkillMeta> = {
  slash: {
    slot: 'slash',
    clip: 'AttackSlash',
    label: 'Corte I',
    cooldown: 0.36,
    speedFactor: 0.9,
    dashSpeed: 0,
    dashDuration: 0,
    lungeSpeed: 2.8,
  },
  spin: {
    slot: 'spin',
    clip: 'SkillSpin',
    label: 'Giro Ciclone 360°',
    cooldown: 3.5,
    speedFactor: 0.92,
    dashSpeed: 0,
    dashDuration: 0,
    lungeSpeed: 0,
  },
  thrust: {
    slot: 'thrust',
    clip: 'SkillThrust',
    label: 'Investida Real',
    cooldown: 4.5,
    speedFactor: 0.3,
    dashSpeed: 13.5,
    dashDuration: 0.26,
    lungeSpeed: 0,
  },
  ult: {
    slot: 'ult',
    clip: 'SkillUlt',
    label: 'ULT: Julgamento',
    cooldown: 9.0,
    speedFactor: 0.25,
    dashSpeed: 5.5,
    dashDuration: 0.28,
    lungeSpeed: 0,
  },
};

export interface SkillRuntimeState {
  cooldownRemaining: number;
  cooldownTotal: number;
  ready: boolean;
  active: boolean;
}

export interface PlayerAttackHitbox {
  id: number;
  type: 'arc' | 'circle';
  originX: number;
  originZ: number;
  dirX: number;
  dirZ: number;
  radius: number;
  minDot: number;
  damage: number;
  knockback: number;
}

interface ScheduledAttackPulse {
  delay: number;
  id: number;
  type: 'arc' | 'circle';
  forwardOffset: number;
  radius: number;
  minDot: number;
  damage: number;
  knockback: number;
}

interface SplitActionPair {
  upper: THREE.AnimationAction;
  lower: THREE.AnimationAction;
}

interface DeathMaterialState {
  mat: THREE.Material;
  origTransparent: boolean;
  origOpacity: number;
}

export class Player {
  public readonly group = new THREE.Group();
  public readonly radius = 0.45;
  public readonly sockets: PlayerEquipmentSockets;

  private readonly bodyPivot = new THREE.Group();
  private readonly baseRing: THREE.Mesh;
  private readonly swordVfx = new SwordVfx();

  private readonly velocity = new THREE.Vector3();
  private readonly targetVelocity = new THREE.Vector3();
  private readonly walkSpeed = 5.8;
  private readonly sprintSpeed = 8.4;

  private mixer: THREE.AnimationMixer | null = null;
  private idlePair: SplitActionPair | null = null;
  private walkPair: SplitActionPair | null = null;
  private runPair: SplitActionPair | null = null;

  private readonly slashPairs = new Map<SlashClipName, SplitActionPair>();
  private readonly fullBodyActions = new Map<
    FullBodyClipName,
    THREE.AnimationAction
  >();

  private activeSlashPair: SplitActionPair | null = null;
  private activeFullAction: THREE.AnimationAction | null = null;
  private deathAction: THREE.AnimationAction | null = null;
  private activeSkillSlot: SwordSkillSlot | null = null;
  private activeSkillLabel: string | null = null;

  private slashComboStep: 1 | 2 | 3 = 1;
  private slashComboWindow = 0;

  private readonly cooldowns: Record<SwordSkillSlot, number> = {
    slash: 0,
    spin: 0,
    thrust: 0,
    ult: 0,
  };
  private dashTimer = 0;
  private dashSpeed = 0;
  private readonly dashDir = new THREE.Vector3();

  private nextAttackId = 1;
  private thrustAttackId = 0;
  private readonly pendingHitboxes: PlayerAttackHitbox[] = [];
  private readonly scheduledPulses: ScheduledAttackPulse[] = [];

  public readonly maxHp = 120;
  public hp = 120;
  public readonly maxPotions = 5;
  public potions = 3;
  private readonly potionCooldownTotal = 1.8;
  private potionCooldown = 0;
  private invulnTimer = 0;
  private damageFlashTimer = 0;
  private isDying = false;
  private deathElapsed = 0;
  private readonly deathMaterialStates: DeathMaterialState[] = [];
  private readonly baseRingMat: THREE.MeshBasicMaterial;

  private idleWeightUpper = 1;
  private walkWeightUpper = 0;
  private runWeightUpper = 0;
  private idleWeightLower = 1;
  private walkWeightLower = 0;
  private runWeightLower = 0;

  private isSprinting = false;
  private modelReady = false;

  constructor() {
    const ringGeo = new THREE.RingGeometry(0.45, 0.54, 36);
    this.baseRingMat = new THREE.MeshBasicMaterial({
      color: '#2957a8',
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.baseRing = new THREE.Mesh(ringGeo, this.baseRingMat);
    this.baseRing.rotation.x = -Math.PI / 2;
    this.baseRing.position.y = 0.02;
    this.group.add(this.baseRing);

    const arrow = new THREE.Mesh(
      new THREE.ConeGeometry(0.09, 0.2, 3),
      new THREE.MeshBasicMaterial({
        color: '#d8ab4c',
        transparent: true,
        opacity: 0.82,
      }),
    );
    arrow.rotation.x = Math.PI / 2;
    arrow.position.set(0, 0.025, 0.61);
    this.bodyPivot.add(arrow);
    this.bodyPivot.add(this.swordVfx.group);

    this.group.add(this.bodyPivot);

    const headSocket = new THREE.Group();
    const chestSocket = new THREE.Group();
    const backSocket = new THREE.Group();
    const rightHandSocket = new THREE.Group();
    const leftHandSocket = new THREE.Group();

    headSocket.position.set(0, 1.72, 0);
    chestSocket.position.set(0, 1.32, 0);
    backSocket.position.set(0, 1.32, -0.2);
    rightHandSocket.position.set(-0.35, 1.0, 0.15);
    leftHandSocket.position.set(0.35, 1.0, 0.15);

    this.bodyPivot.add(
      headSocket,
      chestSocket,
      backSocket,
      rightHandSocket,
      leftHandSocket,
    );

    this.sockets = {
      head: headSocket,
      chest: chestSocket,
      back: backSocket,
      rightHand: rightHandSocket,
      leftHand: leftHandSocket,
    };

    this.group.position.set(0, 0, 0);
    this.bodyPivot.rotation.y = Math.PI * 0.25;

    this.loadCharacterModel();
  }

  private loadCharacterModel(): void {
    const loader = new GLTFLoader();
    const modelUrl = `${import.meta.env.BASE_URL}models/protagonist.glb`;

    loader.load(
      modelUrl,
      (gltf) => {
        const modelRoot = gltf.scene;
        const seenMaterials = new Set<THREE.Material>();

        modelRoot.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            obj.castShadow = true;
            obj.receiveShadow = true;
            if (obj instanceof THREE.SkinnedMesh) {
              obj.frustumCulled = false;
            }
            const mats = Array.isArray(obj.material)
              ? obj.material
              : [obj.material];
            for (const mat of mats) {
              if (!mat || seenMaterials.has(mat)) continue;
              seenMaterials.add(mat);
              this.deathMaterialStates.push({
                mat,
                origTransparent: mat.transparent,
                origOpacity: mat.opacity,
              });
            }
          }
        });

        this.bodyPivot.add(modelRoot);
        this.attachSocketsToBones(modelRoot);
        this.setupAnimations(modelRoot, gltf.animations);
        this.modelReady = true;
      },
      undefined,
      (err) => {
        console.error('Erro ao carregar protagonista 3D (protagonist.glb):', err);
      },
    );
  }

  private attachSocketsToBones(modelRoot: THREE.Object3D): void {
    const bones = new Map<string, THREE.Object3D>();
    modelRoot.traverse((obj) => {
      if ((obj as THREE.Bone).isBone || obj.type === 'Bone') {
        bones.set(obj.name, obj);
      }
    });

    const headBone = bones.get('Head');
    if (headBone) {
      this.sockets.head.position.set(0, 0.12, 0);
      headBone.add(this.sockets.head);
    }

    const chestBone = bones.get('Spine2') ?? bones.get('Spine1');
    if (chestBone) {
      this.sockets.chest.position.set(0, 0.08, 0);
      chestBone.add(this.sockets.chest);

      this.sockets.back.position.set(0, 0.08, -0.18);
      chestBone.add(this.sockets.back);
    }

    const rightHandBone = bones.get('RightHand');
    if (rightHandBone) {
      this.sockets.rightHand.position.set(0, 0.06, 0);
      rightHandBone.add(this.sockets.rightHand);
    }

    const leftHandBone = bones.get('LeftHand');
    if (leftHandBone) {
      this.sockets.leftHand.position.set(0, 0.06, 0);
      leftHandBone.add(this.sockets.leftHand);
    }
  }

  private setupAnimations(
    modelRoot: THREE.Object3D,
    clips: THREE.AnimationClip[],
  ): void {
    const mixer = new THREE.AnimationMixer(modelRoot);
    this.mixer = mixer;

    const findClip = (name: string): THREE.AnimationClip | undefined =>
      THREE.AnimationClip.findByName(clips, name) ??
      clips.find((c) => c.name.toLowerCase() === name.toLowerCase());

    const makeLoopPair = (
      clip: THREE.AnimationClip | undefined,
      initialWeight: number,
    ): SplitActionPair | null => {
      if (!clip) return null;
      const { upper, lower } = splitClipByBodyHalf(clip);
      const uAct = mixer.clipAction(upper);
      const lAct = mixer.clipAction(lower);
      uAct.setLoop(THREE.LoopRepeat, Infinity);
      lAct.setLoop(THREE.LoopRepeat, Infinity);
      uAct.setEffectiveWeight(initialWeight);
      lAct.setEffectiveWeight(initialWeight);
      uAct.play();
      lAct.play();
      return { upper: uAct, lower: lAct };
    };

    this.idlePair = makeLoopPair(findClip('Idle') ?? clips[0], 1);
    this.walkPair = makeLoopPair(findClip('Walk'), 0);
    this.runPair = makeLoopPair(findClip('Run'), 0);

    for (const name of ['AttackSlash', 'AttackSlash2', 'AttackSlash3'] as const) {
      const clip = findClip(name);
      if (!clip) continue;
      const { upper, lower } = splitClipByBodyHalf(clip);
      const uAct = mixer.clipAction(upper);
      const lAct = mixer.clipAction(lower);
      uAct.setLoop(THREE.LoopOnce, 1);
      lAct.setLoop(THREE.LoopOnce, 1);
      uAct.clampWhenFinished = true;
      lAct.clampWhenFinished = true;
      this.slashPairs.set(name, { upper: uAct, lower: lAct });
    }

    for (const name of ['SkillSpin', 'SkillThrust', 'SkillUlt', 'Dodge'] as const) {
      const clip = findClip(name);
      if (!clip) continue;
      const action = mixer.clipAction(clip);
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
      this.fullBodyActions.set(name, action);
    }

    const deathClip = findClip('Death') ?? findClip('Die') ?? findClip('Defeat');
    if (deathClip) {
      const action = mixer.clipAction(deathClip);
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
      this.deathAction = action;
    }

    mixer.addEventListener('finished', (event) => {
      if (this.deathAction && event.action === this.deathAction) return;
      if (this.activeSlashPair && event.action === this.activeSlashPair.upper) {
        this.activeSlashPair.upper.fadeOut(0.12);
        this.activeSlashPair.lower.fadeOut(0.12);
        this.activeSlashPair = null;
        this.activeSkillSlot = null;
        this.activeSkillLabel = null;
      } else if (this.activeFullAction && event.action === this.activeFullAction) {
        this.activeFullAction.fadeOut(0.14);
        this.activeFullAction = null;
        this.activeSkillSlot = null;
        this.activeSkillLabel = null;
      }
    });

    mixer.update(0);
  }

  public isModelLoaded(): boolean {
    return this.modelReady;
  }

  private stopActiveOneShots(): void {
    if (this.activeSlashPair) {
      this.activeSlashPair.upper.stop();
      this.activeSlashPair.lower.stop();
      this.activeSlashPair = null;
    }
    if (this.activeFullAction) {
      this.activeFullAction.stop();
      this.activeFullAction = null;
    }
  }

  public useSkill(slot: SwordSkillSlot, aimWorldDir?: THREE.Vector3): boolean {
    if (this.isDying || this.cooldowns[slot] > 0) return false;

    if (this.activeSkillSlot !== null && this.activeSkillSlot !== 'slash') {
      return false;
    }

    const meta = SKILL_CONFIG[slot];
    if (aimWorldDir && aimWorldDir.lengthSq() > 1e-4) {
      this.bodyPivot.rotation.y = Math.atan2(aimWorldDir.x, aimWorldDir.z);
    }

    let clipToPlay: PlayerOneShotAction = meta.clip;
    let labelToShow = meta.label;
    let cdDuration = meta.cooldown;
    let comboStepForVfx: 1 | 2 | 3 = 1;

    if (slot === 'slash') {
      const step: 1 | 2 | 3 =
        this.slashComboWindow > 0 ? this.slashComboStep : 1;
      comboStepForVfx = step;

      if (step === 1) {
        clipToPlay = 'AttackSlash';
        labelToShow = 'Corte I';
        cdDuration = 0.36;
        this.slashComboStep = 2;
      } else if (step === 2) {
        clipToPlay = 'AttackSlash2';
        labelToShow = 'Corte II';
        cdDuration = 0.36;
        this.slashComboStep = 3;
      } else {
        clipToPlay = 'AttackSlash3';
        labelToShow = 'Corte Final!';
        cdDuration = 0.62;
        this.slashComboStep = 1;
      }
      this.slashComboWindow = 1.4;
    }

    this.cooldowns[slot] = cdDuration;
    this.activeSkillSlot = slot;
    this.activeSkillLabel = labelToShow;
    this.triggerAction(clipToPlay);
    this.swordVfx.trigger(slot, comboStepForVfx);

    const yaw = this.bodyPivot.rotation.y;
    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const currentSpeed = this.velocity.length();

    if (meta.dashDuration > 0 && meta.dashSpeed > 0) {
      this.dashDir.set(fwdX, 0, fwdZ);
      this.dashSpeed = meta.dashSpeed;
      this.dashTimer = meta.dashDuration;
      if (slot === 'thrust') {
        this.thrustAttackId = this.nextAttackId++;
      }
    } else if (meta.lungeSpeed > 0 && currentSpeed < 1.2) {
      // Aplica passo curto à frente apenas quando ataca quase parado (em corrida as pernas correm livres)
      const bonus = comboStepForVfx === 3 ? 1.45 : 1.0;
      this.velocity.x += fwdX * meta.lungeSpeed * bonus;
      this.velocity.z += fwdZ * meta.lungeSpeed * bonus;
    }

    if (slot === 'slash') {
      const dmg = comboStepForVfx === 3 ? 64 : comboStepForVfx === 2 ? 42 : 38;
      const rad = comboStepForVfx === 3 ? 3.05 : 2.65;
      const kb = comboStepForVfx === 3 ? 8.5 : 5.5;
      this.pendingHitboxes.push({
        id: this.nextAttackId++,
        type: 'arc',
        originX: this.group.position.x,
        originZ: this.group.position.z,
        dirX: fwdX,
        dirZ: fwdZ,
        radius: rad,
        minDot: -0.25,
        damage: dmg,
        knockback: kb,
      });
    } else if (slot === 'spin') {
      for (const delay of [0.06, 0.38, 0.72]) {
        this.scheduledPulses.push({
          delay,
          id: this.nextAttackId++,
          type: 'circle',
          forwardOffset: 0,
          radius: 2.75,
          minDot: -1,
          damage: 32,
          knockback: 4.2,
        });
      }
    } else if (slot === 'ult') {
      this.invulnTimer = Math.max(this.invulnTimer, 0.72);
      this.scheduledPulses.push({
        delay: 0.68,
        id: this.nextAttackId++,
        type: 'circle',
        forwardOffset: 0.72,
        radius: 4.3,
        minDot: -1,
        damage: 125,
        knockback: 12.0,
      });
    }

    return true;
  }

  public consumeAttackHitboxes(): PlayerAttackHitbox[] {
    if (this.pendingHitboxes.length === 0) return [];
    return this.pendingHitboxes.splice(0, this.pendingHitboxes.length);
  }

  public takeDamage(
    amount: number,
    knockDirX: number,
    knockDirZ: number,
    knockStrength: number,
  ): number {
    if (this.isDying || amount <= 0 || this.invulnTimer > 0 || this.hp <= 0) {
      return 0;
    }

    const applied = Math.min(this.hp, Math.round(amount));
    this.hp = Math.max(0, this.hp - applied);
    this.invulnTimer = 0.55;
    this.damageFlashTimer = 0.25;
    this.velocity.x += knockDirX * knockStrength;
    this.velocity.z += knockDirZ * knockStrength;
    return applied;
  }

  public usePotion(): number {
    if (
      this.isDying ||
      this.potions <= 0 ||
      this.potionCooldown > 0 ||
      this.hp >= this.maxHp ||
      this.hp <= 0
    ) {
      return 0;
    }
    this.potions -= 1;
    this.potionCooldown = this.potionCooldownTotal;
    return this.heal(45);
  }

  public heal(amount: number): number {
    if (this.isDying || amount <= 0 || this.hp <= 0) return 0;
    const before = this.hp;
    this.hp = Math.min(this.maxHp, this.hp + Math.round(amount));
    return this.hp - before;
  }

  public addPotion(): boolean {
    if (this.potions >= this.maxPotions) return false;
    this.potions += 1;
    return true;
  }

  public isDead(): boolean {
    return this.isDying || this.hp <= 0;
  }

  public startDeath(): boolean {
    if (this.isDying) return false;
    this.isDying = true;
    this.deathElapsed = 0;
    this.hp = 0;
    this.invulnTimer = 0;
    this.damageFlashTimer = 0.28;
    this.isSprinting = false;
    this.targetVelocity.set(0, 0, 0);
    this.dashTimer = 0;
    this.dashSpeed = 0;
    this.thrustAttackId = 0;
    this.pendingHitboxes.length = 0;
    this.scheduledPulses.length = 0;
    this.activeSkillSlot = null;
    this.activeSkillLabel = null;
    this.stopActiveOneShots();

    if (this.deathAction) {
      this.deathAction.reset();
      this.deathAction.setEffectiveTimeScale(1);
      this.deathAction.setEffectiveWeight(1);
      this.deathAction.fadeIn(0.08).play();
    }

    return true;
  }

  public resetDeathState(): void {
    this.isDying = false;
    this.deathElapsed = 0;
    this.isSprinting = false;

    if (this.deathAction) {
      this.deathAction.stop();
    }

    this.bodyPivot.visible = true;
    this.bodyPivot.position.set(0, 0, 0);
    this.bodyPivot.rotation.x = 0;
    this.bodyPivot.rotation.z = 0;
    this.bodyPivot.scale.set(1, 1, 1);

    for (const entry of this.deathMaterialStates) {
      entry.mat.transparent = entry.origTransparent;
      entry.mat.opacity = entry.origOpacity;
      entry.mat.needsUpdate = true;
    }

    this.baseRingMat.color.setHex(0x2957a8);
    this.baseRingMat.opacity = 0.35;
  }

  public restoreFullVitals(): void {
    this.resetDeathState();
    this.hp = this.maxHp;
    this.potions = Math.max(this.potions, 3);
    this.potionCooldown = 0;
    this.invulnTimer = 0;
    this.damageFlashTimer = 0;
  }

  public getPotionCooldownState(): {
    remaining: number;
    total: number;
    ready: boolean;
  } {
    return {
      remaining: Math.max(0, this.potionCooldown),
      total: this.potionCooldownTotal,
      ready: this.potionCooldown <= 0.001,
    };
  }

  public getSkillState(slot: SwordSkillSlot): SkillRuntimeState {
    const total = SKILL_CONFIG[slot].cooldown;
    const remaining = Math.max(0, this.cooldowns[slot]);
    return {
      cooldownRemaining: remaining,
      cooldownTotal: total,
      ready: remaining <= 0.001,
      active: this.activeSkillSlot === slot,
    };
  }

  public getActiveSkillLabel(): string | null {
    return this.activeSkillLabel;
  }

  public getBodyYaw(): number {
    return this.bodyPivot.rotation.y;
  }

  public teleportTo(x: number, z: number, yaw: number): void {
    this.group.position.set(x, 0, z);
    this.velocity.set(0, 0, 0);
    this.targetVelocity.set(0, 0, 0);
    this.dashTimer = 0;
    this.dashSpeed = 0;
    this.thrustAttackId = 0;
    this.pendingHitboxes.length = 0;
    this.scheduledPulses.length = 0;
    this.bodyPivot.rotation.set(0, yaw, 0);
  }

  public triggerAction(name: PlayerOneShotAction): boolean {
    if (this.isDying) return false;
    if (name === 'AttackSlash' || name === 'AttackSlash2' || name === 'AttackSlash3') {
      const pair = this.slashPairs.get(name);
      if (!pair) return false;
      this.stopActiveOneShots();

      const moveBlend = THREE.MathUtils.smoothstep(
        this.velocity.length(),
        0.35,
        1.35,
      );
      pair.upper.reset();
      pair.upper.setEffectiveTimeScale(1);
      pair.upper.setEffectiveWeight(1);
      pair.upper.fadeIn(0.05).play();

      pair.lower.reset();
      pair.lower.setEffectiveTimeScale(1);
      pair.lower.setEffectiveWeight(1 - moveBlend);
      pair.lower.fadeIn(0.05).play();

      this.activeSlashPair = pair;
      return true;
    }

    const action = this.fullBodyActions.get(name);
    if (!action) return false;
    this.stopActiveOneShots();
    action.reset();
    action.setEffectiveTimeScale(1);
    action.setEffectiveWeight(1);
    action.fadeIn(0.05).play();
    this.activeFullAction = action;
    return true;
  }

  public getSpeedRatio(): number {
    return this.velocity.length() / this.sprintSpeed;
  }

  public isRunning(): boolean {
    return this.isSprinting && this.velocity.lengthSq() > 0.25;
  }

  public isMoving(): boolean {
    return this.velocity.lengthSq() > 0.15;
  }

  public update(
    worldMoveDir: THREE.Vector3,
    sprint: boolean,
    dt: number,
    elapsed: number,
  ): void {
    if (this.isDying) {
      this.deathElapsed += dt;
      const damp = Math.exp(-8 * dt);
      this.velocity.multiplyScalar(damp);
      this.group.position.x += this.velocity.x * dt;
      this.group.position.z += this.velocity.z * dt;
      this.swordVfx.update(dt);

      const fadeT = THREE.MathUtils.clamp(
        (this.deathElapsed - 0.85) / 0.8,
        0,
        1,
      );

      this.baseRingMat.color.setHex(0xef4444);
      this.baseRingMat.opacity = Math.max(0.05, 0.55 * (1 - fadeT));

      if (this.deathAction) {
        this.idleWeightUpper = 0;
        this.walkWeightUpper = 0;
        this.runWeightUpper = 0;
        this.idleWeightLower = 0;
        this.walkWeightLower = 0;
        this.runWeightLower = 0;
        this.mixer?.update(dt);
      } else {
        const fallT = THREE.MathUtils.clamp(this.deathElapsed / 0.65, 0, 1);
        const fallEase = 1 - Math.pow(1 - fallT, 3);
        this.bodyPivot.rotation.x = -fallEase * (Math.PI * 0.46);
        this.bodyPivot.rotation.z = fallEase * 0.24;
        this.bodyPivot.position.y = -fallEase * 0.22;

        const scale = 1 - fadeT * 0.14;
        this.bodyPivot.scale.setScalar(scale);

        for (const entry of this.deathMaterialStates) {
          if (fadeT > 0) {
            entry.mat.transparent = true;
            entry.mat.opacity = entry.origOpacity * (1 - fadeT);
            entry.mat.needsUpdate = true;
          }
        }
        if (fadeT >= 1) {
          this.bodyPivot.visible = false;
        }

        this.mixer?.update(dt * Math.max(0, 1 - fallT * 1.4));
      }
      return;
    }

    for (const slot of ['slash', 'spin', 'thrust', 'ult'] as const) {
      if (this.cooldowns[slot] > 0) {
        this.cooldowns[slot] = Math.max(0, this.cooldowns[slot] - dt);
      }
    }
    if (this.potionCooldown > 0) {
      this.potionCooldown = Math.max(0, this.potionCooldown - dt);
    }
    if (this.invulnTimer > 0) {
      this.invulnTimer = Math.max(0, this.invulnTimer - dt);
    }
    if (this.damageFlashTimer > 0) {
      this.damageFlashTimer = Math.max(0, this.damageFlashTimer - dt);
    }
    if (this.slashComboWindow > 0) {
      this.slashComboWindow = Math.max(0, this.slashComboWindow - dt);
      if (this.slashComboWindow === 0) {
        this.slashComboStep = 1;
      }
    }

    this.isSprinting = sprint;
    const baseSpeed = sprint ? this.sprintSpeed : this.walkSpeed;
    const skillSpeedFactor = this.activeSkillSlot
      ? SKILL_CONFIG[this.activeSkillSlot].speedFactor
      : 1;
    const targetSpeed = baseSpeed * skillSpeedFactor;

    if (worldMoveDir.lengthSq() > 1e-6) {
      this.targetVelocity.copy(worldMoveDir).multiplyScalar(targetSpeed);
    } else {
      this.targetVelocity.set(0, 0, 0);
    }

    const accelAlpha = 1 - Math.exp(-18 * dt);
    this.velocity.lerp(this.targetVelocity, accelAlpha);

    this.group.position.x += this.velocity.x * dt;
    this.group.position.z += this.velocity.z * dt;

    if (this.dashTimer > 0) {
      this.dashTimer = Math.max(0, this.dashTimer - dt);
      this.group.position.x += this.dashDir.x * this.dashSpeed * dt;
      this.group.position.z += this.dashDir.z * this.dashSpeed * dt;
      if (this.activeSkillSlot === 'thrust' && this.thrustAttackId > 0) {
        this.pendingHitboxes.push({
          id: this.thrustAttackId,
          type: 'circle',
          originX: this.group.position.x,
          originZ: this.group.position.z,
          dirX: this.dashDir.x,
          dirZ: this.dashDir.z,
          radius: 1.85,
          minDot: -1,
          damage: 58,
          knockback: 9.0,
        });
      }
    } else {
      this.thrustAttackId = 0;
    }

    for (let i = this.scheduledPulses.length - 1; i >= 0; i--) {
      const pulse = this.scheduledPulses[i];
      pulse.delay -= dt;
      if (pulse.delay <= 0) {
        const pyaw = this.bodyPivot.rotation.y;
        const pFwdX = Math.sin(pyaw);
        const pFwdZ = Math.cos(pyaw);
        this.pendingHitboxes.push({
          id: pulse.id,
          type: pulse.type,
          originX: this.group.position.x + pFwdX * pulse.forwardOffset,
          originZ: this.group.position.z + pFwdZ * pulse.forwardOffset,
          dirX: pFwdX,
          dirZ: pFwdZ,
          radius: pulse.radius,
          minDot: pulse.minDot,
          damage: pulse.damage,
          knockback: pulse.knockback,
        });
        this.scheduledPulses.splice(i, 1);
      }
    }

    const speed = this.velocity.length();
    let angularDiff = 0;

    if (
      speed > 0.2 &&
      this.activeSkillSlot !== 'thrust' &&
      this.activeSkillSlot !== 'ult'
    ) {
      const targetYaw = Math.atan2(this.velocity.x, this.velocity.z);
      angularDiff = normalizeAngleDiff(targetYaw, this.bodyPivot.rotation.y);
      const rotAlpha = 1 - Math.exp(-15 * dt);
      this.bodyPivot.rotation.y += angularDiff * rotAlpha;
    }

    const bankTarget = THREE.MathUtils.clamp(-angularDiff * 0.12, -0.14, 0.14);
    const bankAlpha = 1 - Math.exp(-12 * dt);
    this.bodyPivot.rotation.z +=
      (bankTarget - this.bodyPivot.rotation.z) * bankAlpha;

    this.baseRing.scale.setScalar(1 + Math.sin(elapsed * 2.5) * 0.015);
    if (this.damageFlashTimer > 0) {
      const pulse = this.damageFlashTimer / 0.28;
      this.baseRingMat.color.setHex(0xef4444);
      this.baseRingMat.opacity = 0.35 + pulse * 0.45;
    } else {
      this.baseRingMat.color.setHex(0x2957a8);
      this.baseRingMat.opacity = 0.35;
    }

    this.swordVfx.update(dt);
    this.updateAnimations(speed, dt);
  }

  private updateAnimations(speed: number, dt: number): void {
    if (!this.mixer) return;

    let targetIdle = 1;
    let targetWalk = 0;
    let targetRun = 0;

    if (speed > 0.35) {
      if (this.isSprinting || speed > this.walkSpeed * 1.12) {
        targetIdle = 0;
        targetWalk = 0;
        targetRun = 1;
      } else {
        const moveRatio = THREE.MathUtils.clamp(speed / this.walkSpeed, 0.25, 1);
        targetIdle = 1 - moveRatio;
        targetWalk = moveRatio;
        targetRun = 0;
      }
    }

    const blendAlpha = 1 - Math.exp(-16 * dt);

    if (this.activeSlashPair) {
      // Parte superior: 100% no ataque; Parte inferior: mistura dinamicamente entre base do golpe (parado) e corrida/caminhada (em movimento)!
      const moveBlend = THREE.MathUtils.smoothstep(speed, 0.35, 1.35);
      this.activeSlashPair.upper.setEffectiveWeight(1);
      this.activeSlashPair.lower.setEffectiveWeight(1 - moveBlend);

      this.idleWeightUpper += (0 - this.idleWeightUpper) * blendAlpha;
      this.walkWeightUpper += (0 - this.walkWeightUpper) * blendAlpha;
      this.runWeightUpper += (0 - this.runWeightUpper) * blendAlpha;

      this.idleWeightLower +=
        (targetIdle * moveBlend - this.idleWeightLower) * blendAlpha;
      this.walkWeightLower +=
        (targetWalk * moveBlend - this.walkWeightLower) * blendAlpha;
      this.runWeightLower +=
        (targetRun * moveBlend - this.runWeightLower) * blendAlpha;
    } else if (this.activeFullAction) {
      const baseScale = 0.02;
      this.idleWeightUpper +=
        (targetIdle * baseScale - this.idleWeightUpper) * blendAlpha;
      this.walkWeightUpper +=
        (targetWalk * baseScale - this.walkWeightUpper) * blendAlpha;
      this.runWeightUpper +=
        (targetRun * baseScale - this.runWeightUpper) * blendAlpha;

      this.idleWeightLower +=
        (targetIdle * baseScale - this.idleWeightLower) * blendAlpha;
      this.walkWeightLower +=
        (targetWalk * baseScale - this.walkWeightLower) * blendAlpha;
      this.runWeightLower +=
        (targetRun * baseScale - this.runWeightLower) * blendAlpha;
    } else {
      this.idleWeightUpper += (targetIdle - this.idleWeightUpper) * blendAlpha;
      this.walkWeightUpper += (targetWalk - this.walkWeightUpper) * blendAlpha;
      this.runWeightUpper += (targetRun - this.runWeightUpper) * blendAlpha;

      this.idleWeightLower += (targetIdle - this.idleWeightLower) * blendAlpha;
      this.walkWeightLower += (targetWalk - this.walkWeightLower) * blendAlpha;
      this.runWeightLower += (targetRun - this.runWeightLower) * blendAlpha;
    }

    if (this.idlePair) {
      this.idlePair.upper.setEffectiveWeight(this.idleWeightUpper);
      this.idlePair.lower.setEffectiveWeight(this.idleWeightLower);
      this.idlePair.upper.time = this.idlePair.lower.time;
    }

    if (this.walkPair) {
      const walkTimeScale = THREE.MathUtils.clamp(
        speed / (this.walkSpeed * 0.72),
        0.75,
        1.45,
      );
      this.walkPair.upper.setEffectiveWeight(this.walkWeightUpper);
      this.walkPair.lower.setEffectiveWeight(this.walkWeightLower);
      this.walkPair.upper.setEffectiveTimeScale(walkTimeScale);
      this.walkPair.lower.setEffectiveTimeScale(walkTimeScale);
      this.walkPair.upper.time = this.walkPair.lower.time;
    }

    if (this.runPair) {
      const runTimeScale = THREE.MathUtils.clamp(
        speed / (this.sprintSpeed * 0.86),
        0.85,
        1.38,
      );
      this.runPair.upper.setEffectiveWeight(this.runWeightUpper);
      this.runPair.lower.setEffectiveWeight(this.runWeightLower);
      this.runPair.upper.setEffectiveTimeScale(runTimeScale);
      this.runPair.lower.setEffectiveTimeScale(runTimeScale);
      this.runPair.upper.time = this.runPair.lower.time;
    }

    this.mixer.update(dt);
  }
}
