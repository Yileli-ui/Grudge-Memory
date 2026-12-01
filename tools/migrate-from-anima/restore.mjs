#!/usr/bin/env node
// 回滚 migrate.mjs 的一次真改:把备份里的原文件放回原处。酒馆关着时跑。
// 用法: node restore.mjs --from <备份目录> [--force] [--check-port 8000]
//   缺省只放回"迁移后没再被改过"的文件(当前内容等于迁移写入时的内容);迁移之后又被酒馆改过的文件会列出来,
//   加 --force 才连它们一起覆盖(那些文件迁移后的新改动会丢)。
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const args = process.argv.slice(2);
const get = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const from = get("--from");
const force = args.includes("--force");
const port = Number(get("--check-port") || 0);
if (!from) {
  console.log("用法: node restore.mjs --from <备份目录> [--force] [--check-port 8000]");
  process.exit(2);
}
const inUse = (p) =>
  new Promise((r) => {
    const s = net.connect({ port: p, host: "127.0.0.1" });
    s.once("connect", () => (s.destroy(), r(true)));
    s.once("error", () => r(false));
    s.setTimeout(1500, () => (s.destroy(), r(false)));
  });
(async () => {
  if (port && (await inUse(port))) {
    console.error(`端口 ${port} 有程序在听(酒馆可能开着),先关掉再回滚。`);
    process.exit(3);
  }
  const man = JSON.parse(fs.readFileSync(path.join(from, "manifest.json"), "utf8"));
  let ok = 0, skipped = [], missing = [];
  for (const f of man.files) {
    const src = path.join(from, "原文件", f.rel);
    const dst = path.join(man.data, f.rel);
    if (!fs.existsSync(src)) {
      missing.push(f.rel);
      continue;
    }
    if (fs.existsSync(dst)) {
      const cur = sha(fs.readFileSync(dst));
      if (cur !== f.sha_after && !force) {
        skipped.push(f.rel);
        continue;
      }
    }
    fs.copyFileSync(src, dst);
    if (sha(fs.readFileSync(dst)) !== f.sha_before) throw new Error(`回滚后校验失败:${dst}`);
    ok++;
  }
  console.log(`已放回 ${ok} 个文件。`);
  if (skipped.length) console.log(`迁移后又被改过、没放回的 ${skipped.length} 个(要强制放回加 --force):\n  ` + skipped.join("\n  "));
  if (missing.length) console.log(`备份里缺的 ${missing.length} 个:\n  ` + missing.join("\n  "));
})().catch((e) => {
  console.error("回滚出错:", e?.stack || e);
  process.exit(1);
});
