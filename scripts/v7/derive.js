// v7 派生层(设计 D4 九、D5 十、D6):世界时间解析与离场时长格式、正文时间轴解析、在场派生、
// 时效戳迁入 $meta.ts 与按原格式渲染、<outfit_state> 与 <chara_sheet> 块解析。
// 纯函数层:不碰 window、DOM、SillyTavern;除 derivePresence 按约定就地改写传入的 working 外,
// 其余函数都不改入参(写时复制)。本文件没有顶层副作用。
import { META_ROOT, isPlainObject } from "../status_roots.js";
import { encodePathKey, decodePathKey } from "./paths.js";
import {
  DEFAULT_STAMP_REGISTRY,
  WORLD_STALE_ROUNDS,
  getFieldMeta,
  normalizeEnum,
  normalizeTime,
} from "./registry.js";

const CHAR_GROUPS = Object.freeze(["女性角色", "男性角色"]);
const WORLD = "世界";

// ------------------------------------------------------------------ 时间

function daysInMonth(y, m) {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

// 公历日数(proleptic Gregorian,以 0000/03/01 为起点的连续日数;年份一到五位都成立,架空年份照算)
function daysFromCivil(y, m, d) {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe;
}

// "YYYY/MM/DD HH:MM"(年一到五位)→ {y,m,d,hh,mm,minutes};格式或范围不合返回 null。
// 先按 D1 三 5 归一(全角、"-" 与 "." 分隔、T、补零),再核月日时分的范围
export function parseWorldTime(s) {
  if (s === null || s === undefined || typeof s === "object") return null;
  const n = normalizeTime(s);
  if (!n.ok) return null;
  const m = /^(\d{1,5})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/.exec(n.value);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo) || hh > 23 || mm > 59) return null;
  return { y, m: mo, d, hh, mm, minutes: daysFromCivil(y, mo, d) * 1440 + hh * 60 + mm };
}

// 离场时长(与 v6 口径一致,default_status_prompts.js:128):小于 60 为"<m> 分钟";小于 1440 为
// "<h> 小时 <m> 分"(m 为 0 省略为"<h> 小时");其余为"<d> 天 <h> 小时"(h 为 0 省略为"<d> 天")。
// 负数或非有限数返回空串
export function formatAway(minutes) {
  const t = Math.floor(Number(minutes));
  if (!Number.isFinite(t) || t < 0) return "";
  if (t < 60) return `${t} 分钟`;
  if (t < 1440) {
    const h = Math.floor(t / 60);
    const m = t % 60;
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }
  const d = Math.floor(t / 1440);
  const h = Math.floor((t % 1440) / 60);
  return h ? `${d} 天 ${h} 小时` : `${d} 天`;
}

// 两个世界时间的差(分钟);任一解析不了返回 null
export function minutesBetween(later, earlier) {
  const a = parseWorldTime(later);
  const b = parseWorldTime(earlier);
  if (!a || !b) return null;
  return a.minutes - b.minutes;
}

// ------------------------------------------------------------------ 正文时间轴

const TIMELINE_RE = /『\s*✨([\s\S]*?)✨\s*』/;
const SEG_SPLIT = /\s+[·・]\s+/;
const PRESENT_SEG = /^在场\s*[:：]\s*(.*)$/;
const DATE_SEG = /^(\d{1,5})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{1,2})$/;
const CLOCK_SEG = /^(\d{1,2})\s*[:：]\s*(\d{2})$/;

// 正文时间轴(A6 四(二)):『✨ 日期 · 星期 · 时刻 · 时段 · 距上轮 · 地点 · 在场:名单 · 天气 ✨』,
// 段分隔符是"空格·空格"(段内的地点路径用无空格的"·");每个聊天第一个回复没有"距上轮",共 7 段。
// 返回 Timeline(D4 零 4 ctx.timeline,view 的 calc.timeline 直接接受这一形态):
//  {raw, segs, gregorian, date, clock, time, place, weather, present:[名], presentIdx}
//  · gregorian:第 0 段为 YYYY/MM/DD 且第 2 段为 HH:MM(且是合法日期时刻);历法卡为假,只给原文不给时刻;
//  · time 只在公历格式时给出,值为"日期 时刻"(归一为 YYYY/MM/DD HH:MM);
//  · place:含"在场"段时取其前一段;weather:最后一段且紧跟在场段时取它;没有在场段时两者都为 null。
// 正文里没有时间轴返回 null
export function parseTimeline(body) {
  const m = TIMELINE_RE.exec(String(body ?? ""));
  if (!m) return null;
  const raw = m[1].trim();
  const segs = raw
    .split(SEG_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (!segs.length) return null;
  let date = null;
  let clock = null;
  const dm = DATE_SEG.exec(String(segs[0]).normalize("NFKC"));
  const cm = segs.length > 2 ? CLOCK_SEG.exec(String(segs[2]).normalize("NFKC")) : null;
  if (dm && cm) {
    const p2 = (x) => String(x).padStart(2, "0");
    const d = `${dm[1]}/${p2(dm[2])}/${p2(dm[3])}`;
    const c = `${p2(cm[1])}:${cm[2]}`;
    if (parseWorldTime(`${d} ${c}`)) {
      date = d;
      clock = c;
    }
  }
  const gregorian = date !== null;
  let presentIdx = -1;
  for (let i = 0; i < segs.length; i++) {
    if (PRESENT_SEG.test(segs[i])) {
      presentIdx = i;
      break;
    }
  }
  const present = [];
  if (presentIdx >= 0) {
    const list = PRESENT_SEG.exec(segs[presentIdx])[1];
    for (const part of list.split(/[、,，]/)) {
      const name = part.replace(/[(（][^()（）]*[)）]/g, "").trim();
      if (name) present.push(name);
    }
  }
  const place = presentIdx > 0 ? segs[presentIdx - 1] : null;
  const weather = presentIdx >= 0 && presentIdx === segs.length - 2 ? segs[segs.length - 1] : null;
  return {
    raw,
    segs,
    gregorian,
    date,
    clock,
    time: gregorian ? `${date} ${clock}` : null,
    place,
    weather,
    present,
    presentIdx,
  };
}

// ------------------------------------------------------------------ 注册表读数

function stampSets(registry) {
  const reg = registry ?? DEFAULT_STAMP_REGISTRY;
  return {
    chars: new Set(reg.stampFields ?? DEFAULT_STAMP_REGISTRY.stampFields),
    world: new Set(reg.worldStampFields ?? DEFAULT_STAMP_REGISTRY.worldStampFields),
    stale: Number.isFinite(reg.worldStaleRounds)
      ? reg.worldStaleRounds
      : Number.isFinite(reg.WORLD_STALE_ROUNDS)
        ? reg.WORLD_STALE_ROUNDS
        : WORLD_STALE_ROUNDS,
  };
}

const PRESENCE_META = getFieldMeta("女性角色", null, "在场追踪", "状态");

// 角色此刻的在场状态(按封闭取值归一;归不了的返回原文,不当作任一状态)
export function presenceOf(entity) {
  const pt = isPlainObject(entity) ? entity.在场追踪 : null;
  const raw = isPlainObject(pt) ? pt.状态 : undefined;
  if (raw === undefined || raw === null) return null;
  const r = normalizeEnum(PRESENCE_META, raw);
  return r.ok ? r.value : String(raw);
}

// 值尾部的时效戳:迁移口径(D5 十 1)与渲染去重口径同一写法,年份放宽到一到五位
const STAMP_TAIL = /\s?\[(\d{1,5}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2})\]$/;
export const STAMP_TAIL_RE = STAMP_TAIL;

// 只剥值尾的一个戳(D4 五 4 的引擎值归一与 D5 十 1 的迁移共用)
export function stripStampTail(value) {
  if (typeof value !== "string") return { value, stamp: null };
  const m = STAMP_TAIL.exec(value);
  if (!m) return { value, stamp: null };
  return { value: value.slice(0, m.index), stamp: m[1] };
}

// ------------------------------------------------------------------ 时效表

// 写时复制的小工具:out 与路径上的对象按需复制,只复制被改到的那条路径
function cow(root) {
  let out = root;
  const copied = new Set();
  const writable = (segs) => {
    if (out === root) out = { ...root };
    let cur = out;
    let key = "";
    for (let i = 0; i < segs.length - 1; i++) {
      key += "\u0000" + segs[i];
      if (!copied.has(key)) {
        cur[segs[i]] = { ...cur[segs[i]] };
        copied.add(key);
      }
      cur = cur[segs[i]];
    }
    return cur;
  };
  return { writable, result: () => out, get: () => out };
}

function eachStampField(data, sets, fn) {
  if (!isPlainObject(data)) return;
  const w = data[WORLD];
  if (isPlainObject(w)) {
    for (const f of sets.world) if (Object.hasOwn(w, f)) fn([WORLD, f], w[f], null);
  }
  for (const g of CHAR_GROUPS) {
    const grp = data[g];
    if (!isPlainObject(grp)) continue;
    for (const [name, ent] of Object.entries(grp)) {
      if (!isPlainObject(ent)) continue;
      for (const f of sets.chars) if (Object.hasOwn(ent, f)) fn([g, name, f], ent[f], ent);
    }
  }
}

// 迁移(D5 十 1):受时效管理的字段(registry.stampFields 的角色字段与 世界.社会事件、世界.天气)尾部的
// "[YYYY/MM/DD HH:MM]"(前面可有一个空格)剥掉,以戳值写进时效表。角色字段 r 记为 round;世界字段
// r 记为 round − 3,主模型看到的写法第一轮就不变。ts 以底座 $meta.ts 为底,剥出的优先。幂等;不改入参。
// 返回 {data, ts}
export function migrateStamps(data, meta, registry, round) {
  const sets = stampSets(registry);
  const base = isPlainObject(meta?.ts) ? meta.ts : {};
  const ts = { ...base };
  if (!isPlainObject(data)) return { data, ts };
  const R = Number.isFinite(round) ? round : Number(round);
  const c = cow(data);
  eachStampField(data, sets, (segs, value) => {
    if (typeof value !== "string") return;
    const s = stripStampTail(value);
    if (!s.stamp) return;
    const t = parseWorldTime(s.stamp) ? normalizeTime(s.stamp).value : s.stamp;
    c.writable(segs)[segs[segs.length - 1]] = s.value;
    const isWorld = segs[0] === WORLD;
    const r = Number.isFinite(R) ? (isWorld ? R - sets.stale : R) : null;
    ts[encodePathKey(segs)] = { t, r };
  });
  return { data: c.result(), ts };
}

function textFilled(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim() !== "";
  return true;
}

function sameText(a, b) {
  const fold = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : JSON.stringify(v ?? null));
  return fold(a) === fold(b);
}

function entityKeyOf(g, name) {
  return encodePathKey([g, name]);
}

// 该键(或其前缀)在 only 集合里;only 为 null 表示全量
function inScope(only, keys) {
  if (!only) return true;
  return keys.some((k) => only.has(k));
}

// 时效表更新(D4 九 3)。prev、next 为业务数据(戳已剥);ts 为上一步的时效表;返回新的时效表(不改入参)。
//  · 角色字段:本轮状态为在场删除其全部条目;为离场时本轮被写入(值与 prev 不同)的字段记 {t: now, r: R},
//    没被写入且没有条目的非空字段记 {t: 上次在场时间(可解析时)否则 prev 的 世界.时间, r: R};
//    已死亡与永久退场不新增。
//  · 世界字段(社会事件、天气):本轮值变化记 {t: now, r: R},没变保持。
//  · 字段被删或变空时删除对应条目;条目已不存在的角色,其条目一并删除。
// opts:{now(缺省取 next 的 世界.时间), only:Set<路径键>|null(直接提交时只处理被触及的字段与角色)}
export function updateTs(prev, next, ts, round, registry, opts = {}) {
  const sets = stampSets(registry);
  const out = isPlainObject(ts) ? { ...ts } : {};
  const R = Number(round);
  const nowRaw = opts.now ?? next?.[WORLD]?.时间 ?? null;
  const nowT = parseWorldTime(nowRaw) ? normalizeTime(nowRaw).value : null;
  const prevWorldT = parseWorldTime(prev?.[WORLD]?.时间) ? normalizeTime(prev[WORLD].时间).value : null;
  const only = opts.only instanceof Set ? opts.only : null;
  const n = isPlainObject(next) ? next : {};
  const p = isPlainObject(prev) ? prev : {};

  // 世界字段
  for (const f of sets.world) {
    const k = encodePathKey([WORLD, f]);
    if (!inScope(only, [k, WORLD])) continue;
    const nv = n[WORLD]?.[f];
    if (!textFilled(nv)) {
      delete out[k];
      continue;
    }
    if (!sameText(nv, p[WORLD]?.[f]) && nowT) out[k] = { t: nowT, r: R };
  }

  // 角色字段
  const liveEntities = new Set();
  for (const g of CHAR_GROUPS) {
    const grp = isPlainObject(n[g]) ? n[g] : {};
    for (const [name, ent] of Object.entries(grp)) {
      if (!isPlainObject(ent)) continue;
      const ek = entityKeyOf(g, name);
      liveEntities.add(ek);
      const state = presenceOf(ent);
      const prevEnt = isPlainObject(p[g]) && isPlainObject(p[g][name]) ? p[g][name] : null;
      if (only && !only.has(ek) && ![...sets.chars].some((f) => only.has(encodePathKey([g, name, f])))) continue;
      if (state === "在场") {
        for (const key of Object.keys(out)) if (key.startsWith(ek + ".")) delete out[key];
        continue;
      }
      const lastSeen = parseWorldTime(ent.在场追踪?.上次在场时间) ? normalizeTime(ent.在场追踪.上次在场时间).value : null;
      for (const f of sets.chars) {
        const k = encodePathKey([g, name, f]);
        const v = ent[f];
        if (!textFilled(v)) {
          delete out[k];
          continue;
        }
        if (state !== "离场") continue; // 已死亡、永久退场与取值待核对的状态不新增
        if (only && !only.has(ek) && !only.has(k)) continue;
        const written = !prevEnt || !sameText(v, prevEnt[f]);
        if (written) {
          if (nowT) out[k] = { t: nowT, r: R };
        } else if (!Object.hasOwn(out, k)) {
          const t = lastSeen ?? prevWorldT;
          if (t) out[k] = { t, r: R };
        }
      }
    }
  }
  // 条目已不存在的角色,其时效条目删除(只在全量时做;直接提交的级联由引擎处理)
  if (!only) {
    for (const key of Object.keys(out)) {
      const { segs } = decodePathKey(key);
      if (segs.length === 3 && CHAR_GROUPS.includes(segs[0]) && !liveEntities.has(entityKeyOf(segs[0], segs[1]))) {
        delete out[key];
      }
    }
  }
  return out;
}

// 渲染(D4 九 3、D5 十 2):角色字段只在该角色当前为离场时、世界字段只在 R − r 不小于 WORLD_STALE_ROUNDS
// 时,把"[t]"直接接在值末尾(不加空格,A6 三(五)1);值已以戳结尾则不重复加。
// 写时复制,不改入参;ts 为空或没有要渲染的条目时原样返回入参(纯 v6 数据因此逐字不变)
export function renderStamps(view, ts, round, registry) {
  if (!isPlainObject(view) || !isPlainObject(ts)) return view;
  const keys = Object.keys(ts);
  if (!keys.length) return view;
  const sets = stampSets(registry);
  const R = typeof round === "number" ? round : Number(round);
  const c = cow(view);
  const stampAt = (segs, t) => {
    let cur = c.get();
    for (const s of segs) {
      if (!isPlainObject(cur) || !Object.hasOwn(cur, s)) return;
      cur = cur[s];
    }
    if (typeof cur !== "string" || !cur.trim() || STAMP_TAIL.test(cur)) return;
    c.writable(segs)[segs[segs.length - 1]] = `${cur}[${t}]`;
  };
  for (const k of keys) {
    const e = ts[k];
    if (!isPlainObject(e) || typeof e.t !== "string" || !e.t) continue;
    const { segs, item, entityOp } = decodePathKey(k);
    if (item || entityOp) continue;
    if (segs.length === 2 && segs[0] === WORLD && sets.world.has(segs[1])) {
      const r = typeof e.r === "number" ? e.r : Number(e.r);
      if (!Number.isFinite(R) || !Number.isFinite(r) || R - r < sets.stale) continue;
      stampAt(segs, e.t);
    } else if (segs.length === 3 && CHAR_GROUPS.includes(segs[0]) && sets.chars.has(segs[2])) {
      const grp = c.get()[segs[0]];
      const ent = isPlainObject(grp) ? grp[segs[1]] : null;
      if (!isPlainObject(ent) || presenceOf(ent) !== "离场") continue;
      stampAt(segs, e.t);
    }
  }
  return c.result();
}

// v6 写入保真(D5 十 3):把时效表按渲染规则写回字段本身,v6 楼的存储形状与改造前一致。
// 与 renderStamps 同一规则;data 可带 $meta(原样保留)。不改入参
export function materializeStamps(data, ts, round, registry) {
  if (!isPlainObject(data)) return data;
  const meta = isPlainObject(data[META_ROOT]) ? data[META_ROOT] : null;
  const useTs = isPlainObject(ts) ? ts : meta?.ts;
  const useRound = round ?? meta?.round;
  return renderStamps(data, useTs, useRound, registry);
}

// ------------------------------------------------------------------ 在场派生

// 在场派生(D4 九 2),就地改写 data(引擎的 working)。返回 derive_notes([{what, reason}])。
//  · 以 data 的 世界.时间 为 now(可由 ctx.now 覆盖);
//  · 在场:上次在场时间 = now;删除 离场时长 键;
//  · 离场:上次在场时间 保持,缺失且 prevData 里该角色为在场时取 prevData 的 世界.时间;离场时长 = formatAway(now − 上次在场时间);
//  · 已死亡、永久退场与取值待核对的状态:两项都不动;
//  · now 或 上次在场时间 解析不了、或差值为负:不改,记"离场时长未计算";
// ctx:{now?, isLocked?(segs) → boolean(两项被锁时跳过), only?:Set<实体路径键>(直接提交只处理被触及的角色)}
export function derivePresence(data, prevData, ctx = {}) {
  const notes = [];
  if (!isPlainObject(data)) return notes;
  const nowRaw = ctx.now ?? data[WORLD]?.时间;
  const now = parseWorldTime(nowRaw);
  const nowText = now ? normalizeTime(nowRaw).value : null;
  const prevNowRaw = prevData?.[WORLD]?.时间;
  const prevNowText = parseWorldTime(prevNowRaw) ? normalizeTime(prevNowRaw).value : null;
  const locked = typeof ctx.isLocked === "function" ? ctx.isLocked : () => false;
  const only = ctx.only instanceof Set ? ctx.only : null;
  for (const g of CHAR_GROUPS) {
    const grp = data[g];
    if (!isPlainObject(grp)) continue;
    for (const [name, ent] of Object.entries(grp)) {
      if (!isPlainObject(ent)) continue;
      const ek = entityKeyOf(g, name);
      if (only && !only.has(ek)) continue;
      const state = presenceOf(ent);
      if (state !== "在场" && state !== "离场") continue;
      const lastSegs = [g, name, "在场追踪", "上次在场时间"];
      const awaySegs = [g, name, "在场追踪", "离场时长"];
      const lastLocked = locked(lastSegs);
      const awayLocked = locked(awaySegs);
      if (lastLocked && awayLocked) continue;
      if (!isPlainObject(ent.在场追踪)) continue;
      const pt = { ...ent.在场追踪 };
      if (state === "在场") {
        if (!nowText) {
          notes.push({ what: ek, reason: "离场时长未计算" });
          continue;
        }
        if (!lastLocked) pt.上次在场时间 = nowText;
        if (!awayLocked) delete pt.离场时长;
        ent.在场追踪 = pt;
        continue;
      }
      // 离场
      let last = pt.上次在场时间;
      if ((last === undefined || last === null || last === "") && !lastLocked) {
        const prevEnt = isPlainObject(prevData?.[g]) ? prevData[g][name] : null;
        if (prevEnt && presenceOf(prevEnt) === "在场" && prevNowText) {
          last = prevNowText;
          pt.上次在场时间 = prevNowText;
        }
      }
      const lastP = parseWorldTime(last);
      if (!now || !lastP || now.minutes - lastP.minutes < 0) {
        ent.在场追踪 = pt;
        notes.push({ what: ek, reason: "离场时长未计算" });
        continue;
      }
      if (!awayLocked) pt.离场时长 = formatAway(now.minutes - lastP.minutes);
      ent.在场追踪 = pt;
    }
  }
  return notes;
}

// ------------------------------------------------------------------ 正文块

// <outfit_state>(A6 四(四)):每行"名: tag, tag, …";以括号开头、无法按"名:值"解析的行并入上一行(括号续行);
// 其余解析不了的行进 bad。只取第一个块。返回 {rows: Map<名, tags>, bad: string[], found:boolean}
export function parseOutfitLines(body) {
  const rows = new Map();
  const bad = [];
  const m = /<outfit_state>([\s\S]*?)<\/outfit_state>/i.exec(String(body ?? ""));
  if (!m) return { rows, bad, found: false };
  let lastName = null;
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^[(（]/.test(line)) {
      if (lastName !== null) {
        rows.set(lastName, `${rows.get(lastName)}${line}`);
      } else {
        bad.push(line);
      }
      continue;
    }
    const kv = /^(.+?)\s*[:：]\s*(.+)$/.exec(line);
    if (!kv) {
      bad.push(line);
      continue;
    }
    const name = kv[1].trim();
    const tags = kv[2].trim();
    if (!name || !tags) {
      bad.push(line);
      continue;
    }
    rows.set(name, tags);
    lastName = name;
  }
  return { rows, bad, found: true };
}

const SHEET_LABEL_MAX = 20;
// 块上漏写 name 属性时,块内这些标签的行可以当条目名(主模型会漏写属性,2026-11-02 诊断);值超过这个长度就不当名字
const SHEET_NAME_LABELS = new Set(["姓名", "名字", "名", "角色名", "角色", "name"]);
const SHEET_NAME_MAX = 16;

// <chara_sheet name="名">…</chara_sheet>(A6 四(三)):块内"标签: 值"逐行开放抄录,标签不以下划线开头、
// 不超过 20 字;同名块合并(后者覆盖同名标签)。返回 Map<名, Map<标签, 值>>;解析不了的行与缺名的块
// 记在返回值不可枚举的 .bad 上([{name, line}]),由调用方上报 status_sheet。
// 块上没有 name 属性时回退:取块内第一行"姓名/名字/name: 值"当条目名,那一行不再当字段;两样都没有才算缺名
export function parseCharaSheets(body) {
  const out = new Map();
  const bad = [];
  const re = /<chara_sheet\b([^>]*)>([\s\S]*?)<\/chara_sheet>/gi;
  const text = String(body ?? "");
  let m;
  while ((m = re.exec(text))) {
    const attr = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(m[1]);
    let name = (attr ? attr[1] ?? attr[2] ?? attr[3] : "").trim();
    const rows = m[2].split(/\r?\n/);
    let nameRow = -1;
    if (!name) {
      for (let i = 0; i < rows.length; i++) {
        const kv = /^([^:：]+?)\s*[:：]\s*(.*)$/.exec(rows[i].trim());
        if (!kv) continue;
        const val = kv[2].trim();
        if (SHEET_NAME_LABELS.has(kv[1].trim().toLowerCase()) && val && [...val].length <= SHEET_NAME_MAX && !/[,，;；|｜:：()（）]/.test(val)) {
          name = val;
          nameRow = i;
          break;
        }
      }
    }
    if (!name) {
      bad.push({ name: null, line: m[0].slice(0, 120) });
      continue;
    }
    const labels = out.get(name) ?? new Map();
    for (let i = 0; i < rows.length; i++) {
      if (i === nameRow) continue;
      const line = rows[i].trim();
      if (!line) continue;
      const kv = /^([^:：]+?)\s*[:：]\s*(.*)$/.exec(line);
      const label = kv ? kv[1].trim() : "";
      if (!kv || !label || label.startsWith("_") || [...label].length > SHEET_LABEL_MAX || kv[2].trim() === "") {
        bad.push({ name, line: line.slice(0, 120) });
        continue;
      }
      labels.set(label, kv[2].trim());
    }
    if (labels.size) out.set(name, labels);
  }
  Object.defineProperty(out, "bad", { value: bad, enumerable: false });
  return out;
}

export const SHEET_LOOKBACK = 20;

// 档案块跨楼捡漏(2026-11-02 用户定:只看目标楼之前 lookback 条消息):从近到远扫前面 AI 楼(当前滑动)正文里的
// <chara_sheet> 块,名字既不在底座的角色档案里、也不在本楼自己块里的补进去;本楼自己的块优先,同名取最近的一块,
// 已有条目不碰。返回本楼的 Map 本身(没有就新建),.bad 只保留本楼自己的
export function supplementCharaSheets(chat, msgId, baseSheets, own, { lookback = SHEET_LOOKBACK } = {}) {
  const out = own instanceof Map ? own : new Map();
  if (!Array.isArray(chat) || !Number.isInteger(msgId) || msgId <= 0) return out;
  const has = (name) => out.has(name) || (isPlainObject(baseSheets) && isPlainObject(baseSheets[name]));
  const from = Math.max(0, msgId - Math.max(0, lookback | 0));
  for (let i = Math.min(msgId, chat.length) - 1; i >= from; i--) {
    const m = chat[i];
    if (!isPlainObject(m) || m.is_user === true || m.is_system === true) continue;
    const body = typeof m.mes === "string" ? m.mes : "";
    if (!/<chara_sheet\b/i.test(body)) continue;
    let parsed = null;
    try {
      parsed = parseCharaSheets(body);
    } catch (_e) {
      continue;
    }
    for (const [name, labels] of parsed) if (!has(name)) out.set(name, labels);
  }
  return out;
}

// 服饰行的角色定位(D4 八 1):女性角色精确键 → 别称唯一精确匹配(两组别称一起算唯一)。
// 返回 {group, name} | null;对应到男性角色时 group 为 男性角色,由调用方记注释不写入
export function locateOutfitOwner(data, name) {
  if (!isPlainObject(data)) return null;
  const n = String(name ?? "").trim();
  if (!n) return null;
  if (isPlainObject(data.女性角色) && isPlainObject(data.女性角色[n])) return { group: "女性角色", name: n };
  if (isPlainObject(data.男性角色) && isPlainObject(data.男性角色[n])) return { group: "男性角色", name: n };
  const owners = [];
  for (const g of CHAR_GROUPS) {
    const grp = data[g];
    if (!isPlainObject(grp)) continue;
    for (const [key, ent] of Object.entries(grp)) {
      const aliases = isPlainObject(ent) && Array.isArray(ent.别称) ? ent.别称 : [];
      if (aliases.some((a) => typeof a === "string" && a.trim() === n)) owners.push({ group: g, name: key });
    }
  }
  return owners.length === 1 ? owners[0] : null;
}
