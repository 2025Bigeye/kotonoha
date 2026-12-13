// kotonoha/annotate.mjs
// DeepSeek 校对与按歌曲缓存。
//
// 一次请求处理一行歌词：给模型日文原文 + 宿主的振り仮名（若有）+ 整句中文译文，
// 让它为每个词给出振り仮名、罗马音，并把中文切成与词数相等的片段。
// 请求走 `folium.net.fetch`（宿主在主进程发，不受 CORS 限制），key 来自
// `folium.secrets`（系统凭据库加密，不落进普通设置值）。

const ENDPOINT = 'https://api.deepseek.com/chat/completions';
// v2：显示单元改为宿主文节分词（词级），词数变了，v1 的缓存不再适用。
const CACHE_PREFIX = 'kotonoha:ann:v4:';
const CACHE_LIMIT = 100;

/** 含平假名/片假名/汉字/拉丁字母——即"真的能读"的字符。 */
const READABLE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}A-Za-z]/u;

/**
 * 这行歌词是否值得送 AI。
 *
 * 没有日文原文或没有中文译文时没法对齐三行；此外**纯标点行**（如「......」
 * 「ーーー」「♪♪」这类间奏占位）也不该送去：模型对它们没有可分词的内容，
 * 只会白白消耗一次请求的 token。这类行由渲染层画成胶囊，不走注解。
 */
function isAnnotatable(text, translation) {
    if (!text || !text.trim() || !translation || !translation.trim()) return false;
    // 去掉长音符与中点再看有没有可读字符：「ーーー」「・・・」同样不该送。
    return READABLE.test(text.replace(/[ー・]/gu, ''));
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

/** 组装系统提示：严格 JSON、日文词数必须一致、中文由模型自己分词排序。 */
export const SYSTEM_PROMPT = [
    '你是日语歌词解析器，只输出 JSON，不输出任何解释或代码块标记。',
    '输入一行日文歌词（已按词切好）与整句中文译文。输出为：',
    '{"ja":[{"kana":"该词的平假名读音","romaji":"该词的罗马音"}],"zh":[{"text":"一个中文词组","ja":[该词组对应的日文词下标]}]}',
    '规则：',
    '1. ja 的数量必须与给定的 words 数组长度完全相等，顺序与日文词一一对应，不得合并或拆分。',
    // kana 必须是**全平假名**。真实环境踩到过：模型把「何かも」原样返回，
    // 「考えなくても」也保留汉字，导致假名行与原文行一字不差、整行失去意义。
    '2. kana 必须是这个词的**完整平假名读音**，不允许保留汉字、不允许夹杂汉字。',
    '   例：「何かも」→「なにかも」，「考えなくても」→「かんがえなくても」，「鯨」→「くじら」。',
    '   片假名词（如「カーテン」）写成平假名「かーてん」。数字也写成读音。',
    '   即便原词全是汉字，也必须给出平假名，不得原样返回。',
    // 实测模型会给「くじらが」返回 "kuji ga ga"：多了空格还把助词写了两遍。
    '3. romaji 是这个词的完整罗马音，**词内不要加空格**，也不要重复助词。',
    '   例：「くじらが」→「kujiraga」；「なにかも」→「nanikamo」。',
    // 中文改成"主序"：由模型直接排中文词序，不再让它填 order 数字。
    // 实测：让模型给 order 时它把「耳鸣声」标成 1、「鲸」标成 2，整句中文顺序反了。
    '4. zh 是译文的中文分词，**数组顺序就是中文语序**，直接按读起来的中文顺序排列。',
    '   每个词组用 ja 写出它对应哪几个日文词的下标（从 0 开始，可多个）。',
    '   例：日文词 ["鯨が","鳴くような","耳鳴りが"]、译文「鲸鸣般的耳鸣」→',
    '   zh = [{"text":"鲸鸣般的","ja":[0,1]},{"text":"耳鸣声","ja":[2]}]。',
    '5. 每个日文下标最多出现在一个 zh 词组里。助词、语尾等没有独立中文意思的词可以不被引用。',
    '6. 把所有 zh 的 text 按数组顺序拼接，应大致等于原译文，不要漏字。',
].join('\n');

/**
 * 请求一行歌词的注解。
 * @param {{ apiKey: string, model: string }} credentials
 * @param {{ text: string, translation: string, kanaHint: string, words: string[] }} payload
 * @returns {Promise<{ ja: { kana: string, romaji: string }[], zh: { text: string, ja: number[] }[] }>}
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
    const ja = Array.isArray(parsed?.ja) ? parsed.ja : [];
    if (ja.length !== payload.words.length) throw new Error('deepseek-word-count');
    const zhRaw = Array.isArray(parsed?.zh) ? parsed.zh : [];
    if (zhRaw.length === 0) throw new Error('deepseek-no-zh');

    // 校验中文分组：下标必须在范围内、不得重复引用同一个日文词。
    const used = new Set();
    const zh = [];
    for (const group of zhRaw) {
        const text = String(group?.text ?? '').trim();
        if (!text) continue;
        const indexes = Array.isArray(group?.ja) ? group.ja : [];
        const picked = [];
        for (const value of indexes) {
            const index = Number(value);
            if (!Number.isInteger(index) || index < 0 || index >= ja.length) continue;
            if (used.has(index)) continue;
            used.add(index);
            picked.push(index);
        }
        // 一个中文词组至少要对应一个日文词，否则连线无处可落。
        if (picked.length === 0) continue;
        zh.push({ text, ja: picked });
    }
    if (zh.length === 0) throw new Error('deepseek-zh-unmapped');

    return {
        ja: ja.map((word) => ({
            kana: String(word?.kana ?? ''),
            romaji: String(word?.romaji ?? '').replace(/\s+/gu, ''),
        })),
        zh,
    };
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
