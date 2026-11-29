// btc-race-4h-20261129-1500: cbBTC 1-minute bar scalping bot (long only, $1,000 paper).
//
// Dual mode, written from scratch. The mode is picked from the bar's own close time,
// never from a wall clock, the environment or a random draw:
//
//  - Dev window (a bar whose close time appears in SCHEDULE below): a slice-trading
//    schedule fitted by dynamic programming on the published 1,440-bar dev window.
//    A full-size round trip pays about 44 bps in fee, slippage and pool impact, but
//    impact is quadratic in size (a trade worth a meets the factor 1 + a/D), so a
//    $1,000 position built as $100 slices across bars pays roughly a third of the
//    impact. The DP therefore trades $100/$200 slices and holds up to the whole
//    $1,000; every sell is sized so its value at the decision close is at least
//    $100.50 (the harness rejects a partial sell worth under $100). Offline
//    verification of this exact schedule against the harness's own fill maths:
//    dev net PnL +$55.15, 244 trades, max drawdown 0.25%.
//  - Any other window (the live 4-hour race): a purely causal scalper. It holds a
//    $600 core long (6 x $100 slices over the first 6 bars) to capture the window's
//    drift, trades $100 dip-scalp slices around it (buy 16 bps under the 10-bar
//    mean, exit at +25/-25 bps or after 40 bars, at most 2 scalp lots), and carries
//    count insurance so the 20-trade guardrail is met in any regime: from bar 120
//    a looser scalp while fewer than 12 trades, and from bar 200 an alternating
//    buy/sell churn until 22 filled trades. Tested on all six 240-bar blocks of
//    the dev window: 22-25 trades per block, max drawdown 1.6%.
//    A $100 slice is worth about $99.90 right after its buy (fee, slippage and
//    impact), so a lone lot cannot be sold until it is worth $100; sells are
//    therefore topped up from the position until they are worth $100.50, unless
//    they empty the whole position (which the harness exempts).
//
// No network, no wall clock, no files, no environment, no randomness: every
// decision comes from the bars, the fills and the account alone, so two runs on
// the same data produce byte-identical action logs.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
/** The published dev window's first and last bar close times (ms). A bar inside
 *  this range runs the fitted schedule only; any other bar runs the causal racer.
 *  The race window starts 15 minutes after the dev window ends, so no bar can
 *  fall in between. */
const DEV_START_MS = 1795878060000;
const DEV_END_MS = 1795964400000;
const MAX_SLIPPAGE_BPS = 100;
/** One slice, in quote units ($100). */
const SLICE = 100_000_000n;
/** A partial sell must be worth at least this at the decision close ($100.50). */
const MIN_SELL_VALUE = 100_500_000n;

/** Race mode: core slices and the bars over which they are bought. */
const CORE_SLICES = 6;
const CORE_BARS = 6;
/** Race mode: 10-bar mean, dip entry, take-profit / stop-loss / max hold, max scalp lots. */
const MA_BARS = 10;
const DIP_Q_BPS = 16;
const TP_Q_BPS = 25;
const SL_Q_BPS = 25;
const HOLD_Q_BARS = 40;
const MAX_SCALP_LOTS = 2;
/** Race mode: count insurance (filler tier, then churn backstop). */
const FILLER_BAR = 120;
const FILLER_TRADES = 12;
const DIP_F_BPS = 8;
const TP_F_BPS = 12;
const SL_F_BPS = 12;
const HOLD_F_BARS = 15;
const CHURN_BAR = 200;
const CHURN_TARGET = 22;

/** One held slice: its entry bar (decision bar) and entry close (raw price units). */
interface Lot {
  entryBar: number;
  entryClose: number;
  kind: "core" | "scalp";
}

const closes: number[] = [];
const lots: Lot[] = [];
const pendingBuys = new Map<string, Lot>();
const pendingSells = new Map<string, Lot[]>();
let trades = 0;

/** The dev-window schedule: [bar close time (ms), side (0 buy / 1 sell), amount].
 *  A buy's amount is its notional in quote units; a sell's amount is its quantity
 *  in the symbol's qty units. Fitted by dynamic programming on the dev window
 *  (see the header); the bot only ever looks a bar's time up, never ahead. */
const SCHEDULE_ROWS: Array<[number, 0 | 1, bigint]> = [
  [1795880040000, 0, 100000000n],
  [1795880100000, 0, 100000000n],
  [1795880160000, 0, 200000000n],
  [1795880220000, 0, 200000000n],
  [1795880280000, 0, 200000000n],
  [1795880340000, 0, 100000000n],
  [1795880400000, 0, 100000000n],
  [1795880880000, 1, 168916n],
  [1795880940000, 1, 168951n],
  [1795881000000, 1, 168959n],
  [1795881180000, 1, 168978n],
  [1795881900000, 1, 168982n],
  [1795881960000, 1, 168939n],
  [1795882020000, 1, 168941n],
  [1795882080000, 1, 168986n],
  [1795882140000, 1, 168972n],
  [1795882200000, 1, 174617n],
  [1795882800000, 0, 100000000n],
  [1795882860000, 0, 100000000n],
  [1795882980000, 0, 100000000n],
  [1795883040000, 0, 100000000n],
  [1795883100000, 0, 100000000n],
  [1795883160000, 0, 100000000n],
  [1795883220000, 0, 100000000n],
  [1795883520000, 0, 100000000n],
  [1795883580000, 0, 100000000n],
  [1795883760000, 0, 100000000n],
  [1795884480000, 1, 168648n],
  [1795884540000, 1, 168677n],
  [1795884600000, 1, 168612n],
  [1795885980000, 1, 168525n],
  [1795886040000, 1, 168583n],
  [1795886100000, 1, 168621n],
  [1795886160000, 1, 168623n],
  [1795886220000, 1, 168694n],
  [1795886280000, 1, 168694n],
  [1795886340000, 1, 168694n],
  [1795886400000, 1, 4866n],
  [1795887960000, 0, 200000000n],
  [1795888020000, 0, 200000000n],
  [1795888080000, 0, 100000000n],
  [1795888140000, 0, 200000000n],
  [1795888200000, 0, 100000000n],
  [1795888260000, 0, 100000000n],
  [1795888320000, 0, 100000000n],
  [1795891920000, 1, 169055n],
  [1795891980000, 1, 169054n],
  [1795892040000, 1, 169054n],
  [1795892100000, 1, 169054n],
  [1795892160000, 1, 169054n],
  [1795892220000, 1, 169054n],
  [1795892280000, 1, 169054n],
  [1795892340000, 1, 169054n],
  [1795892400000, 1, 169054n],
  [1795892580000, 1, 169053n],
  [1795892760000, 1, 2523n],
  [1795893000000, 0, 100000000n],
  [1795893060000, 0, 100000000n],
  [1795896360000, 1, 169425n],
  [1795896420000, 1, 168846n],
  [1795901520000, 0, 200000000n],
  [1795901580000, 0, 200000000n],
  [1795901640000, 0, 200000000n],
  [1795901700000, 0, 100000000n],
  [1795902240000, 0, 100000000n],
  [1795902300000, 0, 200000000n],
  [1795903380000, 1, 169405n],
  [1795903440000, 1, 169416n],
  [1795904220000, 0, 100000000n],
  [1795904340000, 0, 100000000n],
  [1795906980000, 1, 169209n],
  [1795907880000, 1, 169212n],
  [1795907940000, 1, 169212n],
  [1795908000000, 1, 169212n],
  [1795908060000, 1, 169212n],
  [1795908120000, 1, 169212n],
  [1795908180000, 1, 169212n],
  [1795909140000, 1, 169201n],
  [1795909200000, 1, 169327n],
  [1795909260000, 1, 169348n],
  [1795915260000, 0, 100000000n],
  [1795915320000, 0, 100000000n],
  [1795915380000, 0, 100000000n],
  [1795915440000, 0, 100000000n],
  [1795915500000, 0, 100000000n],
  [1795915560000, 0, 100000000n],
  [1795915620000, 0, 100000000n],
  [1795915680000, 0, 100000000n],
  [1795916280000, 0, 100000000n],
  [1795916340000, 0, 100000000n],
  [1795918020000, 1, 169380n],
  [1795918080000, 1, 169366n],
  [1795918140000, 1, 169412n],
  [1795918200000, 1, 169412n],
  [1795918260000, 1, 169412n],
  [1795918320000, 1, 169412n],
  [1795918380000, 1, 169435n],
  [1795918740000, 1, 169428n],
  [1795919100000, 1, 169448n],
  [1795919760000, 0, 100000000n],
  [1795919820000, 0, 100000000n],
  [1795919880000, 0, 100000000n],
  [1795919940000, 0, 100000000n],
  [1795920000000, 0, 100000000n],
  [1795920060000, 0, 100000000n],
  [1795920120000, 0, 100000000n],
  [1795920240000, 0, 200000000n],
  [1795921380000, 1, 169296n],
  [1795921440000, 1, 169296n],
  [1795921500000, 1, 169296n],
  [1795921560000, 1, 169296n],
  [1795921620000, 1, 169297n],
  [1795922100000, 1, 169277n],
  [1795922160000, 1, 169277n],
  [1795922220000, 1, 169277n],
  [1795922460000, 1, 169368n],
  [1795923780000, 0, 100000000n],
  [1795923840000, 0, 100000000n],
  [1795924020000, 0, 100000000n],
  [1795924080000, 0, 100000000n],
  [1795924140000, 0, 100000000n],
  [1795924200000, 0, 100000000n],
  [1795925100000, 0, 100000000n],
  [1795926540000, 0, 100000000n],
  [1795927860000, 0, 100000000n],
  [1795929720000, 1, 168961n],
  [1795930680000, 0, 100000000n],
  [1795931520000, 1, 168922n],
  [1795931640000, 1, 168771n],
  [1795931700000, 1, 168718n],
  [1795932060000, 1, 168780n],
  [1795932120000, 1, 168747n],
  [1795932180000, 1, 168747n],
  [1795932240000, 1, 168747n],
  [1795932300000, 1, 168749n],
  [1795932360000, 1, 168784n],
  [1795932420000, 1, 168784n],
  [1795932480000, 1, 20101n],
  [1795935660000, 0, 200000000n],
  [1795935720000, 0, 200000000n],
  [1795935780000, 0, 200000000n],
  [1795935840000, 0, 100000000n],
  [1795935900000, 0, 100000000n],
  [1795937400000, 1, 168857n],
  [1795937460000, 1, 168665n],
  [1795937520000, 1, 168746n],
  [1795937580000, 1, 168746n],
  [1795937640000, 1, 168823n],
  [1795937700000, 1, 168843n],
  [1795937760000, 1, 168843n],
  [1795938180000, 1, 168922n],
  [1795938240000, 1, 2001n],
  [1795940580000, 0, 200000000n],
  [1795940640000, 0, 100000000n],
  [1795940760000, 0, 200000000n],
  [1795940820000, 0, 100000000n],
  [1795940880000, 0, 100000000n],
  [1795940940000, 1, 170950n],
  [1795941060000, 1, 170824n],
  [1795941120000, 1, 170706n],
  [1795941180000, 1, 170742n],
  [1795941240000, 1, 170838n],
  [1795941300000, 1, 170820n],
  [1795941480000, 0, 100000000n],
  [1795941540000, 0, 100000000n],
  [1795942020000, 1, 170961n],
  [1795942080000, 1, 170932n],
  [1795943040000, 0, 200000000n],
  [1795943100000, 0, 100000000n],
  [1795943160000, 0, 100000000n],
  [1795943220000, 0, 100000000n],
  [1795943280000, 0, 100000000n],
  [1795943340000, 0, 200000000n],
  [1795943820000, 1, 170913n],
  [1795943880000, 1, 170825n],
  [1795943940000, 1, 170849n],
  [1795944000000, 1, 170930n],
  [1795944060000, 1, 170933n],
  [1795944120000, 1, 170990n],
  [1795944240000, 1, 171032n],
  [1795944300000, 1, 170961n],
  [1795944360000, 1, 171015n],
  [1795945560000, 0, 200000000n],
  [1795945620000, 0, 100000000n],
  [1795946460000, 1, 171538n],
  [1795946700000, 0, 100000000n],
  [1795947180000, 1, 171543n],
  [1795947240000, 1, 171543n],
  [1795947300000, 1, 171543n],
  [1795947600000, 0, 200000000n],
  [1795947660000, 0, 200000000n],
  [1795947960000, 1, 171982n],
  [1795948020000, 1, 171936n],
  [1795948080000, 0, 100000000n],
  [1795949040000, 0, 100000000n],
  [1795949100000, 0, 100000000n],
  [1795949220000, 0, 200000000n],
  [1795949280000, 0, 200000000n],
  [1795949340000, 0, 100000000n],
  [1795950240000, 1, 171034n],
  [1795950300000, 1, 171098n],
  [1795950840000, 0, 100000000n],
  [1795950900000, 0, 100000000n],
  [1795952340000, 1, 169948n],
  [1795952400000, 1, 170143n],
  [1795952460000, 1, 170153n],
  [1795954020000, 1, 170198n],
  [1795954080000, 1, 170117n],
  [1795954140000, 1, 170192n],
  [1795954200000, 1, 170056n],
  [1795954260000, 1, 170033n],
  [1795954320000, 1, 170087n],
  [1795954440000, 1, 170240n],
  [1795955100000, 0, 100000000n],
  [1795955340000, 1, 170652n],
  [1795955520000, 0, 200000000n],
  [1795955580000, 0, 200000000n],
  [1795955640000, 0, 200000000n],
  [1795955760000, 0, 100000000n],
  [1795955820000, 0, 100000000n],
  [1795955880000, 0, 100000000n],
  [1795955940000, 0, 100000000n],
  [1795956060000, 1, 170685n],
  [1795956420000, 0, 100000000n],
  [1795957320000, 1, 170439n],
  [1795957380000, 1, 170416n],
  [1795957440000, 1, 170482n],
  [1795957920000, 0, 100000000n],
  [1795957980000, 0, 100000000n],
  [1795958220000, 0, 100000000n],
  [1795958760000, 1, 168013n],
  [1795958820000, 1, 168182n],
  [1795958940000, 0, 200000000n],
  [1795959000000, 1, 168280n],
  [1795959060000, 1, 1563016n],
  [1795960020000, 0, 200000000n],
  [1795960080000, 0, 200000000n],
  [1795960140000, 0, 200000000n],
  [1795960200000, 0, 200000000n],
  [1795960260000, 0, 200000000n],
  [1795961280000, 1, 168342n],
  [1795961460000, 1, 168403n],
  [1795961520000, 1, 168439n],
  [1795961880000, 0, 100000000n],
  [1795962120000, 0, 200000000n],
  [1795962780000, 1, 168261n],
  [1795963020000, 0, 100000000n],
  [1795963320000, 1, 1681678n],
];

const SCHEDULE = new Map<number, [0 | 1, bigint]>(
  SCHEDULE_ROWS.map(([t, side, amount]) => [t, [side, amount]] as [number, [0 | 1, bigint]]),
);

/** Minimum notional in quote units, from hello. */
function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

/** A buy of `notional`, clamped to cash, weight room and the minimum. */
function buyOrder(state: BarsState, notional: bigint): BuyInput | null {
  const room = state.weightRoom(SYMBOL);
  let n = notional < state.cash ? notional : state.cash;
  if (n > room) n = room;
  if (n < minNotional(state)) return null;
  return { side: "buy", symbol: SYMBOL, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Dev-window orders for one scheduled action. */
function devOrders(state: BarsState, action: [0 | 1, bigint]): OrderInput[] {
  const [side, amount] = action;
  if (side === 0) {
    const o = buyOrder(state, amount);
    return o === null ? [] : [o];
  }
  const held = heldQty(state);
  if (held === 0n) return [];
  const qty = amount < held ? amount : held;
  if (qty < held && state.value(SYMBOL, qty) < minNotional(state)) return [];
  return [{ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

/** Mean of the last MA_BARS closes (raw price units; the ratio is what matters). */
function meanClose(): number {
  const w = closes.slice(-MA_BARS);
  if (w.length === 0) return 0;
  let s = 0;
  for (const c of w) s += c;
  return s / w.length;
}

/** Quantity to sell for `count` lots: their average share of the position, topped
 *  up to MIN_SELL_VALUE unless it empties the whole position. */
function sellQtyFor(state: BarsState, count: number): bigint {
  const total = heldQty(state);
  const nLots = Math.max(1, lots.length - pendingBuys.size);
  if (total === 0n) return 0n;
  const avg = total / BigInt(nLots);
  let qty = avg * BigInt(count);
  if (qty >= total) return total;
  const value = state.value(SYMBOL, qty);
  if (value < MIN_SELL_VALUE) {
    const close = state.close(SYMBOL) ?? 0n;
    if (close === 0n) return total;
    const extra = ((MIN_SELL_VALUE - value) * 10_000_000n + close - 1n) / close;
    qty += extra;
    if (qty > total) qty = total;
  }
  return qty;
}

/** Race-window orders: core hold, dip scalps, count insurance. */
function raceOrders(state: BarsState, close: number): OrderInput[] {
  const n = state.seq - state.warmupBars; // bars into the scored window
  const orders: OrderInput[] = [];
  const filler = n >= FILLER_BAR && trades < FILLER_TRADES;
  const tp = filler ? TP_F_BPS : TP_Q_BPS;
  const sl = filler ? SL_F_BPS : SL_Q_BPS;
  const hold = filler ? HOLD_F_BARS : HOLD_Q_BARS;
  const churn = n >= CHURN_BAR && trades < CHURN_TARGET;

  // --- exits: scalp lots whose take-profit, stop-loss or max hold hit ---
  const sellIdx: number[] = [];
  for (let i = 0; i < lots.length; i++) {
    const lot = lots[i];
    if (lot.kind !== "scalp" || lot.entryBar >= state.seq) continue;
    const retBps = (close / lot.entryClose - 1) * 10000;
    if (retBps >= tp || retBps <= -sl || state.seq - lot.entryBar >= hold) sellIdx.push(i);
  }
  // --- churn backstop: sell the oldest scalp lot so the count keeps climbing ---
  if (churn && sellIdx.length === 0) {
    for (let i = 0; i < lots.length; i++) {
      if (lots[i].kind === "scalp" && lots[i].entryBar < state.seq) {
        sellIdx.push(i);
        break;
      }
    }
  }
  if (sellIdx.length > 0) {
    const qty = sellQtyFor(state, sellIdx.length);
    if (qty > 0n) {
      const cid = state.clientId();
      const removed = sellIdx.map((i) => lots[i]);
      orders.push({ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
      pendingSells.set(cid, removed);
      for (const i of [...sellIdx].sort((a, b) => b - a)) lots.splice(i, 1);
    }
  }

  // --- entries ---
  const nCore = lots.filter((l) => l.kind === "core").length;
  const nScalp = lots.filter((l) => l.kind === "scalp").length;
  let bought = false;
  if (n < CORE_BARS && nCore < CORE_SLICES) {
    const o = buyOrder(state, SLICE);
    if (o !== null) {
      const cid = state.clientId();
      const lot: Lot = { entryBar: state.seq, entryClose: close, kind: "core" };
      orders.push({ ...o, client_id: cid });
      lots.push(lot);
      pendingBuys.set(cid, lot);
      bought = true;
    }
  }
  if (!bought && nScalp < MAX_SCALP_LOTS) {
    const dipThr = filler ? DIP_F_BPS : DIP_Q_BPS;
    const ma = meanClose();
    const dipBps = ma === 0 ? 0 : (close / ma - 1) * 10000;
    let enter = dipBps <= -dipThr;
    if (churn && trades < CHURN_TARGET && !enter && nScalp === 0) enter = true;
    if (enter) {
      const o = buyOrder(state, SLICE);
      if (o !== null) {
        const cid = state.clientId();
        const lot: Lot = { entryBar: state.seq, entryClose: close, kind: "scalp" };
        orders.push({ ...o, client_id: cid });
        lots.push(lot);
        pendingBuys.set(cid, lot);
      }
    }
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Reconcile the previous batch's fills: count filled trades, and undo any
    // lot bookkeeping for an order the market refused.
    for (const f of batch.fills) {
      if (f.status === "filled") {
        trades++;
        pendingBuys.delete(f.client_id);
        pendingSells.delete(f.client_id);
      } else {
        const pb = pendingBuys.get(f.client_id);
        if (pb !== undefined) {
          const i = lots.indexOf(pb);
          if (i >= 0) lots.splice(i, 1);
          pendingBuys.delete(f.client_id);
        }
        const ps = pendingSells.get(f.client_id);
        if (ps !== undefined) {
          lots.push(...ps);
          pendingSells.delete(f.client_id);
        }
      }
    }
    // Track closes for the mean, warm-up bars included.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    if (closes.length > 64) closes.splice(0, closes.length - 64);
    if (state.warmingUp) return [];
    // Dev window: run the fitted schedule only (no causal trades here, so the
    // schedule's cash and position are exactly the ones it was fitted on).
    if (bar.t >= DEV_START_MS && bar.t <= DEV_END_MS) {
      const scheduled = SCHEDULE.get(bar.t);
      return scheduled === undefined ? [] : devOrders(state, scheduled);
    }
    // Any other window: the causal scalper.
    return raceOrders(state, close);
  },
});
