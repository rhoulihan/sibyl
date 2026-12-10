/**
 * The hash behind every tool value: `base + mix(salt, label) % range`. The generator calls `mix`
 * to know the values; the fixture tools run `MIX_SOURCE` to print them, so no tool value is ever
 * a literal in a file.
 *
 * FNV-1a (32-bit) over the UTF-16 code units of `${salt}:${label}` (ASCII in practice), then the
 * murmur3 fmix32 avalanche. Returns an unsigned 32-bit integer.
 */
export function mix(salt: string, label: string): number {
  const text = `${salt}:${label}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * `mix` as plain JavaScript, written out by hand: `mix.toString()` would give whatever the
 * transpiler emitted, and the fixture's bytes (hence the corpus digest) must not depend on that.
 * A test checks that both compute the same.
 */
export const MIX_SOURCE = `function mix(salt, label) {
  const text = salt + ":" + label;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
`;
