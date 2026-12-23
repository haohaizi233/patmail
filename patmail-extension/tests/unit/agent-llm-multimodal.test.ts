import { describe, expect, it, vi } from 'vitest'
import { AGENT_CONFIG_DEFAULT, getBuiltInVisionConfig } from '../../src/agent/config'
import { chatCompletionMultimodal, modelDialect } from '../../src/agent/llm'

describe('agent llm multimodal image_url support', () => {
  it('serializes text and image_url parts, redacts secrets in text, and preserves data:image URLs', async () => {
    const sampleDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD'
    let capturedBody: { messages?: Array<{ role: string; content: unknown }> } | undefined

    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}'
      capturedBody = JSON.parse(rawBody) as {
        messages?: Array<{ role: string; content: unknown }>
      }
      return new Response(
        JSON.stringify({
          model: 'qwen-vl-test',
          choices: [{ message: { content: '{"isPublication":true}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })

    const outcome = await chatCompletionMultimodal(
      {
        ...AGENT_CONFIG_DEFAULT,
        baseUrl: 'https://vision.example.com/v1',
        approvedEndpoint: 'https://vision.example.com/v1',
        apiKey: 'sk-secret-key-12345',
        model: 'qwen-vl-test',
      },
      {
        messages: [
          { role: 'system', content: 'Return JSON.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Inspect this doc. key=sk-secret-key-12345' },
              { type: 'image_url', image_url: { url: sampleDataUrl, detail: 'high' } },
            ],
          },
        ],
        fetcher: fetcher,
      }
    )

    expect(outcome.choices[0]?.content).toBe('{"isPublication":true}')
    expect(fetcher).toHaveBeenCalledTimes(1)
    const sentMessages = capturedBody?.messages ?? []
    expect(sentMessages[0]).toEqual({ role: 'system', content: 'Return JSON.' })
    expect(sentMessages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this doc. key=[已隐藏]' },
        { type: 'image_url', image_url: { url: sampleDataUrl, detail: 'high' } },
      ],
    })
  })

  it('uses built-in Xiaomi MiMo mimo-v2.6-pro vision config with mimo dialect headers', async () => {
    const visionCfg = getBuiltInVisionConfig()
    expect(visionCfg.baseUrl).toBe('https://api.xiaomimimo.com/v1')
    expect(visionCfg.model).toBe('mimo-v2.6-pro')
    expect(visionCfg.thinking).toBe(false)
    expect(visionCfg.maxTokens).toBe(4096)
    expect(modelDialect(visionCfg)).toBe('mimo')

    let capturedHeaders: Record<string, string> = {}
    let capturedBody: Record<string, unknown> = {}
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      const rawBody = typeof init?.body === 'string' ? init.body : '{}'
      capturedBody = JSON.parse(rawBody) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          model: 'mimo-v2.6-pro',
          choices: [{ message: { content: '{"isPublication":true}' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })

    await chatCompletionMultimodal(
      { ...visionCfg, apiKey: 'sk-mock-mimo-key' },
      {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
        responseFormat: { type: 'json_object' },
        fetcher,
      }
    )

    expect(capturedHeaders['api-key']).toBe('sk-mock-mimo-key')
    expect(capturedBody.thinking).toEqual({ type: 'disabled' })
    expect(capturedBody.max_completion_tokens).toBe(4096)
    expect(capturedBody.response_format).toEqual({ type: 'json_object' })
  })
})
