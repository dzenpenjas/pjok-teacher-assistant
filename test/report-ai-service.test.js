import test from 'node:test';
import assert from 'node:assert/strict';
import { generateStudentReportWithAI } from '../src/services/report-ai-service.js';
import { sharedAiRequestQueue } from '../src/services/ai-request-queue.js';
import { DEFAULT_GEMINI_MODEL } from '../src/services/gemini-model-service.js';
test.afterEach(() => { sharedAiRequestQueue._resetForTesting(); });
const context={student:{id:'synthetic-student',name:'Synthetic Learner',studentNumber:'NIS-12345',birthDate:'2019-01-02'},selectedSections:{learning:true,growth:true},assessments:[],growth:[]};
const narrative={strengths:'Capaian yang tercatat.',developing:'Latihan bertahap.',teacherAction:'Guru membimbing latihan.',parentSupport:'Keluarga mendampingi.',growth:'Data pengukuran tersedia.',nutritionAdvice:'Kebiasaan sehat.',teacherNote:''};
async function withFetch(fetchImpl, action) { const original=globalThis.fetch;globalThis.fetch=fetchImpl;try{return await action();}finally{globalThis.fetch=original;} }
test('400 API_KEY_INVALID is authentication failure even with a generic provider message',async()=>{
 await withFetch(async()=>new Response(JSON.stringify({error:{code:400,status:'INVALID_ARGUMENT',message:'Request contains an invalid argument.',details:[{'@type':'type.googleapis.com/google.rpc.ErrorInfo',reason:'API_KEY_INVALID',domain:'googleapis.com'}]}}),{status:400}),async()=>{
  await assert.rejects(generateStudentReportWithAI({apiKey:'synthetic-key',reportContext:context}),error=>{
   assert.equal(error.isApiKeyError,true);assert.equal(error.code,'AUTH_ERROR');assert.equal(error.googleReason,'API_KEY_INVALID');assert.equal(error.googleStatus,'INVALID_ARGUMENT');return true;
  });
 });
});
test('bad request retains structured field paths without raw payload descriptions or the supplied key',async()=>{
 const key='AQ.synthetic-secret-key';
 await withFetch(async()=>new Response(JSON.stringify({error:{code:400,status:'INVALID_ARGUMENT',message:'Invalid parameter '+key,details:[{'@type':'type.googleapis.com/google.rpc.BadRequest',fieldViolations:[{field:'generationConfig.testField',description:'raw student data must not be copied'}]}]}}),{status:400}),async()=>{
  await assert.rejects(generateStudentReportWithAI({apiKey:key,reportContext:context}),error=>{
   assert.equal(error.code,'INVALID_ARGUMENT');assert.deepEqual(error.googleFields,['generationConfig.testField']);
   assert.ok(!error.message.includes(key));assert.ok(!JSON.stringify(error).includes('raw student data'));return true;
  });
 });
});
test('request keeps report guardrails while projecting identifiers out of the compact AI payload',async()=>{
 const stages=[];
 const reportContext = {
  ...context,
  assessments:[{
   assessmentSessionId:'private-session-id',
   title:'Gerak dasar',
   teacherNote:'Synthetic Learner perlu latihan berulang.',
   items:[{itemId:'private-item-id',prompt:'Keseimbangan',rubricLevel:3,rubricDescription:'Stabil',rubricLevels:[{level:4,label:'Baik',description:'Nilai lain'}]}]
  }],
  growth:[{id:'private-growth-id',date:'2026-09-01',heightCm:'120',weightKg:'24'}]
 };
 await withFetch(async(endpoint,options)=>{
  assert.equal(endpoint,`https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
  assert.equal(options.headers['x-goog-api-key'],'synthetic-key');
  const body=JSON.parse(options.body);assert.equal(body.contents[0].role,'user');
  assert.equal(body.generationConfig.responseMimeType,'application/json');
  const text=body.contents[0].parts[0].text;
  for(const rule of ['EVIDENCE CONFLICT RULE','PSYCHOLOGICAL & TRAIT GUARDRAIL','DILARANG menghitung ulang z-score','JANGAN membuat KKM'])assert.ok(text.includes(rule));
  const promptContext=JSON.parse(text.split('Data ReportContext siswa:\n')[1].split('\n\nPRINSIP SINTESIS')[0]);
  assert.deepEqual(promptContext.student,{});
  assert.equal(promptContext.assessments[0].assessmentSessionId,undefined);
  assert.equal(promptContext.assessments[0].items[0].itemId,undefined);
  assert.equal(promptContext.assessments[0].items[0].rubricLevels,undefined);
  for(const secret of ['synthetic-student','Synthetic Learner','NIS-12345','2019-01-02','private-session-id','private-item-id','private-growth-id'])assert.ok(!text.includes(secret));
  const legacyBody=JSON.parse(options.body);
  legacyBody.contents[0].parts[0].text=text.replace(JSON.stringify(promptContext),JSON.stringify(reportContext,null,2));
  const beforeBytes=new TextEncoder().encode(JSON.stringify(legacyBody)).length;
  const afterBytes=new TextEncoder().encode(options.body).length;
  assert.ok(afterBytes<beforeBytes);
  console.log(`Synthetic identical-fixture request bytes: ${beforeBytes} before, ${afterBytes} after`);
  return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify(narrative)}]}}]}),{status:200});
 },async()=>{
  const draft=await generateStudentReportWithAI({apiKey:'synthetic-key',reportContext,onDiagnosticStage:(stage,meta)=>stages.push({stage,...meta})});
  assert.equal(draft.strengths,narrative.strengths);assert.ok(stages[0].requestBytes>1000);
  assert.ok(!JSON.stringify(stages).includes('synthetic-key'));assert.ok(!JSON.stringify(stages).includes('synthetic-student'));
 });
});
test('growth-only reports cannot retain unsupported learning narratives from the model',async()=>{
 let requestText = '';
 await withFetch(async(_endpoint, options)=>{requestText=JSON.parse(options.body).contents[0].parts[0].text;return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify(narrative)}]}}]}),{status:200});},async()=>{
  const draft=await generateStudentReportWithAI({apiKey:'synthetic-key',reportContext:{...context,selectedSections:{learning:false,growth:true}}});
  for(const field of ['strengths','developing','teacherAction','parentSupport','summary','understanding','followUp','homeActivity'])assert.equal(draft[field],'');
  assert.equal(draft.growth,narrative.growth);
 });
 assert.ok(requestText.includes('GROWTH COMMUNICATION & HEALTHY HABITS'));
});
test('missing learning narrative and invalid JSON remain rejected',async()=>{
 for(const text of [JSON.stringify({...narrative,strengths:''}),'{invalid json}']){
  await withFetch(async()=>new Response(JSON.stringify({candidates:[{content:{parts:[{text}]}}]}),{status:200}),()=>assert.rejects(generateStudentReportWithAI({apiKey:'synthetic-key',reportContext:context}),{code:'INVALID_AI_RESPONSE'}));
 }
});

test('provider messages cannot leak key or student payload into diagnostics',async()=>{
 await withFetch(async()=>new Response(JSON.stringify({error:{status:'synthetic-key private payload',message:'Request rejected: synthetic-student'}}),{status:400}),()=>assert.rejects(generateStudentReportWithAI({apiKey:'synthetic-key',reportContext:context}),error=>{
  assert.equal(error.googleStatus,null);
  assert.doesNotMatch(error.message + JSON.stringify(error), /synthetic-key|synthetic-student/);
  return true;
 }));
});

test('unselected growth is omitted even when Gemini returns growth text', async () => {
  const response = { candidates: [{ content: { parts: [{ text: JSON.stringify(narrative) }] } }] };
  let promptText = '';
  await withFetch(async (_endpoint, options) => {
    promptText = JSON.parse(options.body).contents[0].parts[0].text;
    return Response.json(response);
  }, async () => {
    const draft = await generateStudentReportWithAI({
      apiKey: 'synthetic-key',
      reportContext: { ...context, selectedSections: { learning: true, growth: false } }
    });
    assert.equal(draft.strengths, narrative.strengths);
    assert.equal(draft.growth, '');
    assert.equal(draft.nutritionAdvice, '');
  });
  assert.ok(!promptText.includes('GROWTH COMMUNICATION & HEALTHY HABITS'));
});
