import { validateTradingConfig, type BotConfig } from "./config.js";
import { MarketScanner } from "./market-scanner.js";
import { findOpportunities } from "./strategy.js";
import { Trader } from "./trader.js";
import {
  dashboardState,
  assetFromSlug,
  type BookView,
  type LogLevel,
  type MarketView,
} from "./dashboard/state.js";
import type { TokenBook, UpDownEvent } from "./types.js";

/** Fields a user is allowed to change at runtime from the dashboard. */
export interface ConfigPatch {
  dryRun?: boolean;
  bankrollUsdc?: number;
  currency?: string;
  cheapBuyMin?: number;
  cheapBuyMax?: number;
  cheapOrderUsdc?: number;
  enableExpensiveHedge?: boolean;
  expensiveBuyMin?: number;
  expensiveBuyMax?: number;
  expensiveOrderUsdc?: number;
  orderSizeMode?: "fixed" | "percent";
  cheapOrderPct?: number;
  expensiveOrderPct?: number;
  maxSharesPerOrder?: number;
  pollIntervalMs?: number;
  minutesBeforeCloseMin?: number;
  minutesBeforeCloseMax?: number;
  marketSlugPrefixes?: string[];
}

function log(level: LogLevel, message: string, data?: Record<string, unknown>): void {
  // Terminal stays quiet — events stream to the dashboard's Activity Log instead.
  dashboardState.log(level, message, data);
}

/** Tag each outcome book with its strategy role so the UI can highlight it. */
function rolesForBooks(books: TokenBook[]): BookView[] {
  const withAsk = books.filter((b) => b.bestAsk !== null);
  const underdog =
    withAsk.length === 0
      ? null
      : withAsk.reduce((cheapest, b) => ((b.bestAsk ?? 1) < (cheapest.bestAsk ?? 1) ? b : cheapest));
  const favorite = underdog
    ? books.find((b) => b.tokenId !== underdog.tokenId && b.bestAsk !== null) ?? null
    : null;

  return books.map((b) => ({
    outcome: b.outcome,
    tokenId: b.tokenId,
    bestBid: b.bestBid,
    bestAsk: b.bestAsk,
    role:
      underdog && b.tokenId === underdog.tokenId
        ? "underdog"
        : favorite && b.tokenId === favorite.tokenId
          ? "favorite"
          : null,
  }));
}

function parseOutcomes(event: UpDownEvent): string[] {
  try {
    const raw = event.market.outcomes;
    const arr = typeof raw === "string" ? (JSON.parse(raw) as unknown[]) : (raw as unknown[]);
    return Array.isArray(arr) ? arr.map((o) => String(o)) : [];
  } catch {
    return [];
  }
}

/** Normalize a gamma outcomePrices value (JSON string or array) to numbers. */
function parsePrices(raw: unknown): number[] {
  const arr = typeof raw === "string" ? safeJson(raw) : raw;
  return Array.isArray(arr) ? arr.map((p) => Number(p)) : [];
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Map recently-closed 15m markets to their winning outcome index.
 * A resolved market has one outcome priced ~1 and the rest ~0.
 */
export async function fetchResolutions(gammaHost: string): Promise<Map<string, number>> {
  const url = new URL("/events", gammaHost);
  url.searchParams.set("tag_slug", "15M");
  url.searchParams.set("closed", "true");
  url.searchParams.set("limit", "100");
  url.searchParams.set("order", "endDate");
  url.searchParams.set("ascending", "false");

  const response = await fetch(url);
  if (!response.ok) throw new Error(`Gamma closed-events API error: ${response.status}`);

  const events = (await response.json()) as Array<{
    slug: string;
    markets?: Array<{ outcomePrices?: unknown }>;
  }>;

  const out = new Map<string, number>();
  for (const event of events) {
    const market = event.markets?.[0];
    if (!market) continue;
    const prices = parsePrices(market.outcomePrices);
    if (prices.length === 0) continue;
    const winningIndex = prices.findIndex((p) => p >= 0.99);
    if (winningIndex >= 0) out.set(event.slug, winningIndex);
  }
  return out;
}

function toMarketView(event: UpDownEvent, books: TokenBook[], opportunities: number): MarketView {
  return {
    title: event.title,
    slug: event.slug,
    windowStart: event.windowStart,
    windowEnd: event.windowEnd,
    asset: assetFromSlug(event.slug),
    books: rolesForBooks(books),
    opportunities,
  };
}

/**
 * Owns the scan/trade loop and its lifecycle. The dashboard drives it through
 * start(), stop() and applyConfig(); the loop itself feeds dashboardState.
 */
export class BotController {
  private config: BotConfig;
  private readonly tradedKeys = new Set<string>();
  private scanner: MarketScanner;
  private trader: Trader;
  private timer: NodeJS.Timeout | null = null;
  private readonly settleTimer: NodeJS.Timeout;
  private running = false;
  private looping = false;
  private settling = false;
  private bankrollWarned = false;

  constructor(config: BotConfig) {
    this.config = config;
    this.scanner = new MarketScanner(config, this.tradedKeys);
    this.trader = new Trader(config);
    dashboardState.setConfig(config);
    // Settlement runs continuously (even while stopped) so held positions
    // still resolve into realized PnL once their window closes.
    this.settleTimer = setInterval(() => void this.settleDuePositions(), 20_000);
    if (this.settleTimer.unref) this.settleTimer.unref();
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) {
      log("info", "Start ignored — bot already running");
      return;
    }
    validateTradingConfig(this.config);
    await this.trader.init();
    this.running = true;
    this.bankrollWarned = false;
    dashboardState.setRunning(true);
    log("success", "Bot started", {
      mode: this.config.dryRun ? "dry-run" : "LIVE",
      bankroll: this.config.bankrollUsdc,
      pollMs: this.config.pollIntervalMs,
    });
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.config.pollIntervalMs);
  }

  stop(): void {
    if (!this.running) {
      log("info", "Stop ignored — bot already stopped");
      return;
    }
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    dashboardState.setRunning(false);
    log("warn", "Bot stopped");
  }

  /** Wipe all session data and let the bot re-place orders from scratch. */
  resetSession(): void {
    this.tradedKeys.clear();
    this.bankrollWarned = false;
    dashboardState.resetSession();
    log("warn", "Session reset — stats, orders and PnL cleared");
  }

  /** Merge a runtime patch, re-validate, and rebuild scanner/trader. */
  async applyConfig(patch: ConfigPatch): Promise<BotConfig> {
    const next: BotConfig = { ...this.config };

    const num = (v: unknown): number | undefined => {
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };

    if (patch.dryRun !== undefined) next.dryRun = Boolean(patch.dryRun);
    if (patch.enableExpensiveHedge !== undefined)
      next.enableExpensiveHedge = Boolean(patch.enableExpensiveHedge);
    if (patch.currency !== undefined) {
      const cur = String(patch.currency).trim().toUpperCase().slice(0, 8);
      if (cur) next.currency = cur;
    }
    if (patch.orderSizeMode !== undefined)
      next.orderSizeMode = patch.orderSizeMode === "percent" ? "percent" : "fixed";
    if (num(patch.bankrollUsdc) !== undefined) next.bankrollUsdc = num(patch.bankrollUsdc)!;
    if (num(patch.cheapBuyMin) !== undefined) next.cheapBuyMin = num(patch.cheapBuyMin)!;
    if (num(patch.cheapBuyMax) !== undefined) next.cheapBuyMax = num(patch.cheapBuyMax)!;
    if (num(patch.cheapOrderUsdc) !== undefined) next.cheapOrderUsdc = num(patch.cheapOrderUsdc)!;
    if (num(patch.cheapOrderPct) !== undefined)
      next.cheapOrderPct = Math.max(0, Math.min(100, num(patch.cheapOrderPct)!));
    if (num(patch.expensiveOrderPct) !== undefined)
      next.expensiveOrderPct = Math.max(0, Math.min(100, num(patch.expensiveOrderPct)!));
    if (num(patch.expensiveBuyMin) !== undefined) next.expensiveBuyMin = num(patch.expensiveBuyMin)!;
    if (num(patch.expensiveBuyMax) !== undefined) next.expensiveBuyMax = num(patch.expensiveBuyMax)!;
    if (num(patch.expensiveOrderUsdc) !== undefined)
      next.expensiveOrderUsdc = num(patch.expensiveOrderUsdc)!;
    if (num(patch.maxSharesPerOrder) !== undefined)
      next.maxSharesPerOrder = num(patch.maxSharesPerOrder)!;
    if (num(patch.pollIntervalMs) !== undefined)
      next.pollIntervalMs = Math.max(1000, num(patch.pollIntervalMs)!);
    if (num(patch.minutesBeforeCloseMin) !== undefined)
      next.minutesBeforeCloseMin = num(patch.minutesBeforeCloseMin)!;
    if (num(patch.minutesBeforeCloseMax) !== undefined)
      next.minutesBeforeCloseMax = num(patch.minutesBeforeCloseMax)!;
    if (Array.isArray(patch.marketSlugPrefixes))
      next.marketSlugPrefixes = patch.marketSlugPrefixes
        .map((s) => String(s).trim())
        .filter(Boolean);

    // Reject impossible configs before they take effect.
    if (next.cheapBuyMin > next.cheapBuyMax) throw new Error("cheapBuyMin must be ≤ cheapBuyMax");
    if (next.expensiveBuyMin > next.expensiveBuyMax)
      throw new Error("expensiveBuyMin must be ≤ expensiveBuyMax");
    if (next.bankrollUsdc < 0) throw new Error("bankroll must be ≥ 0");
    validateTradingConfig(next);

    const modeChanged = next.dryRun !== this.config.dryRun;
    const pollChanged = next.pollIntervalMs !== this.config.pollIntervalMs;

    // Build & initialize the new trader BEFORE committing, so a bad live-mode
    // switch (e.g. missing/invalid key) fails without corrupting current state.
    const nextTrader = new Trader(next);
    if (this.running) await nextTrader.init();

    this.config = next;
    this.scanner = new MarketScanner(next, this.tradedKeys);
    this.trader = nextTrader;
    this.bankrollWarned = false;

    dashboardState.setConfig(next);
    log("success", "Config applied", {
      mode: next.dryRun ? "dry-run" : "LIVE",
      bankroll: next.bankrollUsdc,
    });

    // Restart the timer so a new poll interval takes effect immediately.
    if (this.running && pollChanged && this.timer) {
      clearInterval(this.timer);
      this.timer = setInterval(() => void this.tick(), next.pollIntervalMs);
    }
    if (modeChanged) {
      log("warn", `Trading mode switched to ${next.dryRun ? "DRY-RUN" : "LIVE"}`);
    }

    return next;
  }

  private remainingBankroll(): number {
    return this.config.bankrollUsdc - dashboardState.getDeployed();
  }

  private async tick(): Promise<void> {
    if (!this.running || this.looping) return;
    this.looping = true;
    try {
      dashboardState.beginScan();
      const events = await this.scanner.scan();
      dashboardState.setServerOffset(this.scanner.getServerOffsetMs());
      if (events.length === 0) {
        dashboardState.setIdle();
        log("info", "No active markets in window");
        return;
      }

      const marketViews: MarketView[] = [];

      for (const event of events) {
        const books = await this.scanner.getTokenBooks(event);
        const opportunities = findOpportunities(this.config, this.scanner, event, books);
        marketViews.push(toMarketView(event, books, opportunities.length));

        if (opportunities.length === 0) {
          log("info", "Watching market", {
            market: event.title,
            slug: event.slug,
            books: books.map((book) => ({ outcome: book.outcome, bestAsk: book.bestAsk })),
          });
          continue;
        }

        for (const opportunity of opportunities) {
          const cost = opportunity.price * opportunity.size;
          if (this.remainingBankroll() < cost) {
            if (!this.bankrollWarned) {
              log("warn", "Bankroll exhausted — pausing new orders", {
                bankroll: this.config.bankrollUsdc,
                deployed: Math.round(dashboardState.getDeployed() * 100) / 100,
              });
              this.bankrollWarned = true;
            }
            continue;
          }

          const tradeKey = this.scanner.makeTradeKey(
            event.slug,
            opportunity.token.outcome,
            `${opportunity.kind}-${opportunity.price}`,
          );

          log("info", "Placing limit order", {
            kind: opportunity.kind,
            market: event.title,
            outcome: opportunity.token.outcome,
            limitPrice: opportunity.price,
            size: opportunity.size,
            potentialReturn: `${Math.round((1 / opportunity.price - 1) * 100)}% if wins`,
          });

          const result = await this.trader.placeBuy(opportunity);
          this.scanner.markTraded(tradeKey);

          dashboardState.recordOrder({
            kind: opportunity.kind,
            dryRun: this.config.dryRun,
            market: event.title,
            slug: event.slug,
            outcome: opportunity.token.outcome,
            outcomeIndex: opportunity.token.outcomeIndex,
            outcomes: parseOutcomes(event),
            windowEnd: event.windowEnd,
            asset: assetFromSlug(event.slug),
            price: result.price,
            size: result.size,
          });

          log("success", this.config.dryRun ? "Dry-run order" : "Live order placed", {
            tokenId: result.tokenId,
            price: result.price,
            size: result.size,
            response: result.response,
          });
        }
      }

      // A stop() may have landed while this scan was awaiting network I/O —
      // don't repaint markets onto a stopped bot.
      if (this.running) dashboardState.setMarkets(marketViews);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log("error", "Scan error", { error: message });
    } finally {
      this.looping = false;
    }
  }

  /** Resolve any held windows that have closed, turning them into realized PnL. */
  private async settleDuePositions(): Promise<void> {
    if (this.settling) return;
    // Give the oracle a moment after close before expecting a resolution.
    const pending = dashboardState.pendingSettlements(Date.now() - 45_000);
    if (pending.length === 0) return;

    this.settling = true;
    try {
      const resolutions = await fetchResolutions(this.config.gammaApiHost);
      for (const p of pending) {
        const winningIndex = resolutions.get(p.slug);
        if (winningIndex === undefined) continue; // not resolved yet — retry next poll
        const settled = dashboardState.settle(p.slug, winningIndex);
        if (settled) {
          log("success", `Settled ${settled.asset} window`, {
            market: settled.title,
            won: settled.winningOutcome,
            staked: Math.round(settled.staked * 100) / 100,
            returned: Math.round(settled.returned * 100) / 100,
            net: Math.round(settled.net * 100) / 100,
          });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log("warn", "Settlement check failed", { error: message });
    } finally {
      this.settling = false;
    }
  }
}
