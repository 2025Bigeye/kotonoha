// kotonoha/annotate.mjs
// DeepSeek 校对与按歌曲缓存。
//
// 一次请求处理一行歌词：给模型日文原文 + 宿主的振り仮名（若有）+ 整句中文译文，
// 让它为每个词给出振り仮名、罗马音，并把中文切成与词数相等的片段。
// 请求走 `folium.net.fetch`（宿主在主进程发，不受 CORS 限制），key 来自
// `folium.secrets`（系统凭据库加密，不落进普通设置值）。

const ENDPOINT = 'https://api.deepseek.com/chat/completions';
const CACHE_PREFIX = 'kotonoha:ann:v1:';
const CACHE_LIMIT = 100;

/** 这行歌词是否值得送 AI（没有日文原文或没有中文译文时没法对齐三行）。 */
function isAnnotatable(text, translation) {
    return Boolean(text && text.trim() && translation && translation.trim());
}

/**
 * 稳定哈希（FNV-1a 32 位），用来做缓存键的一部分。
 * @param {string} text
 */
export function hashText(text) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}

/**
 * 一首歌的缓存键：音源 + 歌曲标识 + 全部歌词文本的哈希。歌词变了键就变，旧缓存自然失效。
 * `id` 只在音源内唯一，必须带上 `source`，否则两个音源的同 id 歌会互相污染。
 * @param {{ id?: string, source?: string, title?: string, artist?: string } | null} song
 * @param {readonly any[]} lines
 */
export function songCacheKey(song, lines) {
    const identity = `${song?.source ?? ''}|${song?.id ?? `${song?.title ?? ''}#${song?.artist ?? ''}`}`;
    const corpus = lines.map((line) => `${line.fullText ?? ''}\u0001${line.translation ?? ''}`).join('\u0002');
    return `${CACHE_PREFIX}${identity}:${hashText(corpus)}`;
}

/**
 * 读缓存。localStorage 在渲染进程可用，且不需要任何权限。
 * @param {string} key
 * @returns {{ lines: Record<string, { kana: string, romaji: string, cn: string }[]> } | null}
 */
export function readCache(key) {
    try {
        const raw = window.localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !parsed.lines) return null;
        return parsed;
    } catch {
        return null;
    }
}

/**
 * 写缓存，并做一次简单的 LRU 淘汰（按写入顺序保留最近 CACHE_LIMIT 个）。
 * @param {string} key
 * @param {{ lines: Record<string, any[]> }} value
 */
export function writeCache(key, value) {
    try {
        window.localStorage.setItem(key, JSON.stringify(value));
        pruneCache();
    } catch {
        // 容量满或隐私模式：缓存写不进去不影响渲染，只是下次要重新请求。
    }
}

function pruneCache() {
    try {
        const keys = [];
        for (let index = 0; index < window.localStorage.length; index += 1) {
            const name = window.localStorage.key(index);
            if (name && name.startsWith(CACHE_PREFIX)) keys.push(name);
        }
        if (keys.length <= CACHE_LIMIT) return;
        // 没有存时间戳，按 key 的字符序近似淘汰最旧的一批即可。
        const drop = keys.sort().slice(0, keys.length - CACHE_LIMIT);
        for (const name of drop) window.localStorage.removeItem(name);
    } catch {
        // 读不到 localStorage 就当没有缓存。
    }
}

/** 组装系统提示：严格 JSON、词数必须一致。 */
const SYSTEM_PROMPT = [
    '你是日语歌词解析器，只输出 JSON，不输出任何解释或代码块标记。',
    '输入一行日文歌词与整句中文译文。输出为：',
    '{"words":[{"kana":"该词的平假名读音","romaji":"该词的罗马音","cn":"该词含义对应的中文片段","order":该片段在中文句子里的顺序号}]}',
    '规则：',
    '1. words 的数量必须与给定的 words 数组长度完全相等，顺序与日文词一一对应，不得合并或拆分。',
    '2. 已有的假名或假名化片段原样保留，只给汉字部分补读音；不得把整个词改成汉字。',
    '3. cn 是这个词的含义对应的中文片段。可以是为空串（助词、语尾、纯语法成分）。',
    '4. **中文语序与日文不同**：日语是主宾谓（动词在句末），中文是主谓宾（动词在中间）。',
    '   所以 order 是这个片段在中文句子里应有的位置（从 1 开始，按中文语序编号），',
    '   不要把 order 写成日文词的序号。例如「君の声が聞こえる」→ 君の(order 1) 声が(order 2) 聞こえる(order 3 但中文是「听得见(3)」放最后)',
    '   实际例子：日语「君の声が聞こえる」中文「听得见你的声音」，正确 order 是：',
    '   君の=2(你的) 声が=3(声音) 聞こえる=1(听得见)。',
    '5. 把所有非空 cn 按 order 升序拼接，应大致等于原译文。',
    '6. 多个词可以共用同一个 order（中文里合并成一个片段时），也可以跳号。',
].join('\n');

/**
 * 请求一行歌词的注解。
 * @param {{ apiKey: string, model: string }} credentials
 * @param {{ text: string, translation: string, kanaHint: string, words: string[] }} payload
 * @returns {Promise<{ kana: string, romaji: string, cn: string }[]>}
 */
async function requestLine(fetchImpl, credentials, payload) {
    const user = [
        `原句：${payload.text}`,
        `译文：${payload.translation}`,
        payload.kanaHint ? `宿主注音：${payload.kanaHint}` : '',
        `words（必须逐个给出，共 ${payload.words.length} 个）：${JSON.stringify(payload.words)}`,
    ]
        .filter(Boolean)
        .join('\n');

    const response = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${credentials.apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: credentials.model || 'deepseek-chat',
            messages: [
                { role: 'system', content: SYSTEM_PROMPT },
                { role: 'user', content: user },
            ],
            temperature: 0.1,
            // 只要 JSON；宿主响应体上限 5 MB，正常用不到。
            response_format: { type: 'json_object' },
        }),
        timeoutMs: 30000,
    });

    if (!response.ok) throw new Error(`deepseek-http-${response.status}`);
    const body = response.json();
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('deepseek-empty-content');
    const parsed = JSON.parse(stripFence(content));
    const words = Array.isArray(parsed?.words) ? parsed.words : [];
    if (words.length !== payload.words.length) throw new Error('deepseek-word-count');
    return words.map((word, index) => ({
        kana: String(word?.kana ?? ''),
        romaji: String(word?.romaji ?? ''),
        cn: String(word?.cn ?? ''),
        // 中文语序号；缺失时按日文顺序兜底（同一位置）。
        order: Number.isFinite(Number(word?.order)) ? Number(word.order) : index + 1,
    }));
}

/** 模型偶尔会包 ```json 代码块，去掉它再解析。 */
function stripFence(text) {
    const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return fenced ? fenced[1] : text.trim();
}

/**
 * 给整首歌补注解：命中缓存直接用，否则逐行请求（行数不多，串行足够）。
 * 任何一行失败都只丢那一行，其余照常；全部失败时返回空对象，调用方走降级。
 *
 * @param {{
 *   fetchImpl: (url: string, init: any) => Promise<any>,
 *   credentials: { apiKey: string, model: string },
 *   song: any,
 *   lines: readonly any[],
 *   splitter: (line: any) => { text: string }[],
 *   rubyOf: (line: any) => string,
 * }} context
 * @returns {Promise<Record<string, { kana: string, romaji: string, cn: string }[]>>}
 */
export async function annotateSong(context) {
    const { fetchImpl, credentials, song, lines, splitter, rubyOf } = context;
    const cacheKey = songCacheKey(song, lines);
    const cached = readCache(cacheKey);
    if (cached && cached.lines) return cached.lines;

    /** @type {Record<string, any[]>} */
    const result = {};
    for (const line of lines) {
        const text = line.fullText ?? '';
        const translation = line.translation ?? '';
        if (!isAnnotatable(text, translation)) continue;
        const words = splitter(line).map((token) => token.text);
        if (words.length === 0) continue;
        try {
            result[line.id ?? text] = await requestLine(fetchImpl, credentials, {
                text,
                translation,
                kanaHint: rubyOf(line),
                words,
            });
        } catch {
            // 单行失败：不写进结果，这行走降级。
        }
    }

    if (Object.keys(result).length > 0) writeCache(cacheKey, { lines: result });
    return result;
}

/**
 * 直接读出缓存里的注解表（缓存命中时用它填充，不必重新请求）。
 * @returns {Record<string, { kana: string, romaji: string, cn: string }[]> | null}
 */
export function readCachedTable(song, lines) {
    const cached = readCache(songCacheKey(song, lines));
    return cached && cached.lines ? cached.lines : null;
}
