import { useCallback, useEffect, useRef, useState } from 'react';
import { useCamera } from '../hooks/useCamera';
import { useTracker } from '../hooks/useTracker';
import { describeCameraError } from '../services/camera/errorMessages';
import type { TrackingFrame } from '../services/tracking/types';
import {
  createKinematicsState,
  evaluateKneeKinematics,
  type LegKinematics,
  type LegSelection,
} from '../utils/kneeAngle';
import { soccerAudio } from '../utils/soccerAudio';
import {
  clearStoredTelemetry,
  loadStoredTelemetry,
  recordKickToStorage,
  recordSetAccuracyToStorage,
  updatePeakTelemetryInStorage,
  type StoredKneeSoccerStats,
} from '../utils/storage';
import { CameraBusy, CameraErrorOverlay, CameraPermissionPrompt } from './camera/CameraOverlays';
import { CameraPill, CameraView } from './camera/CameraView';
import './KneeSoccerModule.css';

type TargetCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
type KickPhase = 'waiting_flex' | 'ready' | 'extending' | 'flight' | 'set_complete';
type KickOutcome = 'goal' | 'miss';

const CORNERS: readonly TargetCorner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const TARGET_EXTENSION_DEG = 160;
const FLEX_READY_THRESHOLD_DEG = 122;
const EXTENDING_START_DEG = 128;
const SET_SIZE = 10;
const POINTS_PER_GOAL = 100;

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

interface ConfettiParticle {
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

interface BannerState {
  kind: 'goal' | 'miss';
  title: string;
  subtitle: string;
  expiresAt: number;
}

interface KickEngineState {
  phase: KickPhase;
  peakAngleInAttempt: number;
  peakSpeedInAttempt: number;
  activeCorner: TargetCorner;
  lastImpactAt: number;
  netRippleUntil: number;
  hitCornerFlash: { corner: TargetCorner; until: number } | null;
}

interface TelemetryUiState {
  angleDeg: number;
  footSpeedMs: number;
  lastKickSpeedMs: number;
  phase: KickPhase;
  activeCorner: TargetCorner;
  kicksCompleted: number;
  goalsScored: number;
  kickResults: KickOutcome[];
  score: number;
  peakSessionRomDeg: number;
  peakSessionSpeedMs: number;
  poseDetected: boolean;
  activeLegLabel: string;
  banner: BannerState | null;
}

function pickNextCorner(prev: TargetCorner): TargetCorner {
  const candidates = CORNERS.filter((c) => c !== prev);
  return candidates[Math.floor(Math.random() * candidates.length)];
}

function cornerLabel(corner: TargetCorner): string {
  switch (corner) {
    case 'top-left':
      return 'Top Left';
    case 'top-right':
      return 'Top Right';
    case 'bottom-left':
      return 'Bottom Left';
    case 'bottom-right':
      return 'Bottom Right';
  }
}

/** Draws a crisp 2D soccer ball with pentagon patches. */
function drawSoccerBall(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  rotation: number,
): void {
  ctx.save();
  ctx.translate(x, y);

  // Outer ball sphere
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = Math.max(1.8, radius * 0.1);
  ctx.strokeStyle = '#0f172a';
  ctx.stroke();

  // Clip inner rotating patches
  ctx.beginPath();
  ctx.arc(0, 0, radius - 0.5, 0, Math.PI * 2);
  ctx.clip();

  ctx.rotate(rotation);
  ctx.fillStyle = '#1e293b';

  // Center pentagon
  ctx.beginPath();
  for (let i = 0; i < 5; i++) {
    const a = (i * 2 * Math.PI) / 5 - Math.PI / 2;
    const px = Math.cos(a) * radius * 0.36;
    const py = Math.sin(a) * radius * 0.36;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();

  // Outer perimeter patches
  for (let i = 0; i < 5; i++) {
    const a = (i * 2 * Math.PI) / 5 - Math.PI / 2;
    const cx = Math.cos(a) * radius * 0.86;
    const cy = Math.sin(a) * radius * 0.86;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 0.25, 0, Math.PI * 2);
    ctx.fill();
  }

  // Subtle shading crescent
  ctx.beginPath();
  ctx.arc(-radius * 0.22, -radius * 0.22, radius * 1.05, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.12)';
  ctx.lineWidth = radius * 0.25;
  ctx.stroke();

  ctx.restore();
}

/** Draws one corner bullseye target inside the soccer goal. */
function drawBullseye(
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
    const pulse = 1 + Math.sin(now * 0.008) * 0.1;
    ctx.beginPath();
    ctx.arc(x, y, radius * 1.38 * pulse, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(250, 204, 21, 0.26)';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(x, y, radius * 1.15 * pulse, 0, Math.PI * 2);
    ctx.strokeStyle = '#fde047';
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  if (isFlashing) {
    ctx.beginPath();
    ctx.arc(x, y, radius * 1.75, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(16, 185, 129, 0.45)';
    ctx.fill();
  }

  const alpha = isActive ? 1 : 0.42;
  ctx.globalAlpha = alpha;

  // Outer red ring
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = isFlashing ? '#10b981' : '#ef4444';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  // Middle white ring
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.66, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  // Inner bullseye dot
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.34, 0, Math.PI * 2);
  ctx.fillStyle = isFlashing ? '#047857' : '#dc2626';
  ctx.fill();

  if (isActive) {
    // Rotating reticle ticks
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(now * 0.0018);
    ctx.strokeStyle = '#fef08a';
    ctx.lineWidth = 2;
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * (radius * 1.05), Math.sin(a) * (radius * 1.05));
      ctx.lineTo(Math.cos(a) * (radius * 1.32), Math.sin(a) * (radius * 1.32));
      ctx.stroke();
    }
    ctx.restore();
  }

  ctx.restore();
}

/** Draws the virtual lower-leg & soccer cleat at the bottom-center spot driven by live knee angle. */
function drawVirtualKickingFoot(
  ctx: CanvasRenderingContext2D,
  ballX: number,
  ballY: number,
  kneeAngleDeg: number,
  isTargetReached: boolean,
  w: number,
  h: number,
): void {
  const clamped = Math.max(85, Math.min(180, kneeAngleDeg));
  const progress = (clamped - 90) / 90; // 0 = 90 deg flexed, 1 = 180 deg extended

  // Swing foot from cocked behind/below (-38px, +42px) through the ball (+8px, -22px)
  const kneePivotX = ballX - w * 0.085;
  const kneePivotY = ballY + h * 0.02;

  const swingAngle = (1 - progress) * 0.95 - 0.18; // radians
  const shinLen = Math.min(w, h) * 0.16;
  const footX = kneePivotX + Math.sin(swingAngle + 0.55) * shinLen * 0.55 + progress * w * 0.055;
  const footY = kneePivotY + Math.cos(swingAngle) * shinLen * 0.52 - progress * h * 0.055;

  ctx.save();

  // Shin / leg segment
  ctx.lineCap = 'round';
  ctx.lineWidth = Math.max(12, w * 0.018);
  ctx.strokeStyle = '#1e293b';
  ctx.beginPath();
  ctx.moveTo(kneePivotX - w * 0.03, kneePivotY + h * 0.12);
  ctx.lineTo(kneePivotX, kneePivotY);
  ctx.lineTo(footX, footY);
  ctx.stroke();

  ctx.lineWidth = Math.max(8, w * 0.012);
  ctx.strokeStyle = isTargetReached ? '#10b981' : '#38bdf8';
  ctx.beginPath();
  ctx.moveTo(kneePivotX, kneePivotY);
  ctx.lineTo(footX, footY);
  ctx.stroke();

  // Knee joint marker
  ctx.beginPath();
  ctx.arc(kneePivotX, kneePivotY, Math.max(6, w * 0.009), 0, Math.PI * 2);
  ctx.fillStyle = '#f8fafc';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#0f172a';
  ctx.stroke();

  // Flat arcade soccer cleat
  ctx.translate(footX, footY);
  ctx.rotate(-0.25 + progress * 0.45);
  const shoeW = Math.max(30, w * 0.044);
  const shoeH = Math.max(15, w * 0.022);
  ctx.beginPath();
  ctx.roundRect(-shoeW * 0.25, -shoeH * 0.5, shoeW, shoeH, 6);
  ctx.fillStyle = isTargetReached ? '#10b981' : '#f59e0b';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#0f172a';
  ctx.stroke();

  // Cleat stripe
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(shoeW * 0.15, -shoeH * 0.35, shoeW * 0.14, shoeH * 0.7);

  ctx.restore();
}

/** Highlights the tracked hip->knee->ankle->foot angle right on the mirrored camera canvas. */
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
  const color = reached ? '#10b981' : '#f59e0b';

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(hx, hy);
  ctx.lineTo(kx, ky);
  ctx.lineTo(ax, ay);
  ctx.lineTo(fx, fy);
  ctx.stroke();

  // Angle arc at the knee
  const a1 = Math.atan2(hy - ky, hx - kx);
  const a2 = Math.atan2(ay - ky, ax - kx);
  let diff = a2 - a1;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;

  ctx.beginPath();
  ctx.arc(kx, ky, 28, a1, a1 + diff, diff < 0);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3;
  ctx.stroke();

  // Angle pill label (un-mirror horizontally because camera-view--mirrored scales X by -1)
  ctx.save();
  ctx.translate(kx, ky - 22);
  ctx.scale(-1, 1);
  const text = `${Math.round(kinematics.angleDeg)}°`;
  ctx.font = 'bold 16px system-ui, sans-serif';
  const textW = ctx.measureText(text).width;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.beginPath();
  ctx.roundRect(-textW / 2 - 8, -12, textW + 16, 24, 6);
  ctx.fill();
  ctx.fillStyle = reached ? '#34d399' : '#fbbf24';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 0, 0);
  ctx.restore();

  ctx.restore();
}

export function KneeSoccerModule() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pitchCanvasRef = useRef<HTMLCanvasElement>(null);

  const camera = useCamera(videoRef);

  const [legSelection, setLegSelection] = useState<LegSelection>('auto');
  const legSelectionRef = useRef<LegSelection>('auto');

  const [muted, setMuted] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [demoAngle, setDemoAngle] = useState(92);

  const [storedStats, setStoredStats] = useState<StoredKneeSoccerStats>(() => loadStoredTelemetry());

  const [ui, setUi] = useState<TelemetryUiState>({
    angleDeg: 92,
    footSpeedMs: 0,
    lastKickSpeedMs: 0,
    phase: 'ready',
    activeCorner: 'top-right',
    kicksCompleted: 0,
    goalsScored: 0,
    kickResults: [],
    score: 0,
    peakSessionRomDeg: 0,
    peakSessionSpeedMs: 0,
    poseDetected: false,
    activeLegLabel: 'Auto',
    banner: null,
  });

  // High-frequency mutable refs for 60fps pitch animation & pose frame loop
  const kinematicsStateRef = useRef(createKinematicsState());
  const engineRef = useRef<KickEngineState>({
    phase: 'ready',
    peakAngleInAttempt: 92,
    peakSpeedInAttempt: 0,
    activeCorner: 'top-right',
    lastImpactAt: 0,
    netRippleUntil: 0,
    hitCornerFlash: null,
  });

  const liveMetricsRef = useRef({
    angleDeg: 92,
    footSpeedMs: 0,
    lastKickSpeedMs: 0,
    kicksCompleted: 0,
    goalsScored: 0,
    kickResults: [] as KickOutcome[],
    score: 0,
    peakSessionRomDeg: 0,
    peakSessionSpeedMs: 0,
    poseDetected: false,
    activeLegLabel: 'Auto',
    banner: null as BannerState | null,
  });

  const flightRef = useRef<BallFlight>({
    active: false,
    startTime: 0,
    durationMs: 520,
    fromX: 0,
    fromY: 0,
    ctrlX: 0,
    ctrlY: 0,
    toX: 0,
    toY: 0,
    isGoal: true,
    corner: 'top-right',
    kickAngleDeg: 165,
    kickSpeedMs: 2.1,
    resolved: false,
  });

  const confettiRef = useRef<ConfettiParticle[]>([]);
  const lastUiSyncRef = useRef<number>(0);

  const syncUiNow = useCallback(() => {
    const m = liveMetricsRef.current;
    const e = engineRef.current;
    setUi({
      angleDeg: Math.round(m.angleDeg),
      footSpeedMs: Number(m.footSpeedMs.toFixed(1)),
      lastKickSpeedMs: Number(m.lastKickSpeedMs.toFixed(1)),
      phase: e.phase,
      activeCorner: e.activeCorner,
      kicksCompleted: m.kicksCompleted,
      goalsScored: m.goalsScored,
      kickResults: [...m.kickResults],
      score: m.score,
      peakSessionRomDeg: Math.round(m.peakSessionRomDeg),
      peakSessionSpeedMs: Number(m.peakSessionSpeedMs.toFixed(1)),
      poseDetected: m.poseDetected,
      activeLegLabel: m.activeLegLabel,
      banner: m.banner,
    });
  }, []);

  const launchBall = useCallback(
    (isGoal: boolean, kickAngleDeg: number, kickSpeedMs: number) => {
      const canvas = pitchCanvasRef.current;
      const w = canvas?.clientWidth || 720;
      const h = canvas?.clientHeight || 470;
      const e = engineRef.current;

      const goalW = w * 0.64;
      const goalH = h * 0.34;
      const goalLeft = (w - goalW) / 2;
      const goalTop = h * 0.14;
      const padX = goalW * 0.11;
      const padY = goalH * 0.2;

      const cornerCoords: Record<TargetCorner, { x: number; y: number }> = {
        'top-left': { x: goalLeft + padX, y: goalTop + padY },
        'top-right': { x: goalLeft + goalW - padX, y: goalTop + padY },
        'bottom-left': { x: goalLeft + padX, y: goalTop + goalH - padY },
        'bottom-right': { x: goalLeft + goalW - padX, y: goalTop + goalH - padY },
      };

      const target = cornerCoords[e.activeCorner];
      const missOffsetX = e.activeCorner.includes('left') ? -goalW * 0.13 : goalW * 0.13;
      const missOffsetY = e.activeCorner.includes('top') ? -goalH * 0.16 : 0;

      const toX = isGoal ? target.x : target.x + missOffsetX;
      const toY = isGoal ? target.y : target.y + missOffsetY;
      const fromX = w * 0.5;
      const fromY = h * 0.83;

      const effectiveSpeed = Math.max(1.1, Math.min(4.5, kickSpeedMs));
      const durationMs = Math.round(620 - (effectiveSpeed - 1.1) * 75);

      flightRef.current = {
        active: true,
        startTime: performance.now(),
        durationMs: Math.max(340, durationMs),
        fromX,
        fromY,
        ctrlX: (fromX + toX) / 2 + (toX < fromX ? -w * 0.05 : w * 0.05),
        ctrlY: Math.min(fromY, toY) - h * 0.14,
        toX,
        toY,
        isGoal,
        corner: e.activeCorner,
        kickAngleDeg,
        kickSpeedMs: effectiveSpeed,
        resolved: false,
      };

      e.phase = 'flight';
      liveMetricsRef.current.lastKickSpeedMs = effectiveSpeed;
      liveMetricsRef.current.peakSessionSpeedMs = Math.max(
        liveMetricsRef.current.peakSessionSpeedMs,
        effectiveSpeed,
      );

      soccerAudio.playKick();
      syncUiNow();
    },
    [syncUiNow],
  );

  const processAngleSample = useCallback(
    (angleDeg: number, footSpeedMs: number, timestampMs: number) => {
      const m = liveMetricsRef.current;
      const e = engineRef.current;

      m.angleDeg = angleDeg;
      m.footSpeedMs = footSpeedMs;
      m.peakSessionRomDeg = Math.max(m.peakSessionRomDeg, angleDeg);
      if (footSpeedMs > 0.25) {
        m.peakSessionSpeedMs = Math.max(m.peakSessionSpeedMs, footSpeedMs);
      }

      // Expire transient banner
      if (m.banner && timestampMs > m.banner.expiresAt) {
        m.banner = null;
      }

      if (e.phase === 'set_complete' || e.phase === 'flight') {
        return;
      }

      if (e.phase === 'waiting_flex') {
        if (angleDeg <= FLEX_READY_THRESHOLD_DEG) {
          e.phase = 'ready';
          e.peakAngleInAttempt = angleDeg;
          e.peakSpeedInAttempt = 0;
        }
        return;
      }

      if (e.phase === 'ready') {
        if (angleDeg >= EXTENDING_START_DEG) {
          e.phase = 'extending';
          e.peakAngleInAttempt = angleDeg;
          e.peakSpeedInAttempt = footSpeedMs;
        }
        return;
      }

      if (e.phase === 'extending') {
        e.peakAngleInAttempt = Math.max(e.peakAngleInAttempt, angleDeg);
        e.peakSpeedInAttempt = Math.max(e.peakSpeedInAttempt, footSpeedMs);

        if (angleDeg >= TARGET_EXTENSION_DEG) {
          const shotSpeed = Math.max(1.6, e.peakSpeedInAttempt);
          launchBall(true, Math.round(e.peakAngleInAttempt), shotSpeed);
          return;
        }

        // Patient flexed back down >= 12 deg after reaching at least 135 deg without hitting 160 deg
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
          drawCameraLegGoniometer(ctx, kinematics, TARGET_EXTENSION_DEG);
        }

        processAngleSample(kinematics.angleDeg, kinematics.footSpeedMs, now);

        // Persist peak ROM & velocity smoothly when new personal highs are observed
        if (kinematics.angleDeg >= 120 || kinematics.footSpeedMs >= 0.8) {
          const updated = updatePeakTelemetryInStorage(
            kinematics.angleDeg,
            kinematics.footSpeedMs,
          );
          setStoredStats((prev) =>
            updated.peakRomDeg !== prev.peakRomDeg ||
            updated.peakKickVelocityMs !== prev.peakKickVelocityMs
              ? updated
              : prev,
          );
        }
      } else {
        liveMetricsRef.current.poseDetected = false;
      }

      if (now - lastUiSyncRef.current >= 90) {
        lastUiSyncRef.current = now;
        syncUiNow();
      }
    },
    [processAngleSample, syncUiNow],
  );

  const tracker = useTracker({
    kind: 'pose',
    videoRef,
    canvasRef,
    enabled: camera.status === 'active',
    onFrame: onPoseFrame,
  });

  const handleLegSelection = (sel: LegSelection) => {
    setLegSelection(sel);
    legSelectionRef.current = sel;
  };

  const handleToggleMute = () => {
    setMuted((prev) => {
      const next = !prev;
      soccerAudio.setMuted(next);
      return next;
    });
  };

  const handleDemoAngleChange = (nextAngle: number) => {
    const prevAngle = liveMetricsRef.current.angleDeg;
    const speedEst = Math.min(3.6, Math.max(0.4, Math.abs(nextAngle - prevAngle) * 0.08 + 1.4));
    setDemoAngle(nextAngle);
    processAngleSample(nextAngle, speedEst, performance.now());
    syncUiNow();
  };

  const triggerSimulatedKick = useCallback(
    (isGoal: boolean) => {
      const e = engineRef.current;
      if (e.phase === 'flight' || e.phase === 'set_complete') return;
      const angle = isGoal ? 168 + Math.round(Math.random() * 8) : 146 + Math.round(Math.random() * 8);
      const speed = isGoal ? 2.1 + Math.random() * 0.9 : 1.3 + Math.random() * 0.4;
      setDemoAngle(angle);
      liveMetricsRef.current.angleDeg = angle;
      liveMetricsRef.current.footSpeedMs = speed;
      liveMetricsRef.current.peakSessionRomDeg = Math.max(
        liveMetricsRef.current.peakSessionRomDeg,
        angle,
      );
      launchBall(isGoal, angle, speed);
    },
    [launchBall],
  );

  const handleResetSet = useCallback(() => {
    const m = liveMetricsRef.current;
    const e = engineRef.current;
    m.kicksCompleted = 0;
    m.goalsScored = 0;
    m.kickResults = [];
    m.score = 0;
    m.lastKickSpeedMs = 0;
    m.peakSessionRomDeg = 0;
    m.peakSessionSpeedMs = 0;
    m.banner = null;
    e.phase = m.angleDeg <= FLEX_READY_THRESHOLD_DEG ? 'ready' : 'waiting_flex';
    e.activeCorner = pickNextCorner(e.activeCorner);
    flightRef.current.active = false;
    confettiRef.current = [];
    soccerAudio.playWhistle();
    syncUiNow();
  }, [syncUiNow]);

  const handleClearStoredBests = () => {
    setStoredStats(clearStoredTelemetry());
  };

  // Main 60fps 2D Soccer Pitch & Physics Animation Loop
  useEffect(() => {
    const canvas = pitchCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let lastFrameTime = performance.now();

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = canvas.clientWidth || 720;
      const ch = canvas.clientHeight || 470;
      if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(ch * dpr);
      }
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();

    const spawnConfetti = (cx: number, cy: number) => {
      const palette = ['#fbbf24', '#10b981', '#38bdf8', '#f43f5e', '#ffffff', '#a855f7'];
      for (let i = 0; i < 65; i++) {
        const angle = -Math.PI / 2 + (Math.random() - 0.5) * 2.5;
        const spd = 180 + Math.random() * 340;
        confettiRef.current.push({
          x: cx,
          y: cy,
          vx: Math.cos(angle) * spd,
          vy: Math.sin(angle) * spd - 60,
          size: 5 + Math.random() * 6,
          color: palette[i % palette.length],
          rotation: Math.random() * Math.PI * 2,
          vRot: (Math.random() - 0.5) * 12,
          life: 0,
          maxLife: 1.3 + Math.random() * 0.7,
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

      // 1. Stadium sky & crowd backdrop
      const skyGrad = ctx.createLinearGradient(0, 0, 0, h * 0.42);
      skyGrad.addColorStop(0, '#0f172a');
      skyGrad.addColorStop(1, '#1e3a5f');
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, w, h * 0.42);

      // Stadium floodlights
      const lightXs = [w * 0.14, w * 0.86];
      lightXs.forEach((lx) => {
        ctx.fillStyle = '#334155';
        ctx.fillRect(lx - 3, h * 0.04, 6, h * 0.24);
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(lx - 18, h * 0.03, 36, 12);
        const beam = ctx.createRadialGradient(lx, h * 0.04, 4, lx, h * 0.18, w * 0.22);
        beam.addColorStop(0, 'rgba(254, 249, 195, 0.24)');
        beam.addColorStop(1, 'rgba(254, 249, 195, 0)');
        ctx.fillStyle = beam;
        ctx.beginPath();
        ctx.arc(lx, h * 0.16, w * 0.22, 0, Math.PI * 2);
        ctx.fill();
      });

      // Crowd stand silhouette
      ctx.fillStyle = '#0b1220';
      ctx.fillRect(0, h * 0.26, w, h * 0.14);
      for (let x = 14; x < w; x += 22) {
        ctx.fillStyle = x % 44 === 0 ? '#1d4ed8' : '#334155';
        ctx.beginPath();
        ctx.arc(x, h * 0.34 + (x % 3) * 2, 5, 0, Math.PI * 2);
        ctx.fill();
      }

      // 2. Striped 2D Arcade Soccer Turf
      const turfTop = h * 0.38;
      const turfH = h - turfTop;
      const stripeCount = 7;
      for (let i = 0; i < stripeCount; i++) {
        const sy = turfTop + (i * turfH) / stripeCount;
        const sh = turfH / stripeCount + 1;
        ctx.fillStyle = i % 2 === 0 ? '#16a34a' : '#15803d';
        ctx.fillRect(0, sy, w, sh);
      }

      // Pitch markings (goal line, penalty box, penalty arc, spot)
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      // Goal line
      ctx.moveTo(w * 0.04, h * 0.48);
      ctx.lineTo(w * 0.96, h * 0.48);
      // Penalty box
      ctx.moveTo(w * 0.15, h * 0.48);
      ctx.lineTo(w * 0.09, h * 0.78);
      ctx.lineTo(w * 0.91, h * 0.78);
      ctx.lineTo(w * 0.85, h * 0.48);
      ctx.stroke();

      // Penalty arc
      ctx.beginPath();
      ctx.arc(w * 0.5, h * 0.78, w * 0.12, 0.15, Math.PI - 0.15);
      ctx.stroke();

      // Penalty spot
      const spotX = w * 0.5;
      const spotY = h * 0.83;
      ctx.beginPath();
      ctx.ellipse(spotX, spotY + 4, 14, 5, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.fill();

      // 3. 2D Vector Soccer Goal & Net
      const e = engineRef.current;
      const rippleAmt =
        e.netRippleUntil > now ? Math.sin(now * 0.05) * 6 * ((e.netRippleUntil - now) / 600) : 0;
      const goalW = w * 0.64;
      const goalH = h * 0.34;
      const goalLeft = (w - goalW) / 2;
      const goalTop = h * 0.14;
      const goalBottom = goalTop + goalH;

      // Net backdrop
      ctx.fillStyle = 'rgba(15, 23, 42, 0.32)';
      ctx.fillRect(goalLeft, goalTop, goalW, goalH);

      // Net mesh lines
      ctx.save();
      ctx.beginPath();
      ctx.rect(goalLeft, goalTop, goalW, goalH);
      ctx.clip();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
      ctx.lineWidth = 1.3;
      const cell = 20;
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

      // Goalposts (left, crossbar, right)
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 8;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(goalLeft, goalBottom);
      ctx.lineTo(goalLeft, goalTop);
      ctx.lineTo(goalLeft + goalW, goalTop);
      ctx.lineTo(goalLeft + goalW, goalBottom);
      ctx.stroke();

      // 4. Corner Target Bullseyes
      const padX = goalW * 0.11;
      const padY = goalH * 0.2;
      const bullR = Math.max(18, Math.min(w, h) * 0.045);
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
        drawBullseye(ctx, pos.x, pos.y, bullR, isActive, isFlashing, now);
      });

      // 5. Virtual Kicking Leg & Foot at Penalty Spot
      const m = liveMetricsRef.current;
      drawVirtualKickingFoot(
        ctx,
        spotX,
        spotY,
        m.angleDeg,
        m.angleDeg >= TARGET_EXTENSION_DEG,
        w,
        h,
      );

      // 6. Ball Physics & Motion Lines
      const flight = flightRef.current;
      const baseBallR = Math.max(18, Math.min(w, h) * 0.044);

      if (flight.active) {
        const rawT = Math.min(1, (now - flight.startTime) / flight.durationMs);
        // Ease-out cubic for snappy kick launch
        const t = 1 - Math.pow(1 - rawT, 2.2);
        const inv = 1 - t;

        const bx = inv * inv * flight.fromX + 2 * inv * t * flight.ctrlX + t * t * flight.toX;
        const by = inv * inv * flight.fromY + 2 * inv * t * flight.ctrlY + t * t * flight.toY;
        const ballR = baseBallR * (1 - t * 0.44);

        // Motion trail lines behind the ball
        for (let i = 1; i <= 5; i++) {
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
            ? `rgba(250, 204, 21, ${0.65 - i * 0.11})`
            : `rgba(255, 255, 255, ${0.5 - i * 0.09})`;
          ctx.lineWidth = Math.max(2, ballR * (0.45 - i * 0.06));
          ctx.lineCap = 'round';
          ctx.stroke();
        }

        // Ground shadow
        const shadowY = flight.fromY + (flight.toY - flight.fromY) * t * 0.55 + 14;
        ctx.beginPath();
        ctx.ellipse(bx, shadowY, ballR * 0.85, ballR * 0.28, 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
        ctx.fill();

        drawSoccerBall(ctx, bx, by, ballR, t * 10);

        // Resolve impact on target arrival
        if (rawT >= 1 && !flight.resolved) {
          flight.resolved = true;
          e.lastImpactAt = now;

          m.kicksCompleted += 1;
          m.kickResults.push(flight.isGoal ? 'goal' : 'miss');

          if (flight.isGoal) {
            m.goalsScored += 1;
            m.score += POINTS_PER_GOAL;
            e.netRippleUntil = now + 650;
            e.hitCornerFlash = { corner: flight.corner, until: now + 950 };
            spawnConfetti(flight.toX, flight.toY);
            soccerAudio.playGoalCelebration();
            m.banner = {
              kind: 'goal',
              title: 'GOAL! +100 PTS',
              subtitle: `${cornerLabel(flight.corner)} Bullseye · ${flight.kickAngleDeg}° Extension · ${flight.kickSpeedMs.toFixed(1)} m/s`,
              expiresAt: now + 1700,
            };
          } else {
            soccerAudio.playNearMiss();
            m.banner = {
              kind: 'miss',
              title: 'SO CLOSE!',
              subtitle: `Reached ${flight.kickAngleDeg}° — Extend to ${TARGET_EXTENSION_DEG}°+ for the goal!`,
              expiresAt: now + 1850,
            };
          }

          // Persist peak ROM and kick velocity to localStorage
          const updated = recordKickToStorage(flight.kickAngleDeg, flight.kickSpeedMs, flight.isGoal);
          if (m.kicksCompleted >= SET_SIZE) {
            const acc = (m.goalsScored / m.kicksCompleted) * 100;
            setStoredStats(recordSetAccuracyToStorage(acc));
            e.phase = 'set_complete';
            soccerAudio.playWhistle();
          } else {
            setStoredStats(updated);
            e.activeCorner = pickNextCorner(e.activeCorner);
            e.phase = m.angleDeg <= FLEX_READY_THRESHOLD_DEG ? 'ready' : 'waiting_flex';
          }

          flight.active = false;
          syncUiNow();
        }
      } else if (e.phase !== 'set_complete') {
        // Ball waiting at virtual foot on penalty spot
        const bob = e.phase === 'ready' ? Math.sin(now * 0.005) * 2.5 : 0;
        ctx.beginPath();
        ctx.ellipse(spotX, spotY + baseBallR * 0.85, baseBallR * 0.9, baseBallR * 0.28, 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
        ctx.fill();
        drawSoccerBall(ctx, spotX, spotY + bob, baseBallR, 0.2);
      }

      // 7. Confetti Particles
      if (confettiRef.current.length > 0) {
        const nextParticles: ConfettiParticle[] = [];
        for (const p of confettiRef.current) {
          p.life += dt;
          if (p.life >= p.maxLife) continue;
          p.vy += 520 * dt;
          p.vx *= 0.99;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.rotation += p.vRot * dt;

          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rotation);
          ctx.globalAlpha = Math.max(0, 1 - p.life / p.maxLife);
          ctx.fillStyle = p.color;
          ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.65);
          ctx.restore();
          nextParticles.push(p);
        }
        confettiRef.current = nextParticles;
      }

      ctx.restore();
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [syncUiNow]);

  const cameraGuidance = camera.error ? describeCameraError(camera.error) : null;
  const accuracyPct =
    ui.kicksCompleted > 0 ? Math.round((ui.goalsScored / ui.kicksCompleted) * 100) : 100;
  const goniometerPct = Math.max(0, Math.min(100, ((ui.angleDeg - 90) / 90) * 100));
  const targetMarkerPct = ((TARGET_EXTENSION_DEG - 90) / 90) * 100; // ~77.8%
  const isTargetExtended = ui.angleDeg >= TARGET_EXTENSION_DEG;

  const phaseInstruction = (() => {
    switch (ui.phase) {
      case 'waiting_flex':
        return 'Bend your knee back to ~90° to load the ball at your foot.';
      case 'ready':
        return `Ball loaded! Kick forward past ${TARGET_EXTENSION_DEG}° toward the ${cornerLabel(ui.activeCorner)} corner.`;
      case 'extending':
        return `Keep extending! Reach ${TARGET_EXTENSION_DEG}°+ for full terminal extension.`;
      case 'flight':
        return 'Shot away!';
      case 'set_complete':
        return 'Set complete! Review your telemetry or start the next set.';
    }
  })();

  return (
    <div className="ks-shell">
      {/* Header Toolbar */}
      <header className="ks-header">
        <div className="ks-brand">
          <div className="ks-brand-badge" aria-hidden="true">
            ⚽
          </div>
          <div>
            <h1>Knee Extension Arcade Soccer</h1>
            <p>Seated Quadriceps Rehab · Terminal Extension (90° → 180°, Target ≥ 160°)</p>
          </div>
        </div>

        <div className="ks-toolbar">
          <div className="ks-segmented" role="group" aria-label="Tracked leg selection">
            {(['auto', 'left', 'right'] as const).map((side) => (
              <button
                key={side}
                type="button"
                className={legSelection === side ? 'is-active' : ''}
                onClick={() => handleLegSelection(side)}
              >
                {side === 'auto' ? 'Auto Leg' : side === 'left' ? 'Left Leg' : 'Right Leg'}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`ks-icon-btn ${demoMode ? 'is-active' : ''}`}
            onClick={() => setDemoMode((v) => !v)}
            title="Toggle manual knee simulation controls for testing without a camera"
          >
            {demoMode ? 'Demo Controls: ON' : 'Demo Controls'}
          </button>

          <button
            type="button"
            className="ks-icon-btn"
            onClick={handleToggleMute}
            aria-label={muted ? 'Unmute stadium audio' : 'Mute stadium audio'}
          >
            {muted ? '🔇 Muted' : '🔊 Sound On'}
          </button>

          <div className="ks-score-pill" aria-label={`Total score ${ui.score} points`}>
            <span>🏆</span>
            <span>{ui.score} PTS</span>
          </div>
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="ks-grid">
        {/* Left: 2D Flat Arcade Soccer Pitch */}
        <section className="ks-pitch-card" aria-label="2D Soccer Pitch">
          <div className="ks-pitch-stage">
            <canvas ref={pitchCanvasRef} className="ks-pitch-canvas" />

            <div className="ks-pitch-hud">
              <div className="ks-hud-chip">
                <span
                  className={`ks-hud-dot ${
                    ui.phase === 'ready'
                      ? ''
                      : ui.phase === 'extending'
                        ? 'ks-hud-dot--amber'
                        : 'ks-hud-dot--blue'
                  }`}
                />
                <span>Target: {cornerLabel(ui.activeCorner)}</span>
              </div>

              <div className="ks-hud-chip">
                <span>
                  Set Progress: {ui.kicksCompleted} / {SET_SIZE}
                </span>
              </div>
            </div>

            {ui.banner && (
              <div className="ks-banner-wrap" role="status" aria-live="polite">
                {ui.banner.kind === 'goal' ? (
                  <div className="ks-goal-banner">
                    <div className="ks-goal-banner__title">{ui.banner.title}</div>
                    <div className="ks-goal-banner__sub">{ui.banner.subtitle}</div>
                  </div>
                ) : (
                  <div className="ks-miss-banner">
                    <div className="ks-miss-banner__title">{ui.banner.title}</div>
                    <div className="ks-miss-banner__sub">{ui.banner.subtitle}</div>
                  </div>
                )}
              </div>
            )}

            {ui.phase === 'set_complete' && (
              <div className="ks-set-complete" role="dialog" aria-label="Set complete summary">
                <div className="ks-set-card">
                  <h2>Set Complete!</h2>
                  <p>Great quadriceps terminal extension work across {SET_SIZE} kicks.</p>
                  <div className="ks-set-stats">
                    <div className="ks-set-stat">
                      <span>Accuracy</span>
                      <strong>{accuracyPct}%</strong>
                    </div>
                    <div className="ks-set-stat">
                      <span>Score</span>
                      <strong>{ui.score} PTS</strong>
                    </div>
                    <div className="ks-set-stat">
                      <span>Peak ROM</span>
                      <strong>{ui.peakSessionRomDeg}°</strong>
                    </div>
                    <div className="ks-set-stat">
                      <span>Peak Speed</span>
                      <strong>{ui.peakSessionSpeedMs.toFixed(1)} m/s</strong>
                    </div>
                  </div>
                  <button type="button" className="ks-primary-btn" onClick={handleResetSet}>
                    Start Next 10-Kick Set
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="ks-pitch-footer">
            <div className="ks-cue">
              <span className={`ks-cue-badge ${ui.phase === 'ready' ? 'ks-cue-badge--go' : ''}`}>
                {ui.phase === 'ready'
                  ? 'Ready'
                  : ui.phase === 'extending'
                    ? 'Extending'
                    : ui.phase === 'waiting_flex'
                      ? 'Flex Knee'
                      : ui.phase === 'flight'
                        ? 'Shot!'
                        : 'Done'}
              </span>
              <span>{phaseInstruction}</span>
            </div>

            {(demoMode || camera.status !== 'active') && (
              <div className="ks-demo-bar">
                {demoMode && (
                  <label className="ks-demo-slider">
                    <span>Sim Angle: {demoAngle}°</span>
                    <input
                      type="range"
                      min={85}
                      max={180}
                      value={demoAngle}
                      onChange={(ev) => handleDemoAngleChange(Number(ev.target.value))}
                    />
                  </label>
                )}
                <button
                  type="button"
                  className="ks-mini-btn ks-mini-btn--green"
                  onClick={() => triggerSimulatedKick(true)}
                  disabled={ui.phase === 'flight' || ui.phase === 'set_complete'}
                >
                  Test Goal Kick (168°)
                </button>
                <button
                  type="button"
                  className="ks-mini-btn"
                  onClick={() => triggerSimulatedKick(false)}
                  disabled={ui.phase === 'flight' || ui.phase === 'set_complete'}
                >
                  Test Short Kick (148°)
                </button>
              </div>
            )}
          </div>
        </section>

        {/* Right Panel: Camera Pose Tracker + Real-Time Telemetry Dashboard */}
        <aside className="ks-telemetry-col" aria-label="Real-time clinical telemetry">
          {/* Pose Camera Feed */}
          <div className="ks-camera-card">
            <CameraView
              videoRef={videoRef}
              canvasRef={canvasRef}
              live={camera.status === 'active'}
              badges={
                camera.status === 'active' ? (
                  <>
                    <CameraPill warn={!ui.poseDetected}>
                      {ui.poseDetected ? `${ui.activeLegLabel} Tracked` : 'Searching for leg…'}
                    </CameraPill>
                    <CameraPill>{tracker.fps} FPS</CameraPill>
                  </>
                ) : undefined
              }
              hint={
                camera.status === 'active' && !ui.poseDetected ? (
                  <span className="camera-pill">
                    Angle your chair slightly sideways so hip, knee &amp; ankle are visible
                  </span>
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
                          : 'Loading MediaPipe Pose model…'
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

            {camera.status === 'active' && (
              <div className="ks-camera-controls">
                {camera.devices.length > 1 && (
                  <select
                    className="ks-camera-select"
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
                )}
                <button type="button" className="ks-mini-btn" onClick={camera.stop}>
                  Stop Camera
                </button>
              </div>
            )}

            {tracker.error && (
              <div style={{ color: '#fca5a5', fontSize: '0.78rem', textAlign: 'left' }}>
                Pose tracker error: {tracker.error.message}{' '}
                <button type="button" className="ks-link-btn" style={{ color: '#7dd3fc' }} onClick={tracker.retry}>
                  Retry
                </button>
              </div>
            )}
          </div>

          {/* Telemetry Dashboard */}
          <div className="ks-panel">
            <div className="ks-panel-header">
              <h2>Live Telemetry</h2>
              <span className="ks-target-tag">Target ≥ {TARGET_EXTENSION_DEG}°</span>
            </div>

            {/* 1. Live Knee Angle + Goniometer Bar */}
            <div className="ks-metric-hero">
              <div className="ks-metric-top">
                <div>
                  <div className="ks-metric-label">Live Knee Angle</div>
                  <div className={`ks-metric-value-lg ${isTargetExtended ? 'is-target' : ''}`}>
                    {ui.angleDeg}°
                  </div>
                </div>
                <span
                  className={`ks-zone-pill ${
                    isTargetExtended ? 'is-target' : ui.angleDeg <= FLEX_READY_THRESHOLD_DEG ? 'is-ready' : ''
                  }`}
                >
                  {isTargetExtended
                    ? 'Full Extension!'
                    : ui.angleDeg <= FLEX_READY_THRESHOLD_DEG
                      ? 'Flexed / Ready'
                      : 'Extending…'}
                </span>
              </div>

              <div
                className="ks-goniometer"
                role="progressbar"
                aria-label="Knee extension goniometer"
                aria-valuemin={90}
                aria-valuemax={180}
                aria-valuenow={Math.max(90, Math.min(180, ui.angleDeg))}
              >
                <div className="ks-goniometer__fill" style={{ width: `${goniometerPct}%` }} />
                <div
                  className="ks-goniometer__threshold"
                  style={{ left: `${targetMarkerPct}%` }}
                  title={`Target: ${TARGET_EXTENSION_DEG}°`}
                />
              </div>
              <div className="ks-goniometer__labels">
                <span>90° Flexed</span>
                <span>160° Target</span>
                <span>180°</span>
              </div>
            </div>

            {/* 2. Kick Speed, 3. Target Accuracy, 4. Kicks Completed */}
            <div className="ks-metric-grid">
              <div className="ks-stat-box">
                <span className="ks-metric-label">Kick Speed</span>
                <span className="ks-stat-val">
                  {(ui.footSpeedMs > 0.25 ? ui.footSpeedMs : ui.lastKickSpeedMs).toFixed(1)} m/s
                </span>
                <span className="ks-stat-sub">
                  Last shot: {ui.lastKickSpeedMs.toFixed(1)} m/s
                </span>
              </div>

              <div className="ks-stat-box">
                <span className="ks-metric-label">Target Accuracy</span>
                <span className="ks-stat-val">{accuracyPct}%</span>
                <span className="ks-stat-sub">
                  {ui.goalsScored} / {ui.kicksCompleted || 0} on target
                </span>
              </div>

              <div className="ks-stat-box ks-stat-box--wide">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                  <span className="ks-metric-label">Kicks Completed</span>
                  <button type="button" className="ks-link-btn" onClick={handleResetSet}>
                    Reset Set
                  </button>
                </div>
                <span className="ks-stat-val">
                  {ui.kicksCompleted} / {SET_SIZE} Kicks
                </span>
                <div className="ks-kicks-dots" aria-hidden="true">
                  {Array.from({ length: SET_SIZE }, (_, idx) => {
                    const outcome = ui.kickResults[idx];
                    const isCurrent = idx === ui.kicksCompleted && ui.phase !== 'set_complete';
                    return (
                      <div
                        key={idx}
                        className={`ks-kick-dot ${
                          outcome === 'goal'
                            ? 'is-goal'
                            : outcome === 'miss'
                              ? 'is-miss'
                              : isCurrent
                                ? 'is-current'
                                : ''
                        }`}
                      />
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Stored localStorage Personal Bests */}
            <div className="ks-bests">
              <div>
                Saved Bests: <strong>{storedStats.peakRomDeg}° ROM</strong> ·{' '}
                <strong>{storedStats.peakKickVelocityMs.toFixed(1)} m/s</strong>
              </div>
              <button type="button" className="ks-link-btn" onClick={handleClearStoredBests}>
                Clear
              </button>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
