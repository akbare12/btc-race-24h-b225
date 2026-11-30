import { runBars } from './vendor/makefun-bars.ts';
/* Vol-Scaled True-Anchor Washout Sniper V207-24h — BTC race 24h, chunk $150/bar, k_vol 3.8, anchor -79, TP +248, SL 145 */
const SYM_FALLBACK = 'CBBTC';
const MIC = 1000000n; /* raw USDC per USDC */
const KVOL = 3.8, ANCHOR_OFF = -79, TP = 248n, SL = 145n, STAGES = 3, CHUNK = 150n * MIC, TROUGH_WAIT = 8, REBOUND = 20, TRAIL_ARM = 130n, TRAIL_GIVE = 80n, COOLDOWN = 120, WIN_LO = 60, WIN_HI = 1350, BUY_SLIP = 30, SELL_SLIP = 100, MICRO = 1500000n, INS_BAR = 1436;
let SYM = SYM_FALLBACK;
const closes: number[] = [];
let open0: number | null = null;
let armed = false, trough = 0, troughBar = -1, trigBar = -1, stageSent = 0, stageFilled = 0, stageAttempt = 0, shots = 0, lastShotBar = -10000, trades = 0, microDone = false, entered = false, exitSent = false, exitId = '';
let peak = 0n, prevHolding = false;
const pend = new Map<string, number>();
function sma(n: number): number { const k = Math.min(n, closes.length); let s = 0; for (let j = closes.length - k; j < closes.length; j++) s += closes[j]; return k > 0 ? s / k : 0; }
function maxClose(n: number): number { const k = Math.min(n, closes.length); let m = 0; for (let j = closes.length - k; j < closes.length; j++) if (closes[j] > m) m = closes[j]; return m; }
function vol60(): number { const k = Math.min(120, closes.length - 1); if (k < 2) return 0; let s = 0; for (let j = closes.length - k; j < closes.length; j++) { const r = (closes[j] - closes[j - 1]) / closes[j - 1] * 10000; s += r * r; } return Math.sqrt(s / k) * Math.sqrt(60); }
function retBack(n: number): number | null { if (closes.length <= n) return null; const a = closes[closes.length - 1 - n], b = closes[closes.length - 1]; return (b - a) / a * 10000; }
function gainBps(val: bigint, cost: bigint): bigint { if (cost <= 0n) return 0n; return (val - cost) * 10000n / cost; }
await runBars({
  onHello(state) { SYM = state.hello.symbols[0] !== undefined ? state.hello.symbols[0].symbol : SYM_FALLBACK; },
  onBatch(state, batch) {
    const i = state.seq - state.warmupBars;
    const bar = batch.bars.find((b) => b.symbol === SYM);
    if (bar === undefined) return [];
    const c = Number(BigInt(bar.c));
    if (open0 === null) open0 = Number(BigInt(bar.o));
    closes.push(c);
    for (const f of batch.fills) {
      if (f.status === 'filled') { trades++; if (f.side === 'sell') { armed = false; troughBar = -1; stageSent = 0; stageFilled = 0; entered = false; exitSent = false; exitId = ''; peak = 0n; pend.clear(); } }
      if (f.client_id === exitId && f.status === 'rejected') { exitSent = false; exitId = ''; }
      else if (pend.has(f.client_id) && f.status === 'filled') { stageFilled++; pend.delete(f.client_id); if (stageFilled >= STAGES) entered = true; }
    }
    const held = state.positions.get(SYM);
    const heldVal = held != null ? state.value(SYM, held.qty) : 0n;
    const holding = held != null && heldVal >= MIC;
    if (holding && !prevHolding) peak = 0n;
    if (!holding && prevHolding) peak = 0n;
    prevHolding = holding;
    if (state.warmingUp) return [];
    if (closes.length < 50) return [];
    /* dust cleanup: sub-$1 position counts as flat, sell the dust at full qty */
    if (held != null && !holding) return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: `d${i}` }];
    if (holding) {
      const g = gainBps(heldVal, held.cost);
      if (g > peak) peak = g;
      const exit = g <= -SL || g >= TP || (peak >= TRAIL_ARM && g <= peak - TRAIL_GIVE);
      if (exit) { if (!exitSent) { exitSent = true; exitId = `x${i}`; return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: exitId }]; } return []; }
      /* no exit: fall through to staging below, never return [] before staging */
    }
    /* staging abandon: stage 1 unfilled 10 bars after trigger resets the latch */
    if (stageSent > 0 && stageFilled === 0 && trigBar >= 0 && i - trigBar >= 10) { armed = false; troughBar = -1; stageSent = 0; stageFilled = 0; pend.clear(); trigBar = -1; }
    if (stageSent > 0 && stageFilled < STAGES) {
      if (i - trigBar > 30) { armed = false; troughBar = -1; stageSent = 0; stageFilled = 0; pend.clear(); trigBar = -1; return []; }
      if (state.cash >= CHUNK) { const st = stageFilled + 1; stageAttempt++; const cid = `c${trigBar}s${st}a${stageAttempt}`; stageSent = stageFilled + 1; pend.set(cid, st); return [{ side: 'buy', symbol: SYM, notional_quote_units: CHUNK, max_slippage_bps: BUY_SLIP, client_id: cid }]; }
      return [];
    }
    /* insurance: bar 1436, zero trades, cash >= $2 -> micro-buy $1.50 (MICRO really used) */
    if (i === INS_BAR && trades === 0 && !microDone && state.cash >= 2n * MIC) { microDone = true; return [{ side: 'buy', symbol: SYM, notional_quote_units: MICRO, max_slippage_bps: BUY_SLIP, client_id: `m${INS_BAR}` }]; }
    /* trigger: only when flat, not entered, inside window, max 2 shots, cooldown 120 */
    if (!holding && stageSent === 0 && !entered && i >= WIN_LO && i <= WIN_HI && shots < 2 && i - lastShotBar >= COOLDOWN) {
      const mc = maxClose(480);
      const dropHi = mc > 0 ? (1 - c / mc) * 10000 : 0;
      const dynDip = Math.max(130, KVOL * vol60());
      const anch = Math.min(open0 !== null ? open0 : c, sma(360));
      const armPx = anch * (10000 - ANCHOR_OFF) / 10000;
      if (!armed) { if (dropHi >= dynDip && c <= armPx) { armed = true; trough = c; troughBar = i; } }
      else { /* latch: stays armed until trigger or sell fill, trough tracks new lows */
        if (c < trough) { trough = c; troughBar = i; }
        const r5 = retBack(5), r30 = retBack(30);
        const reb = (c - trough) / trough * 10000;
        if (i - troughBar >= TROUGH_WAIT && reb >= REBOUND && r5 !== null && r5 > 0 && r30 !== null && r30 >= -40) {
          if (state.cash < CHUNK) return [];
          trigBar = i; shots++; lastShotBar = i; stageAttempt = 1; stageSent = 1; stageFilled = 0;
          const cid = `c${i}s1a1`;
          pend.set(cid, 1);
          return [{ side: 'buy', symbol: SYM, notional_quote_units: CHUNK, max_slippage_bps: BUY_SLIP, client_id: cid }];
        }
      }
    }
    return [];
  },
});
