export type QualityTier = 'high' | 'medium' | 'low';

export interface QualitySettings {
  tier: QualityTier;
  isMobile: boolean;
  pixelRatioCap: number;
  shadowsEnabled: boolean;
  shadowMapSize: number;
  torchLightCount: number;
  torchUpdateInterval: number;
  emberRatio: number;
  enemyFullRadius: number;
  enemyMidRadius: number;
  enemyVisibleRadius: number;
  enemyMidInterval: number;
  sectorForwardMargin: number;
}

export function detectIsMobileDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(pointer: coarse)').matches
  );
}

export function createQualitySettings(
  tier: QualityTier,
  isMobile: boolean,
): QualitySettings {
  if (isMobile) {
    if (tier === 'high') {
      return {
        tier,
        isMobile,
        pixelRatioCap: 1.35,
        shadowsEnabled: true,
        shadowMapSize: 1024,
        torchLightCount: 3,
        torchUpdateInterval: 0.12,
        emberRatio: 0.55,
        enemyFullRadius: 24,
        enemyMidRadius: 36,
        enemyVisibleRadius: 42,
        enemyMidInterval: 0.09,
        sectorForwardMargin: 16,
      };
    }
    if (tier === 'medium') {
      return {
        tier,
        isMobile,
        pixelRatioCap: 1.15,
        shadowsEnabled: true,
        shadowMapSize: 512,
        torchLightCount: 2,
        torchUpdateInterval: 0.18,
        emberRatio: 0.35,
        enemyFullRadius: 22,
        enemyMidRadius: 34,
        enemyVisibleRadius: 40,
        enemyMidInterval: 0.11,
        sectorForwardMargin: 14,
      };
    }
    return {
      tier: 'low',
      isMobile,
      pixelRatioCap: 0.95,
      shadowsEnabled: false,
      shadowMapSize: 512,
      torchLightCount: 2,
      torchUpdateInterval: 0.25,
      emberRatio: 0.2,
      enemyFullRadius: 20,
      enemyMidRadius: 30,
      enemyVisibleRadius: 36,
      enemyMidInterval: 0.14,
      sectorForwardMargin: 12,
    };
  }

  if (tier === 'high') {
    return {
      tier,
      isMobile,
      pixelRatioCap: 2.0,
      shadowsEnabled: true,
      shadowMapSize: 2048,
      torchLightCount: 6,
      torchUpdateInterval: 0.05,
      emberRatio: 1.0,
      enemyFullRadius: 28,
      enemyMidRadius: 42,
      enemyVisibleRadius: 52,
      enemyMidInterval: 0.08,
      sectorForwardMargin: 20,
    };
  }

  if (tier === 'medium') {
    return {
      tier,
      isMobile,
      pixelRatioCap: 1.45,
      shadowsEnabled: true,
      shadowMapSize: 1024,
      torchLightCount: 4,
      torchUpdateInterval: 0.1,
      emberRatio: 0.65,
      enemyFullRadius: 25,
      enemyMidRadius: 38,
      enemyVisibleRadius: 46,
      enemyMidInterval: 0.1,
      sectorForwardMargin: 18,
    };
  }

  return {
    tier: 'low',
    isMobile,
    pixelRatioCap: 1.1,
    shadowsEnabled: false,
    shadowMapSize: 512,
    torchLightCount: 2,
    torchUpdateInterval: 0.18,
    emberRatio: 0.35,
    enemyFullRadius: 22,
    enemyMidRadius: 34,
    enemyVisibleRadius: 42,
    enemyMidInterval: 0.12,
    sectorForwardMargin: 15,
  };
}

export class AutoQualityController {
  public readonly isMobile: boolean;
  private readonly maxTier: QualityTier;
  private currentSettings: QualitySettings;

  private windowTime = 0;
  private windowFrames = 0;
  private slowWindows = 0;
  private fastWindows = 0;
  private cooldownTimer = 3.0;

  constructor() {
    this.isMobile = detectIsMobileDevice();

    const cores =
      typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    const mem =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4
        : 4;

    let initialTier: QualityTier = 'high';
    if (this.isMobile) {
      initialTier = cores <= 4 && mem <= 3 ? 'low' : 'medium';
    }

    this.maxTier = this.isMobile ? 'medium' : 'high';
    this.currentSettings = createQualitySettings(initialTier, this.isMobile);
  }

  public getSettings(): QualitySettings {
    return this.currentSettings;
  }

  /**
   * Amostra o frame-time real e retorna novas configurações apenas quando
   * houver troca de nível de qualidade (com histerese para evitar oscilações).
   */
  public sampleFrame(dt: number, paused: boolean): QualitySettings | null {
    if (paused) {
      this.windowTime = 0;
      this.windowFrames = 0;
      return null;
    }

    if (this.cooldownTimer > 0) {
      this.cooldownTimer = Math.max(0, this.cooldownTimer - dt);
      return null;
    }

    this.windowTime += dt;
    this.windowFrames += 1;

    if (this.windowTime < 2.2) return null;

    const avgDt = this.windowTime / Math.max(1, this.windowFrames);
    const avgFps = 1 / Math.max(0.001, avgDt);
    this.windowTime = 0;
    this.windowFrames = 0;

    const currentTier = this.currentSettings.tier;
    const downgradeThreshold = this.isMobile ? 34 : 40;
    const upgradeThreshold = this.isMobile ? 54 : 56;

    if (avgFps < downgradeThreshold) {
      this.slowWindows += 1;
      this.fastWindows = 0;
      if (this.slowWindows >= 2) {
        this.slowWindows = 0;
        const nextTier: QualityTier | null =
          currentTier === 'high'
            ? 'medium'
            : currentTier === 'medium'
              ? 'low'
              : null;
        if (nextTier) {
          this.currentSettings = createQualitySettings(nextTier, this.isMobile);
          this.cooldownTimer = 4.0;
          return this.currentSettings;
        }
      }
    } else if (avgFps >= upgradeThreshold) {
      this.fastWindows += 1;
      this.slowWindows = 0;
      if (this.fastWindows >= 4) {
        this.fastWindows = 0;
        const nextTier: QualityTier | null =
          currentTier === 'low'
            ? 'medium'
            : currentTier === 'medium' && this.maxTier === 'high'
              ? 'high'
              : null;
        if (nextTier) {
          this.currentSettings = createQualitySettings(nextTier, this.isMobile);
          this.cooldownTimer = 5.0;
          return this.currentSettings;
        }
      }
    } else {
      this.slowWindows = 0;
      this.fastWindows = 0;
    }

    return null;
  }
}
