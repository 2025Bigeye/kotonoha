// kotonoha/annotate.mjs
// DeepSeek 校对与按歌曲缓存。
//
// 一次请求处理一行歌词：给模型日文原文 + 宿主的振り仮名（若有）+ 整句中文译文，
// 让它为每个词给出振り仮名、罗马音，并把中文切成与词数相等的片段。
// 请求走 `folium.net.fetch`（宿主在主进程发，不受 CORS 限制），key 来自
// `folium.secrets`（系统凭据库加密，不落进普通设置值）。

import { usageOf } from './cost.mjs';


// v7：P0 省钱缓存三件套——缓存条目带写入时间戳（真 LRU）、失败行负缓存。
// v6：语种检测上线。旧缓存里韩文/英文行的 kana 是伪注音（模型音译）、
// romaji 行对拉丁语系是原文重复，全部作废重取。
const CACHE_PREFIX = 'kotonoha:ann:v8:';
/** 升级到 v7 时清掉的旧前缀（v1-v6 缓存新代码永远不读，留着只占空间）。 */
const LEGACY_CACHE_PREFIXES = [1, 2, 3, 4, 5, 6, 7].map((v) => `kotonoha:ann:v${v}:`);

/**
 * 分词粒度档位。用户可在设置里选；切档要进缓存键，否则会命中旧粒度的缓存。
 * medium = 现状（按词/文节），fine = 逐字/音拍，coarse = 短语/意群。
 */
export const GRANULARITIES = ['fine', 'medium', 'coarse'];
export const normalizeGranularity = (value) => (GRANULARITIES.includes(value) ? value : 'medium');
const CACHE_LIMIT = 100;
/** 失败行的负缓存有效期：十分钟内不再重试同一行。 */
const FAILURE_TTL_MS = 10 * 60 * 1000;

/** 负缓存条目：旧格式是纯数字时间戳，新格式带 id（服务商+模型），换服务商/模型立即重试。 */
const failedAtOf = (entry) => Number(typeof entry === 'object' && entry !== null ? entry.at : entry) || 0;
const failedIdentityMatches = (entry, identity) => (
    typeof entry === 'object' && entry !== null && Boolean(entry.id) && entry.id === identity
);
/** 这条失败记录对当前服务商+模型是否已经失效（过期或换了服务）。 */
const isFailureStale = (entry, now, identity) => (
    now - failedAtOf(entry) >= FAILURE_TTL_MS || !failedIdentityMatches(entry, identity)
);

/** 含平假名/片假名/汉字/谚文/拉丁字母——即"真的能读"的字符。 */
const READABLE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Hangul}A-Za-z]/u;

/**
 * 按可读字符占比判断一行歌词的语种。
 *
 * 返回 'ja'（含假名）、'ko'（谚文为主）、'latin'（拉丁为主）、'han'（纯汉字，
 * 视作日文歌词处理）、'unknown'（判不出）。混排行（日英混排很常见）按占比
 * 最大的语种算。
 *
 * 韩文与拉丁语系没有「读音标注」体系：假名行/罗马音行对它们没有意义——
 * 实测模型会把英文「I will find you」音译成「あいうぃる ふぁいんど」、
 * 把韩文「귓방망이」硬编成「ぐぃっ ばん まん い」。这些语种由渲染层改成
 * 两行（原文 + 中文），提示词也不再要求假名。
 * @param {string} text
 */
export function detectScript(text) {
    const source = String(text ?? '');
    const readable = source.replace(/[ー・\s]/gu, '');
    let hiragana = 0;
    let katakana = 0;
    let han = 0;
    let hangul = 0;
    let latin = 0;
    for (const char of readable) {
        if (/[\p{Script=Hiragana}]/u.test(char)) hiragana += 1;
        else if (/[\p{Script=Katakana}]/u.test(char)) katakana += 1;
        else if (/\p{Script=Han}/u.test(char)) han += 1;
        else if (/\p{Script=Hangul}/u.test(char)) hangul += 1;
        else if (/[A-Za-z]/u.test(char)) latin += 1;
    }
    const total = hiragana + katakana + han + hangul + latin;
    if (total === 0) return 'unknown';
    // 有假名就是日文（假名是日语独有的判别特征，哪怕混着汉字/拉丁）。
    if (hiragana + katakana > 0) return 'ja';
    if (hangul / total >= 0.4) return 'ko';
    if (latin / total >= 0.6) return 'latin';
    // 剩下的就是纯汉字（或汉字为主）：按日文歌词处理——中文歌词是 han 之外
    // 的小众场景，且宿主给的译文行模型也能对齐。
    return 'han';
}

/**
 * 这行歌词是否值得送 AI。
 *
 * 没有日文原文或没有中文译文时没法对齐三行；此外**纯标点行**（如「......」
 * 「ーーー」「♪♪」这类间奏占位）也不该送去：模型对它们没有可分词的内容，
 * 只会白白消耗一次请求的 token。这类行由渲染层画成胶囊，不走注解。
 * 译文与原文实质相同的行（中文歌、已汉化的歌词）也不送：AI 给不出假名/罗马音，
 * 中文对齐只是把同一串字重切一遍，纯浪费。
 */
export function isAnnotatable(text, translation) {
    if (!text || !text.trim() || !translation || !translation.trim()) return false;
    // 去掉长音符与中点再看有没有可读字符：「ーーー」「・・・」同样不该送。
    if (!READABLE.test(text.replace(/[ー・]/gu, ''))) return false;
    const normalize = (value) => String(value ?? '').replace(/\s/gu, '').toLowerCase();
    if (normalize(text) === normalize(translation)) return false;
    return true;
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
 * @param {string} granularity 分词粒度档位；切档必须是不同的键，不能共用旧缓存。
 */
export function songCacheKey(song, lines, granularity = 'medium') {
    const identity = `${song?.source ?? ''}|${song?.id ?? `${song?.title ?? ''}#${song?.artist ?? ''}`}`;
    const corpus = lines.map((line) => `${line.fullText ?? ''}\u0001${line.translation ?? ''}`).join('\u0002');
    return `${CACHE_PREFIX}${normalizeGranularity(granularity)}|${identity}:${hashText(corpus)}`;
}

/** 升级迁移：启动时清掉旧版本缓存（v7 上线后它们永远不会被读）。 */
export function migrateLegacyCache() {
    try {
        for (let index = 0; index < window.localStorage.length; index += 1) {
            const name = window.localStorage.key(index);
            if (name && LEGACY_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
                window.localStorage.removeItem(name);
                index -= 1;
            }
        }
    } catch {
        // 读不到 localStorage 就跳过迁移，不影响使用。
    }
}

/**
 * 读缓存。localStorage 在渲染进程可用，且不需要任何权限。
 * 读到的内容即使没有时间戳也接受（兼容中途写入），但淘汰时按有无时间戳区别对待。
 * @param {string} key
 * @returns {{ lines: Record<string, { kana: string, romaji: string, cn: string }[]>,
 *             at?: number, failed?: Record<string, { at: number, id?: string } | number> } | null}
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
 * 写缓存，并做一次真 LRU 淘汰：按 `at` 时间戳保留最近 CACHE_LIMIT 首。
 * @param {string} key
 * @param {{ lines: Record<string, any[]>, at?: number, failed?: Record<string, any> }} value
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
        const entries = [];
        for (let index = 0; index < window.localStorage.length; index += 1) {
            const name = window.localStorage.key(index);
            if (!name || !name.startsWith(CACHE_PREFIX)) continue;
            let at = 0;
            try {
                at = Number(JSON.parse(window.localStorage.getItem(name) ?? '{}')?.at) || 0;
            } catch { /* 读不出来当最旧处理 */ }
            entries.push({ name, at });
        }
        if (entries.length <= CACHE_LIMIT) return;
        // 有时间戳的按时间升序淘汰；无时间戳的永远排在最前（最早淘汰）。
        entries.sort((a, b) => (a.at || 0) - (b.at || 0));
        const drop = entries.slice(0, entries.length - CACHE_LIMIT);
        for (const entry of drop) window.localStorage.removeItem(entry.name);
    } catch {
        // 读不到 localStorage 就当没有缓存。
    }
}

/**
 * 日文提示词里「怎么切词」的一段，按粒度档位生成。
 * 三档只改这一段的切分要求，其余规则（假名/罗马音/中文对齐）完全一致——
 * align.mjs 的 modelTexts 来自模型词表，粒度变了渲染层不用动。
 */
const GRANULARITY_RULES = {
    fine: [
        '1. ja 是这句日文的**细粒度切分**：尽量切到最小可读单位（每个假名、每个汉字、每个音拍各成一项），',
        '   助词和语尾也单独成项。把所有 ja[].text 按顺序拼接，必须与原句完全一致（含标点与空格）。',
        '   例：「飲み込んでいた」→ 飲 / み / 込 / ん / で / い / た。',
    ],
    medium: [
        '1. ja 是这句日文的**按词切分**，每个元素是一个有意义的词（名词、动词、助词等），',
        '   不要切成单个假名或单个汉字。把所有 ja[].text 按顺序拼接，必须与原句完全一致（含标点与空格）。',
        '   例：「鯨が鳴くような耳鳴りが」→ 鯨が / 鳴くような / 耳鳴りが。',
        '   例：「飲み込んでいた」→ 飲み込んで / いた（不要拆成 飲/み/込/ん/で/い/た）。',
    ],
    coarse: [
        '1. ja 是这句日文的**粗粒度切分**：把连续的词合并成短语或意群，每个元素读起来是一小段完整意思，',
        '   不要把每个助词、语尾都切开。把所有 ja[].text 按顺序拼接，必须与原句完全一致（含标点与空格）。',
        '   例：「鯨が鳴くような耳鳴りが」→ 鯨が鳴くような / 耳鳴りが。',
        '   例：「飲み込んでいた」→ 飲み込んでいた（整段可作为一个短语）。',
    ],
};

/** 组装系统提示：严格 JSON、日文词由模型自己切、中文由模型自己排序。 */
export const buildSystemPrompt = (granularity = 'medium') => [
    '你是日语歌词解析器，只输出 JSON，不输出任何解释或代码块标记。',
    '输入一行日文歌词与整句中文译文。输出为：',
    '{"ja":[{"text":"日文原词","kana":"该词的平假名读音","romaji":"该词的罗马音"}],"zh":[{"text":"一个中文词组","ja":[该词组对应的日文词下标]}]}',
    '规则：',
    ...GRANULARITY_RULES[normalizeGranularity(granularity)],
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
    '   下标按上面 ja 的实际切分结果来填：细档一个词一个下标，粗档一个短语一个下标，',
    '   一个中文词组可以对应多个相邻日文下标。',
    '5. 每个日文下标最多出现在一个 zh 词组里。助词、语尾等没有独立中文意思的词可以不被引用。',
    '6. 把所有 zh 的 text 按数组顺序拼接，应大致等于原译文，不要漏字。',
].join('\n');

/**
 * 非日语语种的系统提示：韩文/拉丁歌词没有读音标注体系——实测让模型给
 * 「kana」时它会把英文音译成假名、把韩文硬编成假名，全是伪注音。
 * 这两个语种只做**分词 + 中文对齐**：kana 原样返回，romaji 留空。
 * 渲染层（stage.mjs）对这两个语种只画两行（原文 + 中文），kana/romaji 行不显示。
 */
const FOREIGN_GRANULARITY_RULES = {
    fine: [
        '1. ja 是这句歌词的**细粒度切分**：英文尽量按单词切，韩文按音节/小词切。',
        '   把所有 ja[].text 按顺序拼接，必须与原句完全一致（含标点与空格）。',
        '   例（英文）：「I will find you」→ I / will / find / you。',
    ],
    medium: [
        '1. ja 是这句歌词的**按词切分**，每个元素是一个有意义的词或短语。',
        '   把所有 ja[].text 按顺序拼接，必须与原句完全一致（含标点与空格）。',
        '   例（英文）：「I will find you in due time」→ I / will / find / you / in / due / time。',
        '   例（韩文）：「귓방망이를 돌리지 마」→ 귓방망이를 / 돌리지 / 마。',
    ],
    coarse: [
        '1. ja 是这句歌词的**粗粒度切分**：把连续的词合并成短语或意群。',
        '   把所有 ja[].text 按顺序拼接，必须与原句完全一致（含标点与空格）。',
        '   例（英文）：「I will find you in due time」→ I will find you / in due time。',
    ],
};

export const buildForeignSystemPrompt = (granularity = 'medium') => [
    '你是歌词解析器，只输出 JSON，不输出任何解释或代码块标记。',
    '输入一行歌词（韩文或拉丁字母等非日语语种）与整句中文译文。输出为：',
    '{"ja":[{"text":"原词","kana":"与 text 完全相同","romaji":""}],"zh":[{"text":"一个中文词组","ja":[该词组对应的词下标]}]}',
    '规则：',
    ...FOREIGN_GRANULARITY_RULES[normalizeGranularity(granularity)],
    '2. kana **必须与 text 完全相同**（这个语种没有读音标注，不要音译、不要转写、',
    '   不要翻译成任何其他文字）。',
    '3. romaji 一律为空字符串。',
    '4. zh 是译文的中文分词，**数组顺序就是中文语序**，直接按读起来的中文顺序排列。',
    '   每个词组用 ja 写出它对应哪几个词的下标（从 0 开始，可多个）。',
    '5. 每个下标最多出现在一个 zh 词组里。没有独立中文意思的虚词可以不被引用。',
    '6. 把所有 zh 的 text 按数组顺序拼接，应大致等于原译文，不要漏字。',
].join('\n');

/**
 * 请求一行歌词的注解；「拼回原句不一致」时自动重试一次。
 *
 * 长句最容易整行报废：模型切长句时偶尔漏一个助词或多一个假名，
 * 校验（ja-mismatch）把整行丢掉，用户看到的就是那行没注解。重试时在
 * 用户消息里明确告诉它上次拼错了什么，多数一次就能过。
 * @param {{ apiKey: string, model: string }} credentials
 * @param {{ text: string, translation: string, kanaHint: string }} payload
 * @returns {Promise<{ ja: { text: string, kana: string, romaji: string }[],
 *                     zh: { text: string, ja: number[] }[] }>}
 */
async function requestLine(fetchImpl, credentials, payload, onUsage, granularity) {
    try {
        return await requestLineOnce(fetchImpl, credentials, payload, '', onUsage, granularity);
    } catch (error) {
        // 只有「拼回原句不一致」值得重试：其余（网络、解析）重试大概率同样失败。
        if (!error || error.message !== 'deepseek-ja-mismatch') throw error;
        return requestLineOnce(fetchImpl, credentials, payload,
            '注意：上一次输出的 ja[].text 拼接后与原句不一致，被拒绝。请逐字核对：把所有 ja[].text 按顺序拼接，必须与原句完全一致（含标点与空格）。',
            onUsage, granularity,
        );
    }
}

/**
 * 请求一行歌词的注解（单次）。
 * @param {{ apiKey: string, model: string }} credentials
 * @param {{ text: string, translation: string, kanaHint: string }} payload
 * @param {string} retryHint 重试时的额外提示；首次为空串
 * @param {(usage: any) => void} onUsage token 用量回调（每次请求都会调用）
 * @param {string} granularity 分词粒度档位
 */
async function requestLineOnce(fetchImpl, credentials, payload, retryHint, onUsage, granularity) {
    // 语种判定：非日语语种换提示词（只做分词 + 中文对齐，不产生伪注音）。
    // 判不出的语种仍走日语提示词——绝大多数歌词是日文，误伤最小。
    const script = detectScript(payload.text);
    const systemPrompt = script === 'ko' || script === 'latin'
        ? buildForeignSystemPrompt(granularity)
        : buildSystemPrompt(granularity);
    // 韩文/拉丁歌词的 kana 就是原文本身，宿主的日文注音提示只会误导模型。
    const useKanaHint = script === 'ja' || script === 'han' || script === 'unknown';
    // 不把宿主的切分结果塞给模型：它的粒度不可靠（实测同一份代码有的音源给
    // 文节、有的给单字），给了反而会把模型带偏。只给原句与译文。
    const user = [
        `原句：${payload.text}`,
        `译文：${payload.translation}`,
        useKanaHint && payload.kanaHint ? `宿主注音：${payload.kanaHint}` : '',
        retryHint,
    ]
        .filter(Boolean)
        .join('\n');

    // 端点必须由调用方明确给出：自定义服务商留空时绝不能静默回落到内置 DeepSeek，
    // 否则用户为该服务商准备的 API key 会被发往 DeepSeek。
    if (!credentials.endpoint) throw new Error('kotonoha-no-endpoint');
    const response = await fetchImpl(credentials.endpoint, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${credentials.apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: credentials.model || 'deepseek-chat',
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: user },
            ],
            temperature: 0.1,
            // 只要 JSON；宿主响应体上限 5 MB，正常用不到。
            response_format: { type: 'json_object' },
            // 关掉"思考"（推理）。逐词注音是确定性的活儿，思考只会拖慢并多花
            // 推理 token。实测（2026-12）：`thinking:{type:'disabled'}` 与
            // `enable_thinking:false` 都被接受且不产生 reasoning；
            // **不要**用 `reasoning_effort:'minimal'`——实测那个反而打开思考，
            // 一次多花约 260 个推理 token。
            thinking: { type: 'disabled' },
            enable_thinking: false,
        }),
        timeoutMs: 30000,
    });

    if (!response.ok) throw new Error(`deepseek-http-${response.status}`);
    const body = response.json();
    // token 统计：解析成功即回调，失败的行也算花了 token（请求已发出）。
    if (typeof onUsage === 'function') onUsage(usageOf(body));
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('deepseek-empty-content');
    const parsed = JSON.parse(stripFence(content));
    const jaRaw = Array.isArray(parsed?.ja) ? parsed.ja : [];
    const zhRaw = Array.isArray(parsed?.zh) ? parsed.zh : [];
    if (jaRaw.length === 0) throw new Error('deepseek-no-ja');
    if (zhRaw.length === 0) throw new Error('deepseek-no-zh');

    const ja = jaRaw.map((word) => {
        const text = String(word?.text ?? '');
        // 标点/空白不承载读音，模型可能把「、」原样当 romaji 返回，
        // 那样罗马音行会出现一个顿号，很难看。这类词直接把 romaji 清空。
        const speakable = READABLE.test(text.replace(/[ー・]/gu, ''));
        return {
            text,
            kana: String(word?.kana ?? ''),
            romaji: speakable ? String(word?.romaji ?? '').replace(/\s+/gu, '') : '',
        };
    });
    // 非日语语种：不信任模型输出的 kana/romaji——实测它会自作主张音译。
    // 直接在本地覆盖：kana = 原文（这两个语种没有注音体系），romaji = 空。
    if (script === 'ko' || script === 'latin') {
        for (const word of ja) {
            word.kana = word.text;
            word.romaji = '';
        }
    }
    // 日文词必须能把原句拼回去，否则它对不上这行歌词，时间插值也会整体错位。
    const normalize = (value) => String(value ?? '').replace(/\s/gu, '');
    if (normalize(ja.map((word) => word.text).join('')) !== normalize(payload.text)) {
        throw new Error('deepseek-ja-mismatch');
    }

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

    return { ja, zh };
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
    const { fetchImpl, credentials, song, lines, rubyOf, onLine, onUsage, granularity = 'medium' } = context;
    const model = credentials.model || 'deepseek-chat';
    // 身份含服务商+模型：换服务商或换模型都让旧失败记录失效，立即重试。
    const identity = credentials.identity || model;
    // 端点必须由调用方明确给出：自定义服务商留空时整首歌直接失败并提示，
    // 不能静默回落到内置 DeepSeek（那会把用户为该服务准备的 key 发错地方）。
    if (!credentials.endpoint) throw new Error('kotonoha-no-endpoint');
    const grade = normalizeGranularity(granularity);
    const cacheKey = songCacheKey(song, lines, grade);
    const cached = readCache(cacheKey);
    /** @type {Record<string, number | {at: number, id: string}>} 失败行 → 负缓存条目 */
    const failed = { ...(cached?.failed ?? {}) };
    const now = Date.now();
    // 全命中才直接返回：有成功行、且没有失效（过期/换服务）需要重试的失败行。
    // 全失败时 lines 是空对象，必须继续走下面的循环让负缓存有机会过期重试。
    const pendingRetry = Object.values(failed).some((entry) => isFailureStale(entry, now, identity));
    if (cached && Object.keys(cached.lines ?? {}).length > 0 && !pendingRetry) return cached.lines;

    /** @type {Record<string, any[]>} */
    const result = {};
    for (const line of lines) {
        const text = line.fullText ?? '';
        const translation = line.translation ?? '';
        if (!isAnnotatable(text, translation)) continue;
        const lineKey = line.id ?? text;
        // 已有成功注解的行直接用缓存，不重复请求（TTL 过期重试只针对失败行）。
        if (cached?.lines?.[lineKey]) {
            result[lineKey] = cached.lines[lineKey];
            continue;
        }
        // 负缓存命中：同一服务商+模型、十分钟内这行请求过且失败，跳过，不再重烧 token。
        // 换了服务/模型则视为失效，立即重试——旧服务的失败不能挡新服务。
        const failure = failed[lineKey];
        if (failure !== undefined && !isFailureStale(failure, now, identity)) continue;
        if (failure !== undefined && isFailureStale(failure, now, identity)) delete failed[lineKey];
        try {
            const words = await requestLine(fetchImpl, credentials, {
                text,
                translation,
                kanaHint: rubyOf(line),
            }, onUsage, grade);
            result[lineKey] = words;
            // 这行成功了，清掉它之前的失败标记。
            delete failed[lineKey];
            // 逐行回调：整首歌要几十次请求，等全部完成再上屏会让用户
            // 长时间看着降级画面。每拿到一行就通知渲染层一次。
            if (typeof onLine === 'function') {
                try {
                    onLine(lineKey, words);
                } catch {
                    // 回调出错不影响继续请求。
                }
            }
        } catch {
            // 单行失败：不写进结果，这行走降级；记进负缓存（带服务商+模型），短期内不再重试。
            failed[lineKey] = { at: now, id: identity };
        }
    }

    // 清掉失效的失败标记（过期或换了服务），避免负缓存无限增长、也不挡新服务。
    for (const [key, entry] of Object.entries(failed)) {
        if (isFailureStale(entry, now, identity)) delete failed[key];
    }
    if (Object.keys(result).length > 0 || Object.keys(failed).length > 0) {
        writeCache(cacheKey, { lines: result, failed, at: Date.now() });
    }
    return result;
}

/**
 * 直接读出缓存里的注解表（缓存命中时用它填充，不必重新请求）。
 * @param {string} granularity 分词粒度档位
 * @returns {Record<string, { kana: string, romaji: string, cn: string }[]> | null}
 */
export function readCachedTable(song, lines, granularity = 'medium') {
    const cached = readCache(songCacheKey(song, lines, granularity));
    return cached && cached.lines ? cached.lines : null;
}

/**
 * 缓存里的注解是否能直接当最终结果用。
 *
 * 有失败行（负缓存）时返回 false：调用方必须走 annotateSong，
 * 它会在 TTL 内跳过失败行、TTL 过期后只重试失败行。若直接拿
 * `cached.lines`（空对象也是 truthy）短路，负缓存重试在应用主路径
 * 就永远跑不到。
 * @param {string} identity 当前服务商+模型身份；换服务后旧失败记录视为失效，需要重试。
 * @param {string} granularity 分词粒度档位
 * @returns {boolean}
 */
export function isCacheUsable(song, lines, identity = 'deepseek-chat', granularity = 'medium') {
    const cached = readCache(songCacheKey(song, lines, granularity));
    if (!cached || !cached.lines) return false;
    if (Object.keys(cached.lines).length === 0) return false;
    const failed = cached.failed ?? {};
    const now = Date.now();
    return !Object.values(failed).some((entry) => isFailureStale(entry, now, identity));
}
