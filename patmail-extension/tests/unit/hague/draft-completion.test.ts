import { expect,it } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { draftReviewNotes, showDraftCompletion } from '../../../src/hague/draft-completion'
import type { HagueRow } from '../../../src/hague/workflow'
import { closeDialog, dialogState } from '../../../src/app/dialog'
import AppDialog from '../../../src/app/components/AppDialog.vue'

it('orders current stuck step and error before historical recovery warnings',()=>{
 const row:HagueRow={
  folder:{path:'PO1HAGUE',caseVolume:'PO1HAGUE',documents:[],images:[],issues:[]},
  state:'review',
  error:'',
  confirmed:true,
  draft:{
   tabId:1,next:24,total:53,status:'uncertain',
   stage:'第 25 步“设计 2”待核对：原站设计数量与预期不符',
   error:'海牙请求超时，业务结果待核对。',
   warnings:['步骤“保存设计 1”已自动核对原站回执并确认完成。'],
  },
 }
 const notes=draftReviewNotes(row)
 expect(notes[0]).toContain('当前卡住步骤：第 25 步“设计 2”')
 expect(notes[1]).toContain('当前异常：海牙请求超时')
 expect(notes[2]).toContain('历史提示：步骤“保存设计 1”')
})

it('uses the shared dialog, replaces the previous popup and renders review notes as text',async()=>{
 const root=document.createElement('div'),app=createApp({render:()=>h(AppDialog)})
 document.body.append(root);app.mount(root)
 try {
  const first=showDraftCompletion('成功 1',[])
  expect(dialogState().open).toBe(true)
  const second=showDraftCompletion('成功 2',['邮编留空','邮编留空','<img src=x onerror=alert(1)>'])
  await expect(first).resolves.toBe(false)
  await nextTick()
  const dialog=root.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('草稿处理完成')
  expect(dialog.textContent).toContain('成功 2')
  expect(dialog.querySelectorAll('tbody tr')).toHaveLength(2)
  expect(dialog.textContent).toContain('<img src=x onerror=alert(1)>')
  expect(dialog.querySelector('img')).toBeNull()
  ;[...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='我知道了')!.click()
  await expect(second).resolves.toBe(true)
  expect(dialogState().open).toBe(false)
 } finally {closeDialog(false);app.unmount();root.remove();document.querySelectorAll('#hague-draft-completion').forEach(node=>node.remove())}
})
