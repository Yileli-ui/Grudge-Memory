#!/usr/bin/env node
// 记恶去 anima 数据迁移(酒馆关着时跑)。缺省只空跑出报告,加 --apply 才写盘;写之前把要改的每个文件原样备份。
//
// 用法:
//   node migrate.mjs --data <SillyTavern>/data/default-user --label 酒馆 --check-port 8000            (空跑)
//   node migrate.mjs --data <SillyTavern>/data/default-user --label 酒馆 --check-port 8000 --apply    (真改)
// 选项:
//   --data <用户数据目录>        必填,形如 …/data/default-user
//   --label <名字>               报告与备份目录里的名字(酒馆/沙箱 等)
//   --check-port <端口>          这个端口有程序在听就拒绝写盘(防止酒馆开着时改)
//   --apply                      真的写盘(不加就是空跑)
//   --backup-root <目录>         备份放哪,缺省为本脚本所在目录下的 备份/
//   --report <文件>              报告另存一份
//   --rename-preset-name         预设里名叫「Anima 状态」的条目改名为「记恶状态」
//   --no-presets                 预设(OpenAI Settings)不动
//   --include-backups            连酒馆自己的 backups 文件夹里的聊天/设置备份一起改(缺省不改)
//   --settings-conflict old|new  settings.json 里新旧两块记恶设置同时在时怎么办(缺省停下来)
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  migrateChatHeader,
  migrateMessage,
  migrateWorld,
  migrateCardJson,
  migrateSettings,
  migratePreset,
  findBrand,
} from "./lib.mjs";
import { readTextChunks, writeTextChunks, decodeCard, encodeCard } from "./png.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { apply: false, presets: true, includeBackups: false, renamePresetName: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--data") a.data = v();
    else if (k === "--label") a.label = v();
    else if (k === "--check-port") a.checkPort = Number(v());
    else if (k === "--apply") a.apply = true;
    else if (k === "--backup-root") a.backupRoot = v();
    else if (k === "--report") a.report = v();
    else if (k === "--rename-preset-name") a.renamePresetName = true;
    else if (k === "--no-presets") a.presets = false;
    else if (k === "--include-backups") a.includeBackups = true;
    else if (k === "--settings-conflict") a.settingsConflict = v();
    else if (k === "--help" || k === "-h") a.help = true;
    else throw new Error(`不认识的参数 ${k}`);
  }
  return a;
}

function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
    s.setTimeout(1500, () => {
      s.destroy();
      resolve(false);
    });
  });
}

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function listFiles(dir, exts, recursive = true) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (recursive) out.push(...listFiles(p, exts, recursive));
    } else if (exts.some((e) => ent.name.toLowerCase().endsWith(e))) out.push(p);
  }
  return out;
}

// JSON 文件的写法特征:缩进、换行、结尾换行、BOM;用它原样写回
function jsonStyle(text) {
  const bom = text.charCodeAt(0) === 0xfeff;
  const t = bom ? text.slice(1) : text;
  const crlf = t.includes("\r\n");
  const trailing = /\r?\n$/.test(t);
  const m = t.match(/^[{[]\r?\n([ \t]+)/);
  const indent = m ? (m[1][0] === "\t" ? "\t" : m[1].length) : 0;
  return { bom, crlf, trailing, indent };
}
function jsonWrite(obj, st) {
  let s = st.indent ? JSON.stringify(obj, null, st.indent) : JSON.stringify(obj);
  if (st.crlf) s = s.replace(/\n/g, "\r\n");
  if (st.trailing) s += st.crlf ? "\r\n" : "\n";
  if (st.bom) s = "\ufeff" + s;
  return s;
}

const ALLOW_LEFTOVER = [
  // 构画(ST-SevenDaysCal,第三方)自己的设置键,不是记恶的
  /^\.extension_settings\.schedule-planner\.(useAnima|animaRecallCount)$/,
];

function main() {
  return (async () => {
    const a = parseArgs(process.argv.slice(2));
    if (a.help || !a.data) {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 18).join("\n"));
      process.exit(a.help ? 0 : 2);
    }
    const DATA = path.resolve(a.data);
    if (!fs.existsSync(path.join(DATA, "settings.json"))) throw new Error(`${DATA} 下没有 settings.json,不像酒馆用户数据目录`);
    if (a.checkPort && (await portInUse(a.checkPort))) {
      if (a.apply) {
        console.error(`端口 ${a.checkPort} 有程序在听(酒馆可能开着),拒绝写盘。先关掉它再跑。`);
        process.exit(3);
      } else console.log(`(提示:端口 ${a.checkPort} 有程序在听;空跑不受影响,真改前必须先关)`);
    }
    const label = a.label || path.basename(path.dirname(path.dirname(DATA))) || "data";
    const opts = { renamePresetPromptName: a.renamePresetName, settingsConflict: a.settingsConflict };

    const plan = []; // {rel, kind, before:Buffer, after:Buffer|string, stats, conflicts, leftovers, note}
    const totals = {};
    const add = (stats) => {
      for (const [k, v] of Object.entries(stats)) totals[k] = (totals[k] || 0) + v;
    };

    // ---- settings.json ----
    {
      const p = path.join(DATA, "settings.json");
      const before = fs.readFileSync(p);
      const text = before.toString("utf8");
      const st = jsonStyle(text);
      const obj = JSON.parse(st.bom ? text.slice(1) : text);
      const roundtrip = jsonWrite(obj, st) === text;
      const stats = {}, conflicts = [];
      const out = migrateSettings(obj, stats, conflicts, opts);
      const leftovers = findBrand(out).filter((x) => !ALLOW_LEFTOVER.some((r) => r.test(x.path)));
      plan.push({ rel: "settings.json", kind: "设置", before, after: out !== obj ? jsonWrite(out, st) : null, stats, conflicts, leftovers, note: roundtrip ? "" : "原文件写法与酒馆原生不同,会整份重排" });
      add(stats);
    }

    // ---- 聊天 ----
    const chatDirs = [path.join(DATA, "chats"), path.join(DATA, "group chats")];
    const chatFiles = chatDirs.flatMap((d) => listFiles(d, [".jsonl"]));
    if (a.includeBackups) chatFiles.push(...listFiles(path.join(DATA, "backups"), [".jsonl"], false));
    for (const p of chatFiles) {
      const before = fs.readFileSync(p);
      const text = before.toString("utf8");
      if (!/anima/i.test(text)) continue;
      const crlf = text.includes("\r\n");
      const trailing = /\n$/.test(text);
      const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
      const stats = {}, conflicts = [], leftovers = [];
      let changed = false;
      const outLines = lines.map((line, i) => {
        if (!line.trim()) return line;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          leftovers.push({ path: `第${i + 1}行`, sample: "(无法解析的行,原样保留)" });
          return line;
        }
        const n = i === 0 ? migrateChatHeader(o, stats, conflicts) : migrateMessage(o, stats, conflicts);
        for (const x of findBrand(n, `第${i + 1}行`)) leftovers.push(x);
        if (n === o) return line;
        changed = true;
        return JSON.stringify(n);
      });
      if (!changed && !leftovers.length && !conflicts.length) continue;
      let after = outLines.join(crlf ? "\r\n" : "\n");
      if (trailing) after += crlf ? "\r\n" : "\n";
      plan.push({ rel: path.relative(DATA, p), kind: "聊天", before, after: changed ? after : null, stats, conflicts, leftovers });
      add(stats);
    }

    // ---- 世界书 ----
    for (const p of listFiles(path.join(DATA, "worlds"), [".json"], false)) {
      const before = fs.readFileSync(p);
      const text = before.toString("utf8");
      if (!/anima/i.test(text)) continue;
      const st = jsonStyle(text);
      let obj;
      try {
        obj = JSON.parse(st.bom ? text.slice(1) : text);
      } catch (e) {
        plan.push({ rel: path.relative(DATA, p), kind: "世界书", before, after: null, stats: {}, conflicts: [], leftovers: [{ path: "", sample: "解析失败:" + e.message }] });
        continue;
      }
      const roundtrip = jsonWrite(obj, st) === text;
      const stats = {};
      const out = migrateWorld(obj, stats);
      const leftovers = findBrand(out);
      if (out === obj && !leftovers.length) continue;
      plan.push({ rel: path.relative(DATA, p), kind: "世界书", before, after: out !== obj ? jsonWrite(out, st) : null, stats, conflicts: [], leftovers, note: roundtrip ? "" : "原文件写法与酒馆原生不同,会整份重排" });
      add(stats);
    }

    // ---- 角色卡 ----
    for (const p of listFiles(path.join(DATA, "characters"), [".png"], false)) {
      const before = fs.readFileSync(p);
      let chunks;
      try {
        chunks = readTextChunks(before);
      } catch (e) {
        continue;
      }
      const repl = {};
      const stats = {}, conflicts = [], leftovers = [];
      for (const key of ["chara", "ccv3"]) {
        const c = chunks[key];
        if (!c) continue;
        let card;
        try {
          card = decodeCard(c.text);
        } catch (e) {
          leftovers.push({ path: key, sample: "解码失败:" + e.message });
          continue;
        }
        const out = migrateCardJson(card, stats, conflicts);
        for (const x of findBrand(out, key)) leftovers.push(x);
        if (out !== card) {
          if (c.type !== "tEXt") throw new Error(`${p} 的 ${key} 不是 tEXt 块,脚本不处理`);
          repl[key] = encodeCard(out);
        }
      }
      if (!Object.keys(repl).length && !leftovers.length) continue;
      plan.push({ rel: path.relative(DATA, p), kind: "角色卡", before, after: Object.keys(repl).length ? writeTextChunks(before, repl) : null, stats, conflicts, leftovers });
      add(stats);
    }

    // ---- 预设 ----
    if (a.presets) {
      for (const p of listFiles(path.join(DATA, "OpenAI Settings"), [".json"], false)) {
        const before = fs.readFileSync(p);
        const text = before.toString("utf8");
        if (!/anima/i.test(text)) continue;
        const st = jsonStyle(text);
        const obj = JSON.parse(st.bom ? text.slice(1) : text);
        const stats = {};
        const out = migratePreset(obj, stats, opts);
        const leftovers = findBrand(out);
        if (out === obj && !leftovers.length) continue;
        plan.push({ rel: path.relative(DATA, p), kind: "预设", before, after: out !== obj ? jsonWrite(out, st) : null, stats, conflicts: [], leftovers, note: jsonWrite(obj, st) === text ? "" : "原文件写法与酒馆原生不同,会整份重排" });
        add(stats);
      }
    }
    if (a.includeBackups) {
      for (const p of listFiles(path.join(DATA, "backups"), [".json"], false)) {
        if (!/^settings_/i.test(path.basename(p))) continue;
        const before = fs.readFileSync(p);
        const text = before.toString("utf8");
        if (!/anima/i.test(text)) continue;
        const st = jsonStyle(text);
        const obj = JSON.parse(st.bom ? text.slice(1) : text);
        const stats = {}, conflicts = [];
        const out = migrateSettings(obj, stats, conflicts, opts);
        const leftovers = findBrand(out).filter((x) => !ALLOW_LEFTOVER.some((r) => r.test(x.path)));
        plan.push({ rel: path.relative(DATA, p), kind: "设置备份", before, after: out !== obj ? jsonWrite(out, st) : null, stats, conflicts, leftovers });
        add(stats);
      }
    }

    // ---- 报告 ----
    const fatal = plan.flatMap((x) => x.conflicts.filter((c) => c.startsWith("!致命")).map((c) => `${x.rel}: ${c}`));
    const toWrite = plan.filter((x) => x.after !== null);
    const L = [];
    L.push(`记恶去 anima 数据迁移 ${a.apply ? "【真改】" : "【空跑,未写盘】"}  ${new Date().toLocaleString("zh-CN", { hour12: false })}`);
    L.push(`数据目录:${DATA}(${label})`);
    L.push(`要改的文件 ${toWrite.length} 个:` + Object.entries(toWrite.reduce((m, x) => ((m[x.kind] = (m[x.kind] || 0) + 1), m), {})).map(([k, v]) => `${k} ${v}`).join("、"));
    L.push("改动计数:" + Object.entries(totals).map(([k, v]) => `${k} ${v}`).join("、"));
    const conflictsAll = plan.flatMap((x) => x.conflicts.map((c) => `${x.rel}: ${c}`));
    L.push(`冲突 ${conflictsAll.length} 处` + (conflictsAll.length ? ":\n  " + conflictsAll.slice(0, 50).join("\n  ") : ""));
    const leftAll = plan.flatMap((x) => x.leftovers.map((l) => `${x.rel} ${l.path} :: ${l.sample}`));
    L.push(`迁移后仍含 anima 字样的地方 ${leftAll.length} 处(应为 0;构画自己的 useAnima/animaRecallCount 已排除)` + (leftAll.length ? ":\n  " + leftAll.slice(0, 80).join("\n  ") : ""));
    const notes = plan.filter((x) => x.note).map((x) => `${x.rel}: ${x.note}`);
    if (notes.length) L.push("提示:\n  " + notes.join("\n  "));
    L.push("逐文件:");
    for (const x of toWrite) L.push(`  [${x.kind}] ${x.rel}  ` + Object.entries(x.stats).map(([k, v]) => `${k}${v}`).join(" "));

    let backupDir = null;
    if (a.apply) {
      if (fatal.length) {
        L.push("有致命冲突,没有写盘:\n  " + fatal.join("\n  "));
      } else if (!toWrite.length) {
        L.push("没有要改的文件(已经迁过了),什么都没写。");
      } else {
        const d0 = new Date();
        const p2 = (n) => String(n).padStart(2, "0");
        const stamp = `${d0.getFullYear()}${p2(d0.getMonth() + 1)}${p2(d0.getDate())}-${p2(d0.getHours())}${p2(d0.getMinutes())}${p2(d0.getSeconds())}`;
        backupDir = path.join(a.backupRoot || path.join(HERE, "备份"), `${label}_${stamp}`);
        fs.mkdirSync(backupDir, { recursive: true });
        const manifest = { created: new Date().toISOString(), data: DATA, label, files: [] };
        // 先全部备份,再逐个写
        for (const x of toWrite) {
          const dst = path.join(backupDir, "原文件", x.rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, x.before);
          if (sha(fs.readFileSync(dst)) !== sha(x.before)) throw new Error(`备份校验失败:${dst}`);
        }
        fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
        for (const x of toWrite) {
          const p = path.join(DATA, x.rel);
          const buf = Buffer.isBuffer(x.after) ? x.after : Buffer.from(x.after, "utf8");
          const tmp = p + ".grudge_tmp";
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, p);
          const back = fs.readFileSync(p);
          if (sha(back) !== sha(buf)) throw new Error(`写后回读不一致:${p}`);
          // 回读能解析
          if (x.kind === "角色卡") {
            const ch = readTextChunks(back);
            for (const k of ["chara", "ccv3"]) if (ch[k]) decodeCard(ch[k].text);
          } else if (x.kind === "聊天") {
            back.toString("utf8").split(/\r?\n/).filter((l) => l.trim()).forEach((l) => JSON.parse(l));
          } else JSON.parse(back.toString("utf8").replace(/^\ufeff/, ""));
          manifest.files.push({ rel: x.rel, kind: x.kind, sha_before: sha(x.before), sha_after: sha(back) });
        }
        fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
        L.push(`已写盘 ${toWrite.length} 个文件;原文件备份在:${backupDir}`);
        L.push(`回滚:node "${path.join(HERE, "restore.mjs")}" --from "${backupDir}"`);
      }
    }
    const report = L.join("\n");
    console.log(report);
    const reportPath = a.report || (backupDir ? path.join(backupDir, "报告.txt") : null);
    if (reportPath) fs.writeFileSync(reportPath, report, "utf8");
    if (a.apply && fatal.length) process.exit(4);
  })();
}

main().catch((e) => {
  console.error("迁移出错:", e?.stack || e);
  process.exit(1);
});
