// kotonoha/align.mjs
// 把宿主的一行歌词（FoliumLine）拆成"对齐单元"：每个单元是罗马音 / 振り仮名 /
// 中文三行上的同一个词，连线就按每个单元连。
//
// 时间戳的唯一来源是 `line.words[]`（宿主里只有它带秒级时间）。`wordSegments`
// 是纯字符串、`segmentWords()` 也不带时间，所以 AI 改切分时只能把原词的
// 时间按字符比例摊给新词。

/**
 * @typedef {{ text: string, start: number, end: number, ruby?: string }} Token
 * @typedef {{ start: number, end: number, jp: string, kana: string, romaji: string, cn: string, order: number }} Unit
 */

/**
 * 一行歌词的分词结果：优先用宿主默认分词（icu-folia 对日文按文节切），
 * 退回 `line.words` 的切分，最后退回整行。
 * @param {{ fullText: string, words?: any[], wordSegments?: string[] }} line
 * @param {(line: any) => { segment: string, isWordLike: boolean }[]} segmentWords
 * @returns {{ text: string, start: number, end: number }[]}
 */
export function splitWords(line, segmentWords) {
    const words = Array.isArray(line.words) ? line.words : [];
    if (words.length > 1) {
        return words.map((word) => ({
            text: word.text,
            start: word.startTime,
            end: word.endTime,
        }));
    }

    // 整行只有一个 word（宿主给"没有逐词时间"的行就是这么表示的）：再按分词切开，
    // 按字符数把这一段时间摊给每个片段。
    const only = words[0];
    const start = only ? only.startTime : line.startTime;
    const end = only ? only.endTime : line.endTime;
    const text = line.fullText ?? '';
    if (!text) return [];

    let segments = [];
    try {
        segments = segmentWords({ fullText: text, wordSegments: line.wordSegments })
            .filter((part) => part.isWordLike)
            .map((part) => part.segment);
    } catch {
        segments = [];
    }
    if (segments.length === 0) segments = [text];

    return distributeByChars(segments, start, end);
}

/**
 * 把 `[start, end]` 按每个片段的字符数摊开。
 * @param {string[]} segments
 * @param {number} start
 * @param {number} end
 * @returns {{ text: string, start: number, end: number }[]}
 */
export function distributeByChars(segments, start, end) {
    // 分词片段可能不含空白（例如日文），按非空白字符数摊更准。
    const weights = segments.map((segment) => Array.from(segment.replace(/\s/gu, '')).length || 1);
    const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;
    const span = Math.max(0.001, end - start);

    let cursor = 0;
    return segments.map((segment, index) => {
        const from = start + (span * cursor) / total;
        cursor += weights[index];
        const to = start + (span * cursor) / total;
        return { text: segment, start: from, end: to };
    });
}

/**
 * 收集宿主歌词里自带的注音（`syllables[].ruby`），按词切分位置对上。
 * 宿主歌词若带 ruby，就不必让 AI 重新生成振り仮名。
 * @param {any} line
 * @returns {{ text: string, ruby: string }[]}
 */
export function rubyTokensOf(line) {
    /** @type {{ text: string, ruby: string }[]} */
    const out = [];
    const words = Array.isArray(line.words) ? line.words : [];
    for (const word of words) {
        const syllables = Array.isArray(word.syllables) ? word.syllables : [];
        if (syllables.length === 0) {
            out.push({ text: word.text, ruby: '' });
            continue;
        }
        // 一个 word 的音节（可能带 ruby）拼回这个词的注音。
        const ruby = syllables
            .map((syllable) => {
                const base = syllable.text ?? '';
                const parts = Array.isArray(syllable.ruby) ? syllable.ruby : [];
                if (parts.length === 0) return base;
                return parts.map((part) => part.text).join('');
            })
            .join('');
        out.push({ text: word.text, ruby });
    }
    return out;
}

/**
 * 把分词结果和 AI 注解（或 demo 注解、或降级注解）合成对齐单元。
 *
 * @param {any} line 宿主 FoliumLine
 * @param {{ segmentWords: (line: any) => any[] }} helpers 宿主歌词助手
 * @param {{ words?: { kana: string, romaji: string, cn: string }[] } | { kana: string, romaji: string, cn: string }[] | null} annotation
 *        注解；可以是 `{ words: [...] }`，也可以直接是逐词数组。与分词结果长度不等视为无效。
 * @returns {Unit[]}
 */
export function buildUnits(line, helpers, annotation) {
    const tokens = splitWords(line, helpers.segmentWords);
    if (tokens.length === 0) return [];

    const rubies = rubyTokensOf(line);
    // 宿主 ruby 是按 host word 索引的。只有 token 与 host word 一一对应时
    // （即 splitWords 走了 line.words 分支）才能按下标取，否则会把整行读音贴到第一个词上。
    const wordCount = Array.isArray(line.words) ? line.words.length : 0;
    const rubyAligned = wordCount > 1 && wordCount === tokens.length;
    // 两种形态都接受：{ words: [...] } 或直接是数组。
    const annotated = Array.isArray(annotation)
        ? annotation
        : Array.isArray(annotation?.words)
            ? annotation.words
            : null;
    const annotationFits = Boolean(annotated) && annotated.length === tokens.length;

    return tokens.map((token, index) => {
        const hostRuby = rubyAligned ? rubies[index]?.ruby || '' : '';
        if (annotationFits) {
            const word = annotated[index];
            return {
                start: token.start,
                end: token.end,
                jp: token.text,
                // 宿主 ruby 优先于 AI 生成的假名：它是歌词源自己带的，更可信。
                kana: hostRuby || word.kana || token.text,
                romaji: word.romaji || '',
                cn: word.cn || '',
                // 中文语序号：日语 SOV、中文 SVO，语序不同，中文行要按这个号重排。
                // 只接受正的有限数字；null / '' / 'abc' / 0 都视为缺失并回退日文顺序。
                order: parseOrder(word.order, index),
            };
        }
        // 降级：只有原文与（可能的）宿主注音；罗马音用宿主整行 romanization 另画。
        return {
            start: token.start,
            end: token.end,
            jp: token.text,
            kana: hostRuby || token.text,
            romaji: '',
            cn: '',
            order: index + 1,
        };
    });
}

/**
 * 解析中文语序号。
 *
 * 只认正的有限数字；`null`、空串、非数字字符串、0 和负数都算缺失，
 * 回退到「按日文词的顺序」（index + 1），保证中文行至少按原序显示而不会乱。
 * @param {unknown} value
 * @param {number} index
 * @returns {number}
 */
function parseOrder(value, index) {
    if (typeof value !== 'number' && typeof value !== 'string') return index + 1;
    const text = typeof value === 'string' ? value.trim() : value;
    if (text === '') return index + 1;
    const order = Number(text);
    return Number.isFinite(order) && order > 0 ? order : index + 1;
}

/**
 * 对齐单元里是否真有可用的三行内容。
 *
 * 判定要宽容，否则一整行会因为一个字符被全部丢掉（生产环境真实踩到过）：
 * 促音「っ/ッ」、长音「ー」、中点「・」、标点与空白本身不承载独立读音，
 * 模型按惯例不给它们罗马音；旧实现要求"每个可读词都必须有 romaji"，
 * 结果「きっと」里的「っ」让 17 个词的注解全部作废，整行退回降级。
 *
 * 现行规则：
 * - 只对"真正带读音"的词要求罗马音（排除促音/长音/中点/标点/空白）；
 * - 允许个别词缺罗马音（模型偶尔漏），覆盖到八成即可；
 * - 中文按**字数覆盖率**判断，不能按词数：宿主常把日文按音拍切得很碎，
 *   17 个词里可能只有 6 个带中文，但那 6 段拼起来已经是整句译文
 *   （「一定/已经/什么/都/不用/思考」），按词数算会被误判。
 * @param {Unit[]} units
 * @param {string} [translation] 该行原译文，用来判断中文覆盖率
 */
export function hasAnnotations(units, translation) {
    if (units.length === 0) return false;
    const needRomaji = units.filter(
        (unit) => READABLE.test(unit.jp ?? '') && !ROMAJI_LESS.test((unit.jp ?? '').trim()),
    );
    if (needRomaji.length === 0) return false;
    const withRomaji = needRomaji.filter((unit) => unit.romaji).length;
    // 允许个别遗漏，但不接受大面积缺失——那说明注解根本不是这行词的。
    if (withRomaji < Math.ceil(needRomaji.length * 0.8)) return false;

    const cnText = units.map((unit) => unit.cn || '').join('');
    if (!cnText) return false;
    // 有原译文时按字数覆盖率判断；没有时只要中文片段够两段就算可用。
    const expected = String(translation ?? '').replace(/\s/gu, '');
    if (expected) {
        const got = cnText.replace(/\s/gu, '').length;
        return got >= expected.length * 0.5;
    }
    return units.filter((unit) => unit.cn).length >= 2;
}

/** 含平假名/片假名/汉字/拉丁字母——即"需要读音"的字符。 */
const READABLE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}A-Za-z]/u;

/**
 * 本身不该单独给罗马音的字符：促音、长音、中点、各类标点与空白。
 * 它们并进相邻词里读，模型不给 romaji 是正常的。
 */
const ROMAJI_LESS = /^[\sっッー・、。，．,.!?！？…‥「」『』（）()［］【】~〜～\-–—:：;；'"“”‘’*＊/／\\|｜]+$/u;

/**
 * 单元的进度 0..1：唱到之前为 0，正在唱为 0..1，唱完为 1。
 * @param {Unit} unit
 * @param {number} time
 */
export function unitProgress(unit, time) {
    const span = Math.max(0.001, unit.end - unit.start);
    return Math.min(1, Math.max(0, (time - unit.start) / span));
}
