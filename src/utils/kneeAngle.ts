import { POSE } from '../services/tracking/landmarks';
import type { Landmark } from '../services/tracking/types';

export type LegSide = 'left' | 'right';
export type LegSelection = 'auto' | LegSide;

export interface LegKinematics {
  side: LegSide;
  /** Knee extension angle in degrees (90 = flexed seated, 180 = full extension). */
  angleDeg: number;
  /** Angular extension velocity in deg/s (positive = extending). */
  angularVelocityDegPerSec: number;
  /** Estimated linear foot/ankle kick speed in m/s. */
  footSpeedMs: number;
  /** Average landmark visibility (0–1). */
  confidence: number;
  /** Normalized landmarks for optional visual overlays. */
  hip: Landmark;
  knee: Landmark;
  ankle: Landmark;
  foot: Landmark;
}

const MIN_VISIBILITY = 0.35;
const ASSUMED_TIBIA_LENGTH_M = 0.42;

function isLandmarkValid(l: Landmark | undefined): l is Landmark {
  return !!l && (l.visibility === undefined || l.visibility >= MIN_VISIBILITY);
}

/**
 * Aspect-corrected 2D Euclidean distance between two normalized landmarks.
 */
export function aspectDistance(a: Landmark, b: Landmark, aspect: number): number {
  const dx = (a.x - b.x) * aspect;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

/**
 * Computes knee extension angle using the law of cosines / dot product formula:
 * theta = arccos( (V_hip_knee · V_ankle_knee) / (|V_hip_knee| |V_ankle_knee|) ) * 180 / pi
 *
 * Corrects horizontal coordinates by `aspect` (videoWidth / videoHeight) so
 * normalized x/y units are isotropic.
 */
export function calculateKneeAngleDeg(
  hip: Landmark,
  knee: Landmark,
  ankle: Landmark,
  aspect = 1,
): number {
  const vHipX = (hip.x - knee.x) * aspect;
  const vHipY = hip.y - knee.y;

  const vAnkleX = (ankle.x - knee.x) * aspect;
  const vAnkleY = ankle.y - knee.y;

  const magHip = Math.hypot(vHipX, vHipY);
  const magAnkle = Math.hypot(vAnkleX, vAnkleY);

  if (magHip < 1e-5 || magAnkle < 1e-5) return 90;

  const dot = vHipX * vAnkleX + vHipY * vAnkleY;
  const cosTheta = Math.max(-1, Math.min(1, dot / (magHip * magAnkle)));
  return (Math.acos(cosTheta) * 180) / Math.PI;
}

export interface KinematicsTrackerState {
  prevTimestampMs: number | null;
  prevAngleBySide: Record<LegSide, number | null>;
  prevFootBySide: Record<LegSide, Landmark | null>;
  smoothedAngleBySide: Record<LegSide, number | null>;
  smoothedSpeedBySide: Record<LegSide, number>;
  lastActiveSide: LegSide;
}

export function createKinematicsState(): KinematicsTrackerState {
  return {
    prevTimestampMs: null,
    prevAngleBySide: { left: null, right: null },
    prevFootBySide: { left: null, right: null },
    smoothedAngleBySide: { left: null, right: null },
    smoothedSpeedBySide: { left: 0, right: 0 },
    lastActiveSide: 'right',
  };
}

function extractSideKinematics(
  pose: Landmark[],
  aspect: number,
  side: LegSide,
  timestampMs: number,
  state: KinematicsTrackerState,
): LegKinematics | null {
  const hipIdx = side === 'left' ? POSE.LEFT_HIP : POSE.RIGHT_HIP;
  const kneeIdx = side === 'left' ? POSE.LEFT_KNEE : POSE.RIGHT_KNEE;
  const ankleIdx = side === 'left' ? POSE.LEFT_ANKLE : POSE.RIGHT_ANKLE;
  const footIdx = side === 'left' ? POSE.LEFT_FOOT_INDEX : POSE.RIGHT_FOOT_INDEX;

  const hip = pose[hipIdx];
  const knee = pose[kneeIdx];
  const ankle = pose[ankleIdx];
  const footRaw = pose[footIdx];

  if (!isLandmarkValid(hip) || !isLandmarkValid(knee) || !isLandmarkValid(ankle)) {
    return null;
  }

  const foot = isLandmarkValid(footRaw) ? footRaw : ankle;

  const rawAngle = calculateKneeAngleDeg(hip, knee, ankle, aspect);
  const prevSmoothed = state.smoothedAngleBySide[side];
  const angleDeg = prevSmoothed === null ? rawAngle : prevSmoothed * 0.65 + rawAngle * 0.35;
  state.smoothedAngleBySide[side] = angleDeg;

  const tibiaNorm = Math.max(0.08, aspectDistance(knee, ankle, aspect));
  const metersPerNormUnit = ASSUMED_TIBIA_LENGTH_M / tibiaNorm;

  let angularVelocityDegPerSec = 0;
  let instantSpeedMs = 0;

  if (state.prevTimestampMs !== null) {
    const dtSec = (timestampMs - state.prevTimestampMs) / 1000;
    if (dtSec > 0.008 && dtSec < 0.35) {
      const prevAngle = state.prevAngleBySide[side];
      if (prevAngle !== null) {
        angularVelocityDegPerSec = (angleDeg - prevAngle) / dtSec;
      }
      const prevFoot = state.prevFootBySide[side];
      if (prevFoot !== null) {
        const distNorm = aspectDistance(foot, prevFoot, aspect);
        // Clamp extreme single-frame tracking glitches to 8 m/s
        instantSpeedMs = Math.min(8.0, (distNorm * metersPerNormUnit) / dtSec);
      }
    }
  }

  // Smooth foot speed with faster attack and gentle decay
  const prevSpeed = state.smoothedSpeedBySide[side];
  const alpha = instantSpeedMs > prevSpeed ? 0.55 : 0.3;
  const footSpeedMs = prevSpeed * (1 - alpha) + instantSpeedMs * alpha;

  state.prevAngleBySide[side] = angleDeg;
  state.prevFootBySide[side] = foot;
  state.smoothedSpeedBySide[side] = footSpeedMs;

  const confidence =
    ((hip.visibility ?? 0.9) +
      (knee.visibility ?? 0.9) +
      (ankle.visibility ?? 0.9) +
      (foot.visibility ?? 0.8)) /
    4;

  return {
    side,
    angleDeg,
    angularVelocityDegPerSec,
    footSpeedMs,
    confidence,
    hip,
    knee,
    ankle,
    foot,
  };
}

/**
 * Evaluates knee extension angle and foot velocity from a MediaPipe Pose frame.
 */
export function evaluateKneeKinematics(
  pose: Landmark[] | undefined,
  aspect: number,
  timestampMs: number,
  selection: LegSelection,
  state: KinematicsTrackerState,
): LegKinematics | null {
  if (!pose || pose.length < 29) return null;

  const left = selection === 'right' ? null : extractSideKinematics(pose, aspect, 'left', timestampMs, state);
  const right = selection === 'left' ? null : extractSideKinematics(pose, aspect, 'right', timestampMs, state);
  state.prevTimestampMs = timestampMs;

  if (selection === 'left') return left;
  if (selection === 'right') return right;

  if (left && !right) {
    state.lastActiveSide = 'left';
    return left;
  }
  if (right && !left) {
    state.lastActiveSide = 'right';
    return right;
  }
  if (!left && !right) return null;

  // Both visible in auto mode: pick whichever leg is extending faster or noticeably higher angle
  const leftScore =
    left!.confidence * 0.4 +
    Math.max(0, left!.angularVelocityDegPerSec) * 0.01 +
    left!.footSpeedMs * 0.5 +
    (state.lastActiveSide === 'left' ? 0.18 : 0);
  const rightScore =
    right!.confidence * 0.4 +
    Math.max(0, right!.angularVelocityDegPerSec) * 0.01 +
    right!.footSpeedMs * 0.5 +
    (state.lastActiveSide === 'right' ? 0.18 : 0);

  const chosen = leftScore > rightScore ? left! : right!;
  state.lastActiveSide = chosen.side;
  return chosen;
}
