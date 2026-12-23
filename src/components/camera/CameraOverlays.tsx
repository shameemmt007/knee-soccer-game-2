import type { ReactNode } from 'react';
import type { ErrorGuidance } from '../../services/camera/errorMessages';
import './camera.css';

/** Shown before the camera starts: warm, calm family style. */
export function CameraPermissionPrompt({ onEnable }: { onEnable: () => void }) {
  return (
    <div className="camera-view__overlay">
      <div className="camera-view__overlay-inner">
        <span className="camera-view__glyph" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
            <circle cx="12" cy="13" r="3" />
          </svg>
        </span>
        <h3>Turn on camera</h3>
        <p>
          Everything stays safely on your device to track your gentle knee movement.
        </p>
        <button type="button" className="camera-btn camera-btn--success" onClick={onEnable}>
          Enable Camera
        </button>
      </div>
    </div>
  );
}

/** Translucent busy state shown while the camera or model is starting. */
export function CameraBusy({ label }: { label: string }) {
  return (
    <div className="camera-view__overlay camera-view__overlay--translucent" role="status" aria-live="polite">
      <div className="camera-view__overlay-inner">
        <svg
          width="30"
          height="30"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="camera-spinner"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-6.219-8.56" />
        </svg>
        <p>{label}</p>
      </div>
    </div>
  );
}

/** Kind, soft error state with guidance and a retry button (no harsh red). */
export function CameraErrorOverlay({
  guidance,
  onRetry,
  extra,
}: {
  guidance: ErrorGuidance;
  onRetry: () => void;
  extra?: ReactNode;
}) {
  return (
    <div className="camera-view__overlay" role="alert">
      <div className="camera-view__overlay-inner">
        <span
          className="camera-view__glyph"
          style={{ background: '#FFF3E0', color: '#F57C00' }}
          aria-hidden="true"
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="2" y1="2" x2="22" y2="22" />
            <path d="M7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16" />
            <path d="M9.5 4h5L17 7h3a2 2 0 0 1 2 2v7.5" />
          </svg>
        </span>
        <h3>{guidance.title}</h3>
        <p>{guidance.message}</p>
        <ul className="camera-view__hints">
          {guidance.hints.slice(0, 2).map((h: string) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
        <button type="button" className="camera-btn camera-btn--amber" onClick={onRetry}>
          Try again gently
        </button>
        {extra}
      </div>
    </div>
  );
}
