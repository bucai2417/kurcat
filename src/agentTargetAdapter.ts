import type { AgentCompanionTarget } from './agentCompanion';
import type { KuroCatEngine } from './catEngine';
import type { KuroCatEngine3D } from './catEngine3d';

/**
 * Bridges the upstream AI-companion target interface onto DIY-Cat's two very different engines.
 *
 * The 3D engine exposes most demo triggers directly; the 2D engine (rewritten from upstream,
 * with no curious/cross/happy state machine) is mapped onto its existing idle actions and
 * mood meter. Every method reads the live engine at call time so switching 2D/3D mid-session
 * keeps working without rebuilding the controller.
 */
export interface AgentTargetDeps {
  is3d: () => boolean;
  get2d: () => KuroCatEngine | null;
  get3d: () => KuroCatEngine3D | null;
}

const ENTER_VK = 0x0d;

export function createAgentTarget(deps: AgentTargetDeps): AgentCompanionTarget {
  const pressEnter = (engine: KuroCatEngine | KuroCatEngine3D) => {
    engine.onKeyDown(ENTER_VK, false);
    window.setTimeout(() => engine.onKeyUp(ENTER_VK), 150);
  };

  return {
    onKeyDown(vk: number, repeat = false) {
      if (deps.is3d()) deps.get3d()?.onKeyDown(vk, repeat);
      else deps.get2d()?.onKeyDown(vk, repeat);
    },
    onKeyUp(vk: number) {
      if (deps.is3d()) deps.get3d()?.onKeyUp(vk);
      else deps.get2d()?.onKeyUp(vk);
    },
    triggerCuriousDemo(durationMs = 3500) {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerCuriousDemo(durationMs / 1000);
        return;
      }
      deps.get2d()?.triggerIdleAction('tilt');
    },
    triggerCrossDemo() {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerCrossDemo();
        return;
      }
      deps.get2d()?.setMoodMeter(0.96, undefined);
    },
    triggerSleepDemo() {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerSleepDemo();
        return;
      }
      deps.get2d()?.triggerIdleAction('nap');
    },
    triggerHappyDemo(_durationMs = 2600) {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerIdleAction('cuddle');
        return;
      }
      deps.get2d()?.triggerIdleAction('cuddle');
    },
    triggerBoopDemo() {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerIdleAction('tilt');
        return;
      }
      deps.get2d()?.triggerIdleAction('tilt');
    },
    triggerChinScratchDemo(_durationMs = 2800) {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerIdleAction('cuddle');
        return;
      }
      deps.get2d()?.triggerIdleAction('cuddle');
    },
    triggerDizzyDemo(_durationMs = 3800) {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.setMoodMeter(undefined, 1);
        return;
      }
      deps.get2d()?.setMoodMeter(undefined, 1);
    },
    triggerWakeDemo() {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerCuriousDemo(1.5);
        return;
      }
      const e2 = deps.get2d();
      if (e2) pressEnter(e2);
    },
    triggerTailPatDemo() {
      const e3 = deps.get3d();
      if (deps.is3d() && e3) {
        e3.triggerTailPatDemo();
        return;
      }
      const e2 = deps.get2d();
      if (e2) pressEnter(e2);
    },
  };
}
