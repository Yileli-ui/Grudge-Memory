// 记恶去 anima 迁移:纯函数部分(不碰文件),供 migrate.mjs 与单元测试共用。
// 规则一句话:记恶自己的键名/条目名/宏名/标记里的 anima → grudge(大小写跟着原样:anima→grudge、Anima→Grudge、ANIMA→GRUDGE)。
// 只动记恶自己的东西;用户写的正文、别的插件的设置不碰(除非是记恶写进去的宏/占位)。
// "品牌 anima"的判定:anima 后面紧跟小写字母的(animation/animate/animal…)不算。

export const OLD = "anima";
export const NEW = "grudge";

// s 在 off 处的 "anima"(不分大小写)是不是品牌写法
export function isBrandAt(s, off) {
  const next = s[off + 5];
  if (next && /[a-z]/.test(next)) return false;
  const word = s.slice(off, off + 5);
  if (word === "ANIMA" && next && /[A-Z]/.test(next)) {
    const six = s.slice(off, off + 6);
    if (six === "ANIMAT" || six === "ANIMAL") return false;
  }
  return true;
}

export function hasBrand(s) {
  if (typeof s !== "string") return false;
  const re = /anima/gi;
  let m;
  while ((m = re.exec(s))) if (isBrandAt(s, m.index)) return true;
  return false;
}

function caseLike(m) {
  if (m === "ANIMA") return "GRUDGE";
  if (m[0] === "A") return "Grudge";
  return "grudge";
}

// 把字符串里所有品牌 anima 换成 grudge(大小写跟随)
export function replaceBrand(s) {
  if (typeof s !== "string") return s;
  return s.replace(/anima/gi, (m, off, str) => (isBrandAt(str, off) ? caseLike(m) : m));
}

// ---------- 宏与标记 ----------
// 正文/提示词里会出现的记恶宏:{{ANIMA_STATUS::12}}、{{ANIMA_BASE_STATUS}}、{{ANIMA_BASE_STATUS::路径}}
// 以及酒馆助手变量宏里取记恶楼层变量的写法:{{get_message_variable::anima_data…}}、{{format_message_variable::anima_data…}}
const MACRO_RE = /\{\{(\s*)ANIMA_(STATUS|BASE_STATUS)\b/g;
const VAR_MACRO_RE = /(\{\{\s*(?:get_message_variable|format_message_variable|getvar|getmessagevar)\s*::\s*)anima_(data|brief|seed)\b/gi;

export function migrateMacros(s) {
  if (typeof s !== "string" || s.indexOf("NIMA") < 0 && s.indexOf("nima") < 0) return { value: s, n: 0 };
  let n = 0;
  let v = s.replace(MACRO_RE, (all, sp, kind) => {
    n++;
    return `{{${sp}GRUDGE_${kind}`;
  });
  v = v.replace(VAR_MACRO_RE, (all, head, k) => {
    n++;
    return `${head}grudge_${k}`;
  });
  return { value: v, n };
}

// ---------- 通用:改对象的键名(保持原位置) ----------
// pick(key) 返回新键名或 null(不改)
export function renameKeys(obj, pick, stats, statKey, conflicts) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const keys = Object.keys(obj);
  if (!keys.some((k) => pick(k))) return obj;
  const out = {};
  for (const k of keys) {
    const nk = pick(k);
    if (!nk) {
      if (Object.prototype.hasOwnProperty.call(out, k)) continue; // 已被同名新键占位(冲突时保留新键)
      out[k] = obj[k];
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(obj, nk)) {
      // 新旧两个键同时在:保留新键的值,旧键丢掉,记冲突
      conflicts?.push(`${statKey}: ${k} 与 ${nk} 同时存在,保留 ${nk}`);
      continue;
    }
    out[nk] = obj[k];
    if (stats) stats[statKey] = (stats[statKey] || 0) + 1;
  }
  return out;
}

const pickBrandUnderscore = (k) => (/^(_?)anima_/i.test(k) && isBrandAt(k, k.search(/anima/i)) ? replaceBrand(k) : null);
export const pickAnyBrand = (k) => (hasBrand(k) ? replaceBrand(k) : null);

// ---------- 聊天 ----------
// 聊天文件第一行 {chat_metadata:{…}, user_name, character_name, …}
export function migrateChatHeader(head, stats, conflicts) {
  if (!head || typeof head !== "object") return head;
  let out = head;
  if (head.chat_metadata && typeof head.chat_metadata === "object") {
    const meta = renameKeys(head.chat_metadata, pickBrandUnderscore, stats, "聊天元数据键", conflicts);
    if (meta !== head.chat_metadata) out = { ...out, chat_metadata: meta };
  }
  // 极旧格式:元数据平铺在第一行
  const flat = renameKeys(out, (k) => (k === "chat_metadata" ? null : pickBrandUnderscore(k)), stats, "聊天元数据键", conflicts);
  return flat;
}

// 深度替换对象里所有字符串中的记恶宏(不改键)
export function deepMacros(o, stats, statKey) {
  if (typeof o === "string") {
    const r = migrateMacros(o);
    if (r.n && stats) stats[statKey] = (stats[statKey] || 0) + r.n;
    return r.value;
  }
  if (Array.isArray(o)) {
    let changed = false;
    const arr = o.map((v) => {
      const nv = deepMacros(v, stats, statKey);
      if (nv !== v) changed = true;
      return nv;
    });
    return changed ? arr : o;
  }
  if (o && typeof o === "object") {
    let changed = false;
    const out = {};
    for (const k of Object.keys(o)) {
      const nv = deepMacros(o[k], stats, statKey);
      if (nv !== o[k]) changed = true;
      out[k] = nv;
    }
    return changed ? out : o;
  }
  return o;
}

// 楼层消息:变量(每个 swipe 一份)里的 anima_* 键、消息顶层/extra 里的 _anima_* 键、所有字符串里的宏
export function migrateMessage(msg, stats, conflicts) {
  if (!msg || typeof msg !== "object") return msg;
  let m = renameKeys(msg, pickBrandUnderscore, stats, "楼层顶层键", conflicts);
  if (Array.isArray(m.variables)) {
    let changed = false;
    const vars = m.variables.map((v) => {
      const nv = renameKeys(v, pickBrandUnderscore, stats, "楼层变量键", conflicts);
      if (nv !== v) changed = true;
      return nv;
    });
    if (changed) m = { ...m, variables: vars };
  } else if (m.variables && typeof m.variables === "object") {
    const nv = renameKeys(m.variables, pickBrandUnderscore, stats, "楼层变量键", conflicts);
    if (nv !== m.variables) m = { ...m, variables: nv };
  }
  if (m.extra && typeof m.extra === "object") {
    const ne = renameKeys(m.extra, pickBrandUnderscore, stats, "楼层 extra 键", conflicts);
    if (ne !== m.extra) m = { ...m, extra: ne };
  }
  if (Array.isArray(m.swipe_info)) {
    let changed = false;
    const si = m.swipe_info.map((s) => {
      if (!s || typeof s !== "object" || !s.extra || typeof s.extra !== "object") return s;
      const ne = renameKeys(s.extra, pickBrandUnderscore, stats, "楼层 extra 键", conflicts);
      if (ne === s.extra) return s;
      changed = true;
      return { ...s, extra: ne };
    });
    if (changed) m = { ...m, swipe_info: si };
  }
  return deepMacros(m, stats, "正文里的宏");
}

// ---------- 世界书 ----------
export function migrateWorldEntry(e, stats) {
  if (!e || typeof e !== "object") return e;
  let out = e;
  const ex = e.extra;
  if (ex && typeof ex === "object" && typeof ex.createdBy === "string" && hasBrand(ex.createdBy)) {
    out = { ...out, extra: { ...ex, createdBy: replaceBrand(ex.createdBy) } };
    stats["世界书条目 createdBy"] = (stats["世界书条目 createdBy"] || 0) + 1;
  }
  // 条目名(comment):[ANIMA_Memory_Graph]、ANIMA_Volume_3、[anima_status] 这类只由记恶建的名字
  if (typeof out.comment === "string" && /^\[?anima_/i.test(out.comment.trim())) {
    out = { ...out, comment: replaceBrand(out.comment) };
    stats["世界书条目名"] = (stats["世界书条目名"] || 0) + 1;
  }
  // 关键词(记恶建的容器条目可能用条目名当关键词)
  for (const f of ["key", "keysecondary"]) {
    if (Array.isArray(out[f]) && out[f].some((k) => typeof k === "string" && /^\[?anima_/i.test(k.trim()))) {
      out = { ...out, [f]: out[f].map((k) => (typeof k === "string" && /^\[?anima_/i.test(k.trim()) ? replaceBrand(k) : k)) };
      stats["世界书关键词"] = (stats["世界书关键词"] || 0) + 1;
    }
  }
  // 其余字符串(内容、批次锚点里抄的正文)里的宏
  return deepMacros(out, stats, "世界书里的宏");
}

export function migrateWorld(w, stats) {
  if (!w || typeof w !== "object" || !w.entries || typeof w.entries !== "object") return w;
  let changed = false;
  const entries = Array.isArray(w.entries) ? [] : {};
  for (const k of Object.keys(w.entries)) {
    const ne = migrateWorldEntry(w.entries[k], stats);
    if (ne !== w.entries[k]) changed = true;
    entries[k] = ne;
  }
  return changed ? { ...w, entries } : w;
}

// ---------- 角色卡(PNG 里的 chara/ccv3 JSON) ----------
// 记恶写在卡上的扩展字段:data.extensions.anima_*;字段值里(记恶自己的配置)键名、模板里的 class、宏一并换
export function deepBrandOwned(o, stats, statKey) {
  // 记恶自有配置:键名与字符串里的品牌字样全换
  if (typeof o === "string") {
    if (!hasBrand(o)) return o;
    stats[statKey] = (stats[statKey] || 0) + 1;
    return replaceBrand(o);
  }
  if (Array.isArray(o)) {
    let changed = false;
    const arr = o.map((v) => {
      const nv = deepBrandOwned(v, stats, statKey);
      if (nv !== v) changed = true;
      return nv;
    });
    return changed ? arr : o;
  }
  if (o && typeof o === "object") {
    let changed = false;
    const out = {};
    for (const k of Object.keys(o)) {
      const nk = hasBrand(k) ? replaceBrand(k) : k;
      if (nk !== k) {
        changed = true;
        stats[statKey] = (stats[statKey] || 0) + 1;
      }
      const nv = deepBrandOwned(o[k], stats, statKey);
      if (nv !== o[k]) changed = true;
      out[nk] = nv;
    }
    return changed ? out : o;
  }
  return o;
}

export function migrateCardJson(card, stats, conflicts) {
  if (!card || typeof card !== "object") return card;
  let out = card;
  const fix = (holder, path) => {
    const ext = holder?.extensions;
    if (!ext || typeof ext !== "object") return holder;
    let changed = false;
    const ne = {};
    for (const k of Object.keys(ext)) {
      if (pickBrandUnderscore(k)) {
        const nk = replaceBrand(k);
        if (Object.prototype.hasOwnProperty.call(ext, nk)) {
          conflicts?.push(`${path}.extensions: ${k} 与 ${nk} 同时存在,保留 ${nk}`);
          changed = true;
          continue;
        }
        ne[nk] = deepBrandOwned(ext[k], stats, "角色卡记恶配置内的字样");
        stats["角色卡扩展字段"] = (stats["角色卡扩展字段"] || 0) + 1;
        changed = true;
      } else if (!Object.prototype.hasOwnProperty.call(ne, k)) {
        ne[k] = ext[k];
      }
    }
    return changed ? { ...holder, extensions: ne } : holder;
  };
  if (out.data && typeof out.data === "object") {
    const nd = fix(out.data, "data");
    if (nd !== out.data) out = { ...out, data: nd };
  }
  // 少数卡在顶层也有 extensions
  if (out.extensions) out = fix(out, "top");
  return out;
}

// ---------- 酒馆 settings.json ----------
// opts.renamePresetPromptName: 把提示词条目名 "Anima 状态" 改成 "记恶状态"(需他点头)
export function migrateSettings(st, stats, conflicts, opts = {}) {
  if (!st || typeof st !== "object") return st;
  let out = st;
  const es = st.extension_settings;
  if (es && typeof es === "object") {
    let nes = es;
    // 1) 记恶设置键整块改名,块内键名与字符串里的品牌字样全换(都是记恶自己的配置)
    //    新旧两块同时在:说明新版插件已经在没迁移的设置上跑过(建了一份缺省),默认停下来不动,
    //    要 opts.settingsConflict = "old"(用旧块覆盖新块)或 "new"(保留新块、丢旧块)才继续
    for (const k of Object.keys(es)) {
      if (!(k === "anima_memory_system" || k === "anima_bm25_system" || k === "anima_rag")) continue;
      const nk = replaceBrand(k);
      const both = Object.prototype.hasOwnProperty.call(nes, nk);
      if (both && opts.settingsConflict !== "old" && opts.settingsConflict !== "new") {
        conflicts.push(`!致命 extension_settings.${k} 与 ${nk} 同时存在;要用旧的覆盖新的加 --settings-conflict old,要保留新的加 --settings-conflict new`);
        continue;
      }
      const rebuilt = {};
      for (const kk of Object.keys(nes)) {
        if (kk === k) {
          if (both && opts.settingsConflict === "new") continue; // 保留新块,丢旧块
          rebuilt[nk] = deepBrandOwned(nes[k], stats, "记恶设置内的字样");
        } else if (kk === nk && both && opts.settingsConflict === "old") {
          continue; // 旧块覆盖新块:新块位置让出来
        } else {
          rebuilt[kk] = nes[kk];
        }
      }
      if (both) conflicts.push(`extension_settings.${k} 与 ${nk} 同时存在,按 --settings-conflict ${opts.settingsConflict} 处理`);
      nes = rebuilt;
      stats["扩展设置键"] = (stats["扩展设置键"] || 0) + 1;
    }
    // 2) 正则脚本:记恶建的"状态宏隐藏"正则(findRegex 里写着宏名)
    if (Array.isArray(nes.regex)) {
      let changed = false;
      const rx = nes.regex.map((r) => {
        if (!r || typeof r !== "object") return r;
        let nr = r;
        // 品牌化之前的旧脚本名(插件以前启动时自己改名,插件里那段旧名迁移删掉后由这里兜底)
        if (nr.scriptName === "Anima Status Hider") nr = { ...nr, scriptName: "记恶状态宏隐藏" };
        // 认法:正则文本里出现"{{ANIMA_"(含转义写法 \{\{ANIMA_)——只有记恶的状态宏会这样写
        for (const f of ["findRegex", "replaceString", "scriptName"]) {
          if (typeof nr[f] === "string" && /(\{\{|\\\{\\\{)\s*ANIMA_/.test(nr[f])) {
            nr = { ...nr, [f]: nr[f].replace(/((?:\{\{|\\\{\\\{)\s*)ANIMA_/g, "$1GRUDGE_") };
          }
        }
        if (nr !== r) {
          changed = true;
          stats["正则脚本"] = (stats["正则脚本"] || 0) + 1;
        }
        return nr;
      });
      if (changed) nes = { ...nes, regex: rx };
    }
    // 3) 菜单整理插件(menu_cleaner3)记的魔杖菜单按钮顺序:按钮 id 改了,顺序键跟着改
    const mc = nes.menu_cleaner3;
    if (mc && typeof mc === "object") {
      let nmc = mc;
      for (const part of ["order", "nativeOrder", "hidden", "visibility"]) {
        const sec = nmc[part];
        if (!sec || typeof sec !== "object") continue;
        let nsec = sec;
        for (const menu of Object.keys(sec)) {
          const m = sec[menu];
          if (m && typeof m === "object" && !Array.isArray(m)) {
            const nm = renameKeys(m, (k) => (/^#?anima-/i.test(k) ? replaceBrand(k) : null), stats, "菜单顺序键", conflicts);
            if (nm !== m) nsec = { ...nsec, [menu]: nm };
          } else if (Array.isArray(m) && m.some((x) => typeof x === "string" && /^#?anima-/i.test(x))) {
            nsec = { ...nsec, [menu]: m.map((x) => (typeof x === "string" && /^#?anima-/i.test(x) ? replaceBrand(x) : x)) };
            stats["菜单顺序键"] = (stats["菜单顺序键"] || 0) + 1;
          }
        }
        if (nsec !== sec) nmc = { ...nmc, [part]: nsec };
      }
      if (nmc !== mc) nes = { ...nes, menu_cleaner3: nmc };
    }
    if (nes !== es) out = { ...out, extension_settings: nes };
  }
  // 4) 当前预设副本(oai_settings.prompts)里的宏与条目名
  if (st.oai_settings && Array.isArray(st.oai_settings.prompts)) {
    const np = migratePromptList(st.oai_settings.prompts, stats, opts);
    if (np !== st.oai_settings.prompts) out = { ...out, oai_settings: { ...st.oai_settings, prompts: np } };
  }
  return out;
}

export function migratePromptList(prompts, stats, opts = {}) {
  let changed = false;
  const np = prompts.map((p) => {
    if (!p || typeof p !== "object") return p;
    let q = p;
    if (typeof q.content === "string") {
      const r = migrateMacros(q.content);
      if (r.n) {
        q = { ...q, content: r.value };
        stats["预设条目里的宏"] = (stats["预设条目里的宏"] || 0) + r.n;
      }
    }
    if (opts.renamePresetPromptName && typeof q.name === "string" && /^Anima 状态$/.test(q.name.trim())) {
      q = { ...q, name: "记恶状态" };
      stats["预设条目名"] = (stats["预设条目名"] || 0) + 1;
    }
    if (q !== p) changed = true;
    return q;
  });
  return changed ? np : prompts;
}

export function migratePreset(preset, stats, opts = {}) {
  if (!preset || typeof preset !== "object" || !Array.isArray(preset.prompts)) return preset;
  const np = migratePromptList(preset.prompts, stats, opts);
  return np === preset.prompts ? preset : { ...preset, prompts: np };
}

// ---------- 余项扫描:迁移后还剩哪些品牌字样(带路径),用来核对"迁干净了没" ----------
export function findBrand(o, path = "", out = [], limit = 200) {
  if (out.length >= limit) return out;
  if (typeof o === "string") {
    if (hasBrand(o)) {
      const re = /anima/gi;
      let m;
      while ((m = re.exec(o))) {
        if (isBrandAt(o, m.index)) {
          out.push({ path, sample: o.slice(Math.max(0, m.index - 30), m.index + 40).replace(/\n/g, "\\n") });
          break;
        }
      }
    }
    return out;
  }
  if (Array.isArray(o)) {
    o.forEach((v, i) => findBrand(v, `${path}[${i}]`, out, limit));
    return out;
  }
  if (o && typeof o === "object") {
    for (const k of Object.keys(o)) {
      if (hasBrand(k)) out.push({ path: `${path}.${k}`, sample: `(键名) ${k}` });
      findBrand(o[k], `${path}.${k}`, out, limit);
    }
  }
  return out;
}
