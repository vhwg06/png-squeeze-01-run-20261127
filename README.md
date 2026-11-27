# png-squeeze

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-7c3aed)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![prize $100 USDC](https://img.shields.io/badge/prize-%24100%20USDC-14b8a6)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG recompressor, built for make.fun's
["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100 in USDC, 50 places paid).

One program, `main.ts`, reads a set of eight 1280×720 RGBA screenshots from
`/input/<id>/image.png` and writes each one back as a PNG, losslessly, in as
few bytes as it can, to `/output/<id>/image.png`. Every pixel — red, green,
blue and alpha, including a fully transparent pixel's colour — decodes
exactly as it was.

## How it works

1. **Decode.** A from-scratch PNG decoder (colour types 0, 2, 3, 4, 6, bit
   depth 8, all five filters, multi-chunk IDAT) turns each screenshot into
   RGBA.
2. **Analyse.** One pass counts distinct colours (up to 257) and notes
   whether the image is grey (R = G = B everywhere) and whether every alpha
   is 255.
3. **Pick the smallest faithful representation.**
   - Grey image → grey (type 0) or grey+alpha (type 4): one byte per pixel,
     and grey values filter far better than arbitrary palette indices.
   - At most 256 distinct colours → palette (type 3) with `tRNS` when any
     alpha is below 255.
   - Opaque → RGB (type 2); otherwise RGBA (type 6).
4. **Filter.** Six candidates per image: each of the five PNG filters fixed
   across the whole image, plus a per-row adaptive choice (minimum sum of
   absolute values of the signed filtered bytes). Candidates are ranked by
   a fast zlib level 6 pass; the best two go forward, because two
   candidates can sit within a few hundred bytes at level 6 and swap
   places at level 9.
5. **Deflate.** Each finalist is compressed with zlib level 9 under three
   settings (memLevel 9, memLevel 9 + filtered strategy, memLevel 8) and
   the smallest complete PNG wins.

Everything is deterministic: fixed candidate set, fixed ranking, fixed
tie-break order — two runs write byte-identical outputs. No network, no
clock, no environment reads beyond the kit's `MAKEFUN_INPUT_DIR` /
`MAKEFUN_OUTPUT_DIR` local-run overrides. Node built-ins only, nothing
installed.

## Results on the practice set

| instance | theme | scale bytes | this entry | points |
|----------|-------|------------:|-----------:|-------:|
| i001 | flat  | 13,547 | 12,496 | 718 |
| i002 | rich  | 55,063 | 51,852 | 706 |
| i003 | alpha | 107,892 | 107,297 | 670 |
| i004 | grey  | 110,521 | 110,875 | 665 |
| i005 | flat  | 18,669 | 16,553 | 742 |
| i006 | rich  | 185,295 | 179,466 | 688 |
| i007 | alpha | 64,285 | 60,890 | 702 |
| i008 | grey  | 26,807 | 24,897 | 714 |

Total score **700,583** out of 1,000,000 on the kit's practice set
(`node program/scorer/score.ts`), against the house baseline
(fixed-Paeth RGBA, zlib level 9) at **420,399** — every instance answered
in the stated format, in ~6 seconds for the whole set of eight, far inside
the 60-second wall budget.

## Run it

```sh
# on the kit's practice set (from the unpacked kit directory)
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

In the competition sandbox it runs as `node /bot/main.ts` on Node 22,
reading `/input` and writing `/output`.

## Licence

MIT — see [LICENSE](LICENSE).
