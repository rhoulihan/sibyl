# Sibyl Bench 1: pilot-1 (pilot)

**PILOT SIGNAL: FAIL** (a signal, not a verdict: the pilot drops the X clause)

Seed quillmark-1, corpus 3b1e3a47baaf4ef27a240a1410ffc13b3cdb991201bdac075f98f91f3493c692, repo b1f7f2981c93b2af3edddd8c8fcbdb3f2a1799d9, 2.1.341 (Claude Code), model claude-opus-5-5, effort medium, started 2026-12-10T00:11:46.173Z, 1 process(es).

## Validity

Invalid (no verdict): none

Incomplete (no verdict until done): none

Notes: 
- cost: 198964 cache-write tokens had no TTL split from the CLI and are weighted 2 (as 1-hour writes)

## Pre-registered rule

| Clause | Value | Threshold | Holds |
| --- | --- | --- | --- |
| pass: A − best of B, C, D on R | 0.0 | ≥ 15 | no |
| pass: A − best of B, C, D on tasks | 0.0 | ≥ 15 | no |
| pass: A − C on K | 0.0 | ≥ −5 | yes |
| pass: A − C weighted cost per T answer | 746463.8 | ≤ 0 | no |
| fail: A − best of C, D on R | 0.0 | ≤ 5 | yes |

## Match rate per arm and type (%)

Only `match` counts. Each cell: the mean over reps, then each rep and the questions counted.

| Arm | K | T | R | X |
| --- | --- | --- | --- | --- |
| A | 100.0 (r1 100.0; n 3) | 66.7 (r1 66.7; n 3) | 100.0 (r1 100.0; n 2) | – |
| A0 | 100.0 (r1 100.0; n 3) | 66.7 (r1 66.7; n 3) | 100.0 (r1 100.0; n 2) | – |
| B | 100.0 (r1 100.0; n 3) | 66.7 (r1 66.7; n 3) | 100.0 (r1 100.0; n 2) | – |
| C | 100.0 (r1 100.0; n 3) | 66.7 (r1 66.7; n 3) | 50.0 (r1 50.0; n 2) | – |
| D | 100.0 (r1 100.0; n 3) | 66.7 (r1 66.7; n 3) | 100.0 (r1 100.0; n 2) | – |

## Task pass rate (%)

| Arm | Rate | Per rep | Tasks |
| --- | --- | --- | --- |
| A task | 50.0 | 50.0 | 2 |
| B task | 50.0 | 50.0 | 2 |
| C task | 50.0 | 50.0 | 2 |
| D task | 50.0 | 50.0 | 2 |

## Routing (arm A)

7 of 8 answers opened every window the question needs (87.5%); 1 opened none; 0.00 extra windows per answer on average.

## Cost and time per answer

Weighted tokens (input = 1; weights below), mean tokens and wall seconds per answer.

| Arm | Type | Answers | Weighted | Tokens | Seconds mean | Seconds median |
| --- | --- | --- | --- | --- | --- | --- |
| A cost | K | 3 | 1,151,740 | in 21, write 532,885 (5m 0, 1h 532,885), read 1,480,836, out 2,381 | 25.5 | 27.0 |
| A cost | T | 3 | 775,873 | in 18, write 358,551 (5m 0, 1h 358,551), read 962,004, out 2,131 | 22.7 | 24.3 |
| A cost | R | 2 | 1,146,454 | in 22, write 531,188 (5m 0, 1h 531,188), read 1,396,750, out 2,844 | 32.4 | 32.4 |
| A0 cost | K | 3 | 1,455,037 | in 9, write 699,251 (5m 0, 1h 699,251), read 1,059,981, out 705 | 9.7 | 8.1 |
| A0 cost | T | 3 | 1,113,905 | in 9, write 523,130 (5m 0, 1h 523,130), read 1,236,368, out 1,164 | 13.0 | 10.1 |
| A0 cost | R | 2 | 1,089,994 | in 7, write 522,728 (5m 0, 1h 522,728), read 796,332, out 943 | 11.2 | 11.2 |
| B cost | K | 3 | 42,960 | in 5, write 9,220 (5m 0, 1h 9,220), read 404,471, out 858 | 11.3 | 8.6 |
| B cost | T | 3 | 32,914 | in 4, write 6,807 (5m 0, 1h 6,807), read 300,962, out 850 | 9.2 | 7.5 |
| B cost | R | 2 | 35,084 | in 4, write 6,808 (5m 0, 1h 6,808), read 301,173, out 1,281 | 13.7 | 13.7 |
| C cost | K | 3 | 32,252 | in 8, write 12,333 (5m 0, 1h 12,333), read 47,012, out 1,045 | 11.0 | 9.0 |
| C cost | T | 3 | 29,409 | in 7, write 11,194 (5m 0, 1h 11,194), read 44,689, out 956 | 10.2 | 10.0 |
| C cost | R | 2 | 37,650 | in 8, write 14,458 (5m 0, 1h 14,458), read 50,525, out 1,240 | 14.4 | 14.4 |
| D cost | K | 3 | 52,908 | in 10, write 21,418 (5m 0, 1h 21,418), read 81,483, out 1,198 | 14.2 | 13.5 |
| D cost | T | 3 | 38,404 | in 10, write 14,390 (5m 0, 1h 14,390), read 74,875, out 1,174 | 13.0 | 8.5 |
| D cost | R | 2 | 72,481 | in 9, write 30,755 (5m 0, 1h 30,755), read 77,609, out 1,417 | 15.6 | 15.6 |

## Arm A: cold and warm opens

A0 runs right before A, so A's windows open warm: the window prefix is read from the cache, not written. A pause longer than the cache's lifetime (an hour at most) makes the next opens cold. An open is warm when it read more of its window from the cache than it wrote; an answer is cold when any of its opens was.

| Answers | n | Weighted cost per answer |
| --- | --- | --- |
| cold | 0 | 0 |
| warm | 7 | 1,150,894 |
| no open | 1 | 19,488 |

Opens: 0 cold (0 weighted each, mean), 7 warm (26,393 weighted each, mean).

## Cost and time per task

| Arm | Tasks | Weighted | Tokens | Seconds mean | Seconds median |
| --- | --- | --- | --- | --- | --- |
| A task cost | 2 | 1,300,849 | in 36, write 553,063 (5m 0, 1h 553,063), read 3,088,257, out 8,055 | 80.6 | 80.6 |
| B task cost | 2 | 127,260 | in 14, write 21,883 (5m 0, 1h 21,883), read 1,117,616, out 5,520 | 56.8 | 56.8 |
| C task cost | 2 | 131,592 | in 24, write 41,637 (5m 0, 1h 41,637), read 398,004, out 5,679 | 54.6 | 54.6 |
| D task cost | 2 | 141,078 | in 31, write 43,791 (5m 0, 1h 43,791), read 446,114, out 6,232 | 60.1 | 60.1 |

## Build and scoring cost

| Phase | Weighted | Tokens |
| --- | --- | --- |
| specialists | 2,160,438 | in 92, write 523,898 (5m 0, 1h 523,898), read 14,137,794, out 81,132 |
| handoffs | 166,103 | in 8, write 12,621 (5m 0, 1h 12,621), read 2,142,755, out 6,743 |
| register | 1,052,710 | in 2, write 520,851 (5m 0, 1h 520,851), read 2,924, out 2,172 |
| generalist | 1,655,080 | in 104, write 527,627 (5m 0, 1h 527,627), read 4,982,948, out 70,115 |
| extract | 333,720 | in 4, write 163,940, read 722, out 1,160 |
| judge | 83,044 | in 20, write 32,778, read 10,560, out 3,388 |
| overhead | 163,828 | in 38, write 71,719 (5m 0, 1h 69,473), read 141,141, out 2,659 |

Whole run: 27,956,015 weighted tokens, 111.8 USD API-equivalent; the CLI's own cost figures sum to 895.90 USD.

## What the build left

- performance: context 542,434 tokens, KB coverage 1, handoff 2210 words
- B compactions: 2 (window 250,000 tokens, final context 148,922 tokens, KB coverage 1)

## Errors per arm

None.

## Cost weights

input 1, cache write 5m 1.25, cache write 1h 2, cache write without a TTL split 2, cache read 0.05, output 5; input at 4 USD per million tokens. Source: platform.claude.com/docs/en/about-claude/pricing, 2026-12-09.

Assumption: 198,964 cache-write tokens had no TTL split from the CLI and are weighted 2, as 1-hour writes (the dearer reading, against arm A).

## Projected full-run cost

| Part | Weighted tokens |
| --- | --- |
| specialists | 8,641,751 |
| handoffs | 664,411 |
| register | 4,210,841 |
| generalist | 6,620,322 (lower bound) |
| extract | 1,334,880 |
| judge | 697,570 |
| overhead | 163,828 |
| A answers | 96,908,965 (lower bound) |
| A tasks | 10,406,791 |
| A0 answers | 59,320,888 (lower bound) |
| B answers | 1,786,735 |
| B tasks | 509,039 |
| C answers | 3,123,404 |
| C tasks | 1,052,737 |
| D answers | 2,513,403 |
| D tasks | 564,311 |
| total | 198,519,874 |

About 794.1 USD API-equivalent.

- The generalist is scaled linearly per script; its context grows with each script, so its share is a lower bound.
- The pilot has no X questions: every arm's answers are priced at its mean over the pilot's types.
- Weighted tokens: input = 1. US dollars are API-equivalent at the weights' input price; the subscription bills otherwise.

## Usage cross-check (CLI JSON against transcript sums)

| Answer | CLI usage | Transcript usage | Difference in total tokens |
| --- | --- | --- | --- |
| C r1 perf-K1 | in 6, write 10,764 (5m 0, 1h 10,764), read 30,650, out 735 | in 6, write 10,764, read 30,650, out 735 | 0.0% |
| C r1 perf-K2 | in 6, write 11,730 (5m 0, 1h 11,730), read 30,493, out 865 | in 6, write 11,730, read 30,493, out 865 | 0.0% |
| C r1 perf-K3 | in 12, write 14,506 (5m 0, 1h 14,506), read 79,894, out 1,536 | in 12, write 14,506, read 79,894, out 1,536 | 0.0% |
