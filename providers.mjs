// kotonoha/providers.mjs
// AI 服务商预设：每个预设给出 OpenAI 兼容的 base URL，模型名始终由用户填
// （模型列表变化太快，不内置）。自定义可填任意兼容端点。
// 与云缓存/费用统计正交：这里只决定「请求发往哪里」。

export const PROVIDERS = {
    deepseek: { label: 'DeepSeek 深度求索', url: 'https://api.deepseek.com' },
    siliconflow: { label: '硅基流动 SiliconFlow', url: 'https://api.siliconflow.cn/v1' },
    zhipu: { label: '智谱 BigModel（GLM）', url: 'https://open.bigmodel.cn/api/paas/v4' },
    dashscope: { label: '阿里云百炼（通义千问）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    moonshot: { label: '月之暗面 Kimi', url: 'https://api.moonshot.cn/v1' },
    openai: { label: 'OpenAI', url: 'https://api.openai.com/v1' },
    custom: { label: '自定义（填下面的接口地址）', url: '' },
};

export const DEFAULT_PROVIDER = 'deepseek';

/** 规范化服务商 id：未知值回落到 DeepSeek，保证旧设置/坏数据也能用。 */
export const normalizeProvider = (value) => (
    Object.prototype.hasOwnProperty.call(PROVIDERS, value) ? value : DEFAULT_PROVIDER
);

/**
 * 把 base URL 拼成 chat/completions 端点。
 * - 裸域名补 /v1/chat/completions
 * - 已带 /v1 等路径的直接接 /chat/completions
 * - 完整 .../chat/completions 不再追加
 * 与 AI 导演 Plus 的 endpointUrl 同一套规则。
 */
export const endpointUrl = (base) => {
    let url = String(base ?? '').trim();
    if (!url) return null;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    const cut = url.search(/[?#]/);
    const query = cut === -1 ? '' : url.slice(cut);
    let path = (cut === -1 ? url : url.slice(0, cut)).replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
    if (/^https?:\/\/[^/]+$/i.test(path)) path += '/v1';
    return `${path}/chat/completions${query}`;
};

/** 由服务商 id 与自定义 base 解析出实际 base URL；空值返回 null。 */
export const baseUrlFor = (provider, customUrl) => {
    const id = normalizeProvider(provider);
    const base = id === 'custom' ? String(customUrl ?? '').trim() : PROVIDERS[id].url;
    return base || null;
};

/**
 * 服务商身份：用于负缓存判定（换服务商/换端点后旧失败记录失效）。
 * 不含 API key（密钥不落盘、不进缓存）。
 */
export const providerIdentity = (provider, customUrl) => {
    const id = normalizeProvider(provider);
    const base = baseUrlFor(id, customUrl) ?? '';
    return `${id}|${base}`;
};
