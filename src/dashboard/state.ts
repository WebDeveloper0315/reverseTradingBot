import { EventEmitter } from "node:events";

import type { BotConfig } from "../config.js";

export type BotStatus = "starting" | "scanning" | "idle" | "error";
export type LogLevel = "info" | "success" | "warn" | "error";

export interface ConfigView {
  dryRun: boolean;
  pollIntervalMs: number;
  markets: string[];
  cheapBuyMin: number;
  cheapBuyMax: number;
  cheapOrderUsdc: number;
  enableExpensiveHedge: boolean;
  expensiveBuyMin: number;
  expensiveBuyMax: number;
  expensiveOrderUsdc: number;
  orderSizeMode: "fixed" | "percent";
  cheapOrderPct: number;
  expensiveOrderPct: number;
  maxSharesPerOrder: number;
  bankrollUsdc: number;
  currency: string;
  minutesBeforeCloseMin: number;
  minutesBeforeCloseMax: number;
  funderAddress?: string;
  signatureType: number;
  clobHost: string;
}

export interface BookView {
  outcome: string;
  tokenId: string;
  bestBid: number | null;
  bestAsk: number | null;
  role: "underdog" | "favorite" | null;
}

export interface MarketView {
  title: string;
  slug: string;
  windowStart: number;
  windowEnd: number;
  asset: string;
  books: BookView[];
  opportunities: number;
}

export interface OrderView {
  id: number;
  at: number;
  kind: "cheap" | "expensive";
  dryRun: boolean;
  market: string;
  slug: string;
  outcome: string;
  price: number;
  size: number;
  usdc: number;
  potentialPayout: number;
  potentialReturnPct: number;
}

export interface LogView {
  id: number;
  at: number;
  level: LogLevel;
  message: string;
  data?: Record<string, unknown>;
}

export interface StatsView {
  scans: number;
  marketsSeen: number;
  opportunities: number;
  ordersPlaced: number;
  cheapOrders: number;
  hedgeOrders: number;
  usdcDeployed: number;
  potentialPayout: number;
}

export interface TimelinePoint {
  t: number;
  orders: number;
  usdc: number;
}

export interface PnlPoint {
  t: number;
  net: number;
}

export interface SettledLeg {
  outcome: string;
  kind: "cheap" | "expensive";
  shares: number;
  cost: number;
  won: boolean;
  payout: number;
  pnl: number;
}

export interface SettledWindow {
  at: number;
  slug: string;
  title: string;
  asset: string;
  winningOutcome: string;
  legs: SettledLeg[];
  staked: number;
  returned: number;
  net: number;
}

export interface PnlView {
  netPnl: number;
  realizedReturnPct: number;
  wins: number;
  losses: number;
  winRate: number;
  totalStaked: number;
  totalReturned: number;
  settledWindowsCount: number;
  openStaked: number;
  openLegs: number;
  openWindows: number;
  best: number;
  worst: number;
}

export interface DashboardSnapshot {
  startedAt: number;
  now: number;
  status: BotStatus;
  running: boolean;
  serverOffsetMs: number;
  lastScanAt: number | null;
  lastError: string | null;
  config: ConfigView;
  markets: MarketView[];
  stats: StatsView;
  orders: OrderView[];
  logs: LogView[];
  timeline: TimelinePoint[];
  pnl: PnlView;
  settledWindows: SettledWindow[];
  pnlTimeline: PnlPoint[];
}

interface PositionLeg {
  outcome: string;
  outcomeIndex: number;
  kind: "cheap" | "expensive";
  shares: number;
  cost: number;
}

interface PositionGroup {
  slug: string;
  title: string;
  asset: string;
  windowEnd: number;
  outcomes: string[];
  legs: Map<number, PositionLeg>;
  settled: boolean;
}

const MAX_ORDERS = 150;
const MAX_LOGS = 250;
const MAX_TIMELINE = 240;
const MAX_SETTLED = 60;

function assetFromSlug(slug: string): string {
  const lower = slug.toLowerCase();
  if (lower.startsWith("btc")) return "BTC";
  if (lower.startsWith("eth")) return "ETH";
  const head = lower.split("-")[0] ?? "";
  return head.toUpperCase() || "?";
}

/**
 * Central in-memory store for everything the dashboard renders.
 * The bot loop writes to it; the SSE server subscribes to `change`.
 */
export class DashboardState extends EventEmitter {
  private readonly startedAt = Date.now();
  private status: BotStatus = "starting";
  private running = false;
  private serverOffsetMs = 0;
  private lastScanAt: number | null = null;
  private lastError: string | null = null;
  private config: ConfigView | null = null;
  private markets: MarketView[] = [];
  private orders: OrderView[] = [];
  private logs: LogView[] = [];
  private timeline: TimelinePoint[] = [];
  private orderSeq = 0;
  private logSeq = 0;

  // PnL / settlement tracking
  private readonly positions = new Map<string, PositionGroup>();
  private settledWindows: SettledWindow[] = [];
  private pnlTimeline: PnlPoint[] = [];
  private readonly pnl = {
    netPnl: 0,
    wins: 0,
    losses: 0,
    totalStaked: 0,
    totalReturned: 0,
    settledCount: 0,
    best: 0,
    worst: 0,
  };

  private readonly stats: StatsView = {
    scans: 0,
    marketsSeen: 0,
    opportunities: 0,
    ordersPlaced: 0,
    cheapOrders: 0,
    hedgeOrders: 0,
    usdcDeployed: 0,
    potentialPayout: 0,
  };

  setConfig(config: BotConfig): void {
    this.config = {
      dryRun: config.dryRun,
      pollIntervalMs: config.pollIntervalMs,
      markets: config.marketSlugPrefixes,
      cheapBuyMin: config.cheapBuyMin,
      cheapBuyMax: config.cheapBuyMax,
      cheapOrderUsdc: config.cheapOrderUsdc,
      enableExpensiveHedge: config.enableExpensiveHedge,
      expensiveBuyMin: config.expensiveBuyMin,
      expensiveBuyMax: config.expensiveBuyMax,
      expensiveOrderUsdc: config.expensiveOrderUsdc,
      orderSizeMode: config.orderSizeMode,
      cheapOrderPct: config.cheapOrderPct,
      expensiveOrderPct: config.expensiveOrderPct,
      maxSharesPerOrder: config.maxSharesPerOrder,
      bankrollUsdc: config.bankrollUsdc,
      currency: config.currency,
      minutesBeforeCloseMin: config.minutesBeforeCloseMin,
      minutesBeforeCloseMax: config.minutesBeforeCloseMax,
      funderAddress: config.funderAddress,
      signatureType: config.signatureType,
      clobHost: config.clobHost,
    };
    this.emitChange();
  }

  setStatus(status: BotStatus): void {
    this.status = status;
    if (status !== "error") this.lastError = null;
    this.emitChange();
  }

  setRunning(running: boolean): void {
    this.running = running;
    if (!running) {
      this.markets = [];
      if (this.status !== "error") this.status = "idle";
    }
    this.emitChange();
  }

  getDeployed(): number {
    return this.stats.usdcDeployed;
  }

  /** Offset (ms) to add to local time to match Polymarket's server clock. */
  setServerOffset(offsetMs: number): void {
    if (!Number.isFinite(offsetMs)) return;
    // Only emit on a meaningful change to avoid render churn each scan.
    if (Math.abs(offsetMs - this.serverOffsetMs) >= 250) {
      this.serverOffsetMs = offsetMs;
      this.emitChange();
    } else {
      this.serverOffsetMs = offsetMs;
    }
  }

  /** Clear all accumulated session data (stats, orders, logs, PnL, positions). */
  resetSession(): void {
    this.markets = [];
    this.orders = [];
    this.logs = [];
    this.timeline = [];
    this.settledWindows = [];
    this.pnlTimeline = [];
    this.positions.clear();
    this.orderSeq = 0;
    this.logSeq = 0;
    Object.assign(this.stats, {
      scans: 0,
      marketsSeen: 0,
      opportunities: 0,
      ordersPlaced: 0,
      cheapOrders: 0,
      hedgeOrders: 0,
      usdcDeployed: 0,
      potentialPayout: 0,
    });
    Object.assign(this.pnl, {
      netPnl: 0,
      wins: 0,
      losses: 0,
      totalStaked: 0,
      totalReturned: 0,
      settledCount: 0,
      best: 0,
      worst: 0,
    });
    this.lastError = null;
    if (this.status === "error") this.status = this.running ? "scanning" : "idle";
    this.emitChange();
  }

  beginScan(): void {
    this.status = "scanning";
    this.lastScanAt = Date.now();
    this.stats.scans += 1;
    this.emitChange();
  }

  setMarkets(markets: MarketView[]): void {
    this.markets = markets;
    this.stats.marketsSeen = markets.length;
    this.stats.opportunities = markets.reduce((sum, m) => sum + m.opportunities, 0);
    this.status = "scanning";
    this.emitChange();
  }

  setIdle(): void {
    this.markets = [];
    this.status = "idle";
    this.emitChange();
  }

  recordOrder(input: {
    kind: "cheap" | "expensive";
    dryRun: boolean;
    market: string;
    slug: string;
    outcome: string;
    outcomeIndex: number;
    outcomes: string[];
    windowEnd: number;
    asset: string;
    price: number;
    size: number;
  }): void {
    const usdc = input.price * input.size;
    const potentialPayout = input.size; // each winning share pays $1
    const order: OrderView = {
      id: ++this.orderSeq,
      at: Date.now(),
      kind: input.kind,
      dryRun: input.dryRun,
      market: input.market,
      slug: input.slug,
      outcome: input.outcome,
      price: input.price,
      size: input.size,
      usdc,
      potentialPayout,
      potentialReturnPct: Math.round((1 / Math.max(input.price, 0.0001) - 1) * 100),
    };

    this.orders.unshift(order);
    if (this.orders.length > MAX_ORDERS) this.orders.length = MAX_ORDERS;

    this.stats.ordersPlaced += 1;
    if (input.kind === "cheap") this.stats.cheapOrders += 1;
    else this.stats.hedgeOrders += 1;
    this.stats.usdcDeployed += usdc;
    this.stats.potentialPayout += potentialPayout;

    // Aggregate into a per-window position leg for later settlement.
    let group = this.positions.get(input.slug);
    if (!group) {
      group = {
        slug: input.slug,
        title: input.market,
        asset: input.asset,
        windowEnd: input.windowEnd,
        outcomes: input.outcomes,
        legs: new Map(),
        settled: false,
      };
      this.positions.set(input.slug, group);
    }
    let leg = group.legs.get(input.outcomeIndex);
    if (!leg) {
      leg = { outcome: input.outcome, outcomeIndex: input.outcomeIndex, kind: input.kind, shares: 0, cost: 0 };
      group.legs.set(input.outcomeIndex, leg);
    }
    leg.shares += input.size;
    leg.cost += usdc;

    this.pushTimeline();
    this.emitChange();
  }

  /** Unsettled position windows whose close time is before `beforeTs` (ms). */
  pendingSettlements(beforeTs: number): Array<{ slug: string; windowEnd: number }> {
    const out: Array<{ slug: string; windowEnd: number }> = [];
    for (const g of this.positions.values()) {
      if (!g.settled && g.windowEnd * 1000 < beforeTs) {
        out.push({ slug: g.slug, windowEnd: g.windowEnd });
      }
    }
    return out;
  }

  /** Settle a held window: winning outcome pays $1/share, losers pay $0. */
  settle(slug: string, winningIndex: number): SettledWindow | null {
    const group = this.positions.get(slug);
    if (!group || group.settled) return null;
    group.settled = true;

    const legs: SettledLeg[] = [...group.legs.values()].map((l) => {
      const won = l.outcomeIndex === winningIndex;
      const payout = won ? l.shares : 0; // $1 per winning share
      const pnl = payout - l.cost;
      if (won) this.pnl.wins += 1;
      else this.pnl.losses += 1;
      this.pnl.totalStaked += l.cost;
      this.pnl.totalReturned += payout;
      this.pnl.netPnl += pnl;
      return { outcome: l.outcome, kind: l.kind, shares: l.shares, cost: l.cost, won, payout, pnl };
    });

    const staked = legs.reduce((s, l) => s + l.cost, 0);
    const returned = legs.reduce((s, l) => s + l.payout, 0);
    const net = returned - staked;
    this.pnl.settledCount += 1;
    this.pnl.best = Math.max(this.pnl.best, net);
    this.pnl.worst = Math.min(this.pnl.worst, net);

    const settled: SettledWindow = {
      at: Date.now(),
      slug: group.slug,
      title: group.title,
      asset: group.asset,
      winningOutcome: group.outcomes[winningIndex] ?? `#${winningIndex}`,
      legs,
      staked,
      returned,
      net,
    };
    this.settledWindows.unshift(settled);
    if (this.settledWindows.length > MAX_SETTLED) this.settledWindows.length = MAX_SETTLED;

    this.pnlTimeline.push({ t: Date.now(), net: Math.round(this.pnl.netPnl * 100) / 100 });
    if (this.pnlTimeline.length > MAX_TIMELINE) this.pnlTimeline.shift();

    this.emitChange();
    return settled;
  }

  private pnlView(): PnlView {
    let openStaked = 0;
    let openLegs = 0;
    let openWindows = 0;
    for (const g of this.positions.values()) {
      if (g.settled) continue;
      openWindows += 1;
      for (const l of g.legs.values()) {
        openLegs += 1;
        openStaked += l.cost;
      }
    }
    const decided = this.pnl.wins + this.pnl.losses;
    return {
      netPnl: this.pnl.netPnl,
      realizedReturnPct: this.pnl.totalStaked > 0 ? (this.pnl.netPnl / this.pnl.totalStaked) * 100 : 0,
      wins: this.pnl.wins,
      losses: this.pnl.losses,
      winRate: decided > 0 ? this.pnl.wins / decided : 0,
      totalStaked: this.pnl.totalStaked,
      totalReturned: this.pnl.totalReturned,
      settledWindowsCount: this.pnl.settledCount,
      openStaked,
      openLegs,
      openWindows,
      best: this.pnl.best,
      worst: this.pnl.worst,
    };
  }

  log(level: LogLevel, message: string, data?: Record<string, unknown>): void {
    const entry: LogView = { id: ++this.logSeq, at: Date.now(), level, message, data };
    this.logs.unshift(entry);
    if (this.logs.length > MAX_LOGS) this.logs.length = MAX_LOGS;
    if (level === "error") {
      this.lastError = message;
      this.status = "error";
    }
    this.emitChange();
  }

  private pushTimeline(): void {
    this.timeline.push({
      t: Date.now(),
      orders: this.stats.ordersPlaced,
      usdc: Math.round(this.stats.usdcDeployed * 100) / 100,
    });
    if (this.timeline.length > MAX_TIMELINE) this.timeline.shift();
  }

  snapshot(): DashboardSnapshot {
    return {
      startedAt: this.startedAt,
      now: Date.now(),
      status: this.status,
      running: this.running,
      serverOffsetMs: this.serverOffsetMs,
      lastScanAt: this.lastScanAt,
      lastError: this.lastError,
      config: this.config ?? defaultConfigView(),
      markets: this.markets,
      stats: this.stats,
      orders: this.orders,
      logs: this.logs,
      timeline: this.timeline,
      pnl: this.pnlView(),
      settledWindows: this.settledWindows,
      pnlTimeline: this.pnlTimeline,
    };
  }

  private emitChange(): void {
    this.emit("change", this.snapshot());
  }
}

function defaultConfigView(): ConfigView {
  return {
    dryRun: true,
    pollIntervalMs: 5000,
    markets: [],
    cheapBuyMin: 0.07,
    cheapBuyMax: 0.1,
    cheapOrderUsdc: 10,
    enableExpensiveHedge: true,
    expensiveBuyMin: 0.9,
    expensiveBuyMax: 0.95,
    expensiveOrderUsdc: 50,
    orderSizeMode: "fixed",
    cheapOrderPct: 1,
    expensiveOrderPct: 5,
    maxSharesPerOrder: 90,
    bankrollUsdc: 1000,
    currency: "USDC",
    minutesBeforeCloseMin: 0,
    minutesBeforeCloseMax: 15,
    signatureType: 2,
    clobHost: "https://clob.polymarket.com",
  };
}

export { assetFromSlug };

// Shared singleton used across the bot.
export const dashboardState = new DashboardState();
