import { naiwaGroundRollPose } from './naiwaMotion';
import { GlbActor } from './glbActor';
import type { DeskSkinConfig } from './deskSkin';
import { SleepReaction, drawPetCaption } from './sleepReaction';
import { modelHitArea } from './modelHitArea';
import { petViewport, strikeHeight, STRIKE_IMPACT, STRIKE_RELEASE, STRIKE_DURATION } from './petMotion';
import * as THREE from 'three';
import { GROUND_ROLL_DURATION, groundRollPose, recoverGroundRoll, type GroundRollPose } from './groundRoll3d';
import type { CatSkinConfig } from './catSkins';
import type { KeyboardLayoutId } from './keyboardLayout';
import type { CatNameTagConfig } from './catNameTag';
import { CatNameTag3D } from './catNameTag3d';
import type { KeyboardOrientation, TailKeyMode } from './catEngine';
import { DEFAULT_TAIL_KEY_IDS } from './catEngine';
import { CastHandover } from './siameseHandover';
import { isCastSkin, castContact, type CastId } from './handoverLite/cast';
import { HandoverStage, type HandoverStageHost } from './handoverStage';

// Mirrors src/handoverLite/yowl.json cueSeconds (inlined to keep the JSON out of the test loader chain).
const HANDOVER_YOWL_CUE_SECONDS = 0.76;
import { catAudio } from './audio';
import {
  FurShaderSystem,
  resolveFurPalette3D,
  type FurPalette3D,
  type RenderStyle3D,
} from './furShader3d';
import {
  KeyboardAndMouse3D,
  Spring1D,
  Spring3D,
  TaperTube3D,
  approach,
  clamp,
  mergeStaticGeometries,
  mix,
  smoothstep,
} from './keyboard3d';
import { createProp3D, type Prop3DHandle } from './prop3d';
import type { PropConfig, PropKind } from './prop';
import { TREAT_FLAVORS, type TreatFlavor, type TreatPhase, type TreatStatusSnapshot } from './treatTypes';
import { TypingReactions, neutralReaction, propReactionPose, PROP_REACTION_DURATION, drawReactionMark, type ReactionMark } from './petReactions';
import type { KeyboardLightConfig } from './keyboardLight';
import type { KeycapOverride } from './deskSkin';
import type { MouseOrientation } from './deskMetrics';

export type CollarColorId = 'none' | 'red' | 'blue' | 'pink' | 'green';

const COLLAR_COLORS: Record<Exclude<CollarColorId, 'none'>, string> = {
  red: '#d9483b',
  blue: '#3d7cc9',
  pink: '#e57b98',
  green: '#4fa368',
};

const EYE_MAX_RX = 0.175;
const EYE_MAX_RY = 0.160;
const Z_SCALE = 0.82;
const BODY_H = 1.98;
const HEAD_CY = 1.56;

interface PawTrack3D {
  side: -1 | 1;
  pos: THREE.Vector3;
  from: THREE.Vector3;
  last: THREE.Vector3;
  spring: Spring3D;
  keyId: string | null;
  t0: number;
  dur: number;
  down: boolean;
  heavy?: boolean;
  impacted?: boolean;
  lastActive: number;
  tuckWeight: number;
}

interface Popup3D {
  keyId: string;
  sprite: THREE.Sprite;
  baseW: number;
  baseH: number;
  t0: number;
  upAt: number | null;
  side: -1 | 1;
}

interface Fx3D {
  sprite: THREE.Sprite;
  kind: 'bang' | 'dust' | 'z' | ReactionMark;
  vel: THREE.Vector3;
  t0: number;
  dur: number;
  size: number;
  baseX: number;
}

interface IdleAct3D {
  kind: 'tilt' | 'ear' | 'slowBlink' | 'look' | 'tail' | 'stretch' | 'glance' | 'groom' | 'perk' | 'wave' | 'cuddle' | 'roll' | 'listen' | 'shimmy' | 'pawCheck' | 'sniff';
  t0: number;
  dur: number;
  side: -1 | 1;
}

interface SimpleLimb3D {
  fill: TaperTube3D;
  caps: THREE.Mesh[];
  update(point: (t: number, out: THREE.Vector3) => void, radius: (t: number) => number): void;
}

const CAP_GEO = new THREE.SphereGeometry(1, 10, 8);

function createCleanLimb(
  parent: THREE.Object3D,
  opts: {
    segments: number;
    radial: number;
    fill: THREE.Material;
    order?: number;
    capStart?: boolean;
    capEnd?: boolean;
  },
): SimpleLimb3D {
  const order = opts.order ?? 0;
  const fill = new TaperTube3D(opts.segments, opts.radial, opts.fill, order);
  parent.add(fill.mesh);

  const caps: THREE.Mesh[] = [];
  const capTs: number[] = [];
  if (opts.capStart !== false) capTs.push(0);
  if (opts.capEnd !== false) capTs.push(1);
  for (let i = 0; i < capTs.length; i++) {
    const cap = new THREE.Mesh(CAP_GEO, opts.fill);
    cap.renderOrder = order;
    parent.add(cap);
    caps.push(cap);
  }
  const tmp = new THREE.Vector3();

  return {
    fill,
    caps,
    update(point, radius) {
      fill.update(point, radius);
      capTs.forEach((t, idx) => {
        point(t, tmp);
        const r = Math.max(0.002, radius(t));
        caps[idx].position.copy(tmp);
        caps[idx].scale.setScalar(r);
      });
    },
  };
}

function withTowardEye(mat: THREE.Material, lift: number): THREE.Material {
  mat.onBeforeCompile = (s) => {
    s.vertexShader = s.vertexShader.replace(
      '#include <project_vertex>',
      `vec4 mvPosition = vec4(transformed, 1.0);
      #ifdef USE_INSTANCING
        mvPosition = instanceMatrix * mvPosition;
      #endif
      mvPosition = modelViewMatrix * mvPosition;
      mvPosition.xyz -= normalize(mvPosition.xyz) * ${lift.toFixed(4)};
      gl_Position = projectionMatrix * mvPosition;`,
    );
  };
  return mat;
}

const spriteTexCache = new Map<string, { tex: THREE.CanvasTexture; aspect: number }>();

function getPopupTexture(text: string): { tex: THREE.CanvasTexture; aspect: number } {
  const key = `pop:${text}`;
  const hit = spriteTexCache.get(key);
  if (hit) return hit;

  const h = 110;
  const font = '700 48px "Segoe UI", system-ui, sans-serif';
  const probe = document.createElement('canvas').getContext('2d')!;
  probe.font = font;
  const w = Math.max(114, Math.ceil(probe.measureText(text).width) + 52);

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const r = 24;
  g.fillStyle = '#fbfaf3';
  g.strokeStyle = '#24262e';
  g.lineWidth = 6;
  g.beginPath();
  g.moveTo(r + 4, 5);
  g.lineTo(w - r - 4, 5);
  g.quadraticCurveTo(w - 4, 5, w - 4, r + 5);
  g.lineTo(w - 4, h - r - 5);
  g.quadraticCurveTo(w - 4, h - 5, w - r - 4, h - 5);
  g.lineTo(r + 4, h - 5);
  g.quadraticCurveTo(4, h - 5, 4, h - r - 5);
  g.lineTo(4, r + 5);
  g.quadraticCurveTo(4, 5, r + 4, 5);
  g.closePath();
  g.fill();
  g.stroke();

  g.fillStyle = '#181a20';
  g.font = font;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, w / 2, h / 2 + 2);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const entry = { tex, aspect: w / h };
  spriteTexCache.set(key, entry);
  return entry;
}

function getFxTexture(kind: Fx3D['kind'] | 'anger'): THREE.CanvasTexture {
  const key = `fx:${kind}`;
  const hit = spriteTexCache.get(key);
  if (hit) return hit.tex;

  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d')!;
  if (kind === 'heart' || kind === 'note' || kind === 'spark' || kind === 'bubble') {
    drawReactionMark(g, kind, 64, 64, 108);
  } else if (kind === 'z') {
    g.font = '800 84px "Segoe UI", system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 14;
    g.strokeStyle = '#15161c';
    g.strokeText('Z', 64, 68);
    g.fillStyle = '#f8f8f2';
    g.fillText('Z', 64, 68);
  } else if (kind === 'anger') {
    g.lineCap = 'round';
    const drawArcs = () => {
      for (const [cx, cy, a0, a1] of [
        [24, 24, 0.1, 1.45],
        [104, 24, 1.7, 3.05],
        [104, 104, 3.25, 4.6],
        [24, 104, 4.82, 6.18],
      ]) {
        g.beginPath();
        g.arc(cx, cy, 31, a0, a1);
        g.stroke();
      }
    };
    g.strokeStyle = '#14151a';
    g.lineWidth = 28;
    drawArcs();
    g.stroke();
    g.strokeStyle = '#e5483d';
    g.lineWidth = 14;
    drawArcs();
    g.stroke();
  } else if (kind === 'bang') {
    g.beginPath();
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2;
      const r = i % 2 ? 26 : 58;
      if (i === 0) g.moveTo(64 + Math.cos(a) * r, 64 + Math.sin(a) * r);
      else g.lineTo(64 + Math.cos(a) * r, 64 + Math.sin(a) * r);
    }
    g.closePath();
    g.fillStyle = '#fbfaf3';
    g.fill();
    g.strokeStyle = '#1d1d1b';
    g.lineWidth = 7;
    g.stroke();
  } else {
    g.beginPath();
    g.arc(64, 64, 44, 0, Math.PI * 2);
    g.fillStyle = '#f4f1e6';
    g.fill();
    g.strokeStyle = '#b9b4a4';
    g.lineWidth = 8;
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  spriteTexCache.set(key, { tex, aspect: 1 });
  return tex;
}

function makeSoftShadowTex(): THREE.CanvasTexture {
  const key = 'shadow:cat';
  const hit = spriteTexCache.get(key);
  if (hit) return hit.tex;
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(128, 128, 28, 128, 128, 122);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.50)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.22)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  spriteTexCache.set(key, { tex, aspect: 1 });
  return tex;
}

function makeBlushTexture(): THREE.CanvasTexture {
  const key = 'blush:soft';
  const hit = spriteTexCache.get(key);
  if (hit) return hit.tex;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 4, 32, 32, 30);
  grad.addColorStop(0, 'rgba(244, 136, 158, 1)');
  grad.addColorStop(0.55, 'rgba(244, 136, 158, 0.52)');
  grad.addColorStop(1, 'rgba(244, 136, 158, 0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  spriteTexCache.set(key, { tex, aspect: 1 });
  return tex;
}

/**
 * Analytical anti-aliased GLSL eye shader reproducing original KuroCat's signature eyes:
 * - Luminous lemon-chartreuse almond-oval with subtle cheeky outward tilt (±0.10 rad)
 * - Clean calm Black Cat stare (no distracting permanent dots), popping starlight catchlights in Curious mode
 * - Zero-seam slanted grumpy upper eyelid clip revealing real 3D shaded fur/mask underneath
 * - Strict inside-iris pupil clipping & real 3D depthTest occlusion when orbiting behind the cat
 */
function createEyeShaderMaterial(side: -1 | 1): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uSide: { value: side },
      uScale: { value: new THREE.Vector2(0.156 / EYE_MAX_RX, 0.136 / EYE_MAX_RY) },
      uTilt: { value: side * -0.09 },
      uEyeTop: { value: new THREE.Color('#d7f346') },
      uEyeBottom: { value: new THREE.Color('#bde62c') },
      uPupilCol: { value: new THREE.Color('#0c0d0f') },
      uLashCol: { value: new THREE.Color('#0b0c10') },
      uPupilCenter: { value: new THREE.Vector2(0, 0) },
      uPupilRad: { value: new THREE.Vector2(0.43, 0.67) },
      uCross: { value: 0 },
      uCurious: { value: 0 },
      uShineAmt: { value: 0 },
      uIs3D: { value: 1 },
      uLimbalAmt: { value: 0.28 },
    },
    transparent: true,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.FrontSide,
    vertexShader: `
      varying vec2 vEye;
      void main() {
        vEye = uv * 2.0 - 1.0;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uSide;
      uniform vec2 uScale;
      uniform float uTilt;
      uniform vec3 uEyeTop;
      uniform vec3 uEyeBottom;
      uniform vec3 uPupilCol;
      uniform vec3 uLashCol;
      uniform vec2 uPupilCenter;
      uniform vec2 uPupilRad;
      uniform float uCross;
      uniform float uCurious;
      uniform float uShineAmt;
      uniform float uIs3D;
      uniform float uLimbalAmt;
      varying vec2 vEye;

      void main() {
        // Apply KuroCat's subtle cheeky outward eye tilt
        float ct = cos(uTilt);
        float st = sin(uTilt);
        vec2 rotEye = vec2(vEye.x * ct - vEye.y * st, vEye.x * st + vEye.y * ct);
        vec2 p = rotEye / max(uScale, vec2(0.05));

        float r = length(p);
        float aa = max(fwidth(r), 0.016);
        float outerMask = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
        if (outerMask < 0.004) discard;

        // Zero-seam grumpy slanted upper eyelid: discards above angled brow so real 3D fur shows cleanly
        float lidAlpha = 1.0;
        float lashMask = 0.0;
        float lidShadow = 0.0;
        if (uCross > 0.01) {
          float lidY = mix(1.18, 0.22, uCross) + uSide * p.x * 0.34 * uCross;
          float lashH = 0.105 * smoothstep(0.05, 0.35, uCross);
          float lidDist = p.y - lidY;
          if (lidDist > lashH + aa) discard;
          lidAlpha = 1.0 - smoothstep(lashH - aa, lashH + aa, lidDist);
          lashMask = smoothstep(-aa, aa, lidDist);
          lidShadow = smoothstep(-0.24, 0.0, lidDist) * 0.25 * uCross;
        }

        // Luminous glass-cabochon iris gradient
        float ty = clamp(0.5 - p.y * 0.5, 0.0, 1.0);
        vec3 col = mix(uEyeTop, uEyeBottom, ty);
        if (uIs3D > 0.5) {
          col *= mix(1.0, 0.88, smoothstep(0.26, 0.94, p.y));
          float crescent = smoothstep(0.08, 0.85, -p.y) * (1.0 - smoothstep(0.68, 0.94, r));
          col = mix(col, min(col * 1.18 + vec3(0.04), vec3(1.0)), crescent * 0.36);
        }
        float limbal = smoothstep(0.84, 0.98, r);
        col = mix(col, col * 0.50 + vec3(0.01), limbal * uLimbalAmt);

        // Crisp elliptical pupil strictly clipped inside iris boundary
        vec2 pd = (p - uPupilCenter) / max(uPupilRad, vec2(0.05));
        float pr = length(pd);
        float paa = max(fwidth(pr), 0.032);
        float pupilMask = (1.0 - smoothstep(1.0 - paa, 1.0 + paa, pr)) * (1.0 - smoothstep(0.90, 0.96, r));
        col = mix(col, uPupilCol, pupilMask);

        col *= (1.0 - lidShadow);

        // Specular catchlights (off on calm Black Cat for iconic KuroCat gaze; sparkles in Curious & light breeds!)
        if (uShineAmt > 0.02) {
          float sAmt = clamp(uShineAmt, 0.0, 1.35);
          vec2 d1 = p - (uPupilCenter * 0.42 + vec2(-0.28, 0.32));
          float r1 = 0.205 * sAmt;
          float h1 = 1.0 - smoothstep(r1 - 0.026, r1 + 0.020, length(d1));

          vec2 d2 = p - (uPupilCenter * 0.34 + vec2(0.29, -0.30));
          float r2 = 0.10 * sAmt;
          float h2 = 1.0 - smoothstep(r2 - 0.022, r2 + 0.018, length(d2));

          float h3 = 0.0;
          if (uCurious > 0.15) {
            vec2 d3 = p - (uPupilCenter * 0.30 + vec2(-0.36, -0.17));
            float r3 = 0.085 * uCurious;
            h3 = 1.0 - smoothstep(r3 - 0.020, r3 + 0.016, length(d3));
          }
          float hi = clamp(max(h1, max(h2, h3)), 0.0, 1.0) * (1.0 - smoothstep(0.90, 0.97, r));
          col = mix(col, vec3(1.0), hi * min(1.0, uShineAmt * 1.15));
        }

        col = mix(col, uLashCol, lashMask);

        float alpha = outerMask * lidAlpha;
        if (alpha < 0.008) discard;
        gl_FragColor = vec4(col, alpha);
        #include <colorspace_fragment>
      }
    `,
  });
}

/**
 * Lightweight studio-lit plastic / plush / brushed-metal shader for 3D gaming headphones.
 * Matches KuroCat's volumetric fur key light in `3d` mode and switches cleanly to flat cel colors in `3d-flat`.
 */
function createHeadsetMaterial(
  hexColor: string,
  specStrength = 0.22,
  rimStrength = 0.24,
  rimHex = '#8ea2c4',
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uBase: { value: new THREE.Color(hexColor) },
      uRim: { value: new THREE.Color(rimHex) },
      uSpec: { value: specStrength },
      uRimAmt: { value: rimStrength },
      uIs3D: { value: 1 },
    },
    vertexShader: `
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPos.xyz;
        vNormalV = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uBase;
      uniform vec3 uRim;
      uniform float uSpec;
      uniform float uRimAmt;
      uniform float uIs3D;
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        vec3 col = uBase;
        if (uIs3D > 0.5) {
          vec3 N = normalize(vNormalV);
          vec3 V = normalize(vViewPos);
          vec3 L = normalize(vec3(-0.35, 0.72, 0.60));
          float ndl = dot(N, L);
          float wrap = clamp(ndl * 0.52 + 0.58, 0.22, 1.15);
          col = uBase * mix(0.62, 1.18, wrap);
          vec3 H = normalize(L + V);
          float spec = pow(max(dot(N, H), 0.0), 26.0) * uSpec;
          float fres = pow(1.0 - max(dot(N, V), 0.0), 2.4) * uRimAmt;
          col += vec3(spec) + uRim * fres;
        }
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
}

// ---- Churu squeeze-tube cat treat (喂猫条): code-generated 3D model + CanvasTextures ----
function createTexturedTreatMaterial(
  tex: THREE.CanvasTexture,
  specStrength = 0.20,
  rimStrength = 0.16,
  rimHex = '#ffffff',
  specPower = 30.0,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: tex },
      uRim: { value: new THREE.Color(rimHex) },
      uSpec: { value: specStrength },
      uSpecPow: { value: specPower },
      uRimAmt: { value: rimStrength },
      uIs3D: { value: 1 },
    },
    vertexShader: `
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPos.xyz;
        vNormalV = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform sampler2D uMap;
      uniform vec3 uRim;
      uniform float uSpec;
      uniform float uSpecPow;
      uniform float uRimAmt;
      uniform float uIs3D;
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      varying vec2 vUv;
      void main() {
        vec3 baseCol = texture2D(uMap, vUv).rgb;
        vec3 col = baseCol;
        if (uIs3D > 0.5) {
          vec3 N = normalize(vNormalV);
          vec3 V = normalize(vViewPos);
          vec3 L = normalize(vec3(-0.32, 0.74, 0.58));
          float ndl = dot(N, L);
          float wrap = clamp(ndl * 0.44 + 0.64, 0.34, 1.12);
          col = baseCol * mix(0.70, 1.12, wrap);
          vec3 H = normalize(L + V);
          float spec = pow(max(dot(N, H), 0.0), uSpecPow) * uSpec;
          float fres = pow(1.0 - max(dot(N, V), 0.0), 2.6) * uRimAmt;
          col += vec3(spec) + uRim * fres;
        }
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
}

function buildTreatPouchTexture(flavor: TreatFlavor): THREE.CanvasTexture {
  const spec = TREAT_FLAVORS[flavor];
  const W = 512;
  const H = 512;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  g.fillStyle = spec.pouchBase;
  g.fillRect(0, 0, W, H);
  const tailGrad = g.createLinearGradient(0, 0, 0, 265);
  tailGrad.addColorStop(0.0, spec.tubeDark);
  tailGrad.addColorStop(0.32, spec.tubePrimary);
  tailGrad.addColorStop(0.92, spec.tubePrimary);
  tailGrad.addColorStop(1.0, spec.tubeLight);
  g.fillStyle = tailGrad;
  g.fillRect(0, 0, W, 252);
  const tipGrad = g.createLinearGradient(0, 444, 0, 512);
  tipGrad.addColorStop(0.0, spec.pouchBase);
  tipGrad.addColorStop(0.38, spec.tubeLight);
  tipGrad.addColorStop(1.0, spec.tubePrimary);
  g.fillStyle = tipGrad;
  g.fillRect(0, 444, W, 68);
  g.fillStyle = spec.stripeColor;
  g.fillRect(0, 250, W, 9);
  g.fillStyle = 'rgba(255, 250, 236, 0.75)';
  g.fillRect(0, 259, W, 3);
  g.fillStyle = spec.stripeColor;
  g.fillRect(0, 441, W, 6);
  const sheen = g.createLinearGradient(0, 0, W, 0);
  sheen.addColorStop(0.0, 'rgba(255,255,255,0)');
  sheen.addColorStop(0.36, 'rgba(255,255,255,0.16)');
  sheen.addColorStop(0.45, 'rgba(255,255,255,0.03)');
  sheen.addColorStop(0.62, 'rgba(0,0,0,0.06)');
  sheen.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = sheen;
  g.fillRect(0, 0, W, H);
  const drawFaceLabel = (cx: number) => {
    g.save();
    g.translate(cx, 348);
    g.rotate(-Math.PI * 0.5);
    g.fillStyle = spec.tubePrimary;
    g.beginPath();
    g.roundRect(-64, -26, 128, 36, 18);
    g.fill();
    g.fillStyle = '#fffaf2';
    g.font = '800 22px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(spec.shortName, 0, -7);
    g.fillStyle = spec.tubeDark;
    g.font = '700 13px "Segoe UI", system-ui, sans-serif';
    g.fillText(spec.labelEn, 0, 24);
    g.restore();
    g.save();
    g.translate(cx, 138);
    g.rotate(-Math.PI * 0.5);
    g.fillStyle = 'rgba(255, 248, 236, 0.86)';
    g.beginPath();
    g.ellipse(-6, 0, 26, 14, 0, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.moveTo(16, 0);
    g.lineTo(32, -13);
    g.lineTo(29, 0);
    g.lineTo(32, 13);
    g.closePath();
    g.fill();
    g.fillStyle = spec.tubeDark;
    g.beginPath();
    g.arc(-18, -3, 2.8, 0, Math.PI * 2);
    g.fill();
    g.restore();
  };
  drawFaceLabel(W * 0.5);
  for (const sx of [W * 0.25, W * 0.75]) {
    g.fillStyle = 'rgba(232, 227, 218, 0.72)';
    g.fillRect(sx - 10, 0, 20, H);
    g.fillStyle = 'rgba(130, 122, 114, 0.22)';
    g.fillRect(sx - 11, 0, 2, H);
    g.fillRect(sx + 9, 0, 2, H);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function buildTreatPureeTexture(flavor: TreatFlavor): THREE.CanvasTexture {
  const spec = TREAT_FLAVORS[flavor];
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d')!;
  g.fillStyle = spec.pureeColor;
  g.fillRect(0, 0, S, S);
  let seed = flavor.charCodeAt(0) * 137 + 19;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < 64; i++) {
    g.fillStyle = i % 3 === 0 ? spec.pureeHighlight : spec.pureeSpeck;
    g.globalAlpha = 0.14 + rand() * 0.16;
    g.beginPath();
    g.ellipse(rand() * S, rand() * S, 2 + rand() * 5, 1.5 + rand() * 3, rand() * Math.PI, 0, Math.PI * 2);
    g.fill();
  }
  g.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildTreatCrimpTexture(): THREE.CanvasTexture {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d')!;
  g.fillStyle = '#cfd5dd';
  g.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y += 6) {
    g.fillStyle = 'rgba(255,255,255,0.42)';
    g.fillRect(0, y, S, 2);
    g.fillStyle = 'rgba(72,82,96,0.22)';
    g.fillRect(0, y + 3, S, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Original KuroCat 3D Engine:
 * Sculpted directly from KuroCat's iconic continuous BODY_SLICES mochi-pear silhouette
 * (NO KeyCat white sticker rim, NO bobblehead neck seam, NO tall KeyCat ears, NO wired mouse).
 */
export class KuroCatEngine3D {
  public showKeyBubbles = true;
  public privacyMode = false;

  private readonly canvas: HTMLCanvasElement;
  private readonly previewOnly: boolean;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly desk: KeyboardAndMouse3D;
  private readonly furSystem = new FurShaderSystem();

  private readonly rollRoot = new THREE.Group();
  private readonly catRoot = new THREE.Group();
  private catShadow!: THREE.Mesh;
  private rollPose: GroundRollPose = { lean: 0, twist: 0, tuck: 0, retreat: 0 };
  private rollRecovery: { from: GroundRollPose; t0: number } | null = null;
  private readonly rollPoint = new THREE.Vector3();
  private readonly rollHeadEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly rollTwist = new THREE.Quaternion();
  private readonly rollAxisY = new THREE.Vector3(0, 1, 0);
  private readonly rollAxisZ = new THREE.Vector3(0, 0, 1);
  private readonly homePos = new THREE.Vector3(0.02, 0, -0.02);
  private readonly bodyGeo: THREE.LatheGeometry;
  private readonly bodyMesh: THREE.Mesh;
  private readonly outlineSamplePts: THREE.Vector3[];

  // Head mount tracks exact head pivot inside the continuous one-piece body mesh
  private readonly headMount = new THREE.Group();
  private readonly headsetGroup = new THREE.Group();
  private readonly headsetShaderMats: THREE.ShaderMaterial[] = [];
  private readonly headsetLedMat = new THREE.MeshBasicMaterial({ color: '#d4f53d' });
  private readonly headsetMicLedMat = new THREE.MeshBasicMaterial({ color: '#52f7d4' });
  private readonly sHeadset = new Spring1D(0, 5.4, 0.70);
  private headsetOn = false;
  private readonly collarGroup = new THREE.Group();
  private readonly collarMat: THREE.MeshBasicMaterial;
  private readonly bellGroup = new THREE.Group();
  private readonly collarY = 1.32;
  private readonly collarR: number;
  private nameTag3d: CatNameTag3D | null = null;
  private peekEdge: 'none' | 'left' | 'right' = 'none';
  private peekAmount = 0;
  private readonly desktopStage?: HandoverStage;
  private film: {
    player: CastHandover;
    previous: CatSkinConfig;
    nextSkin: CatSkinConfig;
    visible: boolean;
    yowled: boolean;
  } | null = null;

  private readonly ears: Array<{ group: THREE.Group; mesh: THREE.Mesh; s: -1 | 1; tilt: number }> = [];
  private readonly eyes: Array<{
    s: -1 | 1;
    mesh: THREE.Mesh;
    mat: THREE.ShaderMaterial;
    closedArc: THREE.Mesh;
    squintSlit: THREE.Mesh;
    blush: THREE.Mesh;
  }> = [];
  private readonly faceGroup = new THREE.Group();

  // Shared materials updated on skin switch
  private readonly pawMat: THREE.ShaderMaterial;
  private readonly toeMat = new THREE.MeshBasicMaterial({ color: '#343640', depthTest: true });
  private readonly lidArcMat = new THREE.MeshBasicMaterial({
    color: '#d4f044',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly squintMat = new THREE.MeshBasicMaterial({
    color: '#d4f044',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly whiskerMat = new THREE.MeshBasicMaterial({
    color: '#d4d8e0',
    transparent: true,
    opacity: 0.62,
    depthTest: true,
    depthWrite: false,
  });
  private readonly noseMat = new THREE.MeshBasicMaterial({
    color: '#ee8e9e',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly mouthMat = new THREE.MeshBasicMaterial({
    color: '#5c524c',
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  private readonly blushMat = new THREE.MeshBasicMaterial({
    map: makeBlushTexture(),
    transparent: true,
    opacity: 0,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  private readonly tuckLineMat = new THREE.MeshBasicMaterial({
    color: '#aeb4c0',
    transparent: true,
    opacity: 0.36,
    depthTest: true,
    depthWrite: false,
  });

  // Articulated sleek arms & graceful tail
  private readonly arms: Array<{
    s: -1 | 1;
    limb: SimpleLimb3D;
    paw: THREE.Mesh;
    tuckArc: THREE.Mesh;
    shoulderLocal: THREE.Vector3;
    shoulder: THREE.Vector3;
    c1: THREE.Vector3;
    c2: THREE.Vector3;
    hand: THREE.Vector3;
  }> = [];
  // Rear legs are separate meshes (not part of the arm rig) so the scruff pose can lengthen them.
  private readonly hindPaws: THREE.Mesh[] = [];
  private fierceMouth: THREE.Group | null = null;
  private regularMouth: THREE.Mesh | null = null;
  private fierceMouthBaseY = 0;
  private readonly tailLimb: SimpleLimb3D;
  private readonly tailCurve: THREE.CatmullRomCurve3;
  // Sleek graceful KuroCat tail curving smoothly out to the right & gently curling up at tip
  private readonly tailRestPts = [
    new THREE.Vector3(0.56, 0.24, -0.14),
    new THREE.Vector3(0.84, 0.16, -0.18),
    new THREE.Vector3(1.10, 0.24, -0.20),
    new THREE.Vector3(1.26, 0.42, -0.18),
    new THREE.Vector3(1.36, 0.56, -0.16),
    new THREE.Vector3(1.48, 0.62, -0.14),
  ];
  private readonly tailSleepPts = [
    new THREE.Vector3(0.56, 0.12, -0.14),
    new THREE.Vector3(0.96, 0.10, 0.02),
    new THREE.Vector3(1.14, 0.10, 0.30),
    new THREE.Vector3(1.04, 0.10, 0.58),
    new THREE.Vector3(0.82, 0.10, 0.72),
    new THREE.Vector3(0.56, 0.10, 0.76),
  ];
  private readonly tailThumpPts = [
    new THREE.Vector3(0.56, 0.24, -0.14),
    new THREE.Vector3(0.84, 0.12, -0.12),
    new THREE.Vector3(1.08, 0.06, -0.02),
    new THREE.Vector3(1.26, 0.05, 0.10),
    new THREE.Vector3(1.42, 0.05, 0.18),
    new THREE.Vector3(1.56, 0.06, 0.22),
  ];

  private readonly angerSprite: THREE.Sprite;
  private readonly popups: Popup3D[] = [];
  private readonly fxList: Fx3D[] = [];
  private readonly petMeshes: THREE.Object3D[] = [];
  private readonly raycaster = new THREE.Raycaster();
  private readonly tmpNdc = new THREE.Vector2();

  // 240Hz Springs
  private readonly sShift = new Spring1D(0, 1.85, 0.72);
  private readonly sHunch = new Spring1D(0, 1.75, 0.78);
  private readonly sSquash = new Spring1D(0, 2.3, 0.54);
  private readonly sYaw = new Spring1D(0, 2.8, 0.72);
  private readonly sPitch = new Spring1D(-0.04, 2.6, 0.70);
  private readonly sRoll = new Spring1D(0, 2.4, 0.62);
  private readonly sGazeX = new Spring1D(0, 9.2, 0.94);
  private readonly sGazeY = new Spring1D(0, 9.2, 0.94);
  private readonly sEars = new Spring1D(0, 5.2, 0.36);
  private readonly sCross = new Spring1D(0, 1.8, 0.88);
  private readonly sCurious = new Spring1D(0, 3.6, 0.74);
  private readonly sDeskHop = new Spring1D(0, 9.2, 0.34);

  // Turntable 360° orbit camera springs (0 = iconic KuroCat elevated front angle)
  private orbitAzimuthTarget = 0;
  private orbitElevTarget = 24.5;
  private readonly sOrbitAz = new Spring1D(0, 4.2, 0.86);
  private readonly sOrbitEl = new Spring1D(24.5, 4.2, 0.86);
  private readonly camAnchor = new THREE.Vector3(0.06, 0.82, 0.36);

  // State machine
  private currentSkin: CatSkinConfig | null = null;
  private currentPalette: FurPalette3D | null = null;
  private renderStyle: RenderStyle3D = '3d';
  private collarId: CollarColorId = 'none';
  private embedded = false;
  private renderScale = 1.0;
  private logicalSize = { w: 420, h: 440 };
  private viewport = { left: 0, top: 0, width: 420, height: 440 };
  private idleAutoEnabled = true;
  private moodTrackingEnabled = true;
  private readonly heldKeys = new Set<string>();
  private tailKeyMode: TailKeyMode = 'smart';
  private tailKeyIdSet = new Set<string>(DEFAULT_TAIL_KEY_IDS);
  private bend = { x: 0, z: 0, squash: 0, bellySwell: 0 };
  private headRot = { pitch: -0.04, yaw: 0, roll: 0 };

  private paws: { L: PawTrack3D; R: PawTrack3D };
  private tailTap = {
    keyId: null as string | null,
    t0: -100,
    dur: 0.17,
    from: 0,
    down: false,
    landAt: -100,
    reach: 0,
    synthetic: false,
    impacted: false,
    hover: 0.12,
    tip: new THREE.Vector3(),
  };

  private rafId: number | null = null;
  private idleTimer: number | null = null;
  private isIdlePacing = false;
  private lastFrameMs = 0;
  private directRafPrevMs = 0;
  private vsyncMs = 16.67;
  private vsyncSamples = 0;
  // rAF frame-skip gate for full-rate (busy) animation — vsync-aligned, no setTimeout jitter.
  private paceFull = false;
  private nextRenderAt = 0;
  private busyTargetMs = 16.67;
  private gameActive = false;
  private lastGamepadInput = -100;
  private readonly tmpGpL = new THREE.Vector3();
  private readonly tmpGpR = new THREE.Vector3();
  private readonly tmpGpTail = new THREE.Vector3();
  private lastCamKey = '';
  private elapsed = 0;
  private lastInput = 0;
  private lastKey = -100;
  private lastMouse = -100;
  private lastMouseNX = 0.5;
  private lastMouseNY = 0.5;
  private lastCursorRelX = 0.5;
  private lastCursorRelY = 0.5;
  private leftMouseDown = false;
  private rightMouseDown = false;
  private cursorNdc = new THREE.Vector2(0, 0);
  private cursorActiveAt = -100;
  private pointerSamples: Array<{ t: number; dist: number }> = [];
  private lastSampleX: number | null = null;
  private lastSampleY: number | null = null;
  private lastSampleT = -100;

  // Drink prop: a real 3D cup beside the keyboard the cat reaches for and sips.
  private propHandle: Prop3DHandle | null = null;
  private propKind: PropKind = 'coffee';
  private propEnabled = false;
  private propSide: 'left' | 'right' = 'right';
  private propAutoSip = true;
  private propLevel = 1;
  private propPhase: 'rest' | 'reach' | 'lift' | 'sip' | 'return' = 'rest';
  private propPhaseT = 0;
  private propNextSipIn = 40;
  private propMoodT = 0;
  private propMood: PropKind | null = null;
  private typingReactions = new TypingReactions();
  private nextReactionFx = 0;
  private burpFxActive = false;
  private propLift = 0;
  // ---- Churu treat (喂猫条) 5-phase lick system ----
  public onTreatUpdate: ((status: TreatStatusSnapshot) => void) | null = null;
  private readonly treatGroup = new THREE.Group();
  private treatBodyMesh!: THREE.Mesh;
  private treatNozzleMesh!: THREE.Mesh;
  private treatRolledMesh!: THREE.Mesh;
  private treatPureeMesh!: THREE.Mesh;
  private treatBodyMat!: THREE.ShaderMaterial;
  private treatPureeMat!: THREE.ShaderMaterial;
  private treatBuilt = false;
  private readonly treatPouchTexCache = new Map<TreatFlavor, THREE.CanvasTexture>();
  private readonly treatPureeTexCache = new Map<TreatFlavor, THREE.CanvasTexture>();
  private treatActive = false;
  private treatFlavor: TreatFlavor = 'tuna';
  private treatPhase: TreatPhase = 'idle';
  private treatAmount = 1.0;
  private treatFedCount = 0;
  private treatSqueezing = false;
  private treatNearTime = 0;
  private treatSwatUntil = -100;
  private treatSwatSide: -1 | 1 = 1;
  private treatAfterglowUntil = -100;
  private treatLickAmt = 0;
  private treatHugAmt = 0;
  private treatBlissAmt = 0;
  private treatImpatientAmt = 0;
  private treatPopScale = 0;
  private treatLickPhase = 0;
  private treatLastLickCycle = 0;
  private treatNextHeartAt = 0;
  private treatLastEmitMs = 0;
  private readonly treatPos = new THREE.Vector3(0.65, 1.32, 0.56);
  private readonly treatGoalPos = new THREE.Vector3(0.65, 1.32, 0.56);
  private readonly treatMouthWorld = new THREE.Vector3(0, 1.36, 0.25);
  private readonly treatDirVec = new THREE.Vector3(0.86, -0.42, 0.24).normalize();
  private readonly treatGripL = new THREE.Vector3();
  private readonly treatGripR = new THREE.Vector3();
  private readonly treatXAxis = new THREE.Vector3(1, 0, 0);
  private lickTongueMesh!: THREE.Mesh;
  private propSipMin = 45;
  private propSipMax = 110;
  private readonly propReturnFrom = new THREE.Vector3();
  private readonly propReturnRotation = new THREE.Quaternion();
  private readonly propRestRotation = new THREE.Quaternion();
  private readonly propMouthTarget = new THREE.Vector3();
  private readonly propHome = new THREE.Vector3();
  /** Seconds of silence before random idle fidgets start (user setting). */
  private idleDelaySec = 6;
  /** Next time the angry tail lashes a key. */
  private nextAngrySlapAt = 0;
  private lastAngryInput = -100;

  private petting = false;
  private petUntil = -100;
  private petX = 0;
  private rub = 0;
  private squintAmt = 0;
  private asleep = false;
  private sleepAmt = 0;
  private wakeAt = -100;
  private nextBlink = 2.8;
  private nextZ = 0;
  private privacyClose = 0;

  private strokes: number[] = [];
  private excite = 0;
  private tailPhase = 0;
  private annoy = 0;
  private lastPoke = -100;
  // ---- Scruff (拎脖/掐脖) drag system ----
  private readonly sScruff = new Spring1D(0, 5.0, 0.72);
  private readonly sScruffSwing = new Spring1D(0, 2.9, 0.24);
  private readonly sScruffPend = new Spring1D(0, 3.2, 0.30);
  private scruffAmt = 0;
  private scruffSwing = 0;
  private scruffRoll = 0;
  private scruffUntil = -100;
  private scruffGrip: 'nape' | 'choke' = 'nape';
  private isDragging = false;
  private scruffDragVelX = 0;
  private scruffShakeXDir: -1 | 0 | 1 = 0;
  private scruffShakeXOpp = 0;
  private scruffShakeXTimes: number[] = [];
  private scruffShakeYDir: -1 | 0 | 1 = 0;
  private scruffShakeYOpp = 0;
  private scruffShakeYTimes: number[] = [];
  private scruffShakeLastAt = -100;
  // Sustained vigorous shaking accumulates toward fainting, independent of clean reversals.
  private scruffShakeBuild = 0;   // 0..1 progress toward fainting
  private scruffShakeMotionAt = -100;
  private dizzyAmt = 0;
  private dizzyUntil = -100;
  private dizzyGroup: THREE.Group | null = null;
  // Fierce/flailing scruff state
  private scruffFlail = 0;      // 0..1 random limb flailing (angry), fades when fainted
  private scruffFierce = 0;     // 0..1 teeth-baring angry face intensity
  private readonly sScruffFlail = new Spring1D(0, 6.5, 0.5);
  private readonly sleepReaction = new SleepReaction();
  private groundTail = { amount: 0, lift: 0, impact: false, settled: false };
  private soothedUntil = -100;
  private captionSprite: THREE.Sprite | null = null;
  private captionText = '';
  private faintCaptionUntil = -100;
  private isCross = false;
  private crossSince = -100;
  private crossHuffDir: -1 | 1 = -1;
  private lastSlam = -100;
  private curiousUntil = -100;
  private idleAct: IdleAct3D | null = null;
  private menuActionMouseGraceUntil = -1;
  private nextIdleAct = 4.5;

  private readonly tmpV1 = new THREE.Vector3();
  private readonly tmpV2 = new THREE.Vector3();
  private readonly tmpV3 = new THREE.Vector3();
  private readonly tmpTailAttached = new THREE.Vector3();
  private readonly tmpTailLoose = new THREE.Vector3();
  private readonly tmpTailScratch = new THREE.Vector3();
  private readonly tmpTailPath = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];
  private readonly tmpPawLocal = new THREE.Vector3();
  private readonly tmpArmOff = new THREE.Vector3();
  private readonly tmpFxPos = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement, options?: { embedded?: boolean; previewOnly?: boolean; stageHost?: HandoverStageHost }) {
    this.canvas = canvas;
    this.embedded = Boolean(options?.embedded);
    this.previewOnly = Boolean(options?.previewOnly);
    if (!this.embedded && options?.stageHost) {
      this.desktopStage = new HandoverStage(options.stageHost, canvas, () => this.resize());
    }
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: 'low-power',
    });
    this.renderer.setPixelRatio(this.previewOnly ? 1 : Math.min(1.5, window.devicePixelRatio || 1));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.camera = new THREE.PerspectiveCamera(22, 1.35, 0.1, 100);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x73685c, 2.0));
    const propLight = new THREE.DirectionalLight(0xffffff, 2.2);
    propLight.position.set(-3, 6, 4);
    this.scene.add(propLight);
    this.desk = new KeyboardAndMouse3D(this.scene);
    this.pawMat = this.furSystem.createMaterial('PAW');

    // 1) Original KuroCat Continuous One-Piece Mochi-Pear Silhouette (exact BODY_SLICES proportions!)
    this.catRoot.position.copy(this.homePos);
    this.catRoot.scale.setScalar(0.90);
    this.scene.add(this.rollRoot);
    this.rollRoot.add(this.catRoot);

    // Soft studio contact shadow underneath the plush sitting body
    const catShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(2.15, 1.75),
      new THREE.MeshBasicMaterial({
        map: makeSoftShadowTex(),
        transparent: true,
        depthWrite: false,
        opacity: 0.78,
      }),
    );
    catShadow.rotation.x = -Math.PI / 2;
    catShadow.position.set(0, 0.003, 0.02);
    catShadow.position.add(this.homePos);
    catShadow.scale.setScalar(0.90);
    this.catShadow = catShadow;
    this.scene.add(catShadow);

    // Exact measured KuroCat BODY_SLICES (forehead 49 -> cheeks 60 -> plush neck 52 -> chest 62 -> belly 70 -> thighs 73 -> base 46)
    const bodyCurve = new THREE.CatmullRomCurve3(
      [
        [0.0, 0.0],
        [0.46, 0.006],
        [0.60, 0.06],
        [0.74, 0.19],
        [0.80, 0.43], // widest soft thighs!
        [0.76, 0.67], // plump belly
        [0.68, 0.91], // mid chest
        [0.60, 1.12], // upper chest
        [0.57, 1.32], // gentle plush neck (NO skinny KeyCat neck!)
        [0.65, 1.50], // chubby cheeks widest
        [0.61, 1.69], // eye line
        [0.52, 1.87], // forehead
        [0.34, 1.948], // crown shoulder
        [0.0, BODY_H], // smooth rounded crown peak
      ].map(([r, y]) => new THREE.Vector3(r, y, 0)),
      false,
      'centripetal',
    );
    this.outlineSamplePts = bodyCurve.getSpacedPoints(360);
    const profile = bodyCurve
      .getSpacedPoints(48)
      .map((q) => new THREE.Vector2(Math.max(0, q.x), q.y));
    profile[0].x = 0;
    profile[profile.length - 1].x = 0;

    this.bodyGeo = new THREE.LatheGeometry(profile, 56);
    // Bake Z_SCALE directly into geometry so 3D head-tilt vertex rotation has ZERO ellipse distortion!
    const bPos = this.bodyGeo.attributes.position;
    for (let i = 0; i < bPos.count; i++) {
      bPos.setZ(i, bPos.getZ(i) * Z_SCALE);
    }
    this.bodyGeo.computeVertexNormals();
    this.bodyGeo.setAttribute('rest', this.bodyGeo.attributes.position.clone());

    this.bodyMesh = new THREE.Mesh(this.bodyGeo, this.furSystem.createMaterial('CAT_BODY'));
    this.bodyMesh.frustumCulled = false;
    this.catRoot.add(this.bodyMesh);
    this.petMeshes.push(this.bodyMesh);

    // 2) Subtle Grounded Side Hind Paws tucked cleanly beside lower thighs (zero white KeyCat outline!)
    const pawGeo = this.makePlushPawGeo();
    for (const s of [-1, 1] as const) {
      const hp = new THREE.Mesh(pawGeo, this.pawMat);
      hp.scale.set(0.185, 0.11, 0.165);
      hp.position.set(s * 0.56, 0.065, 0.34);
      hp.rotation.y = s * 0.24;
      hp.userData.rest = { x: hp.position.x, y: hp.position.y, z: hp.position.z,
        sx: hp.scale.x, sy: hp.scale.y, sz: hp.scale.z, ry: hp.rotation.y, side: s };
      this.catRoot.add(hp);
      this.hindPaws.push(hp);
    }

    // 3) Optional 3D Collar + Swinging Gold Bell (off by default to stay 100% pure original KuroCat!)
    this.collarR = this.radiusAtY(this.collarY);
    const COLLAR_LIFT = 0.055;
    this.collarMat = withTowardEye(
      new THREE.MeshBasicMaterial({ color: '#d9483b' }),
      COLLAR_LIFT,
    ) as THREE.MeshBasicMaterial;
    const bellMat = withTowardEye(new THREE.MeshBasicMaterial({ color: '#edb938' }), COLLAR_LIFT);
    const band = createCleanLimb(this.collarGroup, {
      segments: 38,
      radial: 8,
      fill: this.collarMat,
      order: 2,
    });
    band.update(
      (t, out) => {
        const a = mix(-1.35, 1.35, t);
        out.set(
          Math.sin(a) * (this.collarR + 0.012),
          0.012 * (1 - Math.cos(a)),
          Math.cos(a) * (this.collarR + 0.012) * Z_SCALE,
        );
      },
      (t) => 0.032 * (0.28 + 0.72 * smoothstep(0, 0.22, Math.min(t, 1 - t))),
    );
    {
      const RB = 0.068;
      const ball = new THREE.Mesh(new THREE.SphereGeometry(RB, 20, 14), bellMat);
      const makeDecal = (color: string) =>
        withTowardEye(new THREE.MeshBasicMaterial({ color, depthTest: false }), COLLAR_LIFT + 0.01);
      const slit = new THREE.Mesh(new THREE.PlaneGeometry(0.068, 0.012), makeDecal('#1d1d1b'));
      slit.position.set(0, -0.020, Math.sqrt(RB * RB - 0.02 * 0.02) + 0.002);
      slit.rotation.x = -0.33;
      const glint = new THREE.Mesh(new THREE.CircleGeometry(0.014, 12), makeDecal('#fff6d8'));
      glint.position.set(-0.020, 0.022, Math.sqrt(RB * RB - 0.02 * 0.02 - 0.022 * 0.022) + 0.002);
      glint.rotation.set(-0.35, -0.35, 0);
      const loop = new THREE.Mesh(
        new THREE.TorusGeometry(0.019, 0.006, 8, 16),
        withTowardEye(new THREE.MeshBasicMaterial({ color: '#1d1d1b' }), COLLAR_LIFT),
      );
      loop.position.y = RB + 0.009;
      const hang = new THREE.Group();
      hang.position.y = -(RB + 0.016);
      hang.add(ball, slit, glint, loop);
      this.bellGroup.add(hang);
      this.bellGroup.position.set(0, -0.012, (this.collarR + 0.044) * Z_SCALE);
    }
    this.collarGroup.add(this.bellGroup);
    this.collarGroup.visible = false;
    this.catRoot.add(this.collarGroup);

    // Optional collar name tag (fish-treat plaque); hidden until enabled via setNameTag().
    this.nameTag3d = new CatNameTag3D(this.collarR);
    this.catRoot.add(this.nameTag3d.collarTagRoot);

    // 4) Head Mount (tracks exact head center y=HEAD_CY inside continuous body mesh!)
    this.headMount.position.set(0, HEAD_CY, 0);
    this.catRoot.add(this.headMount);

    // 5) Compact Rounded KuroCat 3D Ears (snug, slightly upright triangular cat tips matching Panel 1!)
    const earPts: Array<[number, number]> = [
      [0.23, -0.05],
      [0.21, 0.03],
      [0.18, 0.12],
      [0.135, 0.21],
      [0.082, 0.28],
      [0.036, 0.322],
      [0.012, 0.336],
      [0.0, 0.340],
    ];
    const earSplinePts = [
      new THREE.Vector2(0, -0.05),
      ...earPts.map(([r, y]) => new THREE.Vector2(r, y)),
    ];
    const earGeo = new THREE.LatheGeometry(new THREE.SplineCurve(earSplinePts).getSpacedPoints(20), 26);
    earGeo.setAttribute('rest', earGeo.attributes.position.clone());
    for (const s of [-1, 1] as const) {
      const g = new THREE.Group();
      g.position.set(s * 0.295, 0.255, -0.015);
      g.rotation.set(-0.06, 0, -s * 0.06);
      g.scale.set(1.0, 1.04, 1.0);
      const mesh = new THREE.Mesh(earGeo, this.furSystem.createMaterial('EAR', s));
      mesh.scale.set(1, 1, 0.56);
      g.add(mesh);
      this.headMount.add(g);
      this.ears.push({ group: g, mesh, s, tilt: 0.06 });
      this.petMeshes.push(mesh);
    }

    // 6) Curved Surface-Conforming KuroCat Eyes + Petting Lazy Slits + Closed Sleep Arcs + Soft Blush
    for (const s of [-1, 1] as const) {
      const lx = s * 0.232;
      const ly = 0.105; // headMount local -> world y = 1.665 (exact KuroCat eye line!)

      const eyeGeo = this.makeCurvedFacePatchGeo(lx, ly, EYE_MAX_RX, EYE_MAX_RY, 0.024, 20);
      const eyeMat = createEyeShaderMaterial(s);
      const eyeMesh = new THREE.Mesh(eyeGeo, eyeMat);
      eyeMesh.renderOrder = 10;

      // Gentle U-shaped closed arc for sleep / password privacy / blink
      const closedArc = new TaperTube3D(18, 6, this.lidArcMat, 14);
      closedArc.update(
        (t, out) => {
          const x = lx + mix(-0.132, 0.132, t);
          const y = ly - 0.042 * Math.sin(t * Math.PI);
          out.set(x, y, this.surfaceZ(x, y) + 0.028);
        },
        (t) => 0.012 + 0.005 * Math.sin(t * Math.PI),
      );
      closedArc.mesh.visible = false;

      // Original KuroCat sleek thin lazy-slanted horizontal squint slits when petting!
      const squintSlit = new TaperTube3D(18, 6, this.squintMat, 14);
      squintSlit.update(
        (t, out) => {
          const x = lx + mix(-0.132, 0.132, t);
          const y = ly - 0.012 * Math.sin(t * Math.PI) - s * (t - 0.5) * 0.016;
          out.set(x, y, this.surfaceZ(x, y) + 0.028);
        },
        (t) => 0.011 + 0.004 * Math.sin(t * Math.PI),
      );
      squintSlit.mesh.visible = false;

      const blushGeo = this.makeCurvedFacePatchGeo(lx + s * 0.06, ly - 0.155, 0.10, 0.056, 0.016, 8);
      const blush = new THREE.Mesh(blushGeo, this.blushMat);
      blush.renderOrder = 9;
      blush.visible = false;

      this.headMount.add(blush, eyeMesh, closedArc.mesh, squintSlit.mesh);
      this.eyes.push({
        s,
        mesh: eyeMesh,
        mat: eyeMat,
        closedArc: closedArc.mesh,
        squintSlit: squintSlit.mesh,
        blush,
      });
    }

    // 7) Dainty Short KuroCat Cheek Whiskers merged into 1 single static draw call (was 6 draw calls!)
    {
      const whiskerGeos: Array<{ geo: THREE.BufferGeometry }> = [];
      for (const s of [-1, 1] as const) {
        for (let i = 0; i < 3; i++) {
          const tube = new TaperTube3D(8, 4, this.whiskerMat, 12);
          const y0 = -0.085 - i * 0.048;
          const x0 = s * 0.38;
          const z0 = this.surfaceZ(x0, y0) + 0.012;
          const a = new THREE.Vector3(x0, y0, z0);
          const c = new THREE.Vector3(s * 0.48, y0 - 0.008 - i * 0.006, z0 - 0.03);
          const b = new THREE.Vector3(s * 0.58, y0 - 0.022 - i * 0.016, z0 - 0.09);
          tube.update(
            (t, out) => {
              const u = 1 - t;
              out.set(
                u * u * a.x + 2 * u * t * c.x + t * t * b.x,
                u * u * a.y + 2 * u * t * c.y + t * t * b.y,
                u * u * a.z + 2 * u * t * c.z + t * t * b.z,
              );
            },
            (t) => 0.0042 * (1 - 0.35 * t),
          );
          whiskerGeos.push({ geo: tube.mesh.geometry });
        }
      }
      const mergedWhiskers = mergeStaticGeometries(whiskerGeos);
      for (const w of whiskerGeos) w.geo.dispose();
      const whiskerMesh = new THREE.Mesh(mergedWhiskers, this.whiskerMat);
      whiskerMesh.renderOrder = 12;
      this.headMount.add(whiskerMesh);
    }

    // 8) Delicate 3D Nose & "ω" Mouth (shown on Ragdoll / Tabby / Calico / Tuxedo / Siamese; hidden on pure Black Cat!)
    {
      const NY = -0.042;
      const noseShape = new THREE.Shape();
      noseShape.moveTo(-0.040, 0.011);
      noseShape.quadraticCurveTo(0, 0.023, 0.040, 0.011);
      noseShape.quadraticCurveTo(0.044, 0.003, 0.011, -0.022);
      noseShape.quadraticCurveTo(0, -0.028, -0.011, -0.022);
      noseShape.quadraticCurveTo(-0.044, 0.003, -0.040, 0.011);
      const noseMesh = new THREE.Mesh(new THREE.ShapeGeometry(noseShape, 10), this.noseMat);
      noseMesh.position.set(0, NY, this.surfaceZ(0, NY) + 0.024);
      noseMesh.renderOrder = 12;

      const mouth = new TaperTube3D(24, 4, this.mouthMat, 12);
      mouth.update(
        (t, out) => {
          const x = mix(-0.064, 0.064, t);
          const y = NY - 0.032 - 0.020 * Math.sin((Math.abs(x) / 0.064) * Math.PI);
          out.set(x, y, this.surfaceZ(x, y) + 0.024);
        },
        () => 0.0050,
      );
      this.faceGroup.add(noseMesh, mouth.mesh);
      this.regularMouth = mouth.mesh;
      // Fierce bared-teeth mouth (shown only while angry/scruffed). Open dark maw + white fangs.
      const fierce = new THREE.Group();
      const mawMat = new THREE.MeshBasicMaterial({ color: '#3a1c22', depthTest: true, polygonOffset: true,
        polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      const toothMat = new THREE.MeshBasicMaterial({ color: '#fffaf0', depthTest: true, polygonOffset: true,
        polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
      const mawGeo = new THREE.CircleGeometry(0.052, 20);
      mawGeo.scale(1.15, 0.72, 1);
      const maw = new THREE.Mesh(mawGeo, mawMat);
      maw.renderOrder = 13;
      fierce.add(maw);
      const fang = (fx: number, fy: number, fh: number, up: boolean) => {
        const g = new THREE.ConeGeometry(0.014, fh, 4);
        const m = new THREE.Mesh(g, toothMat);
        m.position.set(fx, fy, 0.004);
        m.rotation.z = up ? Math.PI : 0;
        m.renderOrder = 14;
        fierce.add(m);
      };
      fang(-0.032, 0.018, 0.040, false);
      fang(0.032, 0.018, 0.040, false);
      fang(-0.012, -0.020, 0.030, true);
      fang(0.012, -0.020, 0.030, true);
      this.fierceMouthBaseY = NY - 0.050;
      fierce.position.set(0, this.fierceMouthBaseY, this.surfaceZ(0, this.fierceMouthBaseY) + 0.026);
      fierce.visible = false;
      this.fierceMouth = fierce;
      // Attach to headMount (not faceGroup) so the bared teeth also show on the black cat,
      // whose faceGroup (nose/ω mouth) is hidden.
      this.headMount.add(fierce);
      // Pink lick tongue for the treat system (hidden until licking).
      const tongueMat = new THREE.MeshBasicMaterial({ color: '#ff8fab', transparent: true, opacity: 0.95 });
      const tongueGeo = new THREE.CircleGeometry(0.030, 16);
      this.lickTongueMesh = new THREE.Mesh(tongueGeo, tongueMat);
      this.lickTongueMesh.visible = false;
      this.lickTongueMesh.renderOrder = 13;
      this.faceGroup.add(this.lickTongueMesh);
      this.headMount.add(this.faceGroup);
    }

    // 8b) Sculpted 3D Gaming Headset (auto-equipped on PC game detection or manual toggle!)
    this.buildGamingHeadset();

    // 9) Graceful Tapered 3D KuroCat Tail (ZERO white border!)
    this.tailCurve = new THREE.CatmullRomCurve3(
      this.tailRestPts.map((q) => q.clone()),
      false,
      'catmullrom',
      0.5,
    );
    this.tailLimb = createCleanLimb(this.rollRoot, {
      segments: 22,
      radial: 10,
      fill: this.furSystem.createMaterial('TAIL'),
      capStart: false,
    });

    // 10) Sleek Unified KuroCat Arms + Soft Sculpted Plush Paws (tuck neatly onto front belly when idle!)
    const singleToeGeo = new THREE.PlaneGeometry(0.024, 0.28);
    singleToeGeo.rotateX(-Math.PI / 2);
    const mergedToesGeo = mergeStaticGeometries([
      { geo: singleToeGeo, matrix: new THREE.Matrix4().makeTranslation(-0.28, 0.68, 0.70) },
      { geo: singleToeGeo, matrix: new THREE.Matrix4().makeTranslation(0.28, 0.68, 0.70) },
    ]);
    singleToeGeo.dispose();

    for (const s of [-1, 1] as const) {
      const limb = createCleanLimb(this.rollRoot, {
        segments: 16,
        radial: 10,
        fill: this.furSystem.createMaterial('ARM', s),
        order: 18,
      });
      const paw = new THREE.Mesh(pawGeo, this.pawMat);
      paw.renderOrder = 20;
      const toes = new THREE.Mesh(mergedToesGeo, this.toeMat);
      toes.renderOrder = 21;
      paw.add(toes);

      const tuckArc = new THREE.Mesh();
      tuckArc.visible = false;
      this.rollRoot.add(paw);
      this.arms.push({
        s,
        limb,
        paw,
        tuckArc,
        // Cozy mid-lower plush flank shoulder (matches approved 2D 0.65/±43 proportions — shorter, cuter arms!)
        shoulderLocal: new THREE.Vector3(s * 0.54, 0.78, 0.22),
        shoulder: new THREE.Vector3(),
        c1: new THREE.Vector3(),
        c2: new THREE.Vector3(),
        hand: new THREE.Vector3(),
      });
    }

    const mkTrack = (side: -1 | 1): PawTrack3D => {
      const pos = new THREE.Vector3(side * 0.28, 0.34, 0.62);
      return {
        side,
        pos,
        from: pos.clone(),
        last: pos.clone(),
        spring: new Spring3D(pos, 3.6, 0.78),
        keyId: null,
        t0: -100,
        dur: 0.08,
        down: false,
        lastActive: -100,
        tuckWeight: 1,
      };
    };
    this.paws = { L: mkTrack(-1), R: mkTrack(1) };

    // 11) Comic anger mark 💢 sprite
    this.angerSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: getFxTexture('anger'), depthTest: false, transparent: true }),
    );
    this.angerSprite.renderOrder = 45;
    this.angerSprite.visible = false;
    this.scene.add(this.angerSprite);

    this.resize();
  }

  /**
   * Builds sculpted over-ear gaming headphones on `headMount`:
   * - Arched padded headband curves cleanly behind the cat's ears (zero ear clipping!)
   * - Plush memory-foam cushions hug the chubby cheeks with brushed-titanium yokes
   * - Luminous KuroCat-lime / cyan-RGB breathing LED rings + curved boom microphone
   */
  private buildGamingHeadset(): void {
    const shellMat = createHeadsetMaterial('#242934', 0.28, 0.28, '#8da4c9');
    const padMat = createHeadsetMaterial('#384050', 0.12, 0.16, '#7f8da6');
    const metalMat = createHeadsetMaterial('#a2afc4', 0.58, 0.34, '#e6f0ff');
    const boomMat = createHeadsetMaterial('#202530', 0.20, 0.20, '#7889a6');
    this.headsetShaderMats.push(shellMat, padMat, metalMat, boomMat);

    // Collect static headset meshes by material and merge into 6 single draw calls (was 23 draw calls / 10.2k tris!)
    const shellParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const padParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const metalParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const ledParts: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }> = [];
    const disposeLater: THREE.BufferGeometry[] = [];

    const makeLocalMat = (
      pos: [number, number, number],
      rot: [number, number, number],
      scl: [number, number, number],
    ) => {
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2]));
      m.compose(new THREE.Vector3(...pos), q, new THREE.Vector3(...scl));
      return m;
    };

    // 1) Main outer headband arch curving smoothly behind the upright cat ears!
    const archCurve = new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(-0.675, 0.09, -0.015),
        new THREE.Vector3(-0.635, 0.33, -0.068),
        new THREE.Vector3(-0.36, 0.495, -0.106),
        new THREE.Vector3(0.0, 0.535, -0.114),
        new THREE.Vector3(0.36, 0.495, -0.106),
        new THREE.Vector3(0.635, 0.33, -0.068),
        new THREE.Vector3(0.675, 0.09, -0.015),
      ],
      false,
      'centripetal',
    );
    const bandGeo = new THREE.TubeGeometry(archCurve, 28, 0.046, 10, false);
    const bPos = bandGeo.attributes.position;
    for (let i = 0; i < bPos.count; i++) {
      const z = bPos.getZ(i);
      const y = bPos.getY(i);
      const crownW = smoothstep(0.18, 0.52, y);
      bPos.setZ(i, z - crownW * 0.012);
    }
    bandGeo.computeVertexNormals();
    shellParts.push({ geo: bandGeo });
    disposeLater.push(bandGeo);

    // Soft plush inner headband cushion under the crown
    const padPts: THREE.Vector3[] = [];
    for (let i = 0; i <= 12; i++) {
      const u = mix(0.24, 0.76, i / 12);
      const p = archCurve.getPoint(u);
      padPts.push(new THREE.Vector3(p.x * 0.96, p.y - 0.036, p.z + 0.012));
    }
    const innerPadGeo = new THREE.TubeGeometry(
      new THREE.CatmullRomCurve3(padPts, false, 'centripetal'),
      16,
      0.032,
      8,
      false,
    );
    padParts.push({ geo: innerPadGeo });
    disposeLater.push(innerPadGeo);

    // Brushed-titanium headband slider arms
    for (const s of [-1, 1] as const) {
      const sliderPts = [
        archCurve.getPoint(s < 0 ? 0.02 : 0.98),
        archCurve.getPoint(s < 0 ? 0.09 : 0.91),
        archCurve.getPoint(s < 0 ? 0.16 : 0.84),
      ];
      const sliderGeo = new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3(sliderPts),
        8,
        0.052,
        8,
        false,
      );
      metalParts.push({ geo: sliderGeo });
      disposeLater.push(sliderGeo);
    }

    // 2) Sculpted Over-Ear Plush Earcups (Left -1 & Right +1)
    const cushionGeo = new THREE.TorusGeometry(0.145, 0.058, 12, 20);
    cushionGeo.rotateY(Math.PI / 2);

    const shellGeo = new THREE.SphereGeometry(0.185, 16, 12);
    const rimGeo = new THREE.TorusGeometry(0.155, 0.022, 10, 20);
    rimGeo.rotateY(Math.PI / 2);

    const ledRingGeo = new THREE.TorusGeometry(0.112, 0.015, 8, 22);
    ledRingGeo.rotateY(Math.PI / 2);

    const centerCapGeo = new THREE.CylinderGeometry(0.068, 0.078, 0.032, 14);
    centerCapGeo.rotateZ(Math.PI / 2);

    const dotGeo = new THREE.SphereGeometry(0.024, 10, 8);
    const yokeGeo = new THREE.CylinderGeometry(0.036, 0.042, 0.09, 10);
    disposeLater.push(cushionGeo, shellGeo, rimGeo, ledRingGeo, centerCapGeo, dotGeo, yokeGeo);

    for (const s of [-1, 1] as const) {
      const cupMat = makeLocalMat([s * 0.652, 0.045, 0.012], [0, s * 0.08, -s * 0.10], [1, 1, 1]);
      const pushCup = (
        arr: Array<{ geo: THREE.BufferGeometry; matrix?: THREE.Matrix4 }>,
        geo: THREE.BufferGeometry,
        pos: [number, number, number],
        rot: [number, number, number],
        scl: [number, number, number],
      ) => {
        arr.push({ geo, matrix: cupMat.clone().multiply(makeLocalMat(pos, rot, scl)) });
      };

      pushCup(padParts, cushionGeo, [0, 0, 0], [0, 0, 0], [0.95, 1.18, 0.94]);
      pushCup(shellParts, shellGeo, [s * 0.048, 0, 0], [0, 0, 0], [0.56, 1.12, 0.90]);
      pushCup(metalParts, rimGeo, [s * 0.068, 0, 0], [0, 0, 0], [0.85, 1.12, 0.91]);
      pushCup(metalParts, centerCapGeo, [s * 0.132, 0, 0], [0, 0, 0], [1.0, 1.08, 0.92]);
      pushCup(ledParts, ledRingGeo, [s * 0.138, 0, 0], [0, 0, 0], [1.0, 1.10, 0.92]);
      pushCup(ledParts, dotGeo, [s * 0.150, 0, 0], [0, 0, 0], [0.45, 1.0, 1.0]);
      pushCup(metalParts, yokeGeo, [s * 0.032, 0.195, -0.025], [0, 0, s * 0.16], [1, 1, 1]);
    }

    // 3) Sleek Curved Gaming Boom Microphone extending from the left earcup (-X)
    const micCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.64, -0.065, 0.075),
      new THREE.Vector3(-0.585, -0.148, 0.31),
      new THREE.Vector3(-0.415, -0.168, 0.495),
      new THREE.Vector3(-0.235, -0.132, 0.562),
    ]);
    const micArm = new THREE.Mesh(new THREE.TubeGeometry(micCurve, 16, 0.017, 8, false), boomMat);
    this.headsetGroup.add(micArm);

    const micJointGeo = new THREE.SphereGeometry(0.032, 10, 8);
    metalParts.push({
      geo: micJointGeo,
      matrix: makeLocalMat([-0.645, -0.062, 0.072], [0, 0, 0], [1, 1, 1]),
    });
    disposeLater.push(micJointGeo);

    const micTipGeo = new THREE.SphereGeometry(0.044, 12, 10);
    padParts.push({
      geo: micTipGeo,
      matrix: makeLocalMat([-0.222, -0.128, 0.568], [0, -0.35, 0.22], [1.32, 0.88, 0.88]),
    });
    disposeLater.push(micTipGeo);

    this.headsetGroup.add(
      new THREE.Mesh(mergeStaticGeometries(shellParts), shellMat),
      new THREE.Mesh(mergeStaticGeometries(padParts), padMat),
      new THREE.Mesh(mergeStaticGeometries(metalParts), metalMat),
      new THREE.Mesh(mergeStaticGeometries(ledParts), this.headsetLedMat),
    );
    for (const g of disposeLater) g.dispose();

    const micLed = new THREE.Mesh(new THREE.SphereGeometry(0.014, 8, 6), this.headsetMicLedMat);
    micLed.position.set(-0.172, -0.118, 0.588);
    this.headsetGroup.add(micLed);

    this.headsetGroup.visible = false;
    this.headMount.add(this.headsetGroup);
  }

  private makePlushPawGeo(): THREE.SphereGeometry {
    const g = new THREE.SphereGeometry(1, 18, 12);
    const q = g.attributes.position;
    for (let i = 0; i < q.count; i++) {
      const x = q.getX(i);
      const y = q.getY(i);
      const z = q.getZ(i);
      q.setXYZ(i, x * (1 + 0.10 * z), y < 0 ? y * 0.48 : y, z);
    }
    g.computeVertexNormals();
    return g;
  }

  /** Exact piecewise-linear radius of our continuous KuroCat Lathe profile at body-local height y ∈ [0, BODY_H]. */
  private radiusAtY(y: number): number {
    const cy = clamp(y, 0, BODY_H);
    const pts = this.outlineSamplePts;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if ((cy >= a.y && cy <= b.y) || (cy <= a.y && cy >= b.y)) {
        const span = b.y - a.y;
        const t = Math.abs(span) > 1e-6 ? clamp((cy - a.y) / span, 0, 1) : 0;
        return mix(a.x, b.x, t);
      }
    }
    return pts[pts.length - 1].x;
  }

  /** Mathematically exact Z depth on the front face of our Lathe body at headMount-local (x, y). */
  private surfaceZ(x: number, y: number): number {
    const ly = HEAD_CY + y;
    const R = Math.max(0.05, this.radiusAtY(ly));
    const ux = clamp(x / R, -0.985, 0.985);
    return R * Z_SCALE * Math.sqrt(Math.max(0, 1 - ux * ux));
  }

  private makeCurvedFacePatchGeo(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    zOffset: number,
    segs = 16,
  ): THREE.PlaneGeometry {
    const geo = new THREE.PlaneGeometry(2, 2, segs, segs);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const u = pos.getX(i);
      const v = pos.getY(i);
      const x = cx + u * rx;
      const y = cy + v * ry;
      pos.setXYZ(i, x, y, this.surfaceZ(x, y) + zOffset);
    }
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  }

  private spineWeight(y: number): number {
    return smoothstep(0.14, 1.75, y) ** 1.45;
  }

  private sinkWeight(y: number): number {
    return smoothstep(0.18, BODY_H, y);
  }

  private attachLocal(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const w = this.spineWeight(local.y);
    const swell =
      1 +
      this.bend.bellySwell * smoothstep(1.30, 0.65, local.y) * smoothstep(0.0, 0.25, local.y);
    return out
      .set(
        local.x * swell + this.bend.x * w,
        local.y * (1 - this.bend.squash * this.sinkWeight(local.y)),
        local.z * swell + this.bend.z * w,
      )
      .applyMatrix4(this.catRoot.matrixWorld);
  }

  /**
   * Pushes spine bend + rigid head rotation to the GPU CAT_BODY vertex shader (zero CPU loop,
   * zero computeVertexNormals, zero per-frame PCIe vertex upload!).
   */
  private deformCatBody(): void {
    this.furSystem.setBodyDeform(
      this.bend.x,
      this.bend.z,
      this.bend.squash,
      this.bend.bellySwell,
      this.headRot.pitch,
      this.headRot.yaw,
      this.headRot.roll,
    );
  }

  private placeHeadAndCollar(): void {
    const wHead = this.spineWeight(HEAD_CY);
    const sHead = this.sinkWeight(HEAD_CY);
    this.headMount.position.set(
      this.bend.x * wHead,
      HEAD_CY * (1 - this.bend.squash * sHead),
      this.bend.z * wHead,
    );
    // Scruff: keep the head more upright than the tilted body + tilt it up a touch (被拎起微仰头).
    const scruffPitch = this.headRot.pitch - 0.12 * this.scruffAmt;
    const scruffRoll = this.headRot.roll - this.scruffRoll * 0.55;
    this.headMount.rotation.set(scruffPitch, this.headRot.yaw, scruffRoll, 'YXZ');

    if (!this.collarGroup.visible) return;
    const y = this.collarY - 0.18 * clamp(this.headRot.pitch + 0.06, 0, 0.45);
    const s = this.radiusAtY(y) / Math.max(0.05, this.collarR);
    this.collarGroup.scale.set(s, 1, s);
    const w = this.spineWeight(y);
    const dw = (this.spineWeight(y + 0.01) - this.spineWeight(y - 0.01)) / 0.02;
    this.collarGroup.position.set(
      this.bend.x * w,
      y * (1 - this.bend.squash * this.sinkWeight(y)),
      this.bend.z * w,
    );
    const tx = clamp(Math.atan(this.bend.z * dw) * 0.45, -0.16, 0.16);
    const tz = clamp(-Math.atan(this.bend.x * dw) * 0.45, -0.16, 0.16);
    this.collarGroup.rotation.set(tx, 0, tz);
    this.bellGroup.rotation.set(-tx, 0, -tz);

    if (this.nameTag3d && this.nameTag3d.isCollarTagActive()) {
      const s3 = this.radiusAtY(y) / Math.max(0.05, this.collarR);
      this.nameTag3d.update({
        dt: 1 / 60,
        collarY: y,
        collarRadiusAtY: this.radiusAtY(y),
        spineWeight: w,
        spineSlope: dw,
        sinkWeight: this.sinkWeight(y),
        bendX: this.bend.x,
        bendZ: this.bend.z,
        squash: this.bend.squash,
        bellySwell: this.bend.bellySwell,
        bodyChubbiness: s3,
        sleepAmt: this.sleepAmt,
        scruffAmt: 0,
        scruffSwing: 0,
      });
    }
  }

  // ---- Public API ----

  public setLogicalSize(size: { w: number; h: number }): void {
    this.logicalSize = size;
  }

  public getPetScreenRect(): { left: number; top: number; width: number; height: number } {
    return { ...this.viewport };
  }

  /** Wait for imported assets, then capture while the WebGL drawing buffer is valid. */
  public async snapshot(skin: CatSkinConfig): Promise<string> {
    this.setCatSkin(skin); this.setIdleAutoEnabled(false);
    await this.glbReady;
    this.update(1 / 60); this.renderer.render(this.scene, this.camera);
    return this.canvas.toDataURL('image/png');
  }

  public resize(): void {
    const parent = this.canvas.parentElement;
    const w = Math.max(1, this.embedded ? parent?.clientWidth || 640 : window.innerWidth);
    const h = Math.max(1, this.embedded ? parent?.clientHeight || 420 : window.innerHeight);
    const stage = this.desktopStage?.geometry;
    if (!this.embedded && stage) {
      // Handover stage: fill the whole (widened) window and extend the original base-window
      // frustum to the right so the incoming cat has room to walk in. Use the host-reported
      // geometry size (not window.innerWidth) so it is correct even before the webview resizes.
      const sw = Math.max(1, stage.width);
      const sh = Math.max(1, stage.height);
      const box = { left: 0, top: 0, width: sw, height: sh };
      this.viewport = box;
      this.renderer.setSize(box.width, box.height, false);
      this.canvas.style.width = `${box.width}px`;
      this.canvas.style.height = `${box.height}px`;
      this.canvas.style.left = `${box.left}px`;
      this.canvas.style.top = `${box.top}px`;
      this.canvas.style.right = 'auto';
      this.canvas.style.bottom = 'auto';
      this.camera.aspect = stage.baseWidth / stage.baseHeight;
      this.camera.setViewOffset(stage.baseWidth, stage.baseHeight, 0, 0, sw, sh);
      this.camera.updateProjectionMatrix();
      this.lastCamKey = '';
      this.wakeRendering();
      return;
    }
    this.viewport = this.embedded
      ? { left: 0, top: 0, width: w, height: h }
      : petViewport(w, h, this.logicalSize.w, this.logicalSize.h, this.renderScale);
    const box = this.viewport;
    this.renderer.setSize(box.width, box.height, false);
    this.canvas.style.width = `${box.width}px`;
    this.canvas.style.height = `${box.height}px`;
    this.canvas.style.left = `${box.left}px`;
    this.canvas.style.top = `${box.top}px`;
    this.canvas.style.right = 'auto';
    this.canvas.style.bottom = 'auto';
    this.camera.clearViewOffset();
    this.camera.aspect = box.width / box.height;
    this.camera.updateProjectionMatrix();
    this.lastCamKey = '';
    this.wakeRendering();
  }

  public start(): void {
    if (this.previewOnly) return;
    if (this.rafId !== null || this.idleTimer !== null) return;
    this.lastFrameMs = performance.now();
    this.directRafPrevMs = 0;
    this.isIdlePacing = false;
    this.rafId = requestAnimationFrame(this.renderFrame);
  }

  public stop(): void {
    void this.desktopStage?.end();
    this.resetWakeReaction();
    this.releaseInputs();
    this.idleAct = null;
    this.rollPose = { lean: 0, twist: 0, tuck: 0, retreat: 0 };
    this.rollRecovery = null;
    this.rollRoot.quaternion.identity();
    this.rollRoot.position.set(0, 0, 0);
    this.propPhase = 'rest';
    this.placeProp();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.idleTimer !== null) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.isIdlePacing = false;
  }

  public setGameActive(active: boolean): void {
    this.gameActive = Boolean(active);
  }

  /** Gamepad mode: swap the keyboard+mouse for the Pro Controller and feed its stick/button state. */
  public setGamepadActive(active: boolean): void {
    this.desk.setGamepadActive(active);
    this.desk.setGamepadHome(this.homePos.x, this.homePos.z + 0.98);
    this.wakeRendering();
  }

  public onGamepadState(state: { lx: number; ly: number; rx: number; ry: number; lt: number; rt: number; buttons: number; active?: boolean }): void {
    if (!this.desk.isGamepadActive()) return;
    this.desk.setGamepadState(state);
    this.lastGamepadInput = this.elapsed;
    this.wakeRendering();
  }

  private readonly renderFrame = (nowMs: number): void => {
    const frameId = this.rafId;
    const workStart = performance.now();

    // Full-rate pacing: skip a frame only when it would land well before the target interval
    // (half-vsync early). This keeps 60 Hz displays at a solid 60 FPS instead of skipping every
    // other frame, while still capping high-Hz panels near 60/30 FPS without timer jitter.
    if (this.paceFull && this.nextRenderAt > 0 && nowMs + this.vsyncMs * 0.5 < this.nextRenderAt) {
      this.directRafPrevMs = nowMs;
      this.rafId = requestAnimationFrame(this.renderFrame);
      return;
    }

    // Auto-detect native display VSync period during the first few direct rAF frames
    if (this.directRafPrevMs > 0 && this.vsyncSamples < 8) {
      const gap = nowMs - this.directRafPrevMs;
      if (gap >= 3.2 && gap <= 25) {
        this.vsyncMs = this.vsyncSamples === 0 ? gap : Math.min(this.vsyncMs, gap);
        this.vsyncSamples += 1;
      }
    }

    const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000));
    this.lastFrameMs = nowMs;
    this.update(dt);

    // 老吴换班 film playback: poll the cast handover and render its actor layer.
    if (this.film) {
      const film = this.film;
      const previousFilmTime = film.player.currentTime;
      const state = film.player.poll(this.gameActive ? 30 : 50);
      const filmTime = film.player.currentTime;
      if (this.handoverInterrupted()) {
        this.cancelHandover();
      } else if (state === 'failed' || !this.matchesCastView()) {
        this.finishCastHandover(false);
      } else if (state === 'ended') {
        this.finishCastHandover(true);
      } else if (state === 'playing') {
        if (!film.visible) {
          this.resetSeatedRestPose();
          film.visible = true;
          this.setSeatedCatVisible(false);
          film.player.mesh.visible = true;
        }
        // Fire the recorded yowl once the incoming paw reaches the tail contact.
        if (!film.yowled && previousFilmTime >= castContact && filmTime >= HANDOVER_YOWL_CUE_SECONDS) {
          film.yowled = true;
          catAudio.playHandoverSquabble('cat', 'cat', 'short');
        }
        catAudio.setPurrIntensity(0);
        this.renderer.render(this.scene, this.camera);
        if (this.rafId !== frameId) return;
        this.rafId = requestAnimationFrame(this.renderFrame);
        return;
      }
    }

    // Edge-Peek: slide the cat body toward the bezel so only the head side stays in frame.
    const peekTarget = this.peekEdge === 'none' ? 0 : 1;
    this.peekAmount += (peekTarget - this.peekAmount) * Math.min(1, dt * 8);
    if (this.peekAmount > 0.005) {
      const dir = this.peekEdge === 'left' ? -1 : this.peekEdge === 'right' ? 1 : 0;
      this.catRoot.position.x = this.homePos.x + dir * 0.9 * this.peekAmount;
    } else {
      this.catRoot.position.x = this.homePos.x;
    }
    this.renderer.render(this.scene, this.camera);

    if (this.rafId !== frameId) return;

    const headsetSettling =
      Math.abs(this.sHeadset.v) > 0.02 ||
      Math.abs(this.sHeadset.x - (this.headsetOn ? 1 : 0)) > 0.01;

    // Sleep particles continue drawing at the idle rate.
    const busy =
      this.elapsed - this.lastInput < 3.0 ||
      this.elapsed - this.cursorActiveAt < 2.4 ||
      this.isCross ||
      this.idleAct !== null ||
      this.rollPose.tuck > 0 ||
      this.propPhase !== 'rest' ||
      this.propMoodT > 0 ||
      this.tailTap.synthetic ||
      this.petting ||
      this.elapsed < this.curiousUntil ||
      this.popups.length > 0 ||
      this.fxList.some((fx) => fx.kind !== 'z') ||
      (this.sleepAmt > 0.02 && this.sleepAmt < 0.98) ||
      headsetSettling ||
      Math.abs(this.sOrbitAz.v) > 0.05 ||
      Math.abs(this.sOrbitEl.v) > 0.05 ||
      // Interactive states must run at full frame rate or they visibly stutter.
      this.isDragging ||
      this.scruffAmt > 0.01 ||
      this.scruffUntil > this.elapsed ||
      this.dizzyAmt > 0.01 ||
      this.treatActive ||
      this.treatPhase !== 'idle' ||
      this.treatPopScale > 0.005 ||
      Math.abs(this.sScruff.v) > 0.02 ||
      Math.abs(this.sScruffSwing.v) > 0.02 ||
      Math.abs(this.sScruffPend.v) > 0.02 ||
      Math.abs(this.sScruffFlail.v) > 0.02 ||
      Math.abs(this.sPitch.v) > 0.05 ||
      Math.abs(this.sSquash.v) > 0.05;

    // Smart adaptive frame pacing:
    // - Busy: run every frame on rAF (vsync-aligned, no timer jitter). On high-Hz panels we
    //   skip intermediate frames with an accumulator so we cap at 60/30 FPS without stutter.
    // - Idle awake: ~18 FPS (55ms); Deep sleep: ~12 FPS (85ms) via setTimeout to save power.
    const targetMs = busy
      ? this.gameActive
        ? 33.33
        : 16.67
      : this.sleepAmt > 0.95
        ? 85
        : 55;

    if (busy) {
      this.paceFull = true;
      this.isIdlePacing = false;
      this.directRafPrevMs = nowMs;
      this.busyTargetMs = targetMs;
      // Advance the target by whole intervals from the last target (not from now), so skipped
      // frames stay phase-locked to vsync instead of drifting.
      this.nextRenderAt = this.nextRenderAt > 0 && nowMs >= this.nextRenderAt
        ? this.nextRenderAt + targetMs
        : nowMs + targetMs;
      this.rafId = requestAnimationFrame(this.renderFrame);
      return;
    }

    this.paceFull = false;
    this.nextRenderAt = 0;
    this.directRafPrevMs = 0;
    const workMs = performance.now() - workStart;
    const sleepMs = Math.max(4, Math.round(targetMs - workMs - this.vsyncMs * 0.35));

    this.rafId = null;
    this.isIdlePacing = !busy;
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null;
      this.isIdlePacing = false;
      this.rafId = requestAnimationFrame(this.renderFrame);
    }, sleepMs);
  };

  private glbActor?: GlbActor;
  private glbKey = '';
  private glbGeneration = 0;
  private glbReady: Promise<void> = Promise.resolve();
  private loadGlb(skin: CatSkinConfig): void {
    const profile = skin.modelProfile?.glb;
    const key = profile ? JSON.stringify([skin.id, skin.modelProfile?.adapters, profile]) : '';
    if (key === this.glbKey) return;
    this.glbKey = key; const generation = ++this.glbGeneration;
    this.glbActor?.dispose(); this.glbActor = undefined;
    this.rollRoot.visible = !profile;
    this.glbReady = profile ? GlbActor.load(skin).then(actor => {
      if (generation !== this.glbGeneration) { actor.dispose(); return; }
      this.glbActor = actor; this.scene.add(actor.motionRoot);
      this.wakeRendering();
    }) : Promise.resolve();
    void this.glbReady.catch(error => {
      if (generation !== this.glbGeneration) return;
      this.glbKey = ''; // Re-selecting the model retries a failed load.
      if (!this.previewOnly) window.dispatchEvent(new CustomEvent('diycat-model-error', { detail: String(error instanceof Error ? error.message : error) }));
    });
  }

  public setCatSkin(skin: CatSkinConfig): void {
    if (this.currentSkin && this.currentSkin.id !== skin.id) {
      this.resetWakeReaction();
      this.releaseInputs(); this.idleAct = null;
      // A cat swap must not leave a lingering pet state driving the purr loop.
      this.petting = false;
      this.petUntil = -100;
      catAudio.setPurrIntensity(0);
    }
    this.currentSkin = skin;
    this.loadGlb(skin);
    const p = resolveFurPalette3D(skin, this.renderStyle);
    this.currentPalette = p;
    this.furSystem.applyPalette(p, skin.spots || []);
    this.desk.setAccentColors(p.accent, p.accentRight);
    this.desk.setStyle(this.renderStyle);

    this.toeMat.color.set(p.toe);
    this.whiskerMat.color.set(p.whisker);
    this.whiskerMat.opacity = p.whiskerOpacity;
    this.lidArcMat.color.set(p.lid);
    this.squintMat.color.set(p.squintLine);
    this.tuckLineMat.color.set(p.isDarkFur ? '#b2b8c4' : '#7b6e64');
    this.tuckLineMat.opacity = p.isDarkFur ? 0.36 : 0.24;

    this.faceGroup.visible = Boolean(p.nose);
    if (p.nose) this.noseMat.color.set(p.nose);
    if (p.mouth) this.mouthMat.color.set(p.mouth);

    const lashCol = p.isDarkFur ? '#0b0c10' : p.lid;
    for (const e of this.eyes) {
      (e.mat.uniforms.uEyeTop.value as THREE.Color).set(p.eyeTop);
      (e.mat.uniforms.uEyeBottom.value as THREE.Color).set(p.eyeBottom);
      (e.mat.uniforms.uPupilCol.value as THREE.Color).set(p.pupil);
      (e.mat.uniforms.uLashCol.value as THREE.Color).set(lashCol);
      e.mat.uniforms.uIs3D.value = this.renderStyle === '3d' ? 1.0 : 0.0;
      e.mat.uniforms.uLimbalAmt.value = p.isDarkFur ? 0.22 : 0.56;
    }
    // Kick the loop out of idle pacing so the swap + landing pop animate at full rate.
    this.lastInput = this.elapsed;
    this.wakeRendering();
  }

  public setRenderStyle(style: RenderStyle3D): void {
    this.renderStyle = style;
    const is3d = style === '3d' ? 1 : 0;
    for (const m of this.headsetShaderMats) {
      m.uniforms.uIs3D.value = is3d;
    }
    if (this.currentSkin) {
      this.setCatSkin(this.currentSkin);
    }
  }

  public setCollar(id: CollarColorId): void {
    this.collarId = id;
    if (id === 'none') {
      this.collarGroup.visible = false;
    } else {
      this.collarGroup.visible = true;
      this.collarMat.color.set(COLLAR_COLORS[id]);
      this.placeHeadAndCollar();
    }
  }

  public setHeadphones(active: boolean): void {
    const next = Boolean(active);
    if (next !== this.headsetOn) {
      this.headsetOn = next;
      if (next) {
        this.sHeadset.kick(1.8);
      }
      this.wakeRendering();
    }
  }

  // ---- 老吴换班 (Siamese cast handover) ----
  public isHandoverActive(): boolean {
    return this.film !== null;
  }

  /** True while the window is widened for the cast handover stage (hit regions should freeze). */
  public isHandoverStageActive(): boolean {
    return this.desktopStage?.geometry != null;
  }

  /** Called when the native stage was cancelled out from under us (e.g. DPI change). */
  public onDesktopStageCancelled(id: number): void {
    if (this.desktopStage?.owns(id)) this.cancelHandover();
  }

  private handoverInterrupted(): boolean {
    return this.privacyMode || this.propPhase !== 'rest' || this.peekEdge !== 'none';
  }

  private matchesCastView(): boolean {
    return (
      this.renderStyle === '3d' &&
      Math.abs(this.orbitAzimuthTarget) < 2 &&
      Math.abs(this.orbitElevTarget - 24.5) < 2 &&
      Math.abs(this.sOrbitAz.x) < 2 &&
      Math.abs(this.sOrbitEl.x - 24.5) < 2
    );
  }

  private resetSeatedRestPose(): void {
    this.catRoot.position.copy(this.homePos);
    this.catRoot.rotation.set(0, 0, 0);
    this.catRoot.scale.setScalar(0.90);
    this.bend.x = 0;
    this.bend.z = 0;
    this.bend.squash = 0;
    this.bend.bellySwell = 0;
    this.headRot.pitch = -0.04;
    this.headRot.yaw = 0;
    this.headRot.roll = 0;
  }

  private setSeatedCatVisible(visible: boolean): void {
    const show = visible;
    this.catRoot.visible = show;
    this.tailLimb.fill.mesh.visible = show;
    for (const c of this.tailLimb.caps) c.visible = show;
    for (const arm of this.arms) {
      arm.limb.fill.mesh.visible = show;
      for (const c of arm.limb.caps) c.visible = show;
      arm.paw.visible = show;
    }
    if (!show) {
      this.angerSprite.visible = false;
      if (this.propHandle) {
        this.propHandle.group.visible = false;
        this.propHandle.shadow.visible = false;
      }
    } else if (this.propHandle) {
      // Restore the prop that the handover stage hid (it is not re-created on swap).
      this.propHandle.group.visible = true;
      this.propHandle.shadow.visible = true;
    }
  }

  /** The incoming pet approaches the resident's tail, then takes its place at the desk. */
  public transitionToSkin(nextSkin: CatSkinConfig, prevSkinOverride?: CatSkinConfig): void {
    const prevSkin = prevSkinOverride ?? this.film?.nextSkin ?? this.currentSkin;
    if (this.film) this.cancelHandover();
    if (
      prevSkin &&
      isCastSkin(prevSkin) &&
      isCastSkin(nextSkin) &&
      prevSkin.id !== nextSkin.id &&
      this.matchesCastView() &&
      !this.handoverInterrupted()
    ) {
      if (this.currentSkin?.id !== prevSkin.id) this.setCatSkin(prevSkin);
      const pixelsPerWorldUnit = () =>
        (this.canvas.height * this.camera.projectionMatrix.elements[5]) /
        (2 * this.camera.position.distanceTo(this.camAnchor));
      const stage = this.desktopStage;
      const player = new CastHandover(
        this.camAnchor,
        prevSkin.id as CastId,
        nextSkin.id as CastId,
        pixelsPerWorldUnit,
        stage
          ? async (film) => {
              const expanded = await stage.begin();
              if (this.film?.player !== film) return false;
              const g = stage.geometry;
              return expanded && g !== null && g.width > g.baseWidth + 80 ? true : 'narrow';
            }
          : undefined,
        () => ({ collar: this.collarId, headphones: this.headsetOn }),
      );
      if (player.state !== 'failed') {
        this.film = { player, previous: prevSkin, nextSkin, visible: false, yowled: false };
        this.scene.add(player.mesh);
        this.asleep = false;
        this.idleAct = null;
        this.lastInput = this.elapsed;
        catAudio.prewarmHandoverYowl();
        this.wakeRendering();
        return;
      }
    }
    this.setCatSkin(nextSkin);
    // Non-cast swaps (e.g. milk cat / Naiwa) have no handover art, but still give a small
    // landing pop so the switch is visibly acknowledged.
    if (prevSkin && prevSkin.id !== nextSkin.id) this.sSquash.kick(1.6);
  }

  public cancelHandover(): void {
    this.finishCastHandover(false);
  }

  private finishCastHandover(completed: boolean): void {
    if (!this.film) return;
    const { nextSkin } = this.film;
    this.releaseCastHandover(completed);
    this.setCatSkin(nextSkin);
    this.resetSeatedRestPose();
    if (completed) this.lastMouse = -Infinity;
    this.lastInput = this.elapsed;
  }

  private releaseCastHandover(allowYowlTail = false): void {
    const film = this.film;
    if (!film) return;
    this.film = null;
    film.player.dispose();
    void this.desktopStage?.end();
    if (film.yowled && !allowYowlTail) catAudio.stopHandoverYowl();
    this.setSeatedCatVisible(true);
  }

  public setKeyboardConfig(layout: KeyboardLayoutId, orient: KeyboardOrientation): void {
    if (layout === this.desk.getLayoutId() && orient === this.desk.getOrientation()) return;
    this.releaseInputs();
    this.desk.rebuildBoard(layout, orient);
    this.propPhase = 'rest';
    this.placeProp();
    this.paws.L.keyId = null;
    this.paws.R.keyId = null;
    this.tailTap.keyId = null;
  }

  public setMouseOrientation(mode: MouseOrientation): void {
    this.desk.setMouseOrientation(mode);
  }

  public setTailKeyConfig(mode: TailKeyMode, keyIds: readonly string[]): void {
    this.tailKeyMode =
      mode === 'custom' || mode === 'edge' || mode === 'off' ? mode : 'smart';
    this.tailKeyIdSet = new Set(
      (Array.isArray(keyIds) ? keyIds : []).map((id) => String(id).trim().toLowerCase()).filter(Boolean),
    );
    if (this.tailKeyMode === 'off') {
      this.finishTailStrike();
      this.tailTap.down = false;
      this.tailTap.keyId = null;
    }
  }

  public setRenderScale(scale: number): void {
    this.renderScale = clamp(scale, 0.2, 1.5);
    this.resize();
  }

  public setIdleAutoEnabled(enabled: boolean): void {
    if (this.idleAutoEnabled === enabled) return;
    this.idleAutoEnabled = enabled;
    if (!enabled) this.idleAct = null;
  }

  public setMoodTrackingEnabled(enabled: boolean): void {
    this.moodTrackingEnabled = enabled;
    if (!enabled) {
      this.typingReactions.reset();
      this.annoy = 0;
      this.isCross = false;
      this.finishTailStrike();
    }
  }

  /** How many seconds of silence before a random idle fidget fires. */
  public setIdleDelaySec(sec: number): void {
    if (!Number.isFinite(sec)) return;
    this.idleDelaySec = clamp(sec, 2, 120);
    this.wakeRendering();
  }

  /** RGB lighting on the 3D keycaps (same config the 2D deck uses). */
  public setLightConfig(cfg: KeyboardLightConfig): void {
    this.desk.setLightConfig(cfg);
    this.wakeRendering();
  }

  /** Keycap designer colours, mapped from the 2D override records to cap tops. */
  public setKeycapOverrides(map: Record<string, KeycapOverride>): void {
    this.desk.setKeycapOverrides(map);
    this.wakeRendering();
  }

  public setDeskSkin(skin: DeskSkinConfig): void {
    this.desk.setDeskSkin(skin); this.wakeRendering();
  }

  /** Mirrors the 2D prop config so both render modes show the same drink. */
  public setPropConfig(cfg: PropConfig): void {
    this.propEnabled = Boolean(cfg.enabled);
    this.propAutoSip = Boolean(cfg.autoSip);
    if (cfg.sipIntervalMin !== this.propSipMin || cfg.sipIntervalMax !== this.propSipMax) {
      this.propSipMin = cfg.sipIntervalMin;
      this.propSipMax = cfg.sipIntervalMax;
      this.resetSipTimer();
    }
    const side = cfg.side === 'left' ? 'left' : 'right';
    const kindChanged = cfg.kind !== this.propKind;
    const sideChanged = side !== this.propSide;
    this.propSide = side;
    this.propKind = cfg.kind;
    // Treat is a dedicated 3D lick system; keep a Churu tube resting on the desk to click.
    if (this.propKind === 'treat') {
      this.clearProp();
      this.buildTreatProp();
      this.applyTreatFlavorMaterials();
      this.placeTreatOnDesk();
      this.wakeRendering();
      return;
    }
    // Leaving treat for another prop/kind: stop feeding and hide the Churu tube.
    if (this.treatBuilt && !this.treatActive) this.treatGroup.visible = false;
    if (this.treatActive) this.stopTreatMode();
    if (!this.propEnabled) {
      this.clearProp();
      return;
    }
    if (!this.propHandle || kindChanged) {
      this.rebuildProp();
    } else if (sideChanged || this.propPhase === 'rest') {
      this.propPhase = 'rest';
      this.placeProp();
    }
    this.wakeRendering();
  }

  /**
   * Cat/desk/prop regions are pet-local; only petBox/menuBox are window-normalized.
   *
   * The 2D desk layout does not describe the 3D framing, so reusing it left the
   * whole 3D model marked as "click-through" and nothing was clickable. The 3D
   * scene occupies a fixed bottom-right viewport even while the menu expands
   * the window. Only petBox is converted into full-window coordinates.
   */
  public getHitRegions(): {
    cat: { cx: number; cy: number; rx: number; ry: number };
    desk: { cx: number; cy: number; rx: number; ry: number };
    prop: { cx: number; cy: number; rx: number; ry: number } | null;
    petBox: { cx: number; cy: number; rx: number; ry: number };
    menuBox?: { cx: number; cy: number; rx: number; ry: number } | null;
    updateBox?: { cx: number; cy: number; rx: number; ry: number } | null;
  } {
    const catRegion = (this.glbActor && modelHitArea(this.glbActor.root, this.camera, this.viewport.width, this.viewport.height)) || { cx: 0.5, cy: 0.44, rx: 0.30, ry: 0.36 };
    // Edge-Peek slides the body off-bezel; the fixed centre cat region would then miss the
    // visible peeking head, so the pet becomes unclickable/un-draggable (stuck at the edge).
    // While peeking, widen the cat region to the whole pet box so it can always be grabbed.
    const cat = this.peekAmount > 0.01
      ? { cx: 0.5, cy: 0.5, rx: 0.5, ry: 0.5 }
      : catRegion;
    return {
      petBox: this.windowRegion(0.5, 0.5, 0.5, 0.5),
      cat,
      desk: { cx: 0.5, cy: 0.78, rx: 0.40, ry: 0.20 },
      prop: this.propEnabled && (!this.currentSkin?.modelProfile?.glb || this.glbActor?.supportsContacts) ? this.propScreenRegion() : null,
      menuBox: null,
    };
  }

  private windowRegion(cx: number, cy: number, rx: number, ry: number) {
    const box = this.viewport;
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    return { cx: (box.left + cx * box.width) / w, cy: (box.top + cy * box.height) / h,
      rx: rx * box.width / w, ry: ry * box.height / h };
  }

  private propScreenRegion() {
    if (!this.propHandle) return null;
    return modelHitArea(this.propHandle.group, this.camera, this.viewport.width, this.viewport.height);
  }

  /** Clicking the cup refills it, or drinks from it if it still has liquid. */
  public clickProp(): 'refilled' | 'sipped' | 'busy' {
    if (this.currentSkin?.modelProfile?.glb && !this.glbActor?.supportsContacts) return 'busy';
    if (this.propKind === 'treat') {
      if (this.treatActive || this.privacyMode || this.sleepReaction.visible(this.elapsed) || this.rollPose.tuck > 0) return 'busy';
      this.startTreatMode();
      return 'sipped';
    }
    if (!this.propHandle || this.privacyMode || this.sleepReaction.visible(this.elapsed) || this.rollPose.tuck > 0 || this.idleAct?.kind === 'roll') return 'busy';
    if (this.propPhase !== 'rest') return 'busy';
    this.wake();
    this.finishTailStrike();
    this.isCross = false;
    this.annoy = 0;
    if (this.propLevel <= 0.02) {
      this.propLevel = 1;
      return 'refilled';
    }
    // The cup takes this paw immediately; do not leave an invisible key strike running.
    const paw = this.propSide === 'left' ? this.paws.L : this.paws.R;
    const previousKey = paw.keyId;
    paw.keyId = null;
    paw.down = false;
    paw.heavy = false;
    if (previousKey) this.syncKeyContact(previousKey);
    this.propPhase = 'reach';
    this.propPhaseT = 0;
    this.resetSipTimer();
    this.wakeRendering();
    return 'sipped';
  }

  /**
   * True when the click landed on the drink cup. Uses the same camera the frame
   * was rendered with, so it stays accurate at any window size or pet scale.
   */
  public hitTestProp(clientX: number, clientY: number): boolean {
    if (this.propKind === 'treat') {
      if (!this.treatBuilt || !this.treatGroup.visible || this.treatActive) return false;
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return false;
      const area = modelHitArea(this.treatGroup, this.camera, this.viewport.width, this.viewport.height);
      if (!area) return false;
      const x = (clientX - rect.left) / rect.width;
      const y = (clientY - rect.top) / rect.height;
      return Math.abs(x - area.cx) <= area.rx && Math.abs(y - area.cy) <= area.ry;
    }
    if (!this.propHandle || !this.propEnabled) return false;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const area = this.propScreenRegion();
    if (!area) return false;
    const x = (clientX - rect.left) / rect.width;
    const y = (clientY - rect.top) / rect.height;
    return Math.abs(x - area.cx) <= area.rx && Math.abs(y - area.cy) <= area.ry;
  }

  private clearProp(): void {
    if (this.propHandle) {
      this.scene.remove(this.propHandle.group, this.propHandle.shadow);
      this.propHandle.dispose();
      this.propHandle = null;
    }
    this.propPhase = 'rest';
    this.propLift = 0;
    this.propMoodT = 0;
    this.propMood = null;
  }

  private rebuildProp(): void {
    this.clearProp();
    this.propHandle = createProp3D(this.propKind);
    this.scene.add(this.propHandle.group, this.propHandle.shadow);
    this.resetSipTimer();
    this.propLevel = 1;
    this.propPhase = 'rest';
    this.propPhaseT = 0;
    this.placeProp();
  }

  private resetSipTimer(): void {
    this.propNextSipIn = mix(this.propSipMin, this.propSipMax, Math.random());
  }

  private placeProp(): void {
    if (!this.propHandle) return;
    this.getPropHome(this.propHandle.group.position);
    this.propHandle.group.rotation.set(0, this.propSide === 'left' ? 0.30 : -0.30, 0);
    this.propHandle.update(this.propLevel);
  }

  // ---- Churu treat (喂猫条) ----
  private getTreatPouchTexture(flavor: TreatFlavor): THREE.CanvasTexture {
    let tex = this.treatPouchTexCache.get(flavor);
    if (!tex) {
      tex = buildTreatPouchTexture(flavor);
      this.treatPouchTexCache.set(flavor, tex);
    }
    return tex;
  }

  private getTreatPureeTexture(flavor: TreatFlavor): THREE.CanvasTexture {
    let tex = this.treatPureeTexCache.get(flavor);
    if (!tex) {
      tex = buildTreatPureeTexture(flavor);
      this.treatPureeTexCache.set(flavor, tex);
    }
    return tex;
  }

  private buildTreatProp(): void {
    if (this.treatBuilt) return;
    this.treatBuilt = true;
    const spec = TREAT_FLAVORS[this.treatFlavor];
    const pouchTex = this.getTreatPouchTexture(this.treatFlavor);
    const pureeTex = this.getTreatPureeTexture(this.treatFlavor);
    const crimpTex = buildTreatCrimpTexture();

    this.treatBodyMat = createTexturedTreatMaterial(pouchTex, 0.22, 0.16, spec.pouchBase, 34.0);
    this.treatPureeMat = createTexturedTreatMaterial(pureeTex, 0.30, 0.18, spec.pureeHighlight, 22.0);
    const foilMat = createHeadsetMaterial('#d5dce5', 0.44, 0.22, '#f5f8fc');
    const foilInnerMat = createHeadsetMaterial('#695446', 0.08, 0.05, '#8a705d');
    const crimpMat = createTexturedTreatMaterial(crimpTex, 0.48, 0.24, '#eef3f9', 26.0);
    this.headsetShaderMats.push(this.treatBodyMat, this.treatPureeMat, foilMat, foilInnerMat, crimpMat);

    const pureePartA = new THREE.SphereGeometry(0.048, 18, 14);
    pureePartA.scale(1.26, 0.88, 0.88);
    const pureePartB = new THREE.SphereGeometry(0.036, 16, 12);
    pureePartB.scale(1.12, 0.96, 0.92);
    pureePartB.translate(0.024, 0.010, 0.008);
    const mergedPureeGeo = mergeStaticGeometries([{ geo: pureePartA }, { geo: pureePartB }]);
    pureePartA.dispose();
    pureePartB.dispose();
    this.treatPureeMesh = new THREE.Mesh(mergedPureeGeo, this.treatPureeMat);
    this.treatPureeMesh.position.set(-0.014, 0, 0);
    this.treatPureeMesh.renderOrder = 32;

    const nozzleGeo = new THREE.CylinderGeometry(0.068, 0.042, 0.072, 20);
    nozzleGeo.rotateZ(-Math.PI / 2);
    nozzleGeo.scale(1.0, 1.0, 0.46);
    this.treatNozzleMesh = new THREE.Mesh(nozzleGeo, foilMat);
    this.treatNozzleMesh.position.set(0.042, 0, 0);
    this.treatNozzleMesh.renderOrder = 31;

    const cavityGeo = new THREE.CircleGeometry(0.036, 14);
    cavityGeo.rotateY(-Math.PI / 2);
    cavityGeo.scale(1.0, 1.0, 0.48);
    const cavityMesh = new THREE.Mesh(cavityGeo, foilInnerMat);
    cavityMesh.position.set(0.005, 0, 0);
    cavityMesh.renderOrder = 31;

    const bodyGeo = new THREE.CylinderGeometry(0.088, 0.070, 1.0, 24);
    bodyGeo.rotateY(Math.PI);
    bodyGeo.rotateZ(-Math.PI / 2);
    bodyGeo.translate(0.5, 0, 0);
    bodyGeo.scale(1.0, 1.0, 0.44);
    this.treatBodyMesh = new THREE.Mesh(bodyGeo, this.treatBodyMat);
    this.treatBodyMesh.position.set(0.076, 0, 0);
    this.treatBodyMesh.renderOrder = 30;

    const rolledGeo = new THREE.CylinderGeometry(0.028, 0.028, 0.195, 16);
    this.treatRolledMesh = new THREE.Mesh(rolledGeo, crimpMat);
    this.treatRolledMesh.position.set(0.68, 0, 0);
    this.treatRolledMesh.renderOrder = 31;

    this.treatGroup.add(
      this.treatPureeMesh,
      cavityMesh,
      this.treatNozzleMesh,
      this.treatBodyMesh,
      this.treatRolledMesh,
    );
    this.treatGroup.visible = false;
    this.scene.add(this.treatGroup);
  }

  /** Rest the Churu tube on the desk next to the keyboard when idle (clickable to feed). */
  private placeTreatOnDesk(): void {
    if (!this.treatBuilt || this.treatActive) return;
    const home = this.getPropHome(this.tmpV1);
    this.treatGroup.position.copy(home);
    this.treatGroup.position.y = 0.06;
    this.treatGroup.quaternion.setFromUnitVectors(this.treatXAxis, new THREE.Vector3(-0.82, 0.16, 0.5).normalize());
    this.treatGroup.scale.setScalar(0.9);
    this.treatGroup.visible = this.propEnabled && this.propKind === 'treat';
    if (this.treatBodyMesh) {
      this.treatBodyMesh.scale.set(0.76, 1, 1);
      this.treatRolledMesh.position.x = 0.076 + 0.76 + 0.014;
      this.treatPureeMesh.visible = true;
      this.treatPureeMesh.scale.setScalar(0.82);
    }
  }

  private applyTreatFlavorMaterials(): void {
    if (!this.treatBuilt) return;
    const spec = TREAT_FLAVORS[this.treatFlavor];
    this.treatBodyMat.uniforms.uMap.value = this.getTreatPouchTexture(this.treatFlavor);
    (this.treatBodyMat.uniforms.uRim.value as THREE.Color).set(spec.pouchBase);
    this.treatPureeMat.uniforms.uMap.value = this.getTreatPureeTexture(this.treatFlavor);
    (this.treatPureeMat.uniforms.uRim.value as THREE.Color).set(spec.pureeHighlight);
  }

  private computeTreatMouthWorld(): void {
    this.headMount.updateMatrixWorld(false);
    const mz = this.surfaceZ(0, -0.105) + 0.06;
    this.treatMouthWorld.set(0, -0.105, mz).applyMatrix4(this.headMount.matrixWorld);
  }

  public startTreatMode(flavor?: TreatFlavor): void {
    if (this.currentSkin?.id === 'dafeiyu') return;
    if (this.isHandoverActive()) this.cancelHandover();
    this.buildTreatProp();
    if (flavor) {
      this.treatFlavor = flavor;
      this.applyTreatFlavorMaterials();
    }
    this.wake();
    this.isCross = false;
    this.annoy = 0;
    this.idleAct = null;
    this.treatActive = true;
    this.treatAmount = 1.0;
    this.treatPhase = 'tracking';
    this.treatNearTime = 0;
    this.treatSwatUntil = -100;
    this.treatAfterglowUntil = -100;
    this.treatLastLickCycle = Math.floor(this.treatLickPhase / (Math.PI * 2));
    this.treatNextHeartAt = this.elapsed + 0.25;
    this.treatAutoStartAt = this.elapsed;
    this.computeTreatMouthWorld();
    this.treatGoalPos.set(
      this.treatMouthWorld.x + 0.72,
      this.treatMouthWorld.y + 0.14,
      this.treatMouthWorld.z + 0.28,
    );
    if (this.treatPopScale < 0.05) this.treatPos.copy(this.treatGoalPos);
    this.wakeRendering();
    this.emitTreatStatus(true);
  }

  public stopTreatMode(): void {
    const wasActive = this.treatActive || this.treatPhase !== 'idle';
    this.treatActive = false;
    this.treatSqueezing = false;
    this.treatPhase = 'idle';
    this.treatNearTime = 0;
    this.treatSwatUntil = -100;
    this.treatAfterglowUntil = -100;
    if (wasActive) {
      this.wakeRendering();
      this.emitTreatStatus(true);
    }
  }

  public setTreatFlavor(flavor: TreatFlavor): void {
    this.treatFlavor = flavor;
    this.applyTreatFlavorMaterials();
    this.emitTreatStatus(true);
  }

  public getTreatStatus(): TreatStatusSnapshot {
    return {
      active: this.treatActive,
      phase: this.treatPhase,
      amount: this.treatAmount,
      flavor: this.treatFlavor,
      fedCount: this.treatFedCount,
      autoDemo: false,
    };
  }

  private emitTreatStatus(force = false): void {
    const now = performance.now();
    if (!force && now - this.treatLastEmitMs < 90) return;
    this.treatLastEmitMs = now;
    this.onTreatUpdate?.(this.getTreatStatus());
  }

  private updateTreatState3D(dt: number, t: number): void {
    if (!this.treatActive) {
      this.treatPopScale += (0 - this.treatPopScale) * approach(14, dt);
      if (this.treatPopScale < 0.005) this.treatPopScale = 0;
      this.treatLickAmt += (0 - this.treatLickAmt) * approach(14, dt);
      this.treatHugAmt += (0 - this.treatHugAmt) * approach(12, dt);
      this.treatBlissAmt += (0 - this.treatBlissAmt) * approach(9, dt);
      this.treatImpatientAmt += (0 - this.treatImpatientAmt) * approach(12, dt);
      if (this.treatPopScale <= 0.005) this.treatGroup.visible = false;
      return;
    }
    if (this.privacyMode || this.peekEdge !== 'none') {
      this.stopTreatMode();
      return;
    }
    this.lastInput = t;
    this.computeTreatMouthWorld();
    const feedZ = this.treatMouthWorld.z + 0.16;
    const mouthTargetY = this.treatMouthWorld.y + 0.052;

    // 1) Resolve desired 3D treat tip position (live user pointer or a gentle auto wave).
    const squeezingNow = this.treatSqueezing;
    if (this.treatHasPointerLike()) {
      // Auto: wave, glide to mouth, then hold & squeeze.
      const autoSec = this.elapsed - this.treatAutoStartAt;
      if (this.treatPhase === 'afterglow') {
        // hold still
      } else if (autoSec < 0.85) {
        const u = autoSec / 0.85;
        this.treatGoalPos.set(
          this.treatMouthWorld.x + (0.68 + Math.sin(u * Math.PI * 2) * 0.16),
          mouthTargetY + 0.08 + Math.cos(u * Math.PI * 2) * 0.12,
          feedZ + 0.05,
        );
      } else if (autoSec < 1.25) {
        const u = smoothstep(0.85, 1.25, autoSec);
        this.treatGoalPos.set(
          mix(this.treatMouthWorld.x + 0.68, this.treatMouthWorld.x + 0.01, u),
          mix(mouthTargetY + 0.20, mouthTargetY, u),
          mix(feedZ + 0.05, feedZ, u),
        );
      } else {
        const sway = Math.sin(this.treatLickPhase * 0.25) * 0.016;
        this.treatGoalPos.set(this.treatMouthWorld.x + 0.01 + sway, mouthTargetY, feedZ);
        this.treatSqueezing = true;
      }
    }

    // 2) Phase transitions (afterglow > licking > impatient > approach > tracking)
    const prevPhase = this.treatPhase;
    const distToMouth = Math.hypot(this.treatGoalPos.x - this.treatMouthWorld.x, this.treatGoalPos.y - mouthTargetY);
    const nearMouth = distToMouth < 0.62;

    if (this.treatPhase === 'afterglow') {
      if (t >= this.treatAfterglowUntil) {
        this.stopTreatMode();
        return;
      }
    } else if (nearMouth && squeezingNow && this.treatAmount > 0.001) {
      this.treatPhase = 'licking';
      this.treatNearTime = 0;
      this.treatSwatUntil = -100;
      this.treatGoalPos.x = mix(this.treatGoalPos.x, this.treatMouthWorld.x + 0.01, 0.72);
      this.treatGoalPos.y = mix(this.treatGoalPos.y, mouthTargetY, 0.76);
      this.treatGoalPos.z = feedZ;
      this.treatAmount = Math.max(0, this.treatAmount - dt * 0.235);
      this.treatLickPhase = (this.treatLickPhase + dt * 15.8) % (Math.PI * 200);
      const lickCycle = Math.floor(this.treatLickPhase / (Math.PI * 2));
      if (lickCycle !== this.treatLastLickCycle) {
        this.treatLastLickCycle = lickCycle;
        catAudio.playTreatLick();
        this.sSquash.kick(0.14);
      }
      if (t >= this.treatNextHeartAt) {
        this.treatNextHeartAt = t + 0.36 + Math.random() * 0.20;
        const side = Math.random() < 0.5 ? -1 : 1;
        const hPos = new THREE.Vector3(
          this.treatMouthWorld.x + side * (0.34 + Math.random() * 0.16),
          this.treatMouthWorld.y + 0.18 + Math.random() * 0.12,
          this.treatMouthWorld.z + 0.14,
        );
        this.spawnFx('heart', hPos, new THREE.Vector3(side * 0.10, 0.46, 0.02), 0.22, 1.35);
      }
      if (this.treatAmount <= 0.001) {
        this.treatAmount = 0;
        this.treatPhase = 'afterglow';
        this.treatAfterglowUntil = t + 2.55;
        this.treatFedCount += 1;
        catAudio.playTreatFinish();
        this.sSquash.kick(-0.36);
        for (const side of [-1, 0, 1] as const) {
          this.spawnFx(
            side === 0 ? 'spark' : 'heart',
            new THREE.Vector3(
              this.treatMouthWorld.x + side * 0.34,
              this.treatMouthWorld.y + 0.24 + (side === 0 ? 0.14 : 0),
              this.treatMouthWorld.z + 0.16,
            ),
            new THREE.Vector3(side * 0.24, 0.54, 0.05),
            side === 0 ? 0.26 : 0.24,
            1.45,
          );
        }
        this.emitTreatStatus(true);
      }
    } else if (nearMouth) {
      this.treatNearTime += dt;
      if (this.treatNearTime > 3.0 && t > this.treatSwatUntil + 1.4) {
        this.treatSwatUntil = t + 0.95;
        this.treatSwatSide = this.treatGoalPos.x < this.treatMouthWorld.x ? -1 : 1;
        this.treatNearTime = 1.2;
        catAudio.playTreatSwat();
        this.sSquash.kick(0.28);
      }
      this.treatPhase = t < this.treatSwatUntil ? 'impatient' : 'approach';
    } else {
      this.treatNearTime = Math.max(0, this.treatNearTime - dt * 1.4);
      this.treatPhase = t < this.treatSwatUntil ? 'impatient' : 'tracking';
    }

    // 3) Smooth phase-accumulated oscillators
    if (this.treatPhase === 'afterglow') {
      this.treatLickPhase = (this.treatLickPhase + dt * 7.8) % (Math.PI * 200);
    }

    // 4) Spring-like envelopes
    const isLicking = this.treatPhase === 'licking';
    const isAfterglow = this.treatPhase === 'afterglow';
    const isImpatient = this.treatPhase === 'impatient';
    this.treatLickAmt += ((isLicking ? 1 : 0) - this.treatLickAmt) * approach(isLicking ? 18 : 12, dt);
    this.treatHugAmt += ((isLicking ? 1 : 0) - this.treatHugAmt) * approach(isLicking ? 14 : 10, dt);
    this.treatBlissAmt += ((isLicking || isAfterglow ? 1 : 0) - this.treatBlissAmt) * approach(12, dt);
    this.treatImpatientAmt += ((isImpatient ? 1 : 0) - this.treatImpatientAmt) * approach(16, dt);
    const wantPop = isAfterglow ? 0 : 1;
    this.treatPopScale += (wantPop - this.treatPopScale) * approach(wantPop ? 18 : 14, dt);

    this.treatPos.lerp(this.treatGoalPos, approach(isLicking ? 24 : 20, dt));
    if (isImpatient) {
      const swatWave = Math.sin(clamp((this.treatSwatUntil - t) / 0.95, 0, 1) * Math.PI);
      this.treatPos.x += this.treatSwatSide * swatWave * 0.04;
    }

    const sideSign = this.treatPos.x < this.treatMouthWorld.x - 0.14 ? -1 : 1;
    this.treatDirVec.set(sideSign * 0.80, -0.50, 0.32).normalize();
    const perpX = -this.treatDirVec.y * sideSign;
    const perpY = this.treatDirVec.x * sideSign;
    const lickPulse = Math.sin(this.treatLickPhase) * 0.014;
    const nearAlong = 0.24;
    const farAlong = 0.36;
    if (sideSign > 0) {
      this.treatGripL.set(
        this.treatPos.x + this.treatDirVec.x * nearAlong - perpX * 0.105 - 0.015,
        this.treatPos.y + this.treatDirVec.y * nearAlong - perpY * 0.105 + 0.02 + lickPulse,
        this.treatPos.z + this.treatDirVec.z * nearAlong + 0.075,
      );
      this.treatGripR.set(
        this.treatPos.x + this.treatDirVec.x * farAlong + perpX * 0.135 + 0.02,
        this.treatPos.y + this.treatDirVec.y * farAlong + perpY * 0.135 - lickPulse,
        this.treatPos.z + this.treatDirVec.z * farAlong + 0.075,
      );
    } else {
      this.treatGripL.set(
        this.treatPos.x + this.treatDirVec.x * farAlong - perpX * 0.135 - 0.02,
        this.treatPos.y + this.treatDirVec.y * farAlong - perpY * 0.135 + lickPulse,
        this.treatPos.z + this.treatDirVec.z * farAlong + 0.075,
      );
      this.treatGripR.set(
        this.treatPos.x + this.treatDirVec.x * nearAlong + perpX * 0.105 + 0.015,
        this.treatPos.y + this.treatDirVec.y * nearAlong + perpY * 0.105 + 0.02 - lickPulse,
        this.treatPos.z + this.treatDirVec.z * nearAlong + 0.075,
      );
    }

    if (prevPhase !== this.treatPhase || isLicking) this.emitTreatStatus(prevPhase !== this.treatPhase);
  }

  // treat 在本地总是自动表演（无用户指针拖动）：用一个起点时间驱动自动波浪→舔食。
  private treatAutoStartAt = 0;
  private treatHasPointerLike(): boolean {
    return true;
  }

  private syncTreatPropTransform(): void {
    if (this.treatPopScale <= 0.008) {
      this.treatGroup.visible = false;
      return;
    }
    this.treatGroup.visible = true;
    this.treatGroup.position.copy(this.treatPos);
    const q = new THREE.Quaternion().setFromUnitVectors(this.treatXAxis, this.treatDirVec);
    this.treatGroup.quaternion.copy(q);
    this.treatGroup.scale.setScalar(this.treatPopScale);
    const rem = clamp(this.treatAmount, 0.12, 1.0);
    const bodyLen = 0.24 + rem * 0.52;
    this.treatBodyMesh.scale.set(bodyLen, 1.0, 1.0);
    this.treatRolledMesh.position.x = 0.076 + bodyLen + 0.014;
    const rollThick = 1.0 + (1 - rem) * 0.62;
    this.treatRolledMesh.scale.set(rollThick, 1.0, rollThick);
    const isLicking = this.treatPhase === 'licking';
    const lickBite = isLicking ? 0.5 + 0.5 * Math.sin(this.treatLickPhase) : 0;
    const pureeS = this.treatAmount > 0.01
      ? (isLicking ? 1.08 + 0.24 * (1 - lickBite) : this.treatSqueezing ? 1.18 : 0.82)
      : 0.01;
    this.treatPureeMesh.scale.setScalar(pureeS);
    this.treatPureeMesh.visible = this.treatAmount > 0.01;
  }

  private getPropHome(out: THREE.Vector3): THREE.Vector3 {
    const halfW = this.desk.getBoardWidth() / 2;
    const left = this.propSide === 'left';
    // Keep a left-hand cup ahead of the mouse, outside its travel and button area.
    return out.set(0.24 + (left ? -1 : 1) * (halfW + 0.19), 0, left ? 1.60 : 1.18);
  }

  private readonly propPhaseDur = { reach: 0.42, lift: 0.40, sip: 0.8, return: 0.36 };

  private returnProp(): void {
    if (!this.propHandle || this.propPhase === 'rest' || this.propPhase === 'return') return;
    this.propReturnFrom.copy(this.propHandle.group.position);
    this.propReturnRotation.copy(this.propHandle.group.quaternion);
    this.propPhase = 'return';
    this.propPhaseT = 0;
  }

  /** Advance ownership first; place the rigid cup after the head has moved. */
  private updateProp(dt: number): void {
    this.propMoodT = Math.max(0, this.propMoodT - dt);
    if (!this.propHandle) return;
    if (this.propPhase === 'rest') {
      const idle = this.elapsed - this.lastInput;
      if (this.propAutoSip && !this.privacyMode && !this.petting && !this.isCross && idle > this.idleDelaySec) {
        // Let the interval elapse even during a nap, then wake for a drink.
        this.propNextSipIn = Math.max(0, this.propNextSipIn - dt);
        if (this.propNextSipIn === 0 && this.propLevel > 0.02 && !this.idleAct) this.clickProp();
      }
      return;
    }
    this.propPhaseT += dt;
    if (this.propPhaseT < this.propPhaseDur[this.propPhase]) return;
    this.propPhaseT = 0;
    if (this.propPhase === 'reach') this.propPhase = 'lift';
    else if (this.propPhase === 'lift') this.propPhase = 'sip';
    else if (this.propPhase === 'sip') {
      this.propLevel = Math.max(0, this.propLevel - 0.1);
      this.propMood = this.propKind;
      this.propMoodT = PROP_REACTION_DURATION + this.propPhaseDur.return;
      this.returnProp();
    } else {
      this.propPhase = 'rest';
      this.resetSipTimer();
    }
  }

  private positionProp(): void {
    const handle = this.propHandle;
    if (!handle) return;
    const cup = handle.group;
    const home = this.getPropHome(this.propHome);
    const liveNaiwa = !!this.glbActor?.supportsContacts;
    // Naiwa has a forward belly and a short muzzle. Turn the grip toward the
    // owning hand and bring the bottom forward so neither cup nor wrist hides in it.
    const yaw = (this.propSide === 'left' ? 1 : -1) * (liveNaiwa ? Math.PI / 2 : 0.30);
    this.propRestRotation.setFromEuler(new THREE.Euler(0, yaw, 0));
    const tilt = liveNaiwa ? (this.propKind === 'boba' ? .55 : .85)
      : this.propKind === 'boba' ? 0.06 : (this.propKind === 'pudding' || this.propKind === 'treat') ? 0.12 : 0.65;
    const lift = this.propPhase === 'sip' ? 1 : this.propPhase === 'lift'
      ? smoothstep(0, 1, clamp(this.propPhaseT / this.propPhaseDur.lift, 0, 1)) : 0;
    cup.rotation.set(-tilt * lift, yaw, 0);
    if (this.propPhase === 'return') {
      cup.quaternion.copy(this.propReturnRotation).slerp(this.propRestRotation,
        smoothstep(0, 1, clamp(this.propPhaseT / this.propPhaseDur.return, 0, 1)));
    }
    this.headMount.updateWorldMatrix(true, false);
    if (!this.glbActor?.socket('mouth', this.propMouthTarget))
      this.propMouthTarget.set(0, -0.08, this.surfaceZ(0, -0.08) + 0.04).applyMatrix4(this.headMount.matrixWorld);
    this.tmpV1.copy(handle.mouthAnchor).applyQuaternion(cup.quaternion);
    this.propMouthTarget.sub(this.tmpV1);
    if (this.propPhase === 'lift') {
      const u = smoothstep(0, 1, clamp(this.propPhaseT / this.propPhaseDur.lift, 0, 1));
      cup.position.lerpVectors(home, this.propMouthTarget, u);
    } else if (this.propPhase === 'sip') cup.position.copy(this.propMouthTarget);
    else if (this.propPhase === 'return') {
      const u = smoothstep(0, 1, clamp(this.propPhaseT / this.propPhaseDur.return, 0, 1));
      cup.position.lerpVectors(this.propReturnFrom, home, u);
    } else cup.position.copy(home);
    this.propLift = cup.position.y;
    cup.updateMatrixWorld(true);
    handle.update(this.propLevel);
  }

  public onPrivacyTyping(): void {
    if (this.privacyMode) {
      this.sSquash.kick(0.22);
      this.wakeRendering();
    }
  }

  public getSleepStatus(): { asleep: boolean; sleepAmt: number; idleSec: number; sleepAfterSec: number } {
    return {
      asleep: this.asleep,
      sleepAmt: this.sleepAmt,
      idleSec: Math.max(0, this.elapsed - this.lastInput),
      sleepAfterSec: this.embedded ? 18 : 28,
    };
  }

  public setNameTag(config: Partial<CatNameTagConfig>): void {
    this.nameTag3d?.setConfig(config);
    this.wakeRendering();
  }

  public getNameTagConfig(): Readonly<CatNameTagConfig> | null {
    return this.nameTag3d?.getConfig() ?? null;
  }

  /** Edge-Peek: store the peek edge. The 3D camera shifts horizontally so the body slides off-bezel. */
  public setPeekEdge(edge: 'none' | 'left' | 'right'): void {
    const next = edge === 'left' || edge === 'right' ? edge : 'none';
    if (next !== this.peekEdge) {
      this.peekEdge = next;
      this.wakeRendering();
    }
  }

  public setPrivacyMode(active: boolean): void {
    this.privacyMode = active;
    if (active) {
      this.glbActor?.interrupt();
      this.resetWakeReaction();
      this.releaseInputs();
      this.typingReactions.reset();
      this.propMoodT = 0;
      this.idleAct = null;
      this.returnProp();
      this.isCross = false;
      this.curiousUntil = -100;
    }
  }

  public addOrbitDelta(dAzDeg: number, dElDeg: number): void {
    this.orbitAzimuthTarget = clamp(this.orbitAzimuthTarget + dAzDeg, -165, 165);
    this.orbitElevTarget = clamp(this.orbitElevTarget + dElDeg, 6, 58);
    this.wakeRendering();
  }

  public resetOrbit(): void {
    this.orbitAzimuthTarget = 0;
    this.orbitElevTarget = 24.5;
    this.wakeRendering();
  }

  // ---- Scruff (拎脖/掐脖) drag API ----
  /** Raycasts the pet to decide whether a grab landed on the nape (拎脖) or throat (掐脖). */
  public hitTestScruff(clientX: number, clientY: number): 'nape' | 'choke' | 'none' {
    // The whole pet is "grabbable" via its on-screen box; upper half = nape lift, lower neck band = choke.
    // GLB rigs (Naiwa) don't have a scruff bone, but we still lift/sway the whole body for a matching drag.
    const r = this.viewport;
    if (r.width < 2 || r.height < 2) return 'none';
    const rx = (clientX - r.left) / r.width;
    const ry = (clientY - r.top) / r.height;
    if (rx < 0.12 || rx > 0.88 || ry < 0.02 || ry > 0.98) return 'none';
    // Top ~40% of the pet box = head/nape; the 40–60% band = throat.
    if (ry < 0.40) return Math.random() < 0.5 ? 'choke' : 'nape';
    if (ry < 0.60) return 'choke';
    return 'nape';
  }

  public setScruffGrip(kind: 'nape' | 'choke'): void {
    this.scruffGrip = kind === 'choke' ? 'choke' : 'nape';
  }

  public setDragging(on: boolean, velX = 0): void {
    const wasActive = this.isDragging || this.elapsed < this.scruffUntil;
    this.isDragging = Boolean(on);
    if (on) {
      if (this.isHandoverActive()) this.cancelHandover();
      this.scruffUntil = -100;
      this.wake();
      this.isCross = false;
      this.annoy = 0;
      this.idleAct = null;
      this.curiousUntil = -100;
      this.scruffDragVelX = clamp(velX, -2.8, 2.8);
      if (!wasActive) {
        this.resetScruffShakeDetector();
        this.sScruff.kick(5);
        this.sScruffSwing.kick((Math.random() < 0.5 ? -1 : 1) * 1.9);
      }
      this.wakeRendering();
    } else {
      this.scruffUntil = -100;
      this.scruffDragVelX = 0;
      this.resetScruffShakeDetector();
      if (wasActive && this.scruffAmt > 0.22) this.onScruffLand();
      this.wakeRendering();
    }
  }

  public updateDragVelocity(velX: number, velY = 0): void {
    if (!this.isDragging) return;
    const cx = clamp(velX, -2.8, 2.8);
    const cy = clamp(velY, -2.8, 2.8);
    this.scruffDragVelX = this.scruffDragVelX * 0.40 + cx * 0.60;
    this.sScruffSwing.kick(-cx * 2.1);
    if (!this.privacyMode) {
      const speed = Math.hypot(cx, cy);
      const chokeMult = this.scruffGrip === 'choke' ? 1.5 : 1;
      // Anger: any real movement builds it (no speed gate, so even a slow drag gets cross).
      if (speed > 0.02) this.pokeAnnoy(0.06 * chokeMult);
      // Faint meter: accumulate from *elapsed time while moving*, independent of how big the
      // per-sample velocity is. Every updateDragVelocity call means the pointer moved, so we add
      // the real time since the last sample. This reliably fills during a sustained shake no
      // matter how the mouse happens to be sampled, and only drains once motion stops.
      const since = this.scruffShakeMotionAt < 0 ? 0.016 : clamp(this.elapsed - this.scruffShakeMotionAt, 0, 0.1);
      if (speed > 0.02) {
        this.scruffShakeBuild = Math.min(1, this.scruffShakeBuild + since * 1.1 * chokeMult);
        this.scruffShakeMotionAt = this.elapsed;
      }
      this.recordScruffShake(cx, cy, this.elapsed);
    }
    this.wakeRendering();
  }

  private resetScruffShakeDetector(): void {
    this.scruffShakeXDir = 0; this.scruffShakeXOpp = 0; this.scruffShakeXTimes = [];
    this.scruffShakeYDir = 0; this.scruffShakeYOpp = 0; this.scruffShakeYTimes = [];
    this.scruffShakeLastAt = -100;
    this.scruffShakeBuild = 0;
    this.scruffShakeMotionAt = -100;
  }

  private recordScruffShake(velX: number, velY: number, now: number): void {
    if (now - this.scruffShakeLastAt > 0.90) {
      this.scruffShakeXDir = 0; this.scruffShakeXOpp = 0;
      this.scruffShakeYDir = 0; this.scruffShakeYOpp = 0;
    }
    this.scruffShakeLastAt = now;
    const chokeMult = this.scruffGrip === 'choke' ? 1.5 : 1;
    const checkAxis = (vel: number, dir: -1 | 0 | 1, opp: number, times: number[]) => {
      const mag = Math.abs(vel);
      if (mag < 0.05) return { dir, opp, times, triggered: false };
      const sign: -1 | 1 = vel > 0 ? 1 : -1;
      if (dir === 0) {
        const nextOpp = opp + mag;
        if (nextOpp >= 0.45) return { dir: sign, opp: 0, times, triggered: false };
        return { dir: 0 as -1 | 0 | 1, opp: nextOpp, times, triggered: false };
      }
      if (sign === dir) return { dir, opp: Math.max(0, opp - mag * 0.5), times, triggered: false };
      const nextOpp = opp + mag;
      if (nextOpp >= 0.60) {
        const lastTs = times.length > 0 ? times[times.length - 1] : -100;
        const recent = times.filter((ts) => now - ts <= 3.0);
        if (now - lastTs >= 0.07) recent.push(now);
        const triggered = recent.length >= 3;
        return { dir: sign, opp: 0, times: triggered ? recent.slice(-2) : recent, triggered };
      }
      return { dir, opp: nextOpp, times, triggered: false };
    };
    const rx = checkAxis(velX, this.scruffShakeXDir, this.scruffShakeXOpp, this.scruffShakeXTimes);
    this.scruffShakeXDir = rx.dir; this.scruffShakeXOpp = rx.opp; this.scruffShakeXTimes = rx.times;
    const ry = checkAxis(velY, this.scruffShakeYDir, this.scruffShakeYOpp, this.scruffShakeYTimes);
    this.scruffShakeYDir = ry.dir; this.scruffShakeYOpp = ry.opp; this.scruffShakeYTimes = ry.times;
    // Every real back-and-forth makes the cat angrier; enough shakes make it faint.
    if (rx.dir !== 0 || ry.dir !== 0) this.pokeAnnoy(0.16 * chokeMult);
    if (rx.triggered || ry.triggered) this.triggerDizzyDemo(3.8);
  }

  public triggerDizzyDemo(durSec = 3.8): void {
    if (this.privacyMode) return;
    this.wake();
    this.isCross = true;
    this.crossSince = this.elapsed;
    this.dizzyUntil = Math.max(this.dizzyUntil, this.elapsed + durSec);
    this.faintCaptionUntil = this.elapsed + 1.8;
    this.sPitch.kick(1.6);
    this.sSquash.kick(-0.3);
    // Unmistakable "faint" cue: a bang over the head so it reads even if the orbiting stars
    // are subtle on a small window.
    this.headMount.updateMatrixWorld(false);
    this.tmpV1.set(0, 0.42, 0.16).applyMatrix4(this.headMount.matrixWorld);
    this.spawnFx('bang', this.tmpV1, new THREE.Vector3(0, 0.10, 0), 0.5, 0.7);
    this.wakeRendering();
  }

  private onScruffLand(): void {
    this.sSquash.kick(0.8);
    this.sScruff.kick(-2);
    if (this.dizzyAmt > 0.4) {
      this.sSquash.kick(-1.1);
      const head = this.headMount.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0, 0.18, 0));
      this.spawnFx('bang', head, new THREE.Vector3(0, 0.12, 0), 0.4, 0.5);
    }
    this.wakeRendering();
  }

  /** Orbiting dizzy stars above the head while fainting. */
  private updateDizzyStars(t: number): void {
    if (this.dizzyAmt <= 0.02) {
      if (this.dizzyGroup) this.dizzyGroup.visible = false;
      return;
    }
    if (!this.dizzyGroup) {
      const group = new THREE.Group();
      const tex = getFxTexture('spark');
      for (let i = 0; i < 3; i++) {
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
        sprite.scale.setScalar(0.12);
        group.add(sprite);
      }
      this.headMount.add(group);
      this.dizzyGroup = group;
    }
    this.dizzyGroup.visible = true;
    const a = this.dizzyAmt;
    const r = 0.22;
    const spin = t * 3.2;
    this.dizzyGroup.position.set(0, 0.30, 0.05);
    this.dizzyGroup.children.forEach((sprite, i) => {
      const ang = spin + (i * Math.PI * 2) / 3;
      sprite.position.set(Math.cos(ang) * r, Math.sin(ang * 2) * 0.03, Math.sin(ang) * r * 0.5);
      sprite.scale.setScalar(0.10 + 0.05 * a);
      (sprite as THREE.Sprite).material.opacity = 0.85 * a;
    });
  }

  public triggerCuriousDemo(durSec = 3.6): void {
    this.wake();
    this.isCross = false;
    this.annoy = 0;
    this.curiousUntil = this.elapsed + durSec;
    this.sCurious.kick(2.4);
    this.sEars.kick(2.2);
  }

  /** A dropped file was "eaten": a quick chomp + satisfied squint (deletion feedback). */
  public triggerEatFile(): void {
    this.wake();
    this.isCross = false;
    this.annoy = 0;
    this.curiousUntil = -100;
    this.sSquash.kick(1.4);
    this.sEars.kick(1.2);
    // Reuse the treat bliss envelope for a satisfied squint + blush.
    this.treatBlissAmt = Math.max(this.treatBlissAmt, 0.85);
    const head = this.headMount.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0, 0.28, 0.06));
    for (const side of [-1, 0, 1] as const) {
      this.spawnFx(
        side === 0 ? 'spark' : 'heart',
        head.clone().add(new THREE.Vector3(side * 0.2, 0, 0)),
        new THREE.Vector3(side * 0.16, 0.42, 0.03),
        0.22,
        1.1,
      );
    }
    // A little burp a beat after swallowing (works for cats and the Naiwa frog).
    window.setTimeout(() => {
      if (this.privacyMode) return;
      this.sSquash.kick(-0.5);
      if (!this.glbActor?.socket('mouth', this.tmpFxPos)) {
        this.tmpFxPos.set(0, -0.08, 0.45).applyMatrix4(this.headMount.matrixWorld);
      }
      for (let i = 0; i < 3; i++) {
        this.spawnFx('bubble', this.tmpFxPos, new THREE.Vector3((i - 1) * 0.12, 0.26 + i * 0.06, 0.18), 0.11 + i * 0.025, 0.9);
      }
      // Naiwa GLB rigs play their own burp clip if available.
      this.glbActor?.trigger('burp');
      catAudio.playBurp();
      this.wakeRendering();
    }, 900);
  }

  public triggerCrossDemo(): void {
    this.wake();
    this.curiousUntil = -100;
    this.annoy = 0.96;
    this.lastPoke = this.elapsed;
    this.isCross = true;
    this.crossSince = this.elapsed;
    this.crossHuffDir = this.cursorNdc.x >= 0 ? -1 : 1;
  }

  public triggerSleepDemo(): void {
    if (this.privacyMode || this.propPhase !== 'rest') return;
    this.sleepReaction.reset();
    this.releaseInputs();
    this.wakeRendering();
    this.isCross = false;
    this.annoy = 0;
    this.curiousUntil = -100;
    this.idleAct = null;
    this.asleep = true;
    this.lastInput = this.elapsed - 90;
    this.nextZ = this.elapsed + 0.45;
  }

  public triggerTailPatDemo(): void {
    this.wake();
    this.isCross = false;
    const targetId = this.desk.getKeyById('enter') ? 'enter' : 'space';
    this.tailSlapKey(targetId);
  }

  public triggerIdleAction(rawKind: string, fromMenu = false): void {
    if (this.privacyMode || this.propPhase !== 'rest' || this.rollPose.tuck > 0) return;
    if (rawKind === 'calm') { this.calmSleepReaction(); this.glbActor?.interrupt(); return; }
    if (rawKind === 'tailGround') { this.wake(); this.beginSleepReaction(); return; }
    if (this.sleepReaction.visible(this.elapsed)) return;
    const kind = rawKind === 'sleep' ? 'nap' : rawKind;
    if (kind === 'drink') { this.clickProp(); return; }
    if (kind === 'tongueKey') {
      if (!this.glbActor?.liveRig) return;
      this.wake(); this.triggerTailPatDemo();
      if (fromMenu) this.menuActionMouseGraceUntil = this.elapsed + 0.20;
      this.wakeRendering(); return;
    }
    if (this.currentSkin?.modelProfile?.glb && !this.glbActor?.supportsContacts && kind !== 'nap') {
      if (this.glbActor?.trigger(kind)) { this.wake(); this.isCross = false; this.annoy = 0; this.wakeRendering(); }
      return;
    }
    if (kind === 'nap') {
      this.triggerSleepDemo();
      if (fromMenu) this.menuActionMouseGraceUntil = this.elapsed + 0.20;
      return;
    }
    if (kind === 'sniff' && !this.glbActor?.liveRig) return;
    const durations: Partial<Record<IdleAct3D['kind'], number>> = {
      sniff: 3.0, stretch: this.glbActor?.liveRig ? 3.8 : 2.8, wave: this.glbActor?.liveRig ? 3.4 : 2.6, groom: 2.8, cuddle: 3.2, tilt: 2.2, slowBlink: 2.4, roll: GROUND_ROLL_DURATION, listen: 2.8, shimmy: 2.4, pawCheck: 3.0,
    };
    const dur = durations[kind as IdleAct3D['kind']];
    if (!dur) return;
    this.wake();
    this.finishTailStrike();
    this.isCross = false;
    this.annoy = 0;
    this.idleAct = { kind: kind as IdleAct3D['kind'], t0: this.elapsed, dur, side: Math.random() < 0.5 ? -1 : 1 };
    if (fromMenu) this.menuActionMouseGraceUntil = this.elapsed + 0.20;
    this.nextIdleAct = this.elapsed + dur + this.idleDelaySec;
  }

  /** MCP mood override: 0..1 annoyance and 0..1 dizzy, mirroring the 2D engine. */
  public setMoodMeter(annoyance?: number, dizzy?: number): void {
    if (typeof annoyance === 'number' && Number.isFinite(annoyance)) {
      this.annoy = Math.min(1, Math.max(0, annoyance));
      if (this.annoy >= 0.62 && !this.isCross) {
        this.isCross = true;
        this.crossSince = this.elapsed;
        this.crossHuffDir = this.cursorNdc.x >= 0 ? -1 : 1;
      }
    }
    if (typeof dizzy === 'number' && Number.isFinite(dizzy)) {
      // The 3D cat has no dizzy spiral; high dizzy just reads as extra cross.
      if (dizzy > 0.5) {
        this.annoy = Math.max(this.annoy, 0.9);
        this.isCross = true;
      }
    }
    this.wakeRendering();
  }

  public onKeyDown(vk: number, repeat = false): void {
    if (this.privacyMode) {
      if (!repeat) {
        this.sSquash.kick(0.25);
        this.wakeRendering();
      }
      return;
    }
    if (!repeat) this.disturbSleep();
    this.wake();
    const k = this.desk.resolveKey(vk);
    if (!k) return;
    this.returnProp(); // Real typing yields the paw; passive cursor motion must not cancel a sip.
    this.heldKeys.add(k.spec.id);
    if (repeat) return;

    this.lastKey = this.elapsed;
    this.strokes.push(this.elapsed);
    this.propMoodT = 0;

    const useTail = !this.sleepReaction.visible(this.elapsed) && (
      this.tailKeyMode === 'custom'
        ? this.tailKeyIdSet.has(k.spec.id)
        : !this.isCross &&
          this.tailKeyMode !== 'off' &&
          (this.desk.isRightEdgeTailKey(k.spec.id) ||
            (this.tailKeyMode === 'smart' && (k.spec.id === 'space' || k.spec.id === 'enter'))));
    if (useTail && (!this.glbActor?.liveRig || this.glbActor.liveRig.canTongueReach(this.desk.keyTopWorld(k.spec.id, this.tmpV1)))) {
      this.triggerTailKey(k.spec.id, k.spec.bubble || k.spec.label || k.spec.id);
      return;
    }

    const mousingNow = this.isMousing();
    const isLeftSideScreen = k.x < 0.05;
    const occupied = this.propPhase !== 'rest' ? this.propSide : null;
    const owner = (['L', 'R'] as const).find((side) => {
      if (occupied === (side === 'L' ? 'left' : 'right')) return false;
      const candidate = this.paws[side];
      return candidate.keyId === k.spec.id && (candidate.down || this.elapsed - candidate.t0 < candidate.dur);
    });
    const pawKey = owner ?? (occupied === 'left' ? 'R' : occupied === 'right' ? 'L' : mousingNow ? 'R' : isLeftSideScreen ? 'L' : 'R');
    const paw = this.paws[pawKey];
    // A released key can change hands, but only one paw may own it.
    const other = this.paws[pawKey === 'L' ? 'R' : 'L'];
    if (other.keyId === k.spec.id) {
      other.keyId = null;
      other.down = false;
      other.heavy = false;
    }
    // Fast typing must not restart the wind-up every frame. Finish the current
    // impact before another input may start a strike; never queue delayed hits.
    const finishingStrike = paw.heavy && this.elapsed - paw.t0 < STRIKE_DURATION;
    if (!finishingStrike) {
      const previousKey = paw.keyId;
      paw.from.copy(paw.pos);
      paw.keyId = k.spec.id;
      paw.t0 = this.elapsed;
      const keyWorld = this.desk.keyTopWorld(k.spec.id, this.tmpV1);
      // A raised Naiwa hand needs travel time; retain the quick response near the desk.
      const travel = paw.pos.distanceTo(keyWorld);
      paw.dur = this.glbActor?.liveRig
        ? clamp(travel * .11, .048, .34)
        : clamp(travel * .085, .048, .095);
      paw.heavy = this.isCross;
      paw.impacted = false;
      if (paw.heavy) paw.dur = STRIKE_DURATION;
      paw.down = true;
      if (previousKey) this.syncKeyContact(previousKey);
    }
    paw.lastActive = this.elapsed;
    this.syncKeyContact(k.spec.id);

    this.sSquash.kick(0.32);
    this.sPitch.kick(0.75);
    if (this.showKeyBubbles) {
      this.spawnKeyPopup(k.spec.id, k.spec.bubble || k.spec.label || k.spec.id, paw.side);
    }
  }

  public onKeyUp(vk: number): void {
    const k = this.desk.resolveKey(vk);
    if (!k) return;
    this.heldKeys.delete(k.spec.id);
    if (this.tailTap.keyId === k.spec.id && !this.tailTap.synthetic) this.tailTap.down = false;
    this.syncKeyContact(k.spec.id);
    if (this.paws.L.keyId === k.spec.id) this.paws.L.down = false;
    if (this.paws.R.keyId === k.spec.id) this.paws.R.down = false;
    for (const p of this.popups) {
      if (p.keyId === k.spec.id && p.upAt === null) p.upAt = this.elapsed;
    }
  }

  public onGlobalMouseMove(nx: number, ny: number): void {
    const moveDelta = Math.hypot(nx - this.lastMouseNX, ny - this.lastMouseNY);
    // Ignore 0px synthetic repeats & tiny optical-sensor desk vibration so sleep countdown never falsely resets!
    const jitterThreshold = this.asleep || this.sleepAmt > 0.35 ? 0.006 : 0.0028;
    if (moveDelta < jitterThreshold) {
      return;
    }

    this.lastMouseNX = nx;
    this.lastMouseNY = ny;
    if (this.asleep) return; // Moving toward the sleeping cat must still allow gentle petting.

    const typingNow = this.elapsed - this.lastKey < 0.5 || this.paws.L.down || this.paws.R.down;
    if (typingNow && moveDelta < 0.015) {
      return;
    }

    this.wake(false);
    const gap = this.elapsed - this.lastSampleT;
    if (this.lastSampleX !== null && this.lastSampleY !== null && gap > 0 && gap <= 0.14) {
      const dist = Math.hypot(nx - this.lastSampleX, ny - this.lastSampleY);
      if (dist > 0.0015 && dist < 0.45) {
        this.pointerSamples.push({ t: this.elapsed, dist });
      }
    }
    this.lastSampleX = nx;
    this.lastSampleY = ny;
    this.lastSampleT = this.elapsed;

    this.desk.setMouseNormalized(clamp(nx, 0, 1), clamp(ny, 0, 1));
    this.lastMouse = this.elapsed;
    this.paws.L.lastActive = this.elapsed;
  }

  public onWindowCursor(relX: number, relY: number, overCat: boolean): void {
    const delta = Math.hypot(relX - this.lastCursorRelX, relY - this.lastCursorRelY);
    this.lastCursorRelX = relX;
    this.lastCursorRelY = relY;
    if (delta > 0.0015) {
      this.cursorNdc.set(clamp(relX * 2 - 1, -1.6, 1.6), clamp(1 - relY * 2, -1.4, 1.4));
      this.cursorActiveAt = this.elapsed;
      this.wakeRendering();
    }
    if (!this.privacyMode && overCat && !this.leftMouseDown && !this.rightMouseDown && delta > 0.006) {
      this.calmSleepReaction();
      this.petting = true;
      this.petUntil = this.elapsed + 0.36;
      this.petX = clamp(this.cursorNdc.x * 2.0, -1, 1);
      this.wake(false);
    }
  }

  public onMouseDown(btn: string): void {
    // The global hook may report the menu's initiating click after its action starts.
    if (this.privacyMode || this.elapsed < this.menuActionMouseGraceUntil) return;
    this.disturbSleep();
    this.wake();
    this.lastMouse = this.elapsed;
    this.paws.L.lastActive = this.elapsed;
    if (btn === 'left') this.leftMouseDown = true;
    if (btn === 'right') this.rightMouseDown = true;
    if (btn === 'middle') this.desk.pulseScrollWheel();
    this.sSquash.kick(0.24);
  }

  public onMouseUp(btn: string): void {
    if (btn === 'left') this.leftMouseDown = false;
    if (btn === 'right') this.rightMouseDown = false;
  }

  public onMouseWheel(): void {
    if (this.privacyMode) return;
    this.disturbSleep();
    this.wake();
    this.lastMouse = this.elapsed;
    this.paws.L.lastActive = this.elapsed;
    this.desk.pulseScrollWheel();
  }

  public onPointerMove(
    clientX: number,
    clientY: number,
    insideCanvas: boolean,
    allowPetting: boolean,
  ): boolean {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;

    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    this.cursorNdc.set(nx * 2 - 1, -(ny * 2 - 1));
    this.cursorActiveAt = this.elapsed;
    this.wakeRendering();

    const moved = this.lastSampleX !== null && this.lastSampleY !== null &&
      Math.hypot(clientX / 1440 - this.lastSampleX, clientY / 1440 - this.lastSampleY) > 0.0015;
    const sx = clientX / 1440;
    const sy = clientY / 1440;
    const gap = this.elapsed - this.lastSampleT;
    if (this.lastSampleX !== null && this.lastSampleY !== null && gap > 0 && gap <= 0.14) {
      const dist = Math.hypot(sx - this.lastSampleX, sy - this.lastSampleY);
      if (dist > 0.0015 && dist < 0.45) {
        this.pointerSamples.push({ t: this.elapsed, dist });
      }
    }
    this.lastSampleX = sx;
    this.lastSampleY = sy;
    this.lastSampleT = this.elapsed;

    if (insideCanvas) {
      this.desk.setMouseNormalized(clamp(nx, 0, 1), clamp(ny, 0, 1));
      if (this.elapsed - this.lastKey > 0.45) {
        this.lastMouse = this.elapsed;
        this.paws.L.lastActive = this.elapsed;
      }
    }

    let overHead = false;
    if (!this.privacyMode && insideCanvas && allowPetting && !this.leftMouseDown && !this.rightMouseDown) {
      this.raycaster.setFromCamera(this.cursorNdc, this.camera);
      const hits = this.raycaster.intersectObjects(this.glbActor ? [this.glbActor.root] : this.petMeshes, !!this.glbActor);
      overHead = hits.length > 0 && hits[0].point.y >= 1.15;
      if (overHead && moved) {
        this.calmSleepReaction();
        this.petting = true;
        this.petUntil = this.elapsed + 0.30;
        this.petX = clamp(this.cursorNdc.x * 2.5, -1, 1);
        this.wake();
      }
    }
    return overHead;
  }

  public getStateSummary(): {
    mood: string;
    orbitAz: number;
    orbitEl: number;
    collar: CollarColorId;
    style: RenderStyle3D;
  } {
    const mood = this.privacyMode
      ? '隐私防偷窥'
      : this.sleepAmt > 0.5
        ? '打瞌睡 Zzz'
        : this.isCross
          ? '生气飞机耳 💢'
          : this.elapsed < this.curiousUntil
            ? '好奇大圆瞳 ✨'
            : this.petting
              ? '被摸头呼噜中 💛'
              : '原版黑猫 3D 态';
    return {
      mood,
      orbitAz: Math.round(this.orbitAzimuthTarget),
      orbitEl: Math.round(this.orbitElevTarget),
      collar: this.collarId,
      style: this.renderStyle,
    };
  }

  private resetWakeReaction(): void {
    this.sleepReaction.reset();
    this.groundTail = { amount: 0, lift: 0, impact: false, settled: false };
    this.soothedUntil = -100; this.isCross = false; this.annoy = 0;
    this.sCross.set(0);
    this.asleep = false; this.sleepAmt = 0; this.petting = false;
    this.lastInput = this.elapsed;
    this.typingReactions.reset();
    if (this.captionSprite) this.captionSprite.visible = false;
    for (const fx of this.fxList) { this.scene.remove(fx.sprite); fx.sprite.material.dispose(); }
    this.fxList.length = 0;
  }

  private beginSleepReaction(): void {
    if (!this.sleepReaction.start(this.elapsed)) return;
    this.finishTailStrike(); this.typingReactions.reset();
    this.isCross = true; this.annoy = 0.88; this.crossSince = this.elapsed;
    this.crossHuffDir = this.cursorNdc.x >= 0 ? -1 : 1;
    this.curiousUntil = this.soothedUntil = -100; this.petting = false;
    this.wakeRendering();
  }

  private disturbSleep(): void {
    if (this.asleep && !this.privacyMode) this.beginSleepReaction();
  }

  private calmSleepReaction(): void {
    if (!this.sleepReaction.calm(this.elapsed)) return;
    this.isCross = false; this.annoy = 0; this.typingReactions.reset();
    this.soothedUntil = this.elapsed + 1.5;
    this.spawnFx('heart', this.headMount.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0, 0.5, 0)),
      new THREE.Vector3(0, 0.22, 0), 0.27, 1.2);
    this.wakeRendering();
  }

  private updateCaption(text: string, angry: boolean): void {
    if (!text || this.privacyMode) { if (this.captionSprite) this.captionSprite.visible = false; return; }
    if (!this.captionSprite) {
      this.captionSprite = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: false, depthWrite: false }));
      this.captionSprite.renderOrder = 50; this.scene.add(this.captionSprite);
    }
    if (text !== this.captionText) {
      const key = 'caption:' + text;
      let cached = spriteTexCache.get(key);
      if (!cached) {
        const canvas = document.createElement('canvas'); canvas.width = 512; canvas.height = 112;
        drawPetCaption(canvas.getContext('2d')!, text, 256, 56, 35, angry);
        const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace;
        cached = { tex, aspect: 512 / 112 }; spriteTexCache.set(key, cached);
      }
      this.captionSprite.material.map = cached.tex; this.captionSprite.material.needsUpdate = true;
      this.captionText = text;
    }
    this.captionSprite.visible = true;
    this.headMount.updateMatrixWorld(false);
    this.captionSprite.position.set(0, 0.73, 0.15).applyMatrix4(this.headMount.matrixWorld);
    if (this.glbActor?.socket('headTouch', this.captionSprite.position)) this.captionSprite.position.y += .25;
    this.captionSprite.scale.set(1.65, 1.65 * 112 / 512, 1);
  }

  // ---- Internal helpers ----

  private wakeRendering(): void {
    if (this.previewOnly) return;
    // Only interrupt idle/sleep timers so active 60 FPS / 30 FPS pacing is never defeated by high-Hz mouse storms!
    if (this.idleTimer === null || !this.isIdlePacing) return;
    window.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.isIdlePacing = false;
    this.rafId = requestAnimationFrame(this.renderFrame);
  }

  private wake(interruptRoll = true): void {
    this.lastInput = this.elapsed;
    if (interruptRoll || this.idleAct?.kind !== 'roll') this.idleAct = null;
    this.nextIdleAct = this.elapsed + this.idleDelaySec;
    this.wakeRendering();
    if (this.asleep) {
      this.asleep = false;
      this.wakeAt = this.elapsed;
      this.sSquash.kick(-1.1);
    }
  }

  private isMousing(): boolean {
    return (
      !this.privacyMode &&
      !this.asleep &&
      (this.leftMouseDown || this.rightMouseDown || this.elapsed - this.lastMouse < 1.35)
    );
  }

  private pokeAnnoy(amount: number): void {
    this.annoy = Math.min(1, this.annoy + amount);
    this.lastPoke = this.elapsed;
  }

  private releaseInputs(): void {
    this.heldKeys.clear();
    this.finishTailStrike();
    this.desk.releaseAllKeys();
    this.leftMouseDown = this.rightMouseDown = false;
    this.lastKey = this.lastMouse = -100;
    this.strokes = [];
    for (const paw of Object.values(this.paws)) {
      paw.down = false;
      paw.keyId = null;
      paw.heavy = false;
    }
    this.tailTap.down = false;
    this.tailTap.keyId = null;
    this.tailTap.reach = 0;
    this.tailTap.landAt = -100;
  }

  /** Real keys and brief animated contacts share a key without releasing each other. */
  private syncKeyContact(keyId: string): void {
    const pawContact = [this.paws.L, this.paws.R].some((paw) => {
      const age = this.elapsed - paw.t0;
      return paw.heavy && paw.keyId === keyId && age >= STRIKE_IMPACT && age < STRIKE_RELEASE;
    });
    const tailContact = this.tailTap.synthetic && this.tailTap.keyId === keyId && this.tailTap.down;
    const down = this.heldKeys.has(keyId) || pawContact || tailContact;
    if (this.desk.getKeyById(keyId)?.down !== down) this.desk.setKeyDown(keyId, down);
  }

  private finishTailStrike(): void {
    const keyId = this.tailTap.keyId;
    this.tailTap.synthetic = false;
    this.tailTap.down = false;
    if (keyId) this.syncKeyContact(keyId);
  }

  private triggerTailKey(keyId: string, bubbleLabel: string): void {
    this.finishTailStrike();
    this.tailTap.keyId = keyId;
    this.tailTap.t0 = this.elapsed;
    this.tailTap.down = true;
    this.tailTap.landAt = this.elapsed;
    this.desk.setKeyDown(keyId, true);
    this.sSquash.kick(0.24);
    if (this.showKeyBubbles) this.spawnKeyPopup(keyId, bubbleLabel, 1);
  }

  private tailSlapKey(keyId: string): void {
    this.finishTailStrike();
    this.tailTap.keyId = keyId;
    this.tailTap.t0 = this.elapsed;
    this.tailTap.synthetic = true;
    this.tailTap.impacted = false;
    this.tailTap.down = false;
  }

  private updateTailStrike(dt: number): void {
    const tap = this.tailTap;
    const age = this.elapsed - tap.t0;
    if (tap.synthetic && tap.keyId) {
      if (age >= STRIKE_IMPACT && !tap.impacted) {
        tap.impacted = true;
        tap.landAt = this.elapsed;
        this.spawnSlamFx(this.desk.keyTopWorld(tap.keyId, this.tmpV1));
      }
      tap.down = age >= STRIKE_IMPACT && age < STRIKE_RELEASE;
      this.syncKeyContact(tap.keyId);
      tap.hover = strikeHeight(age);
      if (age >= STRIKE_DURATION) this.finishTailStrike();
    }
    const active = tap.synthetic || tap.down || this.elapsed - tap.landAt < 0.16;
    tap.reach += ((active ? 1 : 0) - tap.reach) * approach(active ? 32 : 16, dt);
    if (!tap.synthetic) tap.hover += ((tap.down ? 0 : 0.14) - tap.hover) * approach(34, dt);
  }

  private spawnKeyPopup(keyId: string, label: string, side: -1 | 1): void {
    const clean = label.length > 6 ? label.slice(0, 6) : label;
    const { tex, aspect } = getPopupTexture(clean);
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    const sprite = new THREE.Sprite(mat);
    const baseH = 0.25;
    const baseW = baseH * aspect;
    sprite.scale.set(baseW, baseH, 1);
    sprite.renderOrder = 40;
    const kp = this.desk.keyTopWorld(keyId, this.tmpV2);
    sprite.position.set(kp.x, kp.y + 0.14, kp.z);
    this.scene.add(sprite);
    this.popups.push({
      keyId,
      sprite,
      baseW,
      baseH,
      t0: this.elapsed,
      upAt: null,
      side,
    });
    if (this.popups.length > 5) {
      const old = this.popups.shift()!;
      this.scene.remove(old.sprite);
      old.sprite.material.dispose();
    }
  }

  private spawnFx(kind: Fx3D['kind'], pos: THREE.Vector3, vel: THREE.Vector3, size: number, dur: number): void {
    const mat = new THREE.SpriteMaterial({
      map: getFxTexture(kind),
      transparent: true,
      depthTest: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.position.copy(pos);
    sprite.scale.set(size, size, 1);
    sprite.renderOrder = 44;
    this.scene.add(sprite);
    this.fxList.push({ sprite, kind, vel, t0: this.elapsed, dur, size, baseX: pos.x });
  }

  private spawnSlamFx(contact: THREE.Vector3): void {
    if (this.elapsed - this.lastSlam < 0.09) return;
    this.lastSlam = this.elapsed;
    this.sDeskHop.kick(0.95);
    this.sSquash.kick(0.65);
    this.sPitch.kick(1.25);
    const impact = contact.clone();
    this.spawnFx('bang', new THREE.Vector3(impact.x, impact.y + 0.08, impact.z + 0.04), new THREE.Vector3(0, 0.08, 0), 0.34, 0.22);
    for (const side of [-1, 1] as const) {
      this.spawnFx(
        'dust',
        new THREE.Vector3(impact.x + side * 0.07, impact.y + 0.05, impact.z + 0.06),
        new THREE.Vector3(side * 0.45, 0.36, 0.16),
        0.13,
        0.38,
      );
    }
  }

  private updateGroundRollPose(): void {
    if (this.idleAct?.kind === 'roll') {
      this.rollRecovery = null;
      this.rollPose = (this.glbActor?.liveRig ? naiwaGroundRollPose : groundRollPose)(this.elapsed - this.idleAct.t0, this.idleAct.side);
    } else if (this.rollPose.tuck > 0) {
      this.rollRecovery ??= { from: { ...this.rollPose }, t0: this.elapsed };
      this.rollPose = recoverGroundRoll(this.rollRecovery.from, this.elapsed - this.rollRecovery.t0);
      if (this.rollPose.tuck === 0) this.rollRecovery = null;
    }
  }

  /** CPU counterpart of CAT_BODY deformation, used only for ground support while rolling. */
  private deformGroundPoint(p: THREE.Vector3): void {
    const y = p.y;
    const headW = smoothstep(1.14, 1.44, y);
    const w = mix(this.spineWeight(y), 0.8226517, headW);
    const swell = 1 + this.bend.bellySwell * smoothstep(1.30, 0.65, y) * smoothstep(0, 0.25, y);
    p.x *= swell;
    p.z *= swell;
    if (headW > 0.001) {
      this.rollHeadEuler.set(this.headRot.pitch * headW, this.headRot.yaw * headW, this.headRot.roll * headW, 'YXZ');
      p.y -= HEAD_CY;
      p.applyEuler(this.rollHeadEuler);
      p.y += HEAD_CY;
    }
    const torsoY = p.y * (1 - this.bend.squash * this.sinkWeight(y));
    const headY = p.y - HEAD_CY * this.bend.squash * 0.8588995;
    p.set(p.x + this.bend.x * w, mix(torsoY, headY, headW), p.z + this.bend.z * w);
  }

  private applyGroundRoll(): void {
    const pose = this.rollPose;
    this.catShadow.position.z = this.homePos.z + 0.02 - pose.retreat;
    this.catShadow.scale.set(0.90 + 0.32 * Math.abs(Math.sin(pose.lean)), 0.90, 0.90);
    if (pose.tuck <= 0) return;

    this.rollRoot.updateMatrixWorld(true);
    // Keep the torso centred while its long axis changes from vertical to horizontal.
    this.rollRoot.quaternion.setFromAxisAngle(this.rollAxisZ, pose.lean)
      .multiply(this.rollTwist.setFromAxisAngle(this.rollAxisY, pose.twist));
    this.rollPoint.set(this.homePos.x, 0.82, this.homePos.z).applyQuaternion(this.rollRoot.quaternion);
    this.rollRoot.position.set(this.homePos.x - this.rollPoint.x, 0.82 - this.rollPoint.y,
      this.homePos.z - this.rollPoint.z - pose.retreat);

    // matrixWorld still contains the upright pose here. Include ears, accessories,
    // paws and tail so a roll cannot bury them in the floor. No geometry upload.
    let lowest = Infinity;
    this.rollRoot.traverseVisible((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const positions = object.geometry.getAttribute('position');
      if (!positions) return;
      for (let i = 0; i < positions.count; i++) {
        const p = this.rollPoint.fromBufferAttribute(positions, i);
        if (object === this.bodyMesh) this.deformGroundPoint(p);
        p.applyMatrix4(object.matrixWorld).applyQuaternion(this.rollRoot.quaternion).add(this.rollRoot.position);
        lowest = Math.min(lowest, p.y);
      }
    });
    if (Number.isFinite(lowest)) {
      this.rollRoot.position.y += (0.004 - lowest) * smoothstep(0, 0.15, pose.tuck);
    }
    this.rollRoot.updateMatrixWorld(true);
  }

  /** Lift + sway the whole cat (rollRoot holds body/head/arms/tail) when scruffed. */
  private applyScruffPose(): void {
    const s = this.scruffAmt;
    const shadowMat = this.catShadow.material as THREE.MeshBasicMaterial;
    if (s <= 0.01 || this.rollPose.tuck > 0) {
      if (this.rollPose.tuck <= 0) shadowMat.opacity = 0.78;
      return;
    }
    const neckY = 1.35;
    const pivotX = this.homePos.x;
    const choke = this.scruffGrip === 'choke';
    const roll = this.scruffRoll * (choke ? 1.3 : 1);
    // Lift the body so it dangles from the nape; tilt around the neck pivot and sway.
    const liftY = s * 0.45;
    this.rollRoot.quaternion.setFromAxisAngle(this.rollAxisZ, roll);
    const c = Math.cos(roll), sn = Math.sin(roll);
    const rpx = pivotX * c - neckY * sn, rpy = pivotX * sn + neckY * c;
    this.rollRoot.position.set(
      pivotX - rpx,
      neckY - rpy + liftY,
      choke ? -0.06 * s : 0,
    );
    this.rollRoot.updateMatrixWorld(true);
    // Shadow shrinks/fades as the cat is lifted off the desk.
    this.catShadow.scale.setScalar(0.90 * (1 - 0.35 * s));
    shadowMat.opacity = 0.78 * (1 - 0.55 * s);
  }

  /** Rear legs: lengthen and dangle while scruffed (angry flail / fainted passive sway); rest otherwise. */
  private updateHindLegs(t: number): void {
    const s = clamp(this.scruffAmt, 0, 1);
    const rolling = this.rollPose.tuck > 0;
    const flail = this.scruffFlail;
    const sway = 0.03 + 0.05 * this.dizzyAmt;
    for (const hp of this.hindPaws) {
      const rest = hp.userData.rest as { x: number; y: number; z: number; sx: number; sy: number; sz: number; ry: number; side: number };
      if (s <= 0.01 || rolling) {
        hp.position.set(rest.x, rest.y, rest.z);
        hp.scale.set(rest.sx, rest.sy, rest.sz);
        hp.rotation.set(0, rest.ry, 0);
        continue;
      }
      const side = rest.side;
      const phase = t * 6.8 + side * 2.2;
      // Lengthen the paw into a dangling leg, and drop it below the hip.
      const sy = mix(rest.sy, rest.sy + 0.20, s);
      const dropY = (sy - rest.sy) * 0.5 + 0.10 * s;
      const flailX = Math.sin(phase) * 0.05 * flail;
      const flailZ = Math.cos(phase * 1.25 + 0.6) * 0.06 * flail;
      const swayX = Math.sin(t * 1.8 + side * 0.7) * sway;
      const flailRot = Math.sin(phase * 1.1) * 0.35 * flail;
      const swayRot = Math.sin(t * 1.8 + side * 0.7) * sway * 3.0;
      hp.position.set(rest.x + flailX + swayX * side, rest.y - dropY, rest.z + 0.06 * s + flailZ);
      hp.scale.set(mix(rest.sx, rest.sx * 1.02, s), sy, mix(rest.sz, rest.sz * 1.05, s));
      hp.rotation.set(flailRot * 0.5, rest.ry, side * (0.12 * s) + flailRot + swayRot);
    }
  }

  private update(dt: number): void {
    this.elapsed += dt;
    const t = this.elapsed;
    // Limb solvers use upright coordinates; the shared parent applies the final roll once.
    this.rollRoot.quaternion.identity();
    this.rollRoot.position.set(0, 0, 0);
    this.rollRoot.updateMatrixWorld(true);

    // 1) Camera smooth 360° turntable framing (skip redundant lookAt matrix rebuild when static)
    const az = (this.sOrbitAz.step(this.orbitAzimuthTarget, dt) * Math.PI) / 180;
    const el = (this.sOrbitEl.step(this.orbitElevTarget, dt) * Math.PI) / 180;
    const is108 = this.desk.getLayoutId() === '108';
    const camKey = `${az.toFixed(4)}|${el.toFixed(4)}|${is108 ? 1 : 0}|${this.camera.aspect.toFixed(4)}|${this.renderScale.toFixed(3)}`;
    if (camKey !== this.lastCamKey) {
      this.lastCamKey = camKey;
      const baseDist = is108 ? 9.7 : 8.1;
      const reqHalfW = is108 ? 1.98 : 1.56;
      const tanHalfFov = Math.tan((this.camera.fov * Math.PI) / 360);
      const aspectFitDist = reqHalfW / (tanHalfFov * Math.max(0.55, this.camera.aspect));
      const dist = Math.max(baseDist, aspectFitDist) / (this.embedded ? Math.max(0.25, this.renderScale) : 1);
      this.camera.position.set(
        this.camAnchor.x + Math.sin(az) * Math.cos(el) * dist,
        this.camAnchor.y + Math.sin(el) * dist,
        this.camAnchor.z + Math.cos(az) * Math.cos(el) * dist,
      );
      this.camera.lookAt(this.camAnchor);
    }

    // 2) Emotional state machine
    this.strokes = this.strokes.filter((s) => t - s < 1.0);
    const cps = this.strokes.length;
    this.excite += (Math.min(1, cps / 7.5) - this.excite) * approach(7.5, dt);

    const sleepAfterSec = this.embedded ? 18 : 28;
    const idleSec = t - this.lastInput;
    if (!this.asleep && !this.privacyMode && !this.petting && this.propPhase === 'rest' && !this.idleAct && this.rollPose.tuck === 0 && !this.sleepReaction.visible(t) && idleSec > sleepAfterSec) {
      this.asleep = true;
      this.isCross = false;
      this.idleAct = null;
      this.nextZ = t + 0.9;
    }
    const wantSleep = this.asleep && !this.privacyMode ? 1 : 0;
    this.sleepAmt += (wantSleep - this.sleepAmt) * approach(wantSleep ? 1.5 : 6.5, dt);
    if (this.sleepAmt < 0.002 && !wantSleep) this.sleepAmt = 0;

    this.privacyClose += ((this.privacyMode ? 1 : 0) - this.privacyClose) * approach(14, dt);

    if (this.petting && t > this.petUntil) {
      this.petting = false;
    }
    this.groundTail = this.sleepReaction.sample(t);
    if (this.groundTail.settled) { this.isCross = false; this.annoy = 0; this.typingReactions.reset(); }
    const petActive = this.petting && !this.privacyMode && !this.sleepReaction.active(t);
    this.squintAmt += ((petActive ? 1 : 0) - this.squintAmt) * approach(12, dt);

    // Curious trigger from swift cursor sweep
    this.pointerSamples = this.pointerSamples.filter((s) => t - s.t <= 0.22);
    const pointerSpeed = this.pointerSamples.reduce((a, s) => a + s.dist, 0) / 0.22;
    const canCurious = !this.asleep && !this.privacyMode && !this.isCross && t - this.lastKey > 0.9;
    if (canCurious && this.pointerSamples.length >= 4 && pointerSpeed > 0.92) {
      this.curiousUntil = Math.max(this.curiousUntil, t + 2.2);
    }
    const curiousNow = !this.asleep && !this.privacyMode && !this.isCross && t < this.curiousUntil;
    const curious = clamp(this.sCurious.step(curiousNow ? 1 : 0, dt), 0, 1);

    const typingReaction = this.typingReactions.update(dt, cps, t - this.lastKey < 0.35,
      this.moodTrackingEnabled && !this.privacyMode && !this.asleep && !petActive &&
      !this.idleAct && this.propPhase === 'rest' && this.rollPose.tuck === 0 && !this.sleepReaction.visible(t));
    const grumpyTyping = this.typingReactions.kind === 'grumpy';

    // Grumpiness is one of several typing moods; none generate fake input.
    if (this.moodTrackingEnabled && !this.privacyMode && !this.asleep) {
      if (grumpyTyping && cps >= 3 && t - this.lastKey < 0.25) {
        this.pokeAnnoy(0.36 * dt);
      } else if (this.isCross && grumpyTyping && t - this.lastKey < 0.9 && cps >= 3) {
        this.lastPoke = t;
      }
      // Cool down before the next typing mood, including while input continues.
      if (t - this.lastPoke > (grumpyTyping ? 2.2 : 0.6)) {
        this.annoy = Math.max(0, this.annoy - (grumpyTyping ? 0.15 : 0.55) * dt);
      }
      if (!this.isCross && this.annoy >= 0.55) {
        this.isCross = true;
        this.crossSince = t;
        this.crossHuffDir = this.cursorNdc.x >= 0 ? -1 : 1;
        this.curiousUntil = -100;
        this.idleAct = null;
      } else if (this.isCross && this.annoy < 0.26 && t - this.crossSince > 3.2) {
        this.isCross = false;
      }
    } else {
      this.isCross = false;
      this.annoy = Math.max(0, this.annoy - 0.35 * dt);
    }
    if (this.sleepReaction.active(t)) { this.isCross = true; this.annoy = 0.88; }
    // While being scruffed, sustained shaking builds anger that survives the typing-mood cooldown,
    // so the cat actually gets visibly cross (teeth + flailing) before fainting.
    if (this.isDragging && !this.privacyMode) {
      const shookRecently = t - this.scruffShakeLastAt < 0.4;
      if (shookRecently) this.annoy = Math.min(1, this.annoy + 0.9 * dt);
      if (!this.isCross && this.annoy >= 0.5) {
        this.isCross = true;
        this.crossSince = t;
        this.crossHuffDir = this.scruffDragVelX >= 0 ? -1 : 1;
      }
      // Drain the faint meter when the shaking stops; trigger fainting once it's full and the
      // cat is already visibly angry. This makes "shake hard and long enough" reliably faint,
      // instead of depending on clean reversal counting that mouse noise never satisfies.
      if (t - this.scruffShakeMotionAt > 0.30) {
        this.scruffShakeBuild = Math.max(0, this.scruffShakeBuild - dt * 1.4);
      }
      if (this.scruffShakeBuild >= 1 && this.isCross && t >= this.dizzyUntil) {
        this.scruffShakeBuild = 0;
        this.triggerDizzyDemo(3.8);
      }
    } else {
      this.scruffShakeBuild = Math.max(0, this.scruffShakeBuild - dt * 1.4);
    }
    const cross = clamp(this.sCross.step(this.isCross ? 1 : 0, dt), 0, 1);

    // Anger may linger; strikes require a fresh keystroke and have a finite release.
    if (!this.sleepReaction.visible(t) && this.isCross && cross > 0.35 && t >= this.nextAngrySlapAt &&
        t - this.lastKey < 0.14 && this.lastKey > this.lastAngryInput &&
        this.tailKeyMode !== 'off' && !this.tailTap.down && !this.tailTap.synthetic && this.propPhase === 'rest') {
      this.lastAngryInput = this.lastKey;
      this.nextAngrySlapAt = t + 0.48;
      const ids = this.tailKeyMode === 'custom'
        ? [...this.tailKeyIdSet].filter((id) => this.desk.getKeyById(id))
        : ['enter', 'space'].filter((id) => this.desk.getKeyById(id) &&
            (this.tailKeyMode !== 'edge' || this.desk.isRightEdgeTailKey(id)));
      const reachable = ids.filter(id => !this.glbActor?.liveRig || this.glbActor.liveRig.canTongueReach(this.desk.keyTopWorld(id, this.tmpV1)));
      const pick = reachable[Math.floor(Math.random() * reachable.length)];
      if (pick) this.tailSlapKey(pick);
    }

    // Calm idle fidgets
    if (this.idleAct && t > this.idleAct.t0 + this.idleAct.dur) this.idleAct = null;
    if (
      this.idleAutoEnabled &&
      (!this.currentSkin?.modelProfile?.glb || this.glbActor?.supportsContacts) && this.propPhase === 'rest' && this.propMoodT === 0 &&
      !this.idleAct &&
      this.rollPose.tuck === 0 &&
      t >= this.nextIdleAct &&
      idleSec > this.idleDelaySec &&
      !this.asleep &&
      !this.privacyMode &&
      !petActive &&
      !this.isCross &&
      !this.sleepReaction.visible(t) &&
      !curiousNow
    ) {
      const kinds: IdleAct3D['kind'][] = [
        'tilt', 'tilt', 'ear', 'slowBlink', 'look', 'tail', 'stretch', 'glance', 'groom', 'perk', 'wave', 'cuddle', 'listen', 'shimmy', 'pawCheck',
      ];
      if (this.glbActor?.liveRig) kinds.push('sniff');
      const kind = kinds[Math.floor(Math.random() * kinds.length)];
      const durMap: Record<IdleAct3D['kind'], number> = {
        tilt: 1.9,
        ear: 0.46,
        slowBlink: 1.45,
        look: 2.1,
        tail: 1.1,
        stretch: this.glbActor?.liveRig ? 3.8 : 2.8,
        glance: 2.4,
        groom: 2.6,
        perk: 1.5,
        wave: this.glbActor?.liveRig ? 3.4 : 2.6,
        sniff: 3.0,
        cuddle: 3.2,
        roll: GROUND_ROLL_DURATION,
        listen: 2.8, shimmy: 2.4, pawCheck: 3.0,
      };
      this.idleAct = { kind, t0: t, dur: durMap[kind], side: Math.random() < 0.5 ? -1 : 1 };
      this.nextIdleAct = t + 3.4 + Math.random() * 4.0;
    }
    this.updateGroundRollPose();
    const rolling = this.rollPose.tuck > 0;
    // Gamepad grip: when the Pro Controller is on the desk, both paws + the tail hold it.
    // Computed early so body lean + tail + paws can all read it this frame.
    const gamepadHolding = this.desk.isGamepadActive() && !this.asleep && !this.privacyMode &&
      this.scruffAmt < 0.12 && this.peekEdge === 'none' && !rolling;
    let gpTailActive = false;
    if (gamepadHolding) {
      const res = this.desk.gamepadLimbTargets(this.tmpGpL, this.tmpGpR, this.tmpGpTail);
      gpTailActive = res.tailActive;
    }
    const act = this.idleAct;
    const actU = act ? clamp((t - act.t0) / act.dur, 0, 1) : 0;
    const actEnv = act ? smoothstep(0, 0.25, actU) * (1 - smoothstep(0.7, 1, actU)) : 0;

    // 3) Keyboard & cordless mouse update
    const deskHopY = this.sDeskHop.step(0, dt);
    this.desk.update(dt, this.leftMouseDown, this.rightMouseDown, deskHopY, this.privacyClose);
    // Drink prop state machine (only runs when a cup exists).
    this.updateProp(dt);
    const aftertaste = this.propMoodT > 0 && this.propPhase === 'rest' && t - this.lastKey > 0.65 &&
      !this.isMousing() && !this.privacyMode && !this.asleep && !this.isCross && !petActive && !act && !rolling;
    const propReaction = aftertaste ? propReactionPose(this.propMood, PROP_REACTION_DURATION - this.propMoodT) : neutralReaction();
    const typingPose = this.isCross ? neutralReaction() : typingReaction;
    const reactionMark = propReaction.mark ?? typingPose.mark;
    if (reactionMark && Math.max(propReaction.amount, typingPose.amount) > 0.45 && t >= this.nextReactionFx) {
      this.nextReactionFx = t + 0.65;
      if (!this.glbActor?.socket('headTouch', this.tmpV1)) this.headMount.getWorldPosition(this.tmpV1);
      this.tmpV1.x += Math.sin(t * 3) * 0.42; this.tmpV1.y += 0.42;
      this.spawnFx(reactionMark, this.tmpV1, new THREE.Vector3(0.07 * Math.sin(t), 0.32, 0), 0.17, 0.9);
    }

    // 4) Spine lean, hunch, squash & breathing on continuous one-piece body
    // While scruffed the paws hang loose instead of reaching for the mouse/keyboard.
    const mousing = !rolling && this.scruffAmt < 0.12 && this.isMousing();
    const typingActive = t - this.lastKey < 0.65 || this.paws.L.down || this.paws.R.down;
    const striking =
      this.paws.L.down && (!this.paws.R.down || this.paws.L.t0 >= this.paws.R.t0)
        ? this.paws.L
        : this.paws.R.down
          ? this.paws.R
          : null;

    let targetShift = 0;
    if (gamepadHolding) {
      const stick = this.desk.gamepadStickX();
      targetShift = clamp(stick * 0.15, -0.18, 0.18);
    } else if (mousing) targetShift = -0.24;
    else if (striking && striking.keyId) {
      const kt = this.desk.keyTopWorld(striking.keyId, this.tmpV1);
      targetShift = clamp((kt.x - 0.14) * 0.15, -0.22, 0.22);
    } else if (this.tailTap.reach > 0.1) {
      targetShift = 0.08 * this.tailTap.reach;
    }

    const targetHunch = typingActive
      ? 0.09 + 0.08 * this.excite
      : curious * 0.07 + (petActive ? -0.05 : 0);
    let targetSquash =
      this.sleepAmt * 0.20 +
      (petActive ? 0.06 : 0) -
      curious * 0.04 +
      Math.sin(t * 2.0) * 0.014;
    let targetLean = 0;

    // Expressive idle acts: a full stretch (body rises and lengthens) and a
    // slow side-to-side glance that turns the whole head, not just the eyes.
    if (act && act.kind === 'stretch') {
      targetSquash -= 0.12 * actEnv;
      targetLean = 0.05 * actEnv;
    }
    if (act && act.kind === 'glance') {
      targetLean = act.side * 0.10 * actEnv;
    }
    if (act && act.kind === 'groom') {
      // Crouch a little while washing its face.
      targetSquash += 0.05 * actEnv;
    }
    if (act && act.kind === 'perk') {
      targetSquash -= 0.035 * actEnv;
    }

    if (act?.kind === 'cuddle') targetLean += act.side * 0.13 * Math.sin(actU * Math.PI) * actEnv;
    if (act?.kind === 'shimmy') {
      targetLean += Math.sin(actU * Math.PI * 8) * 0.08 * actEnv;
      targetSquash += Math.cos(actU * Math.PI * 8) * 0.025 * actEnv;
    }
    if (act?.kind === 'listen') targetLean += act.side * 0.04 * actEnv;
    targetLean += propReaction.lean + typingPose.lean;
    targetSquash += propReaction.squash + typingPose.squash + 0.10 * this.rollPose.tuck;
    this.bend.x = this.sShift.step(rolling ? 0 : targetShift + targetLean, dt);
    this.bend.z = this.sHunch.step(rolling ? 0 : targetHunch, dt);
    this.bend.squash = this.sSquash.step(targetSquash, dt);
    this.bend.bellySwell = this.sleepAmt * 0.095 + (typingActive ? 0.035 : 0);

    // 5) Head pose & silky eye tracking
    const gx = Math.tanh(this.cursorNdc.x * 1.45);
    const gy = Math.tanh(this.cursorNdc.y * 1.35);
    const lookCursor = t - this.cursorActiveAt < 2.5;

    let targetYaw = 0;
    let targetPitch = -0.03;
    let targetRoll = 0;
    let targetGazeX = 0;
    let targetGazeY = 0;

    if (this.asleep || this.privacyMode) {
      targetPitch = 0.16;
      targetRoll = 0.08;
    } else if (petActive) {
      this.rub += dt * 4.5;
      targetYaw = this.petX * 0.16;
      targetPitch = -0.10;
      targetRoll = Math.sin(this.rub) * 0.14;
    } else if (lookCursor && (curiousNow || t - this.lastKey > 0.65)) {
      targetYaw = gx * (0.20 + curious * 0.14);
      targetPitch = -0.04 - gy * 0.14;
      targetRoll = gx * (0.05 + curious * 0.13);
      targetGazeX = gx;
      targetGazeY = gy;
    } else if (striking && striking.keyId) {
      const kt = this.desk.keyTopWorld(striking.keyId, this.tmpV1);
      const bias = clamp((kt.x - 0.12) * 0.42, -1, 1);
      targetYaw = bias * 0.18;
      targetPitch = 0.04;
      targetRoll = bias * 0.07;
      targetGazeX = bias * 0.68;
      targetGazeY = -0.52;
    }

    if (act) {
      if (act.kind === 'wave' || act.kind === 'cuddle') targetRoll += act.side * 0.12 * actEnv;
      if (act.kind === 'tilt') targetRoll += act.side * 0.19 * actEnv;
      if (act.kind === 'look') {
        targetYaw += act.side * 0.22 * actEnv;
        targetGazeX = mix(targetGazeX, act.side * 0.85, actEnv);
      }
      if (act.kind === 'glance') {
        // Turn the whole head to look around, eyes leading the turn.
        targetYaw += act.side * 0.34 * actEnv;
        targetRoll += act.side * 0.06 * actEnv;
        targetGazeX = mix(targetGazeX, act.side * 0.95, actEnv);
      }
      if (act.kind === 'stretch') {
        // Chin up, head tilts back slightly during the stretch.
        targetPitch -= 0.10 * actEnv;
      }
      if (act.kind === 'groom') {
        // Head dips toward a paw and rubs side to side, like washing its face.
        targetPitch += 0.16 * actEnv;
        targetRoll += Math.sin(actU * Math.PI * 4) * 0.10 * actEnv;
        targetYaw += act.side * 0.10 * actEnv;
      }
      if (act.kind === 'perk') {
        // Ears up, chin lifted, a quick alert little look-around.
        targetPitch -= 0.07 * actEnv;
        targetYaw += act.side * 0.14 * actEnv;
      }
    }
    if (act?.kind === 'listen') {
      targetYaw += act.side * 0.25 * actEnv; targetRoll += act.side * 0.16 * actEnv;
      targetPitch -= 0.06 * actEnv;
    }
    if (act?.kind === 'shimmy') {
      targetYaw += Math.sin(actU * Math.PI * 8 + 0.5) * 0.16 * actEnv;
      targetRoll += Math.sin(actU * Math.PI * 8) * 0.11 * actEnv;
    }
    if (act?.kind === 'pawCheck') {
      targetPitch += 0.15 * actEnv; targetYaw += act.side * 0.12 * actEnv;
      targetGazeX = act.side * 0.4 * actEnv; targetGazeY = -0.65 * actEnv;
    }
    targetRoll += propReaction.roll + typingPose.roll;
    targetPitch += propReaction.pitch + typingPose.pitch;
    targetYaw += propReaction.yaw + typingPose.yaw;
    if (cross > 0.05) {
      targetYaw = mix(targetYaw, this.crossHuffDir * 0.20, cross * 0.65);
      targetGazeX = mix(targetGazeX, this.crossHuffDir * 0.72, cross * 0.65);
    }

    const wakeEl = t - this.wakeAt;
    const wakeShake = wakeEl >= 0 && wakeEl < 0.55 ? Math.sin(wakeEl * 36) * 0.20 * (1 - wakeEl / 0.55) : 0;

    this.headRot.pitch = this.sPitch.step(targetPitch, dt);
    this.headRot.yaw = this.sYaw.step(targetYaw, dt);
    this.headRot.roll = this.sRoll.step(targetRoll, dt) + wakeShake;

    // Scruff (拎脖) state solve — must run before placeHeadAndCollar reads scruffRoll.
    const wantScruff = !this.privacyMode && !this.asleep && this.peekEdge === 'none' && (this.isDragging || t < this.scruffUntil) && this.rollPose.tuck === 0;
    this.scruffAmt = clamp(this.sScruff.step(wantScruff ? 1 : 0, dt), 0, 1.12);
    this.scruffSwing = clamp(this.sScruffSwing.step(0, dt), -1.2, 1.2);
    this.scruffRoll = clamp(this.scruffAmt * this.scruffSwing * 0.21, -0.38, 0.38);
    // Limb pendulum lags the horizontal drag velocity.
    this.sScruffPend.step(this.scruffAmt > 0.05 ? clamp(this.scruffDragVelX, -2.4, 2.4) : 0, dt);
    const wantDizzy = t < this.dizzyUntil;
    this.dizzyAmt = clamp(this.dizzyAmt + (wantDizzy ? dt / 0.9 : -dt / 1.2), 0, 1);
    this.updateDizzyStars(t);
    // Angry flailing + teeth only while actively scruffed; once fainted the limbs stop fighting
    // and just sway passively with the drag (flail -> 0), teeth relax too.
    const scruffActive = this.scruffAmt > 0.05 && !this.privacyMode && this.rollPose.tuck === 0;
    const fainted = this.dizzyAmt > 0.45;
    const wantFlail = scruffActive && (this.isCross || this.annoy > 0.5) && !fainted;
    this.scruffFlail = clamp(this.sScruffFlail.step(wantFlail ? 1 : 0, dt), 0, 1);
    this.scruffFierce += ((wantFlail ? 1 : 0) - this.scruffFierce) * approach(10, dt);

    // Deform one-piece body+head smoothly & sync headMount + optional collar!
    this.deformCatBody();
    this.placeHeadAndCollar();
    this.glbActor?.update(dt, this.privacyMode ? 'idle' : this.petting ? 'pet' : this.sleepReaction.active(t) ? 'angry' : this.asleep ? 'nap' :
      t - this.lastKey < .4 ? (this.isCross ? 'angry' : 'typing') : t - this.lastMouse < .25 ? 'mouse' :
      this.typingReactions.kind === 'excited' && typingPose.amount > .3 ? 'delight' :
      this.typingReactions.kind === 'groove' && typingPose.amount > .3 ? 'sway' : 'idle', this.idleAutoEnabled && !this.privacyMode);
    this.glbActor?.pose(dt, { head: this.headRot, lean: this.bend.x, hunch: this.bend.z,
      blink: 0, anger: this.privacyMode ? 0 : cross, sleeping: this.sleepAmt,
      gesture: act ? { kind: act.kind, age: t - act.t0, duration: act.dur, side: act.side } : undefined, roll: this.rollPose,
      scruff: this.glbActor?.liveRig && this.scruffAmt > 0.01
        ? { amount: this.scruffAmt, swing: this.scruffSwing, grip: this.scruffGrip, dizzy: this.dizzyAmt }
        : undefined,
      drink: this.propHandle && !this.privacyMode ? { kind: this.propKind, phase: this.propPhase,
        progress: this.propPhase === 'rest' ? 0 : this.propPhaseT / this.propPhaseDur[this.propPhase],
        reaction: propReaction } : undefined });
    // Churu treat has its own 5-phase lick system; the normal drink prop only drives the cup.
    if (this.treatActive || this.treatPopScale > 0.005 || this.treatPhase !== 'idle') {
      this.updateTreatState3D(dt, t);
      this.syncTreatPropTransform();
    } else {
      this.positionProp();
      // Decay treat-only expression amounts even when the treat system is idle (e.g. after
      // eating a dropped file), so the eyes don't stay shut.
      this.treatLickAmt += (0 - this.treatLickAmt) * approach(14, dt);
      this.treatBlissAmt += (0 - this.treatBlissAmt) * approach(9, dt);
    }

    // 5b) Smooth drop-on gaming headset animation + reactive KuroCat-lime/cyan RGB earcup glow!
    const hsVal = clamp(this.sHeadset.step(this.headsetOn ? 1 : 0, dt), 0, 1.18);
    if (hsVal > 0.015) {
      this.headsetGroup.visible = true;
      const settled = Math.min(1, hsVal);
      const dropOffset = (1 - settled) * 0.42;
      const sc = mix(0.84, 1.0, settled) + Math.max(0, hsVal - 1) * 0.14;
      this.headsetGroup.position.set(0, dropOffset, 0);
      this.headsetGroup.scale.setScalar(sc);
      const rgbMix = 0.5 + 0.5 * Math.sin(t * 2.3 + this.excite * 2.0);
      // Smoothly breathe between KuroCat neon-lime (#d4f53d) and electric gaming cyan (#3df2e8)
      const pulse = 0.88 + 0.12 * Math.sin(t * 5.2) + this.excite * 0.16;
      const r = clamp(mix(0.83, 0.24, rgbMix * 0.58) * pulse, 0, 1);
      const g = clamp(mix(0.96, 0.95, rgbMix * 0.58) * pulse, 0, 1);
      const b = clamp(mix(0.24, 0.92, rgbMix * 0.58) * pulse, 0, 1);
      this.headsetLedMat.color.setRGB(r, g, b);
      const micPulse = 0.78 + 0.22 * Math.sin(t * 3.8);
      this.headsetMicLedMat.color.setRGB(0.22 * micPulse, 0.97 * micPulse, 0.82 * micPulse);
    } else {
      this.headsetGroup.visible = false;
    }

    const gazeX = this.sGazeX.step(targetGazeX, dt);
    const gazeY = this.sGazeY.step(targetGazeY, dt);

    // 6) Each ear turns at its base: listen independently, flick, droop and fold back.
    const earTarget =
      0.12 * this.excite * (1 - cross) +
      0.16 * curious + propReaction.ears + typingPose.ears + (act?.kind === 'listen' ? 0.24 * actEnv : 0) -
      (petActive ? 0.15 : 0) -
      0.56 * cross -
      0.10 * this.sleepAmt;
    const earState = this.sEars.step(earTarget, dt);
    const earFlick = act?.kind === 'ear' ? Math.sin(actU * Math.PI * 2) * Math.sin(actU * Math.PI) * 0.52 : 0;
    const earBlend = 1 - Math.exp(-dt * 18);
    for (const e of this.ears) {
      // Staggered small involuntary flicks continue even when automatic idle acts are off.
      const phase = ((t + (e.s < 0 ? 1.7 : 5.1)) % 8.6) / 0.56;
      const twitch = phase < 1 ? Math.sin(phase * Math.PI * 2) * Math.sin(phase * Math.PI) * 0.19 : 0;
      const flick = (act?.kind === 'ear' && act.side === e.s ? earFlick : twitch) * (1 - cross * 0.8);
      const awake = 1 - this.sleepAmt;
      const listening = (lookCursor ? gx * 0.28 : 0) * awake * (1 - cross);
      const z = -e.s * (e.tilt + cross * 0.56 + this.sleepAmt * 0.15 - earState * 0.48 + flick * (0.25 + awake * 0.75));
      const x = -0.06 - cross * 0.42 + curious * 0.16 + this.sleepAmt * 0.22 - (petActive ? 0.12 : 0);
      const y = listening + e.s * ((act?.kind === 'listen' ? 0.22 * actEnv : 0) - cross * 0.20);
      e.group.rotation.z = mix(e.group.rotation.z, z, earBlend);
      e.group.rotation.x = mix(e.group.rotation.x, x, earBlend);
      e.group.rotation.y = mix(e.group.rotation.y, y, earBlend);
      // Keep the base attached to the head throughout the rotation.
      e.group.position.set(e.s * 0.295, 0.255, -0.015);
    }

    // 7) Iconic KuroCat Eyes: open / curious / grumpy zero-seam / petting lazy slits / sleep arcs
    if (curiousNow && t > this.nextBlink - 0.25) this.nextBlink = t + 0.65;
    let blinkClose = 0;
    if (t >= this.nextBlink) {
      const bt = t - this.nextBlink;
      if (bt < 0.14) blinkClose = Math.sin((bt / 0.14) * Math.PI);
      else this.nextBlink = t + 2.8 + Math.random() * 3.8;
    }
    if (act && act.kind === 'slowBlink') {
      blinkClose = Math.max(blinkClose, Math.sin(actU * Math.PI));
    }

    const bliss = propReaction.squint > 0.4 || this.treatBlissAmt > 0.4;
    blinkClose = Math.max(blinkClose, propReaction.squint, typingPose.squint, this.treatBlissAmt * 0.85);
    const isSleepOrPrivacy = this.sleepAmt > 0.45 || this.privacyClose > 0.45;
    const isPetSquint = !isSleepOrPrivacy && this.squintAmt > 0.38 && blinkClose < 0.3;
    const isBlinkClosed = !isSleepOrPrivacy && !isPetSquint && blinkClose > 0.58;
    const showOpenEye = !isSleepOrPrivacy && !isPetSquint && !isBlinkClosed;

    this.blushMat.opacity += ((petActive || bliss ? 0.46 : 0) - this.blushMat.opacity) * approach(8, dt);
    if (this.blushMat.opacity < 0.004 && !petActive && !bliss) this.blushMat.opacity = 0;
    const showBlush = this.blushMat.opacity > 0.004;
    // Purring is a cat-only sound; the Naiwa frog (built-in or imported rig) must not purr.
    const isNaiwaSkin = this.currentSkin?.id === 'builtin-naiwa' || !!this.glbActor?.liveRig;
    catAudio.setPurrIntensity(petActive && !isNaiwaSkin ? 0.85 : 0);

    // Churu treat: pink tongue darts out toward the nozzle while licking.
    if (this.lickTongueMesh) {
      const lick = this.treatLickAmt;
      if (lick > 0.02) {
        const dart = 0.5 + 0.5 * Math.sin(this.treatLickPhase);
        const ty = -0.052 - 0.024 * dart;
        const tz = this.surfaceZ(0, ty) + 0.030;
        this.lickTongueMesh.visible = true;
        this.lickTongueMesh.position.set(0, ty, tz);
        this.lickTongueMesh.scale.setScalar(0.55 + 0.45 * dart);
      } else {
        this.lickTongueMesh.visible = false;
      }
    }

    // Fierce scruffed face: swap the calm "ω" for a bared-teeth maw while angry & flailing.
    if (this.fierceMouth) {
      const fierce = this.scruffFierce;
      const show = fierce > 0.05;
      this.fierceMouth.visible = show;
      if (this.regularMouth) this.regularMouth.visible = !show;
      if (show) {
        const open = 0.7 + 0.3 * Math.sin(t * 16) * fierce;
        this.fierceMouth.scale.setScalar(0.85 + 0.20 * fierce);
        this.fierceMouth.position.y = this.fierceMouthBaseY - 0.006 * open;
      }
    }

    const pal = this.currentPalette;
    // Match original KuroCat 2D: Black Cat shows NO permanent catchlights when calm, sparkling catchlights when Curious!
    const energyShine = Math.max(propReaction.shine, typingPose.shine);
    const shineAmt = Math.max(energyShine, pal?.eyeCatchlight ? 1.0 + curious * 0.20 : Math.min(1.16, curious * 1.25));

    for (const e of this.eyes) {
      e.blush.visible = showBlush;
      e.mesh.visible = showOpenEye;
      e.closedArc.visible = isSleepOrPrivacy || isBlinkClosed;
      e.squintSlit.visible = isPetSquint;

      if (showOpenEye) {
        const irisRx = 0.156 * (1 + curious * 0.06);
        const irisRy = Math.max(0.02, 0.136 * (1 + curious * 0.09) * (1 - blinkClose * 0.8));

        const pRx = clamp(
          (0.064 + curious * 0.048 + this.excite * 0.008) * (1 - cross * 0.32),
          0.036,
          irisRx - 0.018,
        );
        const pRy = clamp((0.094 + curious * 0.020) * (1 - cross * 0.08), 0.052, irisRy - 0.010);

        const maxTx = Math.max(0.024, irisRx - pRx - 0.012);
        const maxTy = Math.max(0.020, irisRy - pRy - 0.010);
        const px = clamp(gazeX * maxTx, -maxTx, maxTx);
        const py = clamp(gazeY * maxTy, -maxTy, maxTy);

        (e.mat.uniforms.uScale.value as THREE.Vector2).set(irisRx / EYE_MAX_RX, irisRy / EYE_MAX_RY);
        e.mat.uniforms.uTilt.value = e.s * -(0.06 + 0.06 * (typingActive ? 1 : 0));
        (e.mat.uniforms.uPupilCenter.value as THREE.Vector2).set(px / irisRx, py / irisRy);
        (e.mat.uniforms.uPupilRad.value as THREE.Vector2).set(pRx / irisRx, pRy / irisRy);
        e.mat.uniforms.uCross.value = cross;
        e.mat.uniforms.uCurious.value = curious;
        e.mat.uniforms.uShineAmt.value = shineAmt;
      }
    }

    // Tense posture is separate from the finite, input-driven keyboard strike.
    this.updateTailStrike(dt);

    const swayRate = mix(1.0, 2.5, this.excite) * (1 + propReaction.tail + typingPose.tail) * (1 - 0.75 * this.sleepAmt);
    this.tailPhase += dt * swayRate;
    const tailSway = (1 - 0.7 * this.sleepAmt) * (1 + 0.42 * curious) + (act && act.kind === 'tail' ? 1.35 * actEnv : 0);

    // Gamepad grip targets (gpTailActive / tmpGpL / tmpGpR / tmpGpTail) were computed up top.
    const attached = this.tmpTailAttached;
    const loose = this.tmpTailLoose;
    const tmpTail = this.tmpTailScratch;
    this.catRoot.updateMatrixWorld(false);
    for (let i = 0; i < this.tailRestPts.length; i++) {
      const w = i / (this.tailRestPts.length - 1);
      const pt = this.tailCurve.points[i].lerpVectors(this.tailRestPts[i], this.tailSleepPts[i], this.sleepAmt);
      if (cross > 0.01) {
        tmpTail.copy(this.tailThumpPts[i]);
        tmpTail.z += Math.sin(t * 2.2) * 0.08 * w ** 1.5;
        pt.lerp(tmpTail, cross);
      }
      pt.x += Math.sin(this.tailPhase * 1.5 + i * 0.68) * 0.045 * w * tailSway;
      pt.y += Math.sin(this.tailPhase * 1.25 + i * 0.85) * 0.05 * w * w * tailSway;
      if (rolling) {
        tmpTail.set(0.56 + 0.08 * Math.sin(w * Math.PI), 0.24 + w * 0.65, -0.14 - 0.25 * Math.sin(w * Math.PI));
        pt.lerp(tmpTail, this.rollPose.tuck);
      }
      if (gpTailActive && w > 0.55) {
        // Tail whips onto the 3rd control: lerp the distal half toward the grip target.
        const tw = smoothstep(0.55, 1, w);
        pt.lerp(this.tmpGpTail, tw * 0.92);
      }
      this.attachLocal(pt, attached);
      loose.copy(pt).add(this.homePos);
      pt.lerpVectors(attached, loose, smoothstep(0.1, 0.7, w));
    }

    if (!rolling && this.groundTail.amount < 0.01 && this.tailTap.reach > 0.01 && this.tailTap.keyId) {
      const tipWorld = this.desk.keyTopWorld(this.tailTap.keyId, this.tailTap.tip);
      tipWorld.y += this.tailTap.hover + 0.045;
      const root = this.tailCurve.points[0];
      this.tmpTailPath[0].set(root.x + 0.36, 0.28, root.z + 0.22);
      this.tmpTailPath[1].set(tipWorld.x + 0.36, 0.30, mix(root.z, tipWorld.z, 0.52));
      this.tmpTailPath[2].set(tipWorld.x + 0.26, 0.32, tipWorld.z - 0.06);
      this.tmpTailPath[3].set(tipWorld.x + 0.12, mix(0.32, tipWorld.y + 0.02, 0.5), tipWorld.z + 0.02);
      for (let i = 1; i < this.tailCurve.points.length; i++) {
        const dst = i - 1 < 4 ? this.tmpTailPath[i - 1] : tipWorld;
        this.tailCurve.points[i].lerp(dst, this.tailTap.reach);
      }
    }

    if (!rolling && this.groundTail.amount > 0) {
      // Root stays attached; the distal tail hits the floor outside the desk footprint.
      const ground = this.groundTail;
      const root = this.tailCurve.points[0];
      for (let i = 1; i < this.tailCurve.points.length; i++) {
        const w = i / (this.tailCurve.points.length - 1);
        this.tmpTailScratch.set(root.x + w * 1.06,
          mix(root.y, 0.048, w) + Math.sin(w * Math.PI) * 0.12 + ground.lift * 0.60 * w * w,
          mix(root.z, this.homePos.z + 0.18, w));
        this.tailCurve.points[i].lerp(this.tmpTailScratch, ground.amount);
      }
      if (ground.impact) {
        const tip = this.tailCurve.points[this.tailCurve.points.length - 1];
        const contact = new THREE.Vector3(tip.x, 0.065, tip.z);
        if (this.glbActor?.socket('footContactLeft', contact)) contact.y = .06;
        this.spawnFx('bang', contact, new THREE.Vector3(0, 0.04, 0), 0.48, 0.32);
        for (const side of [-1, 1]) this.spawnFx('dust', contact.clone(), new THREE.Vector3(side * 0.6, 0.25, 0.12), 0.22, 0.5);
        this.sSquash.kick(0.42); this.sPitch.kick(0.55);
      }
    }

    this.tailLimb.update(
      (u, out) => this.tailCurve.getPoint(u, out),
      (u) => mix(0.068, 0.044, u) * (1 - 0.12 * Math.sin(u * Math.PI)),
    );

    // 9) Sleek Unified KuroCat Arms + Cozy Tucked Idle Belly Paws!
    const propReaching = this.propPhase !== 'rest' && this.propHandle !== null;
    const propArmSide = this.propSide === 'left' ? -1 : 1;
    const updatePaw = (paw: PawTrack3D, isLeft: boolean) => {
      paw.down = Boolean(paw.keyId && this.heldKeys.has(paw.keyId));
      if (paw.keyId && paw.heavy) this.syncKeyContact(paw.keyId);
      const activeForProp = propReaching && paw.side === propArmSide;
      const finishingTap = Boolean(paw.keyId && t - paw.t0 < paw.dur);
      const activeForMouse = isLeft && mousing && !activeForProp && !paw.down && !finishingTap;
      const activeForKey = Boolean(paw.keyId && (paw.down || t - paw.t0 < 0.52)) && !this.asleep && !this.privacyMode;
      const activeForGesture = Boolean(act && (act.kind === 'stretch' || act.kind === 'cuddle' ||
        ((act.kind === 'groom' || act.kind === 'wave' || act.kind === 'pawCheck') && act.side === paw.side)));
      const activeForAftertaste = propReaction.amount > 0.01 &&
        (propReaction.paw === 'pump' || (propReaction.paw === 'cheek' && paw.side === propArmSide));
      const activeForGamepad = gamepadHolding && !activeForProp && !activeForGesture;
      const wantTuck = !activeForMouse && !activeForKey && !activeForProp && !activeForGesture && !activeForAftertaste && !activeForGamepad ? 1 : 0;
      paw.tuckWeight += (wantTuck - paw.tuckWeight) * approach(wantTuck ? 6.5 : 22, dt);

      this.tmpPawLocal.set(paw.side * 0.24, 0.16 - this.sleepAmt * 0.06, 0.54);
      const tuckHome = this.attachLocal(this.tmpPawLocal, this.tmpV3);
      if (this.glbActor?.supportsContacts) tuckHome.set(paw.side * .40, .28 - this.sleepAmt * .04, .63);
      // Scruffed: paws dangle straight down from the lifted body. While angry they flail
      // randomly; once fainted they stop fighting and just sway passively with the drag.
      if (this.scruffAmt > 0.01 && !rolling) {
        const pend = this.sScruffPend.x * 0.22;
        const flail = this.scruffFlail;
        const phase = t * 7.5 + paw.side * 1.9;
        const flailX = Math.sin(phase) * 0.16 * flail;
        const flailY = Math.cos(phase * 1.3 + 0.7) * 0.10 * flail;
        const flailZ = Math.sin(phase * 0.9 + 2.1) * 0.12 * flail;
        const sway = Math.sin(t * 1.9 + paw.side * 0.6) * (0.03 + 0.05 * this.dizzyAmt);
        const hangX = paw.side * 0.20 + pend + flailX;
        const hangY = 0.30 + sway + flailY;
        this.tmpPawLocal.set(hangX, hangY, 0.62 + flailZ);
        const hang = this.attachLocal(this.tmpPawLocal, this.tmpV2);
        tuckHome.lerp(hang, Math.min(1, this.scruffAmt));
      }

      if (rolling) {
        this.tmpPawLocal.set(paw.side * 0.28, 0.73 + 0.045 * Math.sin(t * 5 + paw.side), 0.62);
        this.attachLocal(this.tmpPawLocal, this.tmpV2);
        this.tmpV2.lerpVectors(tuckHome, this.tmpV2, this.rollPose.tuck);
        this.glbActor?.liveRig?.handGoal(paw.side, tuckHome, this.tmpV2);
        paw.pos.copy(paw.spring.step(this.tmpV2, dt));
        // A pending input starts from the recovered hand position, never its old desk target.
        paw.from.copy(paw.pos);
        paw.last.copy(paw.pos);
        return;
      }
      if (activeForGamepad) {
        // paw.side: -1 = screen-left (cat's RIGHT hand) → ABXY side (tmpGpL);
        //           +1 = screen-right (cat's LEFT hand) → Left Stick side (tmpGpR).
        const goal = paw.side < 0 ? this.tmpGpL : this.tmpGpR;
        paw.pos.copy(paw.spring.step(goal, dt));
        paw.last.copy(paw.pos);
        return;
      }
      if (activeForMouse) {
        const mt = this.desk.mouseTopWorld(this.tmpV1);
        mt.y -= (this.leftMouseDown || this.rightMouseDown) ? 0.012 : 0;
        paw.pos.copy(paw.spring.step(mt, dt));
        paw.last.copy(paw.pos);
        return;
      }
      if (activeForProp && this.propHandle) {
        const handle = this.propHandle;
        this.tmpV2.copy(handle.gripAnchor).applyMatrix4(handle.group.matrixWorld);
        if (this.propPhase === 'reach') paw.pos.copy(paw.spring.step(this.tmpV2, dt));
        else {
          paw.pos.copy(this.tmpV2);
          paw.spring.x.copy(paw.pos);
          paw.spring.v.set(0, 0, 0);
        }
        paw.last.copy(paw.pos);
        return;
      }
      if (activeForKey && paw.keyId) {
        const kt = this.desk.keyTopWorld(paw.keyId, this.tmpV1);
        const age = t - paw.t0;
        if (paw.heavy && age < STRIKE_DURATION) {
          paw.pos.lerpVectors(paw.from, kt, smoothstep(0, 0.14, age));
          paw.pos.y += strikeHeight(age);
          if (age >= STRIKE_IMPACT && !paw.impacted) {
            paw.impacted = true;
            this.spawnSlamFx(kt);
          }
          paw.spring.x.copy(paw.pos);
          paw.spring.v.set(0, 0, 0);
        } else if (paw.heavy && paw.down) {
          // Settle from the recoil onto a held key without snapping down.
          paw.pos.copy(paw.spring.step(kt, dt));
        } else if (paw.down || age < paw.dur) {
          const u = clamp((t - paw.t0) / paw.dur, 0, 1);
          paw.pos.lerpVectors(paw.from, kt, smoothstep(0, 1, u));
          paw.pos.y += Math.sin(u * Math.PI) * 0.22;
          paw.spring.x.copy(paw.pos);
          paw.spring.v.set(0, 0, 0);
        } else {
          const hover = this.tmpV2.set(kt.x, kt.y + 0.14, kt.z - 0.05);
          paw.pos.copy(paw.spring.step(hover, dt));
        }
        paw.last.copy(paw.pos);
        return;
      }

      if (activeForGesture && act) {
        if (act.kind === 'groom') {
          this.tmpV2.set(paw.side * (0.16 + 0.03 * Math.cos(actU * Math.PI * 6)),
            -0.02 + 0.06 * Math.sin(actU * Math.PI * 6), this.surfaceZ(0.16, 0) + 0.07);
          this.tmpV2.applyMatrix4(this.headMount.matrixWorld);
        } else if (act.kind === 'pawCheck') {
          this.tmpPawLocal.set(paw.side * 0.38, 1.05 + 0.03 * Math.sin(actU * Math.PI * 4), 0.78);
          this.attachLocal(this.tmpPawLocal, this.tmpV2);
        } else {
          const wave = act.kind === 'wave';
          this.tmpPawLocal.set(paw.side * (wave ? 0.60 + 0.05 * Math.sin(actU * Math.PI * 8) : 0.42),
            wave ? 1.30 : act.kind === 'stretch' ? 0.48 : 0.78, wave ? 0.50 : 0.92);
          this.attachLocal(this.tmpPawLocal, this.tmpV2);
        }
        if (this.glbActor?.socket('head', this.tmpV2)) {
          // Naiwa has different proportions: gesture goals follow its actual head.
          if (act.kind === 'wave') this.tmpV2.add(new THREE.Vector3(paw.side * (.70 + .07 * Math.sin(actU * Math.PI * 8)), .04, .18));
          else if (act.kind === 'groom') this.tmpV2.add(new THREE.Vector3(paw.side * .20, -.10 + .035 * Math.sin(actU * Math.PI * 6), .36));
          else if (act.kind === 'pawCheck') this.tmpV2.add(new THREE.Vector3(paw.side * .38, -.45, .55));
          else if (act.kind === 'stretch') this.tmpV2.add(new THREE.Vector3(paw.side * .65, .20, .20));
          else this.tmpV2.add(new THREE.Vector3(paw.side * .28, -.48, .48));
        }
        this.tmpV2.lerpVectors(tuckHome, this.tmpV2, actEnv);
        this.glbActor?.liveRig?.handGoal(paw.side, tuckHome, this.tmpV2);
        paw.pos.copy(paw.spring.step(this.tmpV2, dt));
        paw.last.copy(paw.pos);
        return;
      }

      // Aftertaste owns only a free paw, after the cup has returned. Real input wins above.
      if (propReaction.paw !== 'none' && propReaction.amount > 0.01) {
        if (propReaction.paw === 'cheek' && paw.side === propArmSide) {
          this.tmpV2.set(paw.side * 0.14, -0.10 + 0.025 * Math.sin(t * 8), this.surfaceZ(0.14, -0.1) + 0.09);
          this.tmpV2.applyMatrix4(this.headMount.matrixWorld);
          if (this.glbActor?.socket('mouth', this.tmpV2)) this.tmpV2.add(new THREE.Vector3(paw.side * .19, -.04, .08));
        } else if (propReaction.paw === 'pump') {
          this.tmpPawLocal.set(paw.side * 0.47, 0.92 + 0.08 * Math.sin(t * 8 + paw.side), 0.68);
          this.attachLocal(this.tmpPawLocal, this.tmpV2);
        } else this.tmpV2.copy(tuckHome);
        this.tmpV2.lerpVectors(tuckHome, this.tmpV2, propReaction.amount);
        paw.pos.copy(paw.spring.step(this.tmpV2, dt)); paw.last.copy(paw.pos); return;
      }

      // Scruff/lift (GLB rig): let Naiwa's live rig dangle the arms while being lifted.
      if (this.glbActor?.liveRig && this.scruffAmt > 0.01 && !rolling) {
        this.tmpV2.copy(tuckHome);
        this.glbActor.liveRig.handGoal(paw.side, tuckHome, this.tmpV2);
        paw.pos.copy(paw.spring.step(this.tmpV2, dt));
        paw.last.copy(paw.pos);
        return;
      }

      // Return to the relaxed belly pose after the gesture.
      paw.pos.copy(paw.spring.step(tuckHome, dt));
      paw.last.copy(paw.pos);
    };
    updatePaw(this.paws.L, true);
    updatePaw(this.paws.R, false);

    for (const arm of this.arms) {
      const pawTrack = arm.s < 0 ? this.paws.L : this.paws.R;
      this.attachLocal(arm.shoulderLocal, arm.shoulder);
      arm.hand.copy(pawTrack.pos);

      const tuck = pawTrack.tuckWeight;
      const scruffHang = clamp(this.scruffAmt, 0, 1);
      const finishingTap = Boolean(pawTrack.keyId && t - pawTrack.t0 < pawTrack.dur);
      const onMouse = arm.s < 0 && mousing && !(propReaching && propArmSide < 0) && !pawTrack.down && !finishingTap;
      const reach = arm.shoulder.distanceTo(arm.hand);
      let lift = mix(0.24, 0.06, clamp((reach - 0.85) / 0.85, 0, 1)) * (1 - tuck * 0.65);
      // Scruffed: the arm goes slack and hangs straight down instead of lifting forward.
      if (scruffHang > 0.01) lift = mix(lift, -0.18, scruffHang);

      this.tmpArmOff.set(
        arm.s * (onMouse ? 0.09 : 0.14 * (1 - tuck * 0.85)),
        -0.06 + lift * 0.32,
        mix(0.18, 0.02, tuck),
      );
      arm.c1.copy(arm.shoulder).lerp(arm.hand, 0.36).add(this.tmpArmOff);

      this.tmpArmOff.set(
        arm.s * (onMouse ? 0.05 : 0.05 * (1 - tuck)),
        lift * 0.85,
        mix(0.12, 0.02, tuck),
      );
      arm.c2.copy(arm.shoulder).lerp(arm.hand, 0.72).add(this.tmpArmOff);

      arm.limb.update(
        (u, out) => {
          const m = 1 - u;
          const m2 = m * m;
          const u2 = u * u;
          out.set(
            m2 * m * arm.shoulder.x + 3 * m2 * u * arm.c1.x + 3 * m * u2 * arm.c2.x + u2 * u * arm.hand.x,
            m2 * m * arm.shoulder.y + 3 * m2 * u * arm.c1.y + 3 * m * u2 * arm.c2.y + u2 * u * arm.hand.y,
            m2 * m * arm.shoulder.z + 3 * m2 * u * arm.c1.z + 3 * m * u2 * arm.c2.z + u2 * u * arm.hand.z,
          );
        },
        // Cute chubby plush kitten arms (matches approved 2D arm optimization — shorter & fuller!)
        (u) => mix(0.118, onMouse ? 0.054 : 0.082, smoothstep(0.0, 0.88, u)) * mix(1.0, 0.76, tuck * (1 - u * 0.4)),
      );

      // Soft sculpted plush paw resting cleanly right behind top edge of keyboard when calm
      const pawScale = mix(1.0, 0.94, tuck) * (onMouse ? 0.66 : 1);
      arm.paw.position.set(arm.hand.x, arm.hand.y - 0.010, arm.hand.z + 0.014);
      arm.paw.scale.set(0.126 * pawScale, 0.080 * pawScale, 0.118 * pawScale);
      arm.paw.rotation.y = Math.atan2(arm.hand.x - arm.c2.x, Math.max(0.1, arm.hand.z - arm.c2.z)) * 0.42;
    }

    this.glbActor?.liveRig?.eyes(Math.max(blinkClose, this.squintAmt * .75, this.privacyClose), this.sleepAmt, gazeX, gazeY, curious, this.excite);
    const mode = (paw: PawTrack3D): 'desk' | 'wave' | 'cup' => {
      if (rolling) return 'desk';
      if (propReaching && paw.side === propArmSide) return 'cup';
      const tapping = !!paw.keyId && (paw.down || t - paw.t0 < .52);
      if (tapping || (mousing && paw.side === -1)) return 'desk';
      const raised = act && (act.kind === 'stretch' ||
        (['wave', 'groom', 'pawCheck'].includes(act.kind) && act.side === paw.side));
      return raised ? 'wave' : 'desk';
    };
    this.glbActor?.contacts(dt, { left: this.paws.L.pos, right: this.paws.R.pos,
      leftMode: mode(this.paws.L), rightMode: mode(this.paws.R),
      tongue: this.tailTap.keyId ? this.tailTap.tip : undefined, tongueWeight: rolling || this.privacyMode || this.propPhase !== 'rest' ? 0 : this.tailTap.reach,
      stomp: rolling ? 0 : this.groundTail.amount, stompLift: this.groundTail.lift });
    this.applyGroundRoll();
    this.applyScruffPose();
    this.updateHindLegs(t);
    if (this.glbActor?.liveRig && this.rollPose.tuck <= 0) {
      // Naiwa has no scruff bone: lift/sway the whole body from the nape instead.
      this.glbActor.scruffLift(this.scruffAmt, this.scruffSwing);
    }
    this.glbActor?.roll(this.rollPose);
    if (this.glbActor?.supportsContacts) this.glbActor.finishFrame(dt);

    // 10) Floating Key Bubbles, Anger Mark 💢 & Sleep Zzz FX
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      const age = t - p.t0;
      const tailAge = p.upAt !== null ? t - p.upAt : 0;
      if (age > 1.2 || tailAge > 0.55) {
        this.scene.remove(p.sprite);
        p.sprite.material.dispose();
        this.popups.splice(i, 1);
        continue;
      }
      const pop = smoothstep(0, 0.12, age);
      const fade = p.upAt !== null ? 1 - smoothstep(0.18, 0.55, tailAge) : 1;
      p.sprite.position.y += dt * 0.20;
      const s = 0.72 + 0.28 * pop;
      p.sprite.scale.set(p.baseW * s, p.baseH * s, 1);
      p.sprite.material.opacity = fade;
    }

    if (cross > 0.25) {
      this.angerSprite.visible = true;
      const pulse = 1 + 0.10 * Math.sin(t * 14) + (t - this.lastSlam < 0.22 ? 0.16 : 0);
      this.headMount.updateMatrixWorld(false);
      this.tmpFxPos.set(-0.52, 0.44, 0.18).applyMatrix4(this.headMount.matrixWorld);
      if (this.glbActor?.socket('headTouch', this.tmpFxPos)) this.tmpFxPos.add(new THREE.Vector3(-.35, .10, .10));
      this.angerSprite.position.copy(this.tmpFxPos);
      this.angerSprite.scale.setScalar(0.40 * pulse * smoothstep(0.25, 0.65, cross));
    } else {
      this.angerSprite.visible = false;
    }

    if (this.sleepAmt > 0.65 && t >= this.nextZ) {
      this.nextZ = t + 1.35;
      this.headMount.updateMatrixWorld(false);
      const zPos = this.tmpFxPos.set(0.46, 0.42, 0.16).applyMatrix4(this.headMount.matrixWorld);
      if (this.glbActor?.socket('headTouch', zPos)) zPos.add(new THREE.Vector3(.30, .08, .10));
      this.spawnFx('z', zPos, new THREE.Vector3(0.08, 0.36, 0), 0.31, 2.3);
    }


    // One mouth-origin burst at the shared burp peak, after pose/contact updates.
    const burping = propReaction.burp > .25;
    if (burping && !this.burpFxActive) {
      if (!this.glbActor?.socket('mouth', this.tmpFxPos))
        this.tmpFxPos.set(0, -.08, .45).applyMatrix4(this.headMount.matrixWorld);
      for (let i = 0; i < 3; i++)
        this.spawnFx('bubble', this.tmpFxPos, new THREE.Vector3((i - 1) * .12, .28 + i * .06, .18), .11 + i * .025, .9);
    }
    this.burpFxActive = burping;
    const wakeAngry = this.sleepReaction.active(t);
    const caption = t < this.faintCaptionUntil ? '晕了…💫' : wakeAngry ? '还没睡够呢！' : t < this.soothedUntil ? '好啦，原谅你了' :
      propReaction.amount > 0.35 && this.propMood ? ({ coffee: '精神回来啦！', boba: '甜甜的好幸福', cola: '嗝，气泡冒出来了', energy: '元气充满！', pudding: '再来一口嘛', treat: '好吃！还想舔' }[this.propMood] ?? '') :
      typingPose.amount > 0.35 && this.typingReactions.kind ? ({ focus: '认真陪你打字', groove: '跟着节奏摇摆', excited: '越打越起劲！', grumpy: '爪爪忙不过来啦' }[this.typingReactions.kind]) : '';
    this.updateCaption(caption, wakeAngry);

    for (let i = this.fxList.length - 1; i >= 0; i--) {
      const fx = this.fxList[i];
      const u = (t - fx.t0) / fx.dur;
      if (u >= 1) {
        this.scene.remove(fx.sprite);
        fx.sprite.material.dispose();
        this.fxList.splice(i, 1);
        continue;
      }
      fx.sprite.position.addScaledVector(fx.vel, dt);
      if (fx.kind === 'z') {
        fx.sprite.position.x = fx.baseX + Math.sin(u * Math.PI * 2.2) * 0.08 + u * 0.14;
        const sc = fx.size * (0.65 + 0.65 * u);
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = smoothstep(0, 0.18, u) * (1 - smoothstep(0.62, 1, u));
      } else if (fx.kind === 'bang') {
        const sc = fx.size * (0.55 + 0.65 * smoothstep(0, 0.4, u));
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = 1 - smoothstep(0.35, 1, u);
      } else {
        fx.vel.multiplyScalar(1 - approach(3.2, dt));
        const sc = fx.size * (0.8 + 0.9 * u);
        fx.sprite.scale.set(sc, sc, 1);
        fx.sprite.material.opacity = (1 - u) * 0.85;
      }
    }
  }
}
