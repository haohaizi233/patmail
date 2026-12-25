import type { HagueRow } from './workflow'
import { confirmDialog } from '../app/dialog'
import { draftWarnings } from './draft-contract'

export function draftReviewNotes(row:HagueRow,error?:string):string[] {
  const currentErrors=[
    ...(row.draft?.status==='uncertain'&&row.draft.stage?[`当前卡住步骤：${row.draft.stage}`]:[]),
    ...(row.draft?.error?[`当前异常：${row.draft.error}`]:[]),
    ...(error?[error]:[]),
  ]
  const historyNotes=[
    ...draftWarnings(row.filing?.draftCorrections),
    ...draftWarnings(row.decision?.warnings),
    ...draftWarnings(row.draft?.warnings).map(note=>currentErrors.length?`历史提示：${note}`:note),
  ]
  return [...new Set([...currentErrors,...historyNotes])].map(note=>`${row.folder.caseVolume}：${note}`)
}

/** Use the workspace dialog for completion and review notes; Vue renders all content as text. */
export function showDraftCompletion(message:string,notes:string[]):Promise<boolean> {
  return confirmDialog({
    title: '草稿处理完成',
    message,
    confirmLabel: '我知道了',
    cancelLabel: '',
    ...(notes.length ? { table: { headers: ['递交前请核对'], rows: [...new Set(notes)].map(note => [note]) } } : {})
  })
}
