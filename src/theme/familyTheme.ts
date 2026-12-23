/**
 * Unified Family Theme — single source of truth for all game colours,
 * typography, painted sky gradients, low-poly object palettes, and soft shadows.
 */
export const FAMILY_THEME = {
  fontFamily: "'Plus Jakarta Sans', system-ui, -apple-system, sans-serif",

  colors: {
    blue: '#1E88E5',
    blueLight: '#64B5F6',
    blueSoft: '#E3F2FD',

    orange: '#F57C00',
    orangeLight: '#FFA726',
    orangeSoft: '#FFF3E0',

    gold: '#FFC107',
    goldLight: '#FFE082',
    goldGlow: 'rgba(255, 193, 7, 0.42)',

    navy: '#1B2A41',
    navyMuted: '#4A5D78',

    white: '#FFFFFF',
    cream: '#FFF9F0',
    creamWarm: '#FFF3E2',

    softGreenBg: '#E6F6EC',
    softGreenText: '#2E7D4F',
    softGreenDot: '#4CAF50',
  },

  paintedBackground: {
    skyTop: '#CFE9FB',
    skyMid: '#FCE2CC',
    skyHorizon: '#FFF8ED',
    cloudMain: '#FFFFFF',
    cloudShadow: '#EEF5FC',
    hillFar: '#BFE0C2',
    hillMid: '#9FD1A4',
    turfLight: '#8AD08F',
    turfDark: '#78C27D',
    pitchLine: '#FFFDF8',
    distantFlagPole: '#9DB4CC',
    distantFlagPennant: '#F57C00',
    distantBannerBlue: '#64B5F6',
  },

  objects: {
    goalPostLight: '#FFFFFF',
    goalPostShade: '#E6EFF8',
    goalNet: 'rgba(255, 255, 255, 0.55)',
    ballWhite: '#FFFFFF',
    ballShade: '#EBF2F8',
    ballFacetBlue: '#1E88E5',
    ballFacetNavy: '#355070',
    playerBlue: '#1E88E5',
    playerBlueLight: '#64B5F6',
    playerWhite: '#FFFFFF',
    playerOutline: '#2E476B',
    targetGold: '#FFC107',
    targetOrange: '#F57C00',
    targetCream: '#FFF9F0',
    sparkleGold: '#FFC107',
    sparkleOrange: '#F57C00',
    sparkleWhite: '#FFFFFF',
  },

  shadows: {
    softCard: '0 14px 36px rgba(27, 42, 65, 0.10)',
    softPill: '0 8px 24px rgba(27, 42, 65, 0.10)',
    softButton: '0 10px 24px rgba(245, 124, 0, 0.28)',
    selectedGlow: '0 0 0 4px rgba(255, 193, 7, 0.55), 0 14px 30px rgba(27, 42, 65, 0.12)',
  },
} as const;
