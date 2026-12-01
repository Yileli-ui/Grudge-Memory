import { getStatusSettings } from "./status_logic.js";
import { getContext } from "./status_logic.js";
import { createRenderContext, getContextData, reportIncident } from "./utils.js";

// 依赖缺失时放行不校验,每个会话只上报一次
let zodDepsMissingReported = false;

// 抛出的 Error 上挂 zodIssues = [{path, message, code}],供落盘处逐路径回退;message 文案不变。
// 脚本语法错、脚本没返回 schema 这类非 Zod 错误不挂(视为无法定位)。
function attachZodIssues(error, issues) {
  error.zodIssues = issues.map((i) => ({
    path: Array.isArray(i?.path) ? [...i.path] : [],
    message: String(i?.message ?? ""),
    code: i?.code ?? "custom",
  }));
  return error;
}

/**
 * 核心校验函数
 * opts.config:给出时用它代替 getStatusSettings().zod_settings(v7 runner 调用前取好本卡配置);
 * v6 调用不传,行为不变
 */
export function validateStatusData(newData, oldData, opts = {}) {
  // 1. 获取全局库 (延迟获取，防止加载顺序问题)
  const z = window.z;
  const _ = window._;

  if (!z || !_) {
    console.error("[记恶] 依赖库缺失 (Zod 或 Lodash 未加载)");
    if (!zodDepsMissingReported) {
      zodDepsMissingReported = true;
      reportIncident("status_zod", "依赖缺失,已跳过校验", "", {
        channel: "status",
        has_zod: !!z,
        has_lodash: !!_,
      });
    }
    return newData;
  }

  const zodConfig =
    opts?.config && typeof opts.config === "object"
      ? opts.config
      : getStatusSettings().zod_settings || {};

  // 如果没配置任何规则，直接放行
  if (!zodConfig.mode) return newData;

  console.log(`[记恶 Zod] 开始校验... 模式: ${zodConfig.mode}`);

  try {
    // ===============================================
    // 模式分流：严格互斥
    // ===============================================
    if (zodConfig.mode === "ui") {
      return validateWithUI(newData, oldData, zodConfig.rules || [], z, _);
    } else if (zodConfig.mode === "script") {
      return validateWithScript(
        newData,
        oldData,
        zodConfig.script_content,
        z,
        _,
      );
    }
  } catch (error) {
    // 错误处理 (兼容 issues/errors 写法)
    if (error instanceof z.ZodError) {
      const issues = error.issues || error.errors || [];
      if (Array.isArray(issues) && issues.length > 0) {
        const errorMsg = issues
          .map((e) => `${e.path.join(".")}: ${e.message}`)
          .join(" | ");
        throw attachZodIssues(new Error(`校验失败: ${errorMsg}`), issues);
      } else {
        throw new Error(`校验失败: ${error.message}`);
      }
    }
    throw error;
  }

  return newData;
}

/**
 * 模式 A: UI 配置校验 (实现了自动修正 + 宽容类型转换)
 */
function validateWithUI(newData, oldData, rules, z, _) {
  // result 是深拷贝的，但 contextResult 把 _user 挂上去了（引用指向 result 的子节点）
  const result = _.cloneDeep(newData);
  const contextResult = createRenderContext(result);
  const contextOld = createRenderContext(oldData);

  // 每条规则的报错都挂上该规则的路径:coerce 抛的 ZodError 路径为空,枚举报错是普通 Error,
  // 不挂就没法逐路径回退
  const applyRule = (rule) => {
    const path = rule.path;
    if (!path) return;

    let currentValue = _.get(contextResult, path);
    const previousValue = _.get(contextOld, path);

    if (currentValue === undefined || currentValue === null) return;

    // -----------------------
    // 类型 1: 数值 (Number)
    // -----------------------
    if (rule.type === "number") {
      // 🟢 修改 1: 使用 z.coerce.number() 允许字符串 "150" 自动转数字
      // 如果转换失败（例如 "abc"），parse 会抛出错误，正好被外层捕获
      let finalValue = z.coerce
        .number({ invalid_type_error: `${path} 必须是有效数字` })
        .parse(currentValue);

      // 更新宽容转换后的值 (防止后续逻辑还在处理字符串)
      if (finalValue !== currentValue) {
        // ✅ 写回 contextResult，这样 _user 和 Player 都会同步更新
        _.set(contextResult, path, finalValue);
        currentValue = finalValue;
      }

      // 1. Delta (变化幅度) 修正
      if (
        typeof previousValue === "number" &&
        rule.delta !== undefined &&
        rule.delta !== null &&
        rule.delta !== ""
      ) {
        const maxDelta = Number(rule.delta);
        const diff = finalValue - previousValue;

        if (Math.abs(diff) > maxDelta) {
          console.warn(
            `[记恶 Zod] ${path} 幅度修正: 原始变动 ${diff}, 限制 ${maxDelta}`,
          );
          const clampedDiff = diff > 0 ? maxDelta : -maxDelta;
          finalValue = previousValue + clampedDiff;
        }
      }

      // 2. Min/Max (边界) 修正
      const hasMin =
        rule.min !== undefined && rule.min !== null && rule.min !== "";
      const hasMax =
        rule.max !== undefined && rule.max !== null && rule.max !== "";

      if (hasMin || hasMax) {
        const minVal = hasMin ? Number(rule.min) : -Infinity;
        const maxVal = hasMax ? Number(rule.max) : Infinity;

        if (finalValue < minVal || finalValue > maxVal) {
          console.warn(
            `[记恶 Zod] ${path} 边界修正: 原始 ${finalValue}, 限制 [${minVal}, ${maxVal}]`,
          );
          finalValue = _.clamp(finalValue, minVal, maxVal);
        }
      }

      if (finalValue !== currentValue) {
        _.set(contextResult, path, finalValue);
      }
    }

    // -----------------------
    // 类型 2: 文本 (String)
    // -----------------------
    else if (rule.type === "string") {
      // 🟢 修改 2: 允许把数字 123 转成字符串 "123"
      const strVal = z.coerce.string().parse(currentValue);
      _.set(contextResult, path, strVal);

      // 枚举检查
      if (rule.enum) {
        const enumList = rule.enum
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter((s) => s);
        if (enumList.length > 0) {
          if (!enumList.includes(strVal)) {
            throw new Error(
              `${path} 的值 "${strVal}" 不在允许列表内: [${enumList.join(", ")}]`,
            );
          }
        }
      }
    }

    // -----------------------
    // 类型 3: 布尔 (Boolean)
    // -----------------------
    else if (rule.type === "boolean") {
      let boolVal = false;
      // 自定义转换逻辑：处理 "false" 字符串
      if (typeof currentValue === "string") {
        boolVal = currentValue.toLowerCase() !== "false" && currentValue !== "";
      } else {
        boolVal = Boolean(currentValue);
      }

      // 只有值不同的时候才写入，避免无意义操作
      if (boolVal !== currentValue) {
        _.set(contextResult, path, boolVal);
      }
    }
  };

  rules.forEach((rule) => {
    try {
      applyRule(rule);
    } catch (err) {
      const isZod = err instanceof z.ZodError;
      const first = isZod ? (err.issues || err.errors || [])[0] : null;
      const msg = first?.message || err?.message || String(err);
      throw attachZodIssues(
        new Error(isZod ? `校验失败: ${rule.path}: ${msg}` : msg),
        [{ path: String(rule.path).split("."), message: msg, code: first?.code || "custom" }],
      );
    }
  });

  return result;
}

/**
 * 模式 B: 脚本校验 (修复版：自动回写引用)
 */
function validateWithScript(newData, oldData, scriptContent, z, _) {
  if (!scriptContent || !scriptContent.trim()) return newData;

  const wrappedOld = createRenderContext(oldData);
  const wrappedNew = createRenderContext(newData);

  const utils = {
    val: (path, def) => _.get(wrappedOld, path, def),
    getVar: (name) => {
      if (window.TavernHelper && window.TavernHelper.getVariable) {
        return window.TavernHelper.getVariable(name);
      }
      return null;
    },
    autoNum: (path, opts) => createAutoNumberSchema(path, opts, wrappedOld, _),
  };

  const createSchema = new Function(
    "z",
    "_",
    "oldData",
    "utils",
    scriptContent,
  );
  const userSchema = createSchema(z, _, oldData, utils);

  if (!userSchema || typeof userSchema.parse !== "function") {
    throw new Error("自定义脚本必须返回一个有效的 Zod Schema");
  }

  // 1. 获取 Zod 处理后的结果 (此时 _user 可能是新的副本)
  const parsedResult = userSchema.parse(wrappedNew);

  // =======================================================
  // 🔥【关键修复】系统级自动回写 (Sync Back)
  // =======================================================
  // Zod 生成了新对象，打破了 _user 和 原名 之间的引用。
  // 我们需要手动把 parsedResult._user 的内容覆盖回 parsedResult[UserName]
  if (parsedResult && typeof parsedResult === "object") {
    const { userName } = getContextData();

    // 🔥 修复(2026-06):只有【真名存储】(原始数据里有 userName 角色键、且无
    // 字面 _user)时,_user 才是 createRenderContext 注入的别名,需回写真名 +
    // 删别名。【字面 _user 存储】(v2 schema)时 _user 本身就是真实数据根键,
    // 绝不能搬走或 delete —— 否则静默丢 user 数据。判据用原始 newData(进
    // wrap 之前),不用 parsedResult(混合污染时 parsedResult 两者都有,会误判)。
    const literalUserStorage = Object.prototype.hasOwnProperty.call(
      newData,
      "_user",
    );
    const userStoredByRealName =
      !literalUserStorage &&
      userName &&
      Object.prototype.hasOwnProperty.call(parsedResult, userName);
    if (userStoredByRealName) {
      if (parsedResult._user) parsedResult[userName] = parsedResult._user;
      delete parsedResult._user; // 删别名(真名里已保留)
    }
    // 字面 _user:不动,保留为真实根键

    // _char 始终是兼容别名槽(我们 schema 无 _char 顶层),只在它确实是空别名时清理
    const charStoredByRealName =
      Object.prototype.hasOwnProperty.call(parsedResult, "_char") &&
      (!parsedResult._char ||
        Object.keys(parsedResult._char).length === 0);
    if (charStoredByRealName) delete parsedResult._char;
  }

  return parsedResult;
}

/**
 * 辅助函数: 自动数值构建器
 * 实现了: 字符串转数字("+10") + Delta限制 + Range限制
 */
export function createAutoNumberSchema(path, options, oldData, _) {
  const rawOld = _.get(oldData, path);
  // 确保旧值安全，默认为 0
  const safeOldValue =
    typeof rawOld === "number" && !isNaN(rawOld)
      ? rawOld
      : options.fallback || 0;

  // 1. 预处理 (Preprocess): 处理字符串和相对值
  const preprocessor = (val) => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      // 处理 "+50", "-20"
      if (trimmed.startsWith("+") || trimmed.startsWith("-")) {
        const delta = Number(trimmed);
        return isNaN(delta) ? val : safeOldValue + delta;
      }
      // 处理 "100"
      const parsed = Number(trimmed);
      return isNaN(parsed) ? val : parsed;
    }
    return val;
  };

  // 2. 转换与修补 (Transform)
  const transformer = (val) => {
    let finalVal = val;
    const { min, max, maxDelta } = options || {};
    const priority = options.priority || "delta"; // 默认优先限制幅度

    if (priority === "delta") {
      // 先限制变化幅度
      if (maxDelta !== undefined) {
        const diff = finalVal - safeOldValue;
        if (Math.abs(diff) > maxDelta) {
          const clampedDiff = diff > 0 ? maxDelta : -maxDelta;
          finalVal = safeOldValue + clampedDiff;
        }
      }
      // 再限制绝对边界
      if (min !== undefined) finalVal = Math.max(finalVal, min);
      if (max !== undefined) finalVal = Math.min(finalVal, max);
    } else {
      // 先限制绝对边界 (Range优先)
      if (min !== undefined) finalVal = Math.max(finalVal, min);
      if (max !== undefined) finalVal = Math.min(finalVal, max);
      // 再限制变化幅度
      if (maxDelta !== undefined) {
        const diff = finalVal - safeOldValue;
        if (Math.abs(diff) > maxDelta) {
          const clampedDiff = diff > 0 ? maxDelta : -maxDelta;
          finalVal = safeOldValue + clampedDiff;
        }
      }
    }
    return finalVal;
  };

  return window.z.preprocess(
    preprocessor,
    window.z.number().transform(transformer),
  );
}
