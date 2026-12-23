import { describe, expect, it, vi } from 'vitest'
import { AGENT_CONFIG_DEFAULT } from '../../src/agent/config'
import { chatCompletionMultimodal } from '../../src/agent/llm'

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
})
