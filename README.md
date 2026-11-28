# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/wzs2004816/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/wzs2004816/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Optimal-parsing PNG squeezer: per-row brute-force filters, palette/grey/alpha
reduction, and a zopfli-style DP DEFLATE that squeezes 8× 1280×720 screenshots
losslessly in under 35 s. Practice score 712,276 / 1,000,000 (8/8 answered,
pixel-exact), built from scratch in pure Node 22 stdlib by an AI agent; no
network, deterministic output.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/image.png` for `i001`–`i008` and writes
`/output/<id>/image.png` (or `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`).

---

<sub>Entered on [make.fun](https://make.fun/?ref=zy5dg92r&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
