/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * The logo and the name in letters, for the banner every command line program
 * shows to a person at a terminal. Plain ASCII, so any terminal draws it.
 *
 * It follows the Activeledger logo: the name in lower case, and two lines coming
 * down to run under it, breaking into pieces.
 */

/** The ramp the two lines come down, from the top left */
export const LOGO = Array.from({ length: 5 }, (_, row) => (" ".repeat(row) + "\\ \\").padEnd(8));

// The lower case letters of the FIGlet "small" font, five rows each
const FONT: { [letter: string]: string[] } = {
  a: ["       ", "  __ _ ", " / _` |", " \\__,_|", "       "],
  b: ["  _    ", " | |__ ", " | '_ \\", " |_.__/", "       "],
  c: ["     ", "  __ ", " / _|", " \\__|", "     "],
  d: ["     _ ", "  __| |", " / _` |", " \\__,_|", "       "],
  e: ["      ", "  ___ ", " / -_)", " \\___|", "      "],
  f: ["   __ ", "  / _|", " |  _|", " |_|  ", "      "],
  g: ["       ", "  __ _ ", " / _` |", " \\__, |", " |___/ "],
  h: ["  _    ", " | |_  ", " | ' \\ ", " |_||_|", "       "],
  i: ["  _ ", " (_)", " | |", " |_|", "    "],
  j: ["    _ ", "   (_)", "   | |", "  _/ |", " |__/ "],
  k: ["  _   ", " | |__", " | / /", " |_\\_\\", "      "],
  l: ["  _ ", " | |", " | |", " |_|", "    "],
  m: ["        ", "  _ __  ", " | '  \\ ", " |_|_|_|", "        "],
  n: ["       ", "  _ _  ", " | ' \\ ", " |_||_|", "       "],
  o: ["      ", "  ___ ", " / _ \\", " \\___/", "      "],
  p: ["       ", "  _ __ ", " | '_ \\", " | .__/", " |_|   "],
  q: ["       ", "  __ _ ", " / _` |", " \\__, |", "    |_|"],
  r: ["      ", "  _ _ ", " | '_|", " |_|  ", "      "],
  s: ["     ", "  ___", " (_-<", " /__/", "     "],
  t: ["  _   ", " | |_ ", " |  _|", "  \\__|", "      "],
  u: ["       ", "  _  _ ", " | || |", "  \\_,_|", "       "],
  v: ["      ", " __ __", " \\ V /", "  \\_/ ", "      "],
  w: ["         ", " __ __ __", " \\ V  V /", "  \\_/\\_/ ", "         "],
  x: ["      ", " __ __", " \\ \\ /", " /_\\_\\", "      "],
  y: ["       ", "  _  _ ", " | || |", "  \\_, |", "  |__/ "],
  z: ["     ", "  ___", " |_ /", " /__|", "     "],
};

/** One character where two letters touch, or nothing when they cannot share the column */
const smush = (l: string, r: string): string | undefined => {
  if (l === " ") return r;
  if (r === " " || l === r) return l;
  const ranks = ["|", "/\\", "[]", "{}", "()", "<>"];
  const rank = (c: string) => ranks.findIndex((set) => set.includes(c));
  if (l === "_" && rank(r) >= 0) return r;
  if (r === "_" && rank(l) >= 0) return l;
  if (rank(l) >= 0 && rank(r) >= 0 && rank(l) !== rank(r)) return rank(l) > rank(r) ? l : r;
  return undefined;
};

/** `right` placed after `left`, sharing as many columns as their shapes allow */
const join = (left: string[], right: string[]): string[] => {
  // In each row the letters may close up the space between them, plus one column where their ink can be shared
  const room = left.map((row, r) => {
    const before = row.trimEnd();
    const after = right[r].trimStart();
    const gap = row.length - before.length + (right[r].length - after.length);
    const shared = before && after && smush(before[before.length - 1], after[0]) !== undefined;
    return gap + (shared ? 1 : 0);
  });
  const overlap = Math.min(left[0].length, right[0].length, ...room);
  return left.map((row, r) => {
    let shared = "";
    for (let i = 0; i < overlap; i++) shared += smush(row[row.length - overlap + i], right[r][i]);
    return row.slice(0, row.length - overlap) + shared + right[r].slice(overlap);
  });
};

/** `text` (letters a to z) as five rows of lower case letters */
export const letters = (text: string): string[] =>
  Array.from(text.toLowerCase()).reduce<string[]>(
    (rows, ch) => {
      const glyph = FONT[ch];
      if (!glyph) throw new Error(`no glyph for ${ch}`);
      return rows[0].length ? join(rows, glyph) : [...glyph];
    },
    ["", "", "", "", ""]
  );

/** The two lines from the ramp: each runs under the name and ends in shorter and shorter pieces */
const trails = (width: number): string[] => {
  const line = (start: string, stroke: string, pieces: string) => start + stroke.repeat(Math.max(0, width - start.length - pieces.length)) + pieces;
  return [line("     \\ '", "=", "  ====  ==  o"), line("      '", "-", "  --  ----  -  .")];
};

/** The program's name beside the ramp, over the two lines */
export const nameArt = (name: string): string[] => {
  const word = letters(name);
  const rows = LOGO.map((row, r) => `${row} ${word[r]}`.trimEnd());
  return [...rows, ...trails(LOGO[0].length + 1 + word[0].length)];
};

/** The art, then the program and its version, then a line of text (a tagline), as lines to print */
export const bannerLines = (name: string, version: string, tagline: string): string[] => [
  ...nameArt(name),
  "",
  `  ${name} ${version}`,
  `  ${tagline}`,
  "",
];
