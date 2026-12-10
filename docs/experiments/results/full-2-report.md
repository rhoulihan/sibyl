# Sibyl Bench 1: full-2 (full)

**Verdict: FAIL**

Seed quillmark-1, corpus a88d02ae701e1a1a80095e95b32eca1e20e514448c3ff6b542fa9ce214562144, repo d9283f8e408fa2b167f5cd37140a35391c0e07a8, 2.1.341 (Claude Code), model claude-opus-5-5, effort medium, started 2026-12-10T14:41:27.342Z, 1 process(es).

## Validity

Invalid (no verdict): none

Incomplete (no verdict until done): none

Notes: 
- integrations: needed the catch-up prompt
- cost: 905320 cache-write tokens had no TTL split from the CLI and are weighted 2 (as 1-hour writes)

## Pre-registered rule

| Clause | Value | Threshold | Holds |
| --- | --- | --- | --- |
| pass: A − best of B, C, D on R | -31.3 | ≥ 15 | no |
| pass: A − best of B, C, D on X | -15.6 | ≥ 15 | no |
| pass: A − best of B, C, D on tasks | 12.5 | ≥ 15 | no |
| pass: A − C on K | 0.0 | ≥ −5 | yes |
| pass: A − C weighted cost per T answer | 16582.4 | ≤ 0 | no |
| fail: A − best of C, D on R | -31.3 | ≤ 5 | yes |
| fail: A − best of C, D on X | -15.6 | ≤ 5 | yes |

## Match rate per arm and type (%)

Only `match` counts. Each cell: the mean over reps, then each rep and the questions counted.

| Arm | K | T | R | X |
| --- | --- | --- | --- | --- |
| A | 100.0 (r1 100.0, r2 100.0; n 12) | 91.7 (r1 91.7, r2 91.7; n 12) | 68.8 (r1 75.0, r2 62.5; n 8) | 78.1 (r1 87.5, r2 68.8; n 16) |
| A0 | 100.0 (r1 100.0; n 12) | 83.3 (r1 83.3; n 12) | 100.0 (r1 100.0; n 8) | 43.8 (r1 43.8; n 16) |
| B | 100.0 (r1 100.0; n 12) | 91.7 (r1 91.7; n 12) | 25.0 (r1 25.0; n 8) | 62.5 (r1 62.5; n 16) |
| C | 100.0 (r1 100.0, r2 100.0; n 12) | 91.7 (r1 91.7, r2 91.7; n 12) | 81.3 (r1 75.0, r2 87.5; n 8) | 93.8 (r1 93.8, r2 93.8; n 16) |
| D | 100.0 (r1 100.0; n 12) | 91.7 (r1 91.7; n 12) | 100.0 (r1 100.0; n 8) | 87.5 (r1 87.5; n 16) |

## Task pass rate (%)

| Arm | Rate | Per rep | Tasks |
| --- | --- | --- | --- |
| A task | 87.5 | 100.0, 75.0 | 4 |
| B task | 75.0 | 75.0 | 4 |
| C task | 75.0 | 75.0, 75.0 | 4 |
| D task | 75.0 | 75.0 | 4 |

## Routing (arm A)

73 of 96 answers opened every window the question needs (76.0%); 19 opened none; 0.03 extra windows per answer on average.

## Cost and time per answer

Weighted tokens (input = 1; weights below), mean tokens and wall seconds per answer.

| Arm | Type | Answers | Weighted | Tokens | Seconds mean | Seconds median |
| --- | --- | --- | --- | --- | --- | --- |
| A cost | K | 24 | 113,279 | in 19, write 9,132 (5m 0, 1h 9,132), read 1,708,127, out 1,918 | 22.1 | 22.1 |
| A cost | T | 24 | 51,683 | in 13, write 9,086 (5m 0, 1h 9,086), read 524,107, out 1,459 | 16.9 | 13.4 |
| A cost | R | 16 | 111,747 | in 19, write 9,575 (5m 0, 1h 9,575), read 1,567,592, out 2,839 | 31.9 | 30.9 |
| A cost | X | 32 | 210,093 | in 30, write 13,738 (5m 0, 1h 13,738), read 3,275,492, out 3,762 | 41.9 | 41.8 |
| A0 cost | K | 12 | 428,296 | in 8, write 175,846 (5m 0, 1h 175,846), read 1,456,175, out 757 | 10.1 | 9.9 |
| A0 cost | T | 12 | 85,431 | in 8, write 585 (5m 0, 1h 585), read 1,592,971, out 921 | 11.2 | 10.7 |
| A0 cost | R | 8 | 83,284 | in 8, write 705 (5m 0, 1h 705), read 1,522,486, out 1,149 | 13.1 | 13.0 |
| A0 cost | X | 16 | 196,314 | in 18, write 2,890 (5m 0, 1h 2,890), read 3,572,005, out 2,383 | 29.4 | 26.9 |
| B cost | K | 12 | 60,040 | in 7, write 9,064 (5m 0, 1h 9,064), read 735,278, out 1,028 | 12.6 | 10.0 |
| B cost | T | 12 | 54,358 | in 6, write 8,304 (5m 0, 1h 8,304), read 644,218, out 1,107 | 13.6 | 12.2 |
| B cost | R | 8 | 58,528 | in 6, write 10,145 (5m 0, 1h 10,145), read 603,994, out 1,607 | 22.0 | 21.6 |
| B cost | X | 16 | 74,810 | in 9, write 10,549 (5m 0, 1h 10,549), read 908,941, out 1,651 | 18.5 | 17.1 |
| C cost | K | 24 | 36,177 | in 10, write 13,547 (5m 0, 1h 13,547), read 64,534, out 1,169 | 12.5 | 13.0 |
| C cost | T | 24 | 35,101 | in 8, write 13,490 (5m 0, 1h 13,490), read 53,911, out 1,083 | 12.1 | 12.1 |
| C cost | R | 16 | 44,124 | in 9, write 16,794 (5m 0, 1h 16,794), read 59,464, out 1,511 | 15.9 | 15.8 |
| C cost | X | 32 | 48,989 | in 11, write 18,085 (5m 0, 1h 18,085), read 89,984, out 1,662 | 17.2 | 17.2 |
| D cost | K | 12 | 45,055 | in 11, write 17,251 (5m 0, 1h 17,251), read 84,013, out 1,268 | 14.6 | 14.4 |
| D cost | T | 12 | 35,913 | in 11, write 13,132 (5m 0, 1h 13,132), read 72,095, out 1,207 | 14.5 | 13.6 |
| D cost | R | 8 | 66,364 | in 11, write 26,595 (5m 0, 1h 26,595), read 93,079, out 1,702 | 19.0 | 18.4 |
| D cost | X | 16 | 64,528 | in 14, write 24,363 (5m 0, 1h 24,363), read 126,466, out 1,893 | 19.6 | 19.1 |

## Arm A: cold and warm opens

A0 runs right before A, so A's windows open warm: the window prefix is read from the cache, not written. A pause longer than the cache's lifetime (an hour at most) makes the next opens cold. An open is warm when it read more of its window from the cache than it wrote; an answer is cold when any of its opens was.

| Answers | n | Weighted cost per answer |
| --- | --- | --- |
| cold | 0 | 0 |
| warm | 77 | 155,263 |
| no open | 19 | 27,092 |

Opens: 0 cold (0 weighted each, mean), 106 warm (27,170 weighted each, mean).

## Cost and time per task

| Arm | Tasks | Weighted | Tokens | Seconds mean | Seconds median |
| --- | --- | --- | --- | --- | --- |
| A task cost | 8 | 401,474 | in 47, write 27,129 (5m 0, 1h 27,129), read 5,956,376, out 9,870 | 100.4 | 92.4 |
| B task cost | 4 | 573,320 | in 19, write 225,488 (5m 0, 1h 225,488), read 1,836,108, out 6,104 | 60.1 | 60.7 |
| C task cost | 8 | 121,761 | in 22, write 38,192 (5m 0, 1h 38,192), read 293,932, out 6,132 | 57.4 | 52.7 |
| D task cost | 4 | 158,199 | in 29, write 51,060 (5m 0, 1h 51,060), read 493,047, out 6,280 | 60.2 | 58.5 |

## Build and scoring cost

| Phase | Weighted | Tokens |
| --- | --- | --- |
| specialists | 8,603,652 | in 386, write 2,062,861 (5m 0, 1h 2,062,861), read 60,307,984, out 292,429 |
| handoffs | 644,195 | in 30, write 53,660 (5m 0, 1h 53,660), read 7,914,307, out 28,226 |
| register | 4,224,675 | in 8, write 2,091,152 (5m 0, 1h 2,091,152), read 11,958, out 8,353 |
| generalist | 9,672,932 | in 404, write 2,089,788 (5m 0, 1h 2,089,788), read 81,323,042, out 285,360 |
| extract | 1,277,857 | in 16, write 625,286, read 5,089, out 5,403 |
| judge | 707,372 | in 112, write 278,843, read 58,080, out 29,334 |
| overhead | 121,559 | in 38, write 49,667 (5m 0, 1h 48,476), read 161,642, out 2,821 |

Whole run: 64,363,489 weighted tokens, 257.5 USD API-equivalent; the CLI's own cost figures sum to 9998.83 USD.

## What the build left

- performance: context 525,594 tokens, KB coverage 1, handoff 2472 words
- reliability: context 560,315 tokens, KB coverage 1, handoff 2391 words
- data: context 524,297 tokens, KB coverage 1, handoff 2340 words
- integrations: context 535,037 tokens, KB coverage 1, handoff 2262 words, needed the catch-up prompt
- B compactions: 2 (window 1,000,000 tokens, final context 205,918 tokens, KB coverage 1)

## Errors per arm

None.

## Cost weights

input 1, cache write 5m 1.25, cache write 1h 2, cache write without a TTL split 2, cache read 0.05, output 5; input at 4 USD per million tokens. Source: platform.claude.com/docs/en/about-claude/pricing, 2026-12-09.

Assumption: 905,320 cache-write tokens had no TTL split from the CLI and are weighted 2, as 1-hour writes (the dearer reading, against arm A).

## Usage cross-check (CLI JSON against transcript sums)

| Answer | CLI usage | Transcript usage | Difference in total tokens |
| --- | --- | --- | --- |
| C r1 perf-K1 | in 10, write 16,176 (5m 0, 1h 16,176), read 69,583, out 871 | in 10, write 16,176, read 69,583, out 871 | 0.0% |
| C r1 perf-K2 | in 6, write 14,186 (5m 0, 1h 14,186), read 30,202, out 939 | in 6, write 14,186, read 30,202, out 939 | 0.0% |
| C r1 perf-K3 | in 12, write 15,177 (5m 0, 1h 15,177), read 88,085, out 1,225 | in 12, write 15,177, read 88,085, out 1,225 | 0.0% |
