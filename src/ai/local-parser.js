/**
 * 本地规则解析：把常见中文指令解析成 operations（纯函数、无网络）。
 *
 * 没有配置大模型 API Key 时的兜底通道，也可作为大模型失败后的回退。
 * 解析结果直接交给 operations.js 的 preview/apply。
 */

/** 无法识别时的统一提示 */
export const LOCAL_PARSER_HINT =
  '暂时听不懂这条指令…可试试：改成每天响铃 / 只在工作日响铃 / 明天停铃 / 明天恢复响铃 / 所有铃声顺延5分钟';

const CN_DIGITS = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const WEEKDAY_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };

/* ------------------------------------------------------------------ */
/* 文本工具                                                            */
/* ------------------------------------------------------------------ */

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 全角数字/冒号/空格归一化，便于后续正则匹配。
 * @param {any} input
 * @returns {string}
 */
function normalizeText(input) {
  return String(input ?? '')
    .replace(/[０-９]/g, (ch) => String('０１２３４５６７８９'.indexOf(ch)))
    .replace(/：/g, ':')
    .replace(/，/g, ',')
    .replace(/％/g, '%')
    .replace(/[《》「」“”"']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 中文数字（含 十/十二/二十一）→ 整数；无法解析返回 null */
function cnNumberToInt(raw) {
  const text = String(raw ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (!text) return null;
  const tens = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(text);
  if (tens) {
    const high = tens[1] ? CN_DIGITS[tens[1]] : 1;
    const low = tens[2] ? CN_DIGITS[tens[2]] : 0;
    return high * 10 + low;
  }
  if (text.length === 1 && Object.prototype.hasOwnProperty.call(CN_DIGITS, text)) {
    return CN_DIGITS[text];
  }
  // 逐位拼接：一二 → 12（只用于宽松匹配，不追求语义正确）
  let digits = '';
  for (const ch of text) {
    if (!Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) return null;
    digits += String(CN_DIGITS[ch]);
  }
  return digits ? Number(digits) : null;
}

/** 把文本里的中文数字（第X节里的）换成阿拉伯数字，便于统一比较 */
function normalizeChineseNums(text) {
  return String(text ?? '').replace(/[一二两三四五六七八九十]+/g, (chunk) => {
    const value = cnNumberToInt(chunk);
    return value === null ? chunk : String(value);
  });
}

/** 清理名称噪音：把/将、结尾的「的/铃声/时间」等 */
function cleanName(raw) {
  let text = String(raw ?? '').trim();
  text = text.replace(/^(?:把|将|给|让|请)\s*/, '');
  text = text.replace(/[。！!？?，,、]+$/g, '');
  text = text.replace(/(?:的)?(?:时间|上课时间|铃声|声音|铃|名字|日程)$/g, '');
  text = text.replace(/的$/g, '');
  text = text.replace(/^的/, '');
  return text.trim();
}

/* ------------------------------------------------------------------ */
/* 日期工具（服务器本地时间）                                          */
/* ------------------------------------------------------------------ */

function dateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function addDays(date, days) {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  result.setDate(result.getDate() + days);
  return result;
}

/** ISO 星期：周一=1 … 周日=7 */
function isoWeekday(date) {
  const weekday = date.getDay();
  return weekday === 0 ? 7 : weekday;
}

/**
 * 把「今天/明天/后天/大后天/周X/星期X/下周X/本周X」换算成本地日期。
 * @returns {{ word:string, date:string }|null}
 */
function resolveDateWord(text, now) {
  const match = /(今天|明天|后天|大后天|下周[一二三四五六日天]|本周[一二三四五六日天]|这周[一二三四五六日天]|周[一二三四五六日天]|星期[一二三四五六日天])/.exec(
    text,
  );
  if (!match) return null;
  const word = match[1];
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (word === '今天') return { word, date: dateKey(base) };
  if (word === '明天') return { word, date: dateKey(addDays(base, 1)) };
  if (word === '后天') return { word, date: dateKey(addDays(base, 2)) };
  if (word === '大后天') return { word, date: dateKey(addDays(base, 3)) };

  const current = isoWeekday(base);
  if (word.startsWith('下周')) {
    const target = WEEKDAY_CN[word.slice(2)];
    // 下周一 = 本周一 + 7 天；从周三看下周一 = 5 天后
    return { word, date: dateKey(addDays(base, 7 + target - current)) };
  }
  if (word.startsWith('本周') || word.startsWith('这周')) {
    const target = WEEKDAY_CN[word.slice(2)];
    return { word, date: dateKey(addDays(base, target - current)) };
  }
  const target = WEEKDAY_CN[word.replace(/^周|^星期/, '')];
  return { word, date: dateKey(addDays(base, ((target - current + 7) % 7))) };
}

/* ------------------------------------------------------------------ */
/* 匹配工具                                                            */
/* ------------------------------------------------------------------ */

function schedulesOf(state) {
  return Array.isArray(state?.schedules) ? state.schedules : [];
}

/**
 * 按名称找日程：支持「第X节」、直接包含、中文数字互转。
 * @returns {object[]}
 */
function findSchedulesByName(state, rawName) {
  const list = schedulesOf(state).filter(Boolean);
  const query = normalizeChineseNums(cleanName(rawName)).replace(/\s+/g, '');
  if (!query) return [];

  // 先做精确匹配：避免「第二节上课」被「第2节」模糊匹配到「第二节下课」
  const exact = list.filter(
    (schedule) => normalizeChineseNums(String(schedule.name || '').trim()) === query,
  );
  if (exact.length) return exact;

  const section = /第(\d{1,2})节/.exec(query);
  if (section) {
    const key = `第${section[1]}节`;
    const bySection = list.filter((schedule) =>
      normalizeChineseNums(String(schedule.name || '')).includes(key),
    );
    if (bySection.length) return bySection;
  }

  return list.filter((schedule) => {
    const name = normalizeChineseNums(String(schedule.name || ''));
    return name.includes(query) || (name && query.includes(name));
  });
}

/**
 * 按名称找铃声：支持「上课铃」「上课」这类包含匹配。
 * @returns {object[]}
 */
function findBellsByName(state, rawName) {
  const bells = (Array.isArray(state?.bells) ? state.bells : []).filter(Boolean);
  const query = cleanName(rawName).replace(/\s+/g, '');
  if (!query) return [];
  const exact = bells.filter((bell) => String(bell.name || '').trim() === query);
  if (exact.length) return exact;
  return bells.filter((bell) => {
    const name = String(bell.name || '').trim();
    return name.includes(query) || (name && query.includes(name));
  });
}

/** 日程时间是否落在 scope 内（本地解析只需时间范围与 id） */
function scheduleInScope(schedule, scope) {
  if (!scope) return true;
  if (Array.isArray(scope.ids) && scope.ids.length > 0 && !scope.ids.includes(schedule.id)) return false;
  const time = String(schedule.time || '');
  if (typeof scope.fromTime === 'string' && time < scope.fromTime) return false;
  if (typeof scope.toTime === 'string' && time > scope.toTime) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

/**
 * 用本地规则解析一条中文指令。
 * @param {string} instruction 用户指令（1-500 字）
 * @param {object} state 当前状态
 * @param {{ now?: Date }} [options] now 仅用于测试（默认 new Date()）
 * @returns {{ ok:boolean, summary:string, operations:object[], warnings:string[], message:string }}
 */
export function parseLocal(instruction, state, options = {}) {
  const warnings = [];
  const fail = (message) => ({ ok: false, summary: '', operations: [], warnings, message });
  const succeed = (summary, operations) => ({ ok: true, summary, operations, warnings, message: '' });

  const text = normalizeText(instruction);
  if (!text) return fail(LOCAL_PARSER_HINT);

  const now =
    options.now instanceof Date && !Number.isNaN(options.now.getTime()) ? options.now : new Date();
  const schedules = schedulesOf(state);

  /* ---------- 1. 正式铃 ---------- */
  if (/正式铃/.test(text)) {
    const operation = { op: 'formalBell' };
    let hasChange = false;
    if (/(打开|开启|启用|启动)/.test(text)) {
      operation.enabled = true;
      hasChange = true;
    }
    if (/(关闭|关掉|禁用|停用|取消)/.test(text)) {
      operation.enabled = false;
      hasChange = true;
    }
    const offsetMatch = /(\d{1,2})\s*分钟/.exec(text);
    if (offsetMatch) {
      const offset = Number(offsetMatch[1]);
      if (!Number.isInteger(offset) || offset < 1 || offset > 15) {
        return fail(`正式铃延后分钟数需为 1–15 分钟（收到 ${offsetMatch[1]}）`);
      }
      operation.offsetMinutes = offset;
      hasChange = true;
      if (/(提前|往前)/.test(text)) {
        warnings.push('正式铃只支持在铃响后 1–15 分钟追加，已按「延后」理解');
      }
    }
    if (!hasChange) return fail('请说明打开/关闭正式铃，或改成延后几分钟');

    const parts = [];
    if (typeof operation.enabled === 'boolean') parts.push(operation.enabled ? '打开正式铃' : '关闭正式铃');
    if (Number.isInteger(operation.offsetMinutes)) parts.push(`正式铃延后 ${operation.offsetMinutes} 分钟`);
    return succeed(parts.join('，'), [operation]);
  }

  /* ---------- 2. 课间 / 每节时长（重生成整份作息） ---------- */
  const breakMatch = /课间\s*(?:时间|休息)?\s*(?:改成|改为|调成|调整为|设为|设置为|改到)?\s*(\d{1,2})\s*分钟/.exec(
    text,
  );
  const periodMatch =
    /每\s*(?:节)?\s*(?:课|课时|节课)?\s*(?:时长|上课时间|时间)?\s*(?:改成|改为|调成|调整为|设为|设置为|改到)?\s*(\d{1,2})\s*分钟/.exec(
      text,
    );
  if (breakMatch || periodMatch) {
    const config = state?.settings?.timetable?.config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return fail('还没有生成过整份作息，请先按节次生成作息，再让我调整课间/课时时长');
    }
    const nextConfig = { ...config };
    const parts = [];
    if (breakMatch) {
      const breakMinutes = Number(breakMatch[1]);
      if (!Number.isInteger(breakMinutes) || breakMinutes < 0 || breakMinutes > 30) {
        return fail(`课间时长需为 0–30 分钟（收到 ${breakMatch[1]}）`);
      }
      nextConfig.breakMinutes = breakMinutes;
      parts.push(`课间改成 ${breakMinutes} 分钟`);
    }
    if (periodMatch) {
      const periodMinutes = Number(periodMatch[1]);
      if (!Number.isInteger(periodMinutes) || periodMinutes < 20 || periodMinutes > 90) {
        return fail(`每节课时长需为 20–90 分钟（收到 ${periodMatch[1]}）`);
      }
      nextConfig.periodMinutes = periodMinutes;
      parts.push(`每节课改成 ${periodMinutes} 分钟`);
    }
    warnings.push('该调整会按新参数重新生成整份作息，请确认预览后再应用');
    return succeed(`${parts.join('，')}（将重新生成整份作息）`, [
      { op: 'regenerateTimetable', config: nextConfig, mode: 'replace' },
    ]);
  }

  /* ---------- 2. 哪些天响铃（每天 / 工作日 / 周末） ---------- */
  if (/响铃|打铃|响铃的|会响/.test(text)) {
    const everyDay = /(每天|每日|天天|每一天)/.test(text);
    const weekdaysOnly = /(工作日|周一到周五|周一至周五|周一到五)/.test(text);
    const weekendOnly = /(只\s*(?:在)?周末|周末响铃|周末才响)/.test(text);
    if (everyDay || weekdaysOnly || weekendOnly) {
      const days = weekendOnly ? [6, 7] : weekdaysOnly ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 7];
      if (schedules.length === 0) return fail('当前还没有日程，请先添加作息表');
      const label = weekendOnly ? '周末' : weekdaysOnly ? '周一至周五' : '每天（含周末）';
      return succeed(`${schedules.length} 条日程改为「${label}」响铃`, [
        { op: 'setDays', ids: schedules.map((schedule) => schedule.id), days },
      ]);
    }
  }

  /* ---------- 3. 停铃 / 恢复响铃 ---------- */
  const dateWord = resolveDateWord(text, now);
  if (dateWord) {
    const isMute =
      /(不响铃|不要响|别响|停铃|静音|不打了|不用响|不用打铃|放假|休息|不用上课|不上课|停课|停一天)/.test(text);
    const isRestore = /(调休|补课|补班|恢复响铃|恢复打铃|正常响铃|照常响铃|要响铃|恢复上课|正常上课|照常上课)/.test(text);
    if (isMute) {
      const name = /放假/.test(text) ? '放假' : '停铃';
      return succeed(`${dateWord.date} 停铃（${name}）`, [
        { op: 'muteDay', date: dateWord.date, name },
      ]);
    }
    if (isRestore) {
      return succeed(`${dateWord.date} 恢复响铃`, [{ op: 'unmuteDay', date: dateWord.date }]);
    }
  }

  /* ---------- 4. 整体/范围平移 ---------- */
  const direction = /(顺延|推迟|延后|往后|提前|往前)/.exec(text);
  if (direction) {
    const minutesMatch = /(\d{1,3})\s*(?:分钟|分)/.exec(text);
    if (minutesMatch) {
      const amount = Number(minutesMatch[1]);
      if (!Number.isInteger(amount) || amount < 1 || amount > 720) {
        return fail(`平移分钟数需为 1–720（收到 ${minutesMatch[1]}）`);
      }
      const signed = /(提前|往前)/.test(direction[1]) ? -amount : amount;

      let scope = null;
      const sectionMatch = /第([一二两三四五六七八九十\d]+)节/.exec(text);
      if (sectionMatch) {
        const index = /^\d+$/.test(sectionMatch[1])
          ? Number(sectionMatch[1])
          : cnNumberToInt(sectionMatch[1]);
        if (!Number.isInteger(index) || index < 1) {
          return fail(`没听懂是第几节（收到「${sectionMatch[1]}」）`);
        }
        const key = `第${index}节`;
        const matched = schedules.filter((schedule) =>
          normalizeChineseNums(String(schedule?.name || '')).includes(key),
        );
        if (matched.length === 0) return fail(`没有找到「${key}」相关的日程`);
        scope = { ids: matched.map((schedule) => schedule.id) };
      } else if (/上午|早上/.test(text)) {
        scope = { fromTime: '00:00', toTime: '11:59' };
      } else if (/中午/.test(text)) {
        scope = { fromTime: '12:00', toTime: '13:59' };
      } else if (/下午/.test(text)) {
        scope = { fromTime: '12:00', toTime: '17:59' };
      } else if (/晚自习|晚上|晚间/.test(text)) {
        scope = { fromTime: '18:00', toTime: '23:59' };
      }

      const matchedCount = schedules.filter((schedule) => scheduleInScope(schedule, scope)).length;
      if (matchedCount === 0) return fail('当前没有符合条件的日程可平移');

      const operation = { op: 'shift', minutes: signed };
      if (scope) operation.scope = scope;
      const verb = signed > 0 ? '顺延' : '提前';
      return succeed(`${matchedCount} 条日程整体${verb} ${amount} 分钟`, [operation]);
    }
  }

  /* ---------- 5. 改某条日程的时间 ---------- */
  const setTimeMatch =
    /(?:把|将)?\s*(.*?)\s*(?:的)?\s*(?:时间|上课时间)?\s*(?:改成|改为|改到|调到|调整为|调整到|设为|设置为)\s*(\d{1,2})\s*:\s*(\d{1,2})/.exec(
      text,
    );
  if (setTimeMatch) {
    const name = cleanName(setTimeMatch[1]);
    if (!name) return fail('请说明要修改哪条日程的时间');
    const hour = Number(setTimeMatch[2]);
    const minute = Number(setTimeMatch[3]);
    if (hour > 23 || minute > 59) {
      return fail(`时间不合法：${setTimeMatch[2]}:${setTimeMatch[3]}`);
    }
    const time = `${pad2(hour)}:${pad2(minute)}`;
    const matched = findSchedulesByName(state, name);
    if (matched.length === 0) return fail(`没有找到名称包含「${name}」的日程`);
    if (matched.length > 1) {
      return fail(
        `找到多条名称包含「${name}」的日程：${matched.map((schedule) => schedule.name).join('、')}，请说得更具体`,
      );
    }
    return succeed(`把「${matched[0].name}」时间改为 ${time}`, [
      { op: 'setTime', id: matched[0].id, time },
    ]);
  }

  /* ---------- 6. 换铃声 ---------- */
  const bellVerb = /(.*?)(?:换成|换为|改为|改用|替换为)(.*)$/.exec(text);
  if (bellVerb) {
    const name = cleanName(bellVerb[1]);
    const bellName = cleanName(bellVerb[2]);
    if (name && bellName) {
      let targets;
      if (/^(?:所有|全部|整体|全部日程|所有日程)$/.test(name)) {
        targets = schedules.filter(Boolean);
      } else {
        targets = findSchedulesByName(state, name);
      }
      if (targets.length === 0) {
        return fail(`没有找到名称包含「${name}」的日程`);
      }
      if (targets.length > 1) {
        return fail(
          `找到多条名称包含「${name}」的日程：${targets.map((schedule) => schedule.name).join('、')}，请说得更具体`,
        );
      }
      const bells = findBellsByName(state, bellName);
      if (bells.length === 0) return fail(`没有找到名称包含「${bellName}」的铃声`);
      if (bells.length > 1) {
        return fail(
          `找到多个名称包含「${bellName}」的铃声：${bells.map((bell) => bell.name).join('、')}，请说得更具体`,
        );
      }
      return succeed(
        `把「${targets[0].name}」的铃声换成「${bells[0].name}」`,
        [{ op: 'setBell', ids: [targets[0].id], bellId: bells[0].id }],
      );
    }
  }

  /* ---------- 7. 音量 ---------- */
  const volumeMatch =
    /(?:把|将)?\s*(.*?)\s*音量\s*(?:都|全部)?\s*(?:调到|调成|调至|调整为|设为|设置为|改成|设成)?\s*(\d{1,3})/.exec(
      text,
    );
  if (volumeMatch) {
    const volume = Number(volumeMatch[2]);
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) {
      return fail(`音量需为 0–100（收到 ${volumeMatch[2]}）`);
    }
    const name = cleanName(volumeMatch[1]);
    let targets;
    if (!name || /^(?:整体|全部|所有|全|总|全部日程|所有日程)$/.test(name)) {
      targets = schedules.filter(Boolean);
    } else {
      targets = findSchedulesByName(state, name);
    }
    if (targets.length === 0) return fail(`没有找到名称包含「${name}」的日程`);
    return succeed(
      `把 ${targets.length} 条日程音量调到 ${volume}`,
      [{ op: 'setVolume', ids: targets.map((schedule) => schedule.id), volume }],
    );
  }

  /* ---------- 8. 无法识别 ---------- */
  return fail(LOCAL_PARSER_HINT);
}
