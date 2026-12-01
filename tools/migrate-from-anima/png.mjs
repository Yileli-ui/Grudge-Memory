// PNG 文本块读写(角色卡 chara / ccv3 的 base64 JSON)。只替换这两个 tEXt 块,其余块逐字节原样保留。
import zlib from "node:zlib";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function parseChunks(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) throw new Error("不是 PNG");
  const chunks = [];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    const crc = buf.readUInt32BE(pos + 8 + len);
    chunks.push({ type, data, crc, raw: buf.subarray(pos, pos + 12 + len) });
    pos += 12 + len;
    if (type === "IEND") break;
  }
  return chunks;
}

// 返回 {chara: {keyword, text}, ccv3: …}(text 是 base64 字符串)
export function readTextChunks(buf) {
  const out = {};
  for (const c of parseChunks(buf)) {
    if (c.type === "tEXt") {
      const i = c.data.indexOf(0);
      if (i < 0) continue;
      const k = c.data.toString("latin1", 0, i);
      out[k] = { type: "tEXt", text: c.data.toString("latin1", i + 1) };
    } else if (c.type === "iTXt") {
      const i = c.data.indexOf(0);
      if (i < 0) continue;
      const k = c.data.toString("latin1", 0, i);
      const flag = c.data[i + 1];
      let p = i + 3;
      const lang = c.data.indexOf(0, p);
      const tk = c.data.indexOf(0, lang + 1);
      let txt = c.data.subarray(tk + 1);
      if (flag) txt = zlib.inflateSync(txt);
      out[k] = { type: "iTXt", text: txt.toString("utf8") };
    }
  }
  return out;
}

function makeChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), data])), 0);
  return Buffer.concat([head, data, crcBuf]);
}

// replacements: {chara: "<base64>", ccv3: "<base64>"};只替换已存在的同名 tEXt 块,位置不变
export function writeTextChunks(buf, replacements) {
  const chunks = parseChunks(buf);
  const parts = [SIG];
  const done = new Set();
  for (const c of chunks) {
    if (c.type === "tEXt") {
      const i = c.data.indexOf(0);
      const k = i >= 0 ? c.data.toString("latin1", 0, i) : null;
      if (k && Object.prototype.hasOwnProperty.call(replacements, k)) {
        const data = Buffer.concat([Buffer.from(k, "latin1"), Buffer.from([0]), Buffer.from(replacements[k], "latin1")]);
        parts.push(makeChunk("tEXt", data));
        done.add(k);
        continue;
      }
    }
    parts.push(c.raw);
  }
  for (const k of Object.keys(replacements)) if (!done.has(k)) throw new Error(`PNG 里没有 tEXt 块 ${k},不新建`);
  return Buffer.concat(parts);
}

export function decodeCard(b64) {
  return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
}
export function encodeCard(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}
