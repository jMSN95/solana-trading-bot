<div align="center">

<img src=".github/assets/banner.svg" alt="Solana Trading Bot: real-time engine, risk layer, honest backtesting" width="100%">

<br>

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)
![Tests](https://img.shields.io/badge/tests-322_passing-14F195?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Solana](https://img.shields.io/badge/Solana-mainnet-9945FF?style=flat-square&logo=solana&logoColor=white)
![Node](https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=node.js&logoColor=white)
![Payment](https://img.shields.io/badge/payment-SOL_%7C_USDC-14F195?style=flat-square&logo=solana&logoColor=white)

**A production-grade Solana trading bot in strict TypeScript, built and run live on mainnet.**<br>
This repository is a portfolio showcase: it shows how I build and test trading systems. **I'm available to build yours.**

[**Hire me**](#-hire-me) · [Features](#-what-it-does) · [Method](#-honest-backtesting-method) · [Quick start](#-quick-start)

<br>

<table>
<tr>
<td align="center"><h3>~21k</h3>lines of strict TypeScript</td>
<td align="center"><h3>322</h3>automated tests</td>
</tr>
<tr>
<td align="center"><h3>6</h3>layers, gRPC to Jito</td>
<td align="center"><h3>50+</h3>pre-registered studies</td>
</tr>
</table>

</div>

> [!IMPORTANT]
> **No profit promises.** This bot is here to show engineering and testing quality. Most popular memecoin strategies lose money once you count latency, fees and rug pulls, and the research below shows it. I help clients find that out *before* they risk real money.

## ⚡ What it does

| Layer | Highlights |
| --- | --- |
| **1. Data** | Yellowstone **gRPC** stream (processed commitment), WebSocket fallback, automatic RPC failover, lag watchdog with reconnect, gap recovery, on-chain clock |
| **2. Parsing** | pump.fun bonding curve and **PumpSwap** AMM decoding (Anchor events, IDL 2026), virtual reserves, quote-mint detection, oriented swaps |
| **3. Strategy** | Pluggable strategy registry: momentum, new-pool, shadow/benchmark strategies, random control group |
| **4. Risk** | Deterministic veto layer: fixed size, max positions, per-minute entry cap, **loss budget checked before every buy** (realized + worst case of open positions), circuit breaker, creator blacklist |
| **5. Execution** | Paper executor (fees, priority fee, Jito tip, ATA rent, latency, slippage, failures) and **live executor**: Jito bundles, price protection, retry on re-read pool, dedicated wallet guard, "shadow" mode (decides without sending) |
| **6. Monitoring** | Millisecond JSONL logs, p50/p95 latencies, PnL reports, Monte Carlo (10,000 replays), HTML dashboard, live vs. simulated comparison |

## 🛡️ Quality

- **~21,000 lines** of strict TypeScript, no `any` shortcuts on the hot path.
- **322 automated tests**: parser, risk manager, execution, failover, replay. Run `npm run check`.
- Secrets never logged: API keys and tokens are masked in every log line. The private key stays in a local file outside the project.

## 🔬 Honest backtesting method

Every strategy study followed the same protocol:

1. **Pre-registered**: rules, data split and pass criteria are written *before* running the simulation.
2. **Train / validation / untouched test** split. Variants are chosen on training data only.
3. **Realistic fills**: 0.4–2 s latency, real pool fees, AMM price impact, sells at the *actual* price during rug pulls (never at the stop level).
4. **No survivorship bias**: dead and delisted tokens are included (e.g. LUNA, FTT on the CEX side).
5. **Concentration check**: a result must survive removing its 5 best tokens.

More than 50 studies ran this way: sniping new pools, copy-trading top wallets, YouTube-style take-profit ladders, LP provision, trend and momentum, funding carry, and intraday patterns. The same protocol tells clients what works and what doesn't.

<details>
<summary><b>Architecture diagram</b></summary>
<br>

![Architecture](galerie/2-architecture.png)

</details>

## 🚀 Quick start

```bash
npm ci
cp .env.example .env   # paper mode by default; add your own RPC / gRPC endpoint
npm run check          # typecheck + 322 tests
npm run sim            # 30-minute session on a simulated market
```

## 💼 Hire me

<div align="center">
<img src="galerie/4-formules.png" alt="Packages" width="90%">
</div>

| Package | What you get | Price |
| --- | --- | --- |
| **Alerts** | Wallet or new-pool tracking with Telegram alerts, source code | **$85**<br><sub>2–3 days</sub> |
| **Strategy audit** | Realistic replay of your strategy on real on-chain data, written report | **$170**<br><sub>3–4 days</sub> |
| **Paper bot** | Full bot with simulator and dashboard | **$345**<br><sub>4–7 days</sub> |
| **Live bot** | gRPC + Jito execution, risk limits, deployment | **$850**<br><sub>10–14 days</sub> |

Prices are **fixed** (USD, paid in crypto). Delivery times start once the upfront payment is confirmed.

**Payment: crypto only.** SOL or USDC, sent on the **Solana network only**, 50% upfront and 50% on delivery. No bank transfer, no PayPal, no card. Work starts, and is delivered, only once the payment has arrived and is confirmed on-chain: screenshots or "proof of transfer" don't count.

I don't build volume bots, fake-holder bundlers or sandwich/MEV attacks.

<div align="center">

[![Request a project](https://img.shields.io/badge/Request_a_project-open_a_request-14F195?style=for-the-badge&logo=github&logoColor=white)](../../issues/new?template=project-request.yml)

</div>

### ❓ FAQ

**Can I negotiate the price?** No. Prices are fixed. Bigger or custom needs get a fixed quote.

**How do I pay?** SOL or USDC, on the Solana network only. 50% upfront, 50% on delivery.

**When do you start?** As soon as the upfront payment is confirmed on-chain.

**How fast do you reply?** An automatic reply comes right away, a personal one within 24–48 h.

**Will the bot make me money?** No one can honestly promise that. I build reliable tools and test strategies on real data, often showing they lose money before you risk it.

**Do I own the code?** Yes, once the final payment is confirmed.

**Do you need my private key?** Never. The bot runs on a dedicated wallet that you control.

**What won't you build?** Volume bots, fake-holder bundlers, sandwich/MEV attacks.

*Code comments are in French. All rights reserved: shown as a portfolio, not licensed for reuse.*

---

### En français

Bot de trading Solana en TypeScript strict : flux gRPC temps réel, décodage pump.fun et PumpSwap, exécution Jito, limites de risque et tests honnêtes (322 tests automatisés). Ce dépôt est une vitrine. Je développe des bots et j'audite des stratégies, sans promesse de gain. Prix fixes de 85 $ à 850 $. Paiement en crypto uniquement (SOL ou USDC sur le réseau Solana).
