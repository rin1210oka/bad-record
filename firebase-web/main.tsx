import React,{lazy,Suspense,useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {onAuthStateChanged,signOut,setPersistence,browserLocalPersistence,type User} from 'firebase/auth';
import {auth,configured} from './firebase';
import {firebaseRequest,setUnlocked,membership,viewer as loadViewer,joinTeam,createCommunity,findTeamByCode,verifyJoinCode,listTeams,selectTeam,TEAM_LIMIT,type TeamSummary} from './store';
import {createEmailAccount,loginWithEmail,passwordSession,checkEmailVerification,resendVerification,saveNickname,sendRecoveryEmail,NICKNAME_LIMIT} from './email-auth';
import {installClientBackend} from '../lib/client-backend';
import {AccessContext,type AccessViewer} from '../app/access-context';
import {accessErrorMessage as message} from './errors';
import {withAdmissionDeadline} from './admission-deadline';
import '../app/globals.css';
import '../app/access.css';
import './style.css';

const TeamApp=lazy(()=>import('../app/team-app'));
const MemberForm=lazy(()=>import('../app/team-app').then(({MemberForm})=>({default:MemberForm})));
const JoinChoice=lazy(()=>import('../app/join-choice'));

type Step='entry'|'create'|'founderProfile'|'teamCode'|'ready'|'loading'|'configuration'|'login'|'verify'|'join'|'error';
const teamHistoryKey=(uid:string)=>'shuttle-note:recent-team:v3:'+auth.app.options.projectId+':'+uid;

function rememberTeam(uid:string,teamId:string){
  try{localStorage.setItem(teamHistoryKey(uid),teamId);}catch{/* Browser storage is optional. */}
}
function readRecentTeam(uid:string):string|null{
  try{return localStorage.getItem(teamHistoryKey(uid));}catch{return null;}
}

function Gate(){
  const [user,setUser]=useState<User|null>(null),[viewer,setViewer]=useState<AccessViewer|null>(null);
  const [step,setStep]=useState<Step>('loading'),[phrase,setPhrase]=useState('');
  const [admissionStatus,setAdmissionStatus]=useState('ログイン状態を確認しています…');
  const [email,setEmail]=useState(''),[password,setPassword]=useState(''),[confirmation,setConfirmation]=useState('');
  const [nickname,setNickname]=useState('');
  const [authMode,setAuthMode]=useState<'login'|'register'|'reset'>('login'),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const sequence=useRef(0),phase=useRef(step),accountMenu=useRef<HTMLDetailsElement>(null);
  const [teamName,setTeamName]=useState(''),[profileOpen,setProfileOpen]=useState(false);
  const [teams,setTeams]=useState<TeamSummary[]>([]),[recentTeamId,setRecentTeamId]=useState<string|null>(null);
  const [joiningTeam,setJoiningTeam]=useState<TeamSummary|null>(null);
  const currentTeamId=useRef<string|null>(null);
  const submittingCredentials=useRef(false);
  const authRestored=useRef(false);
  const retryTeam=useRef<TeamSummary|null>(null);
  phase.current=step;
  function clearPasswords(){setPassword('');setConfirmation('');}
  function admissionFailed(token:number,error:unknown){
    if(token!==sequence.current)return;
    sequence.current++;
    selectTeam(null);
    setError(message(error,'membership'));
    setStep('error');
  }
  function isCurrent(token:number,uid:string){return token===sequence.current&&uid===auth.currentUser?.uid;}
  async function openTeam(team:TeamSummary){
    const current=auth.currentUser;
    if(!current)return;
    const token=++sequence.current;
    retryTeam.current=team;
    selectTeam(team.id);
    currentTeamId.current=team.id;
    setViewer(null);setError('');setJoiningTeam(null);setProfileOpen(false);
    setAdmissionStatus('チームへの参加を確認しています…');setStep('loading');
    try{
      const result=await withAdmissionDeadline((async()=>{
        const m=await membership();
        if(!isCurrent(token,current.uid))return;
        if(!m&&team.ownerUid===current.uid)return {kind:'founder'} as const;
        if(!m?.active)throw new Error('このチームの参加登録を確認してください。');
        return {kind:'member',viewer:await loadViewer()} as const;
      })());
      if(!result||!isCurrent(token,current.uid))return;
      if(result.kind==='founder'){
        setTeamName(team.name);setStep('founderProfile');
        return;
      }
      rememberTeam(current.uid,team.id);
      setRecentTeamId(team.id);
      setViewer(result.viewer);
      setUnlocked(true);
      setPhrase('');
      setStep('ready');
    }catch(e){admissionFailed(token,e);}
  }
  async function route(current:User|null){
    if((current?.uid??null)!==(auth.currentUser?.uid??null))return;
    const token=++sequence.current;
    retryTeam.current=null;
    selectTeam(null);
    setUser(current);setViewer(null);setError('');clearPasswords();
    setTeams([]);setRecentTeamId(null);setJoiningTeam(null);
    setPhrase('');setTeamName('');setProfileOpen(false);currentTeamId.current=null;
    if(!current){setAuthMode('login');setStep('login');return;}
    setEmail(current.email||'');setAdmissionStatus('ログイン状態を確認しています…');setStep('loading');
    try{
      const result=await withAdmissionDeadline((async()=>{
        const isPassword=await passwordSession(current);
        if(!isCurrent(token,current.uid))return;
        if(!isPassword)return {kind:'signOut'} as const;
        if(!current.emailVerified)return {kind:'verify'} as const;
        setAdmissionStatus('所属チームを取得しています…');
        return {kind:'entry',teams:await listTeams()} as const;
      })());
      if(!result||!isCurrent(token,current.uid))return;
      if(result.kind==='signOut'){await signOut(auth);return;}
      if(result.kind==='verify'){setStep('verify');return;}
      setTeams(result.teams);
      setRecentTeamId(readRecentTeam(current.uid));
      setStep('entry');
    }catch(e){admissionFailed(token,e);}
  }
  async function waitForAuth(){
    const token=++sequence.current;
    setError('');setAdmissionStatus('ログイン状態を確認しています…');setStep('loading');
    try{await withAdmissionDeadline(auth.authStateReady());}
    catch(e){if(!authRestored.current)admissionFailed(token,e);}
  }
  function retryAdmission(){
    if(!authRestored.current){void waitForAuth();return;}
    if(retryTeam.current&&auth.currentUser){void openTeam(retryTeam.current);return;}
    void route(auth.currentUser);
  }
  async function logout(){
    retryTeam.current=null;
    sequence.current++;selectTeam(null);setViewer(null);clearPasswords();
    setEmail('');setNickname('');setNotice('');setAdmissionStatus('ログアウトしています…');setStep('loading');
    try{await signOut(auth);}
    catch(e){setError(message(e));setStep('error');}
  }
  useEffect(()=>{
    if(!configured){setStep('configuration');return;}
    void waitForAuth();
    const unsubscribe=onAuthStateChanged(auth,current=>{
      authRestored.current=true;
      if(!submittingCredentials.current)void route(current);
    });
    return()=>{sequence.current++;unsubscribe();selectTeam(null);};
  },[]);
  useEffect(()=>{
    installClientBackend(async<T,>(url:string,method:string,body?:unknown)=>{
      if((phase.current==='join'||phase.current==='founderProfile')&&url==='/api/members'&&method==='POST'){
        try{await joinTeam(phase.current==='founderProfile'?null:phrase,body as Record<string,unknown>);const v=await loadViewer();setViewer(v);setPhrase('');return {member:{id:v.memberId}} as T;}
        catch(e){throw new Error(message(e,'registration'));}
      }
      return firebaseRequest<T>(url,method,body);
    });
  },[phrase]);
  useEffect(()=>{
    const expired=()=>{sequence.current++;selectTeam(null);clearPasswords();setStep('error');setError('入場状態を確認してください。メールとパスワードでログインし直せます。');};
    window.addEventListener('access-expired',expired);
    return()=>window.removeEventListener('access-expired',expired);
  },[]);
  useEffect(()=>{
    if(step!=='ready')return;
    const closeOutside=(event:PointerEvent)=>{if(event.target instanceof Node&&accountMenu.current&&!accountMenu.current.contains(event.target))accountMenu.current.open=false;};
    const closeEscape=(event:KeyboardEvent)=>{if(event.key==='Escape'&&accountMenu.current?.open){event.preventDefault();accountMenu.current.open=false;accountMenu.current.querySelector('summary')?.focus();}};
    document.addEventListener('pointerdown',closeOutside);document.addEventListener('keydown',closeEscape);
    return()=>{document.removeEventListener('pointerdown',closeOutside);document.removeEventListener('keydown',closeEscape);};
  },[step]);
  function changeMode(mode:typeof authMode){setAuthMode(mode);clearPasswords();setError('');setNotice('');}
  function beginTeamAction(action:'create'|'join'){
    if(!user?.emailVerified||teams.length>=TEAM_LIMIT)return;
    setPhrase('');setTeamName('');setError('');setNotice('');
    setStep(action==='create'?'create':'teamCode');
  }
  async function submitLookup(event:React.FormEvent){
    event.preventDefault();
    if(busy)return;
    setBusy(true);setError('');setNotice('');
    const token=sequence.current;
    try{
      const id=await findTeamByCode(phrase);
      if(token!==sequence.current)return;
      const existing=teams.find(team=>team.id===id);
      if(existing){setNotice('すでに参加しているチームです。');await openTeam(existing);return;}
      selectTeam(id);
      const name=await verifyJoinCode(phrase);
      if(token!==sequence.current)return;
      setJoiningTeam({id,name});
      setStep('join');
    }catch(e){if(token===sequence.current)setError(message(e));}
    finally{setBusy(false);}
  }
  async function finishOnboarding(team:TeamSummary){
    try{
      const currentTeams=await listTeams();
      setTeams(currentTeams);
      setPhrase('');
      setNotice('チームに参加しました。');
      await openTeam(team);
    }catch(e){setError(message(e));}
  }
  async function submitCredentials(event:React.FormEvent){
    event.preventDefault();if(busy)return;setBusy(true);setError('');setNotice('');
    submittingCredentials.current=true;
    try{
      await setPersistence(auth,browserLocalPersistence);
      if(authMode==='reset'){await sendRecoveryEmail(auth,email);setNotice('登録されている場合は、パスワード再設定のメールを送信しました。');return;}
      const current=authMode==='register'?await createEmailAccount(auth,email,password,confirmation,nickname):await loginWithEmail(auth,email,password);
      setNickname('');
      if(authMode==='register')setNotice('確認メールを送信しました。メール内のリンクを開いてください。');
      await route(current);
    }catch(e){
      const current=auth.currentUser;
      if(authMode==='register'&&current&&current.uid!==user?.uid&&!current.emailVerified)await route(current);
      setError(message(e));
    }finally{submittingCredentials.current=false;clearPasswords();setBusy(false);}
  }
  async function verifyEmail(resend=false){
    if(!auth.currentUser||busy)return;setBusy(true);setError('');setNotice('');
    try{
      if(nickname.trim()&&!auth.currentUser.displayName)await saveNickname(auth.currentUser,nickname);
      setNickname('');
      if(resend){await resendVerification(auth.currentUser);setNotice('確認メールを再送しました。');}
      else if(await checkEmailVerification(auth.currentUser)){setNotice('メールアドレスを確認できました。');await route(auth.currentUser);}
      else setError('メールの確認がまだ完了していません。確認メールのリンクを開いてから、もう一度お試しください。');
    }catch(e){setError(message(e));}finally{setBusy(false);}
  }
  async function submitTeam(event:React.FormEvent){
    event.preventDefault();
    if(busy)return;
    setBusy(true);setError('');setNotice('');
    try{
      const team=await createCommunity(teamName,phrase);
      setTeams(current=>[...current,team]);
      setPhrase('');
      await openTeam(team);
    }catch(e){setError(message(e));}
    finally{setBusy(false);}
  }
  const accountControls=<div className="firebase-account">
    <div className="firebase-account-identity">
      {viewer?.teamName&&<div className="firebase-account-name firebase-account-team">
        <small>入場中のチーム</small>
        <strong>{viewer.teamName}</strong>
      </div>}
      <div className="firebase-account-name">
        <small>入場中のアカウント</small>
        <strong>{viewer?.name}<span> さん</span></strong>
      </div>
    </div>
    <details className="firebase-account-menu" ref={accountMenu}><summary aria-label="アカウントのメニュー"><span aria-hidden="true">•••</span></summary><div className="firebase-account-actions"><button className="text-button" onClick={()=>void route(auth.currentUser)}>チーム選択に戻る</button><button className="text-button" onClick={()=>{if(accountMenu.current)accountMenu.current.open=false;if(confirm('未保存の入力は失われます。ログアウトしますか？'))void logout();}}>ログアウト</button></div></details></div>;
  const recentTeam=teams.find(team=>team.id===recentTeamId);
  const orderedTeams=recentTeam?[recentTeam,...teams.filter(team=>team.id!==recentTeamId)]:teams;
  if(step==='ready'&&viewer)return <AccessContext.Provider value={{viewer,controls:accountControls}}><TeamApp key={viewer.teamHistoryId??viewer.id}/></AccessContext.Provider>;
  const passwordField=(label:string,value:string,change:(value:string)=>void,newPassword=false)=><label>{label}<input type="password" required minLength={newPassword?8:undefined} autoComplete={newPassword?'new-password':'current-password'} value={value} onChange={e=>change(e.target.value)}/></label>;
  return <div className="access-shell"><div className="access-brand"><span className="access-brand-symbol" aria-hidden="true">↗</span><span>Shuttle Note<small>TEAM MATCH JOURNAL</small></span></div><div className="access-layout"><div className="access-court" aria-hidden="true"><span/><i/></div><section className="access-card" aria-label="チームへの入場">
    <span className="access-step">YOUR TEAM, YOUR JOURNAL</span>
    {step==='loading'?<p role="status">{admissionStatus}</p>:step==='configuration'?<><h2>公開の準備中です</h2><p>チームの接続設定が済むと利用できます。記録はまだ送信されません。</p></>:step==='entry'?<>
      <p className="access-account"><strong>{user?.displayName||user?.email}</strong>{user?.displayName&&<span> さん</span>}</p>
      <h2>チーム一覧</h2>
      {orderedTeams.map(team=>
        <button className="secondary access-submit recent-team" key={team.id} onClick={()=>void openTeam(team)}>
          <strong>{team.name}</strong>
          {team.id===recentTeamId&&<span>前回利用</span>}
        </button>
      )}
      <div className="access-team-actions">
        <button className="secondary access-submit" disabled={teams.length>=TEAM_LIMIT} onClick={()=>beginTeamAction('create')}>チームを作成</button>
        <button className="secondary access-submit" disabled={teams.length>=TEAM_LIMIT} onClick={()=>beginTeamAction('join')}>チームに参加</button>
      </div>
      {teams.length>=TEAM_LIMIT&&<p className="access-help">所属できるのは3チームまでです。</p>}
    </>:step==='teamCode'?<>
      <h2>チームに参加する</h2>
      <form className="access-form" onSubmit={submitLookup}>
        <label>チームコード<input required type="password" maxLength={200} autoComplete="off" value={phrase} onChange={e=>setPhrase(e.target.value)}/></label>
        <button className="primary access-submit" disabled={busy}>{busy?'確認中…':'チームコードを送信'}</button>
      </form>
      <button className="text-button" onClick={()=>void route(auth.currentUser)}>チーム選択に戻る</button>
    </>:step==='create'?<>
      <h2>チームを作成する</h2>
      <form className="access-form" onSubmit={submitTeam}>
        <label>チーム名<input disabled={busy} required maxLength={60} value={teamName} onChange={e=>setTeamName(e.target.value)}/></label>
        <label>参加用のチームコード<input disabled={busy} type="password" required minLength={8} maxLength={200} autoComplete="off" value={phrase} onChange={e=>setPhrase(e.target.value)}/></label>
        <p className="access-help">部員に配るコードを8文字以上で決めてください。新規参加の受付期間は1年間です。</p>
        <button className="primary access-submit" disabled={busy||!teamName.trim()||!phrase.trim()}>{busy?'作成中…':'チームを作成する'}</button>
      </form>
      <button className="text-button firebase-reset" disabled={busy} onClick={()=>void route(auth.currentUser)}>チーム選択に戻る</button>
    </>:step==='founderProfile'?<>
      <h2>チームを作成しました</h2>
      <p className="join-selected"><strong>{teamName}</strong></p>
      <button className="primary access-submit" onClick={()=>setProfileOpen(true)}>自分を名簿に登録する</button>
      {profileOpen&&<MemberForm member={null} selfRegistration onClose={()=>setProfileOpen(false)} onSaved={()=>{setProfileOpen(false);const team=teams.find(item=>item.id===currentTeamId.current);if(team)void finishOnboarding(team);else void route(auth.currentUser);}}/>}
    </>:step==='login'?<>
      <h2>{authMode==='register'?'アカウントを作成':authMode==='reset'?'パスワードを再設定':'ログイン'}</h2>
      {authMode==='reset'&&<p className="access-description">登録したメールを受信できる場合に利用できます。</p>}
      <form className="access-form" onSubmit={submitCredentials}>
        <fieldset disabled={busy}>
          <label>メールアドレス<input type="email" required autoComplete="username" inputMode="email" value={email} onChange={e=>setEmail(e.target.value)}/></label>
          {authMode!=='reset'&&passwordField('アプリ用パスワード',password,setPassword,authMode==='register')}
          {authMode==='register'&&<>
            {passwordField('同じパスワードをもう一度入力',confirmation,setConfirmation,true)}
            <label>ニックネーム<input required autoComplete="nickname" maxLength={NICKNAME_LIMIT} value={nickname} onChange={e=>setNickname(e.target.value)}/></label>
            <p className="access-help">パスワードは8文字以上。メールは卒業後も受信できるアドレスがおすすめです。</p>
          </>}
        </fieldset>
        <button className="primary access-submit" disabled={busy}>{busy?'確認しています…':authMode==='register'?'登録して確認メールを送る':authMode==='reset'?'再設定メールを送る':'ログイン'}</button>
      </form>
      <div className="email-auth-links">
        {authMode!=='login'&&<button className="text-button" disabled={busy} onClick={()=>changeMode('login')}>ログインに戻る</button>}
        {authMode==='login'&&<>
          <button className="secondary access-submit" disabled={busy} onClick={()=>changeMode('register')}>アカウントを作成</button>
          <button className="text-button" disabled={busy} onClick={()=>changeMode('reset')}>パスワードを忘れた</button>
        </>}
      </div>
    </>:step==='verify'?<><h2>メールアドレスを確認</h2><p className="access-description"><strong className="access-email">{user?.email}</strong>へ届いた確認メールのリンクを開いてください。確認が完了するまで記録は閲覧できません。</p><button className="primary access-submit" disabled={busy} onClick={()=>void verifyEmail()}>メールを確認したので次へ</button><button className="text-button firebase-reset" disabled={busy} onClick={()=>void verifyEmail(true)}>確認メールを再送</button><p className="access-help">初回の確認後、通常のログインではメール受信は不要です。</p></>:step==='join'&&joiningTeam?<JoinChoice key={joiningTeam.id+user?.uid} userUid={user?.uid||''} teamName={joiningTeam.name} onBackToLookup={()=>{setJoiningTeam(null);setPhrase('');setStep('teamCode');}}
      onJoined={()=>finishOnboarding(joiningTeam)}/>:<><h2>入場を確認してください</h2><button className="primary access-submit" onClick={retryAdmission}>入場情報を再確認</button>{retryTeam.current&&<button className="text-button firebase-reset" onClick={()=>void route(auth.currentUser)}>チーム選択に戻る</button>}</>}
    {notice&&<p className="access-notice" role="status">{notice}</p>}{error&&<p className="access-error" role="alert">{error}</p>}{user&&step!=='loading'&&<button className="text-button firebase-reset" disabled={busy} onClick={()=>void logout()}>別のアカウントを使う・ログアウト</button>}
  </section></div><footer className="access-footer">SHUTTLE NOTE <span>記録が、次の一歩になる。</span></footer></div>;
}
const root=import.meta.hot?.data.root??createRoot(document.getElementById('root')!);
if(import.meta.hot)import.meta.hot.data.root=root;
root.render(<Suspense fallback={<div className="loading-panel" role="status">画面を読み込んでいます…</div>}><Gate/></Suspense>);
