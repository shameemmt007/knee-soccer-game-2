import { useCallback, useEffect, useRef, useState } from 'react';
import { useCamera } from '../hooks/useCamera';
import { useTracker } from '../hooks/useTracker';
import { describeCameraError } from '../services/camera/errorMessages';
import type { OverlayStyle } from '../services/tracking/drawing';
import type { TrackingFrame } from '../services/tracking/types';
import { FAMILY_THEME } from '../theme/familyTheme';
import {
  createKinematicsState,
  evaluateKneeKinematics,
  type LegKinematics,
  type LegSelection,
} from '../utils/kneeAngle';
import { soccerAudio } from '../utils/soccerAudio';
import {
  loadStoredTelemetry,
  recordKickToStorage,
  recordSetAccuracyToStorage,
  updatePeakTelemetryInStorage,
} from '../utils/storage';
import { CameraBusy, CameraErrorOverlay, CameraPermissionPrompt } from './camera/CameraOverlays';
import { CameraPill, CameraView } from './camera/CameraView';
import './KneeSoccerModule.css';

type TargetCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
type KickPhase = 'waiting_flex' | 'ready' | 'extending' | 'flight' | 'set_complete';
type SensitivityMode = 'ultra-gentle' | 'calm' | 'responsive';
type ScreenView = 'start' | 'playing';

const CORNERS: readonly TargetCorner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const SET_SIZE = 10;
const POINTS_PER_GOAL = 100;

interface SensitivityConfig {
  label: string;
  targetAngleDeg: number;
  flexReadyDeg: number;
  extendStartDeg: number;
  flightDurationBaseMs: number;
}

const SENSITIVITY_CONFIGS: Record<SensitivityMode, SensitivityConfig> = {
  'ultra-gentle': {
    label: 'Ultra Gentle',
    targetAngleDeg: 150,
    flexReadyDeg: 126,
    extendStartDeg: 130,
    flightDurationBaseMs: 980,
  },
  calm: {
    label: 'Calm',
    targetAngleDeg: 160,
    flexReadyDeg: 122,
    extendStartDeg: 128,
    flightDurationBaseMs: 820,
  },
  responsive: {
    label: 'Responsive',
    targetAngleDeg: 165,
    flexReadyDeg: 118,
    extendStartDeg: 125,
    flightDurationBaseMs: 660,
  },
};

const FAMILY_SKELETON_STYLE: OverlayStyle = {
  line: 'rgba(30, 136, 229, 0.92)',
  point: '#FFFFFF',
  lineWidth: 3,
  pointRadius: 4,
};

interface BallFlight {
  active: boolean;
  startTime: number;
  durationMs: number;
  fromX: number;
  fromY: number;
  ctrlX: number;
  ctrlY: number;
  toX: number;
  toY: number;
  isGoal: boolean;
  corner: TargetCorner;
  kickAngleDeg: number;
  kickSpeedMs: number;
  resolved: boolean;
}

interface SparkleParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  rotation: number;
  vRot: number;
  life: number;
  maxLife: number;
}

interface ScorePopup {
  x: number;
  y: number;
  text: string;
  subtext?: string;
  color: string;
  life: number;
  maxLife: number;
}

interface KickEngineState {
  phase: KickPhase;
  peakAngleInAttempt: number;
  peakSpeedInAttempt: number;
  activeCorner: TargetCorner;
  netRippleUntil: number;
  hitCornerFlash: { corner: TargetCorner; until: number } | null;
  lastMissNoteUntil: number;
}

interface HudUiState {
  angleDeg: number;
  phase: KickPhase;
  activeCorner: TargetCorner;
  kicksCompleted: number;
  goalsScored: number;
  score: number;
  peakSessionRomDeg: number;
  peakSessionSpeedMs: number;
  poseDetected: boolean;
  activeLegLabel: string;
  gentleNoteActive: boolean;
}

function pickNextCorner(prev: TargetCorner): TargetCorner {
  const candidates = CORNERS.filter((c) => c !== prev);
  return candidates[Math.floor(Math.random() * candidates.length)];
}

/** Draws a soft painted low-poly cloud cluster along the edges of the sky. */
function drawPaintedCloud(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  // Soft shadow base
  ctx.fillStyle = FAMILY_THEME.paintedBackground.cloudShadow;
  ctx.beginPath();
  ctx.arc(-44, 10, 34, 0, Math.PI * 2);
  ctx.arc(0, 4, 44, 0, Math.PI * 2);
  ctx.arc(48, 12, 32, 0, Math.PI * 2);
  ctx.fill();

  // Bright soft cloud puffs
  ctx.fillStyle = FAMILY_THEME.paintedBackground.cloudMain;
  ctx.beginPath();
  ctx.arc(-46, 2, 34, 0, Math.PI * 2);
  ctx.arc(-8, -12, 44, 0, Math.PI * 2);
  ctx.arc(36, -4, 36, 0, Math.PI * 2);
  ctx.arc(62, 10, 24, 0, Math.PI * 2);
  ctx.arc(-72, 12, 22, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

/** Draws a low-poly flat-shaded soccer ball using blue, navy, and white polygons. */
function drawLowPolySoccerBall(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  rotation: number,
): void {
  ctx.save();
  ctx.translate(x, y);

  // Base white polygon sphere
  ctx.beginPath();
  const sides = 12;
  for (let i = 0; i < sides; i++) {
    const a = (i * Math.PI * 2) / sides;
    const px = Math.cos(a) * radius;
    const py = Math.sin(a) * radius;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = FAMILY_THEME.objects.ballWhite;
  ctx.fill();
  ctx.lineWidth = Math.max(1.5, radius * 0.08);
  ctx.strokeStyle = FAMILY_THEME.objects.ballFacetNavy;
  ctx.stroke();

  ctx.save();
  ctx.clip();
  ctx.rotate(rotation);

  // Soft lower-right facet shadow
  ctx.fillStyle = FAMILY_THEME.objects.ballShade;
  ctx.beginPath();
  ctx.moveTo(-radius, radius * 0.25);
  ctx.lineTo(radius, -radius * 0.25);
  ctx.lineTo(radius, radius);
  ctx.lineTo(-radius, radius);
  ctx.closePath();
  ctx.fill();

  // Center pentagon in family blue/navy
  ctx.fillStyle = FAMILY_THEME.objects.ballFacetNavy;
  ctx.beginPath();
  for (let i = 0; i < 5; i++) {
    const a = (i * 2 * Math.PI) / 5 - Math.PI / 2;
    const px = Math.cos(a) * radius * 0.34;
    const py = Math.sin(a) * radius * 0.34;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();

  // Outer blue facets
  ctx.fillStyle = FAMILY_THEME.objects.ballFacetBlue;
  for (let i = 0; i < 5; i++) {
    const a = (i * 2 * Math.PI) / 5 - Math.PI / 2;
    const cx = Math.cos(a) * radius * 0.85;
    const cy = Math.sin(a) * radius * 0.85;
    ctx.beginPath();
    for (let k = 0; k < 5; k++) {
      const ka = a + (k * 2 * Math.PI) / 5;
      const px = cx + Math.cos(ka) * radius * 0.24;
      const py = cy + Math.sin(ka) * radius * 0.24;
      if (k === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  }

  ctx.restore();
  ctx.restore();
}

/** Draws a gold/orange low-poly corner target with a soft glow and thin outer ring. */
function drawGoldTarget(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  isActive: boolean,
  isFlashing: boolean,
  now: number,
): void {
  ctx.save();

  if (isActive) {
    const pulse = 1 + Math.sin(now * 0.004) * 0.08;
    const glow = ctx.createRadialGradient(x, y, radius * 0.3, x, y, radius * 1.85 * pulse);
    glow.addColorStop(0, 'rgba(255, 193, 7, 0.45)');
    glow.addColorStop(1, 'rgba(255, 193, 7, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(x, y, radius * 1.85 * pulse, 0, Math.PI * 2);
    ctx.fill();

    // Thin outer gold ring
    ctx.beginPath();
    ctx.arc(x, y, radius * 1.24 * pulse, 0, Math.PI * 2);
    ctx.strokeStyle = FAMILY_THEME.objects.targetGold;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  if (isFlashing) {
    ctx.beginPath();
    ctx.arc(x, y, radius * 1.7, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 193, 7, 0.32)';
    ctx.fill();
  }

  ctx.globalAlpha = isActive ? 1 : 0.45;

  // Low-poly octagon outer orange target
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI * 2) / 8 + Math.PI / 8;
    const px = x + Math.cos(a) * radius;
    const py = y + Math.sin(a) * radius;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = FAMILY_THEME.objects.targetOrange;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = FAMILY_THEME.objects.targetCream;
  ctx.stroke();

  // Middle cream ring
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.68, 0, Math.PI * 2);
  ctx.fillStyle = FAMILY_THEME.objects.targetCream;
  ctx.fill();

  // Inner gold jewel
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.38, 0, Math.PI * 2);
  ctx.fillStyle = FAMILY_THEME.objects.targetGold;
  ctx.fill();

  ctx.restore();
}

/** Draws the low-poly blue & white player leg/cleat at the foreground spot. */
function drawLowPolyPlayerFoot(
  ctx: CanvasRenderingContext2D,
  ballX: number,
  ballY: number,
  kneeAngleDeg: number,
  isTargetReached: boolean,
  w: number,
  h: number,
): void {
  const clamped = Math.max(85, Math.min(180, kneeAngleDeg));
  const progress = (clamped - 90) / 90;

  const kneePivotX = ballX - w * 0.08;
  const kneePivotY = ballY + h * 0.01;

  const swingAngle = (1 - progress) * 0.9 - 0.16;
  const shinLen = Math.min(w, h) * 0.16;
  const footX = kneePivotX + Math.sin(swingAngle + 0.55) * shinLen * 0.55 + progress * w * 0.05;
  const footY = kneePivotY + Math.cos(swingAngle) * shinLen * 0.52 - progress * h * 0.05;

  ctx.save();

  // Soft ground shadow under player leg
  ctx.beginPath();
  ctx.ellipse(kneePivotX + w * 0.02, ballY + h * 0.055, w * 0.055, h * 0.016, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(27, 42, 65, 0.12)';
  ctx.fill();

  // Thigh & shin in bright blue and white low-poly facets
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(14, w * 0.017);
  ctx.strokeStyle = FAMILY_THEME.objects.playerBlue;
  ctx.beginPath();
  ctx.moveTo(kneePivotX - w * 0.028, kneePivotY + h * 0.11);
  ctx.lineTo(kneePivotX, kneePivotY);
  ctx.stroke();

  ctx.lineWidth = Math.max(10, w * 0.013);
  ctx.strokeStyle = FAMILY_THEME.objects.playerWhite;
  ctx.beginPath();
  ctx.moveTo(kneePivotX, kneePivotY);
  ctx.lineTo(footX, footY);
  ctx.stroke();

  // Knee cap joint in light blue & white
  ctx.beginPath();
  ctx.arc(kneePivotX, kneePivotY, Math.max(7, w * 0.01), 0, Math.PI * 2);
  ctx.fillStyle = isTargetReached
    ? FAMILY_THEME.objects.targetGold
    : FAMILY_THEME.objects.playerBlueLight;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = FAMILY_THEME.objects.playerWhite;
  ctx.stroke();

  // Low-poly blue & white cleat
  ctx.translate(footX, footY);
  ctx.rotate(-0.22 + progress * 0.4);
  const shoeW = Math.max(32, w * 0.042);
  const shoeH = Math.max(16, w * 0.022);

  ctx.beginPath();
  ctx.moveTo(-shoeW * 0.25, -shoeH * 0.45);
  ctx.lineTo(shoeW * 0.52, -shoeH * 0.35);
  ctx.lineTo(shoeW * 0.72, shoeH * 0.15);
  ctx.lineTo(shoeW * 0.6, shoeH * 0.48);
  ctx.lineTo(-shoeW * 0.28, shoeH * 0.48);
  ctx.closePath();
  ctx.fillStyle = FAMILY_THEME.objects.playerBlue;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = FAMILY_THEME.objects.playerWhite;
  ctx.stroke();

  // White cleat stripe
  ctx.fillStyle = FAMILY_THEME.objects.playerWhite;
  ctx.beginPath();
  ctx.moveTo(shoeW * 0.05, -shoeH * 0.35);
  ctx.lineTo(shoeW * 0.24, -shoeH * 0.32);
  ctx.lineTo(shoeW * 0.18, shoeH * 0.42);
  ctx.lineTo(-shoeW * 0.02, shoeH * 0.42);
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}

/** Highlights the tracked leg vector and knee angle gently on the mirrored camera canvas. */
function drawCameraLegGoniometer(
  ctx: CanvasRenderingContext2D,
  kinematics: LegKinematics,
  targetDeg: number,
): void {
  const { width, height } = ctx.canvas;
  const hx = kinematics.hip.x * width;
  const hy = kinematics.hip.y * height;
  const kx = kinematics.knee.x * width;
  const ky = kinematics.knee.y * height;
  const ax = kinematics.ankle.x * width;
  const ay = kinematics.ankle.y * height;
  const fx = kinematics.foot.x * width;
  const fy = kinematics.foot.y * height;

  const reached = kinematics.angleDeg >= targetDeg;
  const color = reached ? FAMILY_THEME.colors.gold : FAMILY_THEME.colors.blue;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(hx, hy);
  ctx.lineTo(kx, ky);
  ctx.lineTo(ax, ay);
  ctx.lineTo(fx, fy);
  ctx.stroke();

  // Angle label (un-mirrored for readable text)
  ctx.save();
  ctx.translate(kx, ky - 20);
  ctx.scale(-1, 1);
  const text = `${Math.round(kinematics.angleDeg)}°`;
  ctx.font = `700 15px ${FAMILY_THEME.fontFamily}`;
  const textW = ctx.measureText(text).width;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.beginPath();
  ctx.roundRect(-textW / 2 - 8, -12, textW + 16, 24, 999);
  ctx.fill();
  ctx.fillStyle = FAMILY_THEME.colors.navy;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 0, 0);
  ctx.restore();

  ctx.restore();
}

function ModeCardIllustration({ side }: { side: LegSelection }) {
  return (
    <svg width="140" height="72" viewBox="0 0 140 72" fill="none" aria-hidden="true">
      {/* Low-poly meadow arc */}
      <path d="M12 64 Q70 46 128 64 Z" fill="rgba(255,255,255,0.22)" />
      {/* Gold target circle */}
      <circle cx={side === 'left' ? 32 : side === 'right' ? 108 : 70} cy="26" r="14" fill="#F57C00" stroke="#FFF9F0" strokeWidth="2.5" />
      <circle cx={side === 'left' ? 32 : side === 'right' ? 108 : 70} cy="26" r="7" fill="#FFC107" />
      {/* Low-poly white & blue soccer ball */}
      <circle cx="70" cy="48" r="12" fill="#FFFFFF" stroke="#1B2A41" strokeWidth="1.5" />
      <polygon points="70,42 75,46 73,52 67,52 65,46" fill="#1E88E5" />
      {/* Direction gentle arc */}
      {side !== 'auto' && (
        <path
          d={side === 'left' ? 'M60 44 Q46 36 38 30' : 'M80 44 Q94 36 102 30'}
          stroke="#FFE082"
          strokeWidth="2.5"
          strokeDasharray="4 4"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

export function KneeSoccerModule() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pitchCanvasRef = useRef<HTMLCanvasElement>(null);

  const camera = useCamera(videoRef);

  const [screen, setScreen] = useState<ScreenView>('start');
  const screenRef = useRef<ScreenView>('start');

  const [legSelection, setLegSelection] = useState<LegSelection>('auto');
  const legSelectionRef = useRef<LegSelection>('auto');

  const [sensitivity, setSensitivity] = useState<SensitivityMode>('calm');
  const sensitivityRef = useRef<SensitivityMode>('calm');

  const [muted, setMuted] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);

  const [hud, setHud] = useState<HudUiState>({
    angleDeg: 92,
    phase: 'ready',
    activeCorner: 'top-right',
    kicksCompleted: 0,
    goalsScored: 0,
    score: 0,
    peakSessionRomDeg: 0,
    peakSessionSpeedMs: 0,
    poseDetected: false,
    activeLegLabel: 'Auto',
    gentleNoteActive: false,
  });

  const kinematicsStateRef = useRef(createKinematicsState());
  const engineRef = useRef<KickEngineState>({
    phase: 'ready',
    peakAngleInAttempt: 92,
    peakSpeedInAttempt: 0,
    activeCorner: 'top-right',
    netRippleUntil: 0,
    hitCornerFlash: null,
    lastMissNoteUntil: 0,
  });

  const liveMetricsRef = useRef({
    angleDeg: 92,
    footSpeedMs: 0,
    kicksCompleted: 0,
    goalsScored: 0,
    score: 0,
    peakSessionRomDeg: 0,
    peakSessionSpeedMs: 0,
    poseDetected: false,
    activeLegLabel: 'Auto',
  });

  const flightRef = useRef<BallFlight>({
    active: false,
    startTime: 0,
    durationMs: 820,
    fromX: 0,
    fromY: 0,
    ctrlX: 0,
    ctrlY: 0,
    toX: 0,
    toY: 0,
    isGoal: true,
    corner: 'top-right',
    kickAngleDeg: 162,
    kickSpeedMs: 1.8,
    resolved: false,
  });

  const sparklesRef = useRef<SparkleParticle[]>([]);
  const popupsRef = useRef<ScorePopup[]>([]);
  const lastUiSyncRef = useRef(0);

  const syncHudNow = useCallback(() => {
    const m = liveMetricsRef.current;
    const e = engineRef.current;
    const now = performance.now();
    setHud({
      angleDeg: Math.round(m.angleDeg),
      phase: e.phase,
      activeCorner: e.activeCorner,
      kicksCompleted: m.kicksCompleted,
      goalsScored: m.goalsScored,
      score: m.score,
      peakSessionRomDeg: Math.round(m.peakSessionRomDeg),
      peakSessionSpeedMs: Number(m.peakSessionSpeedMs.toFixed(1)),
      poseDetected: m.poseDetected,
      activeLegLabel: m.activeLegLabel,
      gentleNoteActive: e.lastMissNoteUntil > now,
    });
  }, []);

  const launchBall = useCallback(
    (isGoal: boolean, kickAngleDeg: number, kickSpeedMs: number) => {
      const canvas = pitchCanvasRef.current;
      const w = canvas?.clientWidth || 1000;
      const h = canvas?.clientHeight || 660;
      const e = engineRef.current;
      const cfg = SENSITIVITY_CONFIGS[sensitivityRef.current];

      const goalW = Math.min(w * 0.56, 560);
      const goalH = h * 0.30;
      const goalLeft = (w - goalW) / 2;
      const goalTop = h * 0.24;
      const padX = goalW * 0.13;
      const padY = goalH * 0.24;

      const cornerCoords: Record<TargetCorner, { x: number; y: number }> = {
        'top-left': { x: goalLeft + padX, y: goalTop + padY },
        'top-right': { x: goalLeft + goalW - padX, y: goalTop + padY },
        'bottom-left': { x: goalLeft + padX, y: goalTop + goalH - padY },
        'bottom-right': { x: goalLeft + goalW - padX, y: goalTop + goalH - padY },
      };

      const target = cornerCoords[e.activeCorner];
      const missOffsetX = e.activeCorner.includes('left') ? -goalW * 0.11 : goalW * 0.11;
      const missOffsetY = e.activeCorner.includes('top') ? -goalH * 0.12 : 0;

      const toX = isGoal ? target.x : target.x + missOffsetX;
      const toY = isGoal ? target.y : target.y + missOffsetY;
      const fromX = w * 0.5;
      const fromY = h * 0.77;

      const effectiveSpeed = Math.max(1.0, Math.min(3.8, kickSpeedMs));
      const durationMs = Math.max(520, cfg.flightDurationBaseMs - (effectiveSpeed - 1.0) * 65);

      flightRef.current = {
        active: true,
        startTime: performance.now(),
        durationMs,
        fromX,
        fromY,
        ctrlX: (fromX + toX) / 2 + (toX < fromX ? -w * 0.035 : w * 0.035),
        ctrlY: Math.min(fromY, toY) - h * 0.11,
        toX,
        toY,
        isGoal,
        corner: e.activeCorner,
        kickAngleDeg,
        kickSpeedMs: effectiveSpeed,
        resolved: false,
      };

      e.phase = 'flight';
      liveMetricsRef.current.peakSessionSpeedMs = Math.max(
        liveMetricsRef.current.peakSessionSpeedMs,
        effectiveSpeed,
      );

      soccerAudio.playKick();
      syncHudNow();
    },
    [syncHudNow],
  );

  const processAngleSample = useCallback(
    (angleDeg: number, footSpeedMs: number) => {
      if (screenRef.current !== 'playing') return;

      const m = liveMetricsRef.current;
      const e = engineRef.current;
      const cfg = SENSITIVITY_CONFIGS[sensitivityRef.current];

      m.angleDeg = angleDeg;
      m.footSpeedMs = footSpeedMs;
      m.peakSessionRomDeg = Math.max(m.peakSessionRomDeg, angleDeg);
      if (footSpeedMs > 0.25) {
        m.peakSessionSpeedMs = Math.max(m.peakSessionSpeedMs, footSpeedMs);
      }

      if (e.phase === 'set_complete' || e.phase === 'flight') {
        return;
      }

      if (e.phase === 'waiting_flex') {
        if (angleDeg <= cfg.flexReadyDeg) {
          e.phase = 'ready';
          e.peakAngleInAttempt = angleDeg;
          e.peakSpeedInAttempt = 0;
        }
        return;
      }

      if (e.phase === 'ready') {
        if (angleDeg >= cfg.extendStartDeg) {
          e.phase = 'extending';
          e.peakAngleInAttempt = angleDeg;
          e.peakSpeedInAttempt = footSpeedMs;
        }
        return;
      }

      if (e.phase === 'extending') {
        e.peakAngleInAttempt = Math.max(e.peakAngleInAttempt, angleDeg);
        e.peakSpeedInAttempt = Math.max(e.peakSpeedInAttempt, footSpeedMs);

        if (angleDeg >= cfg.targetAngleDeg) {
          const shotSpeed = Math.max(1.5, e.peakSpeedInAttempt);
          launchBall(true, Math.round(e.peakAngleInAttempt), shotSpeed);
          return;
        }

        if (e.peakAngleInAttempt >= 135 && angleDeg <= e.peakAngleInAttempt - 12) {
          const shotSpeed = Math.max(1.1, e.peakSpeedInAttempt);
          launchBall(false, Math.round(e.peakAngleInAttempt), shotSpeed);
        }
      }
    },
    [launchBall],
  );

  const onPoseFrame = useCallback(
    (frame: TrackingFrame) => {
      const now = performance.now();
      const kinematics = evaluateKneeKinematics(
        frame.pose,
        frame.aspect,
        frame.timestamp,
        legSelectionRef.current,
        kinematicsStateRef.current,
      );

      if (kinematics) {
        liveMetricsRef.current.poseDetected = true;
        liveMetricsRef.current.activeLegLabel =
          kinematics.side === 'left' ? 'Left Leg' : 'Right Leg';

        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (ctx) {
          drawCameraLegGoniometer(
            ctx,
            kinematics,
            SENSITIVITY_CONFIGS[sensitivityRef.current].targetAngleDeg,
          );
        }

        processAngleSample(kinematics.angleDeg, kinematics.footSpeedMs);

        if (kinematics.angleDeg >= 120 || kinematics.footSpeedMs >= 0.8) {
          updatePeakTelemetryInStorage(kinematics.angleDeg, kinematics.footSpeedMs);
        }
      } else {
        liveMetricsRef.current.poseDetected = false;
      }

      if (now - lastUiSyncRef.current >= 90) {
        lastUiSyncRef.current = now;
        syncHudNow();
      }
    },
    [processAngleSample, syncHudNow],
  );

  const tracker = useTracker({
    kind: 'pose',
    videoRef,
    canvasRef,
    enabled: camera.status === 'active',
    onFrame: onPoseFrame,
    overlayStyle: FAMILY_SKELETON_STYLE,
  });

  const resetSet = useCallback(
    (playCue = false) => {
      const m = liveMetricsRef.current;
      const e = engineRef.current;
      const cfg = SENSITIVITY_CONFIGS[sensitivityRef.current];
      m.kicksCompleted = 0;
      m.goalsScored = 0;
      m.score = 0;
      m.peakSessionRomDeg = 0;
      m.peakSessionSpeedMs = 0;
      m.angleDeg = 92;
      e.phase = m.angleDeg <= cfg.flexReadyDeg ? 'ready' : 'waiting_flex';
      e.activeCorner = pickNextCorner(e.activeCorner);
      e.lastMissNoteUntil = 0;
      flightRef.current.active = false;
      sparklesRef.current = [];
      popupsRef.current = [];
      if (playCue) soccerAudio.playWhistle();
      syncHudNow();
    },
    [syncHudNow],
  );

  const handleStartGame = () => {
    screenRef.current = 'playing';
    setScreen('playing');
    soccerAudio.startMusic();
    resetSet(false);
  };

  const handleOpenModeScreen = () => {
    screenRef.current = 'start';
    setScreen('start');
    flightRef.current.active = false;
    syncHudNow();
  };

  const handleRecenter = () => {
    kinematicsStateRef.current = createKinematicsState();
    const m = liveMetricsRef.current;
    const e = engineRef.current;
    if (e.phase !== 'flight' && e.phase !== 'set_complete') {
      m.angleDeg = 92;
      e.phase = 'ready';
      e.lastMissNoteUntil = 0;
    }
    syncHudNow();
  };

  const handleToggleCamera = () => {
    setCameraOpen((prev) => {
      const next = !prev;
      if (next && camera.status === 'idle') {
        void camera.start();
      }
      return next;
    });
  };

  const handleToggleSound = () => {
    setMuted((prev) => {
      const next = !prev;
      soccerAudio.setMuted(next);
      return next;
    });
  };

  const handleSelectLeg = (sel: LegSelection) => {
    setLegSelection(sel);
    legSelectionRef.current = sel;
  };

  const handleSelectSensitivity = (mode: SensitivityMode) => {
    setSensitivity(mode);
    sensitivityRef.current = mode;
  };

  /** Allows gentle manual kick via pitch click or Spacebar when practising without camera. */
  const triggerGentlePracticeKick = useCallback(() => {
    if (screenRef.current !== 'playing') return;
    const e = engineRef.current;
    if (e.phase === 'flight' || e.phase === 'set_complete') return;

    const cfg = SENSITIVITY_CONFIGS[sensitivityRef.current];
    const angle = cfg.targetAngleDeg + 6;
    const speed = 1.9;
    liveMetricsRef.current.angleDeg = angle;
    liveMetricsRef.current.peakSessionRomDeg = Math.max(
      liveMetricsRef.current.peakSessionRomDeg,
      angle,
    );
    launchBall(true, angle, speed);

    // Gently return virtual foot back toward ready angle after kick
    window.setTimeout(() => {
      if (engineRef.current.phase !== 'flight') {
        liveMetricsRef.current.angleDeg = 92;
        if (engineRef.current.phase === 'waiting_flex') {
          engineRef.current.phase = 'ready';
        }
        syncHudNow();
      }
    }, 850);
  }, [launchBall, syncHudNow]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.code === 'Space' && screenRef.current === 'playing') {
        ev.preventDefault();
        triggerGentlePracticeKick();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      soccerAudio.stopMusic();
    };
  }, [triggerGentlePracticeKick]);

  // Main calm 60fps painted world + low-poly soccer pitch animation loop
  useEffect(() => {
    const canvas = pitchCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let lastFrameTime = performance.now();

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = canvas.clientWidth || window.innerWidth;
      const ch = canvas.clientHeight || window.innerHeight;
      if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(ch * dpr);
      }
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();

    const spawnSparkles = (cx: number, cy: number) => {
      const palette = [
        FAMILY_THEME.objects.sparkleGold,
        FAMILY_THEME.objects.sparkleOrange,
        FAMILY_THEME.objects.sparkleWhite,
      ];
      for (let i = 0; i < 22; i++) {
        const angle = (i * Math.PI * 2) / 22 + Math.random() * 0.25;
        const spd = 45 + Math.random() * 95;
        sparklesRef.current.push({
          x: cx,
          y: cy,
          vx: Math.cos(angle) * spd,
          vy: Math.sin(angle) * spd - 20,
          size: 5 + Math.random() * 5,
          color: palette[i % palette.length],
          rotation: Math.random() * Math.PI,
          vRot: (Math.random() - 0.5) * 3.5,
          life: 0,
          maxLife: 0.95 + Math.random() * 0.45,
        });
      }
    };

    const render = (now: number) => {
      rafId = requestAnimationFrame(render);
      const dt = Math.min(0.05, (now - lastFrameTime) / 1000);
      lastFrameTime = now;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.width / dpr;
      const h = canvas.height / dpr;

      ctx.save();
      ctx.scale(dpr, dpr);

      // 1. Soft painted sky gradient: light blue -> peach -> cream
      const skyGrad = ctx.createLinearGradient(0, 0, 0, h * 0.55);
      skyGrad.addColorStop(0, FAMILY_THEME.paintedBackground.skyTop);
      skyGrad.addColorStop(0.58, FAMILY_THEME.paintedBackground.skyMid);
      skyGrad.addColorStop(1, FAMILY_THEME.paintedBackground.skyHorizon);
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, w, h);

      // 2. Big soft clouds on the LEFT and RIGHT edges only (centre kept clear)
      const drift = Math.sin(now * 0.00025) * 14;
      drawPaintedCloud(ctx, w * 0.09 + drift, h * 0.16, Math.min(1.25, w / 950));
      drawPaintedCloud(ctx, w * 0.16 - drift * 0.6, h * 0.28, Math.min(0.95, w / 1100));
      drawPaintedCloud(ctx, w * 0.91 - drift, h * 0.17, Math.min(1.25, w / 950));
      drawPaintedCloud(ctx, w * 0.84 + drift * 0.6, h * 0.29, Math.min(0.95, w / 1100));

      // 3. Distant low-poly hills & tiny soccer pennants for depth
      ctx.fillStyle = FAMILY_THEME.paintedBackground.hillFar;
      ctx.beginPath();
      ctx.moveTo(0, h * 0.44);
      ctx.lineTo(w * 0.18, h * 0.36);
      ctx.lineTo(w * 0.36, h * 0.42);
      ctx.lineTo(w * 0.62, h * 0.37);
      ctx.lineTo(w * 0.84, h * 0.41);
      ctx.lineTo(w, h * 0.35);
      ctx.lineTo(w, h * 0.5);
      ctx.lineTo(0, h * 0.5);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = FAMILY_THEME.paintedBackground.hillMid;
      ctx.beginPath();
      ctx.moveTo(0, h * 0.46);
      ctx.lineTo(w * 0.25, h * 0.40);
      ctx.lineTo(w * 0.52, h * 0.44);
      ctx.lineTo(w * 0.78, h * 0.39);
      ctx.lineTo(w, h * 0.44);
      ctx.lineTo(w, h * 0.52);
      ctx.lineTo(0, h * 0.52);
      ctx.closePath();
      ctx.fill();

      // Tiny distant flags on left/right horizon
      [w * 0.12, w * 0.20, w * 0.80, w * 0.88].forEach((fx, idx) => {
        const fy = h * 0.42;
        ctx.strokeStyle = FAMILY_THEME.paintedBackground.distantFlagPole;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(fx, fy);
        ctx.lineTo(fx, fy - 24);
        ctx.stroke();

        ctx.fillStyle =
          idx % 2 === 0
            ? FAMILY_THEME.paintedBackground.distantFlagPennant
            : FAMILY_THEME.paintedBackground.distantBannerBlue;
        ctx.beginPath();
        ctx.moveTo(fx, fy - 24);
        ctx.lineTo(fx + 14, fy - 19);
        ctx.lineTo(fx, fy - 14);
        ctx.closePath();
        ctx.fill();
      });

      // 4. Low-poly warm meadow soccer pitch
      const turfTop = h * 0.44;
      const turfH = h - turfTop;
      const stripeCount = 6;
      for (let i = 0; i < stripeCount; i++) {
        const sy = turfTop + (i * turfH) / stripeCount;
        const sh = turfH / stripeCount + 1;
        ctx.fillStyle =
          i % 2 === 0
            ? FAMILY_THEME.paintedBackground.turfLight
            : FAMILY_THEME.paintedBackground.turfDark;
        ctx.fillRect(0, sy, w, sh);
      }

      // Clean cream pitch markings
      ctx.strokeStyle = FAMILY_THEME.paintedBackground.pitchLine;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(w * 0.08, h * 0.54);
      ctx.lineTo(w * 0.92, h * 0.54);
      ctx.moveTo(w * 0.2, h * 0.54);
      ctx.lineTo(w * 0.14, h * 0.74);
      ctx.lineTo(w * 0.86, h * 0.74);
      ctx.lineTo(w * 0.8, h * 0.54);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(w * 0.5, h * 0.74, Math.min(w * 0.09, 95), 0.12, Math.PI - 0.12);
      ctx.stroke();

      const spotX = w * 0.5;
      const spotY = h * 0.77;
      ctx.beginPath();
      ctx.ellipse(spotX, spotY + 4, 16, 6, 0, 0, Math.PI * 2);
      ctx.fillStyle = FAMILY_THEME.paintedBackground.pitchLine;
      ctx.fill();

      // 5. Low-poly white/cream soccer goal & net
      const e = engineRef.current;
      const rippleAmt =
        e.netRippleUntil > now ? Math.sin(now * 0.03) * 4 * ((e.netRippleUntil - now) / 700) : 0;

      const goalW = Math.min(w * 0.56, 560);
      const goalH = h * 0.30;
      const goalLeft = (w - goalW) / 2;
      const goalTop = h * 0.24;
      const goalBottom = goalTop + goalH;

      // Soft translucent net background
      ctx.fillStyle = 'rgba(255, 255, 255, 0.26)';
      ctx.beginPath();
      ctx.roundRect(goalLeft, goalTop, goalW, goalH, [14, 14, 0, 0]);
      ctx.fill();

      // Net lines
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(goalLeft, goalTop, goalW, goalH, [14, 14, 0, 0]);
      ctx.clip();
      ctx.strokeStyle = FAMILY_THEME.objects.goalNet;
      ctx.lineWidth = 1.4;
      const cell = 24;
      for (let gx = goalLeft; gx <= goalLeft + goalW; gx += cell) {
        ctx.beginPath();
        ctx.moveTo(gx, goalTop);
        ctx.quadraticCurveTo(gx + rippleAmt, goalTop + goalH * 0.5, gx, goalBottom);
        ctx.stroke();
      }
      for (let gy = goalTop; gy <= goalBottom; gy += cell) {
        ctx.beginPath();
        ctx.moveTo(goalLeft, gy);
        ctx.quadraticCurveTo(goalLeft + goalW * 0.5, gy + rippleAmt, goalLeft + goalW, gy);
        ctx.stroke();
      }
      ctx.restore();

      // Goalposts (soft rounded white frame)
      ctx.strokeStyle = FAMILY_THEME.objects.goalPostLight;
      ctx.lineWidth = 10;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(goalLeft, goalBottom);
      ctx.lineTo(goalLeft, goalTop);
      ctx.lineTo(goalLeft + goalW, goalTop);
      ctx.lineTo(goalLeft + goalW, goalBottom);
      ctx.stroke();

      // 6. Gold/Orange corner targets
      const padX = goalW * 0.13;
      const padY = goalH * 0.24;
      const bullR = Math.max(18, Math.min(w, h) * 0.036);
      const cornerPos: Record<TargetCorner, { x: number; y: number }> = {
        'top-left': { x: goalLeft + padX, y: goalTop + padY },
        'top-right': { x: goalLeft + goalW - padX, y: goalTop + padY },
        'bottom-left': { x: goalLeft + padX, y: goalBottom - padY },
        'bottom-right': { x: goalLeft + goalW - padX, y: goalBottom - padY },
      };

      CORNERS.forEach((corner) => {
        const pos = cornerPos[corner];
        const isActive = e.activeCorner === corner && e.phase !== 'set_complete';
        const isFlashing =
          e.hitCornerFlash !== null &&
          e.hitCornerFlash.corner === corner &&
          e.hitCornerFlash.until > now;
        drawGoldTarget(ctx, pos.x, pos.y, bullR, isActive, isFlashing, now);
      });

      // 7. Player leg & cleat in bright blue and white tones
      const m = liveMetricsRef.current;
      const cfg = SENSITIVITY_CONFIGS[sensitivityRef.current];
      drawLowPolyPlayerFoot(
        ctx,
        spotX,
        spotY,
        m.angleDeg,
        m.angleDeg >= cfg.targetAngleDeg,
        w,
        h,
      );

      // 8. Smooth ball flight & gentle motion trail
      const flight = flightRef.current;
      const baseBallR = Math.max(19, Math.min(w, h) * 0.038);

      if (flight.active) {
        const rawT = Math.min(1, (now - flight.startTime) / flight.durationMs);
        const t = 1 - Math.pow(1 - rawT, 2.2);
        const inv = 1 - t;

        const bx = inv * inv * flight.fromX + 2 * inv * t * flight.ctrlX + t * t * flight.toX;
        const by = inv * inv * flight.fromY + 2 * inv * t * flight.ctrlY + t * t * flight.toY;
        const ballR = baseBallR * (1 - t * 0.42);

        // Soft cream/gold trail
        for (let i = 1; i <= 4; i++) {
          const prevT = Math.max(0, t - i * 0.045);
          const pInv = 1 - prevT;
          const px =
            pInv * pInv * flight.fromX + 2 * pInv * prevT * flight.ctrlX + prevT * prevT * flight.toX;
          const py =
            pInv * pInv * flight.fromY + 2 * pInv * prevT * flight.ctrlY + prevT * prevT * flight.toY;
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.lineTo(px, py);
          ctx.strokeStyle = flight.isGoal
            ? `rgba(255, 193, 7, ${0.5 - i * 0.1})`
            : `rgba(255, 255, 255, ${0.45 - i * 0.09})`;
          ctx.lineWidth = Math.max(2, ballR * (0.4 - i * 0.06));
          ctx.lineCap = 'round';
          ctx.stroke();
        }

        // Soft shadow on grass
        const shadowY = flight.fromY + (flight.toY - flight.fromY) * t * 0.52 + 16;
        ctx.beginPath();
        ctx.ellipse(bx, shadowY, ballR * 0.8, ballR * 0.25, 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(27, 42, 65, 0.14)';
        ctx.fill();

        drawLowPolySoccerBall(ctx, bx, by, ballR, t * 7.5);

        if (rawT >= 1 && !flight.resolved) {
          flight.resolved = true;

          m.kicksCompleted += 1;

          if (flight.isGoal) {
            m.goalsScored += 1;
            m.score += POINTS_PER_GOAL;
            e.netRippleUntil = now + 700;
            e.hitCornerFlash = { corner: flight.corner, until: now + 950 };
            e.lastMissNoteUntil = 0;
            spawnSparkles(flight.toX, flight.toY);
            popupsRef.current.push({
              x: flight.toX,
              y: flight.toY - 12,
              text: '+100',
              subtext: `${flight.kickAngleDeg}°`,
              color: FAMILY_THEME.colors.orange,
              life: 0,
              maxLife: 1.2,
            });
            soccerAudio.playGoalCelebration();
          } else {
            e.lastMissNoteUntil = now + 2200;
            popupsRef.current.push({
              x: flight.toX,
              y: flight.toY - 12,
              text: 'Almost there!',
              color: FAMILY_THEME.colors.blue,
              life: 0,
              maxLife: 1.25,
            });
            soccerAudio.playNearMiss();
          }

          const updated = recordKickToStorage(flight.kickAngleDeg, flight.kickSpeedMs, flight.isGoal);
          void updated;

          if (m.kicksCompleted >= SET_SIZE) {
            const acc = (m.goalsScored / m.kicksCompleted) * 100;
            recordSetAccuracyToStorage(acc);
            e.phase = 'set_complete';
            soccerAudio.playWhistle();
          } else {
            e.activeCorner = pickNextCorner(e.activeCorner);
            e.phase = m.angleDeg <= cfg.flexReadyDeg ? 'ready' : 'waiting_flex';
          }

          flight.active = false;
          syncHudNow();
        }
      } else if (e.phase !== 'set_complete') {
        const bob = e.phase === 'ready' ? Math.sin(now * 0.003) * 2.5 : 0;
        ctx.beginPath();
        ctx.ellipse(spotX, spotY + baseBallR * 0.85, baseBallR * 0.85, baseBallR * 0.26, 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(27, 42, 65, 0.14)';
        ctx.fill();
        drawLowPolySoccerBall(ctx, spotX, spotY + bob, baseBallR, 0.15);
      }

      // 9. Soft gold/white sparkles
      if (sparklesRef.current.length > 0) {
        const nextSparkles: SparkleParticle[] = [];
        for (const p of sparklesRef.current) {
          p.life += dt;
          if (p.life >= p.maxLife) continue;
          p.vy += 90 * dt;
          p.vx *= 0.97;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.rotation += p.vRot * dt;

          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rotation);
          ctx.globalAlpha = Math.max(0, 1 - p.life / p.maxLife);
          ctx.fillStyle = p.color;
          // Soft 4-point diamond sparkle
          ctx.beginPath();
          ctx.moveTo(0, -p.size);
          ctx.lineTo(p.size * 0.45, 0);
          ctx.lineTo(0, p.size);
          ctx.lineTo(-p.size * 0.45, 0);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
          nextSparkles.push(p);
        }
        sparklesRef.current = nextSparkles;
      }

      // 10. Small soft floating score pop-ups
      if (popupsRef.current.length > 0) {
        const nextPopups: ScorePopup[] = [];
        for (const pop of popupsRef.current) {
          pop.life += dt;
          if (pop.life >= pop.maxLife) continue;
          const progress = pop.life / pop.maxLife;
          const py = pop.y - progress * 34;
          const alpha = progress < 0.2 ? progress / 0.2 : Math.max(0, 1 - (progress - 0.2) / 0.8);

          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.font = `800 24px ${FAMILY_THEME.fontFamily}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';

          // Soft cream pill backing behind pop-up
          const tw = ctx.measureText(pop.text).width;
          ctx.fillStyle = FAMILY_THEME.colors.white;
          ctx.beginPath();
          ctx.roundRect(pop.x - tw / 2 - 14, py - 18, tw + 28, 36, 999);
          ctx.fill();

          ctx.fillStyle = pop.color;
          ctx.fillText(pop.text, pop.x, py);
          ctx.restore();
          nextPopups.push(pop);
        }
        popupsRef.current = nextPopups;
      }

      ctx.restore();
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [syncHudNow]);

  const cameraGuidance = camera.error ? describeCameraError(camera.error) : null;
  const cfg = SENSITIVITY_CONFIGS[sensitivity];
  const storedBests = loadStoredTelemetry();

  const bottomInstruction = (() => {
    if (hud.gentleNoteActive) {
      return { tag: 'Almost there!', text: 'Try again gently and extend a little further.' };
    }
    switch (hud.phase) {
      case 'waiting_flex':
        return { tag: 'Bend Knee', text: 'Bend your knee gently back to load the ball.' };
      case 'ready':
        return {
          tag: 'Extend Knee',
          text:
            camera.status === 'active'
              ? `Extend your knee gently to ${cfg.targetAngleDeg}° to score.`
              : 'Extend your knee gently (or tap the pitch) to score.',
        };
      case 'extending':
        return { tag: 'Keep Going', text: 'Extend smoothly toward the glowing gold target.' };
      case 'flight':
        return { tag: 'Nice Kick', text: 'Smooth shot heading toward the gold target.' };
      case 'set_complete':
        return { tag: 'Complete', text: 'Lovely session! Play again whenever you feel ready.' };
    }
  })();

  const modeCards: Array<{
    id: LegSelection;
    label: string;
    title: string;
    instruction: string;
  }> = [
    {
      id: 'left',
      label: 'Left Knee',
      title: 'Left Leg',
      instruction: 'Tracks your left knee gently from 90° to extension.',
    },
    {
      id: 'auto',
      label: 'Smart Track',
      title: 'Auto Detect',
      instruction: 'Follows whichever leg you extend comfortably.',
    },
    {
      id: 'right',
      label: 'Right Knee',
      title: 'Right Leg',
      instruction: 'Tracks your right knee gently from 90° to extension.',
    },
  ];

  return (
    <div className="ks-stage-root">
      {/* Painted 2D World & Low-Poly Soccer Pitch */}
      <canvas
        ref={pitchCanvasRef}
        className={`ks-world-canvas ${screen === 'start' ? 'ks-world-canvas--blurred' : ''}`}
        onClick={screen === 'playing' ? triggerGentlePracticeKick : undefined}
        aria-label="Sunny Pitch Kick 2D soccer game"
      />

      {/* ===========================
          START SCREEN (UNIFIED ORDER)
          =========================== */}
      {screen === 'start' && (
        <div className="ks-start-backdrop">
          {/* 1. Big rounded banner */}
          <header className="ks-start-banner">
            <div className="ks-banner-top-row">
              <span className="ks-yellow-tag">Knee Extension Soccer</span>
              <span className="ks-green-chip">
                <span className="ks-green-chip__dot" aria-hidden="true" />
                {camera.status === 'active' ? 'Camera Ready' : 'Gentle Practice Ready'}
              </span>
            </div>
            <h1 className="ks-start-banner__title">Sunny Pitch Kick</h1>
            <p className="ks-start-banner__desc">
              Extend your knee gently from a seated bend to send the ball into the glowing gold targets.
            </p>
          </header>

          {/* 2. Row of rounded mode cards */}
          <div className="ks-mode-row" role="radiogroup" aria-label="Select leg focus">
            {modeCards.map((card) => {
              const selected = legSelection === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`ks-mode-card ${selected ? 'is-selected' : ''}`}
                  onClick={() => handleSelectLeg(card.id)}
                >
                  <div className="ks-mode-card__art">
                    <ModeCardIllustration side={card.id} />
                  </div>
                  <span className="ks-mode-card__label">{card.label}</span>
                  <h2 className="ks-mode-card__title">{card.title}</h2>
                  <p className="ks-mode-card__desc">{card.instruction}</p>
                </button>
              );
            })}
          </div>

          {/* 3. Bottom left: sensitivity pill · Bottom right: orange Start CTA */}
          <div className="ks-start-footer">
            <div className="ks-sensitivity-pill" role="radiogroup" aria-label="Movement sensitivity">
              {(['ultra-gentle', 'calm', 'responsive'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={sensitivity === mode}
                  className={sensitivity === mode ? 'is-active' : ''}
                  onClick={() => handleSelectSensitivity(mode)}
                >
                  {SENSITIVITY_CONFIGS[mode].label}
                </button>
              ))}
            </div>

            <button type="button" className="ks-start-cta" onClick={handleStartGame}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <polygon points="6 4 20 12 6 20 6 4" />
              </svg>
              Start Game
            </button>
          </div>
        </div>
      )}

      {/* ===========================
          IN-GAME HUD (CLEAN FAMILY)
          =========================== */}
      {screen === 'playing' && (
        <>
          <div className="ks-hud-top">
            {/* Top left: White progress box + Cream score box */}
            <div className="ks-hud-left">
              <div className="ks-progress-box">
                <span className="ks-box-label">Progress</span>
                <div className="ks-progress-value">
                  <span>
                    {hud.kicksCompleted} / {SET_SIZE}
                  </span>
                  <span className="ks-angle-chip">{hud.angleDeg}°</span>
                </div>
              </div>

              <div className="ks-score-box">
                <span className="ks-box-label">Score</span>
                <div className="ks-score-value">{hud.score}</div>
              </div>
            </div>

            {/* Top right: Round white buttons in exact order:
                Recenter, Camera, Sound, Mode, Restart */}
            <div className="ks-hud-actions">
              <div className="ks-round-action">
                <button
                  type="button"
                  className="ks-round-btn"
                  onClick={handleRecenter}
                  aria-label="Recenter knee baseline"
                  title="Recenter"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="3" />
                    <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
                  </svg>
                </button>
                <span className="ks-round-btn__label">Recenter</span>
              </div>

              <div className="ks-round-action">
                <button
                  type="button"
                  className={`ks-round-btn ${cameraOpen || camera.status === 'active' ? 'is-active' : ''}`}
                  onClick={handleToggleCamera}
                  aria-label="Toggle camera"
                  title="Camera"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                    <circle cx="12" cy="13" r="3" />
                  </svg>
                </button>
                <span className="ks-round-btn__label">Camera</span>
              </div>

              <div className="ks-round-action">
                <button
                  type="button"
                  className={`ks-round-btn ${!muted ? 'is-active' : ''}`}
                  onClick={handleToggleSound}
                  aria-label={muted ? 'Turn sound on' : 'Mute sound'}
                  title="Sound"
                >
                  {muted ? (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                      <line x1="23" y1="9" x2="17" y2="15" />
                      <line x1="17" y1="9" x2="23" y2="15" />
                    </svg>
                  ) : (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                    </svg>
                  )}
                </button>
                <span className="ks-round-btn__label">Sound</span>
              </div>

              <div className="ks-round-action">
                <button
                  type="button"
                  className="ks-round-btn"
                  onClick={handleOpenModeScreen}
                  aria-label="Choose leg mode"
                  title="Mode"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="3" width="7" height="7" rx="2" />
                    <rect x="14" y="3" width="7" height="7" rx="2" />
                    <rect x="3" y="14" width="7" height="7" rx="2" />
                    <rect x="14" y="14" width="7" height="7" rx="2" />
                  </svg>
                </button>
                <span className="ks-round-btn__label">Mode</span>
              </div>

              <div className="ks-round-action">
                <button
                  type="button"
                  className="ks-round-btn"
                  onClick={() => resetSet(true)}
                  aria-label="Restart set"
                  title="Restart"
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                    <path d="M3 3v5h5" />
                  </svg>
                </button>
                <span className="ks-round-btn__label">Restart</span>
              </div>
            </div>
          </div>

          {/* Floating Camera PiP (only visible when Camera button opens it) */}
          {cameraOpen && (
            <div className="ks-camera-pip">
              <CameraView
                videoRef={videoRef}
                canvasRef={canvasRef}
                live={camera.status === 'active'}
                badges={
                  camera.status === 'active' ? (
                    <>
                      <CameraPill warn={!hud.poseDetected}>
                        {hud.poseDetected ? hud.activeLegLabel : 'Looking for leg'}
                      </CameraPill>
                      <CameraPill>{hud.angleDeg}°</CameraPill>
                    </>
                  ) : undefined
                }
                overlay={
                  <>
                    {camera.status === 'idle' && (
                      <CameraPermissionPrompt onEnable={() => void camera.start()} />
                    )}
                    {(camera.status === 'starting' ||
                      (camera.status === 'active' && tracker.status === 'loading')) && (
                      <CameraBusy
                        label={
                          camera.status === 'starting'
                            ? 'Starting camera…'
                            : 'Preparing pose tracking…'
                        }
                      />
                    )}
                    {camera.status === 'error' && cameraGuidance && (
                      <CameraErrorOverlay
                        guidance={cameraGuidance}
                        onRetry={() => void camera.start(camera.deviceId)}
                      />
                    )}
                  </>
                }
              />

              <div className="ks-camera-pip__footer">
                {camera.devices.length > 1 ? (
                  <select
                    className="ks-camera-pip__select"
                    aria-label="Select camera"
                    value={camera.deviceId ?? ''}
                    onChange={(ev) => void camera.selectDevice(ev.target.value)}
                  >
                    {camera.devices.map((d, idx) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Camera ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#52647D' }}>
                    {camera.status === 'active' ? 'Tracking active' : 'Camera paused'}
                  </span>
                )}
                {camera.status === 'active' && (
                  <button
                    type="button"
                    className="ks-camera-pip__btn"
                    onClick={() => {
                      camera.stop();
                      setCameraOpen(false);
                    }}
                  >
                    Hide
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Bottom centre: one white pill with short instruction and blue action tag */}
          <div className="ks-hud-bottom">
            <div className="ks-instruction-pill" role="status" aria-live="polite">
              <span className="ks-blue-action-tag">{bottomInstruction.tag}</span>
              <span>{bottomInstruction.text}</span>
            </div>
          </div>

          {/* Gentle Set Complete Summary */}
          {hud.phase === 'set_complete' && (
            <div className="ks-complete-backdrop" role="dialog" aria-label="Session complete">
              <div className="ks-complete-card">
                <span className="ks-green-chip">
                  <span className="ks-green-chip__dot" aria-hidden="true" />
                  10 Kicks Completed
                </span>
                <h2>Lovely Session!</h2>
                <p>Great gentle knee extension practice today.</p>
                <div className="ks-complete-stats">
                  <div className="ks-complete-stat">
                    <span>Score</span>
                    <strong>{hud.score}</strong>
                  </div>
                  <div className="ks-complete-stat">
                    <span>Best ROM</span>
                    <strong>{Math.max(hud.peakSessionRomDeg, storedBests.peakRomDeg)}°</strong>
                  </div>
                  <div className="ks-complete-stat">
                    <span>Top Speed</span>
                    <strong>
                      {Math.max(hud.peakSessionSpeedMs, storedBests.peakKickVelocityMs).toFixed(1)} m/s
                    </strong>
                  </div>
                </div>
                <div className="ks-complete-actions">
                  <button type="button" className="ks-btn-cream" onClick={handleOpenModeScreen}>
                    Change Leg
                  </button>
                  <button type="button" className="ks-btn-orange" onClick={() => resetSet(true)}>
                    Play Again
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
