export interface StoredKneeSoccerStats {
  peakRomDeg: number;
  peakKickVelocityMs: number;
  totalKicks: number;
  totalGoals: number;
  bestSetAccuracyPct: number;
  lastUpdated: string | null;
}

export const KNEE_SOCCER_STORAGE_KEY = 'knee_soccer_telemetry_v1';

const DEFAULT_STATS: StoredKneeSoccerStats = {
  peakRomDeg: 0,
  peakKickVelocityMs: 0,
  totalKicks: 0,
  totalGoals: 0,
  bestSetAccuracyPct: 0,
  lastUpdated: null,
};

export function loadStoredTelemetry(): StoredKneeSoccerStats {
  try {
    const raw = window.localStorage.getItem(KNEE_SOCCER_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_STATS };
    const parsed = JSON.parse(raw) as Partial<StoredKneeSoccerStats>;
    return {
      peakRomDeg: typeof parsed.peakRomDeg === 'number' && Number.isFinite(parsed.peakRomDeg) ? parsed.peakRomDeg : 0,
      peakKickVelocityMs:
        typeof parsed.peakKickVelocityMs === 'number' && Number.isFinite(parsed.peakKickVelocityMs)
          ? parsed.peakKickVelocityMs
          : 0,
      totalKicks: typeof parsed.totalKicks === 'number' && Number.isFinite(parsed.totalKicks) ? parsed.totalKicks : 0,
      totalGoals: typeof parsed.totalGoals === 'number' && Number.isFinite(parsed.totalGoals) ? parsed.totalGoals : 0,
      bestSetAccuracyPct:
        typeof parsed.bestSetAccuracyPct === 'number' && Number.isFinite(parsed.bestSetAccuracyPct)
          ? parsed.bestSetAccuracyPct
          : 0,
      lastUpdated: typeof parsed.lastUpdated === 'string' ? parsed.lastUpdated : null,
    };
  } catch {
    return { ...DEFAULT_STATS };
  }
}

export function saveStoredTelemetry(stats: StoredKneeSoccerStats): void {
  try {
    window.localStorage.setItem(KNEE_SOCCER_STORAGE_KEY, JSON.stringify(stats));
  } catch {
    // Ignore storage quota or privacy-mode restrictions
  }
}

export function recordKickToStorage(romDeg: number, kickVelocityMs: number, isGoal: boolean): StoredKneeSoccerStats {
  const current = loadStoredTelemetry();
  const next: StoredKneeSoccerStats = {
    ...current,
    peakRomDeg: Math.max(current.peakRomDeg, Math.round(romDeg)),
    peakKickVelocityMs: Math.max(current.peakKickVelocityMs, Number(kickVelocityMs.toFixed(2))),
    totalKicks: current.totalKicks + 1,
    totalGoals: current.totalGoals + (isGoal ? 1 : 0),
    lastUpdated: new Date().toISOString(),
  };
  saveStoredTelemetry(next);
  return next;
}

export function updatePeakTelemetryInStorage(romDeg: number, velocityMs: number): StoredKneeSoccerStats {
  const current = loadStoredTelemetry();
  const roundedRom = Math.round(romDeg);
  const roundedVel = Number(velocityMs.toFixed(2));
  if (roundedRom <= current.peakRomDeg && roundedVel <= current.peakKickVelocityMs) {
    return current;
  }
  const next: StoredKneeSoccerStats = {
    ...current,
    peakRomDeg: Math.max(current.peakRomDeg, roundedRom),
    peakKickVelocityMs: Math.max(current.peakKickVelocityMs, roundedVel),
    lastUpdated: new Date().toISOString(),
  };
  saveStoredTelemetry(next);
  return next;
}

export function recordSetAccuracyToStorage(accuracyPct: number): StoredKneeSoccerStats {
  const current = loadStoredTelemetry();
  const next: StoredKneeSoccerStats = {
    ...current,
    bestSetAccuracyPct: Math.max(current.bestSetAccuracyPct, Math.round(accuracyPct)),
    lastUpdated: new Date().toISOString(),
  };
  saveStoredTelemetry(next);
  return next;
}

export function clearStoredTelemetry(): StoredKneeSoccerStats {
  const fresh = { ...DEFAULT_STATS };
  saveStoredTelemetry(fresh);
  return fresh;
}
