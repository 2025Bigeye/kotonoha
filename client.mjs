// kotonoha/client.mjs
// 言叶：三行联动歌词动画。罗马音 / 振り仮名 / 中文三行按词对齐，词与词之间
// 用动态光束相连；可切换四行（多一行汉字原文）。
//
// 数据来源是宿主 lyrics（ctx.lines）。时间戳只认 line.words[]；宿主自带 ruby 时
// 直接用它当振り仮名。AI（DeepSeek）只做校对与补全：给每个词补振り仮名、罗马音，
// 并把整句中文切成与词数相等的片段。结果按歌曲缓存到 localStorage。
// 不用 lyrics.transform、不改宿主歌词，避免歌词重挂载。

import { annotateSong, readCachedTable } from './annotate.mjs';
import { rubyTokensOf } from './align.mjs';
import { mountKotonoha } from './stage.mjs';

/** 行数设置的键名。 */
const SETTING_ROWS = 'rows';
/** 模型名设置的键名。 */
const SETTING_MODEL = 'model';
/** API key 的 secret 键名。 */
const SECRET_KEY = 'apiKey';

/**
 * 宿主是否支持 secret 字段。
 *
 * 本模组的 mod.json 是 `folium: 1`，按契约这类模组在 Folium 2 宿主上仍读到
 * `{ major: 1, minor: 10 }` 这样的 1.x 版本号，所以实际分支是 minor >= 7；
 * `major > 1` 只是为将来 `folium: 2` 的清单留的保险。
 * @param {any} folium
 */
function supportsSecret(folium) {
    const version = folium?.host?.folium;
    if (!version) return false;
    const major = Number(version.major) || 0;
    const minor = Number(version.minor) || 0;
    return major > 1 || (major === 1 && minor >= 7);
}

/**
 * @param {any} folium
 */
export default function activate(folium) {
    /** 注解表：按歌曲缓存，键是行 id 或整行文本。 */
    let annotationTable = {};
    /** 正在请求的歌曲键，避免重复发。 */
    let annotating = '';
    /** 上一首已处理的歌（换歌时清空表）。 */
    let lastSongKey = '';
    /** 缓存里已有注解的歌，用来给设置区显示状态。 */
    let cacheState = 'unknown';

    /** 设置区 handle（注册后赋值）。 @type {any} */
    let settingsHandle = null;

    /** 注解变化时的重绘订阅：stage 挂载时注册，注解异步到达后通知它重画。 */
    const changeListeners = new Set();
    /** 失败过的歌：songKey → 失败时的指纹（歌曲+模型）。指纹不变就不自动重试。 */
    const failedSongs = new Map();
    const notifyChange = () => {
        for (const listener of changeListeners) {
            try {
                listener();
            } catch {
                // 单个订阅者出错不影响其他。
            }
        }
    };

    /** 模型名：mount 里读到后记下来，事件回调里沿用。 */
    let modelPreference = 'deepseek-chat';
    const modelName = () => modelPreference;

    // 普通设置挂在 visualizer 上，宿主持久化并随视觉配置导入导出。
    // 每一项都在 stage.mjs 里真正被读取，不留"存下来但没人用"的死设置。
    const GROUP_LAYOUT = { 'zh-CN': '布局', en: 'Layout' };
    const GROUP_TYPE = { 'zh-CN': '字号与间距', en: 'Type & spacing' };
    const GROUP_CAPSULE = { 'zh-CN': '词背景', en: 'Word capsules' };
    const GROUP_MOTION = { 'zh-CN': '动画', en: 'Motion' };

    const visualizerSettings = [
        {
            key: SETTING_ROWS,
            type: 'select',
            label: { 'zh-CN': '行数', en: 'Rows' },
            description: {
                'zh-CN': '三行：罗马音 / 振り仮名 / 中文。四行会加回汉字原文。',
                en: 'Three rows: romaji / kana / Chinese. Four rows adds the Japanese original back.',
            },
            options: [
                { value: '3', label: { 'zh-CN': '三行', en: 'Three' } },
                { value: '4', label: { 'zh-CN': '四行', en: 'Four' } },
            ],
            defaultValue: '3',
            group: GROUP_LAYOUT,
        },
        {
            key: 'bottomSafe',
            type: 'number',
            label: { 'zh-CN': '底部留白', en: 'Bottom margin' },
            description: {
                'zh-CN': '避开播放进度条与控件的留白，占容器高度的百分比。',
                en: 'Room left for the progress bar and controls, as a percentage of the container height.',
            },
            min: 0,
            max: 30,
            step: 1,
            defaultValue: 12,
            group: GROUP_LAYOUT,
        },
        {
            key: 'maxWidth',
            type: 'number',
            label: { 'zh-CN': '最大宽度', en: 'Max width' },
            description: {
                'zh-CN': '歌词区最多占容器宽度的百分比。',
                en: 'The lyric block occupies at most this percentage of the container width.',
            },
            min: 40,
            max: 100,
            step: 1,
            defaultValue: 88,
            group: GROUP_LAYOUT,
        },
        {
            key: 'fontScale',
            type: 'number',
            label: { 'zh-CN': '字号倍率', en: 'Font scale' },
            description: {
                'zh-CN': '在宿主歌词字号之上再乘的倍率。',
                en: 'Multiplier applied on top of the host lyric font scale.',
            },
            min: 0.5,
            max: 1.6,
            step: 0.05,
            defaultValue: 1,
            group: GROUP_TYPE,
        },
        {
            key: 'rowGap',
            type: 'number',
            label: { 'zh-CN': '行间距', en: 'Row gap' },
            description: {
                'zh-CN': '行与行之间的间距，单位是假名行的字号（em）。',
                en: 'Gap between rows, in units of the kana row font size (em).',
            },
            min: 0.1,
            max: 1.2,
            step: 0.02,
            defaultValue: 0.34,
            group: GROUP_TYPE,
        },
        {
            key: 'wordGap',
            type: 'number',
            label: { 'zh-CN': '词间距', en: 'Word gap' },
            description: {
                'zh-CN': '相邻两个词之间的缝，单位是假名行的字号（em）。',
                en: 'Gap between two words, in units of the kana row font size (em).',
            },
            min: 0.1,
            max: 1.2,
            step: 0.02,
            defaultValue: 0.42,
            group: GROUP_TYPE,
        },
        {
            key: 'romajiRatio',
            type: 'number',
            label: { 'zh-CN': '罗马音字号', en: 'Romaji size' },
            description: { 'zh-CN': '相对假名行字号的倍率。', en: 'Relative to the kana row font size.' },
            min: 0.5,
            max: 1.1,
            step: 0.02,
            defaultValue: 0.72,
            group: GROUP_TYPE,
        },
        {
            key: 'cnRatio',
            type: 'number',
            label: { 'zh-CN': '中文字号', en: 'Chinese size' },
            description: { 'zh-CN': '相对假名行字号的倍率。', en: 'Relative to the kana row font size.' },
            min: 0.6,
            max: 1.2,
            step: 0.02,
            defaultValue: 0.86,
            group: GROUP_TYPE,
        },
        {
            key: 'capsuleEnabled',
            type: 'boolean',
            label: { 'zh-CN': '显示词背景', en: 'Word capsules' },
            description: {
                'zh-CN': '每个词背后叠一层圆角块，颜色跟随副主题色。',
                en: 'A rounded block behind each word, tinted with the secondary theme colour.',
            },
            defaultValue: true,
            group: GROUP_CAPSULE,
        },
        {
            key: 'capsuleAlpha',
            type: 'number',
            label: { 'zh-CN': '词背景透明度', en: 'Capsule opacity' },
            description: { 'zh-CN': '百分比，越大越明显。', en: 'Percentage; higher is more visible.' },
            min: 0,
            max: 60,
            step: 1,
            defaultValue: 14,
            group: GROUP_CAPSULE,
        },
        {
            key: 'capsuleRadius',
            type: 'number',
            label: { 'zh-CN': '圆角', en: 'Corner radius' },
            description: {
                'zh-CN': '像素。把它调到很大就是胶囊形，调到 0 是方块。',
                en: 'Pixels; very large gives a capsule, 0 gives a rectangle.',
            },
            min: 0,
            max: 999,
            step: 1,
            defaultValue: 999,
            group: GROUP_CAPSULE,
        },
        {
            key: 'glow',
            type: 'number',
            label: { 'zh-CN': '正在唱的发光', en: 'Highlight glow' },
            description: { 'zh-CN': '正在唱的词的光晕半径，像素。0 关闭。', en: 'Glow radius of the active word, in pixels. 0 disables it.' },
            min: 0,
            max: 40,
            step: 1,
            defaultValue: 16,
            group: GROUP_MOTION,
        },
        {
            key: 'linkAlphaFuture',
            type: 'number',
            label: { 'zh-CN': '未唱连线透明度', en: 'Upcoming link opacity' },
            description: { 'zh-CN': '百分比。', en: 'Percentage.' },
            min: 0,
            max: 100,
            step: 1,
            defaultValue: 18,
            group: GROUP_MOTION,
        },
        {
            key: 'linkAlphaPast',
            type: 'number',
            label: { 'zh-CN': '已唱连线透明度', en: 'Sung link opacity' },
            description: { 'zh-CN': '百分比。', en: 'Percentage.' },
            min: 0,
            max: 100,
            step: 1,
            defaultValue: 26,
            group: GROUP_MOTION,
        },
        {
            key: 'linkWidth',
            type: 'number',
            label: { 'zh-CN': '连线粗细', en: 'Link width' },
            description: { 'zh-CN': '像素。', en: 'Pixels.' },
            min: 0.5,
            max: 4,
            step: 0.1,
            defaultValue: 1.2,
            group: GROUP_MOTION,
        },
        {
            key: 'linkFlow',
            type: 'boolean',
            label: { 'zh-CN': '流动渐变', en: 'Flowing gradient' },
            description: {
                'zh-CN': '正在唱的那条连线画成流动的渐变光带；关掉则用纯色。',
                en: 'Draw the active link as a flowing gradient; off draws it in a flat colour.',
            },
            defaultValue: true,
            group: GROUP_MOTION,
        },
        {
            key: 'pelletEnabled',
            type: 'boolean',
            label: { 'zh-CN': '间奏胶囊', en: 'Interlude capsules' },
            description: {
                'zh-CN': '纯标点行（「......」）画成一排胶囊；关掉则完全不显示。',
                en: 'Punctuation-only lines become a row of capsules; off hides them entirely.',
            },
            defaultValue: true,
            group: GROUP_MOTION,
        },
        {
            key: SETTING_MODEL,
            type: 'text',
            label: { 'zh-CN': '模型', en: 'Model' },
            description: { 'zh-CN': 'DeepSeek 模型名。', en: 'DeepSeek model name.' },
            placeholder: 'deepseek-chat',
            defaultValue: 'deepseek-chat',
        },
    ];

    // 设置区：API key 只能放在这里（secret 字段只允许出现在设置分区）。
    const sectionSettings = [];
    if (supportsSecret(folium)) {
        sectionSettings.push({
            key: SECRET_KEY,
            type: 'secret',
            label: { 'zh-CN': 'DeepSeek API 密钥', en: 'DeepSeek API key' },
            description: {
                'zh-CN': '用来生成振り仮名与按词中文。不填时用内置示例降级显示。',
                en: 'Used to generate kana and per-word Chinese. Without it the built-in demo is shown.',
            },
            placeholder: 'sk-…',
        });
    }
    sectionSettings.push({
        key: 'status',
        type: 'text',
        label: { 'zh-CN': '当前歌曲注解', en: 'Current song annotation' },
        description: {
            'zh-CN': '只读：显示这首歌是否已有缓存。',
            en: 'Read-only: whether this song is already cached.',
        },
        placeholder: '',
        defaultValue: '',
    });

    settingsHandle = folium.registries.settingsSections.register({
        id: 'service',
        label: { 'zh-CN': '言叶 · 服务', en: 'Kotonoha · Service' },
        description: {
            'zh-CN': 'AI 校对（DeepSeek）。密钥保存在系统凭据库，不会写进配置导出。',
            en: 'AI proofreading (DeepSeek). The key is kept in the OS credential store.',
        },
        settings: sectionSettings,
    });

    /** 读设置区里的只读状态行。 */
    const refreshStatus = () => {
        if (!settingsHandle) return;
        const text = cacheState === 'cached'
            ? '已缓存'
            : cacheState === 'pending'
                ? '生成中…'
                : cacheState === 'unavailable'
                    ? '不可用（未配置或离线）'
                    : '未知';
        try {
            settingsHandle.settings.set({ status: text });
        } catch {
            // 只读展示失败不影响渲染。
        }
    };

    /**
     * 确保当前歌曲已有注解：命中缓存直接用，否则请求一次。
     * @param {any} song
     * @param {readonly any[]} hostLines
     */
    const ensureAnnotations = async (song, hostLines) => {
        const songKey = song?.id || song?.title || '';
        if (songKey !== lastSongKey) {
            lastSongKey = songKey;
            annotationTable = {};
            cacheState = 'unknown';
        }
        if (!songKey || !Array.isArray(hostLines) || hostLines.length === 0) return;
        if (annotating === songKey) return;
        // 失败过的歌不再自动重试：否则每次 lyrics.loaded 都重发整首（无 key/断网时
        // 会把请求打满）。用户改设置（换 key/模型）时下面的 fingerprint 会变，自然重试。
        const fingerprint = `${songKey}|${modelName()}`;
        if (failedSongs.get(songKey) === fingerprint) {
            cacheState = 'unavailable';
            return;
        }

        // 缓存命中时也要把表填进 annotationTable，否则重启后 / 切回上一首会显示降级画面。
        const cached = readCachedTable(song, hostLines);
        if (cached) {
            annotationTable = cached;
            cacheState = 'cached';
            refreshStatus();
            notifyChange();
            return;
        }

        annotating = songKey;
        cacheState = 'pending';
        refreshStatus();
        try {
            const apiKey = supportsSecret(folium) ? await folium.secrets.get(SECRET_KEY) : null;
            if (!apiKey) {
                cacheState = 'unavailable';
                failedSongs.set(songKey, fingerprint);
                refreshStatus();
                return;
            }
            const credentials = {
                apiKey,
                // 模型名在 visualizer 设置上；ensureAnnotations 拿不到 ctx 时用默认值。
                model: modelName(),
            };
        const table = await annotateSong({
            fetchImpl: (url, init) => folium.net.fetch(url, init),
            credentials,
            song,
            lines: hostLines,
            rubyOf: (line) => rubyTokensOf(line).map((token) => token.ruby).join(''),
            // 逐行到达就逐行生效：整首歌要几十次请求，等全部完成才上屏会让人
            // 长时间盯着降级画面。
            onLine: (lineKey, words) => {
                if (songKey !== lastSongKey) return;
                annotationTable = { ...annotationTable, [lineKey]: words };
                notifyChange();
            },
        });
        if (songKey !== lastSongKey) return;
            annotationTable = table;
            const ok = Object.keys(table).length > 0;
            cacheState = ok ? 'cached' : 'unavailable';
            // 全部行都失败（词数不符/解析失败）：记住这次失败，别反复重发。
            if (!ok) failedSongs.set(songKey, fingerprint);
            notifyChange();
        } catch {
            cacheState = 'unavailable';
            failedSongs.set(songKey, fingerprint);
        } finally {
            if (annotating === songKey) annotating = '';
            refreshStatus();
        }
    };

    // 换歌 / 歌词载入时准备注解。这些事件只读，改了不影响宿主。
    folium.events.on('lyrics.loaded', (event) => {
        ensureAnnotations(event?.song, event?.lines).catch(() => {});
    });
    folium.events.on('playback.songChanged', (event) => {
        const song = event?.song ?? null;
        // 新歌：先清表，等 lyrics.loaded 补注解。
        lastSongKey = song?.id || song?.title || '';
        annotationTable = {};
        cacheState = 'unknown';
        refreshStatus();
    });

    /** mount 里同步取注解（只读已算好的表）。 */
    const annotationsOf = () => annotationTable;

    folium.registries.visualizers.register({
        id: 'kotonoha',
        label: { 'zh-CN': '言叶', en: 'Kotonoha' },
        order: 430,
        mount: (container, ctx) => {
            // 行数与模型名挂在 visualizer 的 settings 上，只能从 ctx.getSettings() 读。
            // 必须在 ensureAnnotations 之前读：否则第一首歌会用默认模型。
            const values = ctx.getSettings();
            const wanted = String(values[SETTING_MODEL] ?? '').trim();
            if (wanted) modelPreference = wanted;
            const readRows = () => Number(ctx.getSettings()[SETTING_ROWS]) === 4 ? 4 : 3;

            // 这一首歌：有宿主歌词就补一次注解（mount 早于 lyrics.loaded 也没关系）。
            if (ctx.song && ctx.lines?.length) ensureAnnotations(ctx.song, ctx.lines).catch(() => {});

            // 兜底轮询：播放页挂载时 ctx.lines 往往还是空的，之后本应靠
            // `lyrics.loaded` 事件触发；但实测重启后恢复播放时该事件不一定再发，
            // 结果整首歌一直停在降级画面。这里在拿到歌词前每 3 秒补抓一次，
            // 最多 20 次（约 1 分钟）就停，不会长期占用。
            let tries = 0;
            const retry = setInterval(() => {
                tries += 1;
                if (tries > 20 || Object.keys(annotationTable).length > 0) {
                    clearInterval(retry);
                    return;
                }
                if (ctx.song && ctx.lines?.length) ensureAnnotations(ctx.song, ctx.lines).catch(() => {});
            }, 3000);
            ctx.onDispose(() => clearInterval(retry));

            // 注解异步到达时，让舞台重画当前行（否则要等下一次换行才看到）。
            let stage = null;
            const onAnnotationsChanged = () => {
                if (stage) stage.invalidateAnnotations();
            };
            changeListeners.add(onAnnotationsChanged);
            stage = mountKotonoha(folium, container, ctx, readRows(), readRows, annotationsOf);
            // mountKotonoha 的清理挂在 ctx.onDispose 上，这里补一个退订。
            // mount 契约的返回值只能是 void / disposer / Promise，不能返回自定义对象，
            // 所以这里不 return stage（返回它会被宿主静默忽略）。
            ctx.onDispose(() => changeListeners.delete(onAnnotationsChanged));
        },
        settings: visualizerSettings,
        // 自己画三行字幕，关掉宿主底部字幕层。
        hostLayers: { subtitles: false },
    });

    return () => {
        annotationTable = {};
    };
}
