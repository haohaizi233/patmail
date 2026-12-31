export interface PreviewServerHandle {
  url: string
  host: string
  port: number
  close(): Promise<void>
}

export function startPreviewServer(options?: {
  layoutDir: string
  host?: string
  port?: number
}): Promise<PreviewServerHandle>
