# Solana trading bot: real-time engine and honest backtesting

![CI](../../actions/workflows/ci.yml/badge.svg) ![Tests](https://img.shields.io/badge/tests-322%20passing-brightgreen) ![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)

![Solana bot developer](galerie/1-couverture.png)

A production-grade Solana trading bot written in strict TypeScript. It was built, run live and stress-tested on mainnet from November to December 2026.
This repository is a **portfolio showcase**: it shows how I build and test trading systems. I'm available to build yours.

> **No profit promises.** This bot is here to show engineering and testing quality. Most popular memecoin strategies lose money once you count latency, fees and rug pulls, and the research below shows it. I help clients find that out *before* they risk real money.
>
> **Not financial advice.** I deliver software; clients run it themselves and stay responsible for their own trading decisions. I never manage funds or ask for private keys.

## What it does

| Layer | Highlights |
| --- | --- |
| **1. Data** | Yellowstone **gRPC** stream (processed commitment), WebSocket fallback, automatic RPC failover, lag watchdog with reconnect, gap recovery, on-chain clock |
| **2. Parsing** | pump.fun bonding curve and **PumpSwap** AMM decoding (Anchor events, IDL 2026), virtual reserves, quote-mint detection, oriented swaps |
| **3. Strategy** | Pluggable strategy registry: momentum, new-pool, shadow/benchmark strategies, random control group |
| **4. Risk** | Deterministic veto layer: fixed size, max positions, per-minute entry cap, **loss budget checked before every buy** (realized + worst case of open positions), circuit breaker, creator blacklist |
| **5. Execution** | Paper executor (fees, priority fee, Jito tip, ATA rent, latency, slippage, failures) and **live executor**: Jito bundles, price protection, retry on re-read pool, dedicated wallet guard, "shadow" mode (decides without sending) |
| **6. Monitoring** | Millisecond JSONL logs, p50/p95 latencies, PnL reports, Monte Carlo (10,000 replays), HTML dashboard, live vs. simulated comparison |

## Quality

- **~21,000 lines** of strict TypeScript, no `any` shortcuts on the hot path.
- **322 automated tests**: parser, risk manager, execution, failover, replay. Run `npm run check`.
- Secrets never logged: API keys and tokens are masked in every log line. The private key stays in a local file outside the project.

## Honest backtesting method

Every strategy study followed the same protocol:

1. **Pre-registered**: rules, data split and pass criteria are written *before* running the simulation.
2. **Train / validation / untouched test** split. Variants are chosen on training data only.
3. **Realistic fills**: 0.4–2 s latency, real pool fees, AMM price impact, sells at the *actual* price during rug pulls (never at the stop level).
4. **No survivorship bias**: dead and delisted tokens are included (e.g. LUNA, FTT on the CEX side).
5. **Concentration check**: a result must survive removing its 5 best tokens.

More than 50 studies ran this way: sniping new pools, copy-trading top wallets, YouTube-style take-profit ladders, LP provision, trend and momentum, funding carry, and intraday patterns. The same protocol tells clients what works and what doesn't.

![Architecture](galerie/2-architecture.png)

## Quick start

```bash
npm ci
cp .env.example .env   # paper mode by default; add your own RPC / gRPC endpoint
npm run check          # typecheck + 322 tests
npm run sim            # 30-minute session on a simulated market
```

## Hire me

I build Solana bots and tools, and test strategies honestly:

- **Alerts**: wallet or new-pool tracking with Telegram alerts.
- **Strategy audit**: a realistic replay of your strategy on real on-chain data, with a clear report.
- **Paper bot**: a full bot with simulator and dashboard.
- **Live bot**: gRPC + Jito execution, risk limits, deployment.

I don't build volume bots, fake-holder bundlers or sandwich/MEV attacks.

*Code comments are in French. All rights reserved: shown as a portfolio, not licensed for reuse.*

---

### En français

Bot de trading Solana en TypeScript strict : flux gRPC temps réel, décodage pump.fun et PumpSwap, exécution Jito, limites de risque et tests honnêtes (322 tests automatisés). Ce dépôt est une vitrine. Je développe des bots et j'audite des stratégies, sans promesse de gain.
