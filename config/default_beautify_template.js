// 文件路径: Grudge-Memory/config/default_beautify_template.js
// 适配 status prompts schema(v7:数值/观念字段已整组删除,故无 numOf/levelOf 进度条;
// 当前展示:世界全字段 / 基本设定 / 在场追踪 / 债务事件 / 角色档案 / 衣柜 / 服饰tag 等)
export const SCHEMA_VERSION = 3;
export const defaultBeautifyTemplate = {
  template: `<details open class="vf-grudge">
<summary>📊 状态 · {{世界.时间}} · 氛围 <span class="vf-vibe vibe-{{世界.氛围标签}}">{{世界.氛围标签}}</span></summary>
<style>
.vf-grudge { font-family: 'Inter','Microsoft YaHei',sans-serif; margin: 10px 0; font-size: 13px; line-height: 1.55; }
.vf-grudge > summary { font-weight: 700; padding: 10px 14px; background: linear-gradient(180deg,#1e2230,#161823); color: #e6e8ef; border-radius: 8px; cursor: pointer; border: 1px solid rgba(255,255,255,0.07); list-style: none; }
.vf-grudge > summary::-webkit-details-marker { display: none; }
.vf-vibe { display: inline-block; padding: 2px 11px; margin-left: 10px; font-size: 0.85em; font-weight: 700; letter-spacing: 1.5px; border-radius: 12px; color: #fff; }
.vf-vibe.vibe-Daily     { background: linear-gradient(135deg,#64748b,#475569); }
.vf-vibe.vibe-Event     { background: linear-gradient(135deg,#ef4444,#b91c1c); box-shadow: 0 0 12px rgba(239,68,68,0.3); }
.vf-vibe.vibe-Mechanism { background: linear-gradient(135deg,#3b82f6,#1d4ed8); }
.vf-vibe.vibe-Rule      { background: linear-gradient(135deg,#f59e0b,#b45309); }
.vf-vibe.vibe-Sexual    { background: linear-gradient(135deg,#ec4899,#a21caf); box-shadow: 0 0 14px rgba(236,72,153,0.35); }

.vf-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 11px; margin-top: 11px; }
.vf-card { background: #14161f; border: 1px solid rgba(255,255,255,0.07); border-left: 3px solid rgb(var(--accent, 139,92,246)); border-radius: 10px; padding: 13px 14px; color: #d8dae4; transition: border-color 0.15s, box-shadow 0.15s; }
.vf-card:hover { box-shadow: 0 0 0 1px rgba(var(--accent, 139,92,246), 0.35); }
.vf-card h3 { margin: 0 0 9px; font-size: 14.5px; font-weight: 600; color: #e6e8ef; display: flex; align-items: center; gap: 7px; border-bottom: 1px solid rgba(255,255,255,0.05); padding-bottom: 7px; }
.vf-card h3 .icon { color: rgb(var(--accent, 139,92,246)); font-size: 1.1em; }
.vf-card h3 .vf-presence { margin-left: auto; font-size: 11px; font-weight: 500; padding: 2px 7px; border-radius: 10px; }
.vf-card h3 .vf-presence.on  { background: rgba(34,197,94,0.18); color: #86efac; border: 1px solid rgba(34,197,94,0.4); }
.vf-card h3 .vf-presence.off { background: rgba(148,163,184,0.18); color: #cbd5e1; border: 1px solid rgba(148,163,184,0.4); }
.vf-card .row { margin: 4px 0; font-size: 12.5px; }
.vf-card .row strong { color: rgb(var(--accent, 139,92,246)); font-weight: 500; margin-right: 5px; opacity: 0.9; }
.vf-card details { margin: 7px 0; background: rgba(255,255,255,0.025); border-radius: 6px; padding: 5px 10px; }
.vf-card details > summary { cursor: pointer; color: #94a3b8; font-size: 12px; font-weight: 500; list-style: none; }
.vf-card details > summary::-webkit-details-marker { display: none; }
.vf-card details > summary::before { content: '▸'; display: inline-block; margin-right: 6px; transition: transform 0.15s; color: rgba(var(--accent, 139,92,246), 0.7); }
.vf-card details[open] > summary::before { transform: rotate(90deg); }
.vf-card details > summary:hover { color: #c9ccd8; }
.vf-card details > *:not(summary) { margin-top: 6px; padding-left: 4px; }

.vf-baseinfo { background: linear-gradient(135deg, rgba(250,204,21,0.10), rgba(250,204,21,0.02)); border-left: 2px solid #fbbf24; padding: 6px 10px; border-radius: 5px; margin-bottom: 7px; font-size: 12px; color: #fde68a; }
.vf-baseinfo::before { content: '🎴 '; }

.vf-card.world { --accent: 6,182,212; }
.vf-card.user  { --accent: 250,204,21; }
.vf-card.female[data-idx="0"] { --accent: 244,114,182; }
.vf-card.female[data-idx="1"] { --accent: 236,72,153; }
.vf-card.female[data-idx="2"] { --accent: 217,70,239; }
.vf-card.female[data-idx="3"] { --accent: 168,85,247; }
.vf-card.female[data-idx="4"] { --accent: 139,92,246; }
.vf-card.female[data-idx="5"] { --accent: 99,102,241; }
.vf-card.female[data-idx="6"] { --accent: 192,38,211; }
.vf-card.female[data-idx="7"] { --accent: 219,39,119; }
.vf-card.male[data-idx="0"]   { --accent: 56,189,248; }
.vf-card.male[data-idx="1"]   { --accent: 59,130,246; }
.vf-card.male[data-idx="2"]   { --accent: 14,165,233; }
.vf-card.male[data-idx="3"]   { --accent: 20,184,166; }
.vf-card.male[data-idx="4"]   { --accent: 100,116,139; }

.vf-debt-list { list-style: none; padding-left: 0; margin: 4px 0 0; }
.vf-debt-list li { padding: 4px 6px; margin: 3px 0; background: rgba(249,115,22,0.10); border-left: 2px solid #f97316; border-radius: 4px; font-size: 11.5px; color: #fed7aa; }
.vf-debt-list li .meta { display: block; color: #94a3b8; font-size: 10.5px; margin-top: 2px; }

.vf-arc { display: flex; flex-direction: column; gap: 7px; padding: 3px 0; }
.vf-arc-stage { background: linear-gradient(135deg, rgba(167,139,250,0.18), rgba(99,102,241,0.06)); padding: 7px 11px; border-radius: 7px; border-left: 3px solid #a78bfa; }
.vf-arc-stage .l { font-size: 9.5px; color: #a78bfa; text-transform: uppercase; letter-spacing: 1.3px; font-weight: 700; }
.vf-arc-stage .c { color: #e6e8ef; font-size: 12.5px; margin-top: 3px; }
.vf-arc-shift { color: #c9ccd8; font-size: 12px; padding-left: 8px; border-left: 2px solid #475569; padding-top: 2px; padding-bottom: 2px; }
.vf-arc-shift .l { color: #fbbf24; font-weight: 600; font-size: 10.5px; text-transform: uppercase; letter-spacing: 1px; }
.vf-arc-defense { display: flex; flex-wrap: wrap; gap: 4px; padding: 2px 0; }
.vf-arc-defense .badge { background: rgba(239,68,68,0.18); border: 1px solid rgba(239,68,68,0.45); color: #fecaca; padding: 2px 9px; border-radius: 11px; font-size: 11px; font-weight: 600; }
.vf-arc-unfinished { list-style: none; padding-left: 0; margin: 4px 0 0; counter-reset: uf; }
.vf-arc-unfinished li { counter-increment: uf; padding: 4px 0 4px 24px; position: relative; color: #d8dae4; font-size: 12px; line-height: 1.5; }
.vf-arc-unfinished li::before { content: counter(uf); position: absolute; left: 0; top: 5px; width: 17px; height: 17px; background: rgba(239,68,68,0.22); color: #f87171; border-radius: 50%; text-align: center; line-height: 17px; font-size: 10px; font-weight: 700; }

.vf-events { display: flex; flex-direction: column; gap: 7px; padding: 3px 0; }
.vf-evt { padding: 7px 10px; background: rgba(56,189,248,0.10); border-left: 3px solid #38bdf8; border-radius: 6px; }
.vf-evt .vf-evt-head { display: flex; justify-content: space-between; align-items: center; }
.vf-evt .vf-evt-title { color: #e0f2fe; font-weight: 600; font-size: 12.5px; }
.vf-evt .vf-evt-status { font-size: 10.5px; padding: 2px 7px; border-radius: 9px; background: rgba(56,189,248,0.25); color: #bae6fd; }
.vf-evt .vf-evt-meta { color: #94a3b8; font-size: 10.5px; margin-top: 3px; }
.vf-evt .vf-evt-next { color: #cbd5e1; font-size: 11.5px; margin-top: 4px; font-style: italic; }
.vf-evt.vf-evt-done { background: rgba(100,116,139,0.10); border-left-color: #64748b; opacity: 0.85; }
.vf-evt.vf-evt-done .vf-evt-title { color: #cbd5e1; }
.vf-card.sheets { border-left: 3px solid #a78bfa; }
.vf-sheet { margin: 6px 0; padding: 6px 9px; background: rgba(167,139,250,0.08); border-radius: 6px; }
.vf-sheet summary { cursor: pointer; color: #ddd6fe; font-weight: 600; font-size: 12.5px; }
.vf-dna { margin-top: 5px; padding: 6px 8px; background: rgba(0,0,0,0.30); border-radius: 5px; font-family: Consolas, monospace; font-size: 10.5px; color: #a5f3fc; word-break: break-all; line-height: 1.5; }
.vf-setting-list { list-style: none; padding-left: 0; margin: 4px 0 0; }
.vf-setting-list li { padding: 3px 0 3px 16px; position: relative; color: #d8dae4; font-size: 12px; line-height: 1.5; }
.vf-setting-list li::before { content: '▪'; position: absolute; left: 2px; color: #06b6d4; }

.vf-empty { color: #5f6478; font-style: italic; font-size: 11.5px; padding: 4px 0; }
</style>

<div class="vf-grid">

  <div class="vf-card world">
    <h3><span class="icon">🌍</span> 世界</h3>
    <div class="row"><strong>⏰ 时间</strong>{{#if 世界.时间}}{{世界.时间}}{{else}}<span class="vf-empty">暂无</span>{{/if}}</div>
    <div class="row"><strong>📌 地点</strong>{{#if 世界.当前地点}}{{世界.当前地点}}{{else}}<span class="vf-empty">暂无</span>{{/if}}</div>
    <div class="row"><strong>🌤 天气</strong>{{#if 世界.天气}}{{世界.天气}}{{else}}<span class="vf-empty">暂无</span>{{/if}}</div>
    <div class="row"><strong>📰 社会</strong>{{#if 世界.社会事件}}{{世界.社会事件}}{{else}}<span class="vf-empty">暂无</span>{{/if}}</div>
    <div class="row"><strong>📡 媒体</strong>{{#if 世界.媒体焦点}}{{世界.媒体焦点}}{{else}}<span class="vf-empty">暂无</span>{{/if}}</div>
    <details open><summary>🌐 环境设定</summary>
      {{#if 世界.环境设定}}<ul class="vf-setting-list">{{#each 世界.环境设定}}<li>{{this}}</li>{{/each}}</ul>{{else}}<div class="vf-empty">暂无</div>{{/if}}
    </details>
    <details open><summary>📐 规则设定</summary>
      {{#if 世界.规则设定}}<ul class="vf-setting-list">{{#each 世界.规则设定}}<li>{{this}}</li>{{/each}}</ul>{{else}}<div class="vf-empty">暂无</div>{{/if}}
    </details>
    <details><summary>⚔️ 力量动态</summary><div>{{#if 世界.力量动态}}{{世界.力量动态}}{{else}}<span class="vf-empty">暂无</span>{{/if}}</div></details>
    <details><summary>📖 世界百科</summary><div>{{#if 世界.百科}}{{世界.百科}}{{else}}<span class="vf-empty">暂无</span>{{/if}}</div></details>
  </div>

  <div class="vf-card user">
    <h3><span class="icon">👤</span> {{user}}</h3>
    {{#if _user.信息}}<div class="row"><strong>📋</strong>{{_user.信息}}</div>{{else}}<div class="vf-empty">(未记录信息)</div>{{/if}}
    {{#if _user.持有金钱}}<div class="row"><strong>💰</strong>{{_user.持有金钱}}</div>{{/if}}
    {{#if _user.持有物品}}<div class="row"><strong>🎒</strong>{{_user.持有物品}}</div>{{/if}}
  </div>

  {{#if 角色档案}}
  <div class="vf-card sheets">
    <h3><span class="icon">🧬</span> 角色档案</h3>
    {{#each 角色档案}}
    <details class="vf-sheet"><summary>{{@key}}</summary>
      {{#if this.基调}}<div class="row"><strong>🎨 基调</strong>{{this.基调}}</div>{{/if}}
      {{#if this.记忆点}}<div class="row"><strong>✨ 记忆点</strong>{{this.记忆点}}</div>{{/if}}
      {{#if this.DNA}}<div class="vf-dna">{{this.DNA}}</div>{{/if}}
    </details>
    {{/each}}
  </div>
  {{/if}}

  {{#each 女性角色}}
  <div class="vf-card female" data-idx="{{@index}}">
    <h3>
      <span class="icon">♀</span> {{@key}}
      {{#if this.在场追踪.状态==离场}}<span class="vf-presence off">离场 · {{this.在场追踪.离场时长}}</span>{{/if}}
      {{#if this.在场追踪.状态==在场}}<span class="vf-presence on">在场</span>{{/if}}
    </h3>

    {{#if this.基本设定}}<div class="vf-baseinfo">{{this.基本设定}}</div>{{/if}}

    {{#if this.位置与活动}}<div class="row"><strong>📍</strong>{{this.位置与活动}}</div>{{/if}}
    {{#if this.身体状态}}<div class="row"><strong>💗 身体</strong>{{this.身体状态}}</div>{{/if}}
    {{#if this.穿着}}<div class="row"><strong>👗</strong>{{this.穿着}}</div>{{/if}}
    {{#if this.衣柜}}<details><summary>🧥 衣柜</summary><div>{{this.衣柜}}</div></details>{{/if}}
    {{#if this.服饰tag}}<div class="vf-dna">👗 {{this.服饰tag}}</div>{{/if}}
    {{#if this.妆容}}<div class="row"><strong>💄</strong>{{this.妆容}}</div>{{/if}}

    {{#if this.债务}}<details><summary>📜 债务 / 人情账</summary>
      <ul class="vf-debt-list">
        {{#each this.债务}}
        <li>
          {{this.内容}}
          <span class="meta">📅 {{this.发生时间}} · 🧭 {{this.方向}} · 🏷 {{this.性质}}</span>
        </li>
        {{/each}}
      </ul>
    </details>{{/if}}

    {{#if this.认知}}<details><summary>🔍 认知</summary><div>{{this.认知}}</div></details>{{/if}}
    {{#if this.人情债}}<details><summary>⚖️ 人情债</summary><div>{{this.人情债}}</div></details>{{/if}}
    {{#if this.物品表}}<details><summary>💎 物品表</summary><div>{{this.物品表}}</div></details>{{/if}}
    {{#if this.NSFW癖好}}<details><summary>🔞 癖好</summary><div>{{this.NSFW癖好}}</div></details>{{/if}}
    {{#if this.NSFW经历}}<details><summary>🔞 经历</summary><div>{{this.NSFW经历}}</div></details>{{/if}}
  </div>
  {{/each}}

  {{#each 男性角色}}
  <div class="vf-card male" data-idx="{{@index}}">
    <h3>
      <span class="icon">♂</span> {{@key}}
      {{#if this.在场追踪.状态==离场}}<span class="vf-presence off">离场 · {{this.在场追踪.离场时长}}</span>{{/if}}
      {{#if this.在场追踪.状态==在场}}<span class="vf-presence on">在场</span>{{/if}}
    </h3>

    {{#if this.基本设定}}<div class="vf-baseinfo">{{this.基本设定}}</div>{{/if}}

    {{#if this.位置与活动}}<div class="row"><strong>📍</strong>{{this.位置与活动}}</div>{{/if}}
    {{#if this.身体状态}}<div class="row"><strong>💪 身体</strong>{{this.身体状态}}</div>{{/if}}
    {{#if this.穿着}}<div class="row"><strong>👔</strong>{{this.穿着}}</div>{{/if}}
    {{#if this.衣柜}}<details><summary>🧥 衣柜</summary><div>{{this.衣柜}}</div></details>{{/if}}
    {{#if this.物品表}}<details><summary>💎 物品表</summary><div>{{this.物品表}}</div></details>{{/if}}

    {{#if this.债务}}<details><summary>📜 债务 / 人情账</summary>
      <ul class="vf-debt-list">
        {{#each this.债务}}
        <li>
          {{this.内容}}
          <span class="meta">📅 {{this.发生时间}} · 🧭 {{this.方向}} · 🏷 {{this.性质}}</span>
        </li>
        {{/each}}
      </ul>
    </details>{{/if}}
  </div>
  {{/each}}

</div>

</details>
`,
};
