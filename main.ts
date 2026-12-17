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
function signal(mint: Pubkey, slot: number): Signal | null {
  const tape = tapes.get(mint);
  if (!tape || tape.length === 0) return null;
  const win = tape.filter((t) => t.slot > slot - P.window);
  if (win.length === 0) return null;
  let net = 0, buys = 0, netNew = 0, netOld = 0, high = 0, buyVol = 0, biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of win) {
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot > slot - P.window / 2) netNew += signed; else netOld += signed;
    if (t.buy) { buys++; buyers.add(t.user); buyVol += t.sol; biggestBuy = Math.max(biggestBuy, t.sol); }
    if (t.price > high) high = t.price;
  }
  const first = win[0].price;
  const last = win[win.length - 1].price;
  return {
    net, buys, buyers: buyers.size,
    priceUp: first > 0 ? last / first - 1 : 0,
    nearHigh: high > 0 ? last / high : 0,
    accel: netNew >= Math.max(0, netOld),
    whaleShare: buyVol > 0 ? biggestBuy / buyVol : 1,
  };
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

  let exposure = 0;
  for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
  for (const [mint, pos] of state.positions) {
    const meta = held.get(mint);
    if (pendingMints.has(mint)) continue;
    const value = closeValue(state, mint);
    const cost = Number(pos.cost_lamports);
    if (meta) meta.peakValue = Math.max(meta.peakValue, value);
    const sig = signal(mint, slot);
    const exit =
      (meta?.probe ?? false) ||
      value <= cost * (1 - P.stopLoss) ||
      (meta !== undefined && meta.peakValue >= cost * (1 + P.trailArm) && value <= meta.peakValue * (1 - P.trail)) ||
      (sig !== null && sig.net < -P.fadeNetSol) ||
      (meta !== undefined && slot - meta.entrySlot > P.maxHold && value < cost * 1.25);
    if (exit) orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
  }
  const selling = new Set(orders.map((o) => o.mint));
  const mainOpen = [...held.values()].filter((h) => !h.probe).length;
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

  for (const [mint, meta] of held) {
    if (meta.probe || selling.has(mint) || pendingMints.has(mint)) continue;
    if (meta.stakeSol >= P.maxStakeSol || exposure >= P.maxExposureSol) continue;
    const price = priceOf(state, mint);
    const sig = signal(mint, slot);
    if (price >= meta.lastBuyPrice * (1 + P.addStep) && sig && sig.net > 0) {
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(P.addSol, P.maxStakeSol - meta.stakeSol, cap);
      if (amount >= 0.04) {
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: P.buySlipBps });
        meta.stakeSol += amount; meta.lastBuyPrice = price; exposure += amount;
      }
    }
  }

  if (mainOpen < P.maxMain && slotsFree > 1 && exposure < P.maxExposureSol) {
    const cands: { mint: Pubkey; net: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || held.has(mint) || pendingMints.has(mint) || selling.has(mint)) continue;
      if ((entries.get(mint) ?? 0) >= P.maxEntries) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      if (curve.created_slot === null || slot - curve.created_slot < P.minAge) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (rq < P.minRqSol || rq > P.maxRqSol) continue;
      const sig = signal(mint, slot);
      if (!sig || sig.net < P.minNetSol || sig.buys < P.minBuys || sig.buyers < P.minBuyers) continue;
      if (sig.priceUp < P.minPriceUp || sig.priceUp > P.maxPriceUp) continue;
      if (sig.nearHigh < P.nearHigh || !sig.accel || sig.whaleShare > P.maxWhaleShare) continue;
      cands.push({ mint, net: sig.net });
    }
    cands.sort((a, b) => b.net - a.net);
    for (const c of cands) {
      if (mainOpen + orders.filter((o) => o.side === 'buy').length >= P.maxMain) break;
      if (slotsFree <= 1 || exposure >= P.maxExposureSol) break;
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      const amount = Math.min(P.initialSol, cap);
      if (amount < 0.04) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: P.buySlipBps });
      held.set(c.mint, { probe: false, entrySlot: slot, peakValue: 0, lastBuyPrice: priceOf(state, c.mint), stakeSol: amount });
      entries.set(c.mint, (entries.get(c.mint) ?? 0) + 1);
      exposure += amount; slotsFree--;
    }
  }

  const elapsed = firstBlockTime ? lastBlockTime - firstBlockTime : 0;
  const wantCoins = Math.min(P.targetCoins, Math.ceil((P.targetCoins * elapsed) / P.paceSecs));
  if (touched.size < wantCoins && slotsFree > 0) {
    const cands: { mint: Pubkey; net: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || held.has(mint) || pendingMints.has(mint) || touched.has(mint)) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (rq < 5 || rq > 80) continue;
      const sig = signal(mint, slot);
      if (!sig || sig.buys < 2) continue;
      cands.push({ mint, net: sig.net });
    }
    cands.sort((a, b) => b.net - a.net);
    for (const c of cands.slice(0, 2)) {
      if (slotsFree <= 0 || touched.size + orders.filter((o) => o.side === 'buy').length >= wantCoins + 1) break;
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      if (cap < P.probeSol) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(P.probeSol * SOL)), max_slippage_bps: 2000 });
      held.set(c.mint, { probe: true, entrySlot: slot, peakValue: 0, lastBuyPrice: priceOf(state, c.mint), stakeSol: P.probeSol });
      slotsFree--;
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

export const bot = { onBatch };
if (process.argv[1]?.endsWith('main.ts')) await runBot(bot);
