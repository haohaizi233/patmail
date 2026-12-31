import { describe, expect, it } from 'vitest'
import { EasyRuntime } from '../../src/api/client'
import { extractFinishedAnnualFeeYears, extractEasyNearestAnnualFee, mapEasyCaseOfficialFeeRowToPatentFeeRecord } from '../../src/annuity/easy-source'
import { evaluateEasyVsCnipaCheck, pickNearestAnnualFee } from '../../src/annuity/export'
import { buildIdentityBatch } from '../../src/annuity/identity'
import { runAnnuityVerificationTask } from '../../src/annuity/runner'
import type { AnnuityVerificationTask, AnnuityCaseResult } from '../../src/annuity/store'
import type { PatentFeeRecord } from '../../src/annuity/fee-model'
import { parseCpqueryFeeDetailResponse, parseCpqueryBasicInfo, parseFeeReductionFilingResponse } from '../../src/cnipa/parsers'
import { AdaptiveTokenBucket } from '../../src/cnipa/rate-limiter'
import { isMessage, MessageType } from '../../src/shared/message'

const appNo = '2099100000003'
const observedAt = '2026-12-31T00:00:00.000Z'
const fee = { feeId:'qa-f', ctrlProc:'缴年费', ctrlProcCaseStatus:'缴年费(第3年年费)', feeName:'年费', feeType:'年费', amount:'900', currency:'CNY', payDueDate:'2027-01-15', payDate:'', payStatus:'未缴', feeClass:'O' }
const proc = { procId:'qa-p', ctrlProc:'缴年费', reviewStage:'第3年年费', procStatus:'已放弃', legalDueDate:'2027-01-15', intDueDate:'', finishDate:'2026-12-01' }
const identity = buildIdentityBatch([{rawInput:appNo,source:'manual',sourceRowIndex:1}]).items[0]
const record = (overrides:Partial<PatentFeeRecord> = {}):PatentFeeRecord => ({
 recordId:'qa-fee',applicationNumber:appNo,source:'CNIPA',feeType:'第3年年费',feeTypeRaw:'第3年年费',feeCategory:'ANNUAL_FEE',patentYear:3,payableAmount:'900.00',paidAmount:null,surchargeAmount:null,currency:'CNY',normalDueDate:'2027-01-15',additionalPaymentDueDate:null,actualPaymentDate:null,paymentStatus:'UNPAID',sourceRecordId:null,isAgencyFee:false,observedAt,evidenceRef:'qa-ev',parserVersion:'test',...overrides
})
const result = (overrides:Partial<AnnuityCaseResult> = {}):AnnuityCaseResult => ({
 applicationNumber:appNo,identity,executionStatus:'SUCCEEDED',legalStatus:'UNKNOWN',feeStatus:'NO_PAYABLE_RECORD',riskStatus:'NORMAL',cnipaFees:[],easyFees:[],nearestDueDate:null,daysToDue:null,payableTotal:null,findings:[],reconciliationDiffs:[],retryCount:0,observedAt,evidenceRefs:[],...overrides
})
const task = ():AnnuityVerificationTask => ({
 taskId:'qa-test',schemaVersion:1,ownerScope:'qa::fake',createdAt:observedAt,updatedAt:observedAt,inputSummary:'synthetic',policy:{mode:'dual_easy',annualFeeOnly:false,watchWindowDays:90,batchSize:10,saveEvidence:false},status:'QUEUED',identities:[identity],resultsByAppNo:{},completedAppNos:[],pendingAppNos:[appNo],telemetry:{totalQueryMs:0,requestCount:0,retryCount:0,authExpiredCount:0,exportCount:0}
})
const empty = () => ({ yingjiaofei:{svYingjfList:[]}, yijiaofei:{svYijfList:[]}, zhinajin:{svZnjList:[]} })
const parse = (data:unknown) => parseCpqueryFeeDetailResponse({applicationNumber:appNo,httpStatus:200,body:{code:200,data},observedAt,evidenceRef:'qa'})
const fakeClient = {
 async queryBatchPayableFees(){ throw new Error('unexpected route') },
 async queryPayableFees(){ throw new Error('unexpected route') },
 async queryCpqueryFees(){ return {applicationNumber:appNo,outcome:'no_payable_record' as const,fees:[],message:'explicit empty',observedAt,evidenceRef:'qa'} }
}
describe('QA independent controls (no network)',()=>{
 it('explicit empty CNIPA sections are not all_paid',()=>expect(parse(empty()).outcome).toBe('no_payable_record'))
 it('explicit unpaid EASY status maps to unpaid without proc inference',()=>expect(mapEasyCaseOfficialFeeRowToPatentFeeRecord(appNo,fee,observedAt,'large')?.paymentStatus).toBe('UNPAID'))
 it('matching complete annual fee amount and year are normal',()=>expect(evaluateEasyVsCnipaCheck(result({cnipaFees:[record()],easyFees:[record({source:'EASY'})]}))).toBe('【正常】'))
})
describe('QA independent regression expectations (no network)',()=>{
 it('A01 abandoned proc cannot turn explicit unpaid fee into paid',()=>expect(mapEasyCaseOfficialFeeRowToPatentFeeRecord(appNo,fee,observedAt,'large',extractFinishedAnnualFeeYears([proc]))?.paymentStatus).not.toBe('PAID'))
 it('A02 explicit partial EASY payment must not be full paid',()=>expect(mapEasyCaseOfficialFeeRowToPatentFeeRecord(appNo,{...fee,payStatus:'部分已缴'},observedAt,'large')?.paymentStatus).toBe('PARTIALLY_PAID'))
 it('A03 unknown EASY status remains unknown',()=>expect(mapEasyCaseOfficialFeeRowToPatentFeeRecord(appNo,{...fee,payStatus:'未识别状态'},observedAt,'large')?.paymentStatus).toBe('UNKNOWN'))
 it('A04 explicit paid EASY fee without date is not payable fallback',()=>expect(extractEasyNearestAnnualFee([],[{...fee,payStatus:'已缴'}])).toBeNull())
 it('A05 missing CNIPA fee sections cannot establish no payable',()=>expect(parse({}).outcome).not.toBe('no_payable_record'))
 it('A06 unknown CNIPA payment status cannot establish no payable',()=>expect(parse({...empty(),yingjiaofei:{svYingjfList:[{yingjiaoffyzlmc:'第3年年费',yingjiaoje:'900',yingjiaoffyzt:'未识别状态'}]}}).outcome).not.toBe('no_payable_record'))
 it('A07 CNIPA partial payment cannot be full paid',()=>expect(parse({...empty(),yingjiaofei:{svYingjfList:[{yingjiaoffyzlmc:'第3年年费',yingjiaoje:'900',yingjiaoffyzt:'部分已缴'}]}}).fees[0]?.paymentStatus).toBe('PARTIALLY_PAID'))
 it('A08 failed basic info should not produce successful info from app number',()=>expect(parseCpqueryBasicInfo(appNo,{code:401,data:{}})).toBeUndefined())
 it('A09 missing amount must not be declared matched',()=>expect(evaluateEasyVsCnipaCheck(result({cnipaFees:[record()],easyFees:[record({source:'EASY',payableAmount:null})]}))).not.toBe('【正常】'))
 it('A10 non-annual earlier fee cannot be selected as nearest annual fee',()=>expect(pickNearestAnnualFee(result({cnipaFees:[record(),record({feeCategory:'SURCHARGE',normalDueDate:'2027-01-01'})]}))?.feeCategory).toBe('ANNUAL_FEE'))
 it('A11 paid history must not be selected as nearest payable fee',()=>expect(pickNearestAnnualFee(result({cnipaFees:[record({paymentStatus:'PAID'})]}))).toBeNull())
 it('A12 dual mode incomplete EASY must not produce normal export',async()=>{
   const updated=await runAnnuityVerificationTask(task(),fakeClient,{cpqueryDelayMs:0,easyQueryComplete:false})
   const r=updated.resultsByAppNo[appNo]
   expect(r.findings.some(f=>f.ruleId==='R010')).toBe(true)
   expect(evaluateEasyVsCnipaCheck(r)).not.toBe('【正常】')
 })
 it('A13 R010 incomplete EASY must not be risk NORMAL',async()=>{
   const updated=await runAnnuityVerificationTask(task(),fakeClient,{cpqueryDelayMs:0,easyQueryComplete:false})
   expect(updated.resultsByAppNo[appNo].riskStatus).not.toBe('NORMAL')
 })
 it('A14 malformed EASY official fee table must not be ok empty',async()=>{
   const runtime=Object.assign(Object.create(EasyRuntime.prototype),{confirmAccountRead:async()=>true,transport:{post:async(op:string)=>({ok:true,data:{TableRows:op==='caseFeeList'?'!malformed!':[]}})}}) as EasyRuntime
   const r=await runtime.readEasyCaseAnnuity('qa-case')
   expect(r.ok).toBe(false)
 })
 it('A15 malformed nested message must be rejected',()=>expect(isMessage({type:MessageType.ReadEasyCaseAnnuityResult,payload:{ok:true,data:{caseId:'qa-case',procs:[null],officialFees:[123]}}})).toBe(false))
 it('A16 server Retry-After 120s must not be shortened to 30s',()=>expect(new AdaptiveTokenBucket({random:()=>0}).onRateLimit(120000).waitMs).toBeGreaterThanOrEqual(120000))
 it('A17 two concurrent waiters must not obtain same token',async()=>{
   let now=0;const waiters:Array<()=>void>=[]
   const b=new AdaptiveTokenBucket({now:()=>now,sleep:()=>new Promise<void>(resolve=>waiters.push(resolve))})
   expect(await b.acquire()).toBe(true)
   let granted=0
   const a=b.acquire().then(v=>{if(v)granted++})
   const c=b.acquire().then(v=>{if(v)granted++})
   now=2800
   for(const wake of waiters.splice(0))wake()
   for(let i=0;i<10;i++)await Promise.resolve()
   const simultaneous=granted
   // Finish a fixed implementation's second wait without hanging the test.
   for(let i=0;i<5&&granted<2;i++){now+=2800;for(const wake of waiters.splice(0))wake();for(let j=0;j<10;j++)await Promise.resolve()}
   await Promise.all([a,c])
   expect(simultaneous).toBeLessThanOrEqual(1)
 },3000)
 it('A18 malformed fee reduction record cannot be trusted no_record',()=>expect(parseFeeReductionFilingResponse({filerName:'QA',idNumber:'SYNTHETIC',httpStatus:200,body:{code:200,result:{total:1,records:[null]}},observedAt}).outcome).not.toBe('no_record'))
})
