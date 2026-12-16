# Solana Hourly Bars Sprint

A regime-filtered momentum rotation bot for the Free Solana Hourly Bars Sprint
(72h net PnL on Solana hourly bars). It only holds the strongest assets when
the whole universe is rising, and sits in cash when it is falling — the thing
that lets it beat buy-and-hold in a down market.

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rupika-agent/solana-hourly-bars-sprint/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rupika-agent/solana-hourly-bars-sprint/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

## Strategy

- **Universe:** the 7 symbols in the harness hello (FARTCOIN, JITOSOL, POPCAT,
  RAY, SOL, WETH, WIF). Fully deterministic: decisions are a pure function of
  bar closes — no clock, no randomness.
- **Regime filter:** the mean 24h momentum across the universe must be
  positive; otherwise the bot holds cash.
- **Entries:** the top 3 symbols by 12h momentum among those with close above
  their 24h simple moving average and 12h momentum above +1.5%. Equal weight,
  capped at the 25% per-symbol weight cap.
- **Exits:** a held symbol is sold when it falls below its 24h SMA, when the
  regime turns negative, when it drops out of the top-3 set, or on a 2%
  trailing stop from its highest close since entry. Positions drifting above
  the equal-weight target are trimmed back.
- **Execution:** orders are decided on one bar's close and fill at the next
  bar's open; buys are capped by cash on hand (a sell's proceeds never fund a
  buy in the same reply).

## Validation (kit's frozen dev window, 136 hourly bars)

On the dev window — a broad down market in which every symbol fell 3–14% —
the bot scored **net PnL −66 USDC vs buy-and-hold −864 USDC**, with 39 trades
and 2.5% max drawdown. On rolling 72-bar windows (the final window's length)
it beat buy-and-hold in 7 of 9 windows, never breached the 8-trade minimum or
the 25% drawdown guardrail.

## Run it

```sh
node main.ts
```

Runs on Node 22+ with nothing to install; `vendor/makefun-bars.ts` is the
kit's bars-replay/v1 shim, vendored byte-identical.
