// Multi-factor ranked burst-quality trader for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Signal family: RANKED COMPOSITE SCORE, not a single absolute trigger.
// Nothing here rides a sustained reserve climb with pyramiding, buys a capitulation wick,
// copies wallets, snipes launches, buys a deep drawdown, or buys every coin that crosses
// one fixed growth multiple. The entry decision is a rank, not a threshold crossing.
//
// Why this shape: on the dev window, forward price returns after an inflow are positive on
// average only for a few hundred slots and then turn sharply negative (median -39% at 1500
// slots), and the payoff is a lottery: most trades lose the ~2.9% round-trip fees and a few
// coins run 2-10x. The only entry family that survives that structure live is catching a
// burst while it is still moving — but a bare growth multiple buys every coin that crosses
// one fixed line, toxic bursts included, and spends the five position slots on the first
// qualifiers rather than the best ones. Measured on the dev window over old coins
// (age >= 300 slots) bursting >= 1.3x in 100 slots, the mean forward return is +4.1% at
// 100 slots and +5.6% at 300 slots (158 coins), while the median is ~0: the tail pays, and
// the tail is what a rank has to find. So the entry is a composite score over the three
// factors the dev data validates as non-harmful for burst entries — burst strength, burst
// freshness (still expanding in the last 20 slots), and buyer breadth — and each batch buys
// only the top-ranked coins above the score bar, with the stake tiered by score: a stronger
// composite earns a bigger ticket. Three candidate quality cuts were tested and REJECTED
// because they filter out the live winners: flow share (the biggest live winners have
// flow share 0.41-0.44, churny flow, not >= 0.7), range narrowness (winners run from wide
// ranges), and age decay (a winner was 47000 slots old). Exits are the tight trailing stop
// (the tail is harvested by letting a vertical runner run until it gives back a little, not
// by a fixed target), plus a hard stop, a shock-sell exit, a creator-sell exit and a hard
// time stop.
//
// Sizing is one ticket per entry, no adds, no pyramiding. Every buy is capped by the
// harness rule of 1% of the coin's real reserve per reply. Exits sell the whole position
// at once (chunked only when the sale would exceed the real reserve).
//
// Deterministic: no clock, no randomness; candidates are ranked by score with ties broken
// on the mint string; iteration is over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real-reserve window (SOL) at entry. */
  minRq: number;
  maxRq: number;
  /** Minimum age (slots since creation) at entry: young bursts are coordinated bundle
   *  pumps that dump in the same minute, and the 2-slot latency cannot trade them. */
  minAge: number;
  /** Burst window (slots) for the growth factor, and the minimum growth that counts as
   *  a burst at all (hard gate): weak bursts lose even when fresh and broad. */
  burstWindow: number;
  minGrowth: number;
  /** Freshness: the reserve must also have grown at least this multiple over the last
   *  freshWindow slots, so the burst is still under way at decision time. */
  freshWindow: number;
  freshGrowth: number;
  /** Flow window (slots) and minimum distinct buyers over it. */
  flowWindow: number;
  minBuyers: number;
  /** The coin must have traded within this many slots. */
  maxIdleSlots: number;
  /** Score weights (each factor is 0..1; the score is the weighted mean). The factors are
   *  only the three the dev data validates as non-harmful for burst entries: burst
   *  strength, freshness, and buyer breadth. Flow share, range narrowness and age decay
   *  were tested and REJECTED: the live winners have low flow share (0.41-0.44, churny
   *  flow), wide ranges, and ages up to 47000 slots. */
  wBurst: number;
  wFresh: number;
  wBreadth: number;
  /** Buy only coins scoring at least this, and at most this many new entries per batch. */
  scoreBar: number;
  maxEntriesPerBatch: number;
  /** Stake (SOL): base + bonus * normalized score above the bar, smallest buy worth sending. */
  stakeBaseSol: number;
  stakeBonusSol: number;
  minBuySol: number;
  /** Buy slippage tolerance (bps). */
  buySlipBps: number;
  /** Exits: take-profit / stop-loss on close-out value vs cost (bps). */
  tpBps: number;
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best
   *  close-out value. */
  trailArmBps: number;
  trailBps: number;
  /** Hard time stop (slots held). */
  maxHold: number;
  /** Exit on one recorded sell of at least this many SOL or this share of the reserve. */
  exitShockSol: number;
  exitShockShare: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before re-entering the same coin; entries cap per coin. */
  cooldown: number;
  maxEntries: number;
}

export const DEFAULT_PARAMS: Params = {
  minRq: 3,
  maxRq: 60,
  minAge: 1800,
  burstWindow: 100,
  minGrowth: 1.5,
  freshWindow: 20,
  freshGrowth: 1.1,
  flowWindow: 100,
  minBuyers: 6,
  maxIdleSlots: 30,
  wBurst: 3,
  wFresh: 2,
  wBreadth: 1,
  scoreBar: 0.4,
  maxEntriesPerBatch: 2,
  stakeBaseSol: 0.4,
  stakeBonusSol: 0.3,
  minBuySol: 0.02,
  buySlipBps: 10_000,
  tpBps: 5000,
  slBps: 1000,
  trailArmBps: 500,
  trailBps: 300,
  maxHold: 600,
  exitShockSol: 2,
  exitShockShare: 0.15,
  exitOnDevSell: true,
  cooldown: 300,
  maxEntries: 5,
};

const SOL = 1e9;
const FEE_BPS = 125n;

interface TapeTrade {
  seq: number;
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  rq: number; // real SOL reserve, latest known
  rqHist: { slot: number; rq: number }[];
  tape: TapeTrade[];
  lastTradeSlot: number;
  lastIsBuy: boolean;
  entries: number;
  cooldownUntil: number;
  creatorSoldSlot: number;
  seqNext: number;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  peakValue: number; // best close-out value seen, SOL
  spentSol: number;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** Close-out value of a holding at the latest known reserves, after curve fees. */
function closeValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.token_amount === 0n) return 0;
  const t = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (t * vq) / (vt + t);
  const rq = Number(curve.real_quote_reserves) / SOL;
  const capped = Math.min(gross, rq);
  if (capped <= 0) return 0;
  return capped * (1 - Number(FEE_BPS) / 10_000) - Number(state.txFeeLamports()) / SOL;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();

  const coinOf = (mint: string, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, createdSlot: slot, creator: '', rq: 0, rqHist: [], tape: [],
        lastTradeSlot: -1, lastIsBuy: false, entries: 0, cooldownUntil: -1,
        creatorSoldSlot: -1, seqNext: 0, complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Reserve `window` slots ago (earliest snapshot at or before that slot). */
  const rqAgo = (c: Coin, slot: number): number => {
    let out = c.rqHist.length > 0 ? c.rqHist[0]!.rq : c.rq;
    for (const h of c.rqHist) {
      if (h.slot > slot) break;
      out = h.rq;
    }
    return out;
  };

  /** Net flow, gross flow and distinct buyers over the last `window` slots. */
  const flow = (c: Coin, now: number, window: number): { net: number; gross: number; buyers: number } => {
    let net = 0;
    let gross = 0;
    const buyers = new Set<string>();
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i]!;
      if (t.slot < now - window) break;
      net += t.sol;
      gross += Math.abs(t.sol);
      if (t.sol > 0) buyers.add(t.user);
    }
    return { net, gross, buyers: buyers.size };
  };

  /** Composite score (0..1), or -1 if the coin fails a hard gate. */
  const score = (c: Coin, now: number): number => {
    if (c.complete) return -1;
    if (c.rq < p.minRq || c.rq > p.maxRq) return -1;
    if (c.entries >= p.maxEntries || now < c.cooldownUntil) return -1;
    if (now - c.createdSlot < p.minAge) return -1;
    if (now - c.lastTradeSlot > p.maxIdleSlots) return -1;
    // Burst strength: reserve growth over the burst window.
    const before = rqAgo(c, now - p.burstWindow);
    if (before <= 0) return -1;
    const growth = c.rq / before;
    if (growth < p.minGrowth) return -1; // not a burst at all: nothing to score
    const fBurst = clamp01((growth - 1.15) / 0.85); // 1.15x -> 0, 2x -> 1
    // Freshness: the burst must still be expanding over the fresh window.
    const fresh = rqAgo(c, now - p.freshWindow);
    if (fresh <= 0 || c.rq < fresh * p.freshGrowth) return -1;
    const fFresh = clamp01((c.rq / fresh - p.freshGrowth) / 0.4); // 1.1x -> 0, 1.5x -> 1
    // Buyer breadth over the flow window (a hard gate plus a score factor).
    const f = flow(c, now, p.flowWindow);
    if (f.buyers < p.minBuyers) return -1;
    const fBreadth = clamp01(f.buyers / 10);
    const wSum = p.wBurst + p.wFresh + p.wBreadth;
    if (wSum <= 0) return -1;
    return (p.wBurst * fBurst + p.wFresh * fFresh + p.wBreadth * fBreadth) / wSum;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const caps = state.hello.caps;
      const txSol = Number(state.txFeeLamports()) / SOL;
      const orders: OrderInput[] = [];
      const shockMints = new Set<string>();
      const touched = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, now);
          c.createdSlot = now;
          c.creator = e.creator;
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, now);
          const sol = Number(BigInt(e.quote_amount)) / SOL;
          c.rq = Number(BigInt(e.real_quote_reserves)) / SOL;
          c.lastTradeSlot = now;
          c.lastIsBuy = e.is_buy;
          const seq = c.seqNext++;
          c.tape.push({ seq, slot: now, sol: e.is_buy ? sol : -sol, user: e.user });
          const tail = c.rqHist[c.rqHist.length - 1];
          if (tail === undefined || tail.slot !== now) c.rqHist.push({ slot: now, rq: c.rq });
          else tail.rq = c.rq;
          if (!e.is_buy) {
            if (sol >= Math.max(p.exitShockSol, p.exitShockShare * c.rq)) shockMints.add(e.mint);
            if (e.user === c.creator) c.creatorSoldSlot = now;
          }
          touched.add(e.mint);
        } else {
          // CompleteEvent: the coin graduated; never buy it again.
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.entries = p.maxEntries;
            touched.add(e.mint);
          }
        }
      }
      // Prune per-coin history; only coins touched this batch can newly qualify.
      const keepWindow = Math.max(p.flowWindow, p.burstWindow) + 60;
      for (const mint of touched) {
        const c = coins.get(mint)!;
        while (c.tape.length > 0 && c.tape[0]!.slot < now - keepWindow) c.tape.shift();
        while (c.rqHist.length > 0 && c.rqHist[0]!.slot < now - p.burstWindow - 60) c.rqHist.shift();
      }

      // Harness closes (complete / flatten / writeoff) arrive as fills with a '_' client_id.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'buy' && !held.has(f.mint)) {
          held.set(f.mint, {
            openedSlot: now, peakValue: 0,
            spentSol: Number(BigInt(f.quote_lamports)) / SOL,
          });
        } else if (f.status === 'filled' && f.side === 'buy') {
          const h = held.get(f.mint);
          if (h !== undefined) h.spentSol += Number(BigInt(f.quote_lamports)) / SOL;
        }
        if (f.status === 'filled' && f.side === 'sell' && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) {
            c.entries += 1;
            c.cooldownUntil = now + p.cooldown;
          }
        }
      }
      // Drop bookkeeping for positions that vanished without a fill we saw.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && ![...state.pending.values()].some((pd) => pd.order.mint === mint)) held.delete(mint);
      }

      // Equity for sizing: cash plus close-out value of everything held.
      let equity = Number(state.cash) / SOL;
      for (const mint of state.positions.keys()) equity += closeValue(state, mint);

      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const pd of state.pending.values()) {
        if (pd.order.side === 'sell') pendingSell.add(pd.order.mint);
        else pendingBuy.add(pd.order.mint);
      }
      let freeCash = Number(state.freeCashLamports()) / SOL;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();

      const sendSell = (mint: string): boolean => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || pos.token_amount === 0n) return false;
        if (orders.length >= caps.max_orders_per_batch || pendingSell.has(mint)) return false;
        let tokens = pos.token_amount;
        // A sell whose gross quote exceeds the real reserve is rejected outright; chunk it down.
        const vq = Number(curve.virtual_quote_reserves) / SOL;
        const vt = Number(curve.virtual_token_reserves);
        const rq = Number(curve.real_quote_reserves) / SOL;
        const tNum = Number(tokens);
        const gross = vt > 0 ? (tNum * vq) / (vt + tNum) : 0;
        if (gross > 0.92 * rq && rq > 0 && vq > 0.92 * rq) {
          const tMax = ((0.92 * rq) * vt) / (vq - 0.92 * rq);
          tokens = BigInt(Math.max(1, Math.floor(tMax)));
          if (tokens > pos.token_amount) tokens = pos.token_amount;
        }
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
        return true;
      };

      // --- exits ---
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, peakValue: 0, spentSol: Number(pos.cost_lamports) / SOL };
          held.set(mint, h);
        }
        const cost = Number(pos.cost_lamports) / SOL;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const heldSlots = now - h.openedSlot;
        let exit = false;
        if (cost > 0 && value >= cost * (1 + p.tpBps / 10_000)) exit = true;
        else if (cost > 0 && value <= cost * (1 - p.slBps / 10_000)) exit = true;
        else if (
          h.peakValue >= cost * (1 + p.trailArmBps / 10_000) &&
          value <= h.peakValue * (1 - p.trailBps / 10_000)
        ) exit = true;
        else if (heldSlots >= p.maxHold) exit = true;
        else if (shockMints.has(mint)) exit = true;
        else if (c !== undefined && p.exitOnDevSell && c.creatorSoldSlot === now) exit = true;
        if (exit) sendSell(mint);
      }

      // --- entries: ranked by composite score, top few above the bar, stake tiered by score ---
      if (slotsFree > 0 && equity > 1.2) {
        const ranked: { c: Coin; s: number }[] = [];
        for (const mint of touched) {
          const c = coins.get(mint)!;
          if (state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
          const s = score(c, now);
          if (s < p.scoreBar) continue;
          ranked.push({ c, s });
        }
        ranked.sort((a, b) => b.s - a.s || (a.c.mint < b.c.mint ? -1 : 1));
        let n = 0;
        for (const { c, s } of ranked) {
          if (n >= p.maxEntriesPerBatch || slotsFree <= 0) break;
          const norm = clamp01((s - p.scoreBar) / Math.max(0.01, 1 - p.scoreBar));
          const want = p.stakeBaseSol + p.stakeBonusSol * norm;
          const capSol = (Number(state.maxBuyLamports(c.mint)) / SOL) * 0.98;
          const amount = Math.min(want, capSol, freeCash - txSol);
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy', mint: c.mint,
            quote_lamports: BigInt(Math.floor(amount * SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          pendingBuy.add(c.mint);
          freeCash -= amount + txSol;
          slotsFree -= 1;
          n++;
        }
      }

      return orders;
    },
  };
}
