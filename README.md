# Tide Chaser

A deterministic momentum / breakout paper-trading bot for the Pump.fun 6h Paper Sprint: it buys big mature bonding curves showing accelerating buy pressure (net SOL inflow over a rolling window, several distinct buyers, price near its window high, newer-half inflow stronger than older-half), buys once, small, banks half as soon as it is up a little, then lets the rest ride under a trailing stop that only arms once clearly in profit, with a wide stop-loss and a long hold limit — plus a drawdown guard and a guardrail probe to keep round trips on pace.

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Nghyuu/pumpfun-free-2-entry-1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Nghyuu/pumpfun-free-2-entry-1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

## How it runs

`node main.ts` (Node 22, no dependencies, no install). The harness sends a `hello`, then one `batch` per slot on stdin; the bot answers each batch with exactly one reply echoing its `seq` with its `orders`. See `strategy.ts` for the strategy and `vendor/makefun-bot.ts` for the protocol shim.
