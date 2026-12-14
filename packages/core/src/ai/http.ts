import type { AiBackend } from './index';

// Non-Anthropic providers the developer may bring a key for. Model names are settings (cha.ai.model).
export const DEFAULT_GOOGLE_MODEL = 'gemini-2.5-pro';
export const DEFAULT_NVIDIA_MODEL = 'google/gemma-3-27b-it';

async function post(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([AbortSignal.timeout(300_000), signal]) : AbortSignal.timeout(300_000) });
  if (r.status === 401 || r.status === 403) throw new Error('The API key was rejected.');
  if (!r.ok) throw new Error(`AI provider error ${r.status}.`);
  return r.json();
}

export function googleBackend(o: { apiKey: string; model?: string }): AiBackend {
  const model = o.model ?? DEFAULT_GOOGLE_MODEL;
  return {
    name: `google:${model}`,
    async ask(system, user, signal) {
      const j = await post(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': o.apiKey },
        { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }] }, signal);
      return (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
    },
  };
}

export function nvidiaBackend(o: { apiKey: string; model?: string }): AiBackend {
  const model = o.model ?? DEFAULT_NVIDIA_MODEL;
  return {
    name: `nvidia:${model}`,
    async ask(system, user, signal) {
      const j = await post('https://integrate.api.nvidia.com/v1/chat/completions', { authorization: `Bearer ${o.apiKey}` },
        { model, max_tokens: 8000, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }, signal);
      return j.choices?.[0]?.message?.content ?? '';
    },
  };
}
