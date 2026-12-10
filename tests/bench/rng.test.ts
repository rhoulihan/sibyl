import { describe, expect, it } from "vitest";
import { makeRng, type Rng } from "../../bench/src/core/rng";
import { CHARS_PER_TOKEN, estimateTokens } from "../../bench/src/core/tokens";
import { ARMS, DEFAULT_SEED, SHORT, SPECIALISTS } from "../../bench/src/core/types";

const draw = (r: Rng, n: number) => Array.from({ length: n }, () => r.next());

describe("makeRng", () => {
  it("same seed, same sequence; another seed, another sequence", () => {
    expect(draw(makeRng("s"), 20)).toEqual(draw(makeRng("s"), 20));
    expect(draw(makeRng("t"), 20)).not.toEqual(draw(makeRng("s"), 20));
  });

  it("fork depends only on the seed and the label, never on draws made before", () => {
    const a = makeRng("s");
    a.next();
    a.next();
    expect(draw(a.fork("kb"), 5)).toEqual(draw(makeRng("s").fork("kb"), 5));
    expect(draw(a.fork("kb"), 5)).not.toEqual(draw(a.fork("fixture"), 5));
  });

  it("next is in [0, 1)", () => {
    const r = makeRng("range");
    for (const x of draw(r, 1000)) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });

  it("int is inclusive and in range; shuffle is a permutation", () => {
    const r = makeRng("ints");
    const seen = new Set<number>();
    for (let i = 0; i < 1000; i++) seen.add(r.int(3, 5));
    expect([...seen].sort()).toEqual([3, 4, 5]);

    const xs = Array.from({ length: 30 }, (_, i) => i);
    const shuffled = r.shuffle(xs);
    expect([...shuffled].sort((a, b) => a - b)).toEqual(xs);
    expect(shuffled).not.toEqual(xs);
    expect(xs).toEqual(Array.from({ length: 30 }, (_, i) => i)); // the input is not touched
  });

  it("pick returns a member; bad ranges and empty lists throw", () => {
    const r = makeRng("pick");
    const xs = ["a", "b", "c"];
    for (let i = 0; i < 50; i++) expect(xs).toContain(r.pick(xs));
    expect(() => r.pick([])).toThrow();
    expect(() => r.int(5, 3)).toThrow();
    expect(() => r.int(1.5, 3)).toThrow();
  });
});

describe("estimateTokens", () => {
  it("estimateTokens is ceil(chars / 4)", () => {
    expect(CHARS_PER_TOKEN).toBe(4);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("")).toBe(0);
  });
});

describe("core types", () => {
  it("pins the seed, the specialists, their short names and the arms", () => {
    expect(DEFAULT_SEED).toBe("quillmark-1");
    expect(SPECIALISTS).toEqual(["performance", "reliability", "data", "integrations"]);
    expect(SHORT).toEqual({
      performance: "perf",
      reliability: "rel",
      data: "data",
      integrations: "int",
    });
    expect(ARMS).toEqual(["A", "A0", "B", "C", "D"]);
  });
});
