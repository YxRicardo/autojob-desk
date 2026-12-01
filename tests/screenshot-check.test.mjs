import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { isBlankPng } from "../scripts/screenshot-check.mjs";
import { FIXTURE_PNG } from "./application-fixtures.mjs";

// CRC is never checked by the reader, so the chunks below carry zeros instead.
const chunk = (type, body) => Buffer.concat([Buffer.from([body.length >>> 24, body.length >>> 16, body.length >>> 8, body.length].map(n => n & 0xff)),
  Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
/** An 8-bit RGB PNG whose scanlines are all stored with one filter type, built from per-pixel colours. */
function png(width, height, pixel, filter = 0, color = 2, interlace = 0) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = color; header[12] = interlace;
  const channels = { 0: 1, 2: 3, 6: 4 }[color], stride = width * channels;
  const rows = [];
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) pixel(x, y).slice(0, channels).forEach((value, c) => { row[x * channels + c] = value; });
    const out = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? row[i - channels] : 0, up = previous[i], upLeft = i >= channels ? previous[i - channels] : 0;
      const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1
        : (() => { const p = left + up - upLeft, a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - upLeft); return a <= b && a <= c ? left : b <= c ? up : upLeft; })();
      out[i] = (row[i] - predicted) & 0xff;
    }
    rows.push(Buffer.concat([Buffer.from([filter]), out]));
    previous = row;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
const white = () => [255, 255, 255, 255];

test("a screenshot of a blank page is recognised whichever way its scanlines are filtered", () => {
  for (const filter of [0, 1, 2, 3, 4]) {
    assert.equal(isBlankPng(png(120, 80, white, filter)), true, `filter ${filter}`);
    assert.equal(isBlankPng(png(120, 80, () => [20, 40, 60, 255], filter, 6)), true, `rgba filter ${filter}`);
  }
  assert.equal(isBlankPng(png(64, 64, () => [200], 2, 0)), true);
});

test("a page with any visible content, however little, is not blank", () => {
  for (const filter of [0, 1, 2, 3, 4]) {
    assert.equal(isBlankPng(png(120, 80, (x, y) => (x === 119 && y === 79 ? [0, 0, 0] : [255, 255, 255]), filter)), false, `last pixel, filter ${filter}`);
    assert.equal(isBlankPng(png(120, 80, (x, y) => (x === 0 && y === 0 ? [254, 255, 255] : [255, 255, 255]), filter)), false, `first pixel, filter ${filter}`);
  }
});

test("only a PNG it can fully read and that is big enough to be a page is ever called blank", () => {
  assert.equal(isBlankPng(FIXTURE_PNG), false);
  assert.equal(isBlankPng(png(8, 8, white)), false);
  assert.equal(isBlankPng(png(120, 80, white, 0, 2, 1)), false);
  assert.equal(isBlankPng(Buffer.from("not an image at all, just bytes")), false);
  assert.equal(isBlankPng(png(120, 80, white).subarray(0, 60)), false);
  assert.equal(isBlankPng(Buffer.alloc(0)), false);
});
