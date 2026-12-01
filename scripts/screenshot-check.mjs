// Tells a real screenshot from an empty one. The browser tool saves what its current tab shows, and when that tab is
// a blank page the file is still a perfectly valid, brand-new PNG, so nothing else would stop the user from being
// asked to approve an application from a white image. This reads only local files and never touches the network.
import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Samples per pixel for each PNG colour type; the screenshot tool writes 8-bit RGB or RGBA.
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// An image this small is not a page of a form either way, so it is never judged (tests use a 1x1 stand-in).
const MIN_SIDE = 16;

/** The same pixel everywhere, in a PNG big enough to be a page. Anything it cannot decode is not called blank. */
export function isBlankPng(data) {
  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let header = null;
  const parts = [];
  for (let at = 8; at + 8 <= data.length;) {
    const size = data.readUInt32BE(at), type = data.toString("latin1", at + 4, at + 8);
    const body = data.subarray(at + 8, at + 8 + size);
    if (type === "IHDR") header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], color: body[9], interlace: body[12] };
    else if (type === "IDAT") parts.push(body);
    else if (type === "IEND") break;
    at += 12 + size;
  }
  const channels = CHANNELS[header?.color];
  if (!header || !channels || ![8, 16].includes(header.depth) || header.interlace !== 0 || !parts.length) return false;
  if (header.width < MIN_SIDE || header.height < MIN_SIDE) return false;
  const bpp = channels * header.depth / 8, stride = header.width * bpp;
  let raw;
  try { raw = inflateSync(Buffer.concat(parts)); } catch { return false; }
  if (raw.length !== (stride + 1) * header.height) return false;

  const first = Buffer.alloc(bpp);
  let previous = Buffer.alloc(stride);
  let row = Buffer.alloc(stride);
  for (let y = 0; y < header.height; y++) {
    const filter = raw[y * (stride + 1)], source = (y * (stride + 1)) + 1;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? row[i - bpp] : 0, up = previous[i], upLeft = i >= bpp ? previous[i - bpp] : 0;
      let predicted;
      if (filter === 0) predicted = 0;
      else if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft, dl = Math.abs(estimate - left), du = Math.abs(estimate - up), dul = Math.abs(estimate - upLeft);
        predicted = dl <= du && dl <= dul ? left : du <= dul ? up : upLeft;
      } else return false;
      row[i] = (raw[source + i] + predicted) & 0xff;
      if (y === 0 && i < bpp) first[i] = row[i];
      else if (row[i] !== first[i % bpp]) return false;
    }
    [previous, row] = [row, previous];
  }
  return true;
}
