import { ctx, log, h } from './env.js';
import * as config from './config.js';
import * as scheduler from './scheduler.js';
import * as jailbreak from './jailbreak.js';
import * as engine from './engine.js';
import * as ai from './ai.js';
import * as worldbook from './worldbook.js';
import * as archive from './archive.js';
import * as cardwriter from './cardwriter.js';
import { agentController } from './agent-controller.js';
import { renderAgentControls } from './agent-panel.js';
import { countAiReplies, getLittleWhiteBoxSummary, getShujukuBoundary, getYuzukiStatus, getBaibaibookStatus, ordinalForIndex, getLastOutputSnapshot } from './reader.js';
import { isDarkMode } from './settings.js';
import { BUILTIN_REFERENCES, findShadowingKey } from './builtin-refs.js';
import * as director from './director.js';
import { getCardScripts, getCardScript } from './script-registry.js';

const PANEL_ID = 'ra_panel';
let agentPanelCleanup = null;
let agentModeCleanup = null;
const UI_STATE_KEY = 'ruby_analyzer_ui_state';

const $ = (id) => document.getElementById(id);
const on = (el, ev, cb) => el && el.addEventListener(ev, cb);

const ui = {
    mode: 'player',
    scriptId: '',
    playerSub: 'main',
    creatorSub: 'refs',
    editingPresetId: null,
    refs: [],
    tasks: [],
    nextTaskId: 1,
    tags: [],
    jailbreakItems: [],
    scannedKeys: [],
    scanMode: false,
    refAddedCollapsed: true,
    refFilter: '',
    taskPromptFilters: {},
    expandedTasks: new Set(),
    collapsedJb: new Set(),
    importedTemplateName: '',
    directorViewActive: false,
    director: null,
};

let panelBuilt = false;
let interactionsBound = false;

const hashString = (input) => {
    let hash = 2166136261;
    const str = String(input || '');
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    return (hash >>> 0).toString(36);
};

const buildAutoVarName = (entryKey, usedSet = new Set()) => {
    const key = String(entryKey || '').trim();
    let base = key.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!base) base = 'item';
    const hash = hashString(key).slice(0, 6);
    let candidate = `ref_${base}_${hash}`;
    let idx = 2;
    while (usedSet.has(candidate)) {
        candidate = `ref_${base}_${hash}_${idx++}`;
    }
    usedSet.add(candidate);
    return candidate;
};

const normalizeKeyword = (s) => String(s || '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');

const isKeywordSimilar = (a, b) => {
    const na = normalizeKeyword(a);
    const nb = normalizeKeyword(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    if (na.length >= 2 && nb.length >= 2) {
        return na.includes(nb) || nb.includes(na);
    }
    return false;
};

function saveUIState() {
    const state = {
        mode: ui.mode,
        playerSub: ui.playerSub,
        creatorSub: ui.creatorSub,
    };
    try { localStorage.setItem(UI_STATE_KEY, JSON.stringify(state)); } catch { /* storage unavailable */ }
}

function loadUIState() {
    try {
        const saved = localStorage.getItem(UI_STATE_KEY);
        return saved ? JSON.parse(saved) : null;
    } catch { return null; }
}

function withConfigData(mutator) {
    const { data } = config.resolveConfig();
    mutator(data);
    config.saveConfigData(data);
    config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
    // 广播配置变更：QR 栏快捷按钮等外围 UI 据此重建（任务增删、方案切换、绑定变化）
    try { window.dispatchEvent(new CustomEvent('ruby:config-changed')); } catch { /* 事件失败不影响保存 */ }
}

/** 全局破限加载：优先从全局 UI 设置读取（源真相），回退到配置层数据。
 *  破限保存为全局设置后，切换预设/角色卡不会丢失；同步到配置层数据确保引擎读到正确值。
 *  旧版默认无感迁移：全局破限与旧默认完全一致（从未自定义过）→ 升级为新默认并回写全局存储。 */
function loadJailbreakItemsGlobal(data) {
    const uiCfg = config.getUi();
    const globalJb = uiCfg.jailbreak;
    if (globalJb && Array.isArray(globalJb.items) && globalJb.items.length > 0) {
        const { items: migratedItems, migrated } = jailbreak.migrateLegacyItems(globalJb.items);
        if (migrated) {
            config.saveUi({ jailbreak: { items: migratedItems } });
            window.toastr?.info?.('已将旧版默认破限无感升级为 ACU 通用架构（检测到破限从未自定义过）');
        }
        const items = migrated ? migratedItems : jailbreak.normalizeJailbreakConfig(globalJb).items;
        // 同步到配置层数据，确保引擎在任何角色卡上都能读到正确的破限
        const dataJbStr = JSON.stringify(data.jailbreak?.items || []);
        const globalJbStr = JSON.stringify(items);
        if (dataJbStr !== globalJbStr) {
            data.jailbreak = { items };
            config.saveConfigData(data);
            config.flushCardPersistNow().catch(() => { /* 非关键同步 */ });
        }
        return items;
    }
    // 无全局破限时回退到配置层数据（可能为角色卡旧版存储或默认值；旧默认在此路径同样无感迁移）
    return jailbreak.getJailbreakItems(data);
}

function getEditingPreset(data) {
    const cfgData = data || config.resolveConfig().data;
    const preset = cfgData.presets.find((p) => p.id === ui.editingPresetId);
    return preset || config.getActivePreset(cfgData);
}

function activePositionsOf(task) {
    const raw = Array.isArray(task.cyclePositions) && task.cyclePositions.length > 0
        ? task.cyclePositions
        : (task.cyclePosition || task.triggerFloor ? [task.cyclePosition || task.triggerFloor] : []);
    return raw.filter((n) => n > 0);
}

/**
 * 当前激活方案下，当前角色卡是否存在"会实际执行"的启用任务
 * （含开局任务）。无任务时不应触碰聊天世界书——避免一打开面板
 * 就生成空的 RUBY 聊天世界书。
 */
function hasRunnableTasks(data) {
    const cfgData = data || config.resolveConfig().data;
    const preset = config.getActivePreset(cfgData);
    const identity = config.getCharacterIdentity();
    if (!identity) return false;
    if (preset.startupTask?.enabled && scheduler.taskMatchesCharacter(preset.startupTask, identity)) return true;
    return (preset.tasks || []).some((t) => t.enabled && scheduler.taskMatchesCharacter(t, identity));
}

/** 仅在存在启用任务时才重建引擎；无任务时保持待机，避免创建聊天世界书 */
function reinitEngineIfNeeded() {
    if (hasRunnableTasks()) {
        engine.reinit();
    } else {
        log('skip engine.reinit: 当前方案无启用任务，保持待机（不生成聊天世界书）');
    }
}

export function openPanel(mode) {
    buildPanel();
    const root = $(PANEL_ID);
    if (!root) return;
    if (mode) {
        const tab = root.querySelector(`.mode-tab[data-mode="${mode}"]`);
        if (tab) tab.click();
    }
    refreshAll({ refreshScripts: !mode && ui.mode === 'scripts' });
    if (mode === 'cardwriter') renderCardWriterTab();
    root.style.display = 'flex';
}

export function closePanel() {
    const root = $(PANEL_ID);
    if (root) root.style.display = 'none';
}

export function isPanelOpen() {
    const root = $(PANEL_ID);
    return !!root && root.style.display !== 'none';
}

/** 主题切换按钮：🌙=当前白天（点击进黑夜） ☀️=当前黑夜（点击回白天） */
function updateThemeButton() {
    const btn = $('ra_theme_toggle');
    if (btn) btn.textContent = isDarkMode() ? '☀️' : '🌙';
}

function refreshAll({ refreshScripts = false } = {}) {
    updateThemeButton();
    const { data, layer, source } = config.resolveConfig();
    if (!ui.editingPresetId || !data.presets.some((p) => p.id === ui.editingPresetId)) {
        ui.editingPresetId = data.activePresetId || data.presets[0]?.id;
    }
    renderStatus(layer, source);
    renderPresetDisplay(data, layer);
    renderManualButtons(data, layer);
    renderSchedule(data, layer);
    checkEntryStatus(data);
    renderPresetList(data);
    loadApiTab(data);
    ui.jailbreakItems = loadJailbreakItemsGlobal(data);
    renderJailbreakItems();
    ui.tags = [...(data.customContentTags || [])];
    renderTagsList();
    renderSummaryProviders(data);
    void archive.ensureArchiveTab();
    renderFormatMarks(data);
    const unlimitedEl = $('ra_unlimited_chars');
    if (unlimitedEl) unlimitedEl.checked = data.unlimitedInputChars === true;
    renderSchemeTabs();
    loadSchemeToUI(ui.editingPresetId);
    ui.refs = getEditingPreset(data).referencePool ? [...getEditingPreset(data).referencePool] : [];
    renderRefPool();
    renderBindingTab(layer);
    renderPresetSummary();
    if (refreshScripts && ui.mode === 'scripts') renderScriptPanel();
}

function buildPanel() {
    if (panelBuilt && $(PANEL_ID)) return;
    agentPanelCleanup?.();
    agentModeCleanup?.();
    if ($(PANEL_ID)) $(PANEL_ID).remove();

    const root = document.createElement('div');
    root.id = PANEL_ID;
    root.innerHTML = buildShellHtml();
    document.body.appendChild(root);
    panelBuilt = true;

    wireTabs(root);
    wireGlobalInteractions();
    wirePlayerSections();
    wireJailbreakControls();
    wireTagControls();
    wireRefPoolControls();
    wireTaskControls();
    wireDirectorControls();
    wireBindingControls();
    wireFormatMarks();
    wirePresetIoControls();
    wireCardWriterControls(root);

    on($('ra_close'), 'click', closePanel);
    root.querySelector('.ra-mask')?.addEventListener('click', closePanel);
    on($('ra_theme_toggle'), 'click', () => {
        const next = !isDarkMode();
        config.saveUi({ darkMode: next });
        window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
        updateThemeButton();
    });
    updateThemeButton();
}

function buildShellHtml() {
    return `
    <div class="ra-mask"></div>
    <div class="card">
        <div class="title-bar">
            <div>
                <h1>◆ RUBY 角色分析系统 ◆</h1>
                <div class="subtitle">Ruby Universal Bot Yield - 独立分析扩展</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
                <button id="ra_theme_toggle" class="close-btn" title="切换黑夜/白天模式">🌙</button>
                <button id="ra_close" class="close-btn">✕ 关闭</button>
            </div>
        </div>

        <div class="mode-tabs">
            <div class="mode-tab player active" data-mode="player">🎮 玩家版面</div>
            <div class="mode-tab scripts" data-mode="scripts">🧩 脚本</div>
            <div class="mode-tab creator active" data-mode="creator">🛠️ 创作者版面</div>
            <div class="mode-tab cardwriter" data-mode="cardwriter">✍️ 写卡</div>
        </div>

        <div class="body">
            <div class="panel-content active" data-panel="player">
                <div class="sub-tabs">
                    <div class="sub-tab active" data-sub="main">📊 主面板</div>
                    <div class="sub-tab" data-sub="presets">🎯 配置方案</div>
                    <div class="sub-tab" data-sub="api">⚙️ API设置</div>
                    <div class="sub-tab" data-sub="jailbreak">🧩 自定义破限</div>
                    <div class="sub-tab" data-sub="tags">🏷️ 正文标签</div>
                    <div class="sub-tab" data-sub="summary">📋 总结接口</div>
                    <div class="sub-tab" data-sub="archive">📖 分析档案</div>
                </div>

                <div class="sub-content active" data-subcontent="main" style="padding:16px;">
                    <div class="form-section">
                        <div class="form-header red">■ 系统状态</div>
                        <div class="form-body"><div id="ra_status" class="status-box">检查中...</div></div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ 当前配置方案</div>
                        <div class="form-body">
                            <div id="ra_current_preset" class="status-box" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ 手动执行分析</div>
                        <div class="form-body">
                            <div style="margin-bottom:6px;display:flex;gap:16px;flex-wrap:wrap;">
                                <label class="inline" style="cursor:pointer;" title="纯手动分析：开启后周期/导演两条自动更新整体暂停——新AI回复不再自动触发分析，手动执行走独立手动流（独立书签、不计入导演迭代统计）；关闭后自动调度从当下恢复（不回放暂停期间的欠账），手动执行回到补充模式（与自动流共享阅读进度）">
                                    <input type="checkbox" id="ra_pure_manual"> <span style="font-size:12px;color:#888;">纯手动分析</span>
                                </label>
                                <label class="inline" style="cursor:pointer;" title="忽略最新一层：RUBY读取时最新一条AI回复（及其后你新输入的消息）不读也不计数——最新楼被截断/失败时不会被算作已分析，留到下一次分析再读，避免坏楼层污染结果">
                                    <input type="checkbox" id="ra_ignore_latest"> <span style="font-size:12px;color:#888;">忽略最新一层</span>
                                </label>
                                <span class="inline" title="显示位置：悬浮球=屏幕浮动圆球（可拖拽）；QR栏=在输入框上方的快捷回复栏区域显示一个 RUBY 主按钮（状态点＋开面板，悬浮球自动隐藏）">
                                    <span style="font-size:12px;color:#888;">显示位置</span>
                                    <span class="ra-seg" id="ra_entry_mode_seg" role="group" aria-label="显示位置">
                                        <button type="button" class="ra-seg-btn" data-mode="orb">悬浮球</button>
                                        <button type="button" class="ra-seg-btn" data-mode="qrbar">QR栏</button>
                                    </span>
                                </span>
                            </div>
                            <div id="ra_pure_manual_tip" class="tip" style="margin:0 0 8px;"></div>
                            <div id="ra_manual_buttons" style="display:flex;flex-wrap:wrap;gap:10px;"><span>加载中...</span></div>
                            <div style="margin-top:12px;padding:8px 10px;border:1.5px dashed #C41E3A;border-radius:6px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                                <button id="ra_director_reset" class="btn red small">🧹 清除导演计划并重排</button>
                                <span style="font-size:12px;color:#888;">排障工具——作废当前导演计划（待触发任务全部作废）并让导演按当前正文立即重新规划；导演卡死、计划异常、任务不触发时使用</span>
                            </div>
                            <div style="margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                                <button id="ra_restore_snapshot" class="btn outline small" title="把最近一次分析任务写入输出条目之前的内容恢复回去——分析出错覆盖了好结果时用">⏪ 恢复上一层快照</button>
                                <span id="ra_restore_snapshot_info" style="font-size:12px;color:#888;"></span>
                            </div>
                            <div class="tip">点击按钮可强制执行对应的分析任务，不受楼层限制；手动执行不会打断后台自动周期。</div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ 任务触发时间表</div>
                        <div class="form-body">
                            <div id="ra_schedule" class="status-box">暂无任务</div>
                            <div class="tip">⚠️ 楼层仅计算AI回复消息，用户消息不计入</div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ 条目状态检查</div>
                        <div class="form-body"><div id="ra_entries" class="status-box">检查中...</div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="presets" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ 可用配置方案</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:16px;">
                                🎯 <strong>配置方案</strong>：创作者可以预设多套不同的任务配置，您可以根据需要切换。<br>
                                切换方案后，分析任务会按新方案的设定执行。
                            </div>
                            <div id="ra_preset_list" style="display:flex;flex-direction:column;gap:12px;"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ 当前方案详情</div>
                        <div class="form-body"><div id="ra_preset_detail" class="status-box"></div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="api" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ API 渠道</div>
                        <div class="form-body">
                            <div class="form-row">
                                <span class="form-label">渠道选择</span>
                                <select id="ra_api_provider" class="w200">
                                    <option value="main">酒馆主API（沿用当前连接）</option>
                                    <option value="deepseek">DeepSeek 官方 API（只需填写 API Key）</option>
                                    <option value="opencode-go">OpenCode Go 官方套餐</option>
                                    <option value="custom">自定义 OpenAI 兼容端点</option>
                                </select>
                            </div>
                            <div class="form-row" id="ra_api_url_wrap">
                                <span class="form-label">API地址</span>
                                <input id="ra_api_url" class="w320" placeholder="https://api.openai.com/v1 或 https://api.deepseek.com/beta">
                            </div>
                            <div class="form-row" id="ra_api_key_wrap">
                                <span class="form-label">API密钥</span>
                                <input id="ra_api_key" class="w320" type="password" placeholder="仅保存在本地，绝不随角色卡导出">
                            </div>
                            <div class="form-row" id="ra_api_model_wrap">
                                <span class="form-label">模型名称</span>
                                <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                                    <input id="ra_api_model_text" class="w250" placeholder="如 deepseek-chat / gpt-4o-mini（可自由填写）">
                                    <select id="ra_api_model_select" class="w250 hidden" title="从已拉取的列表快捷选择；不想要列表值时直接在左侧输入框自由填写"></select>
                                    <button id="ra_api_connect" class="btn outline small">连接/拉取模型</button>
                                </span>
                            </div>
                            <div class="form-row">
                                <span class="form-label">选项</span>
                                <span class="form-value" style="display:flex;gap:16px;flex-wrap:wrap;">
                                    <label class="inline" id="ra_api_stream_label" title="此开关仅控制自定义端点的请求方式；主API的流式与否由酒馆自身机制按当前后端决定，RUBY 不干预"><input type="checkbox" id="ra_api_stream" checked> 流式传输</label>
                                    <label class="inline" id="ra_api_thinking_label" title="只控制 DeepSeek 官方 API 的推理模式，默认关闭（thinking.type=disabled），勾选后启用（enabled）。与 reasoning_content 回传是两件事；RUBY 会自动保留并回传助手推理字段，无需打开此开关来修复缺失字段错误。"><input type="checkbox" id="ra_api_thinking"> 启用推理模式（DeepSeek）</label>
                                    <label class="inline"><input type="checkbox" id="ra_notify" checked> 分析进度提示</label>
                                    <label class="inline" title="控制悬浮球显隐；若玩家页「入口样式」选了 QR 栏，则入口由 QR 栏按钮行接管，此开关不生效"><input type="checkbox" id="ra_orb_show" checked> 显示悬浮球</label>
                                </span>
                            </div>
                            <div class="form-row" id="ra_dir_api_wrap" style="flex-direction:column;align-items:stretch;gap:8px;border:1.5px dashed #bbb;border-radius:6px;padding:10px 12px;">
                                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                                    <label class="inline" id="ra_dir_api_toggle_label" style="font-weight:700;">
                                        <input type="checkbox" id="ra_dir_api_enabled"> 🎬 独立导演API
                                    </label>
                                    <span class="director-help" data-help="导演是整个系统里最吃智商的一环——它要理解剧情走向、权衡任务优先级、规划触发节奏。分析任务用便宜快速的模型完全没问题，导演建议换成智商更高的模型（更强的推理模型），排期质量会明显提升。勾选后默认复制当前 RUBY API 的地址与密钥，只需重选模型；地址/密钥必要时也可编辑。传输方式（流式与否）完全沿用 RUBY 基础 API 设置。">?</span>
                                    <span id="ra_dir_api_hint" class="hidden" style="font-size:11px;color:#C41E3A;font-weight:700;">⚠ 导演模式已启用——建议配置独立导演API并选用更强的模型</span>
                                </div>
                                <div id="ra_dir_api_fields" class="hidden" style="display:flex;flex-direction:column;gap:8px;">
                                    <div class="form-row" style="margin:0;">
                                        <span class="form-label">API地址</span>
                                        <input id="ra_dir_api_url" class="w320" placeholder="默认=当前RUBY API地址">
                                    </div>
                                    <div class="form-row" style="margin:0;">
                                        <span class="form-label">API密钥</span>
                                        <input id="ra_dir_api_key" class="w320" type="password" placeholder="默认=当前RUBY API密钥">
                                    </div>
                                    <div class="form-row" style="margin:0;">
                                        <span class="form-label">模型名称</span>
                                        <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                                            <input id="ra_dir_api_model_text" class="w250" placeholder="默认=当前RUBY API模型（可自由填写）">
                                            <select id="ra_dir_api_model_select" class="w250 hidden" title="从已拉取的列表快捷选择；不想要列表值时直接在左侧输入框自由填写"></select>
                                            <button id="ra_dir_api_connect" class="btn outline small">连接/拉取模型</button>
                                        </span>
                                    </div>
                                </div>
                            </div>
                            <div class="tip" style="margin-top:8px;">
                                💡 <strong>主API</strong>：通过酒馆原生 <code>generateRaw</code> 走当前连接的模型，仅借用通道——<u>不注入预设的提示词</u>（主提示词/越狱/角色卡/聊天记录一概不进上下文），发送的只有 RUBY 自己组装的破限消息与任务提示词，与酒馆自身静默提示词同一机制；RUBY 生成参数会按官方事件钩子覆写到本次请求。<br>
                                💡 <strong>DeepSeek 官方</strong>：选择官方渠道后只需填写 API Key，默认使用 <code>deepseek-flash</code>；<strong>OpenCode Go</strong>：选择套餐渠道并拉取可用模型，RUBY 自动附加官方要求的会话标识。自定义端点仍支持 OpenAI 兼容接口（OpenRouter、GLM 等），地址填到版本段即可（如 <code>/v1</code>、<code>/beta</code>）。<br>
                                🔒 两条通道均为酒馆原生请求形态、异步后台执行；密钥只保存在本机扩展设置中，不进入角色卡、世界书或配置模板。
                            </div>
                        </div>
                    </div>

                    <div class="form-section">
                        <div class="form-header red">■ API 方案快切</div>
                         <div class="form-body">
                             <div class="tip" style="margin-top:0;margin-bottom:10px;">
                                 保存一套常用的地址 / 密钥 / 模型后，可在本页、导演 API 和 Agent API 中直接应用。方案只存本机，不会写入角色卡；切换方案不会改动酒馆原生连接。<br>
                                 列表中的 <strong>✔ 使用中</strong> 只是状态标记：表示该方案的渠道 / 地址 / 模型与 RUBY 基础 API 当前生效的设置一致，不是按钮；真正执行切换的是右侧「应用到 RUBY」。
                             </div>
                             <div class="form-row" style="align-items:center;gap:8px;flex-wrap:wrap;">
                                 <span class="form-label">方案名称</span>
                                 <input id="ra_api_profile_name" class="w250" placeholder="例如：DeepSeek 主力 / OpenRouter">
                                 <button id="ra_api_profile_save" class="btn red small">💾 保存当前为方案</button>
                             </div>
                             <div id="ra_api_profiles" class="api-profile-list"></div>
                         </div>
                     </div>

                     <div class="form-section">
                         <div class="form-header red">■ 生成参数</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:10px;">
                                💡 <strong>默认不发送任何生成参数</strong>：主API沿用酒馆当前预设的采样设置，自定义端点沿用服务商默认值。<br>
                                有自定义需求时勾选下方开关；<u>留空的参数依然不会发送</u>。
                            </div>
                            <div class="form-row">
                                <span class="form-label">参数开关</span>
                                <label class="inline"><input type="checkbox" id="ra_gen_enable"> 启用自定义生成参数</label>
                            </div>
                            <div class="form-row"><span class="form-label">Temperature</span><input id="ra_gen_temp" class="w100" type="number" step="0.01" min="0" max="2" placeholder="不发送"></div>
                            <div class="form-row"><span class="form-label">Top P</span><input id="ra_gen_top_p" class="w100" type="number" step="0.01" min="0.01" max="1" placeholder="不发送"></div>
                            <div class="form-row"><span class="form-label">Top K</span><input id="ra_gen_top_k" class="w100" type="number" step="1" min="1" placeholder="不发送"></div>
                            <div class="form-row"><span class="form-label">存在惩罚</span><input id="ra_gen_pp" class="w100" type="number" step="0.01" min="-2" max="2" placeholder="不发送"></div>
                            <div class="form-row"><span class="form-label">频率惩罚</span><input id="ra_gen_fp" class="w100" type="number" step="0.01" min="-2" max="2" placeholder="不发送"></div>
                            <div class="form-row">
                                <span class="form-label">推理力度</span>
                                <select id="ra_gen_effort" class="w150">
                                    <option value="">不发送</option>
                                    <option value="low">low</option>
                                    <option value="medium">medium</option>
                                    <option value="high">high</option>
                                </select>
                            </div>
                            <div class="btn-row" style="border-top:none;padding-top:0;">
                                <button id="ra_gen_reset" class="btn outline small">清空参数（恢复默认）</button>
                            </div>
                        </div>
                    </div>

                    <div class="tip">💡 生成参数随当前配置层（角色卡内嵌/全局暂存）保存；API凭据只保存在本地。</div>
                    <div class="btn-row"><button id="ra_api_save" class="btn red">💾 保存API设置</button></div>
                </div>

                <div class="sub-content" data-subcontent="jailbreak" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ 自定义破限消息</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                💡 任务提示词会固定作为 <code>user</code> 消息发送。这里可以调整它前后的破限消息、消息角色和注入位置；<code>{{taskType}}</code> 会自动替换为当前任务名。<br>🔒 破限设置为<strong>全局保存</strong>，切换预设/角色卡或导入配置模板均不会覆盖。
                            </div>
                            <div id="ra_jailbreak_items"></div>
                            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
                                <button id="ra_jb_add" class="btn green small">➕ 添加文本</button>
                                <button id="ra_jb_reset" class="btn outline small">恢复默认</button>
                            </div>
                        </div>
                    </div>
                    <div class="btn-row">
                        <button id="ra_jb_export" class="btn green small">📤 导出破限</button>
                        <button id="ra_jb_import" class="btn blue small">📥 导入破限</button>
                        <button id="ra_jb_save" class="btn red">💾 保存破限设置</button>
                        <input type="file" id="ra_jb_file_input" accept=".json" style="display:none;">
                    </div>
                </div>

                <div class="sub-content" data-subcontent="tags" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ 自定义正文提取标签</div>
                        <div class="form-body">
                            <div class="form-row" style="border-bottom:none;">
                                <span class="form-label">添加标签</span>
                                <span class="form-value" style="display:flex;gap:8px;">
                                    <input id="ra_new_tag_input" class="w200" placeholder="输入标签名（如 story、novel）">
                                    <button id="ra_add_tag_btn" class="btn green small">➕ 添加</button>
                                </span>
                            </div>
                            <div id="ra_tags_list" style="display:flex;flex-wrap:wrap;gap:8px;min-height:40px;padding:10px;background:#f8f8f5;border:1px solid #999;border-radius:3px;margin-top:10px;"></div>
                            <div class="tip">内置正文标签：game、content、maintext、text、body、message。遇到完整的 &lt;game&gt; 块时优先只提取块内正文，无需手动添加；其余情况自定义标签优先于其他默认标签。添加后需点击"保存标签"生效。</div>
                        </div>
                    </div>
                    <div class="btn-row"><button id="ra_tags_save" class="btn red">💾 保存标签设置</button></div>
                </div>

                <div class="sub-content" data-subcontent="summary" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
                            <span>■ 总结接口</span>
                            <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;font-size:12px;font-weight:400;letter-spacing:0;color:#fff;user-select:none;white-space:nowrap;"
                                   title="全局字符上限开关：不勾选=默认20万字符上限（超出部分末尾截断抛弃）；勾选=无上限，全部正文完整注入。只作用于对话正文——参考条目与历史分析输出永远完整保留">
                                <input type="checkbox" id="ra_unlimited_chars"> ♾️ 无字符上限
                            </label>
                        </div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                启用后，分析时<strong>已被总结工具总结过的楼层</strong>用其总结内容替代原文正文注入；总结边界之后的新楼层仍读取原文。周期位置、楼层计数、各任务的已读书签计算<strong>完全不受影响</strong>。
                            </div>
                            <div id="ra_summary_providers"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ 工作原理</div>
                        <div class="form-body">
                            <div class="status-box">
                                ① 读取总结工具写入聊天元数据的结构化总结（只读，不修改总结数据）<br>
                                ② 书签 → 总结边界之间的楼层 → 替换为总结文本（启用时读取窗口不再限制20楼）<br>
                                ③ 总结边界 → 最新楼层 → 照常读取原文增量<br>
                                ④ "总结+新正文"整体默认20万字符上限（本页"■ 总结接口"标题旁可勾选"♾️ 无字符上限"关闭）；参考条目与分析输出引用不受影响<br>
                                ⑤ 总结工具未安装或本聊天无总结数据 → 自动回退纯原文模式（控制台提示）
                            </div>
                        </div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="archive" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
                            <span>■ 分析档案</span>
                            <button id="ra_archive_open_manager" class="btn outline small" title="打开统一世界书总览、旧书清理、保护设置与备份恢复">🗂️ 统一书管理</button>
                        </div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                读取当前聊天的世界书，按<strong>在场 / 历史 / 固定</strong>分组展示 RUBY 分析记录；选中条目后可点「分析」执行对应的分析任务。<br>
                                「书库」或右上角按钮打开统一世界书管理中心（整合总览 / 旧书清理 / 保护设置 / 备份恢复）。
                            </div>
                            <div id="ra_archive_view"></div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="panel-content" data-panel="creator">
                <div class="sub-tabs">
                    <div class="sub-tab active" data-sub="refs">📚 参考条目池</div>
                    <div class="sub-tab" data-sub="tasks">📋 任务配置</div>
                    <div class="sub-tab" data-sub="marks">🛡️ 格式保护</div>
                    <div class="sub-tab" data-sub="binding">🔗 角色绑定</div>
                    <div class="sub-tab" data-sub="preset">📦 导入导出</div>
                    <div class="sub-tab" data-sub="help">❓ 帮助</div>
                </div>

                <div class="sub-content active" data-subcontent="refs" style="padding:16px;">
                    <div class="form-section">
                        <div class="form-header blue">■ 参考条目池</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                点击"扫描角色世界书"后会列出所有可用关键词，分两组：<strong>已加入参考</strong>（可折叠）和<strong>未加入</strong>。勾选需要的条目并保存后，参考池仅保留勾选项，变量名将自动生成。<br><br>
                                <strong>📖 读取优先级：</strong>优先从<u>聊天世界书</u>读取最新版本，没有时回退到<u>角色世界书</u>读取原始版本。
                            </div>
                            <div id="ra_ref_pool_list"></div>
                            <div style="display:flex;gap:8px;align-items:center;margin-top:12px;padding-top:12px;border-top:1px dashed #999;">
                                <button id="ra_scan_refs_btn" class="btn green">🔍 扫描角色世界书</button>
                                <button id="ra_refs_save" class="btn blue">💾 保存参考池配置</button>
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 系统内置变量</div>
                        <div class="form-body">
                            <div class="status-box">
                                <div><code>{{recentMessages}}</code> → 每个任务独立记录已读楼层，下次只读未读的新楼层（含被隐藏的正文），每次最多20楼；单次正文默认上限<strong>20万字符</strong>（"总结接口"页标题旁可勾选"♾️ 无字符上限"关闭），超出部分末尾截断抛弃</div>
                                <div><code>{{CHAR_NAME}}</code> → 上方配置的角色名称</div>
                                <div style="margin-top:8px;color:#333;">任务输出变量：{{task_任务ID_Output}}（如 {{task_1_Output}}）</div>
                            </div>
                            <div class="tip" style="margin-top:8px;">
                                💡 <strong>增量阅读机制</strong>：每个分析任务各自维护"已读书签"（存于聊天元数据）。<br>
                                每次触发时只读上次之后<u>新楼层</u>（含被酒馆隐藏的正文），读过的不重读，每次最多阅读最近20楼。<br>
                                ⚠️ 单次输入正文超过<strong>20万字符</strong>时停止，后续剩余正文直接抛弃（保留靠前部分）；"总结接口"页标题旁勾选"♾️ 无字符上限"可关闭此限制。上限只作用于对话正文——参考条目与历史分析输出完整保留，绝不因截断丢失。<br>
                                退出再进会从书签续读；新聊天时读最近20楼。各任务书签互不影响。
                            </div>
                        </div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="tasks" style="padding:0;display:none;">
                    <div id="ra_director_flip_bar" style="padding:10px 16px 0;display:flex;gap:8px;align-items:center;">
                        <button id="ra_director_flip" class="btn director-flip-btn director-enter" style="flex:1;padding:10px;font-size:14px;font-weight:700;">🎬 导演模式</button>
                        <span class="director-help" data-help="导演模式：开启后，Ruby作为导演在本周期位置1（一条AI回复后）运行一次，根据剧情发展、任务优先级与近5周期历史，为本周期排出各分析任务的触发位置。导演排期后普通任务的静态周期位置被接管；导演排中的任务到点即跑（忽略关键词扫描）。点击左侧按钮进入导演配置页。">?</span>
                    </div>
                    <div id="ra_tasks_view">
                    <div id="ra_scheme_tabs" class="scheme-tabs"></div>
                    <div id="ra_scheme_area" class="tasks-flex" style="padding:16px;">
                        <div class="scheme-header">
                            <span style="font-size:14px;">📋</span>
                            <input id="ra_scheme_name_input" placeholder="方案名称" value="默认方案">
                            <div class="scheme-actions">
                                <button id="ra_scheme_activate_btn" title="设为玩家当前使用">🎯 激活</button>
                                <button id="ra_scheme_delete_btn" class="danger" title="删除此方案">🗑️ 删除</button>
                            </div>
                        </div>
                        <div class="cycle-sticky">
                            <div class="cycle-title-row">
                                <span class="cycle-icon">🔄</span>
                                <span class="cycle-title">周期分析时间线</span>
                                <span class="help-tip" data-tip="一条线表示一个周期。&#10;竖线=会触发分析的任务，&#10;位置=在周期的第几条AI回复触发。&#10;箭头指到头就回到位置1重新来">?</span>
                            </div>
                            <div id="ra_cycle_timeline" class="cycle-timeline"><div class="cycle-track"></div></div>
                            <div class="cycle-status-row">
                                <span id="ra_cycle_length_badge" class="cycle-length">周期长度：- 次AI回复</span>
                                <span id="ra_cycle_counter_badge" class="cycle-counter" title="当前AI回复楼层（从聊天记录现算）">AI回复：-</span>
                            </div>
                        </div>
                        <div class="cycle-fold collapsed">
                            <div class="cycle-fold-header" data-cycle-fold>
                                <span class="fold-arrow">▼</span>
                                <span>📊 周期详情与任务执行顺序</span>
                            </div>
                            <div class="cycle-fold-body">
                                <div class="cycle-info">
                                    <div class="cycle-trigger-info">
                                        💡 <strong>触发机制（事件驱动）</strong>：扩展在对话加载后自动进入后台监听，每条AI回复完成后由酒馆原生事件触发。<br>
                                        周期位置 = ((AI回复楼层 - 1) % 周期长度) + 1，纯函数现算，无需计数器变量。漏触发会自动累积补齐。
                                    </div>
                                    <div class="cycle-legend">
                                        <div class="cycle-legend-item"><span class="dot task"></span>分析任务</div>
                                        <div class="cycle-legend-item">🔁 周期循环</div>
                                    </div>
                                    <div id="ra_cycle_task_list" class="cycle-task-list"></div>
                                    <div class="cycle-note">
                                        💡 <strong>周期说明</strong>：周期长度 = 最后一个任务的周期位置。周期结束后，计数继续增长但位置回到1。<br>
                                        📊 每个任务的输出变量可被后续任务引用（周期性分析）。<br>
                                        ⚠️ 任务的"周期位置"表示在每个周期的第几次AI回复时触发（1-based）。<br>
                                        🔄 <strong>同位置多任务</strong>：多个任务在同一周期位置时，按顺序<u>分别发送API请求</u>独立执行，前面任务的输出可被后面任务引用。
                                    </div>
                                </div>
                            </div>
                        </div>
                        <div class="task-scroll-area">
                            <div class="form-section">
                                <div class="form-header blue">■ 任务列表 <span style="font-weight:400;font-size:12px;opacity:0.8;">（动态添加，无数量限制）</span></div>
                                <div class="form-body">
                                    <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                        <strong>周期位置</strong>：表示在每个周期的第几次AI回复时触发（支持多个，逗号分隔，如 5,10,15）。周期长度 = 所有任务里最大的那个数。<br>
                                        💡 <strong>额外关键词</strong>：可为输出条目添加额外触发词（如角色名），与输出条目关键词合并。<br>
                                        📄 <strong>任务归属</strong>：整份配置保存在角色卡内，任务只随这张卡生效，无需单独指定角色。
                                    </div>
                                    <div id="ra_task_slots"></div>
                                    <div id="ra_add_task_area" class="add-task-btn">➕ 添加新任务</div>
                                </div>
                            </div>
                        </div>
                        <div class="btn-row" style="margin-top:0;">
                            <button id="ra_tasks_reset" class="btn outline">🗑️ 清空所有任务</button>
                            <button id="ra_tasks_save" class="btn blue">💾 保存当前方案</button>
                        </div>
                    </div>
                    </div>
                    <div id="ra_director_view" style="display:none;padding:16px;"></div>
                </div>

                <div class="sub-content" data-subcontent="marks" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ 注入示意图（当前格式）</div>
                        <div class="form-body">
                            <div id="ra_marks_preview" class="status-box" style="font-family:Consolas,monospace;font-size:14px;word-break:break-all;line-height:1.8;white-space:pre-line;"></div>
                            <div class="tip" style="margin-top:8px;">
                                💡 标签由 RUBY 写入<strong>正文</strong>——<u>每个标签独占一行</u>（正文前组按序排在正文上方、正文后组按序排在正文下方），任何情况下不与正文文字同行粘连；正则机制按惯例在正文上生效。<strong>对 AI 隐藏</strong>靠卡里一条 <code>promptOnly</code> 剥离正则——"标签在正文中，但不发送给 AI"（卡内正则脚本 <code>regex_scripts</code>: <code>promptOnly: true</code>、替换为空）。RUBY 自身分析阅读时会自动剥离这些标签。<br>
                                💡 状态栏接入共两条正则：显示用 <code>markdownOnly</code> 把 <code>&lt;标签&gt;</code> 替换为对应 HTML；AI 隐藏用 <code>promptOnly</code> 把 <code>&lt;标签&gt;</code> 替换为空。锚点由 RUBY 保证存在，不依赖主 LLM 按格式输出（格式保护）。
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ 格式标签（列表自动按 正文前→正文后 归组排序）</div>
                        <div class="form-body">
                            <div id="ra_marks_list"></div>
                            <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;">
                                <select id="ra_marks_new_position" class="w150" title="注入位置">
                                    <option value="head">正文前</option>
                                    <option value="tail">正文后</option>
                                </select>
                                <input id="ra_marks_new_tag" class="w250" placeholder="纯文字即可，如：状态栏；支持 {{var:变量名}} 动态值（尖括号自动包裹）">
                                <input id="ra_marks_new_anchor" class="w250" placeholder="可选：锚定标签，如 SceneInfo / report（逗号分隔多候选）" style="max-width:260px;">
                                <select id="ra_marks_new_side" class="w150" title="锚定行相对位置">
                                    <option value="before">锚行前</option>
                                    <option value="after">锚行后</option>
                                </select>
                                <button id="ra_marks_add" class="btn green small">➕ 添加格式</button>
                            </div>
                            <div class="tip" style="margin-top:6px;">
                                💡 v3：填了<strong>锚定标签</strong>的锚点不再走头/尾包裹，而是插到正文中首个命中 <code>&lt;锚标签&gt;</code> 行的<strong>锚行前/后</strong>（多个候选取首个命中；全部未命中回退到注入位置）——用于把开/闭标签精确插到 SceneInfo 上方、report/ledger 上方等场景。<code>{{var:变量名}}</code> 在写入时按聊天变量实时替换（如 <code>GamePhase type="{{var:_ruby_phase}}"</code>）。
                            </div>
                        </div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="binding" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header blue">■ 当前角色绑定</div>
                        <div class="form-body">
                            <div id="ra_binding_status" class="status-box"></div>
                            <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;">
                                <button id="ra_bind_btn" class="btn green">📇 绑定配置到此角色卡</button>
                            </div>
                            <div class="tip" style="margin-top:12px;">
                                💡 <strong>卡片中心模型</strong>：RUBY 任务配置只随角色卡存在（写入卡内 <code>data.extensions</code> 字段）。打开角色卡后，导入模板或新建/修改任务会<strong>自动绑定并写入当前角色卡</strong>，导出/分享卡片即携带，其他环境导入即生效。<br>
                                💡 <strong>任务归属</strong>：配置整体保存在角色卡的 <code>data.extensions</code> 字段，任务只随这张卡生效，无需为任务单独指定角色。<br>
                                ⚠️ 未打开角色卡时配置只能暂存于全局层（不随卡导出），请打开角色卡后再配置；引擎只执行已绑定角色卡的配置。<br>
                                🔒 API密钥是全局本地的，与绑定无关，任何情况下都不会被导出或写入角色卡。
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 已绑定角色列表</div>
                        <div class="form-body"><div id="ra_bound_list" class="status-box"></div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="preset" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header blue">■ 配置模板导入导出</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:16px;background:#e8f4e8;border-left-color:#2C5530;">
                                📦 <strong>即插即拔功能</strong>：将<strong>所有配置方案</strong>导出为模板文件，在其他角色或环境中快速导入复用。<br><br>
                                导出内容包括：所有配置方案（含各自的参考池/开局任务/分析任务）、自定义正文标签、破限设置、当前激活方案标记。<br>
                                <strong>不包含</strong>：API密钥等任何敏感信息。
                            </div>
                            <div id="ra_preset_summary" class="status-box" style="margin-bottom:16px;"></div>
                            <div style="display:flex;gap:12px;flex-wrap:wrap;">
                                <button id="ra_preset_export" class="btn green" style="flex:1;min-width:200px;">📤 导出配置模板</button>
                                <button id="ra_preset_import" class="btn blue" style="flex:1;min-width:200px;">📥 导入配置模板</button>
                            </div>
                            <input type="file" id="ra_preset_file_input" accept=".json" style="display:none;">
                            <div class="tip" style="margin-top:16px;">
                                ⚠️ 导入会写入<strong>当前角色卡</strong>并覆盖卡内已有方案（未打开角色卡时无法导入）；世界书条目（提示词、输出条目）需要在角色世界书中存在。
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 快速校验</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">导入配置后，点击下方按钮检查所需的世界书条目是否存在。</div>
                            <button id="ra_preset_validate" class="btn outline" style="width:100%;">🔍 检查条目依赖</button>
                            <div id="ra_validate_result" class="status-box" style="margin-top:12px;display:none;"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 模板信息</div>
                        <div class="form-body"><div id="ra_template_info" class="status-box"><span style="color:#666;">未加载模板</span></div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="help" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header blue">■ 什么是参考条目池？</div>
                        <div class="form-body">
                            <div class="status-box">
                                参考条目池让你注册需要读取的世界书条目。每个条目分配一个变量名，在提示词中用 <code>{{变量名}}</code> 引用。<br><br>
                                <strong>示例：</strong><br>
                                • 关键词：角色_core → 变量名：coreContent<br>
                                • 关键词：美学指南 → 变量名：aesthetics<br><br>
                                然后在提示词中写：<br>
                                <code style="display:block;margin-top:8px;padding:8px;background:#e8e8e0;">参考人设：{{coreContent}}<br>美学标准：{{aesthetics}}</code>
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 什么是"引用其他任务输出"？</div>
                        <div class="form-body">
                            <div class="status-box">
                                任务之间可以相互引用结果。例如：<br><br>
                                • 任务1（思维链分析）在第10楼执行，输出保存到 {{task_1_Output}}<br>
                                • 任务2（SFW更新）在第20楼执行，可以勾选引用"任务1输出"<br>
                                • 任务2的提示词中写 {{task_1_Output}} 即可获取任务1的分析结果<br><br>
                                <strong>⚠️ 注意：</strong>被引用的任务必须先执行（周期位置更小）。任务也可以勾选引用"自己"（上次结果），实现跨周期累积。
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 楼层计算规则</div>
                        <div class="form-body">
                            <div class="status-box">
                                <strong>只计算AI回复消息</strong>，用户消息不计入楼层，被隐藏的AI正文也计入（分析需要完整剧情）。<br><br>
                                例如对话：<br>
                                用户: 你好 → 不计入<br>
                                AI: 你好呀 → 楼层1<br>
                                用户: 今天天气 → 不计入<br>
                                AI: 今天晴朗 → 楼层2<br><br>
                                任务设置周期位置=10，则每周期第10条AI回复时触发。
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 多角色支持 / 同位置多任务</div>
                        <div class="form-body">
                            <div class="status-box">
                                任务数量无限制，可以组合出任意调度方案：<br><br>
                                • 任务1：角色A - SFW分析（位置5）<br>
                                • 任务2：角色B - SFW分析（位置5）<br>
                                • 任务3：角色A - NSFW分析（位置10）<br>
                                • 任务4：角色B - NSFW分析（位置10）<br><br>
                                <strong>🔄 同位置多任务执行机制：</strong><br>
                                1. 按任务ID顺序<u>分别发送API请求</u>独立执行<br>
                                2. 前面任务的输出会即时更新，后面任务可直接引用<br>
                                3. 所有任务完成后统一保存到聊天世界书
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ 安全说明</div>
                        <div class="form-body">
                            <div class="status-box">
                                🔒 API密钥只保存在本机扩展设置（settings.json），<u>绝不</u>写入角色卡、聊天世界书或导出模板。<br>
                                🔒 所有分析调用走酒馆官方请求通道（generateRaw / ChatCompletionService），由酒馆服务端转发出站，与正常聊天生成同形，无独立客户端特征；全程异步后台执行。<br>
                                🔒 更新通过酒馆扩展管理器的官方通道进行（manifest 已启用自动更新）。
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="panel-content" data-panel="cardwriter">
                    <div class="sub-tabs">
                        <div class="sub-tab active" data-sub="cw-main">🖊️ 写卡控制台</div>
                    </div>
                    <div class="sub-content active" data-subcontent="cw-main" style="padding:16px;">
                        <div id="ra_agent_controls"></div>
                        <div class="form-section">
                            <div class="form-header blue">■ 写卡模式状态</div>
                            <div class="form-body"><div id="ra_cw_status" class="status-box">加载中...</div></div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ 会话控制</div>
                            <div class="form-body">
                                <div style="display:flex;gap:10px;flex-wrap:wrap;">
                                    <button id="ra_cw_start" class="btn green">▶️ 开始写卡会话（StepW）</button>
                                    <button id="ra_cw_end" class="btn red">⏹️ 结束会话</button>
                                    <button id="ra_cw_end_clear" class="btn red">🧹 结束并清空写卡条目</button>
                                    <button id="ra_cw_open_book" class="btn outline">📖 打开《ruby写卡初稿》</button>
                                    <button id="ra_cw_compose" class="btn green">📦 手动合成</button>
                                </div>
                                <div class="tip" style="margin-top:10px;">
                                    开始会话后，RUBY 在聊天附加世界书注入规则/人设、流程路线图、编号知识与当前步骤指令；
                                    你用自己的预设和 API 正常对话，RUBY 只监听。检测到 <ruby新条目>/<ruby更新条目> 标记即入库记录，不自动切换步骤——每个步骤都可以反复工作。<br>
                                    📦 手动合成：立即检查当前楼层（及聊天历史）里的 &lt;ruby合成&gt; 清单——AI 楼层与你手动粘贴的楼层均可，找到就弹窗确认下载；已有世界书时清单可用 "主世界书:uid" / "聊天世界书:uid" 引用既有条目（字段省略=沿用现状），无需记录编号。
                                </div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ 步骤管理</div>
                            <div class="form-body">
                                <div id="ra_cw_steps" style="display:flex;flex-wrap:wrap;gap:8px;"></div>
                                <div class="tip" style="margin-top:8px;">
                                    点击步骤卡可手动切换（跳转/回退）。✦=当前步骤。可选/工具步骤按需切换。
                                </div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ 写卡选项</div>
                            <div class="form-body">
                                <div style="display:flex;gap:18px;flex-wrap:wrap;margin-bottom:10px;">
                                </div>
                                <label class="checkbox_label"><input id="ra_cw_draft" type="checkbox" checked> 记录自动写入《ruby写卡初稿》世界书</label>
                                <label class="checkbox_label"><input id="ra_cw_guide" type="checkbox" checked> 注入步骤说明（对应气泡文本）</label>
                                <div class="tip" style="margin-top:8px;">
                                    📦 记录制：AI 输出 &lt;ruby新条目&gt; 新入库 / &lt;ruby更新条目 编号="X"&gt; 覆盖更新已有记录（编号知识常驻注入，AI 知道该更新哪条）。<br>
                                    🔁 步骤不自动切换：每步可反复产出，做完做透再手动走下一步；Step7（动态任务设计）一次只允许定稿一个任务。<br>
                                    🏁 全部完成后手动点「合成角色卡」：Ruby 汇总清单跟你确认，输出 &lt;ruby合成&gt; 后 RUBY 立刻弹窗问是否现在下载——确认后整理聊天世界书为干净条目、自动生成 RubyAnalyzer 分析方案并下载 v3 角色卡 JSON；该标记在任意步骤检测到都会立刻触发弹窗。
                                </div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ 活动日志</div>
                            <div class="form-body">
                                <div id="ra_cw_log" class="status-box" style="max-height:180px;overflow-y:auto;font-size:12px;"></div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ 工作原理</div>
                            <div class="form-body">
                                <div class="status-box">
                                    ① 注入：规则/人设/路线图/编号知识/步骤指令经聊天附加世界书注入，走酒馆原生生成通道（你的预设/API），RUBY 不代发消息。<br>
                                    ② 监听：每条 AI 回复后检测记录标记——&lt;ruby新条目&gt; 新记录 / &lt;ruby更新条目 编号="X"&gt; 更新记录 X（编号没命中时按人物名相似度兜底合并）。<br>
                                    ③ 记录：检测到标记 → yaml 提取 → 写入《ruby写卡初稿》：按步骤各有默认位置与顺序，分析提示词放关闭条目；编号知识同步刷新。<br>
                                    ④ 停留：不自动切换步骤，每步可反复产出；进度存于聊天元数据（换聊天不串进度）。<br>
                                    ⑤ 合成：检测到 &lt;ruby合成&gt; JSON 清单（任意步骤，同楼记录先落库）→ 立刻弹窗确认 → 聊天世界书整理为干净条目 + RubyAnalyzer 方案自动生成 + 下载 v3 角色 JSON。
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="panel-content" data-panel="scripts">
                <div class="script-layout">
                    <aside class="script-list-wrap">
                        <div class="form-section">
                            <div class="form-header blue">■ 卡片脚本 <span id="ra_script_count"></span></div>
                            <div class="form-body">
                                <div id="ra_script_list"></div>
                                <div class="tip">脚本功能由 RUBY 内置模块提供。角色卡保存的是该模块的配置和 Regex 规则，不会执行卡片任意代码。</div>
                            </div>
                        </div>
                    </aside>
                    <main id="ra_script_detail" class="script-detail"></main>
                </div>
            </div>
        </div>
    `;
}

function wireTabs(root) {
    const saved = loadUIState();
    if (saved) {
        Object.assign(ui, { mode: saved.mode || 'player', playerSub: saved.playerSub || 'main', creatorSub: saved.creatorSub || 'refs' });
    }

    const applyMode = (mode) => {
        ui.mode = mode;
        root.querySelectorAll('.mode-tab').forEach((t) => t.classList.toggle('active', t.dataset.mode === mode));
        root.querySelectorAll('.panel-content').forEach((p) => p.classList.toggle('active', p.dataset.panel === mode));
        saveUIState();
    };

    const applySub = (panelEl, sub) => {
        if (!panelEl) return;
        panelEl.querySelectorAll('.sub-tab').forEach((t) => t.classList.toggle('active', t.dataset.sub === sub));
        panelEl.querySelectorAll('.sub-content').forEach((c) => {
            c.style.display = c.dataset.subcontent === sub ? 'block' : 'none';
        });
        if (panelEl.dataset.panel === 'creator') {
            const tasksContent = panelEl.querySelector('.sub-content[data-subcontent="tasks"]');
            if (tasksContent) {
                tasksContent.classList.toggle('tasks-fill', sub === 'tasks');
            }
        }
    };

    root.querySelectorAll('.mode-tab').forEach((tab) => {
        on(tab, 'click', () => {
            applyMode(tab.dataset.mode);
            const panelEl = root.querySelector(`.panel-content[data-panel="${tab.dataset.mode}"]`);
            applySub(panelEl, panelEl.querySelector('.sub-tab.active')?.dataset.sub || panelEl.querySelector('.sub-tab')?.dataset.sub);
            if (tab.dataset.mode === 'creator') requestAnimationFrame(() => renderCycleInfo());
            if (tab.dataset.mode === 'scripts') renderScriptPanel(root);
            if (tab.dataset.mode === 'player') {
                const activeSub = root.querySelector('.panel-content[data-panel="player"] .sub-tab.active')?.dataset.sub;
                if (activeSub === 'archive') void archive.refreshArchiveTab();
            }
            saveUIState();
        });
    });

    root.querySelectorAll('.sub-tab').forEach((tab) => {
        on(tab, 'click', () => {
            const panelEl = tab.closest('.panel-content');
            applySub(panelEl, tab.dataset.sub);
            if (panelEl.dataset.panel === 'player') ui.playerSub = tab.dataset.sub;
            else ui.creatorSub = tab.dataset.sub;
            if (tab.dataset.sub === 'tasks') requestAnimationFrame(() => renderCycleInfo());
            if (tab.dataset.sub === 'archive') void archive.refreshArchiveTab();
            saveUIState();
        });
    });

    applyMode(ui.mode);
    applySub(root.querySelector('.panel-content[data-panel="player"]'), ui.playerSub);
    applySub(root.querySelector('.panel-content[data-panel="creator"]'), ui.creatorSub);
    applySub(root.querySelector('.panel-content[data-panel="cardwriter"]'), root.querySelector('.panel-content[data-panel="cardwriter"] .sub-tab')?.dataset.sub);
}

function renderScriptPanel(root = $(PANEL_ID)) {
    if (!root) return;
    const list = root.querySelector('#ra_script_list');
    const detail = root.querySelector('#ra_script_detail');
    const count = root.querySelector('#ra_script_count');
    if (!list || !detail) return;
    const scripts = getCardScripts();
    const cfg = config.resolveConfig();
    const data = cfg.data;
    const renderedIdentity = config.getCharacterIdentity?.();
    const selected = scripts.find((script) => script.id === ui.scriptId) || scripts[0];
    ui.scriptId = selected?.id || '';
    if (count) count.textContent = `(${scripts.length})`;
    list.innerHTML = scripts.length ? scripts.map((script) => `
        <button type="button" class="script-card ${script.id === ui.scriptId ? 'active' : ''}" data-script-id="${h(script.id)}">
            <strong>${h(script.name)}</strong><small>${h(script.description)}</small>
        </button>`).join('') : '<div class="status-box">当前没有已注册的脚本 UI。</div>';
    list.querySelectorAll('[data-script-id]').forEach((button) => on(button, 'click', () => {
        ui.scriptId = button.dataset.scriptId;
        renderScriptPanel(root);
    }));
    const registration = getCardScript(ui.scriptId);
    if (!registration) { detail.innerHTML = ''; return; }
    registration.render(detail, {
        data,
        layer: cfg.layer,
        save(mutator) {
            const identity = renderedIdentity;
            if (!identity) return Promise.resolve({ ok: false, message: '请先选择角色卡；脚本配置不会保存到全局设置。' });
            const currentIdentity = config.getCharacterIdentity?.();
            if (!currentIdentity || currentIdentity.avatar !== identity.avatar) {
                return Promise.resolve({ ok: false, message: '角色卡已切换，请重新打开脚本面板后保存。' });
            }
            const fresh = config.resolveConfig().data;
            const latest = config.getCharacterIdentity?.();
            if (!latest || identity.avatar !== latest.avatar) {
                return Promise.resolve({ ok: false, message: '角色卡已切换，请重新打开脚本面板后保存。' });
            }
            fresh.cardScripts ||= {};
            const current = fresh.cardScripts[registration.id] && typeof fresh.cardScripts[registration.id] === 'object'
                ? structuredClone(fresh.cardScripts[registration.id])
                : {};
            mutator(current);
            fresh.cardScripts[registration.id] = current;
            config.saveConfigData(fresh);
            return config.flushCardPersistNow().then(() => {
                const afterFlush = config.getCharacterIdentity?.();
                if (!afterFlush || afterFlush.avatar !== identity.avatar) {
                    return { ok: false, message: '角色卡已切换，请重新打开脚本面板后保存。' };
                }
                return { ok: true };
            }).catch((error) => ({ ok: false, message: error?.message || '写回角色卡失败' }));
        },
    });
}

function wireGlobalInteractions() {
    if (interactionsBound) return;
    interactionsBound = true;

    window.addEventListener('ruby:open-archive-tab', () => {
        openPanel();
        const root = $(PANEL_ID);
        if (!root) return;
        root.querySelector('.mode-tab[data-mode="player"]')?.click();
        root.querySelector('.panel-content[data-panel="player"] .sub-tab[data-sub="archive"]')?.click();
    });

    window.addEventListener('ruby:api-profiles-changed', () => {
        if ($(PANEL_ID)) renderApiProfiles();
    });

    const c = ctx();
    if (c?.eventSource && c?.eventTypes?.CHAT_CHANGED) {
        c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => {
            setTimeout(() => {
                const root = $(PANEL_ID);
                if (root && root.style.display !== 'none' && ui.mode === 'scripts') renderScriptPanel(root);
            }, 0);
        });
    }

    document.addEventListener('click', (e) => {
        const refGroupHeader = e.target?.closest?.('.ref-group-header');
        if (refGroupHeader && !e.target.closest('.help-tip') && !e.target.closest('.ref-scan-cb')) {
            const group = refGroupHeader.closest('.ref-group');
            if (group) {
                e.preventDefault();
                group.classList.toggle('collapsed');
                if (refGroupHeader.dataset.refGroup === 'added') {
                    ui.refAddedCollapsed = group.classList.contains('collapsed');
                }
            }
            return;
        }
        const foldHeader = e.target?.closest?.('.cycle-fold-header');
        if (foldHeader) {
            e.preventDefault();
            foldHeader.closest('.cycle-fold')?.classList.toggle('collapsed');
            return;
        }
        const toggleBtn = e.target?.closest?.('.task-toggle-btn');
        if (toggleBtn) {
            e.preventDefault();
            const card = toggleBtn.closest('.task-card');
            if (!card) return;
            const id = parseInt(toggleBtn.dataset.id, 10);
            if (card.classList.contains('collapsed')) {
                card.classList.remove('collapsed');
                if (Number.isFinite(id)) ui.expandedTasks.add(id);
                toggleBtn.textContent = '▾ 配置';
            } else {
                card.classList.add('collapsed');
                if (Number.isFinite(id)) ui.expandedTasks.delete(id);
                toggleBtn.textContent = '▸ 配置';
            }
        }
    });

    const tipEl = document.createElement('div');
    tipEl.id = 'ra_help_tooltip';
    Object.assign(tipEl.style, {
        position: 'fixed', display: 'none', zIndex: '100000',
        background: '#333', color: '#fff', padding: '8px 12px', borderRadius: '6px',
        fontSize: '12px', lineHeight: '1.6', maxWidth: '260px', whiteSpace: 'pre-wrap',
        boxShadow: '0 4px 14px rgba(0,0,0,.4)', pointerEvents: 'none',
    });
    document.body.appendChild(tipEl);

    const showTip = (el) => {
        const txt = el.getAttribute('data-tip');
        if (!txt) return;
        tipEl.textContent = txt;
        tipEl.style.display = 'block';
        const r = el.getBoundingClientRect();
        let x = Math.round(r.left + r.width / 2 - tipEl.offsetWidth / 2);
        x = Math.max(8, Math.min(x, window.innerWidth - tipEl.offsetWidth - 8));
        let y = Math.round(r.top - tipEl.offsetHeight - 8);
        if (y < 8) y = Math.round(r.bottom + 8);
        tipEl.style.left = `${x}px`;
        tipEl.style.top = `${y}px`;
    };
    const hideTip = () => { tipEl.style.display = 'none'; };

    document.addEventListener('mouseover', (e) => {
        const el = e.target?.closest?.('.help-tip');
        if (el) showTip(el);
    });
    document.addEventListener('mouseout', (e) => {
        if (e.target?.closest?.('.help-tip')) hideTip();
    });
    document.addEventListener('touchstart', (e) => {
        const el = e.target?.closest?.('.help-tip');
        if (el) { e.preventDefault(); showTip(el); } else { hideTip(); }
    }, { passive: false });
}

async function renderStatus(layer, source) {
    const el = $('ra_status');
    if (!el) return;
    const identity = config.getCharacterIdentity();
    const layerText = layer === 'character'
        ? (source === 'card' ? '角色卡内嵌配置 📇' : '角色绑定（本地旧版存储）')
        : '全局（未绑定角色卡 ⚠️）';

    if (!identity) {
        el.innerHTML = `
            <span class="status-warn">⚠ 未打开角色对话（或为群聊），引擎待机</span><br>
            <span class="status-warn">RUBY 配置保存在角色卡内——请打开角色卡后再配置任务，保存时自动绑定到当前卡</span>`;
        return;
    }

    // 无启用任务时不查询聊天世界书，避免打开面板即创建空世界书
    const runnable = hasRunnableTasks();
    let chatBook = '';
    if (runnable) {
        try { chatBook = await worldbook.getChatBookName(); } catch (e) { chatBook = ''; }
    }

    const es = engine.getEngineState();
    const engineLine = es.armed
        ? `<span class="status-ok">🟢 后台监听运行中</span>`
        : (layer === 'character'
            ? '<span class="status-warn">🟡 待机：当前配置层没有启用的任务</span>'
            : '<span class="status-warn">🟡 待机：配置未绑定角色卡——保存修改将自动写入当前卡，或到"角色绑定"页立即绑定</span>');

    const bookLine = chatBook
        ? `<span style="font-size:12px;color:#666;">📚RUBY绑定聊天世界书：</span><a class="status-ok ra-chat-book-link" style="font-size:12px;cursor:pointer;text-decoration:underline;">${h(chatBook)}</a>`
        : (runnable
            ? `<span style="font-size:12px;color:#666;">📚RUBY绑定聊天世界书：</span><span class="status-warn" style="font-size:12px;">未绑定</span>`
            : `<span style="font-size:12px;color:#999;">📚RUBY绑定聊天世界书：</span><span style="font-size:12px;color:#999;">无启用任务，不会创建</span>`);

    el.innerHTML = `
        <span class="status-ok">✓ 系统就绪</span>（配置层：${layerText} · ${h(identity.name)}）<br>
        ${engineLine}${es.running ? ' · <span style="color:#1E4B8E;">⚙️ 正在执行分析…</span>' : ''}<br>
        <span id="ra_status_counter" style="font-size:12px;color:#666;"></span><br>
        ${bookLine}
        ${es.lastError ? `<br><span class="status-err">上次错误：${h(es.lastError)}</span>` : ''}`;

    renderStatusCounter(es);
    const bookLink = el.querySelector('.ra-chat-book-link');
    if (bookLink) on(bookLink, 'click', () => openChatBook(chatBook));
}

function renderStatusCounter(es) {
    const counter = $('ra_status_counter');
    if (!counter) return;
    counter.textContent = `AI回复：${es.aiCount} 层 · 周期位置：${es.position}/${es.cycleLength || '-'}${es.lastRunSummary ? ` · 上次执行：${es.lastRunSummary}` : ''}`;
}

/** 点击聊天世界书：关闭 RUBY 面板 → 打开世界/知识书抽屉 → 自动选中绑定的聊天世界书。
 *  复刻 ST 官方 openWorldInfoEditor 的实现（getContext 未暴露该函数，
 *  但 ST 的「Chat Lore」按钮点击时内部就是调它）。 */
function openChatBook(bookName) {
    if (!bookName) return;
    closePanel();
    const jq = window.jQuery || window.$;
    if (!jq) return;
    try {
        // 1. 打开 WI 抽屉（若当前未显示）
        if (!jq('#WorldInfo').is(':visible')) {
            jq('#WIDrawerIcon').trigger('click');
        }
        // 2. 按书名在 world_names 中的索引选中同名世界书
        const names = ctx()?.getWorldInfoNames?.() || [];
        const index = names.indexOf(bookName);
        if (index >= 0) {
            jq('#world_editor_select').val(index).trigger('change');
        }
    } catch (e) {
        console.warn('[RUBY] open chat book failed:', bookName, e?.message || e);
    }
}

function renderPresetDisplay(data, layer) {
    const el = $('ra_current_preset');
    if (!el) return;
    const preset = config.getActivePreset(data);
    const taskCount = (preset.tasks || []).filter((t) => t.enabled).length;
    el.innerHTML = `
        <div style="flex:1;">
            <div style="font-weight:700;font-size:16px;color:#1E4B8E;">📌 ${h(preset.name || '默认方案')}</div>
            <div style="font-size:12px;color:#666;margin-top:4px;">${taskCount > 0 ? `${taskCount}个分析任务` : '暂无任务配置'}${layer !== 'character' ? ' · <span style="color:#8B4513;">⚠️ 未绑定角色卡</span>' : ''}</div>
        </div>
        <button class="btn outline small ra-switch-btn">🔄 切换方案</button>`;
    on(el.querySelector('.ra-switch-btn'), 'click', () => {
        const panelEl = document.querySelector('.panel-content[data-panel="player"]');
        panelEl?.querySelectorAll('.sub-tab').forEach((t) => t.classList.toggle('active', t.dataset.sub === 'presets'));
        panelEl?.querySelectorAll('.sub-content').forEach((c) => {
            c.style.display = c.dataset.subcontent === 'presets' ? 'block' : 'none';
        });
    });
}

/** 纯手动分析开关：勾选态与模式说明小字跟随本机 UI 偏好 */
function syncPureManualUi() {
    const box = $('ra_pure_manual');
    if (box) box.checked = !!config.getUi().pureManualRun;
    const tip = $('ra_pure_manual_tip');
    if (tip) {
        tip.textContent = box?.checked
            ? '已开启：周期/导演自动更新已暂停——分析只在你点下方按钮时执行（独立书签、不计导演统计）；关闭开关后自动调度从当下恢复'
            : '已关闭：周期/导演自动更新正常运行，手动执行为补充模式（与自动流共享阅读进度）';
    }
}

/** 忽略最新一层开关：勾选态跟随本机 UI 偏好 */
function syncIgnoreLatestUi() {
    const box = $('ra_ignore_latest');
    if (box) box.checked = !!config.getUi().ignoreLatestFloor;
}

/** 显示位置分段开关：悬浮球 / QR栏 */
function syncEntryModeUi() {
    const seg = $('ra_entry_mode_seg');
    if (!seg) return;
    const mode = String(config.getUi().entryMode || 'orb').toLowerCase() === 'qrbar' ? 'qrbar' : 'orb';
    seg.querySelectorAll('.ra-seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.mode === mode);
    });
}

/** 快照恢复区：显示最近一次分析写入前的输出快照状态 */
function syncSnapshotUi() {
    const btn = $('ra_restore_snapshot');
    const info = $('ra_restore_snapshot_info');
    if (!btn || !info) return;
    const snap = getLastOutputSnapshot();
    if (!snap) {
        btn.disabled = true;
        info.textContent = '暂无快照——每次分析写入输出前会自动保存上一份结果';
        return;
    }
    btn.disabled = false;
    const time = snap.at ? new Date(snap.at).toLocaleString() : '未知时间';
    info.textContent = `可恢复：「${snap.taskName}」写入于 ${time} 的前一次结果（${snap.content.length} 字）`;
}

function renderManualButtons(data, layer) {
    const el = $('ra_manual_buttons');
    if (!el) return;
    syncPureManualUi();
    syncIgnoreLatestUi();
    syncEntryModeUi();
    syncSnapshotUi();
    const preset = config.getActivePreset(data);
    const identity = config.getCharacterIdentity();

    if (!identity) {
        el.innerHTML = '<span style="color:#1a1a1a;font-size:14px;">请先打开角色对话</span>';
        return;
    }
    if (layer !== 'character') {
        el.innerHTML = '<span class="status-warn">⚠ 配置未绑定角色卡——到创作者版面"角色绑定"页绑定后执行（保存修改也会自动绑定到当前卡）</span>';
        return;
    }

    const buttons = [];
    if (preset.startupTask?.enabled && scheduler.taskMatchesCharacter(preset.startupTask, identity)) {
        buttons.push(`<button class="btn green" data-run="startup">${h(preset.startupTask.displayName || '开局分析')}</button>`);
    }
    for (const task of preset.tasks || []) {
        if (task.enabled && scheduler.taskMatchesCharacter(task, identity)) {
            buttons.push(`<button class="btn green" data-run="task" data-id="${task.id}">${h(task.displayName || `任务#${task.id}`)}</button>`);
        }
    }
    if (buttons.length > 1) {
        buttons.push(`<button class="btn blue" data-run="all">▶ 全部执行</button>`);
    }
    // 导演排期手动执行：与创作者导演页同一入口（engine.forceRun('director')），立即重新规划本周期
    const dirEnabled = !!preset.director?.enabled;
    buttons.push(`<button class="btn red" data-run="director"${dirEnabled ? '' : ' disabled title="导演模式未启用——到创作者版面的导演面板开启后可用"'}>🎬 导演排期</button>`);

    el.innerHTML = buttons.join('') || '<span style="color:#1a1a1a;font-size:14px;">暂无启用的任务</span>';
    el.querySelectorAll('[data-run]').forEach((btn) => {
        on(btn, 'click', async () => {
            const kind = btn.dataset.run;
            const id = parseInt(btn.dataset.id, 10);
            closePanel();
            try {
                await engine.forceRun(kind, id, { pureManual: !!config.getUi().pureManualRun });
            } catch (e) {
                window.toastr?.error?.(e.message || '执行失败', '', { timeOut: 6000 });
            }
        });
    });
}

function renderSchedule(data, layer) {
    const el = $('ra_schedule');
    if (!el) return;
    const preset = config.getActivePreset(data);
    const identity = config.getCharacterIdentity();
    const lines = [];

    if (!identity) {
        el.innerHTML = '<span style="color:#1a1a1a;">请先打开角色对话</span>';
        return;
    }
    if (layer !== 'character') {
        el.innerHTML = '<span class="status-warn">⚠ 配置未绑定角色卡，任务不会自动执行——保存修改将自动绑定到当前角色卡</span>';
        return;
    }

    // 纯手动分析开启：自动调度暂停，时间表不再生效——醒目提示，避免对着表等触发
    if (config.getUi().pureManualRun) {
        el.innerHTML = '<span class="status-warn">⏸ 纯手动分析已开启：周期/导演自动更新已暂停——任务时间表暂不生效，分析只在「手动执行分析」按钮按下时执行</span>';
        return;
    }

    // 导演模式：任务触发时间表动态跟随导演计划（图表化，与创作者面板时间线同源）
    const ds = engine.getEngineState()?.director;
    if (ds?.enabled) {
        const c = ctx();
        const parts = buildDirectorCycleParts(ds, c ? countAiReplies(c.chat) : 0);
        el.innerHTML = parts.waiting
            ? `<div style="text-align:center;padding:10px;color:#666;">${h(parts.waitNote)}</div>`
            : `<div style="font-size:12px;font-weight:600;color:#666;margin-bottom:6px;">${h(parts.badge)}｜${h(parts.counter)}</div>${parts.track}${parts.list}`;
        return;
    }

    if (preset.startupTask?.enabled && scheduler.taskMatchesCharacter(preset.startupTask, identity)) {
        const positions = scheduler.startupPositions(preset.startupTask).join(',');
        lines.push(`<div>📌 位置<strong>${positions}</strong> → ${h(preset.startupTask.displayName || '开局分析')}</div>`);
    }
    const enabled = (preset.tasks || []).filter((t) => t.enabled && scheduler.taskMatchesCharacter(t, identity));
    enabled.sort((a, b) => (activePositionsOf(a)[0] || 0) - (activePositionsOf(b)[0] || 0));
    for (const task of enabled) {
        lines.push(`<div>📌 位置<strong>${activePositionsOf(task).join(',') || '?'}</strong> → ${h(task.displayName || `任务#${task.id}`)}</div>`);
    }
    el.innerHTML = lines.length ? lines.join('') : '<span style="color:#1a1a1a;">暂无任务配置</span>';
}

async function checkEntryStatus(data) {
    const el = $('ra_entries');
    if (!el) return;
    const preset = config.getActivePreset(data);
    const entries = [];
    for (const ref of preset.referencePool || []) {
        if (ref.entryKey) entries.push({ key: ref.entryKey, label: ref.label || ref.varName, type: '参考' });
    }
    for (const task of preset.tasks || []) {
        if (task.promptKey) entries.push({ key: task.promptKey, label: `${task.displayName || `任务#${task.id}`}提示词`, type: '提示词' });
    }

    if (entries.length === 0) {
        el.innerHTML = '<span style="color:#1a1a1a;">暂无配置条目</span>';
        return;
    }

    try {
        const charBook = await worldbook.getCharBookName();
        if (!charBook) {
            el.innerHTML = '<span class="status-warn">⚠ 未找到角色世界书</span>';
            return;
        }
        const results = [];
        for (const e of entries.slice(0, 12)) {
            const found = await worldbook.entryExists(charBook, e.key);
            results.push(`<span class="${found ? 'status-ok' : 'status-warn'}">${found ? '✓' : '⚠'} [${e.type}] ${h(e.label)}</span>`);
        }
        el.innerHTML = results.join('<br>')
            + (entries.length > 12 ? `<br><span style="color:#1a1a1a;">...还有${entries.length - 12}个</span>` : '')
            + '<div style="margin-top:8px;font-size:12px;color:#666;">💡 仅检查参考条目和提示词。输出条目会在分析执行时自动创建到聊天世界书，无需预先存在。</div>';
    } catch (e) {
        el.innerHTML = `<span class="status-err">检查失败：${h(e.message)}</span>`;
    }
}

function renderPresetList(data) {
    const el = $('ra_preset_list');
    if (!el) return;
    const presets = data.presets || [];
    const activeId = data.activePresetId;

    if (presets.length === 0) {
        el.innerHTML = '<span style="color:#666;">暂无配置方案</span>';
        return;
    }

    el.innerHTML = presets.map((preset) => {
        const isActive = preset.id === activeId;
        const taskCount = (preset.tasks || []).filter((t) => t.enabled).length;
        return `
        <div class="preset-card ${isActive ? 'active' : ''}" data-id="${h(preset.id)}">
            <div style="display:flex;align-items:center;gap:10px;">
                <span style="font-size:20px;">${isActive ? '✅' : '⭕'}</span>
                <div style="flex:1;">
                    <div class="preset-name ${isActive ? 'active' : ''}">${h(preset.name || '未命名方案')}</div>
                    <div class="preset-desc">${preset.description ? h(preset.description) : ''}</div>
                    <div class="preset-meta">${taskCount > 0 ? `📋 ${taskCount}个分析任务` : '⚠️ 暂无任务'}</div>
                </div>
                ${isActive ? '<span style="background:#2C5530;color:#fff;padding:4px 10px;border-radius:12px;font-size:11px;font-weight:600;">当前使用</span>' : '<span class="preset-switch-hint">点击切换 →</span>'}
            </div>
        </div>`;
    }).join('');

    el.querySelectorAll('.preset-card').forEach((card) => {
        on(card, 'click', async () => {
            const presetId = card.dataset.id;
            if (presetId === data.activePresetId) return;
            const target = presets.find((p) => p.id === presetId);
            if (!window.confirm(`确定切换到"${target?.name || presetId}"方案吗？`)) return;
            withConfigData((d) => { d.activePresetId = presetId; });
            window.toastr?.success?.('已切换配置方案');
            reinitEngineIfNeeded();
            refreshAll();
        });
    });

    renderPresetDetail(data, activeId);
}

function renderPresetDetail(data, presetId) {
    const el = $('ra_preset_detail');
    if (!el) return;
    const preset = data.presets.find((p) => p.id === presetId);
    if (!preset) {
        el.innerHTML = '<span style="color:#666;">未找到方案</span>';
        return;
    }
    const enabled = (preset.tasks || []).filter((t) => t.enabled)
        .sort((a, b) => (activePositionsOf(a)[0] || 0) - (activePositionsOf(b)[0] || 0));
    let html = `<div style="font-weight:700;font-size:15px;margin-bottom:10px;">📋 ${h(preset.name)}</div>`;
    for (const task of enabled) {
        html += `<div style="padding:6px 0;border-bottom:1px dashed #ddd;">📌 位置${activePositionsOf(task).join(',') || '?'} → ${h(task.displayName || `任务#${task.id}`)}</div>`;
    }
    if (enabled.length === 0) html += '<div style="color:#666;padding:10px 0;">暂无任务配置</div>';
    el.innerHTML = html;
}

function apiPresetForConfig(apiCfg) {
    if (apiCfg.provider !== 'custom') return 'main';
    if (ai.isDeepSeekUrl(apiCfg.url)) return 'deepseek';
    if (ai.isOpenCodeGoUrl(apiCfg.url)) return 'opencode-go';
    return 'custom';
}

function storedApiProvider(selection) {
    return selection === 'main' ? 'main' : 'custom';
}

function apiProfileSummary(profile) {
    if (profile.provider === 'main') return '酒馆主 API（跟随当前连接）';
    if (ai.isDeepSeekUrl(profile.url)) return `DeepSeek 官方 · ${profile.model || 'deepseek-flash'}`;
    if (ai.isOpenCodeGoUrl(profile.url)) return `OpenCode Go · ${profile.model || '未选择模型'}`;
    const endpoint = profile.url || '未填写地址';
    return `${endpoint}${profile.model ? ` · ${profile.model}` : ''}`;
}

function renderApiProfiles() {
    const el = $('ra_api_profiles');
    if (!el) return;
    const profiles = config.getApiProfiles();
    if (!profiles.length) {
        el.innerHTML = '<div class="api-profile-empty">还没有保存的 API 方案。先填写上方连接信息，再点「保存当前为方案」。</div>';
        return;
    }
    const current = config.getApiConfig();
    const same = (p, target) => p.provider === target.provider
        && p.url === String(target.url || '').trim().replace(/\/+$/, '')
        && p.model === String(target.model || '').trim()
        && p.thinkingEnabled === (target.thinkingEnabled === true);
    el.innerHTML = profiles.map((p) => `
        <div class="api-profile-row" data-api-profile-id="${h(p.id)}">
            <div class="api-profile-main">
                <strong>${h(p.name)}</strong>
                <span>${h(apiProfileSummary(p))}</span>
            </div>
            <div class="api-profile-actions">
                ${same(p, current) ? '<span class="api-profile-active" title="该方案的渠道、地址与模型，和 RUBY 基础 API 当前生效的设置完全一致">✔ 使用中</span>' : ''}
                <button type="button" class="btn outline small" data-api-profile-action="base" data-api-profile-id="${h(p.id)}">应用到 RUBY</button>
                <button type="button" class="btn outline small" data-api-profile-action="director" data-api-profile-id="${h(p.id)}">应用到导演</button>
                <button type="button" class="btn red small" data-api-profile-action="delete" data-api-profile-id="${h(p.id)}">删除</button>
            </div>
        </div>`).join('');
}

export function applyApiProfile(profile, target) {
    if (!profile) return;
    if (profile.provider === 'custom' && !profile.url) {
        window.toastr?.warning?.(`方案「${profile.name}」缺少 API 地址，未应用`);
        return;
    }
    if (target === 'director') {
        config.saveDirectorApiConfig({ enabled: true, provider: profile.provider, url: profile.provider === 'custom' ? profile.url : '', key: profile.provider === 'custom' ? profile.key : '', model: profile.provider === 'custom' ? profile.model : '', thinkingEnabled: profile.thinkingEnabled === true });
        loadApiTab(config.resolveConfig().data);
        window.toastr?.success?.(`已将「${profile.name}」应用到导演 API`);
        return;
    }
    config.saveApiConfig({
        provider: profile.provider,
        url: profile.url,
        key: profile.key,
        model: profile.model,
        stream: profile.stream !== false,
        thinkingEnabled: profile.thinkingEnabled === true,
        cache: [],
    });
    loadApiTab(config.resolveConfig().data);
    window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
    window.dispatchEvent(new CustomEvent('ruby:qrbar-refresh'));
    window.toastr?.success?.(`已切换到 API 方案「${profile.name}」`);
}

export function saveCurrentApiProfile() {
    const nameInput = $('ra_api_profile_name');
    const name = String(nameInput?.value || '').trim();
    if (!name) {
        window.toastr?.warning?.('请先填写方案名称');
        nameInput?.focus();
        return;
    }
    const current = {
        provider: storedApiProvider($('ra_api_provider')?.value || 'main'),
        url: $('ra_api_url')?.value.trim() || '',
        key: $('ra_api_key')?.value.trim() || '',
        model: $('ra_api_model_text')?.value.trim() || '',
        stream: !!$('ra_api_stream')?.checked,
        thinkingEnabled: !!$('ra_api_thinking')?.checked,
    };
    if (current.provider === 'custom' && !current.url) {
        window.toastr?.warning?.('请先填写 API 地址再保存方案');
        $('ra_api_url')?.focus();
        return;
    }
    const existing = config.getApiProfiles().find((p) => p.name === name);
    config.saveApiProfile({
        ...(existing || {}),
        name,
        ...current,
    });
    nameInput.value = '';
    renderApiProfiles();
    window.dispatchEvent(new CustomEvent('ruby:api-profiles-changed'));
    window.toastr?.success?.(`API 方案「${name}」已保存`);
}

/** 模型下拉选项：头部占位项提示可自由填写，正文为拉取到的模型列表 */
function buildModelOptions(models) {
    const header = '<option value="">— 从列表选择 / 输入框自由填写 —</option>';
    return header + models.map((id) => `<option value="${h(id)}">${h(id)}</option>`).join('');
}

/** 把下拉选中态同步到当前模型值：在列表内选中对应项，否则停在头部占位项（保留输入框自定义值） */
function syncModelSelectValue(select, models, value) {
    select.value = models.includes(value) ? value : '';
}

function loadApiTab(data) {
    renderApiProfiles();
    const apiCfg = config.getApiConfig();
    const uiCfg = config.getUi();
    const providerSel = $('ra_api_provider');
    if (!providerSel) return;

    providerSel.value = apiPresetForConfig(apiCfg);
    $('ra_api_url').value = apiCfg.url || '';
    $('ra_api_key').value = apiCfg.key || '';
    $('ra_api_stream').checked = apiCfg.stream !== false;
    $('ra_api_thinking').checked = apiCfg.thinkingEnabled === true;
    $('ra_notify').checked = uiCfg.notify !== false;
    $('ra_orb_show').checked = !uiCfg.orbHidden;

    // 独立导演API（玩家侧全局设置）：勾选高亮提醒 + 字段水合
    const dirApi = config.getDirectorApiConfig();
    $('ra_dir_api_enabled').checked = !!dirApi.enabled;
    $('ra_dir_api_url').value = dirApi.url || '';
    $('ra_dir_api_key').value = dirApi.key || '';
    $('ra_dir_api_model_text').value = dirApi.model || '';
    const dirModelSelect = $('ra_dir_api_model_select');
    if (Array.isArray(apiCfg.cache) && apiCfg.cache.length > 0 && dirApi.enabled) {
        dirModelSelect.innerHTML = buildModelOptions(apiCfg.cache);
        syncModelSelectValue(dirModelSelect, apiCfg.cache, dirApi.model || apiCfg.model || '');
    } else if (!Array.isArray(apiCfg.cache) || apiCfg.cache.length === 0) {
        dirModelSelect.innerHTML = '';
    }
    syncDirectorApiUi();
    updateDirectorApiHighlight();

    const modelSelect = $('ra_api_model_select');
    const modelText = $('ra_api_model_text');
    if (Array.isArray(apiCfg.cache) && apiCfg.cache.length > 0) {
        modelSelect.innerHTML = buildModelOptions(apiCfg.cache);
        syncModelSelectValue(modelSelect, apiCfg.cache, apiCfg.model || '');
    }
    modelText.value = apiCfg.model || '';
    if (providerSel.value === 'deepseek' && !modelText.value) {
        modelText.value = 'deepseek-flash';
        config.saveApiConfig({ model: modelText.value });
    }

    const gen = data.gen || {};
    $('ra_gen_temp').value = gen.temperature ?? '';
    $('ra_gen_top_p').value = gen.top_p ?? '';
    $('ra_gen_top_k').value = gen.top_k ?? '';
    $('ra_gen_pp').value = gen.presence_penalty ?? '';
    $('ra_gen_fp').value = gen.frequency_penalty ?? '';
    $('ra_gen_effort').value = gen.reasoning_effort || '';

    const genInputs = ['ra_gen_temp', 'ra_gen_top_p', 'ra_gen_top_k', 'ra_gen_pp', 'ra_gen_fp', 'ra_gen_effort'];
    const syncGenEnabled = () => {
        const enabled = !!$('ra_gen_enable').checked;
        genInputs.forEach((id) => { $(id).disabled = !enabled; });
    };
    $('ra_gen_enable').checked = gen.enabled === true;
    syncGenEnabled();
    $('ra_gen_enable').onchange = syncGenEnabled;

    const syncProviderUi = () => {
        const isCustom = providerSel.value !== 'main';
        const hasFixedUrl = providerSel.value === 'deepseek' || providerSel.value === 'opencode-go';
        $('ra_api_url_wrap').classList.toggle('hidden', !isCustom || hasFixedUrl);
        $('ra_api_key_wrap').classList.toggle('hidden', !isCustom);
        $('ra_api_connect').classList.toggle('hidden', !isCustom);
        $('ra_api_stream_label')?.classList.toggle('hidden', !isCustom);
        $('ra_api_thinking_label')?.classList.toggle('hidden', !isCustom);
        // 输入框常驻（模型名真值来源，可自由填写）；下拉仅在已拉取到列表时作为快捷选择出现
        modelText.classList.toggle('hidden', !isCustom);
        modelSelect.classList.toggle('hidden', !isCustom || !modelSelect.options.length);
    };
    let activeApiPreset = providerSel.value;
    syncProviderUi();
    providerSel.onchange = () => {
        const previous = activeApiPreset;
        const selection = providerSel.value;
        if (selection === 'deepseek') {
            $('ra_api_url').value = 'https://api.deepseek.com/v1';
            modelText.value = 'deepseek-flash';
            modelSelect.innerHTML = '';
            if (previous !== 'deepseek') $('ra_api_key').value = '';
        } else if (selection === 'opencode-go') {
            $('ra_api_url').value = 'https://opencode.ai/inference/go/openai/v1';
            if (previous !== 'opencode-go') {
                modelText.value = '';
                $('ra_api_key').value = '';
            }
            modelSelect.innerHTML = '';
        } else if (selection === 'custom' && (previous === 'deepseek' || previous === 'opencode-go')) {
            $('ra_api_url').value = 'https://api.openai.com/v1';
            modelText.value = '';
            $('ra_api_key').value = '';
            modelSelect.innerHTML = '';
        }
        activeApiPreset = selection;
        syncProviderUi();
        if (selection === 'custom' && !$('ra_api_url').value.trim()) {
            $('ra_api_url').value = 'https://api.openai.com/v1';
        }
        config.saveApiConfig({
            provider: storedApiProvider(selection),
            ...(selection !== 'main' ? { url: $('ra_api_url').value.trim(), key: $('ra_api_key').value, model: modelText.value.trim(), cache: [] } : {}),
        });
    };
    $('ra_api_url').onchange = () => {
        providerSel.value = 'custom';
        activeApiPreset = 'custom';
        syncProviderUi();
        config.saveApiConfig({ provider: 'custom', url: $('ra_api_url').value.trim() });
    };
    $('ra_api_thinking').onchange = () => {
        config.saveApiConfig({ thinkingEnabled: $('ra_api_thinking').checked });
        renderApiProfiles();
    };
    modelSelect.onchange = () => {
        const chosen = modelSelect.value || '';
        if (!chosen) return; // 头部占位项：不动输入框的自定义值
        modelText.value = chosen;
        config.saveApiConfig({ provider: storedApiProvider(providerSel.value), model: chosen });
        window.toastr?.success?.('已选择模型');
    };
    modelText.onchange = () => {
        // 自由填写：失焦/回车即保存；若恰好在已拉取列表中，同步下拉选中态
        const value = modelText.value.trim();
        config.saveApiConfig({ provider: storedApiProvider(providerSel.value), model: value });
        if (Array.isArray(config.getApiConfig().cache)) {
            syncModelSelectValue(modelSelect, config.getApiConfig().cache, value);
        }
    };
}

/** 独立导演API字段展开/收起 */
function syncDirectorApiUi() {
    const enabled = !!$('ra_dir_api_enabled')?.checked;
    $('ra_dir_api_fields')?.classList.toggle('hidden', !enabled);
}

/** 高亮提醒：导演模式启用但未配置独立导演API时，勾选框区域醒目提醒（提倡换智商更高的模型） */
function updateDirectorApiHighlight() {
    const wrap = $('ra_dir_api_wrap');
    if (!wrap) return;
    const directorEnabled = !!engine.getEngineState()?.director?.enabled;
    const configured = !!config.getDirectorApiConfig().enabled;
    const needed = directorEnabled && !configured;
    wrap.classList.toggle('director-needed', needed);
    $('ra_dir_api_hint')?.classList.toggle('hidden', !needed);
}

function wirePlayerSections() {
    on($('ra_archive_open_manager'), 'click', () => archive.openManagerModal());
    on($('ra_api_profile_save'), 'click', saveCurrentApiProfile);
    on($('ra_api_profiles'), 'click', (event) => {
        const button = event.target.closest?.('[data-api-profile-action]');
        if (!button) return;
        const id = button.dataset.apiProfileId;
        const profile = config.getApiProfiles().find((item) => item.id === id);
        if (!profile) return;
        const action = button.dataset.apiProfileAction;
        if (action === 'delete') {
            if (!window.confirm(`删除 API 方案「${profile.name}」？`)) return;
            config.deleteApiProfile(id);
            renderApiProfiles();
            window.dispatchEvent(new CustomEvent('ruby:api-profiles-changed'));
            window.toastr?.success?.(`已删除 API 方案「${profile.name}」`);
        } else {
            applyApiProfile(profile, action);
        }
    });
    on($('ra_api_profile_name'), 'keydown', (event) => {
        if (event.key === 'Enter') saveCurrentApiProfile();
    });
    on($('ra_pure_manual'), 'change', (e) => {
        config.saveUi({ pureManualRun: e.target.checked });
        syncPureManualUi();
        window.toastr?.success?.(e.target.checked
            ? '已开启纯手动分析：周期/导演自动更新已暂停，分析只由你手动执行；关闭后从当下恢复自动调度'
            : '已关闭纯手动分析：周期/导演自动更新已恢复，手动执行回到补充模式（与自动流共享阅读进度）');
    });
    on($('ra_ignore_latest'), 'change', (e) => {
        config.saveUi({ ignoreLatestFloor: e.target.checked });
        window.toastr?.success?.(e.target.checked
            ? '已开启忽略最新一层：RUBY读取不含最新AI回复（防截断/失败楼层被计入书签）'
            : '已关闭忽略最新一层：恢复正常读取');
    });
    const seg = $('ra_entry_mode_seg');
    if (seg) {
        seg.querySelectorAll('.ra-seg-btn').forEach((btn) => {
            on(btn, 'click', () => {
                const mode = btn.dataset.mode === 'qrbar' ? 'qrbar' : 'orb';
                if (config.getUi().entryMode === mode) return;
                config.saveUi({ entryMode: mode });
                syncEntryModeUi();
                // 悬浮球与 QR 栏主按钮都监听此事件：各自切到对应显隐态
                window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
                window.dispatchEvent(new CustomEvent('ruby:qrbar-refresh'));
                window.toastr?.success?.(mode === 'qrbar'
                    ? 'RUBY 显示位置已切换为 QR 栏——悬浮球已隐藏，主按钮在输入框上方'
                    : 'RUBY 显示位置已切换为悬浮球');
            });
        });
    }
    on($('ra_unlimited_chars'), 'change', (e) => {
        withConfigData((d) => { d.unlimitedInputChars = e.target.checked; });
        window.toastr?.success?.(e.target.checked
            ? '已开启无字符上限：正文不再截断，全部完整注入'
            : '已关闭无字符上限：恢复默认20万字符上限（超出部分末尾截断抛弃）');
    });
    on($('ra_director_reset'), 'click', async () => {
        if (!window.confirm('清除当前导演计划并立即重新排期？\n旧计划的待触发任务全部作废，导演按当前正文重新规划。')) return;
        try {
            engine.clearDirectorPlan();
            await engine.forceRun('director');
            window.toastr?.success?.('导演计划已清除，重新排期完成');
        } catch (e) {
            window.toastr?.error?.(e.message || '重排失败', '', { timeOut: 6000 });
        }
    });
    on($('ra_restore_snapshot'), 'click', async () => {
        const snap = getLastOutputSnapshot();
        if (!snap) return;
        if (!window.confirm(`把「${snap.taskName}」的输出条目（${snap.outputKey}）恢复到本次分析写入前的内容？\n（覆盖条目当前内容，其余字段不动）`)) return;
        try {
            const chatBook = await worldbook.getChatBookName();
            await worldbook.writeEntryContent(chatBook, snap.outputKey, snap.content);
            window.toastr?.success?.(`已恢复「${snap.taskName}」的上一次分析结果`);
            syncSnapshotUi();
        } catch (e) {
            window.toastr?.error?.(e.message || '恢复失败', '', { timeOut: 6000 });
        }
    });
    on($('ra_dir_api_enabled'), 'change', (e) => {
        const enabled = e.target.checked;
        if (enabled) {
            // 默认复制当前 RUBY API 的地址与密钥（复制粘贴语义）；模型留空=跟随RUBY API
            const apiCfg = config.getApiConfig();
            if (!$('ra_dir_api_url').value.trim()) $('ra_dir_api_url').value = apiCfg.url || '';
            if (!$('ra_dir_api_key').value) $('ra_dir_api_key').value = apiCfg.key || '';
            if (!config.getDirectorApiConfig().enabled) config.saveDirectorApiConfig({ thinkingEnabled: apiCfg.thinkingEnabled === true });
            if (!$('ra_dir_api_model_text').value.trim() && !$('ra_dir_api_model_select').value) {
                $('ra_dir_api_model_text').value = apiCfg.model || '';
            }
        }
        // 勾选时立即持久化全部字段（否则复制的值只存在DOM里，重载即丢）
        config.saveDirectorApiConfig({
            enabled,
            url: $('ra_dir_api_url').value.trim(),
            key: $('ra_dir_api_key').value,
            model: $('ra_dir_api_model_text').value.trim(),
            thinkingEnabled: config.getDirectorApiConfig().thinkingEnabled === true,
        });
        syncDirectorApiUi();
        updateDirectorApiHighlight();
        window.toastr?.success?.(enabled ? '已启用独立导演API（默认沿用当前RUBY API，可重选模型）' : '已停用独立导演API，导演跟随RUBY分析API');
    });
    on($('ra_dir_api_url'), 'change', () => {
        config.saveDirectorApiConfig({ url: $('ra_dir_api_url').value.trim() });
    });
    on($('ra_dir_api_key'), 'change', () => {
        config.saveDirectorApiConfig({ key: $('ra_dir_api_key').value });
    });
    on($('ra_dir_api_model_text'), 'change', () => {
        // 自由填写：失焦/回车即保存；若恰好在已拉取列表中，同步下拉选中态
        const value = $('ra_dir_api_model_text').value.trim();
        config.saveDirectorApiConfig({ model: value });
        const dirSelect = $('ra_dir_api_model_select');
        const apiCfg = config.getApiConfig();
        if (Array.isArray(apiCfg.cache) && apiCfg.cache.length) {
            syncModelSelectValue(dirSelect, apiCfg.cache, value);
        }
    });
    on($('ra_dir_api_model_select'), 'change', () => {
        const chosen = $('ra_dir_api_model_select').value || '';
        if (chosen) {
            $('ra_dir_api_model_text').value = chosen;
            config.saveDirectorApiConfig({ model: chosen });
            window.toastr?.success?.('已选择导演模型');
        }
    });
    on($('ra_dir_api_connect'), 'click', async () => {
        const btn = $('ra_dir_api_connect');
        try {
            const apiCfg = config.getApiConfig();
            const base = $('ra_dir_api_url').value.trim() || apiCfg.url || '';
            const key = $('ra_dir_api_key').value.trim() || apiCfg.key || '';
            if (!base) { window.toastr?.warning?.('请先填写 API 地址'); return; }
            if (!key) { window.toastr?.warning?.('请先填写 KEY'); return; }
            btn.disabled = true;
            btn.textContent = '连接中...';
            const models = await ai.fetchModelList(base, key);
            if (!models.length) { window.toastr?.warning?.('未获取到模型'); return; }
            const modelSelect = $('ra_dir_api_model_select');
            const modelText = $('ra_dir_api_model_text');
            modelSelect.innerHTML = buildModelOptions(models);
            // 保留已填写的模型名（自由填写优先），未填时默认列表第一个
            const current = modelText.value.trim();
            const model = current || models[0];
            modelText.value = model;
            syncModelSelectValue(modelSelect, models, model);
            modelSelect.classList.remove('hidden');
            modelText.classList.remove('hidden');
            config.saveDirectorApiConfig({ model });
            window.toastr?.success?.(`获取成功：${models.length} 个模型${current && !models.includes(current) ? '（当前填写不在列表中，已保留）' : ''}`);
        } catch (e) {
            window.toastr?.error?.(e.message || '连接失败');
        } finally {
            btn.disabled = false;
            btn.textContent = '连接/拉取模型';
        }
    });
    on($('ra_api_connect'), 'click', async () => {
        const btn = $('ra_api_connect');
        try {
            const base = $('ra_api_url').value.trim();
            const key = $('ra_api_key').value.trim();
            if (!base) { window.toastr?.warning?.('请先填写 API 地址'); return; }
            if (!key) { window.toastr?.warning?.('请先填写 KEY'); return; }
            btn.disabled = true;
            btn.textContent = '连接中...';
            const models = await ai.fetchModelList(base, key);
            if (!models.length) { window.toastr?.warning?.('未获取到模型'); return; }
            const modelSelect = $('ra_api_model_select');
            const modelText = $('ra_api_model_text');
            modelSelect.innerHTML = buildModelOptions(models);
            // 保留已填写的模型名（自由填写优先），未填时默认列表第一个
            const current = modelText.value.trim();
            const model = current || models[0];
            modelText.value = model;
            syncModelSelectValue(modelSelect, models, model);
            modelSelect.classList.remove('hidden');
            modelText.classList.remove('hidden');
            config.saveApiConfig({ provider: 'custom', url: base, key, cache: models, model });
            window.toastr?.success?.(`获取成功：${models.length} 个模型${current && !models.includes(current) ? '（当前填写不在列表中，已保留）' : ''}`);
        } catch (e) {
            window.toastr?.error?.(e.message || '连接失败');
        } finally {
            btn.disabled = false;
            btn.textContent = '连接/拉取模型';
        }
    });

    on($('ra_gen_reset'), 'click', () => {
        ['ra_gen_temp', 'ra_gen_top_p', 'ra_gen_top_k', 'ra_gen_pp', 'ra_gen_fp'].forEach((id) => {
            const el = $(id);
            if (el) el.value = '';
        });
        $('ra_gen_effort').value = '';
        $('ra_gen_enable').checked = false;
        $('ra_gen_enable').onchange?.();
        window.toastr?.success?.('已清空，恢复默认（不发送生成参数，跟随酒馆/服务商设置）');
    });

    on($('ra_api_save'), 'click', () => {
        try {
            const providerSel = $('ra_api_provider');
            const isCustom = providerSel.value !== 'main';
            // 模型名一律以输入框为准（下拉只是快捷选择，选择时会写回输入框）
            const modelValue = isCustom ? $('ra_api_model_text').value.trim() : '';

            config.saveApiConfig({
                provider: storedApiProvider(providerSel.value),
                url: isCustom ? $('ra_api_url').value.trim() : '',
                key: isCustom ? $('ra_api_key').value.trim() : '',
                model: modelValue,
                stream: !!$('ra_api_stream').checked,
                thinkingEnabled: !!$('ra_api_thinking').checked,
            });
            config.saveUi({
                notify: !!$('ra_notify').checked,
                orbHidden: !$('ra_orb_show').checked,
            });
            window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
            window.dispatchEvent(new CustomEvent('ruby:qrbar-refresh'));

            const num = (id) => {
                const v = parseFloat($(id)?.value);
                return Number.isFinite(v) ? v : undefined;
            };
            withConfigData((d) => {
                d.gen = {
                    enabled: !!$('ra_gen_enable').checked,
                    temperature: num('ra_gen_temp'),
                    top_p: num('ra_gen_top_p'),
                    top_k: num('ra_gen_top_k'),
                    presence_penalty: num('ra_gen_pp'),
                    frequency_penalty: num('ra_gen_fp'),
                    reasoning_effort: $('ra_gen_effort').value || undefined,
                };
            });
            renderApiProfiles();
            window.toastr?.success?.('API设置已保存');
        } catch (e) {
            window.toastr?.error?.('保存失败: ' + e.message);
        }
    });
}

function collectJailbreakFromUI() {
    const container = $('ra_jailbreak_items');
    if (!container) return [];
    return [...container.querySelectorAll('.jailbreak-item[data-id]')].map((card, idx) => jailbreak.normalizeJailbreakItem({
        id: card.dataset.id,
        enabled: !!card.querySelector('.jb-enabled')?.checked,
        position: card.querySelector('.jb-position')?.value || 'beforeUser',
        role: card.querySelector('.jb-role')?.value || 'system',
        content: card.querySelector('.jb-content')?.value || '',
    }, idx));
}

function renderJailbreakItems() {
    const container = $('ra_jailbreak_items');
    if (!container) return;
    if (ui.jailbreakItems.length === 0) ui.jailbreakItems = jailbreak.cloneDefaultItems();

    const positionLabel = (pos) => (pos === 'beforeUser' ? '任务提示词前' : pos === 'afterUser' ? '任务提示词后' : '尾部追加');
    container.innerHTML = ui.jailbreakItems.map((item, idx) => {
        const collapsed = ui.collapsedJb.has(item.id);
        const summary = item.content.trim()
            ? item.content.trim().replace(/\s+/g, ' ').slice(0, 36)
            : '空文本';
        return `
        <div class="jailbreak-item ${collapsed ? 'collapsed' : ''}" data-id="${h(item.id)}">
            <div class="jailbreak-head" title="点击展开或折叠">
                <button type="button" class="btn outline small jb-toggle">${collapsed ? '展开' : '折叠'}</button>
                <label class="inline"><input type="checkbox" class="jb-enabled" ${item.enabled ? 'checked' : ''}> 启用</label>
                <span class="jb-title">段落 ${idx + 1}</span>
                <select class="jb-position w150">
                    <option value="beforeUser" ${item.position === 'beforeUser' ? 'selected' : ''}>任务提示词前</option>
                    <option value="afterUser" ${item.position === 'afterUser' ? 'selected' : ''}>任务提示词后</option>
                    <option value="tail" ${item.position === 'tail' ? 'selected' : ''}>尾部追加</option>
                </select>
                <select class="jb-role w120">
                    <option value="system" ${item.role === 'system' ? 'selected' : ''}>system</option>
                    <option value="assistant" ${item.role === 'assistant' ? 'selected' : ''}>assistant</option>
                    <option value="user" ${item.role === 'user' ? 'selected' : ''}>user</option>
                </select>
                <span class="jailbreak-summary">${positionLabel(item.position)} / ${h(item.role)} / ${h(summary)}</span>
                <span class="jailbreak-actions">
                    <button type="button" class="btn outline small jb-up" ${idx === 0 ? 'disabled' : ''}>上移</button>
                    <button type="button" class="btn outline small jb-down" ${idx === ui.jailbreakItems.length - 1 ? 'disabled' : ''}>下移</button>
                    <button type="button" class="btn red small jb-delete">删除</button>
                </span>
            </div>
            <div class="jailbreak-body">
                <textarea class="jb-content" placeholder="填写破限文本；可用 {{taskType}} 表示当前任务名">${h(item.content)}</textarea>
            </div>
        </div>`;
    }).join('');

    const syncFromDom = () => { ui.jailbreakItems = collectJailbreakFromUI(); };
    container.querySelectorAll('.jb-enabled,.jb-position,.jb-role,.jb-content').forEach((el) => {
        on(el, 'change', syncFromDom);
        on(el, 'input', syncFromDom);
    });

    const toggleCard = (card) => {
        const id = card.dataset.id;
        const willCollapse = !card.classList.contains('collapsed');
        card.classList.toggle('collapsed', willCollapse);
        if (willCollapse) ui.collapsedJb.add(id);
        else ui.collapsedJb.delete(id);
        card.querySelector('.jb-toggle').textContent = willCollapse ? '展开' : '折叠';
    };

    container.querySelectorAll('.jailbreak-head').forEach((head) => {
        on(head, 'click', (e) => {
            if (e.target?.closest?.('select,input,button,label,.inline,.jailbreak-actions')) return;
            toggleCard(head.closest('.jailbreak-item'));
        });
    });
    container.querySelectorAll('.jb-toggle').forEach((btn) => {
        on(btn, 'click', (e) => {
            e.stopPropagation();
            toggleCard(btn.closest('.jailbreak-item'));
        });
    });
    container.querySelectorAll('.jb-up').forEach((btn) => {
        on(btn, 'click', () => {
            ui.jailbreakItems = collectJailbreakFromUI();
            const idx = [...container.querySelectorAll('.jailbreak-item')].indexOf(btn.closest('.jailbreak-item'));
            if (idx > 0) {
                [ui.jailbreakItems[idx - 1], ui.jailbreakItems[idx]] = [ui.jailbreakItems[idx], ui.jailbreakItems[idx - 1]];
                renderJailbreakItems();
            }
        });
    });
    container.querySelectorAll('.jb-down').forEach((btn) => {
        on(btn, 'click', () => {
            ui.jailbreakItems = collectJailbreakFromUI();
            const idx = [...container.querySelectorAll('.jailbreak-item')].indexOf(btn.closest('.jailbreak-item'));
            if (idx >= 0 && idx < ui.jailbreakItems.length - 1) {
                [ui.jailbreakItems[idx], ui.jailbreakItems[idx + 1]] = [ui.jailbreakItems[idx + 1], ui.jailbreakItems[idx]];
                renderJailbreakItems();
            }
        });
    });
    container.querySelectorAll('.jb-delete').forEach((btn) => {
        on(btn, 'click', () => {
            ui.jailbreakItems = collectJailbreakFromUI();
            const idx = [...container.querySelectorAll('.jailbreak-item')].indexOf(btn.closest('.jailbreak-item'));
            if (idx >= 0) {
                ui.jailbreakItems.splice(idx, 1);
                renderJailbreakItems();
            }
        });
    });
}

/** 格式保护页：列表渲染（自动归组呈现）+ 注入示意图 */
function renderFormatMarks(data) {
    const listEl = $('ra_marks_list');
    const previewEl = $('ra_marks_preview');
    if (!listEl || !previewEl) return;
    const marks = Array.isArray(data?.formatMarks) ? data.formatMarks : [];

    const head = marks.filter((m) => m.position === 'head').map((m) => `&lt;${h(m.tag)}&gt;`).join('\n');
    const tail = marks.filter((m) => m.position === 'tail').map((m) => `&lt;${h(m.tag)}&gt;`).join('\n');
    previewEl.innerHTML = marks.length === 0
        ? '<span style="color:#888;">（未配置格式标签——正文原样展示，API 与 RUBY 阅读均不受影响）</span>'
        : `${head}\n<span style="color:#C41E3A;font-weight:700;">【正文内容】</span>\n${tail}`;

    if (marks.length === 0) {
        listEl.innerHTML = '<div style="font-size:13px;color:#888;padding:6px 0;">尚未添加格式标签：选择位置、填写文字后点「添加格式」。每次保存自动按 正文前→正文后 归组排序。</div>';
        return;
    }

    const rows = [];
    let lastPos = '';
    marks.forEach((m, idx) => {
        if (m.position !== lastPos) {
            rows.push(`<div style="font-size:12px;font-weight:700;color:#1E4B8E;margin:10px 0 2px;">${m.position === 'head' ? '▲ 正文前（按序注入正文头部）' : '▼ 正文后（按序注入正文尾部）'}</div>`);
            lastPos = m.position;
        }
        const no = marks.filter((x, i) => i <= idx && x.position === m.position).length;
        const firstInGroup = idx === 0 || marks[idx - 1].position !== m.position;
        const lastInGroup = idx === marks.length - 1 || marks[idx + 1].position !== m.position;
        rows.push(`<div class="form-row" style="margin:0;">
            <span class="form-label">${m.position === 'head' ? '正文前' : '正文后'} #${no}</span>
            <span class="form-value" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                <code style="background:#f0f0e8;padding:2px 6px;border-radius:4px;">&lt;${h(m.tag)}&gt;</code>
                ${m.relAnchor ? `<code style="background:#fff3d6;padding:2px 6px;border-radius:4px;color:#8a6d1a;">⚓ ${h(m.relAnchor)} ${m.relSide === 'after' ? '行后' : '行前'}</code>` : ''}
                <span style="flex:1;"></span>
                <button type="button" class="btn outline small mark-up" data-idx="${idx}" ${firstInGroup ? 'disabled' : ''}>上移</button>
                <button type="button" class="btn outline small mark-down" data-idx="${idx}" ${lastInGroup ? 'disabled' : ''}>下移</button>
                <button type="button" class="btn red small mark-del" data-idx="${idx}">删除</button>
            </span>
        </div>`);
    });
    listEl.innerHTML = rows.join('');
}

/** 格式标签变更统一入口：改动 → 保存（saveConfigData 归一化时自动归组）→ 重渲染列表与示意图 */
function saveFormatMarks(mutator) {
    withConfigData((d) => {
        const marks = JSON.parse(JSON.stringify(d.formatMarks || []));
        mutator(marks);
        d.formatMarks = marks;
    });
    renderFormatMarks(config.resolveConfig().data);
}

function wireFormatMarks() {
    on($('ra_marks_add'), 'click', () => {
        const input = $('ra_marks_new_tag');
        const tag = String(input.value || '').replace(/[<>]/g, '').trim().slice(0, 60);
        if (!tag) { window.toastr?.warning?.('请填写标签文字（纯文字即可，尖括号自动包裹）'); return; }
        const position = $('ra_marks_new_position').value === 'head' ? 'head' : 'tail';
        const relAnchor = String($('ra_marks_new_anchor')?.value || '').replace(/[<>]/g, '').trim().slice(0, 120);
        const relSide = $('ra_marks_new_side')?.value === 'after' ? 'after' : 'before';
        if (config.resolveConfig().data.formatMarks.some((m) => m.tag === tag)) {
            window.toastr?.warning?.(`标签 <${tag}> 已存在（同名标签自动去重）`);
            return;
        }
        saveFormatMarks((marks) => marks.push(relAnchor ? { tag, position, relAnchor, relSide } : { tag, position }));
        input.value = '';
        const anchorEl = $('ra_marks_new_anchor');
        if (anchorEl) anchorEl.value = '';
        window.toastr?.success?.(`已添加${relAnchor ? `锚定(${relAnchor} ${relSide})` : position === 'head' ? '正文前' : '正文后'}格式：&lt;${tag}&gt;`.replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    });
    on($('ra_marks_new_tag'), 'keydown', (e) => {
        if (e.key === 'Enter') $('ra_marks_add')?.click();
    });
    on($('ra_marks_list'), 'click', (e) => {
        const btn = e.target.closest('button[data-idx]');
        if (!btn || btn.disabled) return;
        const idx = parseInt(btn.dataset.idx, 10);
        if (btn.classList.contains('mark-del')) {
            saveFormatMarks((marks) => marks.splice(idx, 1));
        } else if (btn.classList.contains('mark-up')) {
            saveFormatMarks((marks) => { const [it] = marks.splice(idx, 1); marks.splice(idx - 1, 0, it); });
        } else if (btn.classList.contains('mark-down')) {
            saveFormatMarks((marks) => { const [it] = marks.splice(idx, 1); marks.splice(idx + 1, 0, it); });
        }
    });
}

function wireJailbreakControls() {
    on($('ra_jb_add'), 'click', () => {
        ui.jailbreakItems = collectJailbreakFromUI();
        const id = `custom_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        ui.jailbreakItems.push(jailbreak.normalizeJailbreakItem({ id, enabled: true, position: 'beforeUser', role: 'system', content: '' }, ui.jailbreakItems.length));
        ui.collapsedJb.delete(id);
        renderJailbreakItems();
    });

    on($('ra_jb_reset'), 'click', () => {
        if (!window.confirm('确定恢复默认破限配置吗？当前未保存的修改会被覆盖。')) return;
        ui.jailbreakItems = jailbreak.cloneDefaultItems();
        ui.collapsedJb.clear();
        renderJailbreakItems();
        window.toastr?.success?.('已恢复默认破限配置，请点击保存生效');
    });

    on($('ra_jb_save'), 'click', () => {
        ui.jailbreakItems = collectJailbreakFromUI();
        config.saveUi({ jailbreak: { items: ui.jailbreakItems } });
        ui.jailbreakItems = collectJailbreakFromUI();
        withConfigData((d) => {
            d.jailbreak = { items: ui.jailbreakItems };
        });
        window.toastr?.success?.('破限设置已保存（全局生效）');
    });

    on($('ra_jb_export'), 'click', () => {
        try {
            ui.jailbreakItems = collectJailbreakFromUI();
            const exportData = {
                _meta: {
                    type: 'RUBY_JAILBREAK',
                    version: '1.0.0',
                    exportTime: new Date().toISOString(),
                    description: '由RUBY分析系统导出的破限配置（仅含自定义破限消息）',
                    itemCount: ui.jailbreakItems.length,
                },
                jailbreak: jailbreak.normalizeJailbreakConfig({ items: ui.jailbreakItems }),
            };
            const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `ruby_jailbreak_${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
            window.toastr?.success?.(`破限配置已导出（${ui.jailbreakItems.length} 条）`);
        } catch (e) {
            window.toastr?.error?.('导出失败: ' + e.message);
        }
    });

    on($('ra_jb_import'), 'click', () => {
        $('ra_jb_file_input')?.click();
    });

    on($('ra_jb_file_input'), 'change', async (e) => {
        const file = e.target?.files?.[0];
        if (!file) return;
        try {
            const text = await file.text();
            const raw = JSON.parse(text);
            // 兼容多种来源：破限单独导出 / 完整配置模板 / 裸 {items} / 裸数组
            let jbRaw;
            if (raw && raw._meta?.type === 'RUBY_JAILBREAK') {
                jbRaw = raw.jailbreak;
            } else if (raw && raw._meta?.type === 'RUBY_ANALYZER_PRESET') {
                jbRaw = raw.jailbreak;
            } else if (raw && Array.isArray(raw.items)) {
                jbRaw = raw;
            } else if (Array.isArray(raw)) {
                jbRaw = { items: raw };
            } else {
                throw new Error('无法识别的破限配置格式');
            }
            const normalized = jailbreak.normalizeJailbreakConfig(jbRaw);
            const count = normalized.items.length;
            if (!window.confirm(`确定从"${file.name}"导入破限配置吗？（共 ${count} 条消息）导入后会立即覆盖当前破限列表并保存。`)) return;

            ui.jailbreakItems = normalized.items;
            config.saveUi({ jailbreak: { items: ui.jailbreakItems } });
            ui.collapsedJb.clear();
            renderJailbreakItems();
            withConfigData((d) => {
                d.jailbreak = { items: ui.jailbreakItems };
            });
            window.toastr?.success?.(`破限配置已导入（${count} 条，全局生效）`);
        } catch (err) {
            window.toastr?.error?.('导入失败: ' + err.message);
        } finally {
            e.target.value = '';
        }
    });
}

function renderTagsList() {
    const el = $('ra_tags_list');
    if (!el) return;
    if (ui.tags.length === 0) {
        el.innerHTML = '<span style="color:#1a1a1a;font-size:14px;">暂无自定义标签</span>';
        return;
    }
    el.innerHTML = ui.tags.map((tag, idx) => `
        <span class="custom-tag">&lt;${h(tag)}&gt;<button data-idx="${idx}" title="删除">✕</button></span>
    `).join('');
    el.querySelectorAll('.custom-tag button').forEach((btn) => {
        on(btn, 'click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            if (!isNaN(idx) && idx >= 0 && idx < ui.tags.length) {
                const removed = ui.tags.splice(idx, 1)[0];
                renderTagsList();
                window.toastr?.info?.(`已移除标签: <${removed}>`);
            }
        });
    });
}

function wireTagControls() {
    const addTag = () => {
        const tag = $('ra_new_tag_input')?.value.trim().toLowerCase();
        if (!tag) { window.toastr?.warning?.('请输入标签名'); return; }
        if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(tag)) {
            window.toastr?.warning?.('标签名只能包含字母、数字、下划线和连字符');
            return;
        }
        if (ui.tags.includes(tag)) { window.toastr?.warning?.('标签已存在'); return; }
        ui.tags.push(tag);
        $('ra_new_tag_input').value = '';
        renderTagsList();
        window.toastr?.success?.(`已添加标签: <${tag}>`);
    };
    on($('ra_add_tag_btn'), 'click', addTag);
    on($('ra_new_tag_input'), 'keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); addTag(); }
    });
    on($('ra_tags_save'), 'click', () => {
        withConfigData((d) => { d.customContentTags = [...ui.tags]; });
        window.toastr?.success?.('标签设置已保存');
    });
}

// ---------- 总结接口（玩家面板） ----------

const SUMMARY_PROVIDERS = [
    {
        id: 'littlewhitebox',
        name: '小白x（LittleWhiteBox）剧情总结',
        description: '读取小白x故事总结模块写入聊天元数据的结构化总结（事件/人物/事实/剧情阶段），已总结楼层用总结替代原文。',
    },
    {
        id: 'shujuku',
        name: '龙血玄黄·数据库 表格总结',
        description: '读取龙血玄黄·数据库写入世界书的可读条目（总结表/纪要/重要人物/剧情大纲/自定义表格导出），表格已处理的楼层用数据库内容替代原文。',
    },
    {
        id: 'yuzuki',
        name: '柚月记忆表（yuzuki-Memory）总结',
        description: '读取yuzuki-Memory写入聊天元数据的记忆总结表（总结标题/核心角色/楼层/总结内容/未解决问题），已总结楼层用总结替代原文；剧情摘要时间线可一并注入。',
    },
    {
        id: 'baibaibook',
        name: '柏宝书（BaiBaiBook）记忆快照',
        description: '读取柏宝书记忆引擎的结构化快照（状态/主角/NPC含好感/物品/计划/场景/生活档案等），已总结楼层用快照内容替代原文。',
    },
];

function renderSummaryProviders(data) {
    const el = $('ra_summary_providers');
    if (!el) return;
    const enabled = data.summaryProvider || '';

    el.innerHTML = SUMMARY_PROVIDERS.map((p) => {
        const isOn = enabled === p.id;
        let statusHtml = '';
        if (p.id === 'littlewhitebox') {
            const lwb = getLittleWhiteBoxSummary();
            if (lwb) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], lwb.boundary);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:#666;margin-top:8px;">
                    ✅ 检测到总结数据：已总结至第 <strong>${boundaryOrdinal}</strong> 楼（共${totalFloors}楼）· ${lwb.facts.length} 条人物事实 · ${lwb.events.length} 个事件 · ${lwb.characters.length} 位主要人物
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:#8B4513;margin-top:8px;">
                    ⚠️ 当前聊天未检测到小白x总结数据（未安装小白x、或本聊天还没运行过总结）。启用后分析会先回退纯原文模式，检测到总结数据后自动生效。
                </div>`;
            }
        } else if (p.id === 'shujuku') {
            const boundaryIdx = getShujukuBoundary();
            if (boundaryIdx >= 0) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], boundaryIdx);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:#666;margin-top:8px;">
                    ✅ 检测到龙血玄黄·数据库活动：表格已更新至第 <strong>${boundaryOrdinal}</strong> 楼（共${totalFloors}楼）。总结/纪要/人物/大纲/表格导出条目将在分析时从角色与聊天世界书读取。
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:#8B4513;margin-top:8px;">
                    ⚠️ 当前聊天未检测到 龙血玄黄·数据库 的表格更新记录（未安装、或本聊天还没运行过填表）。启用后分析会先回退纯原文模式，检测到数据后自动生效。
                </div>`;
            }
        } else if (p.id === 'yuzuki') {
            const yz = getYuzukiStatus();
            if (yz) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], yz.boundary);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:#666;margin-top:8px;">
                    ✅ 检测到记忆总结：${yz.records} 条总结记录，覆盖至第 <strong>${boundaryOrdinal}</strong> 楼（共${totalFloors}楼）。总结内容将在分析时从聊天元数据读取。
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:#8B4513;margin-top:8px;">
                    ⚠️ 当前聊天未检测到柚月记忆表数据（未安装 yuzuki-Memory、或本聊天还没生成记忆总结）。启用后分析会先回退纯原文模式，检测到数据后自动生效。
                </div>`;
            }
        } else if (p.id === 'baibaibook') {
            const bbb = getBaibaibookStatus();
            if (bbb) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], bbb.boundary);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:#666;margin-top:8px;">
                    ✅ 检测到记忆快照：修订版本 ${bbb.revision}，覆盖至第 <strong>${boundaryOrdinal}</strong> 楼（共${totalFloors}楼）。快照内容将在分析时从柏宝书全局API读取。
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:#8B4513;margin-top:8px;">
                    ⚠️ 当前聊天未检测到柏宝书记忆数据（未安装柏宝书、或本聊天还没生成记忆摘要）。启用后分析会先回退纯原文模式，检测到数据后自动生效。
                </div>`;
            }
        }
        let extraHtml = '';
        if (p.id === 'yuzuki' && isOn) {
            extraHtml = `<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#666;margin-top:8px;cursor:pointer;">
                <input type="checkbox" id="ra_yuzuki_plot" ${data.yuzukiIncludePlot !== false ? 'checked' : ''}>
                剧情摘要时间线一并注入（关闭后总结素材仅使用记忆总结表）
            </label>`;
        }
        return `
        <div class="summary-provider-card ${isOn ? 'on' : ''}">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <div style="flex:1;min-width:200px;">
                    <div style="font-weight:700;font-size:14px;">${isOn ? '🟢' : '⚪'} ${h(p.name)}</div>
                    <div style="font-size:12px;color:#666;margin-top:4px;">${h(p.description)}</div>
                    ${statusHtml}
                    ${extraHtml}
                </div>
                <button class="btn ${isOn ? 'red' : 'green'}" id="ra_summary_toggle_${h(p.id)}">${isOn ? '✕ 停用' : '✓ 启用接口'}</button>
            </div>
        </div>`;
    }).join('');

    const yuzukiPlotToggle = $('ra_yuzuki_plot');
    if (yuzukiPlotToggle) {
        on(yuzukiPlotToggle, 'change', (e) => {
            withConfigData((d) => { d.yuzukiIncludePlot = e.target.checked; });
            window.toastr?.success?.(e.target.checked ? '剧情摘要时间线已并入总结素材' : '总结素材仅使用记忆总结表');
        });
    }

    for (const p of SUMMARY_PROVIDERS) {
        on($(`ra_summary_toggle_${p.id}`), 'click', () => {
            const cur = config.resolveConfig().data.summaryProvider || '';
            const next = cur === p.id ? '' : p.id;
            withConfigData((d) => { d.summaryProvider = next; });
            reinitEngineIfNeeded();
            refreshAll();
            window.toastr?.success?.(next ? `已启用总结接口：${p.name}（周期与书签计算不受影响）` : '已停用总结接口，恢复纯原文模式');
        });
    }
}

async function scanRefEntries() {
    const charBook = await worldbook.getCharBookName();
    if (!charBook) throw new Error('未找到角色世界书');
    return worldbook.scanBookKeys(charBook);
}

async function ensureScannedKeys() {
    if (!Array.isArray(ui.scannedKeys) || ui.scannedKeys.length === 0) {
        ui.scannedKeys = await scanRefEntries();
    }
    return ui.scannedKeys;
}

function promptSelectableKeys(allKeys) {
    const refNormSet = new Set((ui.refs || []).map((ref) => normalizeKeyword(ref?.entryKey || '')).filter(Boolean));
    return (Array.isArray(allKeys) ? allKeys : []).filter((key) => !refNormSet.has(normalizeKeyword(key)));
}

function renderRefPool() {
    const container = $('ra_ref_pool_list');
    if (!container) return;

    if (!ui.scanMode) {
        if (!ui.refs.length) {
            const builtinHint = activeBuiltinRefs().length > 0
                ? `<div style="font-size:12px;color:#1E4B8E;background:#eef3fa;border:1px solid #c5d5ec;border-radius:4px;padding:6px 10px;margin-bottom:8px;">📌 内置参考：${h(activeBuiltinRefs().map((b) => b.label).join('、'))}（无需扫描，所有任务的参考勾选中可用，新建任务默认勾选；若世界书存在同名条目则自动改用你的条目）</div>`
                : '';
            container.innerHTML = `${builtinHint}<div style="color:#1a1a1a;font-size:14px;padding:12px;background:#f8f8f5;border:1px dashed #999;">暂无参考条目，点击下方"扫描角色世界书"添加</div>`;
            return;
        }
        container.innerHTML = `
        ${activeBuiltinRefs().length > 0 ? `<div style="font-size:12px;color:#1E4B8E;background:#eef3fa;border:1px solid #c5d5ec;border-radius:4px;padding:6px 10px;margin-bottom:8px;">📌 内置参考：${h(activeBuiltinRefs().map((b) => b.label).join('、'))}（无需扫描，所有任务的参考勾选中可用，新建任务默认勾选；若世界书存在同名条目则自动改用你的条目）</div>` : ''}
        <div class="ref-group ${ui.refAddedCollapsed ? 'collapsed' : ''}">
            <div class="ref-group-header" data-ref-group="added">
                <span class="fold-arrow">▼</span>
                <span>✅ 已加入参考</span>
                <span class="ref-group-count">${ui.refs.length}</span>
                <span class="help-tip" data-tip="已经选进参考池的条目。&#10;点这一行展开查看/收起。&#10;要增删就点扫描，在扫描列表里勾选">?</span>
            </div>
            <div class="ref-group-body">
                ${ui.refs.map((ref) => `<div class="ref-item"><span style="color:#1a1a1a;font-size:14px;font-weight:600;">${h(ref.entryKey || '')}</span></div>`).join('')}
            </div>
        </div>`;
        return;
    }

    if (!Array.isArray(ui.scannedKeys) || ui.scannedKeys.length === 0) {
        container.innerHTML = '<div style="color:#1a1a1a;font-size:14px;padding:12px;background:#f8f8f5;border:1px dashed #999;">暂无扫描结果，请点击"扫描角色世界书"</div>';
        return;
    }

    const addedList = ui.refs.map((ref) => ({
        key: String(ref.entryKey || ''),
        inScan: ui.scannedKeys.includes(ref.entryKey),
    }));
    const addedKeySet = new Set(addedList.map((x) => x.key));
    const newKeys = ui.scannedKeys.filter((k) => !addedKeySet.has(k));

    const renderItem = (entryKey, checked, extra = '') => `
        <label class="ref-item" style="cursor:pointer;">
            <input type="checkbox" class="ref-scan-cb" data-key="${h(entryKey)}" ${checked ? 'checked' : ''}>
            <span style="color:#1a1a1a;font-size:14px;font-weight:600;">${h(entryKey)}</span>
            ${extra}
        </label>`;

    container.innerHTML = `
        <div style="margin-bottom:8px;">
            <input type="text" class="ref-scan-filter" placeholder="🔍 输入关键词过滤条目..." value="${h(ui.refFilter || '')}" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #999;border-radius:4px;font-size:13px;">
        </div>
        <div class="ref-group ${ui.refAddedCollapsed ? 'collapsed' : ''}">
            <div class="ref-group-header" data-ref-group="added">
                <span class="fold-arrow">▼</span>
                <span>✅ 已加入参考</span>
                <span class="ref-group-count">${addedList.length}</span>
            </div>
            <div class="ref-group-body">
                ${addedList.length > 0
                    ? addedList.map((x) => renderItem(x.key, true, x.inScan ? '' : '<span style="font-size:11px;color:#8B4513;background:#fff3cd;border:1px solid #ffc107;border-radius:3px;padding:0 5px;margin-left:6px;">⚠ 扫描未找到</span>')).join('')
                    : '<div class="ref-group-empty">暂无已加入条目</div>'}
            </div>
        </div>
        <div class="ref-group">
            <div class="ref-group-header" data-ref-group="new">
                <span class="fold-arrow">▼</span>
                <span>🆕 未加入（扫描结果）</span>
                <span class="ref-group-count new">${newKeys.length}</span>
            </div>
            <div class="ref-group-body">
                ${newKeys.length > 0
                    ? newKeys.map((k) => renderItem(k, false)).join('')
                    : '<div class="ref-group-empty">扫描到的条目都已加入参考池</div>'}
            </div>
        </div>`;

    const scanFilter = container.querySelector('.ref-scan-filter');
    if (scanFilter) {
        on(scanFilter, 'input', () => {
            ui.refFilter = scanFilter.value;
            applyRefFilter(container, scanFilter.value);
        });
        applyRefFilter(container, ui.refFilter);
    }
}

function applyRefFilter(container, text) {
    const kw = String(text || '').trim().toLowerCase();
    container.querySelectorAll('.ref-item').forEach((label) => {
        label.style.display = kw ? (label.textContent.toLowerCase().includes(kw) ? '' : 'none') : '';
    });
}

function applyPromptFilter(select, text) {
    const kw = String(text || '').trim().toLowerCase();
    select.querySelectorAll('option').forEach((opt) => {
        if (opt.value === '' || opt.selected) { opt.hidden = false; return; }
        opt.hidden = kw ? !opt.textContent.toLowerCase().includes(kw) : false;
    });
}

function wireRefPoolControls() {
    on($('ra_scan_refs_btn'), 'click', async () => {
        try {
            window.toastr?.info?.('🔍 正在扫描角色世界书条目...');
            ui.scannedKeys = await scanRefEntries();
            ui.scanMode = true;
            renderRefPool();
            window.toastr?.success?.(`✅ 扫描完成，共 ${ui.scannedKeys.length} 个关键词`);
        } catch (e) {
            window.toastr?.error?.(`扫描失败: ${e.message}`);
        }
    });

    on($('ra_refs_save'), 'click', async () => {
        try {
            if (ui.scanMode) {
                const checkedKeys = [...document.querySelectorAll('.ref-scan-cb:checked')]
                    .map((cb) => String(cb.dataset.key || '').trim())
                    .filter(Boolean);

                const usedVarNames = new Set();
                const oldByKey = new Map((ui.refs || []).map((ref) => [String(ref.entryKey || ''), ref]));

                const nextRefs = checkedKeys.map((entryKey) => {
                    const old = oldByKey.get(entryKey);
                    const varName = (old?.varName && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(old.varName))
                        ? (usedVarNames.add(old.varName), old.varName)
                        : buildAutoVarName(entryKey, usedVarNames);
                    return {
                        entryKey,
                        varName,
                        label: (old?.label && String(old.label).trim()) ? String(old.label).trim() : entryKey,
                    };
                });

                ui.tasks = collectTasksFromUI();
                ui.refs = nextRefs;
                ui.scanMode = false;
                renderRefPool();
                renderTaskSlots();
            }
            await saveCurrentSchemeFromUI();
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
            window.toastr?.success?.(`✅ 已保存 ${ui.refs.length} 个参考条目（仅保留勾选项）`);
        } catch (e) {
            window.toastr?.error?.('保存失败: ' + e.message);
        }
    });
}

function collectTasksFromUI() {
    const tasks = [];
    document.querySelectorAll('.task-card[data-id]').forEach((card) => {
        const id = parseInt(card.dataset.id, 10);
        if (isNaN(id)) return;

        const useRefs = [...card.querySelectorAll(`.ref-cb[data-id="${id}"]:checked`)].map((cb) => cb.dataset.var);
        const useOutputs = [...card.querySelectorAll(`.output-cb[data-id="${id}"]:checked`)].map((cb) => cb.dataset.var);

        const insertPosition = parseInt(card.querySelector(`.task-position[data-id="${id}"]`)?.value, 10) || 0;
        const depth = parseInt(card.querySelector(`.task-depth[data-id="${id}"]`)?.value, 10) || 4;
        const order = parseInt(card.querySelector(`.task-order[data-id="${id}"]`)?.value, 10) || 100;

        const cyclePosRaw = (card.querySelector(`.task-floor[data-id="${id}"]`)?.value || '')
            .split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
        const firstPos = cyclePosRaw.length > 0 ? cyclePosRaw[0] : 0;

        tasks.push(config.normalizeTask({
            id,
            enabled: !!card.querySelector(`.task-enabled[data-id="${id}"]`)?.checked,
            displayName: card.querySelector(`.task-name[data-id="${id}"]`)?.value || '',
            cyclePositions: cyclePosRaw,
            cyclePosition: firstPos,
            triggerFloor: firstPos,
            promptKey: card.querySelector(`.task-prompt-select[data-id="${id}"]`)?.value || '',
            outputKey: card.querySelector(`.task-output[data-id="${id}"]`)?.value || '',
            extraKeys: card.querySelector(`.task-extrakeys[data-id="${id}"]`)?.value || '',
            outputVarName: `task_${id}_Output`,
            outputConstant: !!card.querySelector(`.task-const[data-id="${id}"]`)?.checked,
            outputDisable: card.querySelector(`.task-hide[data-id="${id}"]`)?.checked ? 1 : 0,
            selective: !!card.querySelector(`.task-sel[data-id="${id}"]`)?.checked,
            selectiveKeysEnabled: !!card.querySelector(`.task-selkeys-enabled[data-id="${id}"]`)?.checked,
            selectiveKeys: (card.querySelector(`.task-selkeys-enabled[data-id="${id}"]`)?.checked
                ? (card.querySelector(`.task-selkeys-input[data-id="${id}"]`)?.value || '').split(',').map((s) => s.trim()).filter(Boolean)
                : []),
            keywordScanEnabled: !!card.querySelector(`.task-keyword-scan-enabled[data-id="${id}"]`)?.checked,
            keywordScanKeywords: [...card.querySelectorAll(`.task-keyword-scan-input[data-id="${id}"]`)].map((input) => input.value.trim()).filter(Boolean),
            manualOnly: !!card.querySelector(`.task-manual-only[data-id="${id}"]`)?.checked,
            readChatVars: !!card.querySelector(`.task-read-chat-vars[data-id="${id}"]`)?.checked,
            readTagMode: card.querySelector(`.task-readtag-mode[data-id="${id}"]`)?.value || '',
            readTags: (card.querySelector(`.task-readtags[data-id="${id}"]`)?.value || '').split(',').map((s) => s.trim()).filter(Boolean),
            noRecursion: !!card.querySelector(`.task-no-recursion[data-id="${id}"]`)?.checked,
            position: insertPosition,
            depth,
            order,
            useReferences: useRefs,
            useOutputs: useOutputs,
        }));
    });

    // 导演模式字段（优先级/简介在导演页编辑，任务卡不渲染）从 ui.tasks 合并回传，避免重建任务对象时丢失
    for (const t of tasks) {
        const prev = (ui.tasks || []).find((pt) => pt.id === t.id);
        if (prev) {
            t.directorPriority = Number.isFinite(Number(prev.directorPriority)) ? Math.round(Number(prev.directorPriority)) : 0;
            t.directorSummary = String(prev.directorSummary || '');
        }
    }

    const refKeyByVar = new Map((ui.refs || []).map((r) => [String(r.varName || ''), String(r.entryKey || '').trim()]));
    const outputKeyByVar = new Map(tasks.map((t) => [String(t.outputVarName || `task_${t.id}_Output`), String(t.outputKey || '').trim()]));

    for (const t of tasks) {
        const selectedRefKeys = (Array.isArray(t.useReferences) ? t.useReferences : [])
            .map((varName) => refKeyByVar.get(String(varName || '')) || '')
            .filter(Boolean);
        const selfOutputVar = String(t.outputVarName || `task_${t.id}_Output`);
        t.useOutputs = (Array.isArray(t.useOutputs) ? t.useOutputs : []).filter((varName) => {
            if (String(varName || '') === selfOutputVar) return true;
            const outKey = outputKeyByVar.get(String(varName || ''));
            if (!outKey) return true;
            return !selectedRefKeys.some((refKey) => isKeywordSimilar(refKey, outKey));
        });
    }
    return tasks;
}

function renderKeywordScanRows(task) {
    const keywords = Array.isArray(task.keywordScanKeywords) ? task.keywordScanKeywords.map(String) : [];
    if (keywords.length === 0) {
        return '<div style="font-size:12px;color:#666;padding:6px 0;">未填写关键词：命中周期时默认发送分析</div>';
    }
    return keywords.map((keyword, idx) => `
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;">
            <input class="task-keyword-scan-input w250" data-id="${task.id}" value="${h(keyword)}" placeholder="输入正文关键词">
            <button type="button" class="btn outline small task-keyword-remove" data-id="${task.id}" data-index="${idx}">删除</button>
        </div>
    `).join('');
}

function renderTaskSlots() {
    const container = $('ra_task_slots');
    if (!container) return;

    if (ui.tasks.length === 0) {
        container.innerHTML = '<div class="empty-tasks">暂无任务，点击下方"添加新任务"按钮创建</div>';
        return;
    }

    const promptOptions = promptSelectableKeys(ui.scannedKeys || []);
    const promptOptionSet = new Set(promptOptions.map((k) => String(k)));
    const refNormSet = new Set((ui.refs || []).map((ref) => normalizeKeyword(ref?.entryKey || '')).filter(Boolean));

    container.innerHTML = ui.tasks.map((task) => {
        const positions = activePositionsOf(task);
        const positionsStr = positions.join(',') || '';
        const currentPrompt = String(task.promptKey || '').trim();
        const currentAllowed = !!currentPrompt && !refNormSet.has(normalizeKeyword(currentPrompt));
        let promptOptionsHtml = '<option value="">请选择关键词（先扫描）</option>';
        if (currentAllowed && !promptOptionSet.has(currentPrompt)) {
            promptOptionsHtml += `<option value="${h(currentPrompt)}" selected>${h(currentPrompt)}（当前）</option>`;
        }
        promptOptionsHtml += promptOptions.map((k) => `<option value="${h(k)}" ${currentPrompt === k ? 'selected' : ''}>${h(k)}</option>`).join('');

        return `
        <div class="task-card ${task.enabled ? '' : 'disabled'} ${ui.expandedTasks.has(task.id) ? '' : 'collapsed'}" data-id="${task.id}">
            <div class="task-card-header">
                <button type="button" class="task-toggle-btn" data-id="${task.id}" title="展开/收起此任务的详细配置">${ui.expandedTasks.has(task.id) ? '▾' : '▸'} 配置</button>
                <label class="inline"><input type="checkbox" class="task-enabled" data-id="${task.id}" ${task.enabled ? 'checked' : ''}> 启用</label>
                <span class="task-card-title">#${task.id}</span>
                <input class="task-name w120" data-id="${task.id}" value="${h(task.displayName || '')}" placeholder="任务名称">
                <label class="inline" title="在周期的第几次AI回复时触发（支持多个，逗号分隔，如 5,10,15）">周期位置<input class="task-floor w120" data-id="${task.id}" value="${h(positionsStr)}" placeholder="5,10,15"></label>
                <button type="button" class="task-delete-btn" data-id="${task.id}">✕ 删除</button>
            </div>
            <div class="task-card-body">
                <div class="form-row">
                    <span class="form-label">提示词条目</span>
                    <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <input type="text" class="task-prompt-filter w250" data-id="${task.id}" value="${h(ui.taskPromptFilters[task.id] || '')}" placeholder="🔍 输入过滤条目...">
                        <select class="task-prompt-select w250" data-id="${task.id}">${promptOptionsHtml}</select>
                        <button type="button" class="btn outline small task-scan-prompt" data-id="${task.id}">🔍 扫描关键词</button>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">输出条目</span>
                    <input class="task-output w250" data-id="${task.id}" value="${h(task.outputKey || '')}" placeholder="世界书关键词">
                </div>
                <div class="tip" style="margin-top:0;padding:6px 8px;font-size:11px;">
                    这是分析结果写入的聊天世界书条目名称，不要与"提示词条目"重复。
                </div>
                <div class="form-row" style="background:#e8f4e8;padding:8px 10px;border-radius:3px;">
                    <span class="form-label">📤 输出变量</span>
                    <code style="font-size:14px;font-weight:700;color:#1E4B8E;">{{task_${task.id}_Output}}</code>
                    <span style="font-size:12px;color:#666;margin-left:8px;">← 其他任务可用此变量引用本任务输出</span>
                </div>
                <div class="form-row">
                    <span class="form-label">额外关键词</span>
                    <input class="task-extrakeys w250" data-id="${task.id}" value="${h(task.extraKeys || '')}" placeholder="角色名等，逗号分隔">
                </div>
                <div class="form-row">
                    <span class="form-label">标签过滤</span>
                    <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <select class="task-readtag-mode w150" data-id="${task.id}" title="阅读时对正文标签的处理">
                            <option value="">不过滤（原文）</option>
                            <option value="include" ${task.readTagMode === 'include' ? 'selected' : ''}>只读列出标签（解包内容）</option>
                            <option value="exclude" ${task.readTagMode === 'exclude' ? 'selected' : ''}>剥除列出标签</option>
                        </select>
                        <input class="task-readtags w250" data-id="${task.id}" value="${h((task.readTags || []).join(','))}" placeholder="标签名，逗号分隔，如：maintext">
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">触发方式</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:8px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-manual-only" data-id="${task.id}" ${task.manualOnly ? 'checked' : ''}> 仅手动触发（摘出周期与导演调度，只保留命令/前端手动执行与关键词扫描）</label>
                        <span style="font-size:11px;color:#888;">适合前端联动任务（索敌/商店/合约等）：打开界面或点按钮时才运行，AI 不自动跑</span>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">正文扫描</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:8px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-keyword-scan-enabled" data-id="${task.id}" ${task.keywordScanEnabled ? 'checked' : ''}> 使用关键词扫描机制</label>
                        <div class="task-keyword-scan-wrap ${task.keywordScanEnabled ? '' : 'hidden'}" data-id="${task.id}" style="width:100%;">
                            <div class="task-keyword-scan-list" data-id="${task.id}">${renderKeywordScanRows(task)}</div>
                            <button type="button" class="btn outline small task-keyword-add" data-id="${task.id}">添加关键词</button>
                            <div class="tip" style="margin-top:6px;padding:6px 8px;font-size:11px;">
                                勾选后会在发送API前扫描正文；未填写关键词时，命中周期就照常分析；填写多个关键词时，命中任意一个才发送。
                            </div>
                        </div>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">变量阅读</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:6px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-read-chat-vars" data-id="${task.id}" ${task.readChatVars ? 'checked' : ''}> 阅读最新变量</label>
                        <span class="tip" style="padding:4px 8px;font-size:11px;">勾选后分析时会把聊天变量（含全局变量）的当前最新值注入提示词作为素材；只读变量本身，不读变量历史。</span>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">输出属性</span>
                    <span class="form-value" style="display:flex;gap:12px;flex-wrap:wrap;">
                        <label class="inline"><input type="checkbox" class="task-const output-mode-radio" data-id="${task.id}" data-group="task_${task.id}" ${task.outputConstant ? 'checked' : ''}> 🔵 蓝灯</label>
                        <label class="inline"><input type="checkbox" class="task-sel output-mode-radio" data-id="${task.id}" data-group="task_${task.id}" ${task.selective ? 'checked' : ''}> 🟢 绿灯</label>
                        <label class="inline"><input type="checkbox" class="task-hide output-mode-radio" data-id="${task.id}" data-group="task_${task.id}" ${task.outputDisable ? 'checked' : ''}> ⚫ 禁用条目</label>
                        <span style="border-left:1px solid #999;padding-left:12px;margin-left:4px;">
                            <label class="inline"><input type="checkbox" class="task-no-recursion" data-id="${task.id}" ${task.noRecursion ? 'checked' : ''}> 🚫 不可递归</label>
                        </span>
                    </span>
                </div>
                <div class="tip" style="margin-top:4px;margin-bottom:8px;padding:6px 8px;font-size:11px;">
                    🔵蓝灯=始终激活 | 🟢绿灯=关键词触发 | ⚫禁用条目=不注入故事 | 🚫不可递归=禁止递归触发
                </div>
                <div class="form-row">
                    <span class="form-label">过滤关键词</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:6px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-selkeys-enabled" data-id="${task.id}" ${task.selectiveKeysEnabled ? 'checked' : ''}> 使用可选过滤关键词</label>
                        <input class="task-selkeys-input w250" data-id="${task.id}" value="${h((Array.isArray(task.selectiveKeys) ? task.selectiveKeys : []).join(', '))}" placeholder="逗号分隔，如：nsfw" ${task.selectiveKeysEnabled ? '' : 'hidden'}>
                        <span class="tip" style="padding:4px 8px;font-size:11px;">仅 🟢绿灯 输出条目生效：勾选并填入内容后，条目需「主关键词＋过滤关键词」同时命中才激活；不勾选时输出条目绝不携带任何过滤关键词（历史残留会被自动清理）。</span>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">📍 插入位置</span>
                    <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <select class="task-position w150" data-id="${task.id}">
                            <option value="0" ${(task.position ?? 0) === 0 ? 'selected' : ''}>角色设定之前</option>
                            <option value="1" ${task.position === 1 ? 'selected' : ''}>角色设定之后</option>
                            <option value="4" ${task.position === 4 ? 'selected' : ''}>深度定位 @D</option>
                        </select>
                        <span class="task-depth-wrap ${task.position === 4 ? '' : 'hidden'}" data-id="${task.id}">
                            <label class="inline">深度<input class="task-depth w100" data-id="${task.id}" type="number" min="0" max="999" value="${task.depth ?? 4}" placeholder="4"></label>
                        </span>
                        <label class="inline">顺序<input class="task-order w100" data-id="${task.id}" type="number" min="0" max="9999" value="${task.order ?? 100}" placeholder="100"></label>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">引用参考池</span>
                    <div class="checkbox-group task-refs" data-id="${task.id}"></div>
                </div>
                <div class="form-row">
                    <span class="form-label">引用任务输出</span>
                    <div class="checkbox-group task-outputs" data-id="${task.id}"></div>
                </div>
            </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.task-enabled').forEach((cb) => {
        on(cb, 'change', () => {
            const id = parseInt(cb.dataset.id, 10);
            const card = container.querySelector(`.task-card[data-id="${id}"]`);
            if (card) card.classList.toggle('disabled', !cb.checked);
            renderCycleInfo();
        });
    });

    container.querySelectorAll('.task-delete-btn').forEach((btn) => {
        on(btn, 'click', () => {
            const id = parseInt(btn.dataset.id, 10);
            const idx = ui.tasks.findIndex((t) => t.id === id);
            if (idx >= 0) {
                const name = ui.tasks[idx].displayName || `任务#${id}`;
                if (window.confirm(`确定删除 "${name}" 吗？`)) {
                    ui.tasks = collectTasksFromUI();
                    const delIdx = ui.tasks.findIndex((t) => t.id === id);
                    if (delIdx >= 0) ui.tasks.splice(delIdx, 1);
                    renderTaskSlots();
                    renderCycleInfo();
                    window.toastr?.info?.(`已删除 ${name}`);
                }
            }
        });
    });

    container.querySelectorAll('.task-scan-prompt').forEach((btn) => {
        on(btn, 'click', async () => {
            const id = parseInt(btn.dataset.id, 10);
            if (isNaN(id)) return;
            const sel = container.querySelector(`.task-prompt-select[data-id="${id}"]`);
            if (!sel) return;
            try {
                const oldText = btn.textContent;
                btn.disabled = true;
                btn.textContent = '扫描中...';
                const keys = await ensureScannedKeys();
                const availableKeys = promptSelectableKeys(keys);
                const task = ui.tasks.find((t) => t.id === id);
                const current = String(task?.promptKey || sel.value || '').trim();
                sel.innerHTML = '<option value="">请选择关键词...</option>' + availableKeys.map((k) => `<option value="${h(k)}">${h(k)}</option>`).join('');
                sel.value = (current && availableKeys.includes(current)) ? current : '';
                sel.disabled = availableKeys.length === 0;
                btn.textContent = oldText;
            } catch (e) {
                window.toastr?.error?.(`扫描失败: ${e.message}`);
                btn.textContent = '🔍 扫描关键词';
            } finally {
                btn.disabled = false;
            }
        });
    });

    container.querySelectorAll('.task-floor').forEach((input) => {
        on(input, 'input', renderCycleInfo);
    });
    container.querySelectorAll('.task-name').forEach((input) => {
        on(input, 'input', renderCycleInfo);
    });
    container.querySelectorAll('.task-position').forEach((sel) => {
        on(sel, 'change', () => {
            const depthWrap = container.querySelector(`.task-depth-wrap[data-id="${sel.dataset.id}"]`);
            if (depthWrap) depthWrap.classList.toggle('hidden', sel.value !== '4');
        });
    });
    container.querySelectorAll('.output-mode-radio').forEach((cb) => {
        on(cb, 'change', () => {
            if (!cb.checked) return;
            const group = cb.dataset.group;
            if (!group) return;
            container.querySelectorAll(`.output-mode-radio[data-group="${group}"]`).forEach((other) => {
                if (other !== cb) other.checked = false;
            });
        });
    });
    container.querySelectorAll('.task-selkeys-enabled').forEach((cb) => {
        on(cb, 'change', () => {
            const input = container.querySelector(`.task-selkeys-input[data-id="${cb.dataset.id}"]`);
            if (input) input.hidden = !cb.checked;
        });
    });
    container.querySelectorAll('.task-keyword-scan-enabled').forEach((cb) => {
        on(cb, 'change', () => {
            const id = parseInt(cb.dataset.id, 10);
            const task = ui.tasks.find((t) => t.id === id);
            if (task) task.keywordScanEnabled = cb.checked;
            const wrap = container.querySelector(`.task-keyword-scan-wrap[data-id="${id}"]`);
            if (wrap) wrap.classList.toggle('hidden', !cb.checked);
        });
    });
    container.querySelectorAll('.task-keyword-add').forEach((btn) => {
        on(btn, 'click', () => {
            const id = parseInt(btn.dataset.id, 10);
            ui.tasks = collectTasksFromUI();
            const task = ui.tasks.find((t) => t.id === id);
            if (!task) return;
            task.keywordScanEnabled = true;
            task.keywordScanKeywords = [...(task.keywordScanKeywords || []).map(String), ''];
            renderTaskSlots();
        });
    });
    container.querySelectorAll('.task-keyword-remove').forEach((btn) => {
        on(btn, 'click', () => {
            const id = parseInt(btn.dataset.id, 10);
            const index = parseInt(btn.dataset.index, 10);
            ui.tasks = collectTasksFromUI();
            const task = ui.tasks.find((t) => t.id === id);
            if (!task || isNaN(index)) return;
            task.keywordScanKeywords = (task.keywordScanKeywords || []).filter((_, i) => i !== index);
            renderTaskSlots();
        });
    });
    container.querySelectorAll('.task-keyword-scan-input').forEach((input) => {
        on(input, 'input', () => {
            const id = parseInt(input.dataset.id, 10);
            const task = ui.tasks.find((t) => t.id === id);
            if (!task) return;
            task.keywordScanKeywords = [...container.querySelectorAll(`.task-keyword-scan-input[data-id="${id}"]`)].map((el) => el.value);
        });
    });

    container.querySelectorAll('.task-prompt-filter').forEach((input) => {
        const id = parseInt(input.dataset.id, 10);
        on(input, 'input', () => {
            ui.taskPromptFilters[id] = input.value;
            const select = container.querySelector(`.task-prompt-select[data-id="${id}"]`);
            if (select) applyPromptFilter(select, input.value);
        });
        const select = container.querySelector(`.task-prompt-select[data-id="${id}"]`);
        if (select) applyPromptFilter(select, ui.taskPromptFilters[id] || '');
    });

    updateRefCheckboxes();
}

/**
 * 当前可勾选的内置参考条目：参考池中存在同关键词条目时该内置项被遮蔽（隐藏），
 * 此时勾选"约束库"勾的是创作者自己加入池中的条目；引擎侧始终世界书优先，
 * 无论面板状态如何都会正确解析（世界书有同名条目即使用户条目，读不到才用内置内容）。
 * 注意：只看已加入参考池的条目——扫描到但未加入参考池的同关键词条目不遮蔽
 * （那不是"已创造的参考条目"，隐藏会导致默认勾选丢失可勾复选框）。
 */
function activeBuiltinRefs() {
    const candidates = (ui.refs || []).map((r) => r.entryKey);
    return BUILTIN_REFERENCES.filter((b) => !findShadowingKey(b, candidates));
}

function updateRefCheckboxes() {
    const activeBuiltins = activeBuiltinRefs();
    document.querySelectorAll('.task-refs').forEach((el) => {
        const id = parseInt(el.dataset.id, 10);
        const task = ui.tasks.find((t) => t.id === id);
        const used = task?.useReferences || [];
        const items = [
            ...ui.refs.map((ref) => {
                const checked = used.includes(ref.varName) ? 'checked' : '';
                return `<label><input type="checkbox" class="ref-cb" data-id="${id}" data-var="${h(ref.varName)}" ${checked}> ${h(ref.label || ref.varName)}</label>`;
            }),
            ...activeBuiltins.map((b) => {
                const checked = used.includes(b.varName) ? 'checked' : '';
                return `<label title="插件内置的约束库内容（反八股检查标准）。若世界书存在同名条目则本项自动隐藏，分析时改用你的条目。"><input type="checkbox" class="ref-cb" data-id="${id}" data-var="${h(b.varName)}" ${checked}> ${h(b.label)}（内置）</label>`;
            }),
        ];
        el.innerHTML = items.join('') || '<span style="color:#555;font-size:13px;">无</span>';
    });

    const outputVars = ui.tasks.map((t) => ({ varName: t.outputVarName || `task_${t.id}_Output`, label: t.displayName || `任务#${t.id}`, id: t.id }));
    document.querySelectorAll('.task-outputs').forEach((el) => {
        const currentId = parseInt(el.dataset.id, 10);
        const task = ui.tasks.find((t) => t.id === currentId);
        const used = task?.useOutputs || [];
        el.innerHTML = outputVars.map((o) => {
            const isSelf = o.id === currentId;
            const checked = used.includes(o.varName) ? 'checked' : '';
            const label = isSelf ? `${h(o.label)} (上次结果)` : h(o.label);
            const style = isSelf ? 'background:#e8f5e9;border-color:#4caf50;' : '';
            return `<label style="${style}"><input type="checkbox" class="output-cb" data-id="${currentId}" data-var="${h(o.varName)}" ${checked}> ${label}</label>`;
        }).join('') || '<span style="color:#555;font-size:13px;">无</span>';
    });
}

function renderCycleInfo() {
    const lengthBadge = $('ra_cycle_length_badge');
    const counterBadge = $('ra_cycle_counter_badge');
    const timeline = $('ra_cycle_timeline');
    const taskList = $('ra_cycle_task_list');
    if (!lengthBadge || !timeline || !taskList) return;

    const c = ctx();
    const currentCounter = c ? countAiReplies(c.chat) : 0;

    // 导演模式：时间线动态跟随导演计划（绝对楼层），不再读静态周期位置
    const ds = engine.getEngineState()?.director;
    if (ds?.enabled) {
        renderDirectorCycle(ds, { lengthBadge, counterBadge, timeline, taskList, currentCounter });
        return;
    }

    const tasksFromUI = [];
    document.querySelectorAll('.task-card[data-id]').forEach((card) => {
        const taskId = parseInt(card.dataset.id, 10);
        if (isNaN(taskId)) return;
        const enabled = !!card.querySelector(`.task-enabled[data-id="${taskId}"]`)?.checked;
        const name = card.querySelector(`.task-name[data-id="${taskId}"]`)?.value || `任务#${taskId}`;
        const positionsRaw = (card.querySelector(`.task-floor[data-id="${taskId}"]`)?.value || '')
            .split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
        if (enabled && positionsRaw.length > 0) {
            tasksFromUI.push({ id: taskId, name, positions: positionsRaw });
        }
    });

    if (tasksFromUI.length === 0) {
        lengthBadge.textContent = '周期长度：未配置任务';
        counterBadge.textContent = `AI回复：${currentCounter}`;
        timeline.innerHTML = `
            <div class="cycle-track"><div class="cycle-axis"></div></div>
            <div style="text-align:center;padding:16px;color:#666;position:relative;z-index:1;">请添加分析任务</div>`;
        taskList.innerHTML = '';
        return;
    }

    let maxPosition = 0;
    for (const task of tasksFromUI) {
        const taskMax = Math.max(...task.positions);
        if (taskMax > maxPosition) maxPosition = taskMax;
    }
    const currentPosition = maxPosition > 0 ? ((currentCounter % maxPosition) || maxPosition) : 0;

    lengthBadge.textContent = `周期长度：${maxPosition} 次AI回复`;
    counterBadge.textContent = `AI回复：${currentCounter} (位置${currentPosition})`;
    counterBadge.title = '当前AI回复楼层数（从聊天记录现算，无需重置）';

    const allEvents = tasksFromUI
        .map((task) => ({
            position: Math.min(...task.positions),
            positionsDisplay: task.positions.join(','),
            name: task.name,
            allPositions: task.positions,
        }))
        .sort((a, b) => a.position - b.position);

    let prevLeftPercent = -100;
    allEvents.forEach((event) => {
        const leftPercent = 10 + (event.position / maxPosition) * 80;
        const gap = leftPercent - prevLeftPercent;
        if (gap >= 20) event._level = 'l1';
        else if (gap >= 11) event._level = 'l2';
        else event._level = 'l3';
        prevLeftPercent = leftPercent;
    });
    for (let i = 1; i < allEvents.length; i++) {
        if (allEvents[i]._level === 'l3' && allEvents[i - 1]._level === 'l3' && i % 2 === 0) {
            allEvents[i]._level = 'l2';
        }
    }

    let trackHtml = '<div class="cycle-track"><div class="cycle-axis"></div>';
    allEvents.forEach((event) => {
        const leftPercent = 10 + (event.position / maxPosition) * 80;
        trackHtml += `
            <div class="cycle-marker ${event._level || 'l1'}" style="left:${leftPercent}%;">
                <span class="marker-line task"></span>
                <span class="marker-dot task"></span>
                <span class="marker-floor">位置${event.positionsDisplay}</span>
                <span class="marker-label">${h(event.name)}</span>
            </div>`;
    });
    trackHtml += `
        <div class="cycle-marker l1" style="left:96%;opacity:0.65;">
            <span class="marker-line" style="background:#8a8a8a;box-shadow:none;"></span>
            <span class="marker-dot end"></span>
            <span class="marker-floor">周期结束</span>
            <span class="marker-label" style="font-size:10px;color:#666;">🔁 回到位置1</span>
        </div>`;
    trackHtml += '</div>';
    timeline.innerHTML = trackHtml;

    let listHtml = '<div style="font-size:12px;font-weight:600;color:#666;margin-bottom:8px;">📋 任务执行顺序（按周期位置）：</div>';
    allEvents.forEach((event, i) => {
        const isCurrent = event.allPositions.includes(currentPosition);
        listHtml += `
            <div class="cycle-task-item" style="${isCurrent ? 'background:#e3f2fd;border-color:#2196f3;' : ''}">
                <span class="floor-badge" style="${isCurrent ? 'box-shadow:0 0 0 2px #2196f3;' : ''}">位置${event.positionsDisplay}</span>
                <span class="task-name">${i + 1}. ${h(event.name)}${isCurrent ? ' 👈 当前' : ''}</span>
                <span class="output-var">{{task_${event.id}_Output}}</span>
            </div>`;
    });
    listHtml += `
        <div class="cycle-task-item" style="background:#f0f0e8;border-style:dashed;">
            <span class="floor-badge" style="background:#666;">位置${maxPosition}后</span>
            <span class="task-name" style="color:#666;">🔄 新周期开始，回到位置1</span>
            <span class="output-var" style="color:#888;">周期循环</span>
        </div>`;
    taskList.innerHTML = listHtml;
}

/** 导演计划图表构建（创作者时间线与玩家任务时间表共用）：🎬起点→任务点位（已触发✅）→▶当前→🎬下次导演 */
function buildDirectorCycleParts(ds, currentCounter) {
    const anchor = ds.anchor || 0;
    const nextFloor = ds.nextDirectorFloor || (anchor + ds.cycleLength);
    const span = Math.max(1, nextFloor - anchor);
    const nameOf = (taskId) => {
        const t = ui.tasks.find((x) => x.id === taskId);
        return t ? (t.displayName || `任务#${t.id}`) : `任务#${taskId}`;
    };
    const badge = ds.aggressive ? `导演间隔：由导演自决（下次第${nextFloor}楼）` : `周期长度：${ds.cycleLength} 次AI回复`;
    const counter = `AI回复：${currentCounter}（偏移${ds.offset}）`;

    if (!ds.planReady) {
        return { waiting: true, waitNote: `等待导演排期（下次导演：第${nextFloor}楼）`, badge, counter };
    }

    const events = (ds.planAssignments || [])
        .map((a) => ({ floor: a.floor, taskId: a.taskId, name: nameOf(a.taskId) }))
        .sort((a, b) => a.floor - b.floor);

    // 标签错层（与静态时间线同规则）
    let prevLeft = -100;
    events.forEach((ev) => {
        const left = 10 + ((ev.floor - anchor) / span) * 80;
        const gap = left - prevLeft;
        ev._level = gap >= 20 ? 'l1' : gap >= 11 ? 'l2' : 'l3';
        prevLeft = left;
    });
    for (let i = 1; i < events.length; i++) {
        if (events[i]._level === 'l3' && events[i - 1]._level === 'l3' && i % 2 === 0) events[i]._level = 'l2';
    }

    let trackHtml = '<div class="cycle-track"><div class="cycle-axis"></div>';
    trackHtml += `
        <div class="cycle-marker l1" style="left:10%;">
            <span class="marker-line" style="background:#C41E3A;"></span>
            <span class="marker-dot director"></span>
            <span class="marker-floor">第${anchor}楼</span>
            <span class="marker-label" style="color:#C41E3A;font-weight:600;">🎬 导演</span>
        </div>`;
    events.forEach((ev) => {
        const left = 10 + ((ev.floor - anchor) / span) * 80;
        const done = ev.floor <= currentCounter;
        trackHtml += `
            <div class="cycle-marker ${ev._level}" style="left:${left}%;${done ? 'opacity:0.75;' : ''}">
                <span class="marker-line task"></span>
                <span class="marker-dot task"></span>
                <span class="marker-floor">第${ev.floor}楼${done ? ' ✅' : ''}</span>
                <span class="marker-label">${h(ev.name)}</span>
            </div>`;
    });
    if (currentCounter > anchor && currentCounter < nextFloor) {
        const left = 10 + ((currentCounter - anchor) / span) * 80;
        trackHtml += `
        <div class="cycle-marker l1" style="left:${left}%;">
            <span class="marker-line" style="background:#2196f3;"></span>
            <span class="marker-dot" style="background:#2196f3;"></span>
            <span class="marker-floor" style="color:#2196f3;">当前</span>
            <span class="marker-label" style="font-size:10px;color:#2196f3;">▶ 第${currentCounter}楼</span>
        </div>`;
    }
    trackHtml += `
        <div class="cycle-marker l1" style="left:96%;opacity:0.85;">
            <span class="marker-line" style="background:#C41E3A;box-shadow:none;"></span>
            <span class="marker-dot director"></span>
            <span class="marker-floor">第${nextFloor}楼</span>
            <span class="marker-label" style="font-size:10px;color:#C41E3A;">🎬 下次导演${ds.aggressive ? '（导演自决）' : ''}</span>
        </div>`;
    trackHtml += '</div>';

    let listHtml = `<div style="font-size:12px;font-weight:600;color:#666;margin-bottom:8px;">📋 导演计划（第${ds.runSeq}次执导${ds.aggressive ? '·激进' : ''}，按楼层）：</div>`;
    events.forEach((ev, i) => {
        const done = ev.floor <= currentCounter;
        listHtml += `
            <div class="cycle-task-item" style="${done ? 'background:#e8f5e9;' : ''}">
                <span class="floor-badge" style="${done ? 'background:#2C5530;' : ''}">第${ev.floor}楼</span>
                <span class="task-name">${i + 1}. ${h(ev.name)}${done ? ' ✅ 已触发' : ''}</span>
                <span class="output-var">{{task_${ev.taskId}_Output}}</span>
            </div>`;
    });
    listHtml += `
        <div class="cycle-task-item" style="background:#fdf3f4;border-style:dashed;">
            <span class="floor-badge" style="background:#C41E3A;">第${nextFloor}楼</span>
            <span class="task-name" style="color:#C41E3A;">🎬 下次导演${ds.aggressive ? '（间隔由导演自决）' : `（周期${ds.cycleLength}）`}</span>
            <span class="output-var" style="color:#888;">导演排期</span>
        </div>`;

    return { waiting: false, badge, counter, track: trackHtml, list: listHtml };
}

/** 导演模式时间线（创作者面板任务页）：徽章 + 图表 + 任务列表分区渲染 */
function renderDirectorCycle(ds, els) {
    const { lengthBadge, counterBadge, timeline, taskList, currentCounter } = els;
    const parts = buildDirectorCycleParts(ds, currentCounter);
    lengthBadge.textContent = parts.badge;
    counterBadge.textContent = parts.counter;
    counterBadge.title = '当前AI回复楼层数；导演模式下以“自上次导演起的偏移”显示';
    if (parts.waiting) {
        timeline.innerHTML = `
            <div class="cycle-track"><div class="cycle-axis"></div></div>
            <div style="text-align:center;padding:16px;color:#666;position:relative;z-index:1;">${parts.waitNote}</div>`;
        taskList.innerHTML = '<div style="font-size:12px;color:#666;padding:8px;">导演尚未生成本次计划——可在导演页手动执行一次排期</div>';
        return;
    }
    timeline.innerHTML = parts.track;
    taskList.innerHTML = parts.list;
}

async function saveCurrentSchemeFromUI() {
    const { data } = config.resolveConfig();
    const presets = data.presets;
    const idx = presets.findIndex((p) => p.id === ui.editingPresetId);
    if (idx < 0) return;

    const schemeName = $('ra_scheme_name_input')?.value.trim() || presets[idx].name || '未命名';
    presets[idx] = {
        ...presets[idx],
        name: schemeName,
        referencePool: ui.refs,
        tasks: collectTasksFromUI(),
        nextTaskId: ui.nextTaskId,
        director: config.normalizePreset({ director: collectDirectorFromUI() }).director,
    };
    config.saveConfigData(data);
}

function loadSchemeToUI(presetId) {
    const { data } = config.resolveConfig();
    const preset = data.presets.find((p) => p.id === presetId);
    if (!preset) return;

    ui.editingPresetId = preset.id;
    $('ra_scheme_name_input').value = preset.name || '未命名';

    const activateBtn = $('ra_scheme_activate_btn');
    if (activateBtn) {
        const isActive = preset.id === data.activePresetId;
        activateBtn.textContent = isActive ? '✅ 已激活' : '🎯 激活';
        activateBtn.disabled = isActive;
    }
    const deleteBtn = $('ra_scheme_delete_btn');
    if (deleteBtn) deleteBtn.disabled = data.presets.length <= 1;

    ui.refs = preset.referencePool ? [...preset.referencePool] : [];
    renderRefPool();

    ui.tasks = preset.tasks ? preset.tasks.map((t) => ({ ...t })) : [];
    ui.nextTaskId = preset.nextTaskId || (ui.tasks.length > 0 ? Math.max(...ui.tasks.map((t) => t.id || 0)) + 1 : 1);
    ui.director = preset.director ? config.normalizePreset({ director: preset.director }).director : config.normalizePreset({}).director;
    renderTaskSlots();
    renderCycleInfo();
    if (ui.directorViewActive) renderDirectorView();
}

// ---------- 导演模式视图 ----------

function renderDirectorRefs(dir) {
    const refs = ui.refs || [];
    if (refs.length === 0) {
        return '<span style="color:#555;font-size:13px;">参考条目池为空——先在"参考条目"页扫描并加入条目，再回到这里勾选供导演阅读。</span>';
    }
    const selected = new Set(dir.useReferences || []);
    return refs.map((ref) => `
        <label><input type="checkbox" class="director-ref-cb" data-var="${h(ref.varName)}" ${selected.has(ref.varName) ? 'checked' : ''}> ${h(ref.label || ref.entryKey)}</label>
    `).join('');
}

function renderDirectorTasks(tasks) {
    return tasks.map((t) => `
        <div class="director-task-row" style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">
            <span style="min-width:110px;font-weight:600;font-size:13px;">#${t.id} ${h(t.displayName || '')}</span>
            <label style="font-size:12px;color:#666;display:flex;align-items:center;gap:4px;">优先级
                <input type="number" class="director-priority w80" data-id="${t.id}" value="${Number(t.directorPriority) || 0}" min="0" max="99">
            </label>
            <input type="text" class="director-summary w250" data-id="${t.id}" value="${h(t.directorSummary || '')}" placeholder="任务简介（留空自动从提示词条目提取）">
            <button type="button" class="btn outline small director-brief-preview" data-id="${t.id}" title="预览导演将收到的任务简介">👁 预览简介</button>
        </div>
    `).join('');
}

function updateDirectorStatus() {
    const el = $('ra_director_status');
    if (!el) return;
    const ds = engine.getEngineState()?.director;
    if (!ds?.enabled) {
        el.innerHTML = '⚪ 导演周期未启用。勾选"启用导演周期"并保存后，导演将在下一条AI回复（周期位置1）自动排期。';
        return;
    }
    const lines = [];
    if (ds.planReady) {
        const planText = (ds.planAssignments || []).map((a) => `第${a.floor}楼→task${a.taskId}`).join('，');
        lines.push(`✅ 第${ds.runSeq}次执导计划就绪（${ds.planCount}个任务）${planText ? `：${planText}` : ''}`);
    } else {
        lines.push(`⚠️ 第${ds.runSeq}次执导暂无计划——等待导演运行${ds.lastRunOk === false ? '（上次运行失败，可手动重新执行）' : ''}`);
    }
    lines.push(`当前：偏移${ds.offset}（自上次导演起的AI回复数）｜下次导演：第${ds.nextDirectorFloor}楼${ds.aggressive ? '（激进模式，间隔由导演自决）' : `（周期${ds.cycleLength}）`}｜已触发${ds.wokenCount || 0}｜本周期手动${ds.manualRuns || 0}次`);
    lines.push(ds.apiOverride
        ? `导演API：独立（model=${ds.apiOverride.model || '跟随模型'}｜url${ds.apiOverride.urlSet ? '已覆盖' : '跟随'}｜key${ds.apiOverride.keySet ? '已覆盖' : '跟随'}）`
        : '导演API：跟随RUBY基础API（未勾选独立导演API）');
    if (ds.lastRunOk === false && ds.lastRunReason) lines.push(`上次失败原因：${h(ds.lastRunReason)}`);
    el.innerHTML = lines.join('<br>');
}

function renderDirectorView() {
    const container = $('ra_director_view');
    if (!container) return;
    const dir = ui.director || config.normalizePreset({}).director;
    ui.director = dir;
    const enabledTasks = ui.tasks.filter((t) => t.enabled);

    container.innerHTML = `
        <div class="form-section">
            <div class="form-header blue">■ 导演状态 <span class="director-help" data-help="导演每周期在位置1运行一次并生成调度表；此后每到计划位置自动唤醒对应任务。状态框实时显示当前周期、位置与计划覆盖情况。">?</span></div>
            <div class="form-body">
                <div id="ra_director_status" class="status-box">加载中...</div>
                <div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap;">
                    <button id="ra_director_run" class="btn red">🎬 立即执行导演排期</button>
                </div>
                <div class="tip" style="margin-top:8px;">手动执行会让导演立即重新规划本周期（重读正文生成新调度表），不影响已保存的周期参数。</div>
            </div>
        </div>
        <div class="form-section">
            <div class="form-header blue">■ 周期参数</div>
            <div class="form-body">
                <div class="form-row">
                    <span class="form-label">启用导演周期 <span class="director-help" data-help="勾选并保存后导演接管调度：所有普通任务的静态周期位置被忽略，由导演在每周期位置1排出各任务的触发位置；没被排到的任务本周期不跑。停用后恢复静态位置调度（书签保留，不丢数据）。">?</span></span>
                    <input type="checkbox" id="ra_director_enabled" class="director-enabled" ${dir.enabled ? 'checked' : ''}>
                </div>
                <div class="form-row">
                    <span class="form-label">周期长短 <span class="director-help" data-help="一个周期包含多少次AI回复。导演固定位于周期位置1（启用后下一两条AI回复即首跑），任务由导演排到位置2~周期长短之间。修改周期长短后下个周期生效。">?</span></span>
                    <input type="number" id="ra_director_cycle" class="director-cycle w120" min="2" max="200" value="${dir.cycleLength}">
                    <span style="font-size:12px;color:#666;">次AI回复</span>
                </div>
                <div class="form-row">
                    <span class="form-label">导演专注阅读 <span class="director-help" data-help="默认勾选：排期时正文只读每层首尾各100字（任务清单/参考条目/总结等参考照旧）。全文喂入会稀释输出格式纪律，是导演「输出未包yaml/解析不出位置任务」的主要诱因；排期质量主要取决于任务清单与参考，不需要全文。">?</span></span>
                    <input type="checkbox" id="ra_director_focus_read" class="director-focus-read" ${dir.focusRead !== false ? 'checked' : ''}>
                    <span style="font-size:12px;color:#666;">首</span>
                    <input type="number" class="director-skim-head w120" min="0" max="2000" value="${Number.isFinite(Number(dir.skimHead)) ? Number(dir.skimHead) : 100}">
                    <span style="font-size:12px;color:#666;">字 + 尾</span>
                    <input type="number" class="director-skim-tail w120" min="0" max="2000" value="${Number.isFinite(Number(dir.skimTail)) ? Number(dir.skimTail) : 100}">
                    <span style="font-size:12px;color:#666;">字</span>
                </div>
                <div class="form-row">
                    <span class="form-label">激进模式 <span class="director-help" data-help="勾选后导演可以自己决定下一次自己什么时候出现：每次排期时额外输出"下次导演间隔"（几条AI回复后再次执导），不再受固定周期长度约束——剧情密集处可频繁执导，铺垫期可长间隔。同时导演会收到上周期实际表现（计划数/触发数/手动次数）作为排期参考（非激进模式同样收到）。">?</span></span>
                    <input type="checkbox" id="ra_director_aggressive" class="director-aggressive" ${dir.aggressive ? 'checked' : ''}>
                </div>
                <div class="form-row">
                    <span class="form-label">最低任务间隔 <span class="director-help" data-help="相邻两次触发（含导演自己的位置1）至少间隔多少次AI回复。填0=完全由AI根据剧情节奏决定间隔；填N=硬性约束写入导演提示词，违反时仅记录警告不阻断。">?</span></span>
                    <input type="number" id="ra_director_spacing" class="director-spacing w120" min="0" max="50" value="${dir.minSpacing}">
                    <span style="font-size:12px;color:#666;">0 = 由AI决定</span>
                </div>
                <div class="form-row">
                    <span class="form-label">失败自动重试 <span class="director-help" data-help="导演输出格式错乱或内容不完整时的自动重试次数（只有这类错误会重试；接口本身失败不重试）。重试耗尽弹出红色警告，本周期空转等下周期，可随时点上方按钮手动重新执行。">?</span></span>
                    <input type="number" id="ra_director_retry" class="director-retry w120" min="0" max="10" value="${dir.retryLimit}">
                    <span style="font-size:12px;color:#666;">次</span>
                </div>
                <div class="form-row">
                    <span class="form-label">计划条目 <span class="director-help" data-help="导演排好的调度表写入这个聊天世界书条目，条目保持关闭状态、不注入对话，仅供引擎读取与排查。留空则不写条目（调度仍保存在聊天元数据里，功能不受影响）。">?</span></span>
                    <input type="text" id="ra_director_plankey" class="director-plankey w250" value="${h(dir.planKey || '')}" placeholder="ruby导演计划">
                </div>
            </div>
        </div>
        <div class="form-section">
            <div class="form-header blue">■ 参考条目 <span class="director-help" data-help="勾选世界书条目供导演阅读——创作者认为对排期重要的内容（世界观、人物关系等）会随调度提示词发给导演。与分析任务的参考条目池共用同一批条目，此处勾选只影响导演。导演API在玩家面板的API子页下配置。">?</span></div>
            <div class="form-body">
                <div id="ra_director_refs" class="checkbox-group">${renderDirectorRefs(dir)}</div>
            </div>
        </div>
        <div class="form-section">
            <div class="form-header blue">■ 任务优先级与简介 <span class="director-help" data-help="优先级：数字越大越优先（同数同级，0为普通），导演在同等条件下优先安排数字大的任务。简介：给导演看的一句话任务说明，留空则自动从任务的提示词条目里捕捉『该任务是为了/任务说明』等标记附近约200字作为切面简介。点预览按钮可查看实际捕捉到的内容。">?</span></div>
            <div class="form-body">
                <div id="ra_director_tasks">${renderDirectorTasks(enabledTasks)}</div>
                ${enabledTasks.length === 0 ? '<div class="tip" style="margin-top:8px;">暂无启用的任务——请先在任务配置页添加并启用任务，导演才有可调度的对象。</div>' : ''}
            </div>
        </div>
        <div class="btn-row" style="margin-top:12px;">
            <button id="ra_director_save" class="btn blue">💾 保存导演配置</button>
        </div>`;
    updateDirectorStatus();
    wireDirectorViewInputs(container);
}

function collectDirectorFromUI() {
    const base = ui.director || config.normalizePreset({}).director;
    const container = $('ra_director_view');
    // 视图尚未渲染（或已切回任务页且内容被重建）时保留现有值
    if (!container || !container.innerHTML.trim()) return base;
    const num = (sel, def, min) => {
        const v = parseInt(container.querySelector(sel)?.value, 10);
        return Number.isFinite(v) ? Math.max(min, v) : def;
    };
    return {
        ...base,
        enabled: !!container.querySelector('.director-enabled')?.checked,
        cycleLength: num('.director-cycle', base.cycleLength, 2),
        aggressive: !!container.querySelector('.director-aggressive')?.checked,
        minSpacing: num('.director-spacing', base.minSpacing, 0),
        retryLimit: num('.director-retry', base.retryLimit, 0),
        focusRead: !!container.querySelector('.director-focus-read')?.checked,
        skimHead: num('.director-skim-head', 100, 0),
        skimTail: num('.director-skim-tail', 100, 0),
        planKey: container.querySelector('.director-plankey')?.value.trim() || '',
        useReferences: [...container.querySelectorAll('.director-ref-cb:checked')].map((el) => el.dataset.var),
    };
}

function wireDirectorViewInputs(container) {
    on(container.querySelector('.director-enabled'), 'change', (e) => {
        ui.director.enabled = e.target.checked;
        triggerAutoSave();
        engine.reinit();
        updateDirectorStatus();
    });
    on(container.querySelector('.director-cycle'), 'change', (e) => {
        ui.director.cycleLength = Math.max(2, parseInt(e.target.value, 10) || 20);
        e.target.value = ui.director.cycleLength;
        triggerAutoSave();
        engine.reinit();
    });
    on(container.querySelector('.director-aggressive'), 'change', (e) => {
        ui.director.aggressive = e.target.checked;
        triggerAutoSave();
    });
    on(container.querySelector('.director-spacing'), 'change', (e) => {
        ui.director.minSpacing = Math.max(0, parseInt(e.target.value, 10) || 0);
        e.target.value = ui.director.minSpacing;
        triggerAutoSave();
    });
    on(container.querySelector('.director-retry'), 'change', (e) => {
        ui.director.retryLimit = Math.max(0, parseInt(e.target.value, 10) || 0);
        e.target.value = ui.director.retryLimit;
        triggerAutoSave();
    });
    on(container.querySelector('.director-plankey'), 'change', (e) => {
        ui.director.planKey = e.target.value.trim();
        triggerAutoSave();
    });
    container.querySelectorAll('.director-ref-cb').forEach((cb) => on(cb, 'change', () => {
        ui.director.useReferences = [...container.querySelectorAll('.director-ref-cb:checked')].map((el) => el.dataset.var);
        triggerAutoSave();
    }));
    container.querySelectorAll('.director-priority').forEach((input) => on(input, 'change', () => {
        const t = ui.tasks.find((x) => x.id === parseInt(input.dataset.id, 10));
        if (t) t.directorPriority = Math.max(0, Math.round(Number(input.value) || 0));
        triggerAutoSave();
    }));
    container.querySelectorAll('.director-summary').forEach((input) => on(input, 'change', () => {
        const t = ui.tasks.find((x) => x.id === parseInt(input.dataset.id, 10));
        if (t) t.directorSummary = input.value;
        triggerAutoSave();
    }));
    on($('ra_director_run'), 'click', async () => {
        try {
            ui.director = collectDirectorFromUI();
            await saveCurrentSchemeFromUI();
            await engine.forceRun('director');
        } catch (e) {
            window.toastr?.error?.(e.message);
        }
        updateDirectorStatus();
    });
    on($('ra_director_save'), 'click', async () => {
        try {
            if (!config.getCharacterIdentity()) {
                window.toastr?.warning?.('⚠️ 未打开角色卡：导演配置保存在全局层，不会随角色卡导出');
            }
            ui.director = collectDirectorFromUI();
            await saveCurrentSchemeFromUI();
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
            engine.reinit();
            window.toastr?.success?.('已保存导演配置');
        } catch (e) {
            window.toastr?.error?.('保存失败: ' + e.message);
        }
        updateDirectorStatus();
    });
    container.querySelectorAll('.director-brief-preview').forEach((btn) => on(btn, 'click', async (e) => {
        e.stopPropagation();
        const task = ui.tasks.find((x) => x.id === parseInt(btn.dataset.id, 10));
        if (!task) return;
        let title = '';
        let text = '';
        if (String(task.directorSummary || '').trim()) {
            title = '✍️ 手动简介（优先使用）';
            text = task.directorSummary;
        } else {
            try {
                const charBook = await worldbook.getCharBookName();
                const chatBook = await worldbook.getChatBookName();
                const content = task.promptKey ? await worldbook.readEntry(charBook, chatBook, task.promptKey, true) : '';
                const brief = director.extractTaskBrief(content);
                if (brief) {
                    title = '🔍 自动提取简介';
                    text = brief;
                } else {
                    title = '⚠️ 未捕捉到简介';
                    text = task.promptKey
                        ? '提示词条目内容为空，或不含「该任务是为了/任务说明」等标记——导演将只收到任务名称。'
                        : '该任务未配置提示词条目——导演将只收到任务名称。';
                }
            } catch (err) {
                title = '⚠️ 提取失败';
                text = String(err?.message || err);
            }
        }
        showBriefPopup(btn, `#${task.id} ${task.displayName || ''}`, title, text);
    }));
}

/** 简介预览小窗：显示导演实际会收到的简介内容，点击别处关闭 */
function showBriefPopup(anchor, taskLabel, title, text) {
    document.getElementById('ra_director_brief_pop')?.remove();
    const pop = document.createElement('div');
    pop.id = 'ra_director_brief_pop';
    pop.innerHTML = `
        <div class="brief-pop-title">${h(taskLabel)}·简介预览</div>
        <div class="brief-pop-sub">${h(title)}</div>
        <div class="brief-pop-body"></div>`;
    pop.querySelector('.brief-pop-body').textContent = text;
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 340))}px`;
    pop.style.top = `${Math.min(r.bottom + 6, Math.max(8, window.innerHeight - 260))}px`;
    const close = (e) => {
        if (pop.contains(e.target)) return;
        pop.remove();
        document.removeEventListener('click', close);
    };
    setTimeout(() => document.addEventListener('click', close), 0);
}

function setDirectorView(active) {
    ui.directorViewActive = active;
    const tasksView = $('ra_tasks_view');
    const dirView = $('ra_director_view');
    const flipBtn = $('ra_director_flip');
    if (!tasksView || !dirView) return;
    tasksView.style.display = active ? 'none' : '';
    dirView.style.display = active ? '' : 'none';
    if (flipBtn) {
        flipBtn.textContent = active ? '⬅ 返回任务配置' : '🎬 导演模式';
        // 脉冲动画只在"进入导演模式"状态下播放，返回按钮保持安静
        flipBtn.classList.toggle('director-enter', !active);
    }
    if (active) renderDirectorView();
}

/** 导演模式一次性接线：翻转按钮、?帮助弹窗（点击弹出/点别处关闭）、引擎状态联动刷新 */
function wireDirectorControls() {
    on($('ra_director_flip'), 'click', () => setDirectorView(!ui.directorViewActive));
    document.addEventListener('click', (e) => {
        const tip = e.target?.closest?.('.director-help');
        const existing = $('ra_director_help_pop');
        if (!tip) {
            if (existing) existing.remove();
            return;
        }
        e.stopPropagation();
        if (existing) existing.remove();
        const pop = document.createElement('div');
        pop.id = 'ra_director_help_pop';
        pop.textContent = tip.dataset.help || '';
        document.body.appendChild(pop);
        const r = tip.getBoundingClientRect();
        pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 300))}px`;
        pop.style.top = `${Math.min(r.bottom + 6, window.innerHeight - 140)}px`;
    });
    engine.onStateChange((es) => {
        renderStatusCounter(es);
        if (ui.directorViewActive) updateDirectorStatus();
        // 创作者时间线 + 玩家任务时间表都动态跟随导演计划
        renderCycleInfo();
        renderScheduleFromState();
        updateDirectorApiHighlight();
    });
}

/** 玩家主面板任务触发时间表按当前配置状态重渲染（引擎状态变化时联动） */
function renderScheduleFromState() {
    const { data, layer } = config.resolveConfig();
    renderSchedule(data, layer);
}

function renderSchemeTabs() {
    const container = $('ra_scheme_tabs');
    if (!container) return;
    const { data } = config.resolveConfig();
    const presets = data.presets || [];
    const activeId = data.activePresetId;

    let html = '';
    for (const preset of presets) {
        const isEditing = preset.id === ui.editingPresetId;
        const isActive = preset.id === activeId;
        html += `
            <div class="scheme-tab ${isEditing ? 'active' : ''}" data-id="${h(preset.id)}">
                <span class="scheme-name">${h(preset.name || '未命名')}</span>
                ${isActive ? '<span class="scheme-badge">当前</span>' : ''}
            </div>`;
    }
    html += '<button class="scheme-tab-add" id="ra_add_scheme_tab_btn" title="添加新方案">➕</button>';
    container.innerHTML = html;

    container.querySelectorAll('.scheme-tab').forEach((tab) => {
        on(tab, 'click', async () => {
            const presetId = tab.dataset.id;
            if (presetId === ui.editingPresetId) return;
            await saveCurrentSchemeFromUI();
            loadSchemeToUI(presetId);
            renderSchemeTabs();
        });
    });

    on($('ra_add_scheme_tab_btn'), 'click', async () => {
        await saveCurrentSchemeFromUI();
        const { data: currentData } = config.resolveConfig();
        const existingCount = currentData.presets?.length || 0;
        const chineseNumbers = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
        const newName = existingCount < 10 ? `方案${chineseNumbers[existingCount]}` : `方案${existingCount + 1}`;
        const newId = `preset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const newPreset = config.makeDefaultPreset();
        newPreset.id = newId;
        newPreset.name = newName;

        currentData.presets = [...currentData.presets, newPreset];
        config.saveConfigData(currentData);

        ui.editingPresetId = newId;
        loadSchemeToUI(newId);
        renderSchemeTabs();
        window.toastr?.success?.(`已创建新方案: ${newName}`);
    });
}

let autoSaveTimer = null;
let lastSaveTime = 0;
let uiFullyInitialized = false;
const AUTO_SAVE_DELAY = 800;
const MIN_SAVE_INTERVAL = 3000;

function triggerAutoSave() {
    if (!uiFullyInitialized) return;
    const now = Date.now();
    if (now - lastSaveTime < MIN_SAVE_INTERVAL) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(async () => {
        try {
            if (!uiFullyInitialized) return;
            const taskCards = document.querySelectorAll('.task-card[data-id]');
            if (ui.tasks.length > 0 && taskCards.length === 0) return;
            await saveCurrentSchemeFromUI();
            lastSaveTime = Date.now();
        } catch (e) {
            log('auto save failed:', e);
        }
    }, AUTO_SAVE_DELAY);
}

function wireTaskControls() {
    on($('ra_add_task_area'), 'click', () => {
        if (!config.getCharacterIdentity()) {
            window.toastr?.warning?.('⚠️ 未打开角色卡：任务将暂存于全局层，不会随角色卡导出。建议打开角色卡后再配置');
        }
        ui.tasks = collectTasksFromUI();
        // 新建任务默认勾选内置约束库；同关键词用户条目存在时（内置被遮蔽）默认勾选用户的条目
        const defaultRefVars = [];
        for (const b of BUILTIN_REFERENCES) {
            const shadowKey = findShadowingKey(b, (ui.refs || []).map((r) => r.entryKey));
            const shadowRef = shadowKey ? (ui.refs || []).find((r) => String(r.entryKey || '') === shadowKey) : null;
            const varName = shadowRef?.varName || b.varName;
            if (varName && !defaultRefVars.includes(varName)) defaultRefVars.push(varName);
        }
        const newTask = config.normalizeTask({
            id: ui.nextTaskId++,
            enabled: true,
            displayName: `任务${ui.tasks.length + 1}`,
            cyclePositions: [10],
            outputVarName: `task_${ui.nextTaskId - 1}_Output`,
            useReferences: defaultRefVars,
        });
        ui.tasks.push(newTask);
        ui.expandedTasks.add(newTask.id);
        renderTaskSlots();
        renderCycleInfo();
        requestAnimationFrame(() => {
            const card = $('ra_task_slots')?.querySelector(`.task-card[data-id="${newTask.id}"]`);
            if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
        window.toastr?.success?.(`已添加任务 #${newTask.id}（已填写的其他任务内容已保留）`);
    });

    on($('ra_tasks_save'), 'click', async () => {
        try {
            if (!config.getCharacterIdentity()) {
                window.toastr?.warning?.('⚠️ 未打开角色卡：配置保存在全局层，不会随角色卡导出');
            }
            await saveCurrentSchemeFromUI();
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
            window.toastr?.success?.('已保存当前方案配置');
            reinitEngineIfNeeded();
            refreshAll();
        } catch (e) {
            window.toastr?.error?.('保存失败: ' + e.message);
        }
    });

    on($('ra_tasks_reset'), 'click', () => {
        if (!window.confirm('确定清空所有任务吗？此操作不可恢复。')) return;
        ui.tasks = [];
        ui.nextTaskId = 1;
        renderTaskSlots();
        renderCycleInfo();
        window.toastr?.info?.('已清空所有任务');
    });

    on($('ra_scheme_name_input'), 'change', async () => {
        const newName = $('ra_scheme_name_input')?.value.trim();
        if (!newName) return;
        await saveCurrentSchemeFromUI();
        renderSchemeTabs();
    });

    on($('ra_scheme_activate_btn'), 'click', async () => {
        const { data } = config.resolveConfig();
        if (ui.editingPresetId === data.activePresetId) {
            window.toastr?.info?.('该方案已经是当前激活状态');
            return;
        }
        const preset = data.presets.find((p) => p.id === ui.editingPresetId);
        if (!window.confirm(`确定将"${preset?.name || ui.editingPresetId}"设为当前使用的方案吗？`)) return;
        withConfigData((d) => { d.activePresetId = ui.editingPresetId; });
        window.toastr?.success?.('已激活该方案');
        reinitEngineIfNeeded();
        renderSchemeTabs();
        loadSchemeToUI(ui.editingPresetId);
        refreshAll();
    });

    on($('ra_scheme_delete_btn'), 'click', async () => {
        const { data } = config.resolveConfig();
        if (data.presets.length <= 1) {
            window.toastr?.warning?.('至少需要保留一个方案');
            return;
        }
        const preset = data.presets.find((p) => p.id === ui.editingPresetId);
        if (!window.confirm(`确定删除方案"${preset?.name || ui.editingPresetId}"吗？此操作不可恢复。`)) return;
        await saveCurrentSchemeFromUI();
        const { data: fresh } = config.resolveConfig();
        const newPresets = fresh.presets.filter((p) => p.id !== ui.editingPresetId);
        let newActiveId = fresh.activePresetId;
        if (ui.editingPresetId === fresh.activePresetId) {
            newActiveId = newPresets[0]?.id || 'default';
        }
        fresh.presets = newPresets;
        fresh.activePresetId = newActiveId;
        config.saveConfigData(fresh);

        ui.editingPresetId = newPresets[0]?.id || 'default';
        loadSchemeToUI(ui.editingPresetId);
        renderSchemeTabs();
        window.toastr?.info?.('已删除方案');
        reinitEngineIfNeeded();
        refreshAll();
    });

    const schemeArea = $('ra_scheme_area');
    if (schemeArea) {
        schemeArea.addEventListener('focusout', () => triggerAutoSave());
        schemeArea.addEventListener('change', (e) => {
            if (e.target.type === 'checkbox' || e.target.tagName === 'SELECT') {
                triggerAutoSave();
            }
        });
    }
    setTimeout(() => { uiFullyInitialized = true; }, 1200);
}

function renderBindingTab(layer) {
    const statusEl = $('ra_binding_status');
    const listEl = $('ra_bound_list');
    if (!statusEl) return;

    const identity = config.getCharacterIdentity();
    if (!identity) {
        statusEl.innerHTML = '<span class="status-warn">⚠ 请先打开一个角色对话（角色卡）——RUBY 配置保存在角色卡内，未打开角色卡无法绑定</span>';
    } else {
        const { source } = config.resolveConfig();
        const bound = layer === 'character';
        const layerLabel = !bound
            ? '<span class="status-warn">全局（未绑定角色卡 ⚠️）——保存修改将自动绑定到当前角色卡，或点击下方按钮立即绑定</span>'
            : (source === 'card'
                ? '<span class="status-ok">角色卡内嵌 ✓（配置已写入角色卡 data.extensions，随卡片导出/分享）</span>'
                : '<span class="status-warn">本地旧版存储（仅存于本机 settings.json）——保存修改将自动迁移写入角色卡</span>');
        statusEl.innerHTML = `
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <span style="font-size:22px;">${bound ? (source === 'card' ? '📇' : '🔗') : '🌍'}</span>
                <div>
                    <div style="font-weight:700;font-size:15px;">当前角色：${h(identity.name)}</div>
                    <div style="font-size:13px;margin-top:4px;">
                        配置层：<strong>${layerLabel}</strong>
                    </div>
                </div>
            </div>`;
    }

    if (listEl) {
        const boundChars = config.getBoundCharacters();
        listEl.innerHTML = boundChars.length > 0
            ? boundChars.map((c) => `<div style="padding:6px 0;border-bottom:1px dashed #ddd;">${c.source === 'card' ? '📇' : '💾'} ${h(c.name)} <span style="color:#999;font-size:12px;">(${c.source === 'card' ? '角色卡内嵌' : '本地旧版'})</span></div>`).join('')
            : '<span style="color:#666;">暂无角色绑定，所有角色使用全局配置</span>';
    }
}

function wireBindingControls() {
    on($('ra_bind_btn'), 'click', () => {
        if (!config.getCharacterIdentity()) {
            window.toastr?.warning?.('请先打开一个角色对话（角色卡）');
            return;
        }
        if (config.bindToCharacter()) {
            window.toastr?.success?.('已将当前配置写入角色卡并绑定（随卡片导出）');
            reinitEngineIfNeeded();
            refreshAll();
        }
    });
}

function renderPresetSummary() {
    const el = $('ra_preset_summary');
    if (!el) return;
    const { data } = config.resolveConfig();
    const presets = data.presets || [];
    const tagCount = (data.customContentTags || []).length;

    let totalTasks = 0;
    let totalRefs = 0;
    for (const preset of presets) {
        totalTasks += (preset.tasks || []).length;
        totalRefs += (preset.referencePool || []).length;
    }

    let html = `
        <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:12px;">
            <div>📦 配置方案：<strong>${presets.length}</strong> 个</div>
            <div>🏷️ 自定义标签：<strong>${tagCount}</strong> 个</div>
            <div>📋 任务总数：<strong>${totalTasks}</strong> 个</div>
            <div>📚 参考条目总数：<strong>${totalRefs}</strong> 个</div>
        </div>
        <div style="border-top:1px dashed #999;padding-top:12px;">
        <div style="font-weight:700;margin-bottom:8px;">📋 方案列表：</div>`;

    for (const preset of presets) {
        const isActive = preset.id === data.activePresetId;
        const taskCount = (preset.tasks || []).length;
        const enabledTasks = (preset.tasks || []).filter((t) => t.enabled).length;
        const refCount = (preset.referencePool || []).length;
        html += `
            <div class="preset-summary-card ${isActive ? 'active' : ''}">
                <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
                    <span style="font-weight:700;font-size:14px;">${h(preset.name || '未命名')}</span>
                    ${isActive ? '<span style="background:#2C5530;color:#fff;padding:2px 8px;border-radius:10px;font-size:10px;">当前激活</span>' : ''}
                </div>
                <div class="preset-summary-meta">📋 ${taskCount}个任务（${enabledTasks}启用）· 📚 ${refCount}个参考条目</div>
            </div>`;
    }
    html += '</div>';
    el.innerHTML = html;
}

/** 导出前密钥擦除（纵深防御）：递归剔除一切密钥类字段，即使未来配置误含密钥也绝不随模板导出 */
function scrubSecretsForExport(value, keyName = '') {
    if (Array.isArray(value)) return value.map((v) => scrubSecretsForExport(v));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (/^(key|apikey|api_key|proxy_password|password|token|secret)$/i.test(k)) continue;
            out[k] = scrubSecretsForExport(v, k);
        }
        return out;
    }
    return value;
}

function generateExportData() {
    const { data } = config.resolveConfig();
    return {
        _meta: {
            type: 'RUBY_ANALYZER_PRESET',
            version: '3.0.0',
            exportTime: new Date().toISOString(),
            description: '由RUBY分析系统导出的配置模板（含多方案；密钥类字段已在导出前擦除）',
            presetCount: (data.presets || []).length,
        },
        charName: data.charName || '',
        customContentTags: data.customContentTags || [],
        summaryProvider: data.summaryProvider || '',
        unlimitedInputChars: data.unlimitedInputChars === true,
        formatMarks: data.formatMarks || [],
        yuzukiIncludePlot: data.yuzukiIncludePlot !== false,
        jailbreak: jailbreak.normalizeJailbreakConfig(config.getUi().jailbreak || data.jailbreak),
        gen: data.gen || {},
        activePresetId: data.activePresetId,
        presets: scrubSecretsForExport(data.presets),
    };
}

function wirePresetIoControls() {
    on($('ra_preset_export'), 'click', () => {
        try {
            const exportData = generateExportData();
            const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `ruby_analyzer_config_${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
            window.toastr?.success?.('配置模板已导出');
        } catch (e) {
            window.toastr?.error?.('导出失败: ' + e.message);
        }
    });

    on($('ra_preset_import'), 'click', () => {
        $('ra_preset_file_input')?.click();
    });

    on($('ra_preset_file_input'), 'change', async (e) => {
        const file = e.target?.files?.[0];
        if (!file) return;
        if (!config.getCharacterIdentity()) {
            window.toastr?.warning?.('请先打开角色卡：导入的配置将自动绑定到当前角色卡');
            e.target.value = '';
            return;
        }
        try {
            const text = await file.text();
            const raw = JSON.parse(text);
            const parsed = config.parseImportTemplate(raw);
            if (!window.confirm(`确定导入"${file.name}"吗？（来源版本 ${parsed.sourceVersion}，含 ${parsed.presetCount} 个方案、${parsed.taskCount} 个任务）导入后配置将自动绑定到当前角色卡，卡内已有方案将被覆盖。`)) return;

            withConfigData((d) => {
                d.charName = parsed.charName;
                d.customContentTags = parsed.customContentTags;
                d.summaryProvider = parsed.summaryProvider;
                d.unlimitedInputChars = parsed.unlimitedInputChars === true;
                d.formatMarks = parsed.formatMarks || [];
                d.yuzukiIncludePlot = parsed.yuzukiIncludePlot !== false;
                // 破限为全局设置，导入模板时不覆盖——保留用户已保存的全局破限
                d.gen = parsed.gen;
                d.presets = parsed.presets;
                d.activePresetId = parsed.activePresetId;
            });
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });

            ui.importedTemplateName = file.name;
            $('ra_template_info').innerHTML = `
                <div style="font-weight:700;margin-bottom:6px;">📄 ${h(file.name)}</div>
                <div style="font-size:12px;color:#666;">
                    来源版本：${h(parsed.sourceVersion)} · 导出时间：${h(parsed.sourceTime || '未知')}<br>
                    已导入：${parsed.presetCount} 个方案 · ${parsed.taskCount} 个任务
                </div>`;
            window.toastr?.success?.(`配置模板已导入（${parsed.presetCount} 个方案、${parsed.taskCount} 个任务）`);
            reinitEngineIfNeeded();
            refreshAll();
        } catch (err) {
            window.toastr?.error?.('导入失败: ' + err.message);
        } finally {
            e.target.value = '';
        }
    });

    on($('ra_preset_validate'), 'click', async () => {
        const resultEl = $('ra_validate_result');
        if (!resultEl) return;
        try {
            const { data } = config.resolveConfig();
            const preset = config.getActivePreset(data);
            const entries = [];
            for (const ref of preset.referencePool || []) {
                if (ref.entryKey) entries.push({ key: ref.entryKey, label: ref.label || ref.varName, type: '参考' });
            }
            for (const task of preset.tasks || []) {
                if (task.promptKey) entries.push({ key: task.promptKey, label: `${task.displayName || `任务#${task.id}`}提示词`, type: '提示词' });
                if (task.outputKey) entries.push({ key: task.outputKey, label: `${task.displayName || `任务#${task.id}`}输出`, type: '输出' });
            }

            if (entries.length === 0) {
                resultEl.style.display = 'block';
                resultEl.innerHTML = '<span class="status-warn">当前方案没有配置任何条目依赖</span>';
                return;
            }

            const charBook = await worldbook.getCharBookName();
            const chatBook = await worldbook.getChatBookName();
            if (!charBook) {
                resultEl.style.display = 'block';
                resultEl.innerHTML = '<span class="status-err">未找到角色世界书</span>';
                return;
            }

            const lines = [];
            for (const e of entries) {
                let found = false;
                try {
                    found = await worldbook.entryExists(charBook, e.key);
                    if (!found && chatBook) found = await worldbook.entryExists(chatBook, e.key);
                } catch { /* treat as missing */ }
                const isOutput = e.type === '输出';
                const cls = found ? 'status-ok' : (isOutput ? 'status-warn' : 'status-err');
                const mark = found ? '✓' : (isOutput ? '⚠（将在分析时自动创建）' : '✕ 缺失');
                lines.push(`<span class="${cls}">${mark} [${e.type}] ${h(e.label)}</span>`);
            }
            resultEl.style.display = 'block';
            resultEl.innerHTML = lines.join('<br>');
        } catch (err) {
            resultEl.style.display = 'block';
            resultEl.innerHTML = `<span class="status-err">校验失败：${h(err.message)}</span>`;
        }
    });
}

// ---------- 写卡模式页签 ----------

const cwLogLines = [];

function cwPushLog(text) {
    const time = new Date().toTimeString().slice(0, 8);
    cwLogLines.unshift(`[${time}] ${text}`);
    if (cwLogLines.length > 60) cwLogLines.pop();
    const el = $('ra_cw_log');
    if (el) el.innerHTML = cwLogLines.map((l) => h(l)).join('<br>');
}

function renderCardWriterTab() {
    const s = cardwriter.getState();
    const statusEl = $('ra_cw_status');
    if (statusEl) {
        const stepLine = s.active
            ? `当前步骤：<strong>${h(s.stepId || '—')}</strong> ${s.stepId ? `（${h(s.stepName)}）` : ''}`
            : '未激活';
        statusEl.innerHTML = `
            <div>${s.active ? '<span class="status-ok">🟢 写卡会话进行中</span>' : '<span class="status-warn">⚪ 未激活</span>'} · 📦 记录制</div>
            <div style="margin-top:6px;">${stepLine}</div>
            <div style="margin-top:6px;font-size:12px;color:#666;">
                记录数：${s.draftCount} · 最近操作：${h(s.lastAction || '无')}${s.lastError ? `<br><span class="status-err">错误：${h(s.lastError)}</span>` : ''}
            </div>`;
    }

    const stepsEl = $('ra_cw_steps');
    if (stepsEl) {
        const steps = cardwriter.getSteps();
        const main = steps.filter((st) => !st.special);
        const special = steps.filter((st) => st.special);
        const stepBtn = (st) => {
            const isCur = s.active && s.stepId === st.id;
            const cls = isCur ? 'cw-step cur' : 'cw-step';
            const tag = st.id === 'Overview' ? '🏁收尾' : (st.special ? '📦仅手动' : (st.tool ? '🔧工具' : (st.optional ? '◇可选' : '')));
            return `<button class="${cls}" data-step="${h(st.id)}" title="切换到 ${h(st.id)} ${h(st.name)}${st.special ? '（仅手动进入；重新点击可刷新清点）' : ''}">${isCur ? '✦ ' : ''}${h(st.id === 'Overview' ? '' : st.id + ' ')}${h(st.name)}${tag ? ` <span class="cw-tag">${tag}</span>` : ''}</button>`;
        };
        stepsEl.innerHTML = main.map(stepBtn).join('')
            + (special.length ? `<div class="cw-steps-divider">特殊步骤（仅手动进入 · 重新点击刷新清点）</div>` + special.map(stepBtn).join('') : '');
        stepsEl.querySelectorAll('.cw-step').forEach((btn) => {
            btn.addEventListener('click', async () => {
                if (!cardwriter.getState().active) {
                    window.toastr?.warning?.('请先开始写卡会话');
                    return;
                }
                const ok = await cardwriter.switchStep(btn.dataset.step, { manual: true });
                if (ok) {
                    cwPushLog(`手动切换步骤 → ${btn.dataset.step}`);
                    renderCardWriterTab();
                }
            });
        });
    }
}

function wireCardWriterControls() {
    const agentRoot = $('ra_agent_controls');
    agentPanelCleanup = renderAgentControls(agentRoot, agentController);
    const toggleStepControls = (state) => {
        for (const section of agentRoot?.parentElement?.children || []) {
            if (section !== agentRoot && section.classList.contains('form-section')) section.hidden = state.mode === 'agent';
        }
    };
    toggleStepControls(agentController.getState());
    agentModeCleanup = agentController.onStateChange(toggleStepControls);
    const settings = cardwriter.getSettings();
    const draftEl = $('ra_cw_draft');
    const guideEl = $('ra_cw_guide');
    if (draftEl) draftEl.checked = settings.draftToBook;
    if (guideEl) guideEl.checked = settings.showGuide;

    on($('ra_cw_start'), 'click', async () => {
        if (await cardwriter.startSession('StepW')) {
            cwPushLog('写卡会话开始 → StepW 世界观讨论');
            renderCardWriterTab();
        }
    });
    on($('ra_cw_end'), 'click', async () => {
        if (await cardwriter.endSession({ keepDrafts: true })) {
            cwPushLog('会话结束（草稿保留）');
            renderCardWriterTab();
        }
    });
    on($('ra_cw_end_clear'), 'click', async () => {
        if (!window.confirm('确定清空写卡条目吗？将删除聊天世界书中 RUBY 创建的步骤条目与草稿（其他条目不动）。')) return;
        if (await cardwriter.endSession({ keepDrafts: false })) {
            cwPushLog('会话结束（条目清空）');
            renderCardWriterTab();
        }
    });
    on($('ra_cw_open_book'), 'click', async () => {
        await cardwriter.openDraftBook();
        cwPushLog('打开《ruby写卡初稿》世界书');
    });
    on($('ra_cw_compose'), 'click', async () => {
        cwPushLog('手动合成：扫描聊天中的 <ruby合成> 清单…');
        const res = await cardwriter.composeFromChat();
        cwPushLog(`手动合成 → ${res}`);
        window.toastr?.[String(res).includes('合成完成') ? 'success' : 'warning']?.(String(res));
        renderCardWriterTab();
    });
    on(draftEl, 'change', () => {
        cardwriter.saveSettings({ draftToBook: !!draftEl.checked });
        cwPushLog(`记录写入：${draftEl.checked ? '开' : '关'}`);
    });
    on(guideEl, 'change', () => {
        cardwriter.saveSettings({ showGuide: !!guideEl.checked });
        cwPushLog(`步骤说明注入：${guideEl.checked ? '开' : '关'}`);
    });

    cardwriter.onStateChange((s) => {
        cwPushLog(s.lastAction || s.stepId || '状态更新');
        renderCardWriterTab();
    });
    window.addEventListener('ruby:cardwriter-draft', (e) => {
        cwPushLog(`记录${e.detail?.action === 'update' ? '更新' : '写入'}：${e.detail?.stepId} → ${e.detail?.key}`);
    });

    renderCardWriterTab();
}
