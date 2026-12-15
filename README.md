# pump-dec15-makefun

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shanlanc/pump-dec15-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shanlanc/pump-dec15-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Multi-factor ranked burst-quality trader: a pump.fun paper-trading bot that scores every
bursting coin on burst strength, burst freshness and buyer breadth, then buys only the
top-ranked coins above the score bar with a stake tiered by score. It enters only old
coins (at least 1800 slots) whose reserve grew at least 1.5x over 100 slots and is still
expanding at least 10% over the last 20 slots, with at least six distinct buyers. Exits
are a tight trailing stop (arm +5%, giveback 3%), a hard stop at −10%, a take-profit at
+50%, a shock-sell exit, a creator-sell exit and a 600-slot time stop.

## Strategy

The payoff on this market is a lottery: most trades lose the ~2.9% round-trip fees and a
few coins run 2–10x, while forward returns after an inflow turn negative within a few
hundred slots. So the entry is a rank, not a threshold crossing: each batch scores every
candidate coin and buys only the top two above the bar. The score has three factors,
each 0–1, weighted 3/2/1:

- **Burst strength** — reserve growth over 100 slots (1.15x → 0, 2x → 1); a hard gate
  requires at least 1.5x.
- **Freshness** — reserve growth over the last 20 slots (1.1x → 0, 1.5x → 1); the burst
  must still be expanding, not already spent.
- **Buyer breadth** — distinct buyers over the last 100 slots (10 → 1); a hard gate
  requires at least six.

The stake is tiered by score: 0.4 SOL base plus up to 0.3 SOL bonus for a top score
(capped by the harness rule of 1% of the coin's real reserve per reply). One ticket per
entry, no adds, no pyramiding; up to five entries per coin with a 300-slot cooldown
after each exit.

Three candidate quality cuts were tested on the dev window and rejected because they
filter out the live winners: flow share (the biggest winners have flow share 0.41–0.44,
churny flow), range narrowness (winners run from wide ranges), and age decay (one
winner was 47,000 slots old). Young bursts (age < 1800 slots) were excluded outright:
they are coordinated bundle pumps that dump in the same minute, and the 2-slot latency
cannot trade them.

## Local validation (dev window, kit's own grader)

- `grade-local --driver process`: net PnL **+0.299 SOL**, 34 round trips on 24 distinct
  coins (guardrail: ≥ 20), win rate 44.1%, max drawdown 1.01%, compliant.
- Determinism: two runs produce byte-identical action logs
  (`action_log_sha256 d7e25d32…7748b` on both runs).
- Still profitable at 2x fees in the local engine (+0.030 SOL).
- Reference points on the same dev window: pump2 burst-and-trail +0.259 SOL,
  pump3 slow-burst +0.118 SOL, equal-weight baseline −0.019 SOL.
- Stress test (`grade-local --stress`, 20 rebuilt copies of the dev window): median
  −0.198 SOL, p10 −0.487, p90 −0.006, 18/20 copies lose money, dev score above all 20
  copies; top 3 coins contribute 78% of gains. This is the market's lottery structure,
  not a quirk of this entry: pump3's own stress run on the same data shows the same
  warnings (median −0.088 SOL, 18/20 losing, dev rank 20/20, top 3 = 57% of gains).
  The dev profit depends on a few runners; on a fresh window the outcome is
  correspondingly uncertain. Half-window split in the local engine: first half +0.234
  SOL (19 trips), second half −0.016 SOL (11 trips).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=shanlanc&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
