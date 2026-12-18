import {before,after,beforeEach,test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import {createHash} from 'node:crypto';
import {initializeTestEnvironment} from '@firebase/rules-unit-testing';
import {doc,setDoc,getDocs,collection,Timestamp,updateDoc,serverTimestamp} from 'firebase/firestore';
const hash=s=>createHash('sha256').update(s).digest('hex');
const url=code=>'data:text/javascript;base64,'+Buffer.from(code).toString('base64');
function compile(file){return ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;}
const names=url(compile('lib/member-name.ts')),cohort=url(compile('lib/member-cohort.ts'));
const domain=url(compile('lib/team-domain.ts').replaceAll("'./member-name'",JSON.stringify(names)).replaceAll("'./member-cohort'",JSON.stringify(cohort)));
const codec=url(compile('firebase-web/codec.ts'));
const search=url(compile('lib/match-search.ts').replaceAll("'./member-name'",JSON.stringify(names)));
const firestoreReal=import.meta.resolve('firebase/firestore');
const firestore=url('export * from '+JSON.stringify(firestoreReal)+';import {getDocs as realGetDocs} from '+JSON.stringify(firestoreReal)+';export async function getDocs(q){if(globalThis.__failStoreRead){const error=globalThis.__failStoreRead;delete globalThis.__failStoreRead;throw error;}const value=await realGetDocs(q);const hold=globalThis.__pauseStoreRead;if(hold)await hold();return value;}');
let env,store;
before(async()=>{env=await initializeTestEnvironment({projectId:'demo-shuttle-note',firestore:{rules:fs.readFileSync('firestore.rules','utf8'),host:'127.0.0.1',port:8080}});});
after(async()=>{await env?.cleanup();delete globalThis.__storeDb;delete globalThis.__storeAuth;});
beforeEach(async()=>{
  delete globalThis.__pauseStoreRead;delete globalThis.__failStoreRead;
  await env.clearFirestore();
  globalThis.__storeDb=env.authenticatedContext('self',{email:'self@example.invalid',email_verified:true,firebase:{sign_in_provider:'password'}}).firestore();
  globalThis.__storeAuth={currentUser:{uid:'self',email:'self@example.invalid'}};
  const firebase=url('export const db=globalThis.__storeDb;export const auth=globalThis.__storeAuth;');
  store=await import(url(compile('firebase-web/store.ts').replaceAll("'firebase/firestore'",JSON.stringify(firestore)).replaceAll("'./firebase'",JSON.stringify(firebase)).replaceAll("'../lib/team-domain'",JSON.stringify(domain)).replaceAll("'../lib/member-cohort'",JSON.stringify(cohort)).replaceAll("'./codec'",JSON.stringify(codec)).replaceAll("'../lib/match-search'",JSON.stringify(search))+'\n//'+crypto.randomUUID()));
  await env.withSecurityRulesDisabled(c=>setDoc(doc(c.firestore(),'joinKeys',hash('random-test-phrase')),{enabled:true,expiresAt:Timestamp.fromMillis(Date.now()+86400000)}));
});
const profile={name:'アオキ',group:'',status:'active',hasTeamHistory:true,stageMode:'cohort',cohortYear:2026,generation:80};
async function join(){await store.joinTeam('random-test-phrase',profile);store.setUnlocked(true);}
const call=(path,method='GET',body)=>store.firebaseRequest(path,method,body);
async function fixture(){await join();const {member}=await call('/api/members','POST',{...profile,name:'イノウエ'});const input={id:crypto.randomUUID(),date:'2026-11-04',category:'ゲーム練',event:'',discipline:'シングルス',opponentType:'internal',sideAIds:['self-self'],sideBIds:[member.id],opponents:[],scores:[[15,14],[2,5],[6,6],[4,1]],memo:''};return {member,input};}
test('自分の登録からチーム取得、Firebase UIDとのひも付け、端末ロックを実保存で確認',async()=>{
  await join();const data=await call('/api/team');assert.equal(data.members.length,1);assert.equal(data.viewer.memberId,'self-self');
  store.setUnlocked(false);await assert.rejects(call('/api/team'),/チームを選択/);
});
test('実保存で試合再送・逆側からの重複・明示した別試合・競合を検証',async()=>{
  const {input}=await fixture();const first=await call('/api/matches','POST',input);await call('/api/matches','POST',input);
  await assert.rejects(call('/api/matches','POST',{...input,id:crypto.randomUUID(),sideAIds:input.sideBIds,sideBIds:input.sideAIds,scores:input.scores.map(([a,b])=>[b,a])}),e=>e.code==='duplicate_match');
  await call('/api/matches','POST',{...input,id:crypto.randomUUID(),allowDuplicate:true});
  const results=await Promise.allSettled([call('/api/matches/'+first.match.id,'PATCH',{...input,version:1,memo:'更新A'}),call('/api/matches/'+first.match.id,'PATCH',{...input,version:1,memo:'更新B'})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const data=await call('/api/team');assert.equal(data.matches.length,2);assert.deepEqual(data.matches[0].scores,input.scores);
});
test('メンバー編集・同名重複・論理削除・復元を実保存で確認',async()=>{
  const {member}=await fixture();await call('/api/members/'+member.id,'PATCH',{...profile,name:'イノウエ',version:1,generation:79});
  await assert.rejects(call('/api/members','POST',{...profile,name:'イノウエ'}),/同じ名前/);
  await call('/api/members/'+member.id,'DELETE',{version:2});let data=await call('/api/team');assert.ok(data.members.find(m=>m.id===member.id).deletedAt);
  await call('/api/members/'+member.id+'/restore','POST',{version:3});data=await call('/api/team');assert.equal(data.members.find(m=>m.id===member.id).generation,79);assert.equal(data.members.find(m=>m.id===member.id).deletedAt,null);
});
test('振り返りは競合検出付きで保存し、試合削除後も履歴と本文を保持',async()=>{
  const {input}=await fixture();await call('/api/matches','POST',input);const path='/api/matches/'+input.id+'/feedback';
  await call(path,'PUT',{version:0,goodPoints:'よかった',improvements:'改善',nextAction:'続ける'});
  await assert.rejects(call(path,'PUT',{version:0,goodPoints:'古い版',improvements:'',nextAction:''}),/更新/);
  await call('/api/matches/'+input.id,'DELETE',{version:1});const data=await call('/api/team');assert.equal(data.matches.length,0);
  const feedback=await call(path);assert.equal(feedback.feedback.goodPoints,'よかった');assert.equal(feedback.archived,true);assert.deepEqual(feedback.context.scores,input.scores);
  const journal=await call('/api/feedback');assert.equal(journal.feedback.length,1);assert.equal(journal.feedback[0].archived,true);assert.deepEqual(journal.feedback[0].people,{ownIds:input.sideAIds,oppositeIds:input.sideBIds,opponents:[]});
  await call(path,'DELETE',{version:1});assert.equal((await call('/api/feedback')).feedback.length,0);
});
test('生年月日を保存せず、日本の年度区切りと将来の卒業表示を維持',async()=>{
  await join();const p=(await call('/api/team')).members[0];assert.equal('birthDate' in p,false);
  const c=await import(cohort);assert.equal(c.memberStage(p,'2027-03-31').label,'高1');assert.equal(c.memberStage(p,'2027-04-01').label,'高2');assert.equal(c.memberClassification(p,'2029-04-01'),'OB/OG・80期生');
});

test('ロック前に始まった振り返り取得は、同じ人が再解除した後でも表示しない',async()=>{
  const {input}=await fixture();await call('/api/matches','POST',input);
  await call('/api/matches/'+input.id+'/feedback','PUT',{version:0,goodPoints:'非公開の本文',improvements:'',nextAction:''});
  let entered,release;const reached=new Promise(resolve=>{entered=resolve;});const held=new Promise(resolve=>{release=resolve;});
  globalThis.__pauseStoreRead=()=>{delete globalThis.__pauseStoreRead;entered();return held;};
  const pending=call('/api/feedback');await reached;
  store.setUnlocked(false);store.setUnlocked(true);release();
  await assert.rejects(pending,e=>e.status===401);
  const current=await call('/api/feedback');assert.equal(current.feedback.length,1);
});

test('振り返りは各欄1000字までで、3欄合計3000字と絵文字を保持し、直接書込みの超過も拒否する',async()=>{
 const {input}=await fixture();await call('/api/matches','POST',input);const path='/api/matches/'+input.id+'/feedback';
 const body={version:0,goodPoints:'あ'.repeat(1000),improvements:'い'.repeat(1000),nextAction:'う'.repeat(1000)};
 await call(path,'PUT',body);const saved=await call(path);assert.equal(saved.feedback.goodPoints.length,1000);assert.equal(saved.feedback.improvements.length,1000);assert.equal(saved.feedback.nextAction.length,1000);
 for(const key of ['goodPoints','improvements','nextAction']){
  await assert.rejects(call(path,'PUT',{...body,version:1,[key]:'あ'.repeat(1001)}),/1000文字/);
  await assert.rejects(updateDoc(doc(globalThis.__storeDb,'privateUsers','self','feedback',input.id),{[key]:'あ'.repeat(1001),version:2,updatedAt:serverTimestamp()}),e=>e.code==='permission-denied');
 }
 await call(path,'PUT',{version:1,goodPoints:'😀'.repeat(1000),improvements:'',nextAction:''});assert.equal(Array.from((await call(path)).feedback.goodPoints).length,1000);
 await assert.rejects(call(path,'PUT',{version:2,goodPoints:'😀'.repeat(1001),improvements:'',nextAction:''}),/1000文字/);
});

test('ホームの目標は本人の最新試合日を優先し、空欄を飛ばして他人の目標を返さない',async()=>{
 const {input}=await fixture();
 const add=async(id,date,nextAction)=>{await call('/api/matches','POST',{...input,id,date});await call('/api/matches/'+id+'/feedback','PUT',{version:0,goodPoints:'本文'+id,improvements:'改善'+id,nextAction});};
 assert.equal((await call('/api/feedback-goal')).goal,null);
 await add('11111111-1111-4111-8111-111111111111','2026-10-01','前の目標');await add('22222222-2222-4222-8222-222222222222','2026-11-01','新しい目標');await add('33333333-3333-4333-8333-333333333333','2026-11-17','');
 await call('/api/matches/11111111-1111-4111-8111-111111111111/feedback','PUT',{version:1,goodPoints:'編集',improvements:'',nextAction:'過去試合の編集'});
 await env.withSecurityRulesDisabled(c=>setDoc(doc(c.firestore(),'privateUsers','someone-else','feedback','private-goal'),{context:{date:'2099-01-01'},nextAction:'他人の目標'}));
 assert.deepEqual((await call('/api/feedback-goal')).goal,{matchId:'22222222-2222-4222-8222-222222222222',date:'2026-11-01',nextAction:'新しい目標'});
 const journal=await call('/api/feedback');assert.ok(journal.feedback.every(entry=>entry.matchId!=='private-goal'));assert.equal(journal.feedback.find(entry=>entry.matchId==='22222222-2222-4222-8222-222222222222').goodPoints,'本文22222222-2222-4222-8222-222222222222');assert.equal(journal.feedback.find(entry=>entry.matchId==='22222222-2222-4222-8222-222222222222').improvements,'改善22222222-2222-4222-8222-222222222222');
 await call('/api/matches/22222222-2222-4222-8222-222222222222/feedback','DELETE',{version:1});assert.equal((await call('/api/feedback-goal')).goal.matchId,'11111111-1111-4111-8111-111111111111');
 store.setUnlocked(false);await assert.rejects(call('/api/feedback-goal'),error=>error.status===401);
});

test('目標のない振り返りが20件を超えても、次ページから本人の目標を探せる',async()=>{
 await fixture();
 await env.withSecurityRulesDisabled(async c=>{
  const db=c.firestore();
  await setDoc(doc(db,'privateUsers','self','feedback','goal-before-empty'),{matchId:'old',context:{date:'2025-01-01'},nextAction:'前から取り組んでいる目標'});
  for(let i=1;i<=22;i++)await setDoc(doc(db,'privateUsers','self','feedback','empty-'+i),{matchId:'empty-'+i,context:{date:'2026-11-'+String(i).padStart(2,'0')},nextAction:''});
 });
 assert.deepEqual((await call('/api/feedback-goal')).goal,{matchId:'old',date:'2025-01-01',nextAction:'前から取り組んでいる目標'});
});

test('索引不足を通信断と区別し、保存先の検索設定を案内する',async()=>{
 await fixture();globalThis.__failStoreRead=Object.assign(new Error('The query requires an index.'),{code:'failed-precondition'});
 await assert.rejects(call('/api/feedback-goal'),error=>error.code==='query_index_missing'&&error.message.includes('日付検索')&&!error.message.includes('接続できません'));
});

test('新しい取得方式は日付と選手でページを分け、戦績の差分で削除も反映する',async()=>{
  const {member,input}=await fixture();
  const batch=Array.from({length:17},(_,i)=>({...input,id:crypto.randomUUID(),event:'大会',date:'2026-11-04',scores:[[21,i]],version:1,createdAt:Timestamp.fromMillis(1000+i),updatedAt:Timestamp.fromMillis(1000+i),deletedAt:null}));
  await env.withSecurityRulesDisabled(async c=>{
    await Promise.all(batch.map(row=>setDoc(doc(c.firestore(),'matches',row.id),{...row,scores:row.scores.map(score=>score.join(':'))})));
    await setDoc(doc(c.firestore(),'matches','older'),{...batch[0],id:'older',event:'別大会',date:'2026-10-01',scores:['21:10']});
  });
  const roster=await call('/api/roster');assert.equal(roster.members.length,2);assert.equal(roster.matches,undefined);
  const filters={event:'大会',memberId:member.id,category:'ゲーム練'};
  const first=await call('/api/match-page','GET',filters);assert.equal(first.items.length,15);assert.equal(first.items[0].id,batch[16].id);
  const second=await call('/api/match-page','GET',{...filters,cursor:first.cursor});assert.equal(second.items.length,2);assert.equal(second.cursor,null);
  const today=await call('/api/match-page','GET',{from:'2026-11-04',to:'2026-11-04'});
  assert.equal(today.items.length,15);assert.ok(today.items.every(row=>row.date==='2026-11-04'));
  assert.deepEqual(today.items.map(row=>row.id),batch.slice(2).reverse().map(row=>row.id));
  const remaining=await call('/api/match-page','GET',{from:'2026-11-04',to:'2026-11-04',cursor:today.cursor});
  assert.deepEqual(remaining.items.map(row=>row.id),[batch[1].id,batch[0].id]);
  const all=await call('/api/match-page','GET',{});
  assert.deepEqual(all.items.map(row=>row.id),today.items.map(row=>row.id));
  const detail=await call('/api/player-history','GET',{id:member.id});assert.equal(detail.matches.length,18);
  await env.withSecurityRulesDisabled(async c=>updateDoc(doc(c.firestore(),'matches',batch[0].id),{deletedAt:serverTimestamp(),updatedAt:serverTimestamp()}));
  const cached=await call('/api/player-history','GET',{id:member.id,cached:true});assert.equal(cached.matches.length,18);
  const updated=await call('/api/player-history','GET',{id:member.id});assert.equal(updated.matches.length,17);
  const pending=await call('/api/feedback-page','GET',{pending:true,from:'2026-11-04',to:'2026-11-04'});
  assert.equal(pending.items.length,15);
  assert.ok(pending.items.every(row=>row.goodPoints===undefined));
});
