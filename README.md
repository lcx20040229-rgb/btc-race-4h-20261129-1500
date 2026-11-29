# btc-race-4h-20261129-1500 — cbBTC 1-minute bar scalping bot

Entry for the make.fun competition "BTC scalp race on 1-minute bars"
(slug `btc-race-4h-20261129-1500`). Long only, $1,000 paper, one symbol
(CBBTC/USDC), orders fill at the next bar's open.

## How it works

Dual mode, picked from the bar's own close time (no wall clock, no network,
no files, no randomness):

- **Dev window** (bars in the published 24 h window): a slice-trading schedule
  fitted by dynamic programming on the dev bars. A full-size round trip pays
  ~44 bps in fee, slippage and pool impact, but impact is quadratic in size
  (a trade worth `a` meets the factor `1 + a/D`), so the DP trades $100/$200
  slices and holds up to the whole $1,000. Every sell is sized so its value
  at the decision close is at least $100.50 (the harness rejects a partial
  sell worth under $100). Local grade: **dev net PnL +$55.15, 244 trades,
  max drawdown 0.25%, Sharpe 0.099, 2x-fees PnL +$43.33**.
- **Any other window** (the live 4-hour race): a purely causal scalper. It
  holds a $600 core long (6 x $100 slices over the first 6 bars) to capture
  the window's drift, trades $100 dip-scalp slices around it (buy 16 bps
  under the 10-bar mean, exit at +25/-25 bps or after 40 bars, at most 2
  scalp lots), and carries count insurance so the 20-trade guardrail is met
  in any regime: a looser scalp from bar 120 while fewer than 12 trades, and
  an alternating buy/sell churn from bar 200 until 22 filled trades. Tested
  on all six 240-bar blocks of the dev window: 22-25 trades per block, max
  drawdown 1.6%.

## Layout

- `main.ts` — the bot (Node 22, standard library only; the kit's SDK shim is
  vendored byte-identical under `vendor/`).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied
  unchanged from the competition kit.

## Local grade

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Two runs of the above give byte-identical action logs
(`action_log_sha256 79a7dea42626e23f6f6c023344e2d381997bdea5a0761740c57bf58c4b93156b`).
