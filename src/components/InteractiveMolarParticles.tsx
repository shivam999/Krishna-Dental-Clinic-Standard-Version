import { useEffect, useRef, useState } from 'react';
import dentalParticlesMolar760Img from '../assets/images/dental_particles_molar-760.jpg';
import { usePrefersReducedMotion } from '../hooks/usePrefersReducedMotion';

interface Particle {
  /** Normalized anatomical coordinates centered around 0 (-0.5..0.5) */
  nx: number;
  ny: number;
  /** Depth layer (-1..1) for 3D mouse parallax */
  nz: number;
  /** Current offset displacement (pixels) */
  dx: number;
  dy: number;
  /** Current velocity (pixels/frame) */
  vx: number;
  vy: number;
  /** Visual size & alpha */
  size: number;
  alpha: number;
  /** Color tint index: 0 = white, 1 = silver, 2 = clinical cyan */
  tint: 0 | 1 | 2;
  /** Ambient wave phase & radial tendril strength */
  phase: number;
  edgeWeight: number;
}

const TARGET_PARTICLE_COUNT = 8600;

function createGlowSprite(r: number, g: number, b: number): HTMLCanvasElement {
  const sprite = document.createElement('canvas');
  sprite.width = 16;
  sprite.height = 16;
  const ctx = sprite.getContext('2d');
  if (!ctx) return sprite;

  const grad = ctx.createRadialGradient(8, 8, 0.2, 8, 8, 8);
  grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, 1)`);
  grad.addColorStop(0.22, `rgba(${r}, ${g}, ${b}, 0.68)`);
  grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, 0.12)`);
  grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 16, 16);
  return sprite;
}

function sampleMolarParticles(img: HTMLImageElement): Particle[] {
  const sampleW = 360;
  const aspect = img.naturalHeight > 0 ? img.naturalHeight / img.naturalWidth : 428 / 760;
  const sampleH = Math.max(180, Math.round(sampleW * aspect));

  const offscreen = document.createElement('canvas');
  offscreen.width = sampleW;
  offscreen.height = sampleH;
  const ctx = offscreen.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];

  ctx.drawImage(img, 0, 0, sampleW, sampleH);
  const { data } = ctx.getImageData(0, 0, sampleW, sampleH);

  // Measure background floor luminance from corners so dark backdrop stays clean
  const cornerLums = [
    data[0],
    data[(sampleW - 1) * 4],
    data[(sampleH - 1) * sampleW * 4],
    data[((sampleH - 1) * sampleW + (sampleW - 1)) * 4],
  ];
  const bgFloor = Math.max(...cornerLums) + 12;

  const lumAt = (px: number, py: number): number => {
    const cx = Math.max(0, Math.min(sampleW - 1, px));
    const cy = Math.max(0, Math.min(sampleH - 1, py));
    const idx = (cy * sampleW + cx) * 4;
    return (data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114);
  };

  interface Candidate {
    x: number;
    y: number;
    lum: number;
    edge: number;
    weight: number;
  }

  const candidates: Candidate[] = [];
  let minX = sampleW;
  let maxX = 0;
  let minY = sampleH;
  let maxY = 0;

  for (let y = 2; y < sampleH - 2; y += 1) {
    for (let x = 2; x < sampleW - 2; x += 1) {
      const lum = lumAt(x, y);
      if (lum <= bgFloor) continue;

      const gx = Math.abs(lumAt(x + 1, y) - lumAt(x - 1, y));
      const gy = Math.abs(lumAt(x, y + 1) - lumAt(x, y - 1));
      const edge = Math.min(1, (gx + gy) / 85);
      const normLum = Math.max(0, (lum - bgFloor) / (255 - bgFloor));

      // Emphasize grazing ridges and swirling filaments like Spline's Particles scene
      const weight = Math.pow(normLum, 1.05) * 0.65 + edge * 1.15;
      if (weight < 0.085) continue;

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      candidates.push({ x, y, lum: normLum, edge, weight });
    }
  }

  if (candidates.length === 0) return [];

  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const centerX = (minX + maxX) * 0.5;
  const centerY = (minY + maxY) * 0.5;
  const maxSpan = Math.max(spanX, spanY);

  const particles: Particle[] = [];
  let attempts = 0;
  const maxAttempts = TARGET_PARTICLE_COUNT * 8;

  // Deterministic LCG seed so the molar formation stays coherent on every load
  let seed = 133742;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  while (particles.length < TARGET_PARTICLE_COUNT && attempts < maxAttempts) {
    attempts++;
    const c = candidates[Math.floor(rand() * candidates.length)];
    if (rand() > Math.min(1, c.weight * 1.18)) continue;

    // Tight micro-jitter breaks grid regularity while preserving razor-sharp molar contours
    const jx = (rand() - 0.5) * 0.85;
    const jy = (rand() - 0.5) * 0.85;
    const nx = (c.x + jx - centerX) / maxSpan;
    const ny = (c.y + jy - centerY) / maxSpan;

    // Synthesize 3D curvature depth: outer silhouette sits farther back, crown ridges protrude forward
    const radialNorm = Math.min(1, Math.hypot(nx * 2.1, ny * 1.8));
    const nz = (1 - radialNorm * 0.78) * (c.lum * 0.8 + 0.2) * (rand() > 0.35 ? 1 : -0.7);

    const isRim = c.edge > 0.25 || radialNorm > 0.72;
    const tintRoll = rand();
    const tint: 0 | 1 | 2 = tintRoll > 0.82 ? 2 : tintRoll > 0.42 ? 1 : 0;

    particles.push({
      nx,
      ny,
      nz,
      dx: 0,
      dy: 0,
      vx: 0,
      vy: 0,
      size: isRim ? 0.62 + rand() * 0.68 : 0.46 + rand() * 0.54,
      alpha: Math.min(0.88, 0.18 + c.lum * 0.5 + c.edge * 0.32),
      tint,
      phase: rand() * Math.PI * 2,
      edgeWeight: isRim ? 0.75 + rand() * 0.65 : 0.22 + rand() * 0.4,
    });
  }

  return particles;
}

export interface InteractiveMolarParticlesProps {
  className?: string;
}

export function InteractiveMolarParticles({ className = '' }: InteractiveMolarParticlesProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduceMotion = usePrefersReducedMotion();
  const [hasInteracted, setHasInteracted] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cancelled = false;
    let rafId = 0;
    let isVisible = true;
    let particles: Particle[] = [];

    const sprites = [
      createGlowSprite(255, 255, 255), // pure luminous white
      createGlowSprite(212, 232, 234), // silvery pearl
      createGlowSprite(119, 209, 212), // clinical aqua-teal accent
    ] as const;

    // Smoothed pointer state (normalized -1..1 + local pixel coordinates)
    const pointer = {
      active: false,
      targetX: 0,
      targetY: 0,
      smoothX: 0,
      smoothY: 0,
      targetNormX: 0,
      targetNormY: 0,
      smoothNormX: 0,
      smoothNormY: 0,
      intensity: 0,
    };

    let width = 0;
    let height = 0;
    let dpr = 1;

    const resize = () => {
      const rect = container.getBoundingClientRect();
      width = Math.max(240, rect.width);
      height = Math.max(240, rect.height);
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };

    resize();

    const drawFrame = (nowMs: number, staticOnly = false) => {
      if (particles.length === 0 || width <= 0 || height <= 0) return;
      const t = nowMs * 0.001;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // Slowly ease smoothed pointer and 3D tilt angle
      const lerpFactor = staticOnly ? 1 : 0.042;
      pointer.smoothX += (pointer.targetX - pointer.smoothX) * lerpFactor;
      pointer.smoothY += (pointer.targetY - pointer.smoothY) * lerpFactor;
      pointer.smoothNormX += (pointer.targetNormX - pointer.smoothNormX) * 0.032;
      pointer.smoothNormY += (pointer.targetNormY - pointer.smoothNormY) * 0.032;
      const targetIntensity = pointer.active ? 1 : 0;
      pointer.intensity += (targetIntensity - pointer.intensity) * 0.035;

      const scale = Math.min(width, height) * 0.84;
      const cx = width * 0.5;
      const cy = height * 0.5;

      // Subtle autonomous idle sway blended with slow cursor-driven 3D tilt
      const idleYaw = staticOnly ? 0 : Math.sin(t * 0.35) * 0.07;
      const idlePitch = staticOnly ? 0 : Math.cos(t * 0.28) * 0.04;
      const yaw = idleYaw + pointer.smoothNormX * 0.16;
      const pitch = idlePitch + pointer.smoothNormY * 0.11;
      const cosY = Math.cos(yaw);
      const sinY = Math.sin(yaw);
      const cosX = Math.cos(pitch);
      const sinX = Math.sin(pitch);

      const interactRadius = Math.min(width, height) * 0.24;
      const interactRadiusSq = interactRadius * interactRadius;

      // Additive-friendly glow blend on dark surfaces
      ctx.globalCompositeOperation = 'lighter';

      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];

        // Rotate point gently in 3D around center
        const x3d = p.nx * cosY - p.nz * 0.18 * sinY;
        const zTemp = p.nx * sinY + p.nz * 0.18 * cosY;
        const y3d = p.ny * cosX - zTemp * sinX;
        const z3d = p.ny * sinX + zTemp * cosX;

        const perspective = 1 / (1 - z3d * 0.32);

        // Slow organic breathing curl waves (inspired by Spline's wispy particle tendrils)
        const waveScale = staticOnly ? 0 : (0.9 + p.edgeWeight * 2.1);
        const driftX = staticOnly
          ? 0
          : (Math.sin(t * 0.48 + p.phase + p.ny * 5.2) * 1.65 +
              Math.cos(t * 0.27 + p.nx * 6.5) * 0.85) *
            waveScale;
        const driftY = staticOnly
          ? 0
          : (Math.cos(t * 0.42 + p.phase + p.nx * 5.4) * 1.65 +
              Math.sin(t * 0.31 + p.ny * 6.0) * 0.85) *
            waveScale;

        const baseX = cx + x3d * scale * perspective + driftX;
        const baseY = cy + y3d * scale * perspective + driftY;

        if (!staticOnly) {
          if (pointer.intensity > 0.01) {
            const px = baseX + p.dx;
            const py = baseY + p.dy;
            const rx = px - pointer.smoothX;
            const ry = py - pointer.smoothY;
            const distSq = rx * rx + ry * ry;

            if (distSq < interactRadiusSq && distSq > 0.01) {
              const dist = Math.sqrt(distSq);
              const falloff = 1 - dist / interactRadius;
              const smoothFalloff = falloff * falloff;
              const invDist = 1 / dist;

              // Gentle radial outward drift + slow vortex curl tangential impulse
              const push = smoothFalloff * 0.62 * pointer.intensity;
              const swirl = smoothFalloff * 0.44 * pointer.intensity * (0.6 + p.edgeWeight * 0.5);
              p.vx += rx * invDist * push - ry * invDist * swirl;
              p.vy += ry * invDist * push + rx * invDist * swirl;
            }
          }

          // Slow spring-back & silky viscous damping so particles settle gracefully
          p.vx = (p.vx - p.dx * 0.016) * 0.915;
          p.vy = (p.vy - p.dy * 0.016) * 0.915;
          p.dx += p.vx;
          p.dy += p.vy;
        }

        const drawX = baseX + p.dx;
        const drawY = baseY + p.dy;
        const speedEnergy = Math.min(0.45, Math.hypot(p.vx, p.vy) * 0.14);
        const shimmer = staticOnly ? 0 : Math.sin(t * 1.1 + p.phase) * 0.08;
        const alpha = Math.max(0.08, Math.min(1, p.alpha + speedEnergy + shimmer));

        const spriteIdx = speedEnergy > 0.12 ? 2 : p.tint;
        const drawSize = p.size * (2.25 + speedEnergy * 1.8) * perspective;
        const half = drawSize * 0.5;

        ctx.globalAlpha = alpha;
        ctx.drawImage(sprites[spriteIdx], drawX - half, drawY - half, drawSize, drawSize);
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    };

    const tick = (nowMs: number) => {
      if (cancelled || !isVisible || reduceMotion) {
        rafId = 0;
        return;
      }
      drawFrame(nowMs, false);
      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (reduceMotion) {
        drawFrame(performance.now(), true);
        return;
      }
      if (!rafId && isVisible && !document.hidden && particles.length > 0) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const stopLoop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const updatePointerFromClient = (clientX: number, clientY: number) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      pointer.active = true;
      pointer.targetX = localX;
      pointer.targetY = localY;
      pointer.targetNormX = (localX / rect.width - 0.5) * 2;
      pointer.targetNormY = (localY / rect.height - 0.5) * 2;
      setHasInteracted(true);
    };

    const onPointerMove = (e: PointerEvent) => {
      updatePointerFromClient(e.clientX, e.clientY);
    };

    const onPointerEnter = (e: PointerEvent) => {
      updatePointerFromClient(e.clientX, e.clientY);
    };

    const onPointerLeave = () => {
      pointer.active = false;
      pointer.targetNormX = 0;
      pointer.targetNormY = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 0) return;
      updatePointerFromClient(e.touches[0].clientX, e.touches[0].clientY);
    };

    const resizeObserver = new ResizeObserver(() => {
      resize();
      if (reduceMotion && particles.length > 0) {
        drawFrame(performance.now(), true);
      }
    });
    resizeObserver.observe(container);

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        isVisible = entries.some((entry) => entry.isIntersecting);
        if (isVisible) {
          startLoop();
        } else {
          stopLoop();
        }
      },
      { threshold: 0.05 },
    );
    intersectionObserver.observe(container);

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    container.addEventListener('pointerenter', onPointerEnter, { passive: true });
    container.addEventListener('pointermove', onPointerMove, { passive: true });
    container.addEventListener('pointerleave', onPointerLeave, { passive: true });
    container.addEventListener('touchmove', onTouchMove, { passive: true });
    container.addEventListener('touchend', onPointerLeave, { passive: true });

    const img = new Image();
    img.src = dentalParticlesMolar760Img;
    const handleImageLoaded = () => {
      if (cancelled) return;
      particles = sampleMolarParticles(img);
      setReady(true);
      startLoop();
    };

    if (img.complete && img.naturalWidth > 0) {
      handleImageLoaded();
    } else {
      img.addEventListener('load', handleImageLoaded, { once: true });
    }

    return () => {
      cancelled = true;
      stopLoop();
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      container.removeEventListener('pointerenter', onPointerEnter);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerleave', onPointerLeave);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', onPointerLeave);
    };
  }, [reduceMotion]);

  return (
    <div
      ref={containerRef}
      className={`relative overflow-hidden select-none touch-pan-y ${className}`}
      role="img"
      aria-label="Interactive 3D particle simulation of a human molar tooth"
    >
      {/* Subtle deep-space ambient radial vignette matching the Spline Particles mood */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_46%,rgba(119,209,212,0.14)_0%,rgba(6,22,25,0.4)_48%,transparent_78%)]"
      />

      <canvas
        ref={canvasRef}
        className={`relative z-[1] block w-full h-full transition-opacity duration-700 ease-out ${
          ready ? 'opacity-100' : 'opacity-0'
        }`}
      />

      {!reduceMotion && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 bottom-4 z-[2] flex justify-center transition-opacity duration-500 ${
            hasInteracted ? 'opacity-0' : 'opacity-85'
          }`}
        >
          <span className="px-3.5 py-1.5 rounded-full border border-white/15 bg-black/55 backdrop-blur-md font-label text-[11px] tracking-[0.12em] uppercase text-white/80">
            Move your mouse
          </span>
        </div>
      )}
    </div>
  );
}
