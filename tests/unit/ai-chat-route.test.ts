import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  rateLimit: vi.fn(),
  create: vi.fn(),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: mocks.rateLimit,
  tooManyRequests: () => new Response('Too many requests', { status: 429 }),
}));
vi.mock('@/lib/ai/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ai/client')>(),
  getOpenAIClient: () => ({ chat: { completions: { create: mocks.create } } }),
}));

import { POST } from '@/app/api/ai/chat/route';

function request() {
  return new Request('http://localhost/api/ai/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Write a rainy-day opening.' }],
      context: {
        title: 'The Rainy Day', activePage: 'PAGE_2',
        pages: [{ label: 'PAGE_2', elementCount: 0, textSnippets: [] }],
      },
    }),
  });
}

beforeEach(() => {
  mocks.auth.mockReset().mockResolvedValue({ user: { id: 'chat-user' } });
  mocks.rateLimit.mockReset().mockResolvedValue({ allowed: true });
  vi.stubEnv('OPENAI_API_KEY', 'test-only');
  mocks.create.mockReset().mockImplementation(async (params: ChatCompletionCreateParamsStreaming) => {
    if (Object.hasOwn(params, 'reasoning_effort')) {
      throw Object.assign(new Error('400 Unrecognized request argument supplied: reasoning_effort'), { status: 400 });
    }
    return (async function* () {
      yield { choices: [{ delta: { content: 'Rain ' } }] };
      yield { choices: [{ delta: { content: 'falls.' } }] };
      yield { choices: [{ delta: {} }] };
    })();
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/ai/chat request compatibility', () => {
  it.each(['gpt-6-sol', 'gpt-4o'])('streams with %s without unsupported reasoning parameters', async (model) => {
    vi.stubEnv('OPENAI_MODEL', model);
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await response.text()).toBe('data: {"token":"Rain "}\n\ndata: {"token":"falls."}\n\ndata: {"done":true}\n\n');
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const params = mocks.create.mock.calls[0][0];
    expect(params).not.toHaveProperty('reasoning_effort');
    expect(params).toMatchObject({
      model, stream: true, max_completion_tokens: 4000,
      messages: [
        { role: 'system', content: expect.any(String) },
        { role: 'user', content: 'Write a rainy-day opening.' },
      ],
    });
  });

  it('still surfaces unrelated provider errors without silently changing models or retrying', async () => {
    const error = Object.assign(new Error('Provider authentication failed'), { status: 401 });
    mocks.create.mockRejectedValueOnce(error);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await POST(request());

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Provider authentication failed' });
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});
