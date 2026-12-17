interface CooldownStreakState {
  streak: number;
  lastHitAt: number;
  cleanSuccesses: number;
}

const STREAK_RESET_WINDOW_MS = 900_000;
const STREAK_RESET_SUCCESSES = 5;
const MAX_PROGRESSIVE_COOLDOWN_SEC = 600;

export class ProxyPool {
  private cursor = 0;
  private readonly cooldownUntil = new Map<string, number>();
  private readonly streakState = new Map<string, CooldownStreakState>();

  constructor(private readonly proxies: readonly string[]) {}

  get size(): number {
    return this.proxies.length;
  }

  markRateLimited(proxy: string | undefined, untilMs: number): void {
    if (!proxy) return;
    const prev = this.cooldownUntil.get(proxy) ?? 0;
    if (untilMs > prev) {
      this.cooldownUntil.set(proxy, untilMs);
    }
  }

  coolDown(
    proxy: string | undefined,
    nowMs: number,
    baseWaitSec: number,
  ): { untilMs: number; waitSec: number; streak: number } {
    if (!proxy) {
      const waitSec = Math.max(15, baseWaitSec);
      return { untilMs: nowMs + waitSec * 1000, waitSec, streak: 1 };
    }
    const prev = this.streakState.get(proxy);
    const shouldResetStreak =
      !prev ||
      prev.cleanSuccesses >= STREAK_RESET_SUCCESSES ||
      nowMs - prev.lastHitAt >= STREAK_RESET_WINDOW_MS;
    const streak = shouldResetStreak ? 1 : prev.streak + 1;
    this.streakState.set(proxy, { streak, lastHitAt: nowMs, cleanSuccesses: 0 });

    const escalatedSec =
      streak === 1
        ? baseWaitSec
        : streak === 2
          ? Math.max(baseWaitSec, 240)
          : Math.min(MAX_PROGRESSIVE_COOLDOWN_SEC, Math.max(baseWaitSec, 420));
    const waitSec = Math.max(0.01, escalatedSec);
    const untilMs = nowMs + waitSec * 1000;
    this.markRateLimited(proxy, untilMs);
    return { untilMs, waitSec, streak };
  }

  recordSuccess(proxy: string | undefined, nowMs: number): void {
    if (!proxy) return;
    const state = this.streakState.get(proxy);
    if (!state) return;
    state.cleanSuccesses += 1;
    if (state.cleanSuccesses >= STREAK_RESET_SUCCESSES || nowMs - state.lastHitAt >= STREAK_RESET_WINDOW_MS) {
      this.streakState.delete(proxy);
    }
  }

  isCoolingDown(proxy: string, nowMs: number): boolean {
    const until = this.cooldownUntil.get(proxy);
    if (until === undefined) return false;
    if (until > nowMs) return true;
    this.cooldownUntil.delete(proxy);
    return false;
  }

  hasHealthy(nowMs: number): boolean {
    return this.proxies.some((p) => !this.isCoolingDown(p, nowMs));
  }

  healthyCount(nowMs: number): number {
    let count = 0;
    for (const p of this.proxies) {
      if (!this.isCoolingDown(p, nowMs)) count += 1;
    }
    return count;
  }

  earliestRecoveryAt(nowMs: number): number {
    let earliest = Number.POSITIVE_INFINITY;
    for (const proxy of this.proxies) {
      const until = this.cooldownUntil.get(proxy);
      if (until !== undefined && until > nowMs && until < earliest) {
        earliest = until;
      }
    }
    return Number.isFinite(earliest) ? earliest : nowMs;
  }

  nextHealthy(nowMs: number): string | undefined {
    if (this.proxies.length === 0) return undefined;
    for (let i = 0; i < this.proxies.length; i += 1) {
      const proxy = this.proxies[this.cursor % this.proxies.length]!;
      this.cursor = (this.cursor + 1) % this.proxies.length;
      if (!this.isCoolingDown(proxy, nowMs)) {
        return proxy;
      }
    }
    return undefined;
  }

  allStartingAfter(usedProxy?: string): string[] {
    if (this.proxies.length === 0) return [];
    const idx = usedProxy ? this.proxies.indexOf(usedProxy) : -1;
    const start = idx >= 0 ? (idx + 1) % this.proxies.length : 0;
    const ordered: string[] = [];
    for (let i = 0; i < this.proxies.length; i += 1) {
      ordered.push(this.proxies[(start + i) % this.proxies.length]!);
    }
    return ordered;
  }

  healthyStartingAfter(usedProxy: string | undefined, nowMs: number): string[] {
    return this.allStartingAfter(usedProxy).filter((p) => !this.isCoolingDown(p, nowMs));
  }
}
