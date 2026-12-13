// kotonoha/demo.mjs
// 内置示例歌词与手写注解。歌词取自宿主自己的分词语料库
// (test/unit/lyrics/icuFolia/corpus.ts 的 ja/bunsetsu 组)，该文件注明这些句子
// 是为测试编写、并非引用真实歌曲，因此没有版权问题。
// 注解（振り仮名 / 罗马音 / 中文）手写，供没有 API key、没有网络或导出窗口里
// 验证渲染，不依赖 DeepSeek。

/**
 * 一行示例歌词。`words` 与 corpus 的 expected 分词完全一致，
 * 每个词带自己的假名、罗马音与中文片段。
 * @typedef {{ jp: string, kana: string, romaji: string, cn: string, order?: number }} DemoWord
 * @typedef {{ start: number, end: number, words: DemoWord[] }} DemoLine
 */

/** 每行占 8 秒，词时间按字符数在行内按比例摊开。 @type {DemoLine[]} */
export const DEMO_LINES = [
    {
        start: 0,
        end: 8,
        words: [
            { jp: '君の', kana: 'きみの', romaji: 'kimi no', cn: '你的', order: 2 },
            { jp: '声が', kana: 'こえが', romaji: 'koe ga', cn: '声音', order: 3 },
            // 日语动词在句末，中文提到前面：这条连线会跨过去。
            { jp: '聞こえる', kana: 'きこえる', romaji: 'kikoeru', cn: '听得见', order: 1 },
        ],
    },
    {
        start: 8,
        end: 16,
        words: [
            { jp: '僕らは', kana: 'ぼくらは', romaji: 'bokura wa', cn: '我们', order: 1 },
            { jp: '今夜も', kana: 'こんやも', romaji: "kon'ya mo", cn: '今夜也', order: 2 },
            { jp: '眠れない', kana: 'ねむれない', romaji: 'nemurenai', cn: '睡不着', order: 3 },
        ],
    },
    {
        start: 16,
        end: 24,
        words: [
            // 日语「帰る」在句末，中文「回去」在最前；「取りに」＝去取。
            { jp: '忘れた', kana: 'わすれた', romaji: 'wasureta', cn: '忘掉的', order: 3 },
            { jp: '物を', kana: 'ものを', romaji: 'mono o', cn: '东西', order: 4 },
            { jp: '取りに', kana: 'とりに', romaji: 'torini', cn: '取', order: 2 },
            { jp: '帰る', kana: 'かえる', romaji: 'kaeru', cn: '回去', order: 1 },
        ],
    },
    {
        start: 24,
        end: 32,
        words: [
            { jp: '明日へ', kana: 'あしたへ', romaji: 'ashita e', cn: '向着明天', order: 1 },
            { jp: '走り出せ', kana: 'はしりだせ', romaji: 'hashiridase', cn: '奔跑起来', order: 2 },
        ],
    },
    {
        start: 32,
        end: 40,
        words: [
            { jp: '夢ならば', kana: 'ゆめならば', romaji: 'yume naraba', cn: '如果是梦', order: 1 },
            { jp: 'どれほど', kana: 'どれほど', romaji: 'dorehodo', cn: '该多', order: 2 },
            { jp: 'よかった', kana: 'よかった', romaji: 'yokatta', cn: '好', order: 3 },
        ],
    },
];

/**
 * 按行内字符数把 `[start, end]` 摊给每个词。
 * @param {DemoLine} line
 * @returns {{ jp: string, kana: string, romaji: string, cn: string, start: number, end: number }[]}
 */
export function demoWordsOf(line) {
    const total = line.words.reduce((sum, word) => sum + Array.from(word.jp).length, 0) || 1;
    const span = Math.max(0.001, line.end - line.start);
    let cursor = 0;
    return line.words.map((word) => {
        const length = Array.from(word.jp).length;
        const start = line.start + (span * cursor) / total;
        cursor += length;
        const end = line.start + (span * cursor) / total;
        return { ...word, start, end };
    });
}

/**
 * 把示例数据包成和宿主 `FoliumLine` 同形的行，供无歌词时（预览、纯音乐）
 * 也能看到效果。`words[].text` 用日文原文；这里不生成 `syllables`——
 * 示例的振り仮名由 `demoAnnotationAt` 按词给出，不依赖宿主的 ruby 字段。
 * @returns {any[]}
 */
export function demoAsLines() {
    return DEMO_LINES.map((line, index) => ({
        words: demoWordsOf(line).map((word) => ({
            text: word.jp,
            startTime: word.start,
            endTime: word.end,
        })),
        startTime: line.start,
        endTime: line.end,
        fullText: line.words.map((word) => word.jp).join(''),
        renderHints: {
            rawDuration: line.end - line.start,
            timingClass: 'normal',
            renderEndTime: line.end,
            lineTransitionMode: 'normal',
            wordRevealMode: 'normal',
        },
        translation: line.words.map((word) => word.cn).join(''),
        romanization: line.words.map((word) => word.romaji).join(' '),
        id: `kotonoha-demo-${index}`,
    }));
}

/**
 * 某行的逐词注解（demo 手写数据），供 stage 直接用。
 * @param {number} index
 * @returns {{ kana: string, romaji: string, cn: string }[] | null}
 */
export function demoAnnotationAt(index) {
    const line = DEMO_LINES[index];
    if (!line) return null;
    return demoWordsOf(line).map((word) => ({ kana: word.kana, romaji: word.romaji, cn: word.cn, order: word.order }));
}
