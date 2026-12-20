import { ctx, h, log, warn } from './env.js';
import * as config from './config.js';
import * as engine from './engine.js';
import * as worldbook from './worldbook.js';
import * as unified from './unified-book.js';

/**
 * 玩家版面「分析档案」页签 + 统一世界书管理中心。
 *
 * 查看器部分移植自「RUBY 统一聊天世界书与分析查看器」脚本：
 * 读取当前聊天的聊天世界书，按 在场 / 历史 / 固定 分组展示分析条目，
 * 可刷新、触发对应分析任务、切换日间/夜间。查看器内嵌在玩家面板页签里。
 *
 * 管理中心沿用脚本的「整合总览 / 旧书清理 / 保护设置」三个页签，
 * 单书热切换引擎在 unified-book.js。
 */

const VIEWER_ROOT_ID = 'ra_archive_view';
const MODE_STORAGE_KEY = 'st_universal_ruby_viewer_mode_v9';
const QUICK_BAR_ID = 'ra_archive_qr_bar';
const MANAGER_MODAL_ID = 'ra_archive_manager_modal';

const state = {
    entries: [],
    bookName: '',
    chatKey: '',
    curPage: 'scene',
    curTaskId: '',
    dirOpen: false,
    busy: false,
    loadedAt: 0,
    dirty: true,
    mode: loadSavedViewerMode(),
};

let initialized = false;
let refreshTimer = null;
let managerRefreshTimer = null;
let managerTab = 'overview';
let quickBarEl = null;
let quickBarObserver = null;
let quickBarRetry = null;

function loadSavedViewerMode() {
    try {
        const m = window.localStorage.getItem(MODE_STORAGE_KEY);
        if (m === 'light' || m === 'dark') return m;
    } catch { /* storage unavailable */ }
    try {
        if (document.body.classList.contains('ruby-dark')) return 'dark';
    } catch { /* document unavailable */ }
    return 'light';
}

function saveViewerMode(m) {
    try { window.localStorage.setItem(MODE_STORAGE_KEY, m); } catch { /* storage unavailable */ }
}

function toast(msg, type = 'info') {
    const t = typeof window !== 'undefined' ? window.toastr : null;
    if (t && typeof t[type] === 'function') t[type](msg, 'RUBY 分析档案', { timeOut: 2800 });
    else log(`[archive] ${type}: ${msg}`);
}

// ---------- 查看器：条目整理与渲染 ----------

export function makeShortLabel(name) {
    return String(name || '')
        .replace(/^[【\[]|[】\]]$/g, '')
        // 比原脚本多剥离「内心/行动/关系/状态/生理…」等常见任务后缀：
        // 独立插件的任务名通常是「沛霖内心」「沛霖生理」这类，剥离后才能在最新正文里
        // 用角色名命中「在场」分组（原脚本的条目关键词里通常已带角色名，不依赖这一步）。
        .replace(/(内心状态分析|内心分析|关系分析|关系分享|行动分析|家庭关系分析|分析|内心|行动|关系|状态|生理|态度|情绪|心理|行为|反应)$/, '')
        .trim() || String(name || '');
}

export function isHiddenInternalEntry(name) {
    const s = String(name || '').trim();
    if (!s) return true;
    if (/导演计划|director[_\-]?plan/i.test(s)) return true;
    if (/^\[?initvar\]?$/i.test(s) || /^mvu[_\-]/i.test(s)) return true;
    return false;
}

function isGlobalEntry(task) {
    if (task.isConstant) return true;
    return /多角|修罗场|总览|全局|观察台账|恋爱物语|全员|后宫态度|关系网/.test(task.displayName || '');
}

export function buildKeywords(title, keysArr) {
    const set = new Set();
    const add = (s) => {
        const t = String(s || '').trim();
        if (t.length >= 2) set.add(t);
    };
    const base = makeShortLabel(title);
    if (base && base !== title) add(base);
    (keysArr || []).forEach((k) => {
        add(k);
        const b = makeShortLabel(k);
        if (b && b !== k) add(b);
    });
    return Array.from(set);
}

/**
 * 把世界书原始条目整理成查看器条目。
 * 条目主键取 key[0]（引擎写入的 outputKey），显示名优先用 comment（任务显示名）——
 * 这样「分析」按钮和 /ruby read 都能按 outputKey 精确回查，不依赖条目备注是否与关键词同名。
 */
export function buildArchiveEntries(entriesObj) {
    const arr = Array.isArray(entriesObj) ? entriesObj : Object.values(entriesObj || {});
    const list = [];
    const seen = new Set();

    for (const en of arr) {
        if (!en || typeof en !== 'object') continue;
        const content = String(en.content ?? '').trim();
        if (!content) continue;

        const keys = Array.isArray(en.key)
            ? en.key.map((k) => String(k ?? '').trim()).filter(Boolean)
            : (Array.isArray(en.keys) ? en.keys.map((k) => String(k ?? '').trim()).filter(Boolean) : []);
        const comment = String(en.comment || en.name || '').trim();
        const primaryKey = keys[0] || comment;
        const title = comment || keys[0] || primaryKey;
        if (!primaryKey || isHiddenInternalEntry(primaryKey) || isHiddenInternalEntry(title)) continue;
        if (seen.has(primaryKey)) continue;
        seen.add(primaryKey);

        const isConst = !!(en.constant || (en.strategy && en.strategy.type === 'constant'));
        list.push({
            id: primaryKey,
            uid: en.uid,
            displayName: title,
            outputKey: primaryKey,
            label: makeShortLabel(title),
            isConstant: isConst,
            keywords: buildKeywords(title, keys),
            wbContent: content,
        });
    }

    return list;
}

export function splitArchiveBuckets(entries) {
    let latestText = '';
    try {
        const c = ctx();
        const chat = c && Array.isArray(c.chat) ? c.chat : [];
        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i] && !chat[i].is_user && typeof chat[i].mes === 'string' && chat[i].mes.trim()) {
                latestText = chat[i].mes;
                break;
            }
        }
    } catch { /* ignore */ }

    const blockMatch = latestText.match(/<(?:SceneInfo|vintage_post|Status_block)>([\s\S]*?)<\/(?:SceneInfo|vintage_post|Status_block)>/i);
    const scope = blockMatch ? blockMatch[1] : latestText;

    const fixed = [];
    const roleEntries = [];
    (entries || []).forEach((t) => {
        if (isGlobalEntry(t)) fixed.push(t);
        else roleEntries.push(t);
    });

    const isInText = (task, str) => {
        if (!str) return false;
        return task.keywords.some((kw) => kw.length >= 2 && str.includes(kw));
    };

    let scene = roleEntries.filter((t) => isInText(t, scope));
    if (!scene.length && blockMatch) {
        scene = roleEntries.filter((t) => isInText(t, latestText));
    }

    const sceneSet = new Set(scene.map((t) => t.id));
    const history = roleEntries.filter((t) => !sceneSet.has(t.id));

    return { scene, history, fixed };
}

function findItem(id) {
    return state.entries.find((t) => t.id === id) || null;
}

function stripMd(s) {
    return String(s || '').replace(/\*\*/g, '').replace(/^#+\s*/, '').trim();
}

export function renderViewerHtml(task, rawText) {
    const cleaned = String(rawText || '')
        .replace(/<\/?[^>\n]*(?:分析|内心|关系|台账|物语|生理|态度|行动)[^>\n]*>/g, '')
        .replace(/^\s*```[a-zA-Z]*\s*/gm, '')
        .replace(/^\s*```\s*$/gm, '')
        .trim();
    if (!cleaned) {
        return `<div class="rv-empty">暂无「${h(task.outputKey)}」分析记录。</div>`;
    }

    const lines = cleaned.split(/\r?\n/);
    const blocks = [];
    let cur = null;

    lines.forEach((raw) => {
        if (!raw.trim() || /^\s*[-=]{3,}\s*$/.test(raw)) return;
        const indent = (raw.match(/^\s*/) || [''])[0].length;
        const t = raw.trim();
        if (/^#{1,4}\s+/.test(t)) {
            cur = { title: stripMd(t), rows: [] };
            blocks.push(cur);
            return;
        }
        const cleanT = stripMd(t);
        const kv = cleanT.match(/^([^:：\-•*][^:：]{0,26})[:：]\s*(.*)$/);
        if (indent === 0 && kv && !/^[-*•]\s+/.test(t)) {
            cur = { title: kv[1].trim(), rows: [] };
            if (kv[2].trim()) cur.rows.push({ type: 'text', val: kv[2].trim() });
            blocks.push(cur);
            return;
        }
        if (!cur) {
            cur = { title: task.displayName || '分析正文', rows: [] };
            blocks.push(cur);
        }
        if (/^[-*•]\s+/.test(t)) {
            const item = stripMd(t.replace(/^[-*•]\s+/, '').trim());
            const ikv = item.match(/^([^:：]{1,22})[:：]\s*(.+)$/);
            if (ikv) cur.rows.push({ type: 'kv', k: ikv[1].trim(), v: ikv[2].trim() });
            else cur.rows.push({ type: 'li', val: item });
        } else if (kv) {
            cur.rows.push({ type: 'kv', k: kv[1].trim(), v: kv[2].trim() });
        } else {
            cur.rows.push({ type: 'text', val: cleanT });
        }
    });

    if (!blocks.length) {
        return `<div class="rv-block"><div class="rv-block-body"><div class="rv-v-line">${h(cleaned)}</div></div></div>`;
    }

    return blocks.map((b) => {
        const inner = b.rows.map((r) => {
            if (r.type === 'kv') return `<div class="rv-kv"><span class="rv-k">${h(r.k)}</span><span class="rv-v">${h(r.v)}</span></div>`;
            if (r.type === 'li') return `<div class="rv-li">${h(r.val)}</div>`;
            return `<div class="rv-v-line">${h(r.val)}</div>`;
        }).join('');
        return `<div class="rv-block"><button type="button" class="rv-block-head"><span class="rv-block-title">${h(b.title)}</span><span class="rv-block-arrow">▾</span></button><div class="rv-block-body">${inner || '<div class="rv-empty">（暂无内容）</div>'}</div></div>`;
    }).join('');
}

function viewerShellHtml() {
    return `
    <div class="rv-dialog" role="dialog" aria-label="RUBY 分析档案">
      <div class="rv-head">
        <div class="rv-title-wrap">
          <span class="rv-eyebrow">RUBY ARCHIVE</span>
          <span class="rv-title">分析档案</span>
        </div>
        <button type="button" class="rv-ghost rv-manage" title="打开统一世界书总览与保护设置">书库</button>
        <button type="button" class="rv-ghost rv-icon rv-mode" title="切换日间 / 夜间"></button>
        <button type="button" class="rv-ghost rv-refresh" title="重新读取当前聊天的世界书">刷新</button>
        <button type="button" class="rv-run" title="手动执行当前条目对应的分析任务">分析</button>
      </div>
      <div class="rv-seg-bar">
        <button type="button" class="rv-seg active" data-page="scene">在场 <span class="rv-seg-cnt">0</span></button>
        <button type="button" class="rv-seg" data-page="history">历史 <span class="rv-seg-cnt">0</span></button>
        <button type="button" class="rv-seg" data-page="fixed">固定 <span class="rv-seg-cnt">0</span></button>
      </div>
      <div class="rv-pills-wrap">
        <div class="rv-pills-scroll"></div>
        <button type="button" class="rv-dir-btn" style="display:none;">名录 ▾</button>
      </div>
      <div class="rv-grid-panel"></div>
      <div class="rv-body"><div class="rv-empty">正在读取当前聊天的 RUBY 世界书……</div></div>
    </div>`;
}

function applyViewerMode(root) {
    root.setAttribute('data-mode', state.mode);
    const modeBtn = root.querySelector('.rv-mode');
    if (modeBtn) {
        modeBtn.textContent = state.mode === 'dark' ? '☀' : '☾';
        modeBtn.title = state.mode === 'dark' ? '切换到日间模式' : '切换到夜间模式';
    }
}

function ensureShell(root) {
    if (!root.dataset.archiveBuilt) {
        root.innerHTML = viewerShellHtml();
        root.dataset.archiveBuilt = '1';
        root.addEventListener('click', onViewerClick);
    }
    applyViewerMode(root);
}

function onViewerClick(e) {
    const root = e.currentTarget;
    const btn = e.target?.closest?.('button');
    if (!btn) return;

    if (btn.classList.contains('rv-manage')) {
        openManagerModal();
        return;
    }
    if (btn.classList.contains('rv-mode')) {
        state.mode = state.mode === 'dark' ? 'light' : 'dark';
        saveViewerMode(state.mode);
        applyViewerMode(root);
        return;
    }
    if (btn.classList.contains('rv-refresh')) {
        state.dirty = true;
        void refreshArchiveTab();
        return;
    }
    if (btn.classList.contains('rv-run')) {
        void runCurrentEntry(root);
        return;
    }
    if (btn.classList.contains('rv-seg')) {
        const page = btn.getAttribute('data-page');
        if (page) switchPage(root, page);
        return;
    }
    if (btn.classList.contains('rv-dir-btn')) {
        state.dirOpen = !state.dirOpen;
        renderHeader(root);
        return;
    }
    if (btn.classList.contains('rv-tab') || btn.classList.contains('rv-grid-item')) {
        const tid = btn.getAttribute('data-task');
        if (tid) {
            state.dirOpen = false;
            selectEntry(root, tid);
        }
        return;
    }
    if (btn.classList.contains('rv-block-head')) {
        btn.closest('.rv-block')?.classList.toggle('collapsed');
    }
}

function findConfiguredTask(item) {
    try {
        const { data } = config.resolveConfig();
        const preset = config.getActivePreset(data);
        const task = engine.resolveTask(item.outputKey, preset) || engine.resolveTask(item.displayName, preset);
        return task && task.enabled ? task : null;
    } catch {
        return null;
    }
}

function updateRunButton(root) {
    const btn = root.querySelector('.rv-run');
    if (!btn) return;
    if (state.busy) {
        btn.disabled = true;
        btn.textContent = '分析中…';
        btn.title = '正在执行分析任务';
        return;
    }
    btn.textContent = '分析';
    const item = findItem(state.curTaskId);
    const task = item ? findConfiguredTask(item) : null;
    btn.disabled = !task;
    btn.title = task
        ? `手动执行「${task.displayName}」分析任务`
        : (item ? '未找到对应的启用分析任务（可在创作者版面配置 outputKey / 任务名）' : '先选择一个分析条目');
}

function renderHeader(root) {
    const buckets = splitArchiveBuckets(state.entries);
    const counts = {
        scene: buckets.scene.length,
        history: buckets.history.length,
        fixed: buckets.fixed.length,
    };

    const segBar = root.querySelector('.rv-seg-bar');
    segBar?.querySelectorAll('.rv-seg').forEach((btn) => {
        const p = btn.getAttribute('data-page');
        btn.classList.toggle('active', p === state.curPage);
        const cntEl = btn.querySelector('.rv-seg-cnt');
        if (cntEl) cntEl.textContent = String(counts[p] || 0);
    });

    const titleEl = root.querySelector('.rv-title');
    const current = findItem(state.curTaskId);
    if (titleEl) titleEl.textContent = current ? current.displayName : '分析档案';

    const pillsEl = root.querySelector('.rv-pills-scroll');
    const dirBtn = root.querySelector('.rv-dir-btn');
    const gridPanel = root.querySelector('.rv-grid-panel');
    const list = buckets[state.curPage] || [];

    if (!list.length) {
        state.dirOpen = false;
        if (dirBtn) dirBtn.style.display = 'none';
        gridPanel?.classList.remove('open');
        const emptyTip = state.curPage === 'scene'
            ? '本回合暂未识别到在场角色'
            : (state.curPage === 'history' ? '暂无其他历史角色' : '暂无固定全局分析');
        if (pillsEl) pillsEl.innerHTML = `<span class="rv-pills-empty">${emptyTip}</span>`;
        updateRunButton(root);
        return buckets;
    }

    if (pillsEl) {
        pillsEl.innerHTML = list.map((t) => {
            const cls = 'rv-tab' + (t.id === state.curTaskId ? ' active' : '');
            return `<button type="button" class="${cls}" data-task="${h(t.id)}" title="${h(t.displayName)}">${h(t.label)}</button>`;
        }).join('');
    }

    if (list.length > 4) {
        if (dirBtn) {
            dirBtn.style.display = 'inline-flex';
            dirBtn.textContent = state.dirOpen ? '收起 ▴' : '名录 ▾';
        }
        gridPanel?.classList.toggle('open', state.dirOpen);
        if (state.dirOpen && gridPanel) {
            gridPanel.innerHTML = list.map((t) => {
                const cls = 'rv-grid-item' + (t.id === state.curTaskId ? ' active' : '');
                return `<button type="button" class="${cls}" data-task="${h(t.id)}" title="${h(t.displayName)}">${h(t.label)}</button>`;
            }).join('');
        }
    } else {
        state.dirOpen = false;
        if (dirBtn) dirBtn.style.display = 'none';
        gridPanel?.classList.remove('open');
    }

    const activePill = pillsEl?.querySelector('.rv-tab.active');
    if (activePill && typeof activePill.scrollIntoView === 'function') {
        try { activePill.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch { /* ignore */ }
    }

    updateRunButton(root);
    return buckets;
}

function renderBody(root) {
    const body = root.querySelector('.rv-body');
    if (!body) return;
    const item = findItem(state.curTaskId);
    if (!item) {
        body.innerHTML = `<div class="rv-empty">${state.bookName
            ? `当前聊天世界书「${h(state.bookName)}」里还没有可展示的 RUBY 分析记录。`
            : '当前聊天尚未绑定世界书，还没有可展示的 RUBY 分析记录。'}</div>`;
        return;
    }
    body.innerHTML = renderViewerHtml(item, item.wbContent);
}

function selectEntry(root, id) {
    const item = findItem(id);
    if (!item) return;
    state.curTaskId = item.id;
    renderHeader(root);
    renderBody(root);
    const body = root.querySelector('.rv-body');
    if (body) body.scrollTop = 0;
}

function switchPage(root, pageName) {
    state.curPage = pageName;
    state.dirOpen = false;
    const buckets = renderHeader(root);
    const list = buckets[state.curPage] || [];
    if (list.length && !list.some((t) => t.id === state.curTaskId)) {
        selectEntry(root, list[0].id);
    } else if (!list.length) {
        renderBody(root);
    }
}

function applyDefaultSelection(root) {
    const buckets = splitArchiveBuckets(state.entries);
    if (state.curTaskId && findItem(state.curTaskId)) {
        if (buckets.scene.some((t) => t.id === state.curTaskId)) state.curPage = 'scene';
        else if (buckets.fixed.some((t) => t.id === state.curTaskId)) state.curPage = 'fixed';
        else state.curPage = 'history';
        selectEntry(root, state.curTaskId);
        return;
    }
    if (buckets.scene.length) {
        state.curPage = 'scene';
        selectEntry(root, buckets.scene[0].id);
    } else if (buckets.history.length) {
        state.curPage = 'history';
        selectEntry(root, buckets.history[0].id);
    } else if (buckets.fixed.length) {
        state.curPage = 'fixed';
        selectEntry(root, buckets.fixed[0].id);
    } else {
        state.curTaskId = '';
        renderHeader(root);
        renderBody(root);
    }
}

async function runCurrentEntry(root) {
    if (state.busy) return;
    const item = findItem(state.curTaskId);
    if (!item) return;
    const task = findConfiguredTask(item);
    if (!task) {
        toast('未找到与当前条目对应的启用分析任务', 'warning');
        return;
    }
    state.busy = true;
    updateRunButton(root);
    try {
        await engine.forceRun('task', task.outputKey || task.displayName, {
            pureManual: !!config.getUi().pureManualRun,
        });
        state.dirty = true;
        await refreshArchiveTab();
    } catch (e) {
        warn('archive: run analysis failed', e);
        toast(e?.message || '分析执行失败', 'error');
    } finally {
        state.busy = false;
        const currentRoot = document.getElementById(VIEWER_ROOT_ID);
        if (currentRoot) updateRunButton(currentRoot);
    }
}

// ---------- 当前聊天世界书读取 ----------

function recordIndex(c, entriesObj) {
    try {
        const info = unified.getChatInfo(c);
        if (!info.chatKey) return;
        const list = unified.normalizeEntriesList(entriesObj);
        const idx = unified.loadIndex();
        const prev = idx[info.chatKey];
        if (!list.length && !prev) return;
        const titles = list.map((item) => item.title);
        if (prev && prev.entryCount === list.length
            && JSON.stringify(prev.entryTitles || []) === JSON.stringify(titles)) return;
        unified.upsertIntegrationIndex(c, entriesObj, '', Date.now());
    } catch (e) {
        warn('archive: record index failed', e);
    }
}

async function readCurrentArchiveBook() {
    await unified.waitForIdle();
    const c = ctx();
    const info = unified.getChatInfo(c);
    let bookName = '';
    try { bookName = await worldbook.getReadableChatBookName(); } catch { /* ignore */ }
    if (!bookName) bookName = String(c?.chatMetadata?.world_info || '').trim();
    let entries = null;
    if (bookName) {
        try { entries = await worldbook.readAllBookEntries(bookName); } catch { /* ignore */ }
    }
    const entriesObj = entries && typeof entries === 'object' ? entries : {};
    if (bookName) recordIndex(c, entriesObj);
    return { c, info, bookName, entries: entriesObj };
}

async function loadCurrentEntries() {
    const { c, bookName, entries } = await readCurrentArchiveBook();
    state.bookName = bookName || '';
    state.chatKey = unified.getChatInfo(c).chatKey;
    state.entries = buildArchiveEntries(entries);
    state.loadedAt = Date.now();
    state.dirty = false;
    return { bookName, entries };
}

// ---------- 查看器生命周期 ----------

export async function refreshArchiveTab() {
    if (typeof document === 'undefined') return;
    const root = document.getElementById(VIEWER_ROOT_ID);
    if (!root) return;
    ensureShell(root);
    try {
        await loadCurrentEntries();
    } catch (e) {
        warn('archive: load current book failed', e);
        state.entries = [];
        state.dirty = false;
        root.querySelector('.rv-body').innerHTML = `<div class="rv-empty">读取世界书失败：${h(e?.message || e)}</div>`;
        return;
    }
    if (!state.entries.length) {
        state.curTaskId = '';
        renderHeader(root);
        renderBody(root);
        return;
    }
    applyDefaultSelection(root);
}

export async function ensureArchiveTab() {
    if (typeof document === 'undefined') return;
    const root = document.getElementById(VIEWER_ROOT_ID);
    if (!root) return;
    ensureShell(root);
    const info = unified.getChatInfo(ctx());
    const needsLoad = state.dirty || !state.loadedAt || state.chatKey !== info.chatKey;
    if (needsLoad) {
        await refreshArchiveTab();
        return;
    }
    renderHeader(root);
    renderBody(root);
}

function isArchiveVisible() {
    try {
        const root = document.getElementById(VIEWER_ROOT_ID);
        if (!root) return false;
        const panel = document.getElementById('ra_panel');
        if (panel && panel.style.display === 'none') return false;
        const sub = root.closest('.sub-content');
        if (sub && sub.style.display === 'none') return false;
        return true;
    } catch {
        return false;
    }
}

function scheduleArchiveRefresh() {
    state.dirty = true;
    if (!isArchiveVisible()) return;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshArchiveTab();
    }, 180);
}

// ---------- 统一世界书管理中心（弹窗） ----------

function formatTime(ts) {
    if (!ts) return '尚未同步';
    try {
        return new Date(ts).toLocaleString('zh-CN', { hour12: false });
    } catch {
        return '';
    }
}

function syncOverlayViewport(el) {
    if (!el) return;
    try {
        const vv = window.visualViewport;
        const height = Math.round(vv ? vv.height : (window.innerHeight || document.documentElement?.clientHeight || 0));
        const width = Math.round(vv ? vv.width : (window.innerWidth || document.documentElement?.clientWidth || 0));
        const top = Math.round(vv ? vv.offsetTop : 0);
        const left = Math.round(vv ? vv.offsetLeft : 0);
        if (height > 120) {
            el.style.setProperty('top', `${top}px`, 'important');
            el.style.setProperty('height', `${height}px`, 'important');
            el.style.setProperty('min-height', `${height}px`, 'important');
            el.style.setProperty('max-height', `${height}px`, 'important');
        }
        if (width > 120) {
            el.style.setProperty('left', `${left}px`, 'important');
            el.style.setProperty('width', `${width}px`, 'important');
        }
    } catch { /* ignore */ }
}

function syncOpenManagerViewport() {
    const modal = document.getElementById(MANAGER_MODAL_ID);
    if (modal) syncOverlayViewport(modal);
}

function managerOpen() {
    return Boolean(document.getElementById(MANAGER_MODAL_ID));
}

/** 当前聊天是否正由统一书托管：只有此时「还原/同步/清空槽位」才有意义且不会误绑 */
function isUnifiedSlotChat() {
    const cfg = unified.getCfg();
    return cfg.enabled && String(ctx()?.chatMetadata?.world_info || '').trim() === cfg.bookName;
}

function refreshManagerToolAvailability(modal) {
    if (!modal) return;
    const usable = isUnifiedSlotChat();
    for (const key of ['detach-standalone', 'sync-now', 'clear-slot']) {
        const btn = modal.querySelector(`[data-rub="${key}"]`);
        if (!btn) continue;
        btn.disabled = !usable;
        btn.title = usable ? '' : '仅对已绑定统一世界书的存档可用（请先启用单书热切换并打开对应存档）';
        btn.style.opacity = usable ? '' : '0.45';
    }
}

function scheduleManagerRefresh() {
    if (!managerOpen() || managerTab !== 'overview') return;
    if (managerRefreshTimer) clearTimeout(managerRefreshTimer);
    managerRefreshTimer = setTimeout(() => {
        managerRefreshTimer = null;
        const modal = document.getElementById(MANAGER_MODAL_ID);
        if (modal && managerTab === 'overview') void renderOverviewTab(modal);
    }, 180);
}

export function closeManagerModal() {
    const modal = document.getElementById(MANAGER_MODAL_ID);
    if (modal) modal.remove();
}

export function openManagerModal() {
    if (typeof document === 'undefined') return;
    closeManagerModal();
    const cfg = unified.getCfg();
    const overlay = document.createElement('div');
    overlay.id = MANAGER_MODAL_ID;
    overlay.innerHTML = `
      <div class="rub-card">
        <div class="rub-header">
          <h3 class="rub-title">RUBY 统一世界书 · 管理中心</h3>
          <button type="button" class="rub-close" data-rub="close" aria-label="关闭">×</button>
        </div>

        <div class="rub-tabs">
          <button type="button" class="rub-tab ${managerTab === 'overview' ? 'active' : ''}" data-rub-tab="overview">整合总览</button>
          <button type="button" class="rub-tab ${managerTab === 'cleanup' ? 'active' : ''}" data-rub-tab="cleanup">旧书清理</button>
          <button type="button" class="rub-tab ${managerTab === 'settings' ? 'active' : ''}" data-rub-tab="settings">保护设置</button>
        </div>

        <div class="rub-body">
          <div class="rub-pane ${managerTab === 'overview' ? 'active' : ''}" data-rub-pane="overview">
            <div class="rub-stats">
              <div class="rub-stat-card">
                <div class="rub-stat-num" data-rub="stat-saves">0</div>
                <div class="rub-stat-label">已整合存档</div>
              </div>
              <div class="rub-stat-card">
                <div class="rub-stat-num" data-rub="stat-entries">0</div>
                <div class="rub-stat-label">累计分析条目</div>
              </div>
              <div class="rub-stat-card">
                <div class="rub-stat-num" data-rub="stat-migrated">0</div>
                <div class="rub-stat-label">已收编旧书</div>
              </div>
            </div>

            <div class="rub-box">
              <div class="rub-section-head">
                <div class="rub-section-label">当前存档已整合分析（点击可展开全文）</div>
                <button type="button" class="rub-btn-sm" data-rub="refresh-overview">刷新</button>
              </div>
              <div class="rub-status-line" data-rub="cur-head">加载中...</div>
              <div class="rub-muted" data-rub="cur-meta"></div>
              <div class="rub-list" data-rub="cur-entries"></div>
            </div>

            <div class="rub-box">
              <div class="rub-section-head">
                <div class="rub-section-label">全部已整合存档清单（已同步至酒馆服务端）</div>
              </div>
              <div class="rub-scroll-list" data-rub="all-saves"></div>
            </div>
          </div>

          <div class="rub-pane ${managerTab === 'cleanup' ? 'active' : ''}" data-rub-pane="cleanup">
            <div class="rub-box">
              <div class="rub-section-label">历史 RUBY 聊天世界书清理</div>
              <div class="rub-btn-row">
                <button type="button" class="rub-btn" data-rub="scan-old">扫描历史旧书</button>
                <button type="button" class="rub-btn rub-btn-danger" data-rub="delete-selected" disabled>删除已选旧书</button>
              </div>
              <div class="rub-muted" data-rub="scan-hint">点击“扫描历史旧书”可列出所有 ruby-xxx·剧情分析 旧书，默认只勾选确认无对应存档的孤儿书。</div>
              <div class="rub-scroll-list" data-rub="old-list"></div>
            </div>
          </div>

          <div class="rub-pane ${managerTab === 'settings' ? 'active' : ''}" data-rub-pane="settings">
            <div class="rub-box">
              <div class="rub-section-label">核心设置</div>
              <div class="rub-row">
                <label for="rub-enabled">启用单书热切换（多卡多档独立隔离）</label>
                <input id="rub-enabled" type="checkbox" ${cfg.enabled ? 'checked' : ''} />
              </div>
              <div class="rub-muted">关闭后，当前仍绑定统一书的存档会自动还原为一本独立聊天世界书；之后打开的其他存档也会在载入时逐个还原，不会继续共用同一本物理书。</div>
              <div class="rub-row">
                <label for="rub-migrate">打开旧存档时自动迁移旧 RUBY 聊天书</label>
                <input id="rub-migrate" type="checkbox" ${cfg.autoMigrateOldRuby ? 'checked' : ''} />
              </div>
              <div class="rub-row">
                <label for="rub-del-after">迁移落盘校验通过后自动删除原旧书</label>
                <input id="rub-del-after" type="checkbox" ${cfg.deleteOldAfterMigrate ? 'checked' : ''} />
              </div>
              <div class="rub-row">
                <label for="rub-protect">保护手动绑定的非 RUBY 聊天世界书</label>
                <input id="rub-protect" type="checkbox" ${cfg.protectCustomBook ? 'checked' : ''} />
              </div>
              <div class="rub-row">
                <label for="rub-show-qr">在输入区 QR 栏显示快捷按钮</label>
                <input id="rub-show-qr" type="checkbox" ${cfg.showQrBar ? 'checked' : ''} />
              </div>
              <div>
                <div class="rub-muted" style="margin-bottom:4px;">统一世界书名称</div>
                <input id="rub-bookname" class="rub-input" type="text" value="${h(cfg.bookName)}" />
              </div>
              <button type="button" class="rub-btn" data-rub="save-cfg">保存设置并立即生效</button>
            </div>

            <div class="rub-box">
              <div class="rub-section-label">数据保护与脱身工具</div>
              <div class="rub-muted">所有整合数据均保存在各聊天存档与酒馆服务端，覆盖更新插件不会丢失；也可以随时导出备份或一键还原成独立聊天世界书。</div>
              <div class="rub-btn-row">
                <button type="button" class="rub-btn" data-rub="export-backup">导出备份 JSON</button>
                <button type="button" class="rub-btn" data-rub="import-backup">导入恢复备份</button>
              </div>
              <input type="file" accept=".json" data-rub="backup-file" style="display:none !important;" />
              <button type="button" class="rub-btn" data-rub="detach-standalone">将当前存档还原为独立世界书</button>
              <div class="rub-btn-row">
                <button type="button" class="rub-btn" data-rub="sync-now">立即同步槽位</button>
                <button type="button" class="rub-btn rub-btn-danger" data-rub="clear-slot">清空当前槽位</button>
              </div>
            </div>
          </div>
        </div>
      </div>`;

    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeManagerModal();
    });
    overlay.querySelector('[data-rub="close"]')?.addEventListener('click', closeManagerModal);

    overlay.querySelectorAll('[data-rub-tab]').forEach((tabBtn) => {
        tabBtn.addEventListener('click', () => {
            const nextTab = tabBtn.getAttribute('data-rub-tab');
            if (!nextTab) return;
            managerTab = nextTab;
            overlay.querySelectorAll('[data-rub-tab]').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-rub-tab') === managerTab);
            });
            overlay.querySelectorAll('[data-rub-pane]').forEach((p) => {
                p.classList.toggle('active', p.getAttribute('data-rub-pane') === managerTab);
            });
            if (managerTab === 'overview') void renderOverviewTab(overlay);
        });
    });

    overlay.querySelector('[data-rub="refresh-overview"]')?.addEventListener('click', async () => {
        await unified.syncCurrentSlotFromBook(false);
        await renderOverviewTab(overlay);
        toast('已刷新整合总览', 'info');
    });

    overlay.querySelector('[data-rub="save-cfg"]')?.addEventListener('click', async () => {
        const next = {
            enabled: overlay.querySelector('#rub-enabled').checked,
            autoMigrateOldRuby: overlay.querySelector('#rub-migrate').checked,
            deleteOldAfterMigrate: overlay.querySelector('#rub-del-after').checked,
            protectCustomBook: overlay.querySelector('#rub-protect').checked,
            showQrBar: overlay.querySelector('#rub-show-qr').checked,
            bookName: overlay.querySelector('#rub-bookname').value.trim() || unified.DEFAULT_CFG.bookName,
        };
        unified.saveCfg(next);
        toast('设置已保存并同步到服务端', 'success');
        await unified.activateCurrentChat('manual_save');
        refreshQuickBar();
        refreshManagerToolAvailability(overlay);
        state.dirty = true;
        if (managerTab === 'overview') void renderOverviewTab(overlay);
    });

    overlay.querySelector('[data-rub="export-backup"]')?.addEventListener('click', async () => {
        await unified.exportBackupJson();
    });

    const fileInput = overlay.querySelector('[data-rub="backup-file"]');
    overlay.querySelector('[data-rub="import-backup"]')?.addEventListener('click', () => {
        if (!fileInput) return;
        fileInput.value = '';
        fileInput.click();
    });
    fileInput?.addEventListener('change', async () => {
        const f = fileInput.files?.[0];
        if (f) await unified.importBackupJson(f);
        state.dirty = true;
        refreshQuickBar();
        refreshManagerToolAvailability(overlay);
        if (managerTab === 'overview') void renderOverviewTab(overlay);
    });

    overlay.querySelector('[data-rub="detach-standalone"]')?.addEventListener('click', async () => {
        if (!isUnifiedSlotChat()) {
            toast('当前存档未绑定统一世界书，无需还原独立书', 'warning');
            return;
        }
        if (!window.confirm('确定将当前存档的 RUBY 分析还原为一本独立聊天世界书吗？（还原后本存档将脱离单书托管，不再受开关影响）')) return;
        await unified.detachCurrentSaveToStandaloneBook();
        refreshManagerToolAvailability(overlay);
        state.dirty = true;
    });

    overlay.querySelector('[data-rub="sync-now"]')?.addEventListener('click', async () => {
        if (!isUnifiedSlotChat()) {
            toast('当前存档未绑定统一世界书，无法同步槽位', 'warning');
            return;
        }
        await unified.syncCurrentSlotFromBook(true);
        refreshManagerToolAvailability(overlay);
        state.dirty = true;
    });

    overlay.querySelector('[data-rub="clear-slot"]')?.addEventListener('click', async () => {
        if (!isUnifiedSlotChat()) {
            toast('当前存档未绑定统一世界书，无法清空槽位', 'warning');
            return;
        }
        if (!window.confirm('确定清空当前聊天存档的 RUBY 槽位吗？（仅影响当前存档，其他存档不受影响）')) return;
        await unified.clearCurrentSlot();
        refreshManagerToolAvailability(overlay);
        state.dirty = true;
        if (managerTab === 'overview') void renderOverviewTab(overlay);
    });

    const scanBtn = overlay.querySelector('[data-rub="scan-old"]');
    const delBtn = overlay.querySelector('[data-rub="delete-selected"]');
    const hintEl = overlay.querySelector('[data-rub="scan-hint"]');
    const listEl = overlay.querySelector('[data-rub="old-list"]');

    scanBtn?.addEventListener('click', async () => {
        scanBtn.disabled = true;
        hintEl.textContent = '正在扫描世界书列表...';
        listEl.innerHTML = '';
        try {
            const items = await unified.scanOldRubyBooks();
            if (!items.length) {
                hintEl.textContent = '未发现任何历史 RUBY 聊天世界书，列表很干净。';
                delBtn.disabled = true;
                return;
            }
            const orphanCount = items.filter((i) => i.orphan === true).length;
            hintEl.textContent = `共发现 ${items.length} 本旧书（其中 ${orphanCount} 本确认无对应存档，已默认勾选孤儿书）。`;
            for (const item of items) {
                const row = document.createElement('label');
                row.className = 'rub-item';
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.value = item.name;
                cb.checked = item.orphan === true;
                const span = document.createElement('span');
                span.style.flex = '1';
                span.textContent = item.name;
                row.appendChild(cb);
                row.appendChild(span);
                if (item.orphan === true) {
                    const tag = document.createElement('span');
                    tag.className = 'rub-badge rub-badge-red';
                    tag.textContent = '孤儿书';
                    row.appendChild(tag);
                } else if (item.orphan === false) {
                    const tag = document.createElement('span');
                    tag.className = 'rub-badge rub-badge-green';
                    tag.textContent = '有存档';
                    row.appendChild(tag);
                }
                listEl.appendChild(row);
            }
            delBtn.disabled = false;
        } catch (e) {
            hintEl.textContent = `扫描失败：${e.message || e}`;
        } finally {
            scanBtn.disabled = false;
        }
    });

    delBtn?.addEventListener('click', async () => {
        const checked = Array.from(listEl.querySelectorAll('input[type="checkbox"]:checked')).map((el) => el.value);
        if (!checked.length) {
            toast('请先勾选要删除的旧书', 'warning');
            return;
        }
        if (!window.confirm(`确定永久删除选中的 ${checked.length} 本历史 RUBY 世界书吗？`)) return;
        delBtn.disabled = true;
        let ok = 0;
        let fail = 0;
        for (const name of checked) {
            try {
                await unified.deleteWorldBook(name);
                ok++;
            } catch (e) {
                warn('archive: delete book failed', name, e);
                fail++;
            }
        }
        toast(`已删除 ${ok} 本旧书${fail ? `，失败/跳过 ${fail} 本` : ''}`, fail ? 'warning' : 'success');
        state.dirty = true;
        scanBtn.click();
    });

    refreshManagerToolAvailability(overlay);
    document.body.appendChild(overlay);
    syncOverlayViewport(overlay);
    if (managerTab === 'overview') void renderOverviewTab(overlay);
}

async function renderOverviewTab(modal) {
    if (!modal) return;
    const { c, info, bookName, entries } = await readCurrentArchiveBook();
    const currentEntries = unified.normalizeEntriesList(entries);
    const snap = c?.chatMetadata?.[unified.SNAPSHOT_KEY];
    const bound = String(c?.chatMetadata?.world_info || '').trim() || bookName || '未绑定';

    const idx = unified.loadIndex();
    const saves = Object.values(idx).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const totalSaves = saves.length;
    const totalEntries = saves.reduce((sum, s) => sum + (Number(s.entryCount) || 0), 0);
    const migratedCount = saves.filter((s) => Boolean(s.migratedFrom)).length;

    const elStatSaves = modal.querySelector('[data-rub="stat-saves"]');
    const elStatEntries = modal.querySelector('[data-rub="stat-entries"]');
    const elStatMigrated = modal.querySelector('[data-rub="stat-migrated"]');
    if (elStatSaves) elStatSaves.textContent = String(totalSaves);
    if (elStatEntries) elStatEntries.textContent = String(totalEntries);
    if (elStatMigrated) elStatMigrated.textContent = String(migratedCount);

    const cfg = unified.getCfg();
    const elCurHead = modal.querySelector('[data-rub="cur-head"]');
    const elCurMeta = modal.querySelector('[data-rub="cur-meta"]');
    if (elCurHead) {
        elCurHead.textContent = info.chatKey
            ? `${info.charName} · ${cfg.enabled ? '统一书模式' : '每聊天独立书'} · ${bookName || '未绑定世界书'}（${currentEntries.length} 条）`
            : '当前未打开具体聊天存档';
    }
    if (elCurMeta) {
        const fromTip = snap?.migratedFrom ? ` ｜ 源自旧书：${snap.migratedFrom}` : '';
        elCurMeta.textContent = `绑定书：${bound}${fromTip} ｜ 同步：${formatTime(snap?.updatedAt || unified.getLastStatus().updatedAt)}`;
    }

    const curListEl = modal.querySelector('[data-rub="cur-entries"]');
    if (curListEl) {
        if (!info.chatKey) {
            curListEl.innerHTML = '<div class="rub-muted">进入任意角色卡聊天后，这里会列出当前存档的所有 RUBY 分析条目。</div>';
        } else if (!currentEntries.length) {
            curListEl.innerHTML = '<div class="rub-muted">当前存档暂无 RUBY 分析条目（等 RUBY 跑完一轮分析后会自动收录到这里）。</div>';
        } else {
            curListEl.innerHTML = currentEntries.map((item) => {
                const badgeClass = item.disabled
                    ? 'rub-badge-off'
                    : (item.constant ? 'rub-badge-blue' : 'rub-badge-green');
                const badgeText = item.disabled
                    ? '已关闭'
                    : (item.constant ? '蓝灯常驻' : '绿灯触发');
                const keysLine = item.keys.length ? `关键词：${h(item.keys.join(' / '))}` : '无触发关键词';
                return `
                <div class="rub-entry">
                  <div class="rub-entry-head" data-rub-toggle-entry="1">
                    <div class="rub-entry-title">${h(item.title)}</div>
                    <div class="rub-entry-meta">
                      <span class="rub-muted">${item.charCount}字</span>
                      <span class="rub-badge ${badgeClass}">${badgeText}</span>
                    </div>
                  </div>
                  <div class="rub-entry-body">
                    <div class="rub-muted" style="margin-top:6px;">${keysLine} ｜ 排序 ${item.order}</div>
                    <div class="rub-entry-content">${h(item.content || '（空内容）')}</div>
                  </div>
                </div>`;
            }).join('');

            curListEl.querySelectorAll('[data-rub-toggle-entry="1"]').forEach((head) => {
                head.addEventListener('click', () => {
                    head.parentElement?.classList.toggle('open');
                });
            });
        }
    }

    const savesListEl = modal.querySelector('[data-rub="all-saves"]');
    if (savesListEl) {
        if (!saves.length) {
            savesListEl.innerHTML = '<div class="rub-muted">还没有存档记录。打开任意聊天并查看分析档案后会自动登记在这里。</div>';
        } else {
            savesListEl.innerHTML = saves.map((s) => {
                const isCur = Boolean(info.chatKey && s.chatKey === info.chatKey);
                const titles = Array.isArray(s.entryTitles) ? s.entryTitles : [];
                const chipsHtml = titles.length
                    ? titles.map((t) => `<span class="rub-chip">${h(t)}</span>`).join('')
                    : '<span class="rub-muted">暂无条目</span>';
                const srcLine = s.migratedFrom
                    ? `<div class="rub-muted">整合来源：旧书「${h(s.migratedFrom)}」</div>`
                    : `<div class="rub-muted">整合来源：${cfg.enabled ? '统一槽位直接写入' : '每聊天独立世界书'}</div>`;
                return `
                <div class="rub-save-card ${isCur ? 'is-current' : ''}">
                  <div class="rub-section-head">
                    <div class="rub-entry-title">${h(s.charName || '未命名角色')}</div>
                    <div class="rub-entry-meta">
                      ${isCur ? '<span class="rub-badge rub-badge-gold">当前存档</span>' : ''}
                      <span class="rub-badge rub-badge-green">${Number(s.entryCount) || 0} 条</span>
                      ${!isCur ? `<button type="button" class="rub-btn-sm" data-rub-rm-idx="${h(s.chatKey)}">移除</button>` : ''}
                    </div>
                  </div>
                  <div class="rub-muted">存档：${h(s.chatId || s.chatKey)} ｜ ${formatTime(s.updatedAt)}</div>
                  ${srcLine}
                  <div class="rub-chips">${chipsHtml}</div>
                </div>`;
            }).join('');

            savesListEl.querySelectorAll('[data-rub-rm-idx]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const key = btn.getAttribute('data-rub-rm-idx');
                    if (!key) return;
                    unified.removeIndexRecord(key);
                    void renderOverviewTab(modal);
                });
            });
        }
    }
}

// ---------- 输入区 QR 栏快捷入口 ----------

function placeQuickBar() {
    if (!quickBarEl) return;
    const form = document.querySelector('#send_form');
    if (!form) return;
    const pluginBar = form.querySelector('#ruby_qr_bar');
    const stBar = form.querySelector('#qr--bar');
    const anchor = (pluginBar && pluginBar.parentElement === form)
        ? pluginBar
        : ((stBar && stBar.parentElement === form) ? stBar : null);

    if (anchor) {
        if (anchor.nextElementSibling !== quickBarEl) anchor.insertAdjacentElement('afterend', quickBarEl);
    } else if (quickBarEl.parentElement !== form) {
        form.insertBefore(quickBarEl, form.firstChild);
    }
}

function ensureQuickBar() {
    if (quickBarEl) return;
    if (typeof document === 'undefined') return;
    const form = document.querySelector('#send_form');
    if (!form) {
        if (!quickBarRetry) quickBarRetry = setTimeout(() => { quickBarRetry = null; ensureQuickBar(); }, 1000);
        return;
    }

    quickBarEl = document.createElement('div');
    quickBarEl.id = QUICK_BAR_ID;
    quickBarEl.innerHTML = `
        <button type="button" class="ra-qr-btn" data-ra-qr="viewer" title="打开分析档案（玩家版面）">
          <span class="ra-qr-dot" data-state="idle"></span>分析档案
        </button>
        <button type="button" class="ra-qr-btn" data-ra-qr="manager" title="打开 RUBY 统一世界书管理中心">统一书</button>`;
    quickBarEl.querySelector('[data-ra-qr="viewer"]')?.addEventListener('click', () => {
        try { window.dispatchEvent(new CustomEvent('ruby:open-archive-tab')); } catch { /* ignore */ }
    });
    quickBarEl.querySelector('[data-ra-qr="manager"]')?.addEventListener('click', () => openManagerModal());

    placeQuickBar();
    updateQuickBarState();

    if (!quickBarObserver) {
        quickBarObserver = new MutationObserver(() => placeQuickBar());
        quickBarObserver.observe(form, { childList: true });
    }
}

export function refreshQuickBar() {
    if (typeof document === 'undefined') return;
    const cfg = unified.getCfg();
    if (!cfg.showQrBar) {
        if (quickBarEl) quickBarEl.classList.add('hidden');
        return;
    }
    ensureQuickBar();
    if (!quickBarEl) return;
    quickBarEl.classList.remove('hidden');
    placeQuickBar();
    updateQuickBarState();
}

function updateQuickBarState() {
    if (!quickBarEl) return;
    const status = unified.getLastStatus();
    const dot = quickBarEl.querySelector('.ra-qr-dot');
    if (dot) dot.setAttribute('data-state', status.state || 'idle');
    const viewerBtn = quickBarEl.querySelector('[data-ra-qr="viewer"]');
    const managerBtn = quickBarEl.querySelector('[data-ra-qr="manager"]');
    if (viewerBtn) viewerBtn.title = `打开分析档案（${status.message || '就绪'}）`;
    if (managerBtn) managerBtn.title = `打开 RUBY 统一世界书管理中心（当前槽位 ${status.entryCount || 0} 条）`;
}

// ---------- 启动 ----------

export function initArchive() {
    if (initialized) return;
    initialized = true;

    state.mode = loadSavedViewerMode();
    state.dirty = true;

    unified.onStatusChange(() => {
        refreshQuickBar();
        scheduleManagerRefresh();
        if (managerOpen()) return;
        scheduleArchiveRefresh();
    });
    unified.onConfigChange(() => {
        refreshQuickBar();
        state.dirty = true;
        scheduleArchiveRefresh();
    });

    const c = ctx();
    const es = c?.eventSource;
    const et = c?.eventTypes;
    if (es && et?.CHAT_CHANGED) {
        es.on(et.CHAT_CHANGED, () => {
            state.chatKey = '';
            state.curTaskId = '';
            state.curPage = 'scene';
            state.dirOpen = false;
            scheduleArchiveRefresh();
            scheduleManagerRefresh();
        });
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('ruby:chatbooks-changed', () => {
            state.dirty = true;
            scheduleArchiveRefresh();
            scheduleManagerRefresh();
        });
        window.addEventListener('resize', syncOpenManagerViewport);
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', syncOpenManagerViewport);
            window.visualViewport.addEventListener('scroll', syncOpenManagerViewport);
        }
    }

    refreshQuickBar();
}
