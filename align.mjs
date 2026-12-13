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
    const text = line.fullText ?? '';
    if (!text) return [];

    // 显示粒度优先用宿主的文节分词（ICU），它通常给的是**词**；
    // 而 `line.words` 常常是逐字/逐音拍（实测「鯨が鳴くような耳鳴りが」被切成
    // 鯨/が/鳴/く/よ/う/な/耳/鳴/り/が 共 11 个单字，而 segmentWords 给的是
    // 鯨が / 鳴くような / 耳鳴りが 三个词）。以前优先取 words，等于主动丢掉
    // 了好句子，中文也只能跟着被拆碎。
    //
    // 但 segmentWords 也不保证是词：实测另一个音源对「飲み込んでいた」同样
    // 返回 7 个单字。所以这里只把它当作**候选**，最终粒度由调用方
    // （AI 注解里的 ja 词表）决定；本函数是拿不到注解时的兜底。
    /** @type {string[]} */
    let segments = [];
    try {
        segments = segmentWords({ fullText: text, wordSegments: line.wordSegments })
            .filter((part) => part.isWordLike)
            .map((part) => part.segment);
    } catch {
        segments = [];
    }

    if (segments.length === 0) {
        if (words.length > 1) {
            return words.map((word) => ({
                text: word.text,
                start: word.startTime,
                end: word.endTime,
            }));
        }
        const only = words[0];
        return distributeByChars(
            [text],
            only ? only.startTime : line.startTime,
            only ? only.endTime : line.endTime,
        );
    }

    return timingForSegments(segments, line);
}

/**
 * 给一组**自定义**分词结果配时间。
 *
 * 时间戳只能来自 `line.words`。分词边界与 words 边界一般不重合，
 * 所以把 words 拼成一条"字符偏移 → 时间"的时间轴，再对每个片段的
 * 起止字符偏移线性插值。
 *
 * 这样粒度就与宿主无关了：AI 可以按自己的词切，时间依然贴合。
 * @param {string[]} segments
 * @param {any} line
 * @returns {{ text: string, start: number, end: number }[]}
 */
export function timingForSegments(segments, line) {
    const words = Array.isArray(line?.words) ? line.words : [];
    const marks = [];
    let offset = 0;
    for (const word of words) {
        const wordText = String(word.text ?? '');
        const from = offset;
        offset += wordText.length;
        marks.push({
            from,
            to: offset,
            start: Number(word.startTime) || 0,
            end: Number(word.endTime) || 0,
        });
    }
    const firstMark = marks[0];
    const lastMark = marks[marks.length - 1];
    const fallbackStart = firstMark ? firstMark.start : (Number(line?.startTime) || 0);
    const fallbackEnd = lastMark ? lastMark.end : (Number(line?.endTime) || 0);

    /** 某个字符偏移处的时间；落在哪个 word 里就在那个 word 内线性插值。 */
    const timeAt = (target) => {
        if (marks.length === 0) return null;
        for (const mark of marks) {
            if (target >= mark.from && target <= mark.to) {
                const span = Math.max(1e-6, mark.to - mark.from);
                return mark.start + (mark.end - mark.start) * ((target - mark.from) / span);
            }
        }
        return null;
    };

    let cursor = 0;
    return segments.map((segment) => {
        const text = String(segment);
        const from = cursor;
        cursor += text.length;
        const start = timeAt(from);
        const end = timeAt(cursor);
        return {
            text,
            start: start ?? fallbackStart,
            end: end ?? fallbackEnd,
        };
    });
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
 * @param {any} annotation 注解。两种形态都接受：
 *        - 新版 `{ ja: [{kana, romaji}], zh: [{text, ja: [索引]}] }`：**中文是主序**，
 *          每个中文词组自己声明覆盖哪些日文词，不再需要 order 数字。
 *          真实环境踩到过：让模型给 order 数字时它会把「耳鸣声」标成 1、
 *          「鲸」标成 2，整句中文顺序直接反了；改成由模型直接排中文词序后不再出错。
 *        - 旧版逐词数组（内置示例仍在用）：每项带 `cn` 与 `order`。
 * @returns {{ units: Unit[], cnGroups: { text: string, unitIndexes: number[] }[] }}
 *          units 按日文语序；cnGroups 已按中文语序排好。
 */
export function buildUnits(line, helpers, annotation) {
    /** 新格式的日文词表：{ ja: [{text, kana, romaji}], zh: [{text, ja: [索引]}] }。 */
    const jaWords = Array.isArray(annotation?.ja) ? annotation.ja : null;
    /** 旧格式（逐词数组，可能包在 { words } 里）：每项带 cn 与 order。 */
    const legacy = Array.isArray(annotation)
        ? annotation
        : Array.isArray(annotation?.words)
            ? annotation.words
            : null;

    // 模型给了日文词表（每项带 text）就用**它**决定粒度，时间由字符偏移插值。
    // 这一点很关键：宿主的切分粒度不稳定——同一份代码，有的音源给文节，
    // 有的（实测「飲み込んでいた」）给 7 个单字。交给模型后与宿主无关。
    const modelTexts =
        jaWords && jaWords.length > 0 && jaWords.every((word) => typeof word?.text === 'string' && word.text)
            ? jaWords.map((word) => word.text)
            : null;

    const tokens = modelTexts ? timingForSegments(modelTexts, line) : splitWords(line, helpers.segmentWords);
    if (tokens.length === 0) return { units: [], cnGroups: [] };

    const rubies = rubyTokensOf(line);
    // 宿主 ruby 是按 host word 索引的。只有 token 与 host word 一一对应时
    // （即走的是 line.words 分支）才能按下标取，否则会把整行读音贴到第一个词上。
    const wordCount = Array.isArray(line.words) ? line.words.length : 0;
    const rubyAligned = wordCount > 1 && wordCount === tokens.length;

    // 注意：用于"定粒度"的 modelTexts 只是字符串数组，不能拿来当注解对象读
    // `.kana/.romaji`（之前就错在这里，结果全场罗马音为空、整行掉进降级）。
    // 这里始终指向真正的注解对象数组。
    const annotated = jaWords ?? legacy;
    const annotationFits = Boolean(annotated) && annotated.length === tokens.length;

    const units = tokens.map((token, index) => {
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
                // cn 由下面的分组统一回填（同一个中文片段可能覆盖多个日文词）。
                cn: '',
                order: index + 1,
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

    /**
     * 中文词组，已按中文语序排好。
     * 新格式直接取 `zh`；旧格式按 order 归并。
     * @type {{ text: string, unitIndexes: number[] }[]}
     */
    const cnGroups = [];
    if (annotationFits && Array.isArray(annotation?.zh)) {
        for (const group of annotation.zh) {
            const text = String(group?.text ?? '').trim();
            if (!text) continue;
            const indexes = Array.isArray(group?.ja) ? group.ja : [];
            const valid = indexes
                .map((value) => Number(value))
                .filter((value) => Number.isInteger(value) && value >= 0 && value < units.length);
            if (valid.length === 0) continue;
            cnGroups.push({ text, unitIndexes: valid });
        }
    } else if (annotationFits && legacy) {
        const byOrder = new Map();
        units.forEach((unit, index) => {
            const word = legacy[index];
            const text = String(word?.cn ?? '').trim();
            if (!text) return;
            const order = parseOrder(word.order, index);
            const existing = byOrder.get(order);
            if (existing) {
                existing.unitIndexes.push(index);
                if (!existing.text.includes(text)) existing.text += text;
            } else {
                byOrder.set(order, { text, unitIndexes: [index] });
            }
        });
        for (const order of [...byOrder.keys()].sort((a, b) => a - b)) {
            cnGroups.push(byOrder.get(order));
        }
    }

    // 把中文片段回填到它覆盖的第一个词上：hasAnnotations 的覆盖率判断要用。
    for (const group of cnGroups) {
        const first = units[group.unitIndexes[0]];
        if (first) first.cn = group.text;
    }

    return { units, cnGroups };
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
/**
 * 本行是否需要注音（决定 hasAnnotations 的判定分支）。
 * 韩文/拉丁语种（两行显示，romaji 全空）只看中文覆盖；日文语种沿用
 * 「80% 词有 romaji」的旧判据——它防的是注解表错行/错词。
 * @param {Unit[]} units
 */
function wantsPhonetics(units) {
    // 混排也可能有假名；用第一个可读词判断：含假名或汉字 → 日文路线。
    const readable = units.find((unit) => READABLE.test(unit.jp ?? ''));
    return readable ? !/^[A-Za-z\p{Script=Hangul}\s]+$/u.test(readable.jp ?? '') : true;
}

export function hasAnnotations(units, translation) {
    if (units.length === 0) return false;
    if (wantsPhonetics(units)) {
        const needRomaji = units.filter(
            (unit) => READABLE.test(unit.jp ?? '') && !ROMAJI_LESS.test((unit.jp ?? '').trim()),
        );
        if (needRomaji.length === 0) return false;
        const withRomaji = needRomaji.filter((unit) => unit.romaji).length;
        // 允许个别遗漏，但不接受大面积缺失——那说明注解根本不是这行词的。
        if (withRomaji < Math.ceil(needRomaji.length * 0.8)) return false;
    }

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
