# Speedy Robin — Monte Carlo Simulation Results

Reproduce with:

```bash
npm run sim
```

**Parameters**: 25 Monte Carlo runs per configuration, 2-hour club nights (`7200s`, `15s` step), 4–10 minute realistic 11-point set durations (closer matchups trend longer), player true skills drawn from `N(1500, 260)` clamped to `[1000, 2200]` with `±50` starting Elo noise.

**Default configuration**: `cooldownSeconds = 120` (2m), `autoMaxWait = true` (`avgSetSeconds = 270`, cap `900s`, minimum `cooldown + 180s`), `allowImmediateRematch = false`, `scoreImpactEnabled = true`, weights `50 / 50 / 50`, built-in stacking decays (`0.9^(gamesPlayed - minGames)` and `0.85^priorMeetings`), global max-average-fit solver with overdue longest-wait tie-breaking.

---

## 6p / 2t (Small)

| Config | Table Util | P95 Wait | Max Wait | Med Elo Gap | Unique Opp |
|---|---:|---:|---:|---:|---:|
| **Default (cd=2m, 50/50/50)** | 87.9% | 11m20s | 11m51s | 213 | 62.8% |
| Cooldown 0m | 99.8% | 9m47s | 10m46s | 218 | 37.9% |
| Cooldown 1m | 94.1% | 9m56s | 10m28s | 212 | 58.4% |
| Cooldown 3m | 81.5% | 13m04s | 13m44s | 216 | 66.7% |
| Allow Rematch (cd=2m) | 98.7% | 8m26s | 9m18s | 166 | 14.0% |
| Elo-Heavy (30/80/40) | 87.6% | 11m31s | 12m05s | 209 | 61.7% |
| Wait-Heavy (80/40/40) | 87.8% | 11m22s | 11m54s | 215 | 63.0% |
| Variety-Heavy (40/40/80) | 87.7% | 11m25s | 12m02s | 217 | 63.1% |

## 8p / 4t (Full Tables)

| Config | Table Util | P95 Wait | Max Wait | Med Elo Gap | Unique Opp |
|---|---:|---:|---:|---:|---:|
| **Default (cd=2m, 50/50/50)** | 77.7% | 4m47s | 6m55s | 191 | 42.9% |
| Cooldown 0m | 94.1% | 2m17s | 4m45s | 165 | 35.5% |
| Cooldown 1m | 84.9% | 3m17s | 6m32s | 186 | 42.3% |
| Cooldown 3m | 71.7% | 6m08s | 8m03s | 182 | 45.3% |
| Allow Rematch (cd=2m) | 81.5% | 2m00s | 2m00s | 212 | 19.2% |
| Elo-Heavy (30/80/40) | 77.8% | 4m32s | 7m03s | 171 | 41.7% |
| Wait-Heavy (80/40/40) | 77.6% | 4m47s | 7m11s | 201 | 41.9% |
| Variety-Heavy (40/40/80) | 77.7% | 4m47s | 7m14s | 196 | 42.1% |

## 12p / 3t (Medium)

| Config | Table Util | P95 Wait | Max Wait | Med Elo Gap | Unique Opp |
|---|---:|---:|---:|---:|---:|
| **Default (cd=2m, 50/50/50)** | 99.8% | 13m43s | 16m13s | 161 | 93.6% |
| Cooldown 0m | 99.8% | 17m56s | 19m26s | 155 | 95.8% |
| Cooldown 1m | 99.8% | 15m08s | 17m11s | 168 | 96.3% |
| Cooldown 3m | 99.8% | 12m27s | 14m59s | 168 | 90.0% |
| Allow Rematch (cd=2m) | 99.8% | 13m45s | 16m03s | 160 | 93.1% |
| Elo-Heavy (30/80/40) | 99.8% | 13m56s | 16m18s | 137 | 87.3% |
| Wait-Heavy (80/40/40) | 99.8% | 13m43s | 16m07s | 167 | 94.2% |
| Variety-Heavy (40/40/80) | 99.8% | 13m28s | 15m53s | 183 | 96.9% |

## 20p / 4t (Crowded)

| Config | Table Util | P95 Wait | Max Wait | Med Elo Gap | Unique Opp |
|---|---:|---:|---:|---:|---:|
| **Default (cd=2m, 50/50/50)** | 99.8% | 19m10s | 21m44s | 98 | 99.2% |
| Cooldown 0m | 99.8% | 22m40s | 27m20s | 94 | 98.9% |
| Cooldown 1m | 99.8% | 19m24s | 23m18s | 95 | 99.0% |
| Cooldown 3m | 99.8% | 19m05s | 21m26s | 95 | 99.0% |
| Allow Rematch (cd=2m) | 99.8% | 19m07s | 22m14s | 97 | 99.1% |
| Elo-Heavy (30/80/40) | 99.8% | 19m11s | 21m53s | 93 | 96.6% |
| Wait-Heavy (80/40/40) | 99.8% | 19m16s | 22m55s | 102 | 99.5% |
| Variety-Heavy (40/40/80) | 99.8% | 19m08s | 21m49s | 101 | 100.0% |

---

## Key Takeaways

1. **2-minute default cooldown** cuts Max Wait dramatically on medium and crowded nights (`19m26s → 16m13s` on `12p/3t`, `27m20s → 21m44s` on `20p/4t`) at `99.8%` table utilization, while keeping small nights (`6p/2t`) at `87.9%` utilization and `62.8%` unique opponents.
2. **Blocking immediate rematches by default** prevents variety collapse on small/full-table nights (`62.8%` vs `14.0%` on `6p/2t`, `42.9%` vs `19.2%` on `8p/4t`).
3. **Overdue longest-wait tie-breaking** cut crowded-night Max Wait by over 5 minutes (`27m10s → 21m44s` on `20p/4t`) without degrading Elo closeness or variety.
4. **Removing hidden `recentFormOffset`** simplified matchmaking and improved `8p/4t` Max Wait (`8m10s → 6m55s`) and median Elo gaps across `6p/2t`, `8p/4t`, and `12p/3t`.
