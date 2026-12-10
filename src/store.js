/**
 * 状态仓库：加载/归一化/原子保存/版本号/订阅广播
 * - 首次启动：createState 生成默认状态并落盘
 * - 之后：normalizeState 校验修复
 * - 每次 update：normalizeState(..., {keepEphemeral:true}) + touchState + 原子保存 + 通知订阅者
 * - 原子写入：先写 state.json.tmp 再 rename 覆盖
 */
import fs from 'node:fs';
import path from 'node:path';
import { createState, newId, normalizeState, touchState } from './core/state.js';

/**
 * @param {{dataDir: string, catalogBells?: object[]|null}} options
 */
export function createStore({ dataDir, catalogBells = null } = {}) {
  if (!dataDir) throw new Error('createStore 需要 dataDir');

  const resolvedDataDir = path.resolve(dataDir);
  const statePath = path.join(resolvedDataDir, 'state.json');
  const tmpPath = `${statePath}.tmp`;
  const uploadDir = path.join(resolvedDataDir, 'bells', 'uploads');

  let state = createState(catalogBells);
  /** @type {Set<(state:object, meta:object)=>void>} */
  const subscribers = new Set();

  function load() {
    try {
      fs.mkdirSync(resolvedDataDir, { recursive: true });
    } catch {
      /* 目录创建失败时后续 save 会抛错，由调用方处理 */
    }
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        // 首次启动：生成默认状态并落盘
        state = createState(catalogBells);
        try {
          save();
        } catch (err) {
          console.error('[TimeMane] 初始化状态文件失败：', err.message);
        }
        return state;
      }
      // 文件损坏：备份后重置（保证服务能启动）
      try {
        if (fs.existsSync(statePath)) fs.copyFileSync(statePath, `${statePath}.corrupt-${Date.now()}`);
      } catch {
        /* 忽略 */
      }
      console.error('[TimeMane] 状态文件无法解析，已重置为默认状态：', error?.message || error);
      state = createState(catalogBells);
      try {
        save();
      } catch (err) {
        console.error('[TimeMane] 重置状态文件失败：', err.message);
      }
      return state;
    }
    state = normalizeState(raw, catalogBells);
    return state;
  }

  function save() {
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    const payload = JSON.stringify(state, null, 2);
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, statePath);
  }

  function emitChange(meta = {}) {
    for (const subscriber of [...subscribers]) {
      try {
        subscriber(state, meta);
      } catch (error) {
        console.error('[TimeMane] 状态订阅者执行异常', error);
      }
    }
  }

  /**
   * 修改状态：mutator 原地修改 state，随后归一化、版本 +1、落盘并广播。
   * @param {(state:object)=>any} mutator
   * @param {{reason?:string, [key:string]:any}} [meta]
   * @returns {{state: object, result: any}}
   */
  function update(mutator, meta = {}) {
    const current = state;
    const result = typeof mutator === 'function' ? mutator(current) : undefined;
    state = normalizeState(current, catalogBells, { keepEphemeral: true });
    touchState(state);
    save();
    emitChange(meta);
    return { state, result };
  }

  /**
   * 整体替换状态（导入备份用）：normalize 后落盘并广播。
   * 注意：与 update 不同，这里的 keepEphemeral 依然开启，避免导入时丢掉当前播放态。
   */
  function replace(rawState, meta = {}) {
    state = normalizeState(rawState, catalogBells, { keepEphemeral: true });
    touchState(state);
    save();
    emitChange(meta);
    return state;
  }

  /** 提交一次变更（无业务修改，仅版本 +1 / 落盘 / 广播） */
  function commit(meta = {}) {
    return update(() => undefined, meta).state;
  }

  /** 订阅状态变更，返回取消订阅函数 */
  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  return {
    dataDir: resolvedDataDir,
    statePath,
    uploadDir,
    catalogBells,
    get state() {
      return state;
    },
    load,
    save,
    update,
    replace,
    commit,
    subscribe,
    emitChange,
  };
}

/**
 * 追加一条日志（最新在前，最多 500 条；不负责落盘/广播，调用方随后 update/commit）
 * @param {{state: object}} store
 * @param {object} entry
 * @returns {object} 写入的日志条目
 */
export function addLog(store, entry = {}) {
  const state = store?.state;
  if (!state) return null;
  if (!Array.isArray(state.logs)) state.logs = [];
  const log = {
    id: typeof entry.id === 'string' && entry.id ? entry.id : newId('log'),
    at: typeof entry.at === 'string' && entry.at ? entry.at : new Date().toISOString(),
    level: ['info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info',
    type: String(entry.type || 'system').slice(0, 20),
    title: String(entry.title || '').slice(0, 120),
    detail: String(entry.detail || '').slice(0, 300),
    result: ['ok', 'fail', 'skip', 'warn'].includes(entry.result) ? entry.result : 'ok',
    scheduleId: String(entry.scheduleId || '').slice(0, 80),
    bellId: String(entry.bellId || '').slice(0, 80),
    speakerIds: Array.isArray(entry.speakerIds)
      ? entry.speakerIds.filter((id) => typeof id === 'string').slice(0, 20)
      : [],
    source: String(entry.source || '').slice(0, 20),
  };
  state.logs.unshift(log);
  if (state.logs.length > 500) state.logs.length = 500;
  return log;
}
