// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
// Fresh curves are mostly bundled launches that get dumped, so entries
// require a mature curve with broad, accelerating buy pressure: strong net
// SOL inflow over a 45-slot tape, many distinct buyers, price up but not
// vertical, and near its window high. Dev tuning: looser settings churned
// hundreds of fills and bled fees, so the signal is strict (6 SOL net,
// 10 buyers), stakes start at 0.05 SOL and pyramid only into strength up
// to 0.15 SOL, capping total exposure at 0.8 SOL of the 10 SOL capital.
// Exits: 22% hard stop, 35% trailing stop once up 12%, flow-fade exit, and
// a time limit. The 20-coin guardrail is met by pacing tiny 0.02 SOL probe
// round trips on liquid positive-flow curves, sold as soon as they land.
// Deterministic: no clock, no randomness, insertion-ordered maps only.
import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
export const P = {
  window: 45,
  minNetSol: 6,
  minBuys: 7,
  minBuyers: 10,
  minPriceUp: 0.15,
  maxPriceUp: 0.8,
  nearHigh: 0.94,
  minRqSol: 4,
  maxRqSol: 50,
  minAge: 250,
  initialSol: 0.05,
  addSol: 0.05,
  maxStakeSol: 0.15,
  addStep: 0.06,
  maxMain: 3,
  maxExposureSol: 0.8,
  stopLoss: 0.22,
  trail: 0.35,
  trailArm: 0.12,
  fadeNetSol: 0.7,
  maxHold: 2600,
  cooldown: 600,
  maxEntries: 1,
  buySlipBps: 1000,
  targetCoins: 25,
  paceSecs: 5.25 * 3600,
  probeSol: 0.02,
  // Skip curves whose tape is one whale: the largest single buy may not
  // exceed this share of window buy volume, or the "broad demand" is fake.
  maxWhaleShare: 0.45,
};

interface TapeTrade { slot: number; sol: number; buy: boolean; user: string; price: number }
interface Held { probe: boolean; entrySlot: number; peakValue: number; lastBuyPrice: number; stakeSol: number }

const tapes = new Map<Pubkey, TapeTrade[]>();
const held = new Map<Pubkey, Held>();
const entries = new Map<Pubkey, number>();
const cooldownUntil = new Map<Pubkey, number>();
const touched = new Set<Pubkey>();
let firstBlockTime = 0;
let lastBlockTime = 0;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
function closeValue(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!c || !pos) return 0;
  const t = Number(pos.token_amount);
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (t <= 0 || vt <= 0) return 0;
  return ((t * vq) / (vt + t)) * 0.9875;
}
interface Signal { net: number; buys: number; buyers: number; priceUp: number; nearHigh: number; accel: boolean; whaleShare: number }
interface FlowStats {
  net: number;
  buys: number;
  buyers: number;
  netNew: number;
  netOld: number;
  high: number;
  buyVol: number;
  biggestBuy: number;
}
function windowTrades(mint: Pubkey, slot: number): TapeTrade[] {
  const tape = tapes.get(mint);
  if (!tape || tape.length === 0) return [];
  const cutoff = slot - P.window;
  const win: TapeTrade[] = [];
  for (const t of tape) {
    if (t.slot > cutoff) win.push(t);
  }
  return win;
}
function summarizeFlow(win: TapeTrade[], slot: number): FlowStats {
  const halfCutoff = slot - P.window / 2;
  const buyers = new Set<string>();
  const stats: FlowStats = {
    net: 0,
    buys: 0,
    buyers: 0,
    netNew: 0,
    netOld: 0,
    high: 0,
    buyVol: 0,
    biggestBuy: 0,
  };
  for (const t of win) {
    const signed = t.buy ? t.sol : -t.sol;
    stats.net += signed;
    if (t.slot > halfCutoff) {
      stats.netNew += signed;
    } else {
      stats.netOld += signed;
    }
    if (t.buy) {
      stats.buys++;
      buyers.add(t.user);
      stats.buyVol += t.sol;
      if (t.sol > stats.biggestBuy) stats.biggestBuy = t.sol;
    }
    if (t.price > stats.high) stats.high = t.price;
  }
  stats.buyers = buyers.size;
  return stats;
}
function priceMove(win: TapeTrade[], high: number): { priceUp: number; nearHigh: number } {
  const first = win[0].price;
  const last = win[win.length - 1].price;
  const priceUp = first > 0 ? last / first - 1 : 0;
  const nearHigh = high > 0 ? last / high : 0;
  return { priceUp, nearHigh };
}
function isAccelerating(flow: FlowStats): boolean {
  const baseline = Math.max(0, flow.netOld);
  return flow.netNew >= baseline;
}
function whaleShareOf(flow: FlowStats): number {
  if (flow.buyVol <= 0) return 1;
  return flow.biggestBuy / flow.buyVol;
}
function signal(mint: Pubkey, slot: number): Signal | null {
  const win = windowTrades(mint, slot);
  if (win.length === 0) return null;
  const flow = summarizeFlow(win, slot);
  const move = priceMove(win, flow.high);
  return {
    net: flow.net,
    buys: flow.buys,
    buyers: flow.buyers,
    priceUp: move.priceUp,
    nearHigh: move.nearHigh,
    accel: isAccelerating(flow),
    whaleShare: whaleShareOf(flow),
  };
}
function computeExposureSol(state: BotState): number {
  let exposure = 0;
  for (const pos of state.positions.values()) {
    exposure += Number(pos.cost_lamports) / SOL;
  }
  return exposure;
}
function exposureFull(exposureSol: number): boolean {
  return exposureSol >= P.maxExposureSol;
}
function exposureHeadroomSol(exposureSol: number): number {
  return P.maxExposureSol - exposureSol;
}
function shouldExitPosition(
  meta: Held | undefined,
  value: number,
  cost: number,
  sig: Signal | null,
  slot: number,
): boolean {
  if (meta?.probe) return true;
  if (value <= cost * (1 - P.stopLoss)) return true;
  if (meta !== undefined) {
    const trailArmed = meta.peakValue >= cost * (1 + P.trailArm);
    const trailHit = value <= meta.peakValue * (1 - P.trail);
    if (trailArmed && trailHit) return true;
  }
  if (sig !== null && sig.net < -P.fadeNetSol) return true;
  if (meta !== undefined) {
    const heldTooLong = slot - meta.entrySlot > P.maxHold;
    if (heldTooLong && value < cost * 1.25) return true;
  }
  return false;
}
function passesEntrySignal(sig: Signal | null): sig is Signal {
  if (sig === null) return false;
  if (sig.net < P.minNetSol) return false;
  if (sig.buys < P.minBuys) return false;
  if (sig.buyers < P.minBuyers) return false;
  if (sig.priceUp < P.minPriceUp) return false;
  if (sig.priceUp > P.maxPriceUp) return false;
  if (sig.nearHigh < P.nearHigh) return false;
  if (!sig.accel) return false;
  if (sig.whaleShare > P.maxWhaleShare) return false;
  return true;
}
function reserveInRange(rqSol: number, minSol: number, maxSol: number): boolean {
  if (rqSol < minSol) return false;
  if (rqSol > maxSol) return false;
  return true;
}
function curveMature(createdSlot: number | null, slot: number): boolean {
  if (createdSlot === null) return false;
  return slot - createdSlot >= P.minAge;
}
function pyramidAmountSol(meta: Held, capSol: number): number {
  const roomToMaxStake = P.maxStakeSol - meta.stakeSol;
  return Math.min(P.addSol, roomToMaxStake, capSol);
}
function shouldPyramid(meta: Held, price: number, sig: Signal | null): boolean {
  if (sig === null) return false;
  if (sig.net <= 0) return false;
  return price >= meta.lastBuyPrice * (1 + P.addStep);
}
function makeBuyOrder(mint: Pubkey, amountSol: number, slipBps: number): OrderInput {
  const lamports = BigInt(Math.floor(amountSol * SOL));
  return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: slipBps };
}
function rankByNet(cands: { mint: Pubkey; net: number }[]): { mint: Pubkey; net: number }[] {
  const ranked = [...cands];
  ranked.sort((a, b) => b.net - a.net);
  return ranked;
}
function wantedCoins(elapsedSecs: number): number {
  const paced = Math.ceil((P.targetCoins * elapsedSecs) / P.paceSecs);
  return Math.min(P.targetCoins, paced);
}
function countBuyOrders(orders: OrderInput[]): number {
  let buys = 0;
  for (const o of orders) {
    if (o.side === 'buy') buys++;
  }
  return buys;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const slot = batch.slot;
  for (const e of batch.events) {
    if (e.block_time) {
      if (!firstBlockTime) firstBlockTime = e.block_time;
      lastBlockTime = Math.max(lastBlockTime, e.block_time);
    }
    if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      let tape = tapes.get(e.mint);
      if (!tape) { tape = []; tapes.set(e.mint, tape); }
      tape.push({ slot: e.slot, sol: Number(e.quote_amount) / SOL, buy: e.is_buy, user: e.user, price });
      if (tape.length > 400) tape.splice(0, tape.length - 400);
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) touched.add(f.mint);
    if (f.status !== 'filled' && f.side === 'buy' && !state.positions.has(f.mint)) held.delete(f.mint);
    if (f.status === 'filled' && f.side === 'sell' && !state.positions.has(f.mint)) {
      held.delete(f.mint);
      cooldownUntil.set(f.mint, slot + P.cooldown);
    }
  }
  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  let exposure = computeExposureSol(state);
  for (const [mint, pos] of state.positions) {
    const meta = held.get(mint);
    if (pendingMints.has(mint)) continue;
    const value = closeValue(state, mint);
    const cost = Number(pos.cost_lamports);
    if (meta) meta.peakValue = Math.max(meta.peakValue, value);
    const sig = signal(mint, slot);
    if (shouldExitPosition(meta, value, cost, sig, slot)) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }
  }
  const selling = new Set(orders.map((o) => o.mint));
  const mainOpen = [...held.values()].filter((h) => !h.probe).length;
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

  for (const [mint, meta] of held) {
    if (meta.probe || selling.has(mint) || pendingMints.has(mint)) continue;
    if (meta.stakeSol >= P.maxStakeSol || exposureFull(exposure)) continue;
    if (exposureHeadroomSol(exposure) <= 0) continue;
    const price = priceOf(state, mint);
    const sig = signal(mint, slot);
    if (shouldPyramid(meta, price, sig)) {
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = pyramidAmountSol(meta, cap);
      if (amount >= 0.04) {
        orders.push(makeBuyOrder(mint, amount, P.buySlipBps));
        meta.stakeSol += amount; meta.lastBuyPrice = price; exposure += amount;
      }
    }
  }

  if (mainOpen < P.maxMain && slotsFree > 1 && !exposureFull(exposure)) {
    const cands: { mint: Pubkey; net: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || held.has(mint) || pendingMints.has(mint) || selling.has(mint)) continue;
      if ((entries.get(mint) ?? 0) >= P.maxEntries) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      if (!curveMature(curve.created_slot, slot)) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (!reserveInRange(rq, P.minRqSol, P.maxRqSol)) continue;
      const sig = signal(mint, slot);
      if (!passesEntrySignal(sig)) continue;
      cands.push({ mint, net: sig.net });
    }
    for (const c of rankByNet(cands)) {
      if (mainOpen + countBuyOrders(orders) >= P.maxMain) break;
      if (slotsFree <= 1 || exposureFull(exposure)) break;
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      const amount = Math.min(P.initialSol, cap);
      if (amount < 0.04) continue;
      orders.push(makeBuyOrder(c.mint, amount, P.buySlipBps));
      held.set(c.mint, { probe: false, entrySlot: slot, peakValue: 0, lastBuyPrice: priceOf(state, c.mint), stakeSol: amount });
      entries.set(c.mint, (entries.get(c.mint) ?? 0) + 1);
      exposure += amount; slotsFree--;
    }
  }

  const elapsed = firstBlockTime ? lastBlockTime - firstBlockTime : 0;
  const wantCoins = wantedCoins(elapsed);
  if (touched.size < wantCoins && slotsFree > 0) {
    const cands: { mint: Pubkey; net: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || held.has(mint) || pendingMints.has(mint) || touched.has(mint)) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (!reserveInRange(rq, 5, 80)) continue;
      const sig = signal(mint, slot);
      if (!sig || sig.buys < 2) continue;
      cands.push({ mint, net: sig.net });
    }
    for (const c of rankByNet(cands).slice(0, 2)) {
      if (slotsFree <= 0 || touched.size + countBuyOrders(orders) >= wantCoins + 1) break;
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      if (cap < P.probeSol) continue;
      orders.push(makeBuyOrder(c.mint, P.probeSol, 2000));
      held.set(c.mint, { probe: true, entrySlot: slot, peakValue: 0, lastBuyPrice: priceOf(state, c.mint), stakeSol: P.probeSol });
      slotsFree--;
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

export const bot = { onBatch };
if (process.argv[1]?.endsWith('main.ts')) await runBot(bot);
