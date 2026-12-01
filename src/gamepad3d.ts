// Sculpted desktop Pro Controller + cat-paw / tail limb grip targets.
// Self-contained port of the upstream KuroCat gamepad so the 3D engine can show a
// real controller the cat holds and operates while "gamepad mode" is active.
import * as THREE from 'three';
import { GAMEPAD_BTN, type GamepadInputState } from './gamepadTypes';
import { approach, clamp, smoothstep, mergeStaticGeometries } from './keyboard3d';

const GP_TOP = 0.145;
const GP_BODY_SCALE = 1.30;

// ---- Canvas textures (cached) --------------------------------------------------
const texCache = new Map<string, THREE.CanvasTexture>();

function makeSoftShadowTexture(): THREE.CanvasTexture {
  const key = 'gp:shadow';
  const hit = texCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(64, 64, 8, 64, 64, 62);
  grad.addColorStop(0, 'rgba(0,0,0,0.55)');
  grad.addColorStop(0.6, 'rgba(0,0,0,0.22)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  texCache.set(key, tex);
  return tex;
}

function makeBtnLetterTexture(letter: 'A' | 'B' | 'X' | 'Y', bgHex: string, fgHex: string): THREE.CanvasTexture {
  const key = `gp:btn:${letter}`;
  const hit = texCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d')!;
  g.fillStyle = bgHex;
  g.fillRect(0, 0, 64, 64);
  const grad = g.createRadialGradient(24, 20, 4, 32, 32, 34);
  grad.addColorStop(0, 'rgba(255,255,255,0.34)');
  grad.addColorStop(1, 'rgba(0,0,0,0.12)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  g.font = '900 38px "Segoe UI", system-ui, sans-serif';
  g.fillStyle = fgHex;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(letter, 32, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  texCache.set(key, tex);
  return tex;
}

function drawRoundedRect2D(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + rad, y);
  g.arcTo(x + w, y, x + w, y + h, rad);
  g.arcTo(x + w, y + h, x, y + h, rad);
  g.arcTo(x, y + h, x, y, rad);
  g.arcTo(x, y, x + w, y, rad);
  g.closePath();
}

function makeShoulderPillTexture(label: 'LB' | 'RB' | 'LT' | 'RT', isTrigger: boolean): THREE.CanvasTexture {
  const key = `gp:shpill:${label}`;
  const hit = texCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = 160;
  c.height = 76;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, 160, 76);
  const fill = isTrigger ? '#ff6b2b' : '#22d3ee';
  const stroke = isTrigger ? '#7c2d12' : '#0c4a6e';
  const hi = isTrigger ? '#ffedd5' : '#e0f2fe';
  const fg = isTrigger ? '#ffffff' : '#082f49';
  drawRoundedRect2D(g, 8, 8, 144, 60, 26);
  g.fillStyle = stroke;
  g.fill();
  drawRoundedRect2D(g, 13, 13, 134, 50, 22);
  g.fillStyle = fill;
  g.fill();
  const grad = g.createLinearGradient(0, 13, 0, 63);
  grad.addColorStop(0, 'rgba(255,255,255,0.34)');
  grad.addColorStop(0.55, 'rgba(255,255,255,0.0)');
  grad.addColorStop(1, 'rgba(0,0,0,0.16)');
  g.fillStyle = grad;
  g.fill();
  g.lineWidth = 2.5;
  g.strokeStyle = hi;
  g.stroke();
  g.font = '900 36px "Segoe UI", system-ui, sans-serif';
  g.fillStyle = fg;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(label, 80, isTrigger ? 35 : 39);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  texCache.set(key, tex);
  return tex;
}

// ---- Geometry helpers ----------------------------------------------------------
function makeContourShape(scaleX = 1, scaleZ = 1): THREE.Shape {
  const sx = (v: number) => v * scaleX;
  const sz = (v: number) => v * scaleZ;
  const s = new THREE.Shape();
  s.moveTo(0, sz(-0.295));
  s.bezierCurveTo(sx(0.16), sz(-0.295), sx(0.28), sz(-0.335), sx(0.42), sz(-0.305));
  s.bezierCurveTo(sx(0.55), sz(-0.275), sx(0.61), sz(-0.14), sx(0.64), sz(0.04));
  s.bezierCurveTo(sx(0.675), sz(0.22), sx(0.66), sz(0.41), sx(0.535), sz(0.45));
  s.bezierCurveTo(sx(0.43), sz(0.48), sx(0.35), sz(0.39), sx(0.295), sz(0.255));
  s.bezierCurveTo(sx(0.24), sz(0.165), sx(0.145), sz(0.155), 0, sz(0.155));
  s.bezierCurveTo(sx(-0.145), sz(0.155), sx(-0.24), sz(0.165), sx(-0.295), sz(0.255));
  s.bezierCurveTo(sx(-0.35), sz(0.39), sx(-0.43), sz(0.48), sx(-0.535), sz(0.45));
  s.bezierCurveTo(sx(-0.66), sz(0.41), sx(-0.675), sz(0.22), sx(-0.64), sz(0.04));
  s.bezierCurveTo(sx(-0.61), sz(-0.14), sx(-0.55), sz(-0.275), sx(-0.42), sz(-0.305));
  s.bezierCurveTo(sx(-0.28), sz(-0.335), sx(-0.16), sz(-0.295), 0, sz(-0.295));
  return s;
}

function makeCurvedBumperGeo(side: -1 | 1): THREE.ExtrudeGeometry {
  const s = new THREE.Shape();
  const x = (v: number) => side * v;
  if (side > 0) {
    s.moveTo(x(0.145), -0.296);
    s.bezierCurveTo(x(0.24), -0.324, x(0.36), -0.326, x(0.475), -0.285);
    s.quadraticCurveTo(x(0.505), -0.272, x(0.495), -0.242);
    s.bezierCurveTo(x(0.37), -0.268, x(0.24), -0.266, x(0.15), -0.252);
    s.quadraticCurveTo(x(0.125), -0.256, x(0.145), -0.296);
  } else {
    s.moveTo(x(0.145), -0.296);
    s.quadraticCurveTo(x(0.125), -0.256, x(0.15), -0.252);
    s.bezierCurveTo(x(0.24), -0.266, x(0.37), -0.268, x(0.495), -0.242);
    s.quadraticCurveTo(x(0.505), -0.272, x(0.475), -0.285);
    s.bezierCurveTo(x(0.36), -0.326, x(0.24), -0.324, x(0.145), -0.296);
  }
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: 0.044,
    bevelEnabled: true,
    bevelThickness: 0.011,
    bevelSize: 0.010,
    bevelSegments: 3,
    curveSegments: 14,
  });
  geo.rotateX(Math.PI / 2);
  return geo;
}

function makeCurvedTriggerGeo(side: -1 | 1): THREE.ExtrudeGeometry {
  const s = new THREE.Shape();
  const x = (v: number) => side * v;
  if (side > 0) {
    s.moveTo(x(0.225), -0.295);
    s.bezierCurveTo(x(0.28), -0.312, x(0.39), -0.310, x(0.445), -0.282);
    s.bezierCurveTo(x(0.455), -0.352, x(0.425), -0.415, x(0.335), -0.418);
    s.bezierCurveTo(x(0.250), -0.415, x(0.215), -0.358, x(0.225), -0.295);
  } else {
    s.moveTo(x(0.225), -0.295);
    s.bezierCurveTo(x(0.215), -0.358, x(0.250), -0.415, x(0.335), -0.418);
    s.bezierCurveTo(x(0.425), -0.415, x(0.455), -0.352, x(0.445), -0.282);
    s.bezierCurveTo(x(0.39), -0.310, x(0.28), -0.312, x(0.225), -0.295);
  }
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: 0.056,
    bevelEnabled: true,
    bevelThickness: 0.012,
    bevelSize: 0.010,
    bevelSegments: 3,
    curveSegments: 14,
  });
  geo.rotateX(Math.PI / 2);
  geo.translate(0, 0, 0.310);
  return geo;
}

function makeRoundedSlab(w: number, d: number, h: number, r: number): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  const hw = w / 2;
  const hd = d / 2;
  const rad = Math.min(r, hw, hd);
  shape.moveTo(-hw + rad, -hd);
  shape.lineTo(hw - rad, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + rad);
  shape.lineTo(hw, hd - rad);
  shape.quadraticCurveTo(hw, hd, hw - rad, hd);
  shape.lineTo(-hw + rad, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - rad);
  shape.lineTo(-hw, -hd + rad);
  shape.quadraticCurveTo(-hw, -hd, -hw + rad, -hd);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: h,
    bevelEnabled: true,
    bevelThickness: h * 0.18,
    bevelSize: h * 0.18,
    bevelSegments: 2,
    curveSegments: 8,
  });
  geo.rotateX(-Math.PI / 2);
  return geo;
}

interface ShoulderPair {
  side: -1 | 1;
  bumperGroup: THREE.Group;
  bumperMat: THREE.MeshBasicMaterial;
  bumperAccentMat: THREE.MeshBasicMaterial;
  triggerPivot: THREE.Group;
  triggerMat: THREE.MeshBasicMaterial;
  bBadgeGroup: THREE.Group;
  bBadgeMat: THREE.MeshBasicMaterial;
  tBadgeGroup: THREE.Group;
  tBadgeMat: THREE.MeshBasicMaterial;
  tGaugeFill: THREE.Mesh;
}

export class Gamepad3D {
  public readonly group = new THREE.Group();
  private readonly body = new THREE.Group();
  private readonly rig = new THREE.Group();
  private readonly home = new THREE.Vector3(0.0, 0.015, 1.08);

  private readonly leftStick = new THREE.Group();
  private readonly rightStick = new THREE.Group();
  private readonly leftStickCapMat = new THREE.MeshBasicMaterial({ color: '#4d566b' });
  private readonly rightStickCapMat = new THREE.MeshBasicMaterial({ color: '#4d566b' });
  private readonly homeLedMat = new THREE.MeshBasicMaterial({ color: '#d4f044' });
  private shoulderL!: ShoulderPair;
  private shoulderR!: ShoulderPair;
  private dpadMeshes!: Record<'up' | 'down' | 'left' | 'right', { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseY: number }>;
  private readonly faceBtns: Array<{
    bit: number;
    group: THREE.Group;
    sideMat: THREE.MeshBasicMaterial;
    topMat: THREE.MeshBasicMaterial;
    baseColor: THREE.Color;
    baseY: number;
  }> = [];
  private backBtn!: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseY: number };
  private startBtn!: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseY: number };

  private target: GamepadInputState = { lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0, buttons: 0 };
  private smLx = 0;
  private smLy = 0;
  private smRx = 0;
  private smRy = 0;
  private smLt = 0;
  private smRt = 0;
  private readonly btnAnim = new Float32Array(12);
  private clock = 0;
  private bounce = 0;
  private tapL = 0;
  private tapR = 0;
  private prevButtons = 0;
  private prevLtActive = false;
  private prevRtActive = false;

  private readonly baseDark = new THREE.Color('#282d3a');
  private readonly bumperDark = new THREE.Color('#343c4e');
  private readonly bumperActive = new THREE.Color('#22d3ee');
  private readonly triggerDark = new THREE.Color('#202634');
  private readonly triggerActive = new THREE.Color('#ff6b2b');
  private readonly stickRimIdle = new THREE.Color('#4d566b');
  private readonly hitColor = new THREE.Color('#d4f044');
  private readonly whiteColor = new THREE.Color('#ffffff');

  public readonly active = { value: false };

  constructor() {
    this.build();
    this.group.position.copy(this.home);
    this.group.visible = false;
  }

  public isActive(): boolean {
    return this.active.value;
  }

  public setActive(active: boolean): void {
    const next = Boolean(active);
    if (this.active.value === next) return;
    this.active.value = next;
    this.group.visible = next;
    if (!next) this.target = { lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0, buttons: 0 };
  }

  public setHome(x: number, z: number): void {
    this.home.set(x, 0.015, z);
    this.group.position.copy(this.home);
  }

  public setState(state: GamepadInputState): void {
    const nextBtns = (Number(state.buttons) || 0) & 0xffff;
    const newlyPressed = nextBtns & ~this.prevButtons;
    this.prevButtons = nextBtns;
    const nextLt = clamp(Number(state.lt) || 0, 0, 1);
    const nextRt = clamp(Number(state.rt) || 0, 0, 1);
    const ltNow = nextLt > 0.18;
    const rtNow = nextRt > 0.18;
    const ltNew = ltNow && !this.prevLtActive;
    const rtNew = rtNow && !this.prevRtActive;
    this.prevLtActive = ltNow;
    this.prevRtActive = rtNow;

    if ((newlyPressed & (GAMEPAD_BTN.A | GAMEPAD_BTN.B | GAMEPAD_BTN.X | GAMEPAD_BTN.Y | GAMEPAD_BTN.RB)) !== 0 || rtNew) {
      this.tapL = 1;
      this.bounce = Math.min(1, this.bounce + 0.55);
    }
    if ((newlyPressed & (GAMEPAD_BTN.UP | GAMEPAD_BTN.DOWN | GAMEPAD_BTN.LEFT | GAMEPAD_BTN.RIGHT | GAMEPAD_BTN.LB)) !== 0 || ltNew) {
      this.tapR = 1;
      this.bounce = Math.min(1, this.bounce + 0.55);
    }

    this.target.lx = clamp(Number(state.lx) || 0, -1, 1);
    this.target.ly = clamp(Number(state.ly) || 0, -1, 1);
    this.target.rx = clamp(Number(state.rx) || 0, -1, 1);
    this.target.ry = clamp(Number(state.ry) || 0, -1, 1);
    this.target.lt = nextLt;
    this.target.rt = nextRt;
    this.target.buttons = nextBtns;
  }

  /** True while a stick is being pushed (used to gate the cat's lean). */
  public stickMagnitude(): number {
    return Math.hypot(this.smLx, this.smRx);
  }

  /** Smoothed horizontal stick deflection (-1..1) for body lean. */
  public stickX(): number {
    return this.smLx;
  }

  /**
   * Plan A: paw + tail targets in world space.
   * - leftOut (cat's RIGHT hand) presses ABXY / Right Stick / RB·RT
   * - rightOut (cat's LEFT hand) presses Left Stick / D-Pad / LB·LT
   * - tailOut (signature 3rd hand) covers the 3rd simultaneous control
   */
  public limbTargets(
    leftOut: THREE.Vector3,
    rightOut: THREE.Vector3,
    tailOut: THREE.Vector3,
  ): { tailActive: boolean; leftPressed: boolean; rightPressed: boolean } {
    this.group.updateMatrixWorld(false);
    this.body.updateMatrixWorld(false);
    this.rig.updateMatrixWorld(false);
    this.leftStick.updateMatrixWorld(false);
    this.rightStick.updateMatrixWorld(false);

    const btns = this.target.buttons;
    const lsActive = Math.hypot(this.smLx, this.smLy) > 0.05;
    const rsActive = Math.hypot(this.smRx, this.smRy) > 0.05;
    const dpadBits = btns & (GAMEPAD_BTN.UP | GAMEPAD_BTN.DOWN | GAMEPAD_BTN.LEFT | GAMEPAD_BTN.RIGHT);
    const dpadActive = dpadBits !== 0;
    const abxyBits = btns & (GAMEPAD_BTN.A | GAMEPAD_BTN.B | GAMEPAD_BTN.X | GAMEPAD_BTN.Y);
    const abxyActive = abxyBits !== 0;
    const lbActive = (btns & GAMEPAD_BTN.LB) !== 0;
    const rbActive = (btns & GAMEPAD_BTN.RB) !== 0;
    const ltActive = this.smLt > 0.08;
    const rtActive = this.smRt > 0.08;
    const menuBits = btns & (GAMEPAD_BTN.START | GAMEPAD_BTN.BACK);

    const dpadLocal = (out: THREE.Vector3) => {
      let dx = 0;
      let dz = 0;
      let n = 0;
      if (btns & GAMEPAD_BTN.UP) { dz -= 0.058; n++; }
      if (btns & GAMEPAD_BTN.DOWN) { dz += 0.058; n++; }
      if (btns & GAMEPAD_BTN.LEFT) { dx -= 0.058; n++; }
      if (btns & GAMEPAD_BTN.RIGHT) { dx += 0.058; n++; }
      if (n > 0) { dx /= n; dz /= n; }
      return out.set(-0.165 + dx, GP_TOP + 0.044, 0.105 + dz);
    };
    const abxyLocal = (out: THREE.Vector3) => {
      let dx = 0;
      let dz = 0;
      let n = 0;
      if (btns & GAMEPAD_BTN.A) { dz += 0.094; n++; }
      if (btns & GAMEPAD_BTN.B) { dx += 0.094; n++; }
      if (btns & GAMEPAD_BTN.X) { dx -= 0.094; n++; }
      if (btns & GAMEPAD_BTN.Y) { dz -= 0.094; n++; }
      if (n > 0) { dx /= n; dz /= n; }
      return out.set(0.335 + dx, GP_TOP + 0.048, -0.045 + dz);
    };

    let rightPressed = false;
    let rightBusyOnFace = false;
    if (lsActive) {
      rightOut.set(0, 0.112, 0).applyMatrix4(this.leftStick.matrixWorld);
      rightPressed = true;
      rightBusyOnFace = true;
    } else if (dpadActive) {
      const hop = Math.sin(this.tapR * Math.PI) * 0.085;
      dpadLocal(rightOut);
      rightOut.y += hop;
      rightOut.applyMatrix4(this.rig.matrixWorld);
      rightPressed = true;
      rightBusyOnFace = true;
    } else if (lbActive || ltActive) {
      const hop = Math.sin(this.tapR * Math.PI) * 0.06;
      const aimLt = ltActive && !lbActive;
      rightOut
        .set(-0.335, GP_TOP + (aimLt ? -0.010 : 0.025) + hop, aimLt ? -0.370 : -0.308)
        .applyMatrix4(this.rig.matrixWorld);
      rightPressed = true;
    } else {
      rightOut.set(-0.36, GP_TOP + 0.095, 0.06).applyMatrix4(this.rig.matrixWorld);
    }

    let leftPressed = false;
    let leftBusyOnFace = false;
    if (abxyActive) {
      const hop = Math.sin(this.tapL * Math.PI) * 0.095;
      abxyLocal(leftOut);
      leftOut.y += hop;
      leftOut.applyMatrix4(this.rig.matrixWorld);
      leftPressed = true;
      leftBusyOnFace = true;
    } else if (rsActive) {
      leftOut.set(0, 0.112, 0).applyMatrix4(this.rightStick.matrixWorld);
      leftPressed = true;
      leftBusyOnFace = true;
    } else if (rbActive || rtActive) {
      const hop = Math.sin(this.tapL * Math.PI) * 0.06;
      const aimRt = rtActive && !rbActive;
      leftOut
        .set(0.335, GP_TOP + (aimRt ? -0.010 : 0.025) + hop, aimRt ? -0.370 : -0.308)
        .applyMatrix4(this.rig.matrixWorld);
      leftPressed = true;
    } else {
      leftOut.set(0.36, GP_TOP + 0.075, 0.06).applyMatrix4(this.rig.matrixWorld);
    }

    let tailActive = false;
    if ((ltActive || lbActive) && (rightBusyOnFace || leftBusyOnFace)) {
      tailOut
        .set(-0.335, GP_TOP + (ltActive ? -0.012 : 0.025), ltActive ? -0.382 : -0.312)
        .applyMatrix4(this.rig.matrixWorld);
      tailActive = true;
    } else if ((rtActive || rbActive) && leftBusyOnFace) {
      tailOut
        .set(0.335, GP_TOP + (rtActive ? -0.012 : 0.025), rtActive ? -0.382 : -0.312)
        .applyMatrix4(this.rig.matrixWorld);
      tailActive = true;
    } else if (dpadActive && lsActive) {
      dpadLocal(tailOut).applyMatrix4(this.rig.matrixWorld);
      tailActive = true;
    } else if (rsActive && abxyActive) {
      tailOut.set(0, 0.112, 0).applyMatrix4(this.rightStick.matrixWorld);
      tailActive = true;
    } else if (menuBits !== 0) {
      const mx = (menuBits & GAMEPAD_BTN.START) !== 0 ? 0.112 : -0.112;
      tailOut.set(mx, GP_TOP + 0.026, -0.088).applyMatrix4(this.rig.matrixWorld);
      tailActive = true;
    }

    return { tailActive, leftPressed, rightPressed };
  }

  public update(dt: number): void {
    if (!this.active.value) return;
    this.clock += dt;
    const stickStep = approach(32, dt);
    this.smLx += (this.target.lx - this.smLx) * stickStep;
    this.smLy += (this.target.ly - this.smLy) * stickStep;
    this.smRx += (this.target.rx - this.smRx) * stickStep;
    this.smRy += (this.target.ry - this.smRy) * stickStep;
    this.smLt += (this.target.lt - this.smLt) * stickStep;
    this.smRt += (this.target.rt - this.smRt) * stickStep;

    const btnDownStep = approach(48, dt);
    const btnUpStep = approach(20, dt);
    let anyBtnEnergy = 0;
    for (let i = 0; i < 12; i++) {
      const down = (this.target.buttons & (1 << i)) !== 0 ? 1 : 0;
      const cur = this.btnAnim[i];
      const next = cur + (down - cur) * (down ? btnDownStep : btnUpStep);
      this.btnAnim[i] = !down && next < 0.002 ? 0 : next;
      if (this.btnAnim[i] > anyBtnEnergy) anyBtnEnergy = this.btnAnim[i];
    }

    this.leftStick.rotation.set(-this.smLy * 0.48, 0, -this.smLx * 0.48);
    this.rightStick.rotation.set(-this.smRy * 0.48, 0, -this.smRx * 0.48);
    const lMag = clamp(Math.hypot(this.smLx, this.smLy), 0, 1);
    const rMag = clamp(Math.hypot(this.smRx, this.smRy), 0, 1);
    this.leftStickCapMat.color.copy(this.stickRimIdle).lerp(this.hitColor, lMag * 0.85);
    this.rightStickCapMat.color.copy(this.stickRimIdle).lerp(this.hitColor, rMag * 0.85);

    const syncDpad = (part: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseY: number }, amt: number) => {
      part.mesh.position.y = part.baseY - amt * 0.015;
      part.mat.color.copy(this.baseDark).lerp(this.hitColor, amt * 0.92);
    };
    syncDpad(this.dpadMeshes.up, this.btnAnim[6]);
    syncDpad(this.dpadMeshes.down, this.btnAnim[7]);
    syncDpad(this.dpadMeshes.left, this.btnAnim[8]);
    syncDpad(this.dpadMeshes.right, this.btnAnim[9]);

    for (let i = 0; i < this.faceBtns.length; i++) {
      const fb = this.faceBtns[i];
      const amt = this.btnAnim[i];
      fb.group.position.y = fb.baseY - amt * 0.022;
      fb.sideMat.color.copy(fb.baseColor).lerp(this.whiteColor, amt * 0.55);
      fb.topMat.color.copy(this.whiteColor).lerp(this.hitColor, amt * 0.35);
    }

    this.backBtn.mesh.position.y = this.backBtn.baseY - this.btnAnim[11] * 0.010;
    this.backBtn.mat.color.copy(this.baseDark).lerp(this.hitColor, this.btnAnim[11] * 0.9);
    this.startBtn.mesh.position.y = this.startBtn.baseY - this.btnAnim[10] * 0.010;
    this.startBtn.mat.color.copy(this.baseDark).lerp(this.hitColor, this.btnAnim[10] * 0.9);

    const syncShoulderPair = (pair: ShoulderPair, bAmt: number, tAmt: number) => {
      pair.bumperGroup.position.set(0, GP_TOP + 0.002 - bAmt * 0.012, -0.018 + bAmt * 0.028);
      pair.bumperMat.color.copy(this.bumperDark).lerp(this.bumperActive, bAmt * 0.96);
      pair.bumperAccentMat.color.set(bAmt > 0.10 ? '#e0f2fe' : '#58657f');
      pair.triggerPivot.position.set(0, GP_TOP - 0.050 - tAmt * 0.008, -0.315 + tAmt * 0.032);
      pair.triggerPivot.rotation.x = tAmt * 0.42;
      pair.triggerMat.color.copy(this.triggerDark).lerp(this.triggerActive, tAmt * 0.98);

      const both = bAmt > 0.08 && tAmt > 0.08;
      const bShow = bAmt > 0.06;
      pair.bBadgeGroup.visible = bShow;
      if (bShow) {
        const pop = smoothstep(0.06, 0.28, bAmt);
        pair.bBadgeMat.opacity = pop;
        pair.bBadgeGroup.scale.setScalar(0.84 + 0.20 * pop);
        pair.bBadgeGroup.position.set(pair.side * 0.335, GP_TOP + (both ? 0.105 : 0.052) + pop * 0.022, -0.455);
      }
      const tShow = tAmt > 0.06;
      pair.tBadgeGroup.visible = tShow;
      if (tShow) {
        const pop = smoothstep(0.06, 0.28, tAmt);
        pair.tBadgeMat.opacity = pop;
        pair.tBadgeGroup.scale.setScalar(0.84 + 0.20 * pop);
        pair.tBadgeGroup.position.set(pair.side * 0.335, GP_TOP + (both ? -0.036 : 0.015) - pop * 0.014, -0.495);
        const fill = clamp(tAmt, 0.08, 1);
        const fullW = 0.192;
        pair.tGaugeFill.scale.set(fill, 1, 1);
        pair.tGaugeFill.position.x = (fullW * (1 - fill)) * 0.5;
      }
    };
    syncShoulderPair(this.shoulderL, this.btnAnim[4], this.smLt);
    syncShoulderPair(this.shoulderR, this.btnAnim[5], this.smRt);

    const ledPulse = 0.72 + 0.16 * Math.sin(this.clock * 3.4) + anyBtnEnergy * 0.28;
    this.homeLedMat.color.copy(this.hitColor).multiplyScalar(clamp(ledPulse, 0.55, 1.0));

    this.bounce = Math.max(0, this.bounce - dt * 5.2);
    this.tapL = Math.max(0, this.tapL - dt * 8.5);
    this.tapR = Math.max(0, this.tapR - dt * 8.5);
    const squash = this.bounce * 0.055;
    this.body.position.set(0, 0.015 - squash * 0.14, 0.0);
    this.body.scale.set(GP_BODY_SCALE * (1 + squash * 0.25), GP_BODY_SCALE * (1 - squash), GP_BODY_SCALE * (1 + squash * 0.20));
    this.body.rotation.set(0.14, 0, 0);
  }

  // ---- Build -------------------------------------------------------------------
  private build(): void {
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(2.24, 1.52),
      new THREE.MeshBasicMaterial({ map: makeSoftShadowTexture(), transparent: true, depthWrite: false, opacity: 0.72 }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.set(0, 0.002, 0.04);
    this.group.add(shadow);

    this.body.position.set(0, 0.015, 0.0);
    this.body.rotation.set(0.12, 0, 0);
    this.body.scale.setScalar(GP_BODY_SCALE);
    this.rig.rotation.y = Math.PI;
    this.body.add(this.rig);
    this.group.add(this.body);

    const lowerGeo = new THREE.ExtrudeGeometry(makeContourShape(1.0, 1.0), {
      depth: 0.092, bevelEnabled: true, bevelThickness: 0.022, bevelSize: 0.020, bevelSegments: 3, curveSegments: 16,
    });
    lowerGeo.rotateX(Math.PI / 2);
    lowerGeo.translate(0, 0.118, 0);
    const faceGeo = new THREE.ExtrudeGeometry(makeContourShape(0.94, 0.94), {
      depth: 0.022, bevelEnabled: true, bevelThickness: 0.012, bevelSize: 0.011, bevelSegments: 2, curveSegments: 16,
    });
    faceGeo.rotateX(Math.PI / 2);
    faceGeo.translate(0, GP_TOP - 0.012, 0);

    const gripLGeo = new THREE.CapsuleGeometry(0.056, 0.22, 6, 12);
    gripLGeo.rotateX(Math.PI / 2);
    gripLGeo.rotateY(-0.24);
    gripLGeo.scale(0.85, 0.55, 1.0);
    gripLGeo.translate(-0.555, GP_TOP - 0.032, 0.22);
    const gripRGeo = new THREE.CapsuleGeometry(0.056, 0.22, 6, 12);
    gripRGeo.rotateX(Math.PI / 2);
    gripRGeo.rotateY(0.24);
    gripRGeo.scale(0.85, 0.55, 1.0);
    gripRGeo.translate(0.555, GP_TOP - 0.032, 0.22);

    const socketWellL = new THREE.CylinderGeometry(0.114, 0.104, 0.012, 22);
    socketWellL.translate(-0.335, GP_TOP - 0.002, -0.045);
    const socketWellR = new THREE.CylinderGeometry(0.114, 0.104, 0.012, 22);
    socketWellR.translate(0.165, GP_TOP - 0.002, 0.105);
    const socketRimL = new THREE.TorusGeometry(0.116, 0.010, 8, 22);
    socketRimL.rotateX(Math.PI / 2);
    socketRimL.translate(-0.335, GP_TOP + 0.004, -0.045);
    const socketRimR = new THREE.TorusGeometry(0.116, 0.010, 8, 22);
    socketRimR.rotateX(Math.PI / 2);
    socketRimR.translate(0.165, GP_TOP + 0.004, 0.105);
    const dpadDish = new THREE.CylinderGeometry(0.112, 0.112, 0.006, 22);
    dpadDish.translate(-0.165, GP_TOP + 0.001, 0.105);
    const dpadHub = new THREE.BoxGeometry(0.056, 0.026, 0.056);
    dpadHub.translate(-0.165, GP_TOP + 0.014, 0.105);
    const homeBezel = new THREE.CylinderGeometry(0.044, 0.048, 0.010, 18);
    homeBezel.translate(0, GP_TOP + 0.005, -0.095);

    const staticParts: Array<{ geo: THREE.BufferGeometry; color: string }> = [
      { geo: lowerGeo, color: '#222631' },
      { geo: faceGeo, color: '#f3f2eb' },
      { geo: gripLGeo, color: '#2d3240' },
      { geo: gripRGeo, color: '#2d3240' },
      { geo: socketWellL, color: '#1b1f29' },
      { geo: socketWellR, color: '#1b1f29' },
      { geo: socketRimL, color: '#9ba5b8' },
      { geo: socketRimR, color: '#9ba5b8' },
      { geo: dpadDish, color: '#dad8cf' },
      { geo: dpadHub, color: '#242936' },
      { geo: homeBezel, color: '#252a36' },
    ];

    const abxySpecs: Array<{ bit: number; letter: 'A' | 'B' | 'X' | 'Y'; dx: number; dz: number; bg: string; fg: string }> = [
      { bit: GAMEPAD_BTN.A, letter: 'A', dx: 0, dz: 0.094, bg: '#22c55e', fg: '#ffffff' },
      { bit: GAMEPAD_BTN.B, letter: 'B', dx: 0.094, dz: 0, bg: '#ef4444', fg: '#ffffff' },
      { bit: GAMEPAD_BTN.X, letter: 'X', dx: -0.094, dz: 0, bg: '#3b82f6', fg: '#ffffff' },
      { bit: GAMEPAD_BTN.Y, letter: 'Y', dx: 0, dz: -0.094, bg: '#facc15', fg: '#1e222d' },
    ];
    for (const ab of abxySpecs) {
      const collar = new THREE.CylinderGeometry(0.048, 0.050, 0.008, 18);
      collar.translate(0.335 + ab.dx, GP_TOP + 0.003, -0.045 + ab.dz);
      staticParts.push({ geo: collar, color: '#252a36' });
    }
    const merged = mergeStaticGeometries(staticParts);
    for (const p of staticParts) p.geo.dispose();
    const shell = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ vertexColors: true }));
    this.rig.add(shell);

    const homeLed = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.034, 0.012, 18), this.homeLedMat);
    homeLed.position.set(0, GP_TOP + 0.009, -0.095);
    this.rig.add(homeLed);

    const makeMiniPill = (x: number) => {
      const mat = new THREE.MeshBasicMaterial({ color: '#282d3a' });
      const geo = makeRoundedSlab(0.056, 0.024, 0.016, 0.010);
      const mesh = new THREE.Mesh(geo, mat);
      const baseY = GP_TOP + 0.002;
      mesh.position.set(x, baseY, -0.088);
      this.rig.add(mesh);
      return { mesh, mat, baseY };
    };
    this.backBtn = makeMiniPill(-0.112);
    this.startBtn = makeMiniPill(0.112);

    const usbPort = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.022, 0.018), new THREE.MeshBasicMaterial({ color: '#141822' }));
    usbPort.position.set(0, GP_TOP - 0.044, -0.312);
    this.rig.add(usbPort);

    const buildShoulderPair = (side: -1 | 1, bumperLabel: 'LB' | 'RB', triggerLabel: 'LT' | 'RT'): ShoulderPair => {
      const bumperMat = new THREE.MeshBasicMaterial({ color: '#343c4e' });
      const bumperGroup = new THREE.Group();
      bumperGroup.position.set(0, GP_TOP + 0.002, -0.018);
      bumperGroup.add(new THREE.Mesh(makeCurvedBumperGeo(side), bumperMat));
      const bumperAccentMat = new THREE.MeshBasicMaterial({ color: '#58657f' });
      const bumperStrip = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.008, 0.012), bumperAccentMat);
      bumperStrip.position.set(side * 0.315, -0.016, -0.314);
      bumperStrip.rotation.y = -side * 0.08;
      bumperGroup.add(bumperStrip);

      const triggerMat = new THREE.MeshBasicMaterial({ color: '#202634' });
      const triggerPivot = new THREE.Group();
      triggerPivot.position.set(0, GP_TOP - 0.050, -0.315);
      const triggerMesh = new THREE.Mesh(makeCurvedTriggerGeo(side), triggerMat);
      triggerMesh.rotation.x = 0.24;
      triggerPivot.add(triggerMesh);

      const bBadgeGroup = new THREE.Group();
      bBadgeGroup.position.set(side * 0.335, GP_TOP + 0.052, -0.455);
      bBadgeGroup.rotation.set(0.42, 0, 0);
      bBadgeGroup.visible = false;
      const bBadgeGeo = new THREE.PlaneGeometry(0.28, 0.132);
      bBadgeGeo.rotateY(Math.PI);
      const bBadgeMat = new THREE.MeshBasicMaterial({
        map: makeShoulderPillTexture(bumperLabel, false), transparent: true, opacity: 0, depthTest: false, depthWrite: false,
      });
      const bBadgeMesh = new THREE.Mesh(bBadgeGeo, bBadgeMat);
      bBadgeMesh.renderOrder = 32;
      bBadgeGroup.add(bBadgeMesh);

      const tBadgeGroup = new THREE.Group();
      tBadgeGroup.position.set(side * 0.335, GP_TOP + 0.015, -0.495);
      tBadgeGroup.rotation.set(0.42, 0, 0);
      tBadgeGroup.visible = false;
      const tBadgeGeo = new THREE.PlaneGeometry(0.30, 0.144);
      tBadgeGeo.rotateY(Math.PI);
      const tBadgeMat = new THREE.MeshBasicMaterial({
        map: makeShoulderPillTexture(triggerLabel, true), transparent: true, opacity: 0, depthTest: false, depthWrite: false,
      });
      const tBadgeMesh = new THREE.Mesh(tBadgeGeo, tBadgeMat);
      tBadgeMesh.renderOrder = 33;
      tBadgeGroup.add(tBadgeMesh);

      const trackGeo = new THREE.PlaneGeometry(0.20, 0.019);
      trackGeo.rotateY(Math.PI);
      const trackMesh = new THREE.Mesh(trackGeo, new THREE.MeshBasicMaterial({
        color: '#431407', transparent: true, opacity: 0.80, depthTest: false, depthWrite: false,
      }));
      trackMesh.position.set(0, -0.044, -0.002);
      trackMesh.renderOrder = 34;
      tBadgeGroup.add(trackMesh);

      const fillGeo = new THREE.PlaneGeometry(0.192, 0.013);
      fillGeo.rotateY(Math.PI);
      const tGaugeFill = new THREE.Mesh(fillGeo, new THREE.MeshBasicMaterial({
        color: '#fef08a', transparent: true, opacity: 0.96, depthTest: false, depthWrite: false,
      }));
      tGaugeFill.position.set(0, -0.044, -0.003);
      tGaugeFill.renderOrder = 35;
      tBadgeGroup.add(tGaugeFill);

      this.rig.add(bumperGroup, triggerPivot, bBadgeGroup, tBadgeGroup);
      return { side, bumperGroup, bumperMat, bumperAccentMat, triggerPivot, triggerMat, bBadgeGroup, bBadgeMat, tBadgeGroup, tBadgeMat, tGaugeFill };
    };
    this.shoulderL = buildShoulderPair(-1, 'LB', 'LT');
    this.shoulderR = buildShoulderPair(1, 'RB', 'RT');

    const populateStick = (group: THREE.Group, rimMat: THREE.MeshBasicMaterial, x: number, z: number) => {
      group.position.set(x, GP_TOP - 0.008, z);
      const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.032, 0.066, 14), new THREE.MeshBasicMaterial({ color: '#1b1f29' }));
      stem.position.y = 0.034;
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.088, 0.072, 0.030, 20), new THREE.MeshBasicMaterial({ color: '#2b3140' }));
      cap.position.y = 0.072;
      const rim = new THREE.Mesh(new THREE.TorusGeometry(0.079, 0.013, 8, 22), rimMat);
      rim.rotation.x = Math.PI / 2;
      rim.position.y = 0.086;
      const innerDish = new THREE.Mesh(new THREE.CylinderGeometry(0.064, 0.064, 0.006, 18), new THREE.MeshBasicMaterial({ color: '#212633' }));
      innerDish.position.y = 0.085;
      group.add(stem, cap, rim, innerDish);
      this.rig.add(group);
    };
    populateStick(this.leftStick, this.leftStickCapMat, -0.335, -0.045);
    populateStick(this.rightStick, this.rightStickCapMat, 0.165, 0.105);

    const makeDpadArm = (dx: number, dz: number, w: number, d: number) => {
      const mat = new THREE.MeshBasicMaterial({ color: '#282d3a' });
      const geo = makeRoundedSlab(w, d, 0.028, 0.010);
      const mesh = new THREE.Mesh(geo, mat);
      const baseY = GP_TOP + 0.002;
      mesh.position.set(-0.165 + dx, baseY, 0.105 + dz);
      this.rig.add(mesh);
      return { mesh, mat, baseY };
    };
    this.dpadMeshes = {
      up: makeDpadArm(0, -0.055, 0.056, 0.064),
      down: makeDpadArm(0, 0.055, 0.056, 0.064),
      left: makeDpadArm(-0.055, 0, 0.064, 0.056),
      right: makeDpadArm(0.055, 0, 0.064, 0.056),
    };

    const abxySideGeo = new THREE.CylinderGeometry(0.041, 0.043, 0.032, 18);
    const abxyTopGeo = new THREE.CircleGeometry(0.039, 18);
    abxyTopGeo.rotateX(-Math.PI / 2);
    for (const ab of abxySpecs) {
      const group = new THREE.Group();
      const baseY = GP_TOP + 0.018;
      group.position.set(0.335 + ab.dx, baseY, -0.045 + ab.dz);
      const sideMat = new THREE.MeshBasicMaterial({ color: ab.bg });
      const topMat = new THREE.MeshBasicMaterial({ map: makeBtnLetterTexture(ab.letter, ab.bg, ab.fg), color: '#ffffff' });
      const cyl = new THREE.Mesh(abxySideGeo.clone(), sideMat);
      const top = new THREE.Mesh(abxyTopGeo.clone(), topMat);
      top.position.y = 0.0165;
      group.add(cyl, top);
      this.rig.add(group);
      this.faceBtns.push({ bit: ab.bit, group, sideMat, topMat, baseColor: new THREE.Color(ab.bg), baseY });
    }
    abxySideGeo.dispose();
    abxyTopGeo.dispose();
  }
}
