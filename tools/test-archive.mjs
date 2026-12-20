// 玩家版面「分析档案」页签 + 统一书存储/条目整理回归
// 用法: node --test tools/test-archive.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

const store = new Map();
const chat = [{ is_user: false, mes: '正文' }];
let currentChat = { chat, chatMetadata: {}, characterId: 0, characters: [{ name: '角色', avatar: 'a.png' }], chatId: 'c1' };

globalThis.window = {
    localStorage: {
        getItem: (key) => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => store.set(key, String(value)),
    },
    SillyTavern: {
        getContext: () => ({
            ...currentChat,
            extensionSettings: {},
            saveSettingsDebounced: () => {},
        }),
    },
};
globalThis.document = { body: { classList: { contains: () => false } } };

const unified = await import('../src/unified-book.js');
const archive = await import('../src/archive.js');

test('统一书配置：新装默认关闭，原脚本的开启配置会被继承', () => {
    const fresh = unified.sanitizeCfg({});
    assert.equal(fresh.enabled, false);
    assert.equal(fresh.bookName, 'RUBY-统一聊天世界书');
    assert.equal(fresh.showQrBar, false);

    store.clear();
    store.set('ruby_unified_chatbook_cfg_v1', JSON.stringify({
        enabled: true,
        bookName: '我的统一书',
        showQrBar: true,
        autoMigrateOldRuby: false,
    }));
    const migrated = unified.loadCfg();
    assert.equal(migrated.enabled, true);
    assert.equal(migrated.bookName, '我的统一书');
    assert.equal(migrated.showQrBar, true);
    assert.equal(migrated.autoMigrateOldRuby, false);
});

test('条目整理：key[0] 作为回查/执行主键，comment 作为显示名', () => {
    const entries = {
        1: {
            uid: 1,
            key: ['沛霖内心', '沛霖'],
            comment: '沛霖内心',
            content: '### 当前心态\n情绪: 紧张',
            constant: false,
            order: 100,
        },
        2: {
            uid: 2,
            key: ['关系网'],
            comment: '关系网总览',
            content: '全体关系',
            constant: true,
            order: 50,
        },
        3: { uid: 3, key: ['ruby导演计划'], comment: 'ruby导演计划', content: '{}' },
        4: { uid: 4, key: ['空条目'], comment: '空条目', content: '   ' },
    };
    const list = archive.buildArchiveEntries(entries);
    assert.deepEqual(list.map((item) => item.id), ['沛霖内心', '关系网']);
    assert.equal(list[0].displayName, '沛霖内心');
    assert.equal(list[0].outputKey, '沛霖内心');
    assert.equal(list[0].label, '沛霖');
    assert.ok(list[0].keywords.includes('沛霖内心'));
    assert.equal(list[1].isConstant, true);
    assert.equal(list.some((item) => item.id === 'ruby导演计划'), false);
});

test('在场/历史/固定分组：按最新 AI 楼层关键词与蓝灯划分', () => {
    const entries = archive.buildArchiveEntries({
        1: { key: ['沛霖内心'], comment: '沛霖内心', content: 'a' },
        2: { key: ['林夏行动'], comment: '林夏行动', content: 'b' },
        3: { key: ['关系网'], comment: '关系网总览', content: 'c', constant: true },
    });
    currentChat = { ...currentChat, chat: [{ is_user: false, mes: '<SceneInfo>沛霖正在说话</SceneInfo>' }] };
    const buckets = archive.splitArchiveBuckets(entries);
    assert.deepEqual(buckets.scene.map((item) => item.id), ['沛霖内心']);
    assert.deepEqual(buckets.history.map((item) => item.id), ['林夏行动']);
    assert.deepEqual(buckets.fixed.map((item) => item.id), ['关系网']);
});

test('分析档案 HTML 渲染：键值对、列表和正文都不会丢', () => {
    const html = archive.renderViewerHtml({ outputKey: '沛霖内心', displayName: '沛霖内心' }, '### 心态\n情绪: 紧张\n- 线索: 旧照片');
    assert.match(html, /rv-block/);
    assert.match(html, /情绪/);
    assert.match(html, /旧照片/);
});

test('封面索引：按聊天键记录条目概览，更新同名存档不新增', () => {
    store.clear();
    const c = {
        ...currentChat,
        chatMetadata: {},
        characterId: 0,
        characters: [{ name: '角色', avatar: 'a.png' }],
        chatId: 'c1',
    };
    currentChat = c;
    unified.upsertIntegrationIndex(c, {
        1: { key: ['沛霖内心'], comment: '沛霖内心', content: 'x', order: 100 },
    });
    let idx = unified.loadIndex();
    assert.equal(Object.keys(idx).length, 1);
    assert.equal(Object.values(idx)[0].entryCount, 1);
    unified.upsertIntegrationIndex(c, {
        1: { key: ['沛霖内心'], comment: '沛霖内心', content: 'x', order: 100 },
        2: { key: ['关系网'], comment: '关系网', content: 'y', order: 100 },
    });
    idx = unified.loadIndex();
    assert.equal(Object.keys(idx).length, 1);
    assert.equal(Object.values(idx)[0].entryCount, 2);
});

test('玩家版面在「总结接口」后追加分析档案页签并接入刷新', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../src/panel.js', import.meta.url), 'utf8');
    assert.match(source, /data-sub="summary">📋 总结接口<\/div>\s*<div class="sub-tab" data-sub="archive">📖 分析档案<\/div>/);
    assert.match(source, /void archive\.ensureArchiveTab\(\)/);
    assert.match(source, /tab\.dataset\.sub === 'archive'\) void archive\.refreshArchiveTab\(\)/);
});
