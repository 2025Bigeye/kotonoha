// kotonoha/cost.mjs
// AI 调用的 token 与费用统计。DeepSeek 兼容 OpenAI 的 usage 字段，
// 输入里被缓存命中的部分按较低单价估算（与 AI 导演 Plus 同一口径）。
//
// 只做统计，不碰渲染：annotateSong 每次请求后把 usage 交给 here，
// client 在只读诊断行显示本首/累计。累计写 localStorage，跨重启保留。

const COST_KEY = 'kotonoha:cost:v1';
/** 命中缓存的输入 token 按普通输入的这个比例计价（DeepSeek 缓存折扣的保守估计）。 */
const CACHED_PRICE_RATIO = 0.1;

/**
 * 从一次 chat completion 响应里取 token 用量。
 * 兼容 OpenAI 标准字段与 DeepSeek 的 prompt_cache_hit_tokens。
 * @returns {{ input: number, output: number, cached: number, reasoning: number }}
 */
export function usageOf(body) {
    const usage = body?.usage ?? {};
    const positive = (value) => Math.max(0, Number(value) || 0);
    return {
        input: positive(usage.prompt_tokens),
        output: positive(usage.completion_tokens),
        // 两套字段可能同时存在且一套为 0：取较大值，避免 0 遮蔽真实缓存数。
        cached: Math.max(
            positive(usage.prompt_cache_hit_tokens),
            positive(usage.prompt_tokens_details?.cached_tokens),
        ),
        reasoning: positive(usage.completion_tokens_details?.reasoning_tokens),
    };
}

/** 空计数。 */
export function emptyUsage() {
    return { calls: 0, input: 0, output: 0, cached: 0 };
}

/** 把一次 usage 累加进目标（原地修改）。 */
export function addUsage(target, usage) {
    if (!target || !usage) return target;
    target.calls += 1;
    target.input += usage.input || 0;
    target.output += usage.output || 0;
    target.cached += usage.cached || 0;
    return target;
}

/**
 * 估算费用。缓存命中的输入 token 按 CACHED_PRICE_RATIO 计价。
 * @param {{ input: number, output: number, cached: number }} usage
 * @param {{ priceIn: number, priceOut: number }} prices 每百万 token 单价
 */
export function costOf(usage, prices) {
    if (!usage) return 0;
    const priceIn = Number(prices?.priceIn) || 0;
    const priceOut = Number(prices?.priceOut) || 0;
    // 下限防护：异常响应或历史坏数据里的负 token 不能把费用抵成负的。
    const input = Math.max(0, Number(usage.input) || 0);
    const output = Math.max(0, Number(usage.output) || 0);
    const cached = Math.min(input, Math.max(0, Number(usage.cached) || 0));
    const fresh = input - cached;
    return (fresh * priceIn + cached * priceIn * CACHED_PRICE_RATIO + output * priceOut) / 1e6;
}

/** 读累计用量（localStorage）。坏数据当空。 */
export function readTotal() {
    try {
        const raw = window.localStorage.getItem(COST_KEY);
        if (!raw) return emptyUsage();
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return emptyUsage();
        return {
            calls: Number(parsed.calls) || 0,
            input: Number(parsed.input) || 0,
            output: Number(parsed.output) || 0,
            cached: Number(parsed.cached) || 0,
        };
    } catch {
        return emptyUsage();
    }
}

/** 写累计用量。写不进去（隐私模式/配额）不影响统计展示。 */
export function writeTotal(total) {
    try {
        window.localStorage.setItem(COST_KEY, JSON.stringify(total));
    } catch {
        // 忽略。
    }
}

/** 面板文案：本首/累计的 token 与估算费用。 */
export function formatUsage(current, total, prices) {
    const line = (label, usage) => {
        const cost = costOf(usage, prices);
        const money = prices.priceIn || prices.priceOut
            ? ` · 约 ¥${cost.toFixed(4)}`
            : '';
        return `${label} 输入 ${usage.input}（缓存 ${usage.cached}）/ 输出 ${usage.output}${money}`;
    };
    return `${line('本首', current)} ｜ ${line('累计', total)}`;
}
