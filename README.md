[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/faaatopoa-byte/makefun-rubik-solver-20261207/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/faaatopoa-byte/makefun-rubik-solver-20261207/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

# Rubik's Cube solver

A solver for the 3x3x3 Rubik's Cube, written for the make.fun bounty [Build the best Rubik's Cube solver](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206). It reads ten scrambled cubes and writes a solution for each one. Shorter solutions score more, so the solver spends most of its budget looking for short solutions instead of stopping at the first one it finds.

## How it works

The solver is a two-phase Kociemba search written from scratch in one file, `main.ts`. Phase 1 drives the cube into the G1 subgroup, where every piece is oriented and the four slice edges sit in the slice. Phase 2 then solves the cube inside that subgroup with its ten moves, optimally for each phase-1 result it tries. All move tables and pruning tables are built by breadth-first search at startup, which takes about 1.3 seconds.

A plain two-phase search stops at solutions around 20 moves. This one keeps going:

- It searches six orientations of the cube: three choices of which axis plays the up-down role, each also searched as the inverse cube. Some cubes solve shorter from a different axis.
- A pattern database gives a lower bound on the total remaining length, not just on phase 1. It is a quotient of the corner-permutation and slice projection, with slice states grouped by their slice-only distance. Branches that cannot beat the current best total are cut early, which keeps the deeper phase-1 rounds affordable.
- The ten cubes share one node pool of 40 million nodes. Bound-12 rounds run for every cube first, least-spent cube first, so all ten make progress. The rest of the pool deep-dives: the cube whose best solution is still longest gets concentrated bound-13 rounds, where the improving leaves sit deep in one orientation's traversal. Traversals resume where a budget cut them off, so no work is repeated.
- Phase-1 sequences may pass through G1 and leave it again. The excursion sometimes reaches a G1 state with a shorter phase 2 than any first-entry state.
- A reducer merges neighbouring turns of one face at the seam between the phases, including turns separated by an opposite-face turn.

Every candidate solution is replayed on the cube model before it is accepted, and a plain first-solution search stands behind the improvement search as a safety net, so no cube goes unanswered. Budgets count search nodes, never time or randomness, so two runs on the same input produce byte-identical output.

## Running it

The program needs Node 22 or later and nothing else. It reads `$MAKEFUN_INPUT_DIR/<id>/cube.txt` for each instance id in the input directory and writes `$MAKEFUN_OUTPUT_DIR/<id>/solution.txt`, creating the output directories itself. The defaults are `/input` and `/output`.

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Each `cube.txt` holds a 54-letter facelet string in U, R, F, D, L, B order. Each `solution.txt` holds the moves separated by spaces, using the usual notation: a face letter for a clockwise quarter turn, plus `2` for a half turn or `'` for a counter-clockwise quarter turn.

## Measured results

On the kit's practice set the solver scores 725,519, with solution lengths of 19, 18, 19, 19, 19, 19, 20, 18, 19, and 16 moves. The kit's baseline solver scores 585,405 on the same set. On five synthetic sets drawn with the kit's own generator (seeds 20261207, 11235813, 987654321, 555000111, and 42424242) it scored 734,341, 777,209, 748,104, 709,158, and 747,793, an average of 743,321. The baseline averaged 575,773 on those sets, so the margin ran from about 129,000 to 187,000 points per set.

Timing on the development machine: table startup takes about 1.3 seconds, and a full ten-cube run takes about 21 seconds of wall time on the practice set and 20 to 22 seconds on the synthetic sets, well inside the 60 second limit. Repeated runs produce byte-identical output files, and the solver also runs cleanly under a 256 MB heap cap.
