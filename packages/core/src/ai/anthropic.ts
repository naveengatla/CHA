import Anthropic from '@anthropic-ai/sdk';
import type { AiBackend } from './index';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

/** Anthropic backend: developer's own API key, stored by the extension in VS Code SecretStorage. */
export function anthropicBackend(o: { apiKey: string; model?: string; client?: Anthropic }): AiBackend {
  const client = o.client ?? new Anthropic({ apiKey: o.apiKey });
  const model = o.model ?? DEFAULT_ANTHROPIC_MODEL;
  return {
    name: `anthropic:${model}`,
    async ask(system, user, signal) {
      try {
        const r = await client.beta.messages.create({
          model, max_tokens: 16000, system,
          output_config: { effort: 'medium' },
          betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',   // on a safety decline, the API retries on a fallback model
          messages: [{ role: 'user', content: user }],
        }, { signal });
        if (r.stop_reason === 'refusal') throw new Error('The model declined this request.');
        return r.content.map(b => (b.type === 'text' ? b.text : '')).join('');
      } catch (e) {
        if (e instanceof Anthropic.AuthenticationError) throw new Error('The Anthropic API key was rejected. Set a new one with "CHA: Set AI API key".');
        if (e instanceof Anthropic.RateLimitError) throw new Error('Anthropic rate limit reached; try again shortly.');
        if (e instanceof Anthropic.APIError) throw new Error(`Anthropic API error ${e.status}.`);
        throw e;
      }
    },
  };
}
