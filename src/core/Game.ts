import * as THREE from 'three';
import { IsometricCamera } from '../camera/IsometricCamera';
import {
  type CollectedEquipmentItem,
  type LootPickupResult,
  type LootRarity,
} from '../entities/LootDrop';
import { Player, type SwordSkillSlot } from '../entities/Player';
import { skeletonAssetLibrary } from '../entities/SkeletonEnemy';
import {
  resolveCollisions,
  type BoxCollider,
  type CircleCollider,
  type InteractionPrompt,
} from '../world/Collision';
import { DungeonMap } from '../world/DungeonMap';
import { dungeonAssetLibrary } from '../world/DungeonAssets';
import { HubMap } from '../world/HubMap';
import {
  createDungeonTextures,
  type DungeonTextureSet,
} from '../world/ProceduralTextures';
import { Input } from './Input';
import { initMobileUi } from './MobileUi';
import {
  AutoQualityController,
  type QualitySettings,
} from './PerformanceProfile';

interface SkillButtonRefs {
  slot: SwordSkillSlot;
  root: HTMLElement;
  overlay: HTMLElement | null;
  timerText: HTMLElement | null;
}

interface PotionButtonRefs {
  root: HTMLElement;
  badge: HTMLElement | null;
  overlay: HTMLElement | null;
  timerText: HTMLElement | null;
}

type ToastTone = LootRarity | 'gold' | 'heal' | 'danger';

const EMPTY_BOX_COLLIDERS: readonly BoxCollider[] = [];
const ZERO_MOVE_VEC = new THREE.Vector3(0, 0, 0);

export class Game {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly sceneFog: THREE.FogExp2;
  private readonly isoCamera: IsometricCamera;
  private readonly input: Input;
  private readonly autoQuality = new AutoQualityController();
  private readonly hubMap: HubMap;
  private readonly player: Player;
  private readonly cleanupMobileUi: () => void;
  private readonly maxAnisotropy: number;

  private readonly hubBgColor = new THREE.Color('#cde0f5');
  private readonly hubFogColor = new THREE.Color('#d7e6f5');
  private readonly dungeonBgColor = new THREE.Color('#0f182b');
  private readonly dungeonFogColor = new THREE.Color('#16233d');

  private dungeonTextures: DungeonTextureSet | null = null;
  private dungeonMap: DungeonMap | null = null;
  private activeLocation: 'hub' | 'dungeon' = 'hub';
  private currentFloor = 0;
  private isTransitioning = false;
  private isPlayerDying = false;
  private readonly transitionTimers: number[] = [];
  private readonly toastTimers: number[] = [];
  private deathSequenceTimer: number | null = null;
  private goldPulseTimer: number | null = null;

  private bankedGold = 0;
  private expeditionGold = 0;
  private lastDisplayedRunGold = -1;
  private readonly collectedItems: CollectedEquipmentItem[] = [];
  private damageFlashTimer = 0;

  private readonly analogKnob: HTMLElement | null;
  private readonly moveStateEl: HTMLElement | null;
  private readonly areaTitleEl: HTMLElement | null;
  private readonly areaSubtitleEl: HTMLElement | null;
  private readonly screenFadeEl: HTMLElement | null;
  private readonly defeatOverlayEl: HTMLElement | null;
  private readonly defeatGoldSavedEl: HTMLElement | null;
  private readonly defeatGoldLostEl: HTMLElement | null;
  private readonly damageFlashEl: HTMLElement | null;
  private readonly minimapCanvas: HTMLCanvasElement | null;
  private readonly minimapCtx: CanvasRenderingContext2D | null;
  private readonly returnHubBtn: HTMLElement | null;
  private readonly dungeonPromptEl: HTMLElement | null;
  private readonly dungeonPromptTextEl: HTMLElement | null;
  private readonly dungeonActionBtn: HTMLElement | null;
  private readonly dungeonActionLabelEl: HTMLElement | null;
  private readonly hpBarFillEl: HTMLElement | null;
  private readonly hpTextEl: HTMLElement | null;
  private readonly goldBankedEl: HTMLElement | null;
  private readonly goldRunPillEl: HTMLElement | null;
  private readonly goldRunEl: HTMLElement | null;
  private readonly lootCountEl: HTMLElement | null;
  private readonly lootFeedEl: HTMLElement | null;
  private readonly potionShopEl: HTMLElement | null;
  private readonly potionShopGoldEl: HTMLElement | null;
  private readonly potionShopCountEl: HTMLElement | null;
  private readonly potionShopBuyBtn: HTMLButtonElement | null;
  private readonly potionShopCloseBtn: HTMLButtonElement | null;
  private readonly potionShopMessageEl: HTMLElement | null;
  private readonly skillButtonRefs: SkillButtonRefs[] = [];
  private readonly potionButtonRefs: PotionButtonRefs[] = [];

  private readonly moveWorldVec = new THREE.Vector3();
  private lastTime = performance.now();
  private elapsed = 0;
  private rafId = 0;

  constructor(canvas: HTMLCanvasElement) {
    const quality = this.autoQuality.getSettings();
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(
      Math.min(window.devicePixelRatio, quality.pixelRatioCap),
    );
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = quality.shadowsEnabled;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.scene = new THREE.Scene();
    this.scene.background = this.hubBgColor.clone();
    this.sceneFog = new THREE.FogExp2(this.hubFogColor.getHex(), 0.0045);
    this.scene.fog = this.sceneFog;

    this.isoCamera = new IsometricCamera(
      window.innerWidth / Math.max(1, window.innerHeight),
    );
    this.input = new Input(window);

    this.maxAnisotropy = Math.min(
      8,
      this.renderer.capabilities.getMaxAnisotropy(),
    );
    this.hubMap = new HubMap(this.maxAnisotropy, quality);
    this.scene.add(this.hubMap.group);

    this.player = new Player();
    this.scene.add(this.player.group);

    this.isoCamera.snapTo(this.player.group.position);

    this.analogKnob = document.getElementById('analog-knob');
    this.moveStateEl = document.getElementById('move-state');
    this.areaTitleEl = document.getElementById('area-title');
    this.areaSubtitleEl = document.getElementById('area-subtitle');
    this.screenFadeEl = document.getElementById('screen-fade');
    this.defeatOverlayEl = document.getElementById('defeat-overlay');
    this.defeatGoldSavedEl = document.getElementById('defeat-gold-saved');
    this.defeatGoldLostEl = document.getElementById('defeat-gold-lost');
    this.damageFlashEl = document.getElementById('damage-flash');
    this.minimapCanvas = document.getElementById(
      'dungeon-minimap',
    ) as HTMLCanvasElement | null;
    this.minimapCtx = this.minimapCanvas?.getContext('2d') ?? null;
    this.returnHubBtn = document.getElementById('hud-return-hub-btn');
    this.dungeonPromptEl = document.getElementById('dungeon-prompt');
    this.dungeonPromptTextEl = document.getElementById('dungeon-prompt-text');
    this.dungeonActionBtn = document.getElementById('dungeon-action-btn');
    this.dungeonActionLabelEl = document.getElementById('dungeon-action-label');
    this.hpBarFillEl = document.getElementById('hud-hp-fill');
    this.hpTextEl = document.getElementById('hud-hp-text');
    this.goldBankedEl = document.getElementById('hud-gold-banked');
    this.goldRunPillEl = document.getElementById('hud-gold-run-pill');
    this.goldRunEl = document.getElementById('hud-gold-run');
    this.lootCountEl = document.getElementById('hud-loot-count');
    this.lootFeedEl = document.getElementById('loot-feed');
    this.potionShopEl = document.getElementById('potion-shop');
    this.potionShopGoldEl = document.getElementById('potion-shop-gold');
    this.potionShopCountEl = document.getElementById('potion-shop-count');
    this.potionShopBuyBtn = document.getElementById('potion-shop-buy') as HTMLButtonElement | null;
    this.potionShopCloseBtn = document.getElementById('potion-shop-close') as HTMLButtonElement | null;
    this.potionShopMessageEl = document.getElementById('potion-shop-message');
    this.cleanupMobileUi = initMobileUi();

    this.returnHubBtn?.addEventListener('click', this.onReturnHubClick);
    this.potionShopBuyBtn?.addEventListener('click', this.onBuyPotion);
    this.potionShopCloseBtn?.addEventListener('click', this.closePotionShop);

    for (const id of ['potion-btn-pc', 'touch-potion-btn']) {
      const root = document.getElementById(id);
      if (!root) continue;
      this.potionButtonRefs.push({
        root,
        badge: root.querySelector<HTMLElement>('.potion-badge'),
        overlay: root.querySelector<HTMLElement>('.skill-cd-fill'),
        timerText: root.querySelector<HTMLElement>('.skill-cd-text'),
      });
    }

    document
      .querySelectorAll<HTMLElement>('[data-skill-slot]')
      .forEach((root) => {
        const slot = root.dataset.skillSlot as SwordSkillSlot | undefined;
        if (!slot) return;
        this.skillButtonRefs.push({
          slot,
          root,
          overlay: root.querySelector<HTMLElement>('.skill-cd-fill'),
          timerText: root.querySelector<HTMLElement>('.skill-cd-text'),
        });
      });

    window.addEventListener('resize', this.onResize);
  }

  private onReturnHubClick = (): void => {
    if (
      this.activeLocation === 'dungeon' &&
      !this.isTransitioning &&
      !this.isPlayerDying
    ) {
      this.transitionToHub();
    }
  };

  private startDeathSequence(): void {
    if (this.isPlayerDying || this.isTransitioning) return;

    this.isPlayerDying = true;
    this.player.startDeath();
    this.dungeonPromptEl?.classList.remove('visible', 'is-actionable');

    const salvagedGold = Math.floor(this.expeditionGold * 0.5);
    const lostGold = this.expeditionGold - salvagedGold;

    if (this.defeatGoldSavedEl) {
      this.defeatGoldSavedEl.textContent = String(salvagedGold);
    }
    if (this.defeatGoldLostEl) {
      this.defeatGoldLostEl.textContent = String(lostGold);
    }
    if (this.defeatOverlayEl) {
      this.defeatOverlayEl.classList.add('visible');
      this.defeatOverlayEl.setAttribute('aria-hidden', 'false');
    }

    if (this.deathSequenceTimer !== null) {
      clearTimeout(this.deathSequenceTimer);
    }
    this.deathSequenceTimer = window.setTimeout(() => {
      this.deathSequenceTimer = null;
      this.transitionToHub(true);
    }, 1850);
  }

  private runWithFade(swapScene: () => void): void {
    if (this.isTransitioning) return;
    this.isTransitioning = true;
    this.screenFadeEl?.classList.add('active');

    const t1 = window.setTimeout(() => {
      swapScene();
      const t2 = window.setTimeout(() => {
        this.screenFadeEl?.classList.remove('active');
        this.isTransitioning = false;
      }, 150);
      this.transitionTimers.push(t2);
    }, 180);
    this.transitionTimers.push(t1);
  }

  private transitionToDungeon(floorNumber: number): void {
    this.runWithFade(() => {
      if (!this.dungeonTextures) {
        this.dungeonTextures = createDungeonTextures(this.maxAnisotropy);
      }

      if (this.dungeonMap) {
        this.scene.remove(this.dungeonMap.group);
        this.dungeonMap.dispose();
        this.dungeonMap = null;
      } else {
        this.scene.remove(this.hubMap.group);
      }

      const nextMap = new DungeonMap(
        this.dungeonTextures,
        floorNumber,
        undefined,
        this.autoQuality.getSettings(),
      );
      this.dungeonMap = nextMap;
      this.activeLocation = 'dungeon';
      this.currentFloor = floorNumber;

      this.scene.add(nextMap.group);
      (this.scene.background as THREE.Color).copy(this.dungeonBgColor);
      this.sceneFog.color.copy(this.dungeonFogColor);
      this.sceneFog.density = 0.0046;
      this.renderer.toneMappingExposure = 1.34;

      document.body.classList.add('in-dungeon');
      this.minimapCanvas?.classList.remove('hidden');
      this.returnHubBtn?.classList.remove('hidden');

      if (this.areaTitleEl) {
        this.areaTitleEl.textContent = `Catacumbas Cinzentas — Andar ${floorNumber}`;
      }
      if (this.areaSubtitleEl) {
        this.areaSubtitleEl.textContent = `Masmorra Randômica • ${nextMap.roomCount} Salas • Semente #${nextMap.seedCode}`;
      }

      this.player.teleportTo(
        nextMap.spawnPosition.x,
        nextMap.spawnPosition.z,
        nextMap.spawnYaw,
      );
      this.isoCamera.snapTo(this.player.group.position);
      this.dungeonPromptEl?.classList.remove('visible', 'is-actionable');
    });
  }

  private transitionToHub(defeated = false): void {
    this.runWithFade(() => {
      if (this.dungeonMap) {
        this.scene.remove(this.dungeonMap.group);
        this.dungeonMap.dispose();
        this.dungeonMap = null;
      }

      if (defeated) {
        const salvagedGold = Math.floor(this.expeditionGold * 0.5);
        this.bankedGold += salvagedGold;
        this.expeditionGold = 0;
        this.pushLootToast(
          salvagedGold > 0
            ? `Você tombou! Resgatou +${salvagedGold} ouro no Salão (50% perdido)`
            : 'Você tombou na masmorra e foi resgatado ao Salão Real',
          'danger',
        );
      } else if (this.expeditionGold > 0) {
        const banked = this.expeditionGold;
        this.bankedGold += banked;
        this.expeditionGold = 0;
        this.pushLootToast(
          `Extração segura! +${banked} ouro guardado no Salão`,
          'gold',
        );
      }

      this.isPlayerDying = false;
      this.defeatOverlayEl?.classList.remove('visible');
      this.defeatOverlayEl?.setAttribute('aria-hidden', 'true');
      this.lastDisplayedRunGold = -1;
      this.player.restoreFullVitals();
      this.damageFlashTimer = 0;
      this.damageFlashEl?.classList.remove('active');

      this.activeLocation = 'hub';
      this.currentFloor = 0;

      if (!this.hubMap.group.parent) {
        this.scene.add(this.hubMap.group);
      }

      (this.scene.background as THREE.Color).copy(this.hubBgColor);
      this.sceneFog.color.copy(this.hubFogColor);
      this.sceneFog.density = 0.0045;
      this.renderer.toneMappingExposure = 1.05;

      document.body.classList.remove('in-dungeon');
      this.minimapCanvas?.classList.add('hidden');
      this.returnHubBtn?.classList.add('hidden');

      if (this.areaTitleEl) {
        this.areaTitleEl.textContent = 'Salão Real da Alvorada';
      }
      if (this.areaSubtitleEl) {
        this.areaSubtitleEl.textContent = 'Home • Cidadela Central';
      }

      const ret = this.hubMap.getDungeonReturnSpawn();
      this.player.teleportTo(ret.x, ret.z, ret.yaw);
      this.isoCamera.snapTo(this.player.group.position);
      this.dungeonPromptEl?.classList.remove('visible', 'is-actionable');
    });
  }

  private applyQualitySettings(settings: QualitySettings): void {
    this.renderer.setPixelRatio(
      Math.min(window.devicePixelRatio, settings.pixelRatioCap),
    );
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    if (this.renderer.shadowMap.enabled !== settings.shadowsEnabled) {
      this.renderer.shadowMap.enabled = settings.shadowsEnabled;
      this.renderer.shadowMap.needsUpdate = true;
    }
    this.hubMap.applyQuality(settings);
    this.dungeonMap?.applyQuality(settings);
  }

  private onResize = (): void => {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    this.renderer.setSize(w, h);
    this.isoCamera.resize(w / h);
  };

  public start(): void {
    this.lastTime = performance.now();
    this.rafId = requestAnimationFrame(this.loop);
  }

  private loop = (now: number): void => {
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
    this.lastTime = now;
    this.elapsed += dt;

    const nextQuality = this.autoQuality.sampleFrame(
      dt,
      this.isTransitioning || document.hidden,
    );
    if (nextQuality) {
      this.applyQualitySettings(nextQuality);
    }

    const activeMap =
      this.activeLocation === 'dungeon' && this.dungeonMap
        ? this.dungeonMap
        : this.hubMap;

    const moveInput = this.input.getMoveInput();
    if (!this.isTransitioning) {
      if (this.isPlayerDying) {
        this.input.consumeTriggeredSkills();
        this.input.consumePotionTrigger();
        this.input.consumeInteract();
        this.player.update(ZERO_MOVE_VEC, false, dt, this.elapsed);
      } else {
        this.isoCamera.screenInputToWorld(
          moveInput.x,
          moveInput.y,
          this.moveWorldVec,
        );

        const triggeredSkills = this.input.consumeTriggeredSkills();
        for (const slot of triggeredSkills) {
          this.player.useSkill(slot, this.moveWorldVec);
        }

        if (this.input.consumePotionTrigger()) {
          const healed = this.player.usePotion();
          if (healed > 0) {
            this.pushLootToast(`Poção usada: +${healed} HP`, 'heal');
          }
        }

        this.player.update(this.moveWorldVec, moveInput.sprint, dt, this.elapsed);
      }

      const pos = {
        x: this.player.group.position.x,
        z: this.player.group.position.z,
      };
      resolveCollisions(
        pos,
        this.player.radius,
        activeMap.circleColliders,
        activeMap.boxColliders,
        activeMap.boundsRadius,
      );
      if (this.activeLocation === 'dungeon' && this.dungeonMap) {
        const enemyCircles: readonly CircleCollider[] =
          this.dungeonMap.getAliveEnemyColliders();
        if (enemyCircles.length > 0) {
          resolveCollisions(
            pos,
            this.player.radius,
            enemyCircles,
            EMPTY_BOX_COLLIDERS,
            activeMap.boundsRadius,
          );
        }
      }
      this.player.group.position.x = pos.x;
      this.player.group.position.z = pos.z;
    }

    this.isoCamera.update(
      this.player.group.position,
      this.input.getZoomTarget(),
      dt,
    );

    const hitboxes = this.player.consumeAttackHitboxes();
    if (this.activeLocation === 'dungeon' && this.dungeonMap) {
      if (!this.isPlayerDying) {
        this.dungeonMap.applyPlayerHitboxes(hitboxes);
      }
      this.dungeonMap.update(
        dt,
        this.elapsed,
        this.player.group.position,
        this.isoCamera.camera.quaternion,
        this.player.getBodyYaw(),
      );

      const strikes = this.dungeonMap.consumeEnemyStrikes();
      if (!this.isPlayerDying) {
        for (const strike of strikes) {
          const dealt = this.player.takeDamage(
            strike.damage,
            strike.dirX,
            strike.dirZ,
            strike.knockback,
          );
          if (dealt > 0) {
            this.damageFlashTimer = 0.24;
            if (this.player.hp <= 0) {
              this.startDeathSequence();
              break;
            }
          }
        }
      }

      if (!this.isPlayerDying) {
        const pickups = this.dungeonMap.updateLoot(
          dt,
          this.elapsed,
          this.player.group.position,
          this.player.potions < this.player.maxPotions,
        );
        for (const pickup of pickups) {
          this.applyLootPickup(pickup);
        }
      }
    } else {
      this.hubMap.update(dt, this.elapsed, this.player.group.position);
    }

    if (this.damageFlashTimer > 0) {
      this.damageFlashTimer = Math.max(0, this.damageFlashTimer - dt);
      this.damageFlashEl?.classList.add('active');
    } else {
      this.damageFlashEl?.classList.remove('active');
    }

    const nearbyPrompt = this.isPlayerDying
      ? null
      : activeMap.getNearbyInteractionPrompt(this.player.group.position);
    const interacted = this.input.consumeInteract();
    if (
      interacted &&
      nearbyPrompt?.action &&
      !this.isTransitioning &&
      !this.isPlayerDying
    ) {
      if (nearbyPrompt.action === 'enter-dungeon') {
        this.transitionToDungeon(1);
      } else if (nearbyPrompt.action === 'next-dungeon-floor') {
        this.transitionToDungeon(this.currentFloor + 1);
      } else if (nearbyPrompt.action === 'exit-dungeon') {
        this.transitionToHub();
      } else if (
        nearbyPrompt.action === 'open-chest' &&
        nearbyPrompt.targetId !== undefined &&
        this.dungeonMap
      ) {
        this.dungeonMap.openChest(nearbyPrompt.targetId);
      } else if (nearbyPrompt.action === 'open-potion-shop') {
        this.openPotionShop();
      }
    }

    if (
      this.activeLocation === 'dungeon' &&
      this.dungeonMap &&
      this.minimapCanvas &&
      this.minimapCtx
    ) {
      this.dungeonMap.renderMinimap(
        this.minimapCtx,
        this.minimapCanvas.width,
        this.minimapCanvas.height,
        this.player.group.position,
        this.player.getBodyYaw(),
      );
    }

    this.updateHud(moveInput.x, moveInput.y, nearbyPrompt);

    this.renderer.render(this.scene, this.isoCamera.camera);
    this.rafId = requestAnimationFrame(this.loop);
  };

  private updateHud(
    inputX: number,
    inputY: number,
    nearbyPrompt: InteractionPrompt | null,
  ): void {
    if (this.analogKnob) {
      const radiusPx = 13;
      const knobX = this.isPlayerDying ? 0 : inputX;
      const knobY = this.isPlayerDying ? 0 : inputY;
      const offsetX = knobX * radiusPx;
      const offsetY = -knobY * radiusPx;
      this.analogKnob.style.transform = `translate(calc(-50% + ${offsetX.toFixed(1)}px), calc(-50% + ${offsetY.toFixed(1)}px))`;
    }

    if (this.moveStateEl) {
      const skillLabel = this.player.getActiveSkillLabel();
      if (this.isPlayerDying) {
        this.moveStateEl.textContent = 'Tombou';
      } else if (skillLabel) {
        this.moveStateEl.textContent = skillLabel;
      } else if (this.player.isRunning()) {
        this.moveStateEl.textContent = 'Correndo';
      } else if (this.player.isMoving()) {
        this.moveStateEl.textContent = 'Andando';
      } else {
        this.moveStateEl.textContent = 'Parado';
      }
    }

    for (const ref of this.skillButtonRefs) {
      const state = this.player.getSkillState(ref.slot);
      ref.root.classList.toggle('is-active', state.active);
      ref.root.classList.toggle('on-cooldown', !state.ready);

      if (ref.overlay) {
        const deg =
          state.cooldownTotal > 0
            ? (state.cooldownRemaining / state.cooldownTotal) * 360
            : 0;
        ref.overlay.style.setProperty('--cd-deg', `${deg.toFixed(1)}deg`);
      }
      if (ref.timerText) {
        ref.timerText.textContent = state.ready
          ? ''
          : state.cooldownRemaining.toFixed(1);
      }
    }

    if (this.dungeonPromptEl) {
      if (nearbyPrompt && this.dungeonPromptTextEl) {
        this.dungeonPromptTextEl.textContent = nearbyPrompt.label;
      }
      const isActionable = Boolean(nearbyPrompt?.action);
      if (this.dungeonActionBtn) {
        this.dungeonActionBtn.classList.toggle('hidden', !isActionable);
      }
      if (isActionable && nearbyPrompt?.actionLabel && this.dungeonActionLabelEl) {
        this.dungeonActionLabelEl.textContent = nearbyPrompt.actionLabel;
      }
      this.dungeonPromptEl.classList.toggle('is-actionable', isActionable);
      this.dungeonPromptEl.classList.toggle('visible', nearbyPrompt !== null);
    }

    if (this.hpBarFillEl) {
      const pct = Math.max(
        0,
        Math.min(100, (this.player.hp / Math.max(1, this.player.maxHp)) * 100),
      );
      this.hpBarFillEl.style.width = `${pct.toFixed(1)}%`;
    }
    if (this.hpTextEl) {
      this.hpTextEl.textContent = `${Math.ceil(this.player.hp)}/${this.player.maxHp}`;
    }
    if (this.goldBankedEl) {
      this.goldBankedEl.textContent = String(this.bankedGold);
    }
    this.updatePotionShopHud();
    if (this.goldRunPillEl && this.goldRunEl) {
      const showRunGold =
        this.activeLocation === 'dungeon' || this.expeditionGold > 0;
      this.goldRunPillEl.classList.toggle('hidden', !showRunGold);
      if (this.expeditionGold !== this.lastDisplayedRunGold) {
        this.lastDisplayedRunGold = this.expeditionGold;
        this.goldRunEl.textContent = `+${this.expeditionGold}`;
        this.goldRunPillEl.setAttribute(
          'aria-label',
          `Ouro da run atual: +${this.expeditionGold} moedas`,
        );
      }
    }
    if (this.lootCountEl) {
      this.lootCountEl.textContent = String(this.collectedItems.length);
    }

    const potionCd = this.player.getPotionCooldownState();
    const isEmpty = this.player.potions <= 0;
    for (const ref of this.potionButtonRefs) {
      ref.root.classList.toggle('is-empty', isEmpty);
      ref.root.classList.toggle('on-cooldown', !isEmpty && !potionCd.ready);
      if (ref.badge) {
        ref.badge.textContent = String(this.player.potions);
      }
      if (ref.overlay) {
        const deg =
          !isEmpty && potionCd.total > 0
            ? (potionCd.remaining / potionCd.total) * 360
            : 0;
        ref.overlay.style.setProperty('--cd-deg', `${deg.toFixed(1)}deg`);
      }
      if (ref.timerText) {
        ref.timerText.textContent =
          !isEmpty && !potionCd.ready ? potionCd.remaining.toFixed(1) : '';
      }
    }
  }

  private openPotionShop(): void {
    if (this.activeLocation !== 'hub' || this.isTransitioning) return;
    this.updatePotionShopHud();
    this.potionShopMessageEl?.replaceChildren();
    this.potionShopEl?.classList.remove('hidden');
  }

  private closePotionShop = (): void => {
    this.potionShopEl?.classList.add('hidden');
  };

  private onBuyPotion = (): void => {
    const price = 25;
    if (this.player.potions >= this.player.maxPotions) {
      if (this.potionShopMessageEl) this.potionShopMessageEl.textContent = 'Você já está com o máximo de poções.';
      return;
    }
    if (this.bankedGold < price) {
      if (this.potionShopMessageEl) this.potionShopMessageEl.textContent = `Ouro insuficiente. Você precisa de ${price} moedas.`;
      return;
    }
    this.bankedGold -= price;
    this.player.addPotion();
    if (this.potionShopMessageEl) this.potionShopMessageEl.textContent = 'Poção comprada!';
    this.updatePotionShopHud();
  };

  private updatePotionShopHud(): void {
    if (this.potionShopGoldEl) this.potionShopGoldEl.textContent = String(this.bankedGold);
    if (this.potionShopCountEl) this.potionShopCountEl.textContent = `${this.player.potions}/${this.player.maxPotions}`;
    if (this.potionShopBuyBtn) this.potionShopBuyBtn.disabled = this.player.potions >= this.player.maxPotions;
  }

  private triggerRunGoldPulse(): void {
    if (!this.goldRunPillEl) return;

    this.goldRunPillEl.classList.remove('is-gain');
    void this.goldRunPillEl.offsetWidth;
    this.goldRunPillEl.classList.add('is-gain');

    if (this.goldPulseTimer !== null) {
      clearTimeout(this.goldPulseTimer);
    }
    this.goldPulseTimer = window.setTimeout(() => {
      this.goldPulseTimer = null;
      this.goldRunPillEl?.classList.remove('is-gain');
    }, 420);
  }

  private applyLootPickup(pickup: LootPickupResult): void {
    if (pickup.kind === 'gold' && pickup.goldAmount) {
      this.expeditionGold += pickup.goldAmount;
      this.triggerRunGoldPulse();
      this.pushLootToast(pickup.toastText, 'gold');
    } else if (pickup.kind === 'potion') {
      if (this.player.addPotion()) {
        this.pushLootToast(pickup.toastText, 'heal');
      }
    } else if (pickup.kind === 'equipment' && pickup.equipment) {
      this.collectedItems.push(pickup.equipment);
      this.pushLootToast(pickup.toastText, pickup.rarity);
    }
  }

  private pushLootToast(text: string, tone: ToastTone): void {
    if (!this.lootFeedEl) return;

    const toast = document.createElement('div');
    toast.className = `loot-toast loot-toast-${tone}`;
    toast.textContent = text;
    this.lootFeedEl.appendChild(toast);

    while (this.lootFeedEl.children.length > 4) {
      this.lootFeedEl.firstElementChild?.remove();
    }

    const hideTimer = window.setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateX(12px)';
      const removeTimer = window.setTimeout(() => {
        toast.remove();
      }, 260);
      this.toastTimers.push(removeTimer);
    }, 3100);
    this.toastTimers.push(hideTimer);
  }

  public dispose(): void {
    cancelAnimationFrame(this.rafId);
    for (const id of this.transitionTimers) {
      clearTimeout(id);
    }
    this.transitionTimers.length = 0;
    for (const id of this.toastTimers) {
      clearTimeout(id);
    }
    this.toastTimers.length = 0;
    if (this.deathSequenceTimer !== null) {
      clearTimeout(this.deathSequenceTimer);
      this.deathSequenceTimer = null;
    }
    if (this.goldPulseTimer !== null) {
      clearTimeout(this.goldPulseTimer);
      this.goldPulseTimer = null;
    }

    if (this.dungeonMap) {
      this.dungeonMap.dispose();
      this.dungeonMap = null;
    }
    if (this.dungeonTextures) {
      this.dungeonTextures.stoneFloorMap.dispose();
      this.dungeonTextures.stoneFloorBump.dispose();
      this.dungeonTextures.corridorFloorMap.dispose();
      this.dungeonTextures.stoneWallMap.dispose();
      this.dungeonTextures.cavernRockMap.dispose();
      this.dungeonTextures.lightShaftMap.dispose();
      this.dungeonTextures = null;
    }
    dungeonAssetLibrary.dispose();
    skeletonAssetLibrary.dispose();

    window.removeEventListener('resize', this.onResize);
    this.returnHubBtn?.removeEventListener('click', this.onReturnHubClick);
    this.potionShopBuyBtn?.removeEventListener('click', this.onBuyPotion);
    this.potionShopCloseBtn?.removeEventListener('click', this.closePotionShop);
    this.cleanupMobileUi();
    this.input.dispose(window);
    this.renderer.dispose();
  }
}
