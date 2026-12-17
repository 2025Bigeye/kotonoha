// kotonoha/client.mjs
// 言叶：三行联动歌词动画。罗马音 / 振り仮名 / 中文三行按词对齐，词与词之间
// 用动态光束相连；可切换四行（多一行汉字原文）。
//
// 数据来源是宿主 lyrics（ctx.lines）。时间戳只认 line.words[]；宿主自带 ruby 时
// 直接用它当振り仮名。AI（DeepSeek）只做校对与补全：给每个词补振り仮名、罗马音，
// 并把整句中文切成与词数相等的片段。结果按歌曲缓存到 localStorage。
// 不用 lyrics.transform、不改宿主歌词，避免歌词重挂载。

import { annotateSong, isAnnotatable, isCacheUsable, migrateLegacyCache, normalizeGranularity, readCachedTable, songCacheKey } from './annotate.mjs';
import { addUsage, emptyUsage, formatUsage, readTotal, writeTotal } from './cost.mjs';
import { DEFAULT_PROVIDER, PROVIDERS, baseUrlFor, endpointUrl, normalizeProvider, providerIdentity } from './providers.mjs';
import { rubyTokensOf } from './align.mjs';
import { mountKotonoha } from './stage.mjs';

/** 行数设置的键名。 */
const SETTING_ROWS = 'rows';
/** 模型名设置的键名。 */
const SETTING_MODEL = 'model';
/** API key 的 secret 键名。 */
const SECRET_KEY = 'apiKey';
/** 预热开关的设置键名。 */
const SETTING_PREFETCH = 'prefetchNext';
/** 费用单价设置键名（每百万 token）。 */
const SETTING_PRICE_IN = 'priceIn';
const SETTING_PRICE_OUT = 'priceOut';
/** 分词粒度档位设置键名。 */
const SETTING_GRANULARITY = 'granularity';
/** AI 服务商与自定义端点设置键名。 */
const SETTING_PROVIDER = 'provider';
const SETTING_ENDPOINT = 'endpoint';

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
    // v7 升级迁移：旧前缀缓存新代码永远不读，启动时清掉，不留着占空间。
    migrateLegacyCache();
    /** 注解表：按歌曲缓存，键是行 id 或整行文本。 */
    let annotationTable = {};
    /** 正在请求的歌曲键，避免重复发。 */
    let annotating = '';
    /** 切档/换设置发生在注解进行中时记下歌键，等在途完成后重新取（否则新档位静默不生效）。 */
    let pendingReannotate = '';
    /** 上一首已处理的歌（换歌时清空表）。 */
    let lastSongKey = '';
    /** 当前歌与歌词行：mount 与 songChanged 时更新，供命令读取（命令 ctx 只有参数，拿不到歌）。 */
    let currentSong = null;
    let currentLines = [];
    /** 缓存里已有注解的歌，用来给设置区显示状态。 */
    let cacheState = 'unknown';
    /** 本首歌的 AI token 用量（换歌清零）；累计用量持久化在 localStorage。 */
    let currentUsage = emptyUsage();
    let totalUsage = readTotal();
    /** 一次 AI 请求完成：累计始终记；本首只记当前歌的请求（预热不算）。 */
    const recordUsage = (usage, forCurrentSong) => {
        addUsage(totalUsage, usage);
        writeTotal(totalUsage);
        if (forCurrentSong) addUsage(currentUsage, usage);
        refreshCost();
    };

    /** 设置区 handle（注册后赋值）。 @type {any} */
    let settingsHandle = null;

    /** 注解变化时的重绘订阅：stage 挂载时注册，注解异步到达后通知它重画。 */
    const changeListeners = new Set();
    /** 失败过的歌：songKey → { fingerprint, at }。与负缓存同样 10 分钟后过期，避免永久挡住重试。 */
    const failedSongs = new Map();
    const FAILED_TTL_MS = 10 * 60 * 1000;
    /** 这首歌最近是否因同一指纹失败过（且未过 TTL）。 */
    const isSongFailed = (songKey, fingerprint) => {
        const entry = failedSongs.get(songKey);
        return Boolean(entry && entry.fingerprint === fingerprint && Date.now() - entry.at < FAILED_TTL_MS);
    };
    const markSongFailed = (songKey, fingerprint) => {
        failedSongs.set(songKey, { fingerprint, at: Date.now() });
    };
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
    /** 分词粒度档位：同样在 mount 里读到，事件回调里沿用；切档要进缓存键。 */
    let granularityPreference = 'medium';
    const granularity = () => granularityPreference;
    /** 服务商与自定义端点：mount 里读到，事件回调里沿用。 */
    let providerPreference = DEFAULT_PROVIDER;
    let endpointPreference = '';
    /** 当前实际端点（完整 chat/completions URL）；空表示用模组默认 DeepSeek。 */
    const endpointUrlNow = () => {
        const base = baseUrlFor(providerPreference, endpointPreference);
        return base ? endpointUrl(base) : null;
    };
    /** 当前服务商+模型身份，用于负缓存失效判定。 */
    const serviceIdentity = () => providerIdentity(providerPreference, endpointPreference) + '|' + modelName();

    // 普通设置挂在 visualizer 上，宿主持久化并随视觉配置导入导出。
    // 每一项都在 stage.mjs 里真正被读取，不留"存下来但没人用"的死设置。
    const GROUP_LAYOUT = { 'zh-CN': '布局', en: 'Layout' };
    const GROUP_TYPE = { 'zh-CN': '字号与间距', en: 'Type & spacing' };
    const GROUP_CAPSULE = { 'zh-CN': '词背景', en: 'Word capsules' };
    const GROUP_MOTION = { 'zh-CN': '动画', en: 'Motion' };
    const GROUP_CAMERA = { 'zh-CN': '长句相机', en: 'Long-line camera' };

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
                'zh-CN': '像素。默认 0 是方块；调大变圆角，999 是胶囊形。',
                en: 'Pixels. 0 is a rectangle; larger values round the corners, 999 is a pill.',
            },
            min: 0,
            max: 999,
            step: 1,
            defaultValue: 0,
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
            key: 'cameraMode',
            type: 'select',
            label: { 'zh-CN': '长句相机', en: 'Long-line camera' },
            description: {
                'zh-CN': '一句太长、缩到最小字号仍超出屏幕时的取景方式。居中：维持现状，两端裁掉。智能：本行装得下就居中，装不下才平滑移动镜头，聚焦正在唱的词。跟随：始终跟着正在唱的词移动，无论是否超出。',
                en: 'How to frame a line that still overflows even at minimum font size. Centered: current behaviour, crops both ends. Smart: centred when the line fits, otherwise the camera smoothly tracks the word being sung. Follow: always tracks, whether or not it overflows.',
            },
            options: [
                { value: 'center', label: { 'zh-CN': '居中（不移动）', en: 'Centered (no panning)' } },
                { value: 'auto', label: { 'zh-CN': '智能（超出才移动）', en: 'Smart (pan when overflowing)' } },
                { value: 'follow', label: { 'zh-CN': '跟随（始终移动）', en: 'Follow (always pan)' } },
            ],
            defaultValue: 'center',
            group: GROUP_CAMERA,
        },
        {
            key: SETTING_PROVIDER,
            type: 'select',
            label: { 'zh-CN': 'AI 服务商', en: 'AI provider' },
            description: {
                'zh-CN': '选择 OpenAI 兼容的服务商。密钥填在下方「言叶·服务」设置区；换服务商后旧注解缓存会重新生成。',
                en: 'Choose an OpenAI-compatible provider. Key goes in the Kotonoha service section; switching re-generates annotations.',
            },
            options: Object.entries(PROVIDERS).map(([value, info]) => ({
                value,
                label: { 'zh-CN': info.label, en: info.label },
            })),
            defaultValue: DEFAULT_PROVIDER,
        },
        {
            key: SETTING_ENDPOINT,
            type: 'text',
            label: { 'zh-CN': '自定义接口地址', en: 'Custom API base URL' },
            description: {
                'zh-CN': '仅当服务商选「自定义」时生效：填 OpenAI 兼容的 base URL，如 https://api.siliconflow.cn/v1。',
                en: 'Only used when provider is Custom: an OpenAI-compatible base URL.',
            },
            placeholder: 'https://api.example.com/v1',
            defaultValue: '',
        },
        {
            key: SETTING_MODEL,
            type: 'text',
            label: { 'zh-CN': '模型', en: 'Model' },
            description: { 'zh-CN': '所选服务商的模型名。', en: 'Model name for the chosen provider.' },
            placeholder: 'deepseek-chat',
            defaultValue: 'deepseek-chat',
        },
        {
            key: SETTING_PRICE_IN,
            type: 'number',
            label: { 'zh-CN': '输入单价（¥/百万 token）', en: 'Input price (¥ / 1M tokens)' },
            description: {
                'zh-CN': '照服务商价格页填；填 0 只显示 token 不估算费用。缓存命中的输入按一折估算。',
                en: 'From your provider price page. 0 shows token counts only. Cached input is estimated at one tenth.',
            },
            defaultValue: 0,
            min: 0,
            max: 200,
            step: 0.01,
        },
        {
            key: SETTING_PRICE_OUT,
            type: 'number',
            label: { 'zh-CN': '输出单价（¥/百万 token）', en: 'Output price (¥ / 1M tokens)' },
            description: { 'zh-CN': '照服务商价格页填；填 0 只显示 token 不估算费用。', en: 'From your provider price page. 0 shows token counts only.' },
            defaultValue: 0,
            min: 0,
            max: 400,
            step: 0.01,
        },
        {
            key: SETTING_GRANULARITY,
            type: 'select',
            label: { 'zh-CN': '分词粒度', en: 'Word granularity' },
            description: {
                'zh-CN': 'AI 把歌词切成多少个词：细＝逐字/音拍，高亮最贴唱但连线最碎；中＝按词/文节（默认）；粗＝短语意群，画面最干净。切换后这首歌会重新生成注解。',
                en: 'How finely AI splits lyrics into words: fine = per character (tightest highlight, busiest links); medium = per word (default); coarse = phrases (cleanest). Switching regenerates annotations.',
            },
            options: [
                { value: 'fine', label: { 'zh-CN': '细（逐字/音拍）', en: 'Fine (per character)' } },
                { value: 'medium', label: { 'zh-CN': '中（按词/文节）', en: 'Medium (per word)' } },
                { value: 'coarse', label: { 'zh-CN': '粗（短语意群）', en: 'Coarse (phrases)' } },
            ],
            defaultValue: 'medium',
        },
    ];

    // 预热开关挂在 visualizer 设置上（与模型名同行）：预热读的是
    // ctx.getSettings()（visualizer scope），settingsSections 是另一个存储
    // scope（`settings:<id>`），放那边读不到——审查 M1 确认的死设置。
    visualizerSettings.push({
        key: SETTING_PREFETCH,
        type: 'boolean',
        label: { 'zh-CN': '预热下一首', en: 'Prefetch next song' },
        description: {
            'zh-CN': '当前歌注解完成后，提前拉取播放队列里下一首的歌词并注解缓存；切歌时秒出三行。会额外消耗一次歌词读取额度（每首歌至多一次）。',
            en: 'After the current song is annotated, fetch and annotate the next queued song ahead of time, so switching songs shows lyrics instantly. Costs one extra lyrics read per song at most.',
        },
        defaultValue: true,
    });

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

    // 只读诊断：这个模组的效果上限由歌词原料决定，用户换歌时经常分不清
    // "是歌词差"还是"是模组差"。把原料状态直接摊开在设置里。
    sectionSettings.push({
        key: 'diagTiming',
        type: 'text',
        label: { 'zh-CN': '逐词时间戳', en: 'Word timing' },
        description: {
            'zh-CN': '只读：宿主给这首歌的时间粒度。越大越细，高亮才贴得住演唱。',
            en: 'Read-only: the timing granularity the host provides for this song.',
        },
        placeholder: '',
        defaultValue: '',
    });
    sectionSettings.push({
        key: 'diagMaterial',
        type: 'text',
        label: { 'zh-CN': '歌词原料', en: 'Lyric material' },
        description: {
            'zh-CN': '只读：有多少行自带译文、有多少行带宿主振り仮名。缺译文时中文行会是空的。',
            en: 'Read-only: how many lines carry a translation and host ruby.',
        },
        placeholder: '',
        defaultValue: '',
    });
    sectionSettings.push({
        key: 'diagCoverage',
        type: 'text',
        label: { 'zh-CN': '注解覆盖', en: 'Annotation coverage' },
        description: {
            'zh-CN': '只读：这首歌有多少行拿到了 AI 注解，其余行按降级显示。',
            en: 'Read-only: how many lines got AI annotation; the rest fall back.',
        },
        placeholder: '',
        defaultValue: '',
    });
    sectionSettings.push({
        key: 'diagGrade',
        type: 'text',
        label: { 'zh-CN': '演出评级', en: 'Show grade' },
        description: {
            'zh-CN': '只读：按时间戳粒度、译文覆盖、注解成功率、原文形态加权打分。满血 = 模组能完整演出；丝血 = 歌词原料决定了效果上限，不是模组的锅。',
            en: 'Read-only: weighted score of word timing, translation coverage, annotation success and lyric form. 满血 = full show; 丝血 = the lyric material caps the result, not the mod.',
        },
        placeholder: '',
        defaultValue: '',
    });
    sectionSettings.push({
        key: 'diagCost',
        type: 'text',
        label: { 'zh-CN': 'Token 与费用', en: 'Tokens & cost' },
        description: {
            'zh-CN': '只读：本首与累计的 AI token 用量；填了单价还会估算费用。缓存命中不计请求。',
            en: 'Read-only: AI token usage for this song and all time; an estimate is shown when prices are set.',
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
                : cacheState === 'pure-music'
                    ? '纯音乐（无需注解）'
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
     * 刷新三项只读诊断：逐词时间戳粒度、歌词原料、注解覆盖。
     *
     * 这些数字直接决定观感上限（见 README「数据从哪来」）：时间戳太粗，
     * 高亮会漂；没有译文，中文行就是空的。用户换歌时分不清是歌词差还是
     * 模组差，把原料摊开就一目了然。
     *
     * @param {readonly any[] | null | undefined} hostLines
     */
    const refreshDiagnostics = (hostLines) => {
        if (!settingsHandle || !Array.isArray(hostLines) || hostLines.length === 0) return;

        const lyricLines = hostLines.filter((line) => String(line?.fullText ?? '').trim());
        const total = lyricLines.length || 1;

        // 纯音乐不参与评级：原料为零，评分没有意义（审查 C1——这里的 return
        // 必须在写 diagGrade 之前拦住，否则「不评级」会被下面的计算覆盖回
        // 一个 35 分的「丝血」）。
        if (isPureMusicSong(hostLines)) {
            try {
                settingsHandle.settings.set({ diagGrade: '纯音乐（不评级）' });
            } catch {
                // 只读展示失败不影响渲染。
            }
        }

        // 逐词时间戳：看每行 words 的平均字数。宿主要么给整行一个 word，
        // 要么给逐字/逐音拍，要么给文节，三种都遇到过。
        let wordTotal = 0;
        let charTotal = 0;
        let maxWords = 0;
        for (const line of lyricLines) {
            const words = Array.isArray(line?.words) ? line.words : [];
            wordTotal += words.length;
            charTotal += Array.from(String(line?.fullText ?? '')).length;
            maxWords = Math.max(maxWords, words.length);
        }
        const charsPerWord = wordTotal > 0 ? charTotal / wordTotal : 0;
        let timing;
        if (maxWords <= 1) {
            timing = '整行（时间按字数摊分，长句会漂）';
        } else if (charsPerWord <= 1.6) {
            timing = `逐字/逐音拍（平均 ${charsPerWord.toFixed(1)} 字/词）`;
        } else {
            timing = `逐词（平均 ${charsPerWord.toFixed(1)} 字/词）`;
        }

        const withTranslation = lyricLines.filter((line) => String(line?.translation ?? '').trim()).length;
        const withRuby = lyricLines.filter((line) =>
            (Array.isArray(line?.words) ? line.words : []).some(
                (word) => Array.isArray(word?.syllables) && word.syllables.length > 0,
            ),
        ).length;

        const annotatable = lyricLines.filter((line) =>
            isAnnotatableForDiagnostics(String(line?.fullText ?? ''), String(line?.translation ?? '')),
        ).length;
        const annotated = Object.keys(annotationTable).length;

        // 演出评级：四个因素加权（40/25/20/15）。权重反映对观感的实际影响：
        // 时间戳决定高亮贴不贴得住（数据源定死，无解），译文决定中文行有没有
        // 内容，注解成功率是模组自己的活，原文形态影响假名行是否有意义。
        /** @type {{ label: string, lost: number }[]>} */
        const losses = [];
        let timingScore;
        if (maxWords <= 1) {
            timingScore = 0;
            losses.push({ label: '整行时间戳', lost: 40 });
        } else if (charsPerWord <= 1.6) {
            timingScore = 40;
        } else {
            timingScore = 30;
            losses.push({ label: '时间戳是逐词（非逐音拍）', lost: 10 });
        }
        const translationRatio = withTranslation / total;
        const translationScore = Math.round(translationRatio * 25);
        if (translationRatio < 0.9) {
            losses.push({ label: `译文只有 ${Math.round(translationRatio * 100)}%`, lost: 25 - translationScore });
        }
        const annotationRatio = annotatable > 0 ? annotated / annotatable : 1;
        const annotationScore = Math.round(annotationRatio * 20);
        if (annotationRatio < 0.9) {
            losses.push({ label: `注解成功率 ${Math.round(annotationRatio * 100)}%`, lost: 20 - annotationScore });
        }
        // 原文形态：全假名行占比过高时假名行与原文行重合，视觉上少一行；
        // 纯拉丁/纯谚文行虽已切两行显示，注音行同样无意义。
        let hanFree = 0;
        let readableRows = 0;
        for (const line of lyricLines) {
            const text = String(line?.fullText ?? '');
            if (!/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Hangul}A-Za-z]/u.test(text.replace(/[ー・]/gu, ''))) continue;
            readableRows += 1;
            if (!/\p{Script=Han}/u.test(text)) hanFree += 1;
        }
        const formScore = readableRows > 0 && hanFree / readableRows > 0.5 ? 5 : 15;
        if (formScore < 15) {
            losses.push({ label: '原文几乎无汉字（注音行意义有限）', lost: 10 });
        }
        const score = timingScore + translationScore + annotationScore + formScore;
        const grade = score >= 85 ? '满血' : score >= 60 ? '普通' : '丝血';
        const lossText = losses
            .sort((a, b) => b.lost - a.lost)
            .slice(0, 2)
            .map((loss) => `${loss.label} -${loss.lost}`)
            .join(' · ');
        const diagGrade = `${grade}（${score} 分）${lossText ? ` · 失分：${lossText}` : ''}`;

        try {
            settingsHandle.settings.set({
                diagTiming: timing,
                diagMaterial: `译文 ${withTranslation}/${total} 行 · 宿主假名 ${withRuby}/${total} 行`,
                diagCoverage: `${annotated}/${annotatable || 0} 行已注解`,
                diagGrade,
            });
        } catch {
            // 只读展示失败不影响渲染。
        }
    };

    /** 只读费用行：本首/累计 token 与估算费用。单价从 visualizer 设置读。 */
    function refreshCost() {
        if (!settingsHandle) return;
        let prices = { priceIn: 0, priceOut: 0 };
        try {
            const values = ctxSettingsSnapshot();
            prices = {
                priceIn: Number(values?.[SETTING_PRICE_IN]) || 0,
                priceOut: Number(values?.[SETTING_PRICE_OUT]) || 0,
            };
        } catch {
            // 读不到设置时只显示 token。
        }
        try {
            settingsHandle.settings.set({ diagCost: formatUsage(currentUsage, totalUsage, prices) });
        } catch {
            // 只读展示失败不影响渲染。
        }
    }

    /**
     * 诊断用：这行是否值得送去注解（与 annotate.mjs 的 isAnnotatable 同口径）。
     */
    function isAnnotatableForDiagnostics(text, translation) {
        return isAnnotatable(text, translation);
    }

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
            currentUsage = emptyUsage();
        }
        if (!songKey || !Array.isArray(hostLines) || hostLines.length === 0) return;
        if (annotating === songKey) {
            // 注解正在进行：记下待重取。切档/换 key 时新设置要等在途这批结束后生效，
            // 否则这次调用被守卫吞掉、而兜底轮询已经停了，新档位永远不会取。
            pendingReannotate = songKey;
            return;
        }
        // 失败过的歌不再自动重试：否则每次 lyrics.loaded 都重发整首（无 key/断网时
        // 会把请求打满）。用户改设置（换 key/模型）时下面的 fingerprint 会变，自然重试。
        const fingerprint = `${songKey}|${serviceIdentity()}`;
        if (isSongFailed(songKey, fingerprint)) {
            cacheState = 'unavailable';
            return;
        }

        // 缓存可用才短路：带失败行的缓存必须走 annotateSong，
        // 它会在 TTL 内跳过失败行、过期后只重试失败行。
        const cached = readCachedTable(song, hostLines, granularity());
        if (isCacheUsable(song, hostLines, serviceIdentity(), granularity())) {
            annotationTable = cached ?? {};
            cacheState = 'cached';
            refreshStatus();
            refreshDiagnostics(hostLines);
            notifyChange();
            // 缓存命中同样是「当前歌已就绪」：也排一次预热（幂等，已预热会跳过）。
            schedulePrefetch(() => ctxSettingsSnapshot()).catch(() => {});
            return;
        }
        // 缓存不可直接用（有失败行待重试）：先把已有成功行填进表，避免闪烁，
        // 再走下面的 annotateSong 做 TTL 重试。
        if (cached && Object.keys(cached).length > 0) {
            annotationTable = cached;
        }

        annotating = songKey;
        cacheState = 'pending';
        refreshStatus();
        refreshDiagnostics(hostLines);
        try {
            const apiKey = supportsSecret(folium) ? await folium.secrets.get(SECRET_KEY) : null;
            if (!apiKey) {
                cacheState = 'unavailable';
                markSongFailed(songKey, fingerprint);
                refreshStatus();
                return;
            }
            const credentials = {
                apiKey,
                // 端点/身份在 visualizer 设置上；ensureAnnotations 拿不到 ctx 时用闭包偏好。
                model: modelName(),
                endpoint: endpointUrlNow(),
                identity: serviceIdentity(),
            };
        const table = await annotateSong({
            fetchImpl: (url, init) => folium.net.fetch(url, init),
            credentials,
            song,
            lines: hostLines,
            rubyOf: (line) => rubyTokensOf(line).map((token) => token.ruby).join(''),
            granularity: granularity(),
            // 累计始终记；本首只记「这笔请求仍属于当前歌」的——切歌后旧歌的
            // 在途请求不能把 token 串进新歌的本首计数（与 onLine 同口径）。
            onUsage: (usage) => recordUsage(usage, songKey === lastSongKey),
            // 逐行到达就逐行生效：整首歌要几十次请求，等全部完成才上屏会让人
            // 长时间盯着降级画面。
            onLine: (lineKey, words) => {
                if (songKey !== lastSongKey) return;
                annotationTable = { ...annotationTable, [lineKey]: words };
                refreshDiagnostics(hostLines);
                notifyChange();
            },
        });
        if (songKey !== lastSongKey) return;
            annotationTable = table;
            const ok = Object.keys(table).length > 0;
            const hasReadableLines = (Array.isArray(hostLines) ? hostLines : [])
                .some((line) => /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Hangul}A-Za-z]/u.test(
                    String(line?.fullText ?? '').replace(/[ー・]/gu, ''),
                ));
            if (ok) {
                cacheState = 'cached';
            } else if (isPureMusicSong(hostLines)) {
                // 纯音乐/间奏占位：没有可读歌词，正常情况。
                cacheState = 'pure-music';
            } else if (hasReadableLines && hostLines.every((line) =>
                !isAnnotatableForDiagnostics(String(line?.fullText ?? ''), String(line?.translation ?? '')))) {
                // 有歌词但都不需要注解（中文歌、译文=原文）：空表是正确结果，
                // 不是失败；允许照常预热下一首，不进 failedSongs。
                cacheState = 'cached';
            } else {
                // 有需要注解的行却一行都没成功：状态显示不可用。不写 failedSongs——
                // 负缓存已经按行控制重试（TTL 内跳过、过期重试），若这里再设内存守卫，
                // 切歌回来会被短路，TTL 过期也得不到重试。
                cacheState = 'unavailable';
            }
            refreshDiagnostics(hostLines);
            notifyChange();
            // 当前歌就绪：顺势预热下一首（纯音乐/真失败不预热）。
            if (cacheState === 'cached') schedulePrefetch(() => ctxSettingsSnapshot()).catch(() => {});
        } catch {
            cacheState = 'unavailable';
            markSongFailed(songKey, fingerprint);
        } finally {
            if (annotating === songKey) annotating = '';
            refreshStatus();
            // 在途期间发生过切档/换设置：用新档位重新取一次（此时守卫已放行）。
            if (pendingReannotate === songKey) {
                pendingReannotate = '';
                ensureAnnotations(song, hostLines).catch(() => {});
            }
        }
    };

    /** ensureAnnotations 拿不到 mount ctx，预热开关读最近一次缓存的设置快照。 */
    let ctxSettingsSnapshot = () => ({});
    /** mount 时把 ctx.getSettings 交出来，供预热开关读取。 */
    const bindSettingsReader = (readSettings) => {
        ctxSettingsSnapshot = readSettings;
    };

    /**
     * 这首歌是否真的没有歌词可显示（纯音乐 / 间奏占位行）。
     * 只看原文有没有可读字符，「译文与原文相同」（中文歌）不是纯音乐——那类行
     * 虽然不送模型，但仍要在画面上显示，不能因此停掉预热下一首。
     */
    function isPureMusicSong(hostLines) {
        const lyricLines = (Array.isArray(hostLines) ? hostLines : [])
            .filter((line) => String(line?.fullText ?? '').trim());
        if (lyricLines.length === 0) return true;
        return !lyricLines.some((line) =>
            /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Hangul}A-Za-z]/u.test(
                String(line?.fullText ?? '').replace(/[ー・]/gu, ''),
            ),
        );
    }

    // ---- 预热下一首 ------------------------------------------------------
    // 当前歌注解就绪后，把播放队列里下一首的歌词提前拉下来注解并写缓存，
    // 用户切歌时 ensureAnnotations 直接命中缓存，秒出三行。全部只读接口
    // （getQueue / omni.getLyrics），不加权限；失败静默放弃，不影响显示。

    /** 预热代次：换歌时 +1，正在跑的预热循环发现代次不匹配就中止。 */
    let prefetchToken = 0;
    /** 正在预热的那首歌键；防止同一首反复预热。 */
    let prefetchingKey = '';

    /**
     * 读一个布尔设置（visualizer 设置上）；缺省 true。
     * @param {() => any} readSettings
     */
    const prefetchEnabled = (readSettings) => {
        try {
            const value = readSettings()?.[SETTING_PREFETCH];
            return typeof value === 'boolean' ? value : true;
        } catch {
            return true;
        }
    };

    /**
     * 安排一次预热：当前歌就绪后调用。排队下一首 → 拉歌词 → 未缓存则注解。
     * @param {() => any} readSettings 从 mount ctx 读设置
     */
    const schedulePrefetch = async (readSettings) => {
        if (!prefetchEnabled(readSettings)) return;
        const token = prefetchToken;
        if (!supportsQueue(folium) || !supportsOmni(folium)) return;
        try {
            const loop = folium.playback.getLoopMode();
            // 单曲循环：下一首还是这一首，预热没有意义。
            if (loop === 'one') return;
            const queue = folium.playback.getQueue({ limit: 4 });
            const items = Array.isArray(queue?.items) ? queue.items : [];
            const next = queue?.currentIndex >= 0 ? items.find((item) => item.index === queue.currentIndex + 1) : null;
            const nextSong = next?.song ?? null;
            if (!nextSong?.ref) return; // 本地歌 / 队列尾
            const nextKey = nextSong.id || nextSong.title || '';
            if (!nextKey || nextKey === lastSongKey || prefetchingKey === nextKey) return;
            // 失败过的歌不再预热（审查 M2）：否则队列里有一首注定失败的歌时，
            // 每次换歌都会对它重跑整首注解，白烧 API 配额。
            if (isSongFailed(nextKey, `${nextKey}|${serviceIdentity()}`)) return;
            // 记下这是自己设置的护栏：finally 只清自己的（审查 m2——换歌后
            // 新预热已设了新 key，旧 run 的 finally 不能把它抹掉）。
            const mine = nextKey;
            prefetchingKey = mine;

            // omni 拉歌词（计入模组限额，一首歌只在这未命中时拉一次）。
            const lyrics = await folium.omni.getLyrics(nextSong);
            if (token !== prefetchToken) return;
            const lines = Array.isArray(lyrics?.lines) ? lyrics.lines : [];
            const annotatable = lines.filter((line) =>
                isAnnotatableForDiagnostics(String(line?.fullText ?? ''), String(line?.translation ?? '')),
            );
            if (annotatable.length === 0) return;

            // 缓存可用才短路；带失败行的缓存要走 annotateSong 做 TTL 重试。
            if (isCacheUsable(nextSong, lines, serviceIdentity(), granularity())) return;

            // 走既有 annotateSong：自带缓存写入。onLine 里不刷新 UI（那是
            // 下一首的事，当前歌的画面不该动），只让缓存逐行落盘。
            const apiKey = supportsSecret(folium) ? await folium.secrets.get(SECRET_KEY) : null;
            if (!apiKey) return;
            await annotateSong({
                fetchImpl: (url, init) => folium.net.fetch(url, init),
                credentials: { apiKey, model: modelName(), endpoint: endpointUrlNow(), identity: serviceIdentity() },
                song: nextSong,
                lines,
                rubyOf: (line) => rubyTokensOf(line).map((token2) => token2.ruby).join(''),
                granularity: granularity(),
                // 预热是下一首，只计累计，不算当前歌的本首用量。
                onUsage: (usage) => recordUsage(usage, false),
            });
            // 预热后缓存仍不可用 = 注解全部失败：记进 failedSongs（带 TTL，10 分钟后允许重试）。
            if (token === prefetchToken && !isCacheUsable(nextSong, lines, serviceIdentity(), granularity())) {
                markSongFailed(nextKey, `${nextKey}|${serviceIdentity()}`);
            }
        } catch {
            // 预热是纯增强：任何失败（无权限、离线、限额）都静默放弃。
        } finally {
            // 只清自己设置的护栏（审查 m2）。
            if (prefetchingKey === mine) prefetchingKey = '';
        }
    };

    /** 宿主是否支持队列 API（1.7+）。 */
    function supportsQueue(foliumApi) {
        return typeof foliumApi?.playback?.getQueue === 'function' && typeof foliumApi?.playback?.getLoopMode === 'function';
    }

    /** 宿主是否支持 omni 只读在线音源（1.7+）。 */
    function supportsOmni(foliumApi) {
        return typeof foliumApi?.omni?.getLyrics === 'function';
    }

    /**
     * 缓存键一致性已用真实数据验证（omni 队列歌的 source|id 与宿主播放时
     * 完全同构），验证写入点已移除。schedulePrefetch 的调用也一并清理，
     * 这里不再需要占位函数。
     */

    // 换歌 / 歌词载入时准备注解。这些事件只读，改了不影响宿主。
    folium.events.on('lyrics.loaded', (event) => {
        if (event?.song) { currentSong = event.song; currentLines = Array.isArray(event.lines) ? event.lines : []; }
        ensureAnnotations(event?.song, event?.lines).catch(() => {});
    });
    folium.events.on('playback.songChanged', (event) => {
        const song = event?.song ?? null;
        currentSong = song;
        currentLines = [];
        // 新歌：先清表，等 lyrics.loaded 补注解。
        lastSongKey = song?.id || song?.title || '';
        annotationTable = {};
        cacheState = 'unknown';
        currentUsage = emptyUsage();
        refreshCost();
        // 作废在途预热：新歌的「下一首」是另一首，旧预热继续跑只会浪费请求。
        prefetchToken += 1;
        prefetchingKey = '';
        refreshStatus();
        // 诊断行也跟着清空，避免把上一首的原料状态当成这一首的。
        try {
            settingsHandle?.settings.set({
                diagTiming: '（等歌词载入）',
                diagMaterial: '（等歌词载入）',
                diagCoverage: '0/0 行已注解',
                diagGrade: '（等歌词载入）',
            });
        } catch {
            // 只读展示失败不影响渲染。
        }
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
            // 分词粒度：切档要用不同的缓存键，mount 里读到后事件回调沿用。
            granularityPreference = normalizeGranularity(values[SETTING_GRANULARITY]);
            // 服务商与端点：换服务要让负缓存失效，mount 里读到后事件回调沿用。
            providerPreference = normalizeProvider(values[SETTING_PROVIDER]);
            endpointPreference = String(values[SETTING_ENDPOINT] ?? '').trim();
            const readRows = () => Number(ctx.getSettings()[SETTING_ROWS]) === 4 ? 4 : 3;
            // 预热开关挂在 visualizer 设置上，ensureAnnotations（事件回调，拿不到
            // ctx）也要读它：把读取器绑过来，实时反映设置变化。
            bindSettingsReader(() => ctx.getSettings());
            refreshCost();
            // 设置变化：刷新费用行；分词粒度变了就重新注解当前歌（缓存键含档位，
            // 新档位不会命中旧缓存）。订阅随本次 mount 释放，避免监听器泄漏。
            const stopCostWatch = ctx.onChange(() => {
                const settings = ctx.getSettings();
                const nextGrade = normalizeGranularity(settings[SETTING_GRANULARITY]);
                const gradeChanged = nextGrade !== granularityPreference;
                granularityPreference = nextGrade;
                // 换服务/端点：更新偏好，后续请求走新端点；缓存身份变化让负缓存失效。
                const nextProvider = normalizeProvider(settings[SETTING_PROVIDER]);
                const nextEndpoint = String(settings[SETTING_ENDPOINT] ?? '').trim();
                const serviceChanged = nextProvider !== providerPreference || nextEndpoint !== endpointPreference;
                providerPreference = nextProvider;
                endpointPreference = nextEndpoint;
                refreshCost();
                if ((gradeChanged || serviceChanged) && ctx.song && ctx.lines?.length) {
                    // 换粒度要清旧粒度残留；换服务要用新服务重新生成注解（缓存键不含服务，
                    // 不清理的话会一直复用旧服务的成功缓存，与设置文案「换服务后重新生成」不符）。
                    annotationTable = {};
                    failedSongs.delete(String(ctx.song.id || ctx.song.title || ''));
                    if (serviceChanged) {
                        // 缓存键不含服务商，换服务必须删掉旧缓存，否则 ensureAnnotations 会
                        // 直接命中旧服务的注解，永远不会用新服务生成。
                        try {
                            window.localStorage.removeItem(
                                songCacheKey(ctx.song, ctx.lines, granularityPreference),
                            );
                        } catch { /* 删不掉就靠下一次手动重取 */ }
                    }
                    ensureAnnotations(ctx.song, ctx.lines).catch(() => {});
                }
            });
            ctx.onDispose(stopCostWatch);

            // 这一首歌：有宿主歌词就补一次注解（mount 早于 lyrics.loaded 也没关系）。
            if (ctx.song && ctx.lines?.length) {
                currentSong = ctx.song;
                currentLines = ctx.lines;
                ensureAnnotations(ctx.song, ctx.lines).catch(() => {});
            }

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
                if (ctx.song && ctx.lines?.length) {
                    // 兜底轮询拿到歌词时同样更新命令用的当前歌/行（lyrics.loaded 可能不再发）。
                    currentSong = ctx.song;
                    currentLines = ctx.lines;
                    ensureAnnotations(ctx.song, ctx.lines).catch(() => {});
                }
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

    // 命令：演出中常用的三个动作，都可绑全局快捷键（无参数）。
    // 切换行数/粒度/词背景需要写 visualizer 设置，Folium 契约没给模组写句柄，
    // 那类改动仍走歌词样式设置面板——这里只做纯内部状态能可靠完成的。
    const commandHandles = [];
    // export 窗口没有 ui 服务：toast 会抛 *-unavailable-in-export-context。
    // 命令的返回值会作为结果呈现，所以这里只跳过弹窗，不影响命令行为。
    const safeToast = (message, options) => {
        if (folium.env?.context === 'export') return;
        folium.ui.toast(message, options);
    };
    commandHandles.push(folium.registries.commands.register({
        id: 'reannotate',
        label: { 'zh-CN': '言叶：重新注解当前歌', en: 'Kotonoha: Re-annotate current song' },
        description: {
            'zh-CN': '清掉当前歌的注解缓存并重取，用于注解失败或想刷新时。',
            en: 'Clear this song\'s annotation cache and fetch again.',
        },
        keywords: ['kotonoha', '言叶', '注解', '缓存', 'refresh'],
        globalShortcut: true,
        run: () => {
            if (!currentSong || currentLines.length === 0) return '当前没有可注解的歌';
            const key = String(currentSong.id || currentSong.title || '');
            failedSongs.delete(key);
            pendingReannotate = '';
            try {
                window.localStorage.removeItem(songCacheKey(currentSong, currentLines, granularity()));
            } catch { /* 缓存删不掉也要重取 */ }
            annotationTable = {};
            ensureAnnotations(currentSong, currentLines).catch(() => {});
            safeToast('言叶：正在重新注解当前歌', { type: 'info' });
            return '已重新注解';
        },
    }));
    commandHandles.push(folium.registries.commands.register({
        id: 'status',
        label: { 'zh-CN': '言叶：显示诊断与费用', en: 'Kotonoha: Show diagnostics & cost' },
        description: { 'zh-CN': '弹出当前歌的演出评级、注解覆盖、token 与费用。', en: 'Toast the show grade, annotation coverage, tokens and cost.' },
        keywords: ['kotonoha', '言叶', '诊断', '费用', 'status', 'cost'],
        globalShortcut: true,
        run: () => {
            const grade = String(settingsHandle?.settings.get()?.diagGrade ?? '（无）');
            const coverage = String(settingsHandle?.settings.get()?.diagCoverage ?? '（无）');
            const cost = String(settingsHandle?.settings.get()?.diagCost ?? '（无）');
            const message = `言叶：${grade} · ${coverage} · ${cost}`;
            safeToast(message, { type: 'info', durationMs: 6000 });
            return message;
        },
    }));
    commandHandles.push(folium.registries.commands.register({
        id: 'clear-cache',
        label: { 'zh-CN': '言叶：清除当前歌缓存', en: 'Kotonoha: Clear current song cache' },
        description: { 'zh-CN': '只删当前歌在本粒度下的注解缓存，下次播放重新请求。', en: 'Delete this song\'s annotation cache at the current granularity.' },
        keywords: ['kotonoha', '言叶', '清除', '缓存', 'clear'],
        globalShortcut: true,
        run: () => {
            if (!currentSong || currentLines.length === 0) return '当前没有歌';
            try {
                window.localStorage.removeItem(songCacheKey(currentSong, currentLines, granularity()));
                safeToast('言叶：已清除当前歌缓存', { type: 'success' });
                return '已清除当前歌缓存';
            } catch (error) {
                return `清除失败：${String(error?.message ?? error)}`;
            }
        },
    }));

    return () => {
        annotationTable = {};
        commandHandles.forEach((handle) => handle.unregister());
    };
}
