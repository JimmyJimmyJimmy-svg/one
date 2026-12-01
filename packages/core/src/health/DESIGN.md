# Business health + Needs your attention — design note (for developers; never on a user surface)

## Sources
- X. Jiang, L.-H. Lim, Y. Yao, Y. Ye, "Statistical ranking and combinatorial Hodge theory", Mathematical Programming
  127 (2011) 203–244 (HodgeRank): edge flows on a graph split orthogonally into gradient (consistent, potential-driven),
  curl (local triangle cycles) and harmonic (global cycles) parts; the gradient part is the least-squares solution of
  grad(s) ≈ Y, i.e. the Laplacian system L s = div Y.
- L.-H. Lim, "Hodge Laplacians on graphs", SIAM Review 62 (2020) 685–715 (graph case, no filled 2-cells: curl and
  harmonic collapse into one cycle part ker(div)).

## Mapping
| Literature | One |
|---|---|
| graph vertices | record states per record type (`crm.deal:proposal`), owner nodes per record type (handoffs), NEW, LOST |
| edge flow Y | net count of record moves between two nodes this week |
| gradient part grad(s) | "Output": steady forward movement (|grad| summed over interior edges) |
| cycle part Y − grad(s) | "Coordination": loops of length ≥ 3 |
| symmetric part (2-cycles, invisible in net flow) | "Coordination": back-and-forth between two stages / two owners |
| 1-cycles (from = to) | "Coordination": the same step done again (re-sent invoice) |
| boundary flux into LOST + stalled open records | "Leaks" |

Why NEW and LOST are two nodes: with one outside node, unrelated entries and losses at the same stage cancel in the net
flow and appear as fake back-and-forth (test "entries and losses at the same stage are not back-and-forth").

## Solver
Conjugate gradients on L s = Bᵀ Y in float64 from s = 0 (consistent singular system; iterates stay in range(L)); graphs
are tens to a few hundred nodes. Residual reported; unit test asserts < 1e-9 on a forward funnel.

## Non-degeneracy
`packages/core/test/health.test.ts`: pure forward flow → cycle part identically 0 (float64 < 1e-9); a 3-stage loop →
non-zero cycle part (> 1e-6) on > 50% of the loop's edges; add a loop → Coordination rises; add a lost deal → Leaks
rise and Coordination does not; add a won deal → Output rises; ping-pong reassignment → Coordination +2, single handoff
→ 0; re-send → +1; stalled open record → Leaks +1. The demo seed must contain real loops or the Coordination part is
degenerate there.

## Scores
This week vs the mean of the 4 weeks before. Pressures 0..1: Output = 1 − this/usual; Coordination = circulating /
(forward + circulating); Leaks = (lost + stalled) / (lost + stalled + forward). < 0.15 good, < 0.35 watch, else
problem (v1 starting values; refit from real workspaces). Bottleneck = highest pressure ≥ 0.15, sentence names the
top contributing edge / state, drill-down lists the records that bounced, were lost or are stalled.

## Attention ranking
Contract `ATTENTION_RANKING` v1 (tiers: meeting < 60 min, overdue, waiting ≥ 4 h, due today, no time pressure; max 2
of one kind in the top 3). `src/health/attention.ts`, tests in the same test file.

## Known limits (v1)
- Count-weighted (each move = 1). Value weighting (amountCents) is a v1.1 option once real data shows whether money or
  count matches what owners call the bottleneck.
- Stalled is a snapshot (now); earlier weeks' baselines use lost moves only.
- Thresholds are conventional starting values, not fitted to real workspaces yet.
