/**
 * AI 服务：大模型（OpenAI 兼容接口）解析 + 本地规则兜底 + 预览/应用/撤销。
 *
 * - API Key 单独保存在 dataDir/ai.json，绝不进入 state / 备份 / 日志；
 * - 未启用或未配置 Key 时完全走本地规则；
 * - 大模型失败（网络/超时/返回非 JSON/操作非法）自动回退本地规则并给出 warning。
 */
import fs from 'node:fs';
import path from 'node:path';
import { OPERATIONS_DOC, applyOperations, previewOperations, validateOperations } from './operations.js';
import { parseLocal } from './local-parser.js';
import { buildDayPlan } from '../core/scheduler.js';

const AI_TIMEOUT_MS = 25_000;
const TEST_TIMEOUT_MS = 15_000;
const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';

/** 系统提示词：约束大模型只输出 { summary, operations } */
export const SYSTEM_PROMPT = `你是校园铃声系统中的「作息表调整助手」。用户会用中文描述想怎样调整作息、课表、停铃日和铃声。
你必须只输出一个 JSON 对象（不要输出 Markdown 代码块、不要输出任何解释），格式：
{"summary":"一句话中文概括本次调整","operations":[操作对象...]}
重要背景：本系统默认「每天响铃」——包括周末在内的所有日期都会按日程执行，没有工作日/周末/假日的自动区分；
只有被标记为停铃日（muteDay）的日期不响铃。所以用户说「每天响铃」通常只需要用 setDays 把相关日程的 days 设为每天。
约束：
- operations 必须使用用户消息中给出的 schema，op 只能是 schema 中列出的类型。
- 日期全部使用服务器本地时间，格式 YYYY-MM-DD；遇到「今天/明天/下周一」等相对说法，按摘要中的当前日期换算成具体日期。
- 只能使用摘要中真实出现的日程 id 和铃声 id，绝对不要臆造 id。
- 拿不准用户意图时，返回空 operations，并在 summary 中说明需要用户补充什么信息。
- summary 用简体中文，一句话说清改了什么，例如「12 条日程整体顺延 5 分钟」「2026-10-01 设为停铃日」。`;

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dateKeyOf(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function addDays(date, days) {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  result.setDate(result.getDate() + days);
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepClone(value) {
  if (value === null || value === undefined) return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      /* 回退 JSON 克隆 */
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function truncateText(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 规范化 baseUrl：只接受 http(s) 地址，去掉结尾斜杠 */
function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/\S+$/i.test(value)) return '';
  return value;
}

/** 宽松解析模型返回的 JSON（容忍 ```json 包裹与前后废话） */
/** 把大模型/网络错误翻译成用户能看懂的中文 */
export function describeAiError(reason) {
  const text = String(reason || '').trim();
  if (!text) return '未知错误';
  if (/HTTP 401/.test(text)) return 'API Key 无效或已过期（HTTP 401），请到接口平台确认 Key';
  if (/HTTP 402/.test(text)) return '接口账户余额不足（HTTP 402），请充值后重试';
  if (/HTTP 403/.test(text)) return '接口拒绝访问（HTTP 403），请确认 Key 权限或账户状态';
  if (/HTTP 404/.test(text)) return '接口地址不对（HTTP 404）：Base URL 一般填到 /v1 一级，例如 https://api.deepseek.com 或 https://xxx/v1';
  if (/HTTP 429/.test(text)) return '请求太频繁被接口限流（HTTP 429），稍等再试';
  if (/HTTP 5\d\d/.test(text)) return `接口服务器异常（${text}），稍后重试`;
  if (/超时/.test(text)) return '接口超时：请检查服务器网络，或换一个更快/国内的接口';
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(text)) return '连不上接口：请检查 Base URL、服务器网络或本地代理';
  return text;
}

function parseJsonLoose(content) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('模型返回内容为空');
  }
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        /* 继续抛出统一错误 */
      }
    }
    throw new Error('模型返回不是合法 JSON');
  }
}

/* ------------------------------------------------------------------ */
/* 状态摘要（供提示词使用）                                            */
/* ------------------------------------------------------------------ */

/** 星期数组 → 「每天 / 周一至周五 / 周末 / 周一、周三」 */
function describeDays(days) {
  const list = [...new Set(Array.isArray(days) ? days : [])].sort((a, b) => a - b);
  if (list.length === 0 || list.length === 7) return '每天';
  if (list.length === 5 && list.every((day, index) => day === index + 1)) return '周一至周五';
  if (list.length === 2 && list[0] === 6 && list[1] === 7) return '周末';
  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  return list.map((day) => names[day - 1] || `周${day}`).join('、');
}

/** 某天的响铃概况（供提示词使用） */
function describeDay(state, offset, now) {
  const day = addDays(now, offset);
  const label = offset === 0 ? '今天' : offset === 1 ? '明天' : offset === 2 ? '后天' : `+${offset}天`;
  try {
    const plan = buildDayPlan(state, day);
    const count = plan.items.filter((item) => item.enabled).length;
    const dayName = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][day.getDay()];
    const status = plan.dayType === 'holiday'
      ? `停铃日${plan.override?.name ? `（${plan.override.name}）` : ''}，不响铃`
      : `正常响铃，共 ${count} 条`;
    return `${label} ${dateKeyOf(day)} ${dayName}：${status}`;
  } catch {
    return `${label} ${dateKeyOf(day)}：未知`;
  }
}

/**
 * 生成当前状态摘要（日程/铃声/日历/正式铃/作息配置），控制长度。
 * @param {object} state
 * @param {Date} [now]
 * @returns {string}
 */
export function buildStateSummary(state, now = new Date()) {
  const lines = [];
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  lines.push(`当前日期：${dateKeyOf(now)} ${weekdays[now.getDay()]}`);
  lines.push('响铃规则：默认每天都响铃（含周末），只有停铃日不响铃。');
  lines.push(describeDay(state, 0, now));
  lines.push(describeDay(state, 1, now));
  lines.push(describeDay(state, 2, now));

  const settings = isPlainObject(state?.settings) ? state.settings : {};
  const formalBell = isPlainObject(settings.formalBell) ? settings.formalBell : null;
  if (formalBell) {
    const formalBellName = (Array.isArray(state?.bells) ? state.bells : []).find(
      (bell) => bell && bell.id === formalBell.bellId,
    )?.name;
    lines.push(
      `正式铃：${formalBell.enabled ? '打开' : '关闭'}，延后 ${formalBell.offsetMinutes ?? 2} 分钟` +
        `${formalBellName ? `，铃声「${formalBellName}」` : ''}` +
        `${formalBell.volume === null || formalBell.volume === undefined ? '，音量跟随日程/全局' : `，音量 ${formalBell.volume}%`}`,
    );
  } else {
    lines.push('正式铃：未配置');
  }

  const timetableConfig = settings.timetable?.config;
  if (timetableConfig && typeof timetableConfig === 'object') {
    lines.push(`最近一次作息配置：${truncateText(JSON.stringify(timetableConfig), 400)}`);
  } else {
    lines.push('最近一次作息配置：无（不能直接按节次调整，需要先生成整份作息）');
  }

  const bells = (Array.isArray(state?.bells) ? state.bells : []).filter(Boolean);
  const bellName = (id) => bells.find((bell) => bell.id === id)?.name || '（铃声缺失）';
  if (bells.length) {
    const shown = bells
      .slice(0, 40)
      .map((bell) => `${bell.id}=${bell.name}`)
      .join('，');
    lines.push(`铃声（id=名称）：${shown}${bells.length > 40 ? ` 等共 ${bells.length} 个` : ''}`);
  } else {
    lines.push('铃声：无');
  }

  const schedules = (Array.isArray(state?.schedules) ? state.schedules : []).filter(Boolean);
  const formalOf = (schedule) => {
    const formal = schedule?.formal;
    if (!formal || typeof formal !== 'object') return '跟随全局';
    if (formal.enabled === false) return '不响正式铃';
    const parts = [];
    if (formal.offsetMinutes !== undefined) parts.push(`延后${formal.offsetMinutes}分`);
    if (formal.bellId) parts.push(`铃声${bellName(formal.bellId)}`);
    if (formal.volume !== undefined && formal.volume !== null) parts.push(`音量${formal.volume}%`);
    return parts.length ? parts.join('、') : '跟随全局';
  };
  lines.push(`日程（id | 时间 | 名称 | 类型 | 铃声 | 星期 | 状态 | 正式铃）共 ${schedules.length} 条：`);
  for (const schedule of schedules.slice(0, 120)) {
    lines.push(
      `${schedule.id} | ${schedule.time} | ${schedule.name} | ${schedule.type} | ${bellName(
        schedule.bellId,
      )} | ${describeDays(schedule.days)} | ${schedule.enabled === false ? '停用' : '启用'} | ${formalOf(schedule)}`,
    );
  }
  if (schedules.length > 120) lines.push(`…（其余 ${schedules.length - 120} 条已省略）`);

  const overrides = Array.isArray(state?.calendar?.overrides) ? state.calendar.overrides : [];
  const todayKey = dateKeyOf(now);
  const upcoming = overrides
    .filter((item) => item && item.kind === 'holiday' && typeof item.date === 'string' && item.date >= todayKey)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .slice(0, 30);
  lines.push(`停铃日（${todayKey} 起）：${upcoming.length ? '' : '无（每天都响铃）'}`);
  for (const item of upcoming) {
    lines.push(`${item.date} | ${item.name || '停铃'}`);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 服务工厂                                                            */
/* ------------------------------------------------------------------ */

/**
 * 创建 AI 服务。
 * @param {{
 *   store: { state:object, update:(fn:Function, meta?:object)=>any },
 *   dataDir?: string,
 *   fetchImpl?: typeof fetch,
 *   logger?: { info?:Function, warn?:Function },
 * }} options
 */
export function createAiService({ store, dataDir, fetchImpl = globalThis.fetch, logger = console } = {}) {
  if (!store || typeof store.update !== 'function') {
    throw new Error('createAiService 需要 store（含 state 与 update）');
  }
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : path.resolve(store.dataDir || './data');
  const filePath = path.join(resolvedDataDir, 'ai.json');

  /** 最近一次 apply 的快照（只保留 1 次） */
  let lastUndo = null;

  const logInfo = (message) => logger?.info?.(message);
  const logWarn = (message) => logger?.warn?.(message);

  function readAiFile() {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeAiFile(payload) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  }

  /** 当前 AI 配置状态（不返回 apiKey 本身） */
  function status() {
    const ai = isPlainObject(store.state?.settings?.ai) ? store.state.settings.ai : {};
    const file = readAiFile();
    const hasKey = typeof file.apiKey === 'string' && file.apiKey.trim().length > 0;
    const baseUrl =
      normalizeBaseUrl(ai.baseUrl) || normalizeBaseUrl(file.baseUrl) || DEFAULT_BASE_URL;
    const modelRaw =
      (typeof ai.model === 'string' && ai.model.trim()) ||
      (typeof file.model === 'string' && file.model.trim()) ||
      DEFAULT_MODEL;
    return {
      enabled: ai.enabled === true,
      configured: hasKey,
      hasKey,
      baseUrl,
      model: String(modelRaw).slice(0, 80),
      filePath,
    };
  }

  /**
   * 更新 AI 设置：apiKey 写 ai.json（空字符串=清除），enabled/baseUrl/model 同时写 store。
   * 非法参数抛 Error（中文说明）。
   */
  function updateSettings(patch = {}) {
    if (!isPlainObject(patch)) throw new Error('AI 设置必须是对象');
    const current = status();
    const file = readAiFile();
    let apiKey = typeof file.apiKey === 'string' ? file.apiKey.trim() : '';
    let baseUrl = current.baseUrl;
    let model = current.model;
    let enabled = current.enabled;

    if ('apiKey' in patch) {
      if (typeof patch.apiKey !== 'string') throw new Error('apiKey 必须是字符串');
      apiKey = patch.apiKey.trim();
    }
    if ('baseUrl' in patch) {
      const normalized = normalizeBaseUrl(patch.baseUrl);
      if (!normalized) throw new Error('baseUrl 必须是 http(s) 开头的地址');
      baseUrl = normalized;
    }
    if ('model' in patch) {
      if (typeof patch.model !== 'string') throw new Error('model 必须是字符串');
      const value = patch.model.trim();
      if (value.length < 1 || value.length > 80) throw new Error('model 长度需为 1–80 个字符');
      model = value;
    }
    if ('enabled' in patch) {
      if (typeof patch.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
      enabled = patch.enabled;
    }

    writeAiFile({ apiKey, baseUrl, model, savedAt: new Date().toISOString() });
    store.update((draft) => {
      if (!isPlainObject(draft.settings)) draft.settings = {};
      if (!isPlainObject(draft.settings.ai)) draft.settings.ai = {};
      draft.settings.ai.enabled = enabled;
      draft.settings.ai.baseUrl = baseUrl;
      draft.settings.ai.model = model;
    }, { reason: 'mutation' });
    logInfo('[AI] 已更新 AI 设置');
    return status();
  }

  /** 统一的大模型请求（带超时与错误归一化，不记录 apiKey） */
  async function requestChat({ baseUrl, apiKey, model, messages, timeoutMs, extra = {} }) {
    if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持 fetch');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response;
      try {
        response = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ model, messages, temperature: 0, ...extra }),
          signal: controller.signal,
        });
      } catch (error) {
        if (error?.name === 'AbortError') {
          throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
        }
        throw error;
      }
      if (!response || response.ok === false) {
        throw new Error(`HTTP ${response?.status ?? '请求失败'}`);
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 组装 userPrompt：状态摘要 + 操作 schema + 用户指令 */
  function buildUserPrompt(instruction) {
    return [
      '下面是校园铃声系统的当前状态摘要：',
      buildStateSummary(store.state),
      '',
      '可用操作（operations JSON schema 与中文规则）：',
      OPERATIONS_DOC,
      '',
      `用户指令：${instruction}`,
      '',
      '请只输出 JSON：{"summary":"一句话中文概括","operations":[...]}',
    ].join('\n');
  }

  /**
   * 解析自然语言指令：启用 AI 且有 Key 时走大模型，否则/失败时走本地规则。
   * @param {string} instruction
   */
  async function parse(instruction) {
    const startedAt = Date.now();
    const text = typeof instruction === 'string' ? instruction.trim() : '';
    if (text.length < 1 || text.length > 500) {
      return {
        source: 'local',
        ok: false,
        summary: '',
        operations: [],
        warnings: [],
        message: '指令长度需在 1–500 字之间',
      };
    }

    const current = status();
    if (!current.enabled || !current.hasKey) {
      const local = parseLocal(text, store.state);
      logInfo(`[AI] parse 来源=local（未启用或未配置 Key）耗时=${Date.now() - startedAt}ms`);
      return { source: 'local', ...local };
    }

    try {
      const file = readAiFile();
      const apiKey = typeof file.apiKey === 'string' ? file.apiKey.trim() : '';
      if (!apiKey) throw new Error('未配置 API Key');

      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(text) },
      ];
      // 模型偶尔会输出不合法的 operations：把校验错误回灌给它再试一次，仍失败才回退本地规则
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await requestChat({
          baseUrl: current.baseUrl,
          apiKey,
          model: current.model,
          messages,
          timeoutMs: AI_TIMEOUT_MS,
          extra: { response_format: { type: 'json_object' } },
        });
        const data = await response.json();
        const content = data?.choices?.[0]?.message?.content;
        try {
          const payload = parseJsonLoose(content);
          if (!isPlainObject(payload) || !Array.isArray(payload.operations)) {
            throw new Error('模型返回缺少 operations 数组');
          }
          const operations = payload.operations.filter((operation) => isPlainObject(operation));
          if (operations.length !== payload.operations.length) {
            throw new Error('模型返回的 operations 含非法项');
          }
          const check = validateOperations(store.state, operations);
          if (!check.ok) throw new Error(check.errors.join('；'));
          const summary = typeof payload.summary === 'string' ? payload.summary.trim() : '';
          logInfo(
            `[AI] parse 来源=llm 耗时=${Date.now() - startedAt}ms 操作数=${operations.length} 尝试=${attempt + 1}`,
          );
          return { source: 'llm', ok: true, summary, operations, warnings: [] };
        } catch (error) {
          lastError = error;
          logWarn(`[AI] 第 ${attempt + 1} 次模型输出未通过校验：${error?.message || error}`);
          if (attempt === 0) {
            messages.push({
              role: 'assistant',
              content: typeof content === 'string' ? content.slice(0, 2000) : '',
            });
            messages.push({
              role: 'user',
              content: `上一次输出没有通过校验：${error?.message || error}。请严格按 schema 重新输出 JSON，只输出 JSON 对象。`,
            });
          }
        }
      }
      throw lastError || new Error('模型返回不可用');
    } catch (error) {
      const reason = describeAiError(error?.message || String(error));
      logWarn(
        `[AI] parse 来源=llm 失败：${reason}，回退本地解析（耗时=${Date.now() - startedAt}ms）`,
      );
      const local = parseLocal(text, store.state);
      return {
        source: 'local',
        ...local,
        warnings: [
          ...(Array.isArray(local.warnings) ? local.warnings : []),
          `AI 解析失败：${reason}，已改用本地规则解析`,
        ],
      };
    }
  }

  /** 预览操作（不修改状态） */
  function preview(operations) {
    return previewOperations(store.state, operations);
  }

  /**
   * 应用操作：先预览，再写入 store；同时保存撤销快照（只保留最近 1 次）。
   * @returns {{ ok:boolean, changed:number, summary:string, diff:object, warnings:string[], errors?:string[] }}
   */
  function apply(operations) {
    const previewResult = previewOperations(store.state, operations);
    if (!previewResult.ok) {
      return {
        ok: false,
        changed: 0,
        summary: '',
        diff: previewResult.diff,
        warnings: previewResult.warnings,
        errors: previewResult.errors,
      };
    }

    const before = store.state;
    const snapshot = {
      schedules: deepClone(before?.schedules || []),
      calendar: deepClone(before?.calendar || {}),
      settings: deepClone(before?.settings || {}),
    };

    let applied = null;
    store.update((draft) => {
      applied = applyOperations(draft, operations);
    }, { reason: 'mutation' });

    if (!applied || !applied.ok) {
      return {
        ok: false,
        changed: 0,
        summary: '',
        diff: previewResult.diff,
        warnings: previewResult.warnings,
        errors: applied?.errors || ['应用操作失败'],
      };
    }

    lastUndo = snapshot;
    return {
      ok: true,
      changed: applied.appliedCount,
      summary: previewResult.summary,
      diff: previewResult.diff,
      warnings: applied.warnings,
    };
  }

  /**
   * 撤销最近一次 apply（恢复 schedules / calendar 以及 settings 里被改过的字段）。
   * @returns {{ ok:boolean, message:string }}
   */
  function undo() {
    if (!lastUndo) return { ok: false, message: '没有可撤销的操作' };
    const snapshot = lastUndo;
    lastUndo = null;
    store.update((draft) => {
      draft.schedules = deepClone(snapshot.schedules);
      draft.calendar = deepClone(snapshot.calendar);
      if (isPlainObject(draft.settings) && isPlainObject(snapshot.settings)) {
        // 只恢复 AI 操作可能修改的设置，避免覆盖期间其他设置的变更
        if (snapshot.settings.formalBell !== undefined) {
          draft.settings.formalBell = deepClone(snapshot.settings.formalBell);
        }
        if (snapshot.settings.timetable !== undefined) {
          draft.settings.timetable = deepClone(snapshot.settings.timetable);
        }
      }
    }, { reason: 'mutation' });
    logInfo('[AI] 已撤销上一次 AI 调整');
    return { ok: true, message: '已撤销上一次操作' };
  }

  /**
   * 测试连通性：优先使用请求里临时传入的 baseUrl/model/apiKey（不必先保存），
   * 未传时用已保存配置。不会持久化任何内容。
   * @param {{baseUrl?:string, model?:string, apiKey?:string}} [overrides]
   */
  async function test(overrides = {}) {
    const current = status();
    const file = readAiFile();
    const typedKey = typeof overrides.apiKey === 'string' ? overrides.apiKey.trim() : '';
    const fileKey = typeof file.apiKey === 'string' ? file.apiKey.trim() : '';
    const apiKey = typedKey || fileKey;
    if (!apiKey) return { ok: false, message: '未配置 API Key：请填写后保存，或测试时一并填写' };
    const baseUrl = normalizeBaseUrl(overrides.baseUrl) || current.baseUrl;
    if (!baseUrl) return { ok: false, message: 'Base URL 格式不对：需要 http:// 或 https:// 开头' };
    const model = (typeof overrides.model === 'string' && overrides.model.trim() ? overrides.model.trim() : current.model).slice(0, 80);
    try {
      const response = await requestChat({
        baseUrl,
        apiKey,
        model,
        messages: [{ role: 'user', content: 'ping' }],
        timeoutMs: TEST_TIMEOUT_MS,
        extra: { max_tokens: 1 },
      });
      // 读取一次响应体，确保连接确实可用（响应内容本身不关心）
      try {
        await response.json();
      } catch {
        /* 有些兼容接口在 max_tokens=1 时返回空 body，只要 HTTP 成功即可 */
      }
      logInfo('[AI] 连通性测试成功');
      return { ok: true, message: `连接成功（${model}）`, baseUrl, model };
    } catch (error) {
      const reason = describeAiError(error?.message || String(error));
      logWarn(`[AI] 连通性测试失败：${reason}`);
      return { ok: false, message: `连接失败：${reason}` };
    }
  }

  return { status, updateSettings, parse, preview, apply, undo, test };
}
