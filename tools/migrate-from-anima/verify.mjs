#!/usr/bin/env node
// 迁移核验(只读):对数据目录里每个会被迁移的文件,内存里跑一遍迁移,再把迁移前后并排逐字段走一遍——
// 键名只允许"品牌字样换掉"这一种变化,字符串只允许"宏换名"或"记恶自有配置里品牌字样换掉",其余(条目数、顺序、数值、别的文字)必须一字不差。
// 用法: node verify.mjs --data <用户数据目录>
//       node verify.mjs --before <迁移前备份的原文件目录> --after <迁移后的数据目录>(真改之后对照用)
import fs from "node:fs";
import path from "node:path";
import { migrateChatHeader, migrateMessage, migrateWorld, migrateCardJson, migrateSettings, migratePreset, migrateMacros, replaceBrand, hasBrand } from "./lib.mjs";
import { readTextChunks, decodeCard } from "./png.mjs";

const args = process.argv.slice(2);
const get = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const DATA = get("--data");
const BEFORE = get("--before");
const AFTER = get("--after");
if (!DATA && !(BEFORE && AFTER)) {
  console.log("用法: node verify.mjs --data <用户数据目录>  或  --before <原文件目录> --after <数据目录>");
  process.exit(2);
}

const counts = { files: 0, keyRenamed: 0, macroStr: 0, ownedStr: 0, equal: 0 };
const errors = [];
function diff(a, b, p) {
  if (errors.length > 50) return;
  if (a === b) {
    counts.equal++;
    return;
  }
  if (typeof a === "string" && typeof b === "string") {
    if (migrateMacros(a).value === b) counts.macroStr++;
    else if (replaceBrand(a) === b) counts.ownedStr++;
    else errors.push(`${p}: 文字被改了 ${JSON.stringify(a.slice(0, 60))} → ${JSON.stringify(b.slice(0, 60))}`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return void errors.push(`${p}: 数组长度 ${a.length} → ${b.length}`);
    a.forEach((v, i) => diff(v, b[i], `${p}[${i}]`));
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return void errors.push(`${p}: 键数 ${ka.length} → ${kb.length}(${ka.filter((k) => !(k in b) && !(replaceBrand(k) in b)).join(",")})`);
    ka.forEach((k, i) => {
      const nk = kb[i];
      if (nk !== k) {
        if (hasBrand(k) && replaceBrand(k) === nk) counts.keyRenamed++;
        else errors.push(`${p}: 第${i}个键 ${k} → ${nk}(顺序或名字不对)`);
      }
      diff(a[k], b[nk], `${p}.${nk}`);
    });
    return;
  }
  errors.push(`${p}: 值变了 ${JSON.stringify(a)?.slice(0, 40)} → ${JSON.stringify(b)?.slice(0, 40)}`);
}

function list(dir, exts, rec = true) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (rec) out.push(...list(p, exts));
    } else if (exts.some((x) => e.name.toLowerCase().endsWith(x))) out.push(p);
  }
  return out;
}
const parseJson = (t) => JSON.parse(t.replace(/^﻿/, ""));
const parseLines = (t) => t.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").map((l) => (l.trim() ? JSON.parse(l) : null));
const cards = (buf) => {
  const ch = readTextChunks(buf);
  const o = {};
  for (const k of ["chara", "ccv3"]) if (ch[k]) o[k] = decodeCard(ch[k].text);
  return o;
};

function pairs() {
  // 返回 [rel, kind, beforeObj, afterObj]
  const out = [];
  if (DATA) {
    const D = path.resolve(DATA);
    const st = parseJson(fs.readFileSync(path.join(D, "settings.json"), "utf8"));
    out.push(["settings.json", "设置", st, migrateSettings(st, {}, [], { renamePresetPromptName: true })]);
    for (const p of [...list(path.join(D, "chats"), [".jsonl"]), ...list(path.join(D, "group chats"), [".jsonl"])]) {
      const t = fs.readFileSync(p, "utf8");
      if (!/anima/i.test(t)) continue;
      const lines = parseLines(t);
      out.push([path.relative(D, p), "聊天", lines, lines.map((o, i) => (o === null ? null : i === 0 ? migrateChatHeader(o, {}, []) : migrateMessage(o, {}, [])))]);
    }
    for (const p of list(path.join(D, "worlds"), [".json"], false)) {
      const t = fs.readFileSync(p, "utf8");
      if (!/anima/i.test(t)) continue;
      const w = parseJson(t);
      out.push([path.relative(D, p), "世界书", w, migrateWorld(w, {})]);
    }
    for (const p of list(path.join(D, "characters"), [".png"], false)) {
      let c;
      try {
        c = cards(fs.readFileSync(p));
      } catch {
        continue;
      }
      const m = {};
      for (const k of Object.keys(c)) m[k] = migrateCardJson(c[k], {}, []);
      out.push([path.relative(D, p), "角色卡", c, m]);
    }
    for (const p of list(path.join(D, "OpenAI Settings"), [".json"], false)) {
      const t = fs.readFileSync(p, "utf8");
      if (!/anima/i.test(t)) continue;
      const o = parseJson(t);
      out.push([path.relative(D, p), "预设", o, migratePreset(o, {}, { renamePresetPromptName: true })]);
    }
  } else {
    const B = path.resolve(BEFORE), A = path.resolve(AFTER);
    for (const p of list(B, [".json", ".jsonl", ".png"])) {
      const rel = path.relative(B, p);
      const q = path.join(A, rel);
      if (!fs.existsSync(q)) {
        errors.push(`${rel}: 迁移后的文件不见了`);
        continue;
      }
      if (p.endsWith(".png")) out.push([rel, "角色卡", cards(fs.readFileSync(p)), cards(fs.readFileSync(q))]);
      else if (p.endsWith(".jsonl")) out.push([rel, "聊天", parseLines(fs.readFileSync(p, "utf8")), parseLines(fs.readFileSync(q, "utf8"))]);
      else out.push([rel, "JSON", parseJson(fs.readFileSync(p, "utf8")), parseJson(fs.readFileSync(q, "utf8"))]);
    }
  }
  return out;
}

const ps = pairs();
for (const [rel, kind, a, b] of ps) {
  counts.files++;
  const before = errors.length;
  diff(a, b, `${rel}`);
  if (errors.length > before && errors.length <= 50) errors.splice(before, 0, `—— ${kind} ${rel}`);
}
// 预设条目名的改名(Anima 状态 → 记恶状态)是有意的:单独认
const real = errors.filter((e) => !/\.name: 文字被改了 "Anima 状态" → "记恶状态"/.test(e));
console.log(`核验 ${counts.files} 个文件:键改名 ${counts.keyRenamed} 处、宏换名的文字 ${counts.macroStr} 处、记恶自有配置里换字样 ${counts.ownedStr} 处、其余逐字一致的值 ${counts.equal} 个`);
const nameFix = errors.length - real.length;
if (nameFix) console.log(`(预设条目名「Anima 状态」→「记恶状态」${nameFix} 处,是有意的)`);
const realErr = real.filter((e) => !e.startsWith("——"));
console.log(realErr.length ? `✗ 发现 ${realErr.length} 处不该有的差异:\n  ` + real.slice(0, 60).join("\n  ") : "✓ 除改名外没有任何差异");
process.exit(realErr.length ? 1 : 0);
