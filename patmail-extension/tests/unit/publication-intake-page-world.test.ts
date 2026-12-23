import { afterEach, describe, expect, it, vi } from 'vitest'
import { PUBLICATION_INTAKE_CHANNEL, type PublicationAnalyzeLlmReply } from '../../src/shared/publication-intake-channel'
import { LlmError } from '../../src/agent/llm'

const chatCompletionMultimodalMock = vi.fn()
const loadAgentConfigMock = vi.fn()
const getBuiltInVisionConfigMock = vi.fn()

vi.mock('../../src/agent/llm', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/agent/llm')>()
  return {
    ...actual,
    chatCompletionMultimodal: (...args: unknown[]): unknown => chatCompletionMultimodalMock(...args),
  }
})

vi.mock('../../src/agent/config', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/agent/config')>()
  return {
    ...actual,
    loadAgentConfig: (...args: unknown[]): unknown => loadAgentConfigMock(...args),
    getBuiltInVisionConfig: (...args: unknown[]): unknown => getBuiltInVisionConfigMock(...args),
  }
})

import {
  createPublicationIntakeHandler,
  runReadCurrentExmailPageWorld,
  runReadExmailDetailPageWorld,
  runScanExmailListPageWorld,
} from '../../src/background/publication-intake-page-world'

const SAMPLE_READMAIL_HTML = `
  <html><body>
    <div id="mailinfo">
      <span id="subject">回复: IDS1: U.S. Utility Application 19/727,305</span>
      <span class="addrtitle">发件人：</span>
      <span><span t="1" e="docket@westbridgeip.com" n="Docket-WB"><b>Docket-WB</b></span></span>
      <div id="time">2026年11月30日 13:53</div>
    </div>
    <div id="contentDiv">Dear Colleagues, attached is the Notice of Publication.</div>
    <div class="att_bt">
      <div class="name_big">
        <span>19727941&nbsp;20261023&nbsp;NTC.PUB23233877.pdf</span><span class="graytext">&nbsp;(55.24K)</span>
        <div class="down_big">
          <a class="js_download_link" href="/cgi-bin/download?mailid=m1&filename=19727941+20261023+NTC.PUB23233877.pdf&sid=test">下载</a>
          <a>打开</a>
          <a>预览</a>
        </div>
      </div>
    </div>
    <div class="att_bt">
      <div class="name_big">US20260332956A1.pdf (2.29M)下载 打开 预览
        <a class="js_download_link" href="/cgi-bin/download?mailid=m1&filename=US20260332956A1.pdf&sid=test">下载</a>
      </div>
    </div>
  </body></html>
`

function mockFetchHtml(html: string) {
  const bytes = new TextEncoder().encode(html)
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html; charset=utf-8' },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }))
}

describe('publication-intake page-world DOM extraction', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    chatCompletionMultimodalMock.mockReset()
    loadAgentConfigMock.mockReset()
    getBuiltInVisionConfigMock.mockReset()
  })

  it('extracts sender from span[t="1"][e] and cleans attachment names in readmail detail', async () => {
    vi.stubGlobal('location', new URL('https://exmail.qq.com/cgi-bin/frame_html?sid=test-sid'))
    vi.stubGlobal('fetch', mockFetchHtml(SAMPLE_READMAIL_HTML))

    const res = await runReadExmailDetailPageWorld('m1')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.mail.sender).toBe('Docket-WB <docket@westbridgeip.com>')
    expect(res.mail.senderDomain).toBe('westbridgeip.com')
    expect(res.mail.attachments).toHaveLength(2)
    expect(res.mail.attachments[0]?.name).toBe('19727941 20261023 NTC.PUB23233877.pdf')
    expect(res.mail.attachments[0]?.sizeText).toBe('55.24K')
    expect(res.mail.attachments[1]?.name).toBe('US20260332956A1.pdf')
    expect(res.mail.attachments[1]?.sizeText).toBe('2.29M')
  })

  it('extracts sender and clean attachment names from current mainFrame readmail', () => {
    const parsedDoc = new DOMParser().parseFromString(SAMPLE_READMAIL_HTML, 'text/html')
    const fakeDoc = {
      title: 'readmail',
      location: new URL('https://exmail.qq.com/cgi-bin/readmail?mailid=cur1&sid=test-sid'),
      querySelector: parsedDoc.querySelector.bind(parsedDoc),
      querySelectorAll: parsedDoc.querySelectorAll.bind(parsedDoc),
    }
    const origGetById = document.getElementById.bind(document)
    vi.spyOn(document, 'getElementById').mockImplementation(id => {
      if (id === 'mainFrame') return { contentDocument: fakeDoc } as unknown as HTMLElement
      return origGetById(id)
    })

    const res = runReadCurrentExmailPageWorld()
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.mail.sender).toBe('Docket-WB <docket@westbridgeip.com>')
    expect(res.mail.senderDomain).toBe('westbridgeip.com')
    expect(res.mail.attachments[0]?.name).toBe('19727941 20261023 NTC.PUB23233877.pdf')
    expect(res.mail.attachments[1]?.name).toBe('US20260332956A1.pdf')
  })

  it('strips preview snippet b.no when falling back to td.gt in mail_list', async () => {
    vi.stubGlobal('location', new URL('https://exmail.qq.com/cgi-bin/frame_html?sid=test-sid'))
    const nowSec = Math.floor(Date.now() / 1000)
    const listHtml = `
      <table><tbody>
        <tr>
          <td><input type="checkbox" name="mailid" value="m100" fa="docket@westbridgeip.com" totime="${nowSec}"></td>
          <td class="ci"><div class="cij Ju"></div></td>
          <td class="gt"><u>Notice of Publication - P-26HC1951US</u><b class="no"> - old preview text mentioning Invoice</b></td>
        </tr>
      </tbody></table>
    `
    vi.stubGlobal('fetch', mockFetchHtml(listHtml))

    const res = await runScanExmailListPageWorld('1', 30, '', 1, ['centips.com'], [])
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.rows).toHaveLength(1)
    expect(res.rows[0]?.subject).toBe('Notice of Publication - P-26HC1951US')
    expect(res.rows[0]?.hasAttachment).toBe(true)
  })

  it('retries vision LLM call with boosted tokens on truncated JSON and removes responseFormat on HTTP 400', async () => {
    getBuiltInVisionConfigMock.mockReturnValue({
      baseUrl: 'https://api.xiaomimimo.com/v1',
      approvedEndpoint: 'https://api.xiaomimimo.com/v1',
      apiKey: 'sk-test',
      model: 'mimo-v2.6-pro',
      maxTokens: 4096,
      thinking: false,
    })

    const handler = createPublicationIntakeHandler({
      extensionId: 'ext-id',
      queryTabs: async () => [],
      getTab: async id => ({ id, url: 'https://exmail.qq.com/cgi-bin/frame_html' }),
      executeScript: async () => [],
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender

    chatCompletionMultimodalMock
      .mockRejectedValueOnce(new LlmError('HTTP_ERROR', 'bad format', 400))
      .mockResolvedValueOnce({
        choices: [{ content: '{"isPublication": true, "publicationNo":', reasoning: '', finishReason: 'length', toolCalls: [] }],
        usage: null,
        raw: { model: 'mimo-v2.6-pro' },
      })
      .mockResolvedValueOnce({
        choices: [{
          content: '{"isPublication":true,"country":"US","docKind":"publication_notice","publicationNo":"US-2026-0332956-A1","publicationDate":"2026-10-22","confidence":0.99,"reason":"ok"}',
          reasoning: '',
          finishReason: 'stop',
          toolCalls: [],
        }],
        usage: null,
        raw: { model: 'mimo-v2.6-pro' },
      })

    const reply = (await handler(
      {
        channel: PUBLICATION_INTAKE_CHANNEL,
        action: 'analyze-publication-with-llm',
        mode: 'vision',
        fileName: 'notice.pdf',
        emailSubject: 'Notice of Publication',
        emailSender: 'a@ipfirm.com',
        topReplyText: 'Attached.',
        imageDataUrl: 'data:image/png;base64,abc',
      },
      sender
    )) as PublicationAnalyzeLlmReply

    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.result.publicationNo).toBe('US-2026-0332956-A1')
    expect(chatCompletionMultimodalMock).toHaveBeenCalledTimes(3)
    expect(chatCompletionMultimodalMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ responseFormat: { type: 'json_object' } })
    )
    const secondCallOptions = chatCompletionMultimodalMock.mock.calls[1]?.[1] as { responseFormat?: unknown } | undefined
    expect(secondCallOptions?.responseFormat).toBeUndefined()
    expect(chatCompletionMultimodalMock.mock.calls[2]?.[0]).toEqual(
      expect.objectContaining({ maxTokens: 8192 })
    )
  })
})
