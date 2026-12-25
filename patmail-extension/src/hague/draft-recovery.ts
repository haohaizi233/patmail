import type { DraftCommand,DraftRecovery } from './draft-contract'

export function recoverableDraftCommand(command:DraftCommand):boolean {
  return ['create','applicant','representative','parties','locarno','design','upload','legend','closeDesign','description','creator','priority','publication','signature','summary','print','backToApplication','saveDraft'].includes(command.op)
}

export interface ExpectedDesignSummary {
  index:number
  subclass:string
  product:string
  reproductions:number
}

function normalizeCell(value:string):string {
  return value.trim().replace(/\s+/g,' ')
}

function matchesDesignRow(row:HTMLTableRowElement,expected:ExpectedDesignSummary):boolean {
  if(!Number.isSafeInteger(expected.index)||expected.index<0||!Number.isSafeInteger(expected.reproductions)||expected.reproductions<0)return false
  const values=[...row.cells].map(c=>normalizeCell(c.textContent??''))
  if(values.length<4)return false
  return values[0]===String(expected.index+1)&&values[1]===String(expected.reproductions)&&/^\d+$/.test(values[2])&&Number(values[2])===Number(expected.subclass)&&values[3]===normalizeCell(expected.product)
}

function verifyPrecedingDesigns(rows:HTMLTableRowElement[],count:number,expectedPreceding?:readonly ExpectedDesignSummary[]):boolean {
  if(count===0)return true
  if(!expectedPreceding||expectedPreceding.length!==count)return false
  for(let i=0;i<count;i++){
    const expected=expectedPreceding[i]
    if(!expected||expected.index!==i||!matchesDesignRow(rows[i],expected))return false
  }
  return true
}

/** Design save can succeed before a passive JSF update fails. Read the saved
 * table rather than editor inputs; never re-create an existing design. */
export function inspectDesignRecovery(
  doc:Document,
  command:Extract<DraftCommand,{op:'design'}>,
  reference:string,
  reproductions=0,
  expectedPreceding?:readonly ExpectedDesignSummary[],
):DraftRecovery {
  const table=doc.getElementById('designForm:designsDataTable_data')
  if(!table||!Number.isSafeInteger(command.index)||command.index<0)return{outcome:'unknown',reason:'原站设计列表缺失或设计序号无效，无法确认当前设计是否已创建。'}
  const rows=[...table.querySelectorAll<HTMLTableRowElement>('tr[data-ri]')]
  const receipt={ok:true,reference,page:'application' as const,designs:rows.length}
  if(reproductions===0&&rows.length===command.index){
    if(command.index===0)return{outcome:'retry',receipt}
    if(verifyPrecedingDesigns(rows,command.index,expectedPreceding))return{outcome:'retry',receipt}
    return{outcome:'unknown',reason:`原站当前仅见到 ${rows.length} 项设计，前序设计未能全部核验，未自动重试创建设计 ${command.index+1}。`}
  }
  if(rows.length!==command.index+1)return{outcome:'unknown',reason:`原站设计数量为 ${rows.length}，与预期 ${command.index+1} 不符，请核对原站设计表。`}
  if(!verifyPrecedingDesigns(rows,command.index,expectedPreceding)&&command.index>0&&expectedPreceding!==undefined){
    return{outcome:'unknown',reason:`前序设计记录与当前材料不符，未确认设计 ${command.index+1}。`}
  }
  if(!matchesDesignRow(rows[command.index],{index:command.index,subclass:command.subclass,product:command.product,reproductions})){
    return{outcome:'unknown',reason:`原站设计 ${command.index+1} 的小类、产品名称或图纸数量与材料不符，请核对。`}
  }
  return{outcome:'completed',receipt}
}

export function inspectUploadRecovery(doc:Document,command:Extract<DraftCommand,{op:'upload'}>,reference:string,total?:number):DraftRecovery {
  const body=doc.getElementById('designForm:reproDT_data')
  if(!body||!Number.isSafeInteger(command.count)||command.count<0)return{outcome:'unknown'}
  const rows=[...body.querySelectorAll<HTMLTableRowElement>('tr[data-ri]')],count=total??rows.length
  const matches=rows.filter(r=>r.cells[2]?.textContent?.trim()===command.name)
  const receipt={ok:true,reference,page:'application' as const,reproductions:count}
  if(count===command.count&&rows.length===count&&!matches.length)return{outcome:'retry',receipt}
  return count===command.count+1&&matches.length===1?{outcome:'completed',receipt}:{outcome:'unknown'}
}

/** Read canonical display records, never infer success from an open editor's values. */
export function inspectPriorityRecovery(doc:Document,command:Extract<DraftCommand,{op:'priority'}>,reference:string):DraftRecovery {
  const form=doc.getElementById('PriorityForm')
  if(!form||!form.querySelector('[id="PriorityForm:AddPriority"]'))return{outcome:'unknown'}
  const buttons=[...form.querySelectorAll('button[title="Open/edit"]')]
  const receipt={ok:true,reference,page:'application' as const,priorities:buttons.length}
  if(buttons.length===command.index)return{outcome:'retry',receipt}
  if(buttons.length!==command.index+1)return{outcome:'unknown'}
  const names:Record<string,string>={CN:'China',SG:'Singapore',US:'United States',GB:'United Kingdom',JP:'Japan',KR:'Republic of Korea',EM:'European Union'}
  const country=command.data.country,date=command.data.date.split('-').reverse().join('/')
  const button=buttons[command.index]
  for(let row=button.parentElement;row&&row!==form;row=row.parentElement){
    if(row.querySelectorAll('button[title="Open/edit"]').length!==1)break
    const clone=row.cloneNode(true) as HTMLElement
    for(const node of clone.querySelectorAll('script,style,input,select,textarea'))node.remove()
    const walker=doc.createTreeWalker(clone,4),parts:string[]=[]
    while(walker.nextNode())parts.push(walker.currentNode.textContent??'')
    const text=parts.join(' ')
    const tokens=text.split(/\s+/)
    const countries=new Set([country,...(names[country]?[names[country],`${country} - ${names[country]}`]:[])])
    const countryMatches=[...clone.querySelectorAll('*')].some(e=>!e.children.length&&countries.has((e.textContent??'').trim().replace(/\s+/g,' ')))
    if(tokens.includes(command.data.number)&&tokens.includes(date)&&countryMatches)return{outcome:'completed',receipt}
  }
  return{outcome:'unknown'}
}
