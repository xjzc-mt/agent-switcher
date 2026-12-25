const { contextBridge, ipcRenderer } = require('electron');
const now = new Date().toISOString();
function snapshot(email, used, weekly) {
  return { available:true, account:email, plan:'plus', state:'ok', checkedAt:now, fetchedAt:now, quota:{ primaryWindow:{usedPercent:used,windowMins:300,resetsAt:Math.floor(Date.now()/1000)+7200}, secondaryWindow:{usedPercent:weekly,windowMins:10080,resetsAt:Math.floor(Date.now()/1000)+360000} } };
}
const names = ['个人主力', '工作账号', '团队账号', '备用账号'];
const profiles = names.map((name,i)=>({name,isActive:i===0,meta:{email:`account-${i+1}@example.test`,savedAt:now,snapshot:snapshot(`account-${i+1}@example.test`,[18,67,90,45][i],[35,52,60,21][i])}}));
profiles[0].meta.snapshot.quota.credits={balance:'12.5'};
profiles[1].meta.snapshot.quota.credits={balance:'4.2'};
const data = [{id:'codex',label:'Codex',active:names[0],status:profiles[0].meta.snapshot,profiles}, {id:'agy',label:'Antigravity',status:{available:false,state:'unsupported',extra:'仅管理文件凭据；切换后请重启 Antigravity'},profiles:[]}, {id:'claude',label:'Claude',management:{quota:true,storage:'file',canSaveCurrent:true,isolatedLogin:false},status:{available:false,state:'signed-out'},profiles:[]}];
const autoStartup = process.argv.includes('--test-auto-refresh');
let settings = { showResetTimes: true, openPrivateLogin:true, passwordlessExport:false, liveRefreshInterval:autoStartup ? '1m' : 'manual', spareRefreshInterval:autoStartup ? '5m' : 'manual' };
if (!autoStartup) profiles.forEach(p => { p.meta.snapshot.checkedAt = new Date(0).toISOString(); });
let failNextSettings = false;
contextBridge.exposeInMainWorld('settingsTestApi', { failNext: () => { failNextSettings = true; } });
const calls = [];
let trayConfirmation, cancelApply;
let appUpdateState = (() => { try { return JSON.parse(sessionStorage.getItem('fixtureAppUpdateState')); } catch { return null; } })() || { currentVersion: '1.0.0', status: 'idle', autoCheck: true, autoDownload: true };
let appUpdateFailure;
const appUpdateListeners = new Set();
function setAppUpdateState(value) {
  appUpdateState = { ...appUpdateState, ...value };
  for (const listener of appUpdateListeners) listener(appUpdateState);
  return appUpdateState;
}
function recordAppUpdate(method, value) {
  calls.push({ method: `update-${method}`, value });
  if (appUpdateFailure) { const message = appUpdateFailure; appUpdateFailure = undefined; throw new Error(message); }
  return value ? setAppUpdateState(value) : { ok: true };
}
contextBridge.exposeInMainWorld('appUpdateTestApi', {
  setState: setAppUpdateState,
  failNext: message => { appUpdateFailure = message; },
  listenerCount: () => appUpdateListeners.size,
});
let browserLogin, loginSequence = 0;
let blockNextSave=false, releaseSave;
contextBridge.exposeInMainWorld('loginTestApi', {
 complete(email) { browserLogin = {...browserLogin, ready:true, account:email, email}; },
 expire(name) { const p=data[0].profiles.find(p=>p.name===name);p.meta.snapshot={...p.meta.snapshot,state:'expired',authExpired:true}; },
 blockSave() { blockNextSave=true; },
 releaseSave() { releaseSave?.(); },
});
let importMode = 'plain';
const importItems = [{key:'codex/import-A',agent:'codex',profile:'import-A',email:'import-a@example.test'},{key:'codex/import-B',agent:'codex',profile:'import-B',email:'import-b@example.test'}];
let credentialBatch,credentialPreviewId=0;
let blockNextRefresh = false, releaseRefresh, failNextRefresh = false, nextRefreshCredit;
let refreshBarrier, releaseRefreshBarrier;
let reuseNextRefresh = false;
let deferredRefreshNote;
let blockNextRename=false,releaseRename;
let pendingCredentialUpdate;
let failNextDelete=false,blockNextDelete=false,releaseDelete;
let failNextDeletePreview=false,blockNextDeletePreview=false,releaseDeletePreview,logoutUnsupported;
const deletionPreviews=new Map(),fixtureAliases=new Map();
let deletePreviewId=0;
contextBridge.exposeInMainWorld('providerTestApi', {
  native:(activeSnapshotAt=now)=>{
    const make=(email,plan)=>({available:true,account:email,plan,state:'ok',checkedAt:now,fetchedAt:now,quota:{buckets:
      ['Gemini','Claude / GPT','Gemini 4 Argon'].map((label,i)=>({id:label,label,windows:(i===2?[10080]:[300,10080]).map(windowMins=>({windowMins,usedPercent:i===1?51:0,resetsAt:Math.floor(Date.now()/1000)+7200}))}))}});
    data[1].management={quota:true,storage:'keychain',canSaveCurrent:true,isolatedLogin:true};
    delete data[1].switchUnsupported;
    data[1].profiles=['Google A','Google B'].map((name,i)=>({name,isActive:!i,meta:{email:`google-${i}@example.test`,snapshot:make(`google-${i}@example.test`,i?'Google AI Pro':'Google AI Ultra')}}));
    data[1].active='Google A';data[1].status=data[1].profiles[0].meta.snapshot;
    Object.assign(data[1].status, { fetchedAt: activeSnapshotAt, checkedAt: activeSnapshotAt });
  },
  cli: (state, version) => { Object.assign(data[1].management, {
    cliStatus:{state,version},
    cliGuide: state === 'missing' ? { shell: '终端', command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' }
      : state === 'outdated' ? { shell: '终端', command: 'agy update' } : undefined,
    quota:state==='ready', isolatedLogin:state==='ready',
    loginLabel:state==='ready'?undefined:'打开 Antigravity 登录',
  }); },
  desktopLogin: email => {
    data[1].profiles.forEach(p=>p.isActive=p.meta.email===email);
    data[1].active=data[1].profiles.find(p=>p.isActive)?.name;
    data[1].status={available:true,state:'unverified',account:email};
  },
  setup:()=>{
    data[1].management={quota:false,storage:'unified',canSaveCurrent:false,notice:'Antigravity 2.x 已统一 App、CLI 与 IDE 登录。旧版凭据仅作备份，请在官方客户端切换账号。',loginLabel:'打开 Antigravity',loginHint:'在官方客户端中查看或更改登录账号。'};
    data[1].switchUnsupported='共用认证暂不支持文件切换';
    data[1].profiles=[{name:'旧版账号备份',meta:{email:'google@example.test',snapshot:{available:true,state:'unverified'}}}];
  },
});
contextBridge.exposeInMainWorld('accountTestApi',{
  cancelApply:()=>{cancelApply=true;},
  trayConfirmation: value => { trayConfirmation=value; },
  proTiers:()=>{['promax','prolite','pro','promax'].forEach((plan,i)=>profiles[i].meta.snapshot.plan=plan);},
  officialExpiry:(name,date,monthly,anchorDay)=>{const t=name?profiles.find(p=>p.name===name):data[0];t.officialExpiresAt=date;if(monthly===undefined)delete t.officialMonthly;else t.officialMonthly=monthly;if(anchorDay===undefined)delete t.officialAnchorDay;else t.officialAnchorDay=anchorDay;},
  failDelete:()=>{failNextDelete=true;},
  blockDelete:()=>{blockNextDelete=true;},
  releaseDelete:()=>releaseDelete?.(),
  failDeletePreview:()=>{failNextDeletePreview=true;},
  blockDeletePreview:()=>{blockNextDeletePreview=true;},
  releaseDeletePreview:()=>releaseDeletePreview?.(),
  logoutUnsupported:reason=>{logoutUnsupported=reason;},
  alias:(name,alias)=>{const p=data[0].profiles.find(p=>p.name===name);fixtureAliases.set(alias,name);data[0].profiles.push({...p,name:alias,isActive:false,meta:{...p.meta}});},
});
contextBridge.exposeInMainWorld('nameTestApi',{
  blockNext:()=>{blockNextRename=true;},
  release:()=>releaseRename?.(),
});
let statusReads = 0, failStatusReads = false, statusBarrier, releaseStatusBarrier, refreshSources = [], staggerTestEnabled = false;
contextBridge.exposeInMainWorld('refreshTestApi', {
  staggerEnabled:()=>staggerTestEnabled,
  setStaggerEnabled:v=>{staggerTestEnabled=!!v;},
  sources:()=>refreshSources,
  clearSources:()=>{refreshSources=[];},
  blockAll:()=>{refreshBarrier=new Promise(resolve=>{releaseRefreshBarrier=resolve;});},
  releaseAll:()=>{refreshBarrier=undefined;releaseRefreshBarrier?.();releaseRefreshBarrier=undefined;},
  reuseNext:()=>{reuseNextRefresh=true;},
  deferNext:(note='客户端正在运行，暂不验证新凭据',reason='client-renewal')=>{deferredRefreshNote={note,reason};},
  statusReads:()=>statusReads,
  failStatusReads:value=>{failStatusReads=value;},
  blockStatusReads:()=>{statusBarrier=new Promise(resolve=>{releaseStatusBarrier=resolve;});},
  releaseStatusReads:()=>{statusBarrier=undefined;releaseStatusBarrier?.();releaseStatusBarrier=undefined;},
  stageCurrent:(candidateAge,liveAge)=>{
    const agent=data[0], profile=agent.profiles.find(p=>p.isActive);
    agent.status={...agent.status,checkedAt:new Date(Date.now()-liveAge).toISOString()};
    profile.meta.snapshot={...profile.meta.snapshot,available:true,state:'unverified',
      checkedAt:new Date(Date.now()-candidateAge).toISOString()};
  },
  unreadableCurrent:()=>{
    data[0].profiles.find(p=>p.isActive).meta.snapshot={available:false,state:'error'};
  },
  expireAll:()=>{for(const p of data[0].profiles)p.meta.snapshot.checkedAt=new Date(Date.now()-600000).toISOString();data[0].status.checkedAt=new Date(Date.now()-600000).toISOString();},
  ageSnapshots:(ageMs=600000)=>{for(const p of data[0].profiles){p.meta.snapshot.fetchedAt=new Date(Date.now()-ageMs).toISOString();p.meta.snapshot.checkedAt=p.meta.snapshot.fetchedAt;}},
  failNext:()=>{failNextRefresh=true;},
  nextCredit:balance=>{nextRefreshCredit=balance;},
});
contextBridge.exposeInMainWorld('testApi', {calls:()=>calls, clearInjection:()=>{profiles[2].meta.snapshot.plan='plus';}, setImportMode:value=>{importMode=value;}, blockNextRefresh:name=>{blockNextRefresh=name || true;}, releaseRefresh:()=>releaseRefresh?.(), spendingCredits:()=>{ const activity={lastDecreaseAt:new Date().toISOString(),previousBalance:'12.5',currentBalance:'11.5'}; profiles[0].meta.snapshot.creditActivity=activity; profiles[0].meta.snapshot.quota.credits.balance='11.5'; profiles[1].meta.snapshot.creditActivity={...activity,previousBalance:'4.2',currentBalance:'3.2'}; profiles[1].meta.snapshot.quota.credits.balance='3.2'; }, rename:()=>{data[0].profiles[2].name="O'Reilly & <team>";}, inject:()=>{data[0].profiles[2].meta.snapshot.plan='<img src=x onerror="window.injected=true">';}});
async function fixtureDashboard(retry) {
   statusReads++;
   if (retry === true) calls.push({ method: 'recheck-login' });
   if (statusBarrier) await statusBarrier;
   if(failStatusReads)throw new Error('模拟账号列表读取失败');
   const parseMins = value => value === 'manual' ? Infinity : Math.max(1, Math.min(1440, Number.parseInt(value, 10) || 5));
   const live = parseMins(settings.liveRefreshInterval), spare = parseMins(settings.spareRefreshInterval);
   const deadlines = (s, minutes, spare = false) => {
     if (s?.available===false || s?.accessRestricted || !Number.isFinite(minutes)) return {refreshAt:Infinity,hotRefreshAt:Infinity};
     const base = Date.parse(s?.checkedAt||now)+minutes*60000;
     return { refreshAt:base, hotRefreshAt:base };
   };
   return data.map(a=>({...a,refreshPeriods:{live:live*60000,spare:spare*60000},...deadlines(a.status,live,false),
     profiles:a.profiles.map(p=>({...p,...deadlines(p.meta.snapshot,p.isActive?live:spare,!p.isActive)}))}));
}
contextBridge.exposeInMainWorld('api', {
 getQuotaPaused: async () => false,
 onQuotaPower: cb => { ipcRenderer.on('quota-power', (_event, paused) => cb(paused)); },
 onAppQuitState: cb => { ipcRenderer.on('app-quit-state', (_event, state) => cb(state)); },
 onQuotaOpen: cb => { ipcRenderer.on('quota-open', (_event, platform) => cb(platform)); },
 ...(process.argv.includes('--test-tray-menu') && {
   updateTray: state => ipcRenderer.send('fixture-tray-state', state),
   replyTraySwitch: (request, result) => ipcRenderer.send('fixture-tray-reply', request, result),
   onTrayCommand: callback => { ipcRenderer.on('tray-command', (_event, command) => callback(command)); },
   trayReady: () => {},
 }),
 setSidebarLayout:async(collapsed,width)=>process.argv.includes('--test-window-layout')?ipcRenderer.invoke('test-window-layout',collapsed,width):contextBridge.executeInMainWorld({func:sidebarWidth=>({minWidth:AccountLayout.minimumWidth(sidebarWidth),minHeight:620}),args:[collapsed?56:width]}),
 getStatus:fixtureDashboard,
 recheckAntigravityCli:async()=>{calls.push({method:'recheck-agy'});return fixtureDashboard();},
 copyAntigravityCli:async(mode)=>{calls.push({method:'copy-agy-cli',mode});return {ok:true};},
 getSettings:async()=>settings,
 saveSettings:async(value)=>{
   if(failNextSettings){failNextSettings=false;throw new Error('模拟设置保存失败');}
   settings=value; calls.push({method:'settings',value}); return settings;
 },
 copyCleanupPrompt:async()=>{calls.push({method:'copy-cleanup'});return {ok:true};},
 getAppUpdateState: async () => appUpdateState,
 onAppUpdateState: callback => { appUpdateListeners.add(callback); return () => appUpdateListeners.delete(callback); },
 checkAppUpdates: async () => recordAppUpdate('check', { status: 'unavailable', message: '暂未取得可用版本', lastCheckedAt: Date.now() }),
 downloadAppUpdate: async () => recordAppUpdate('download', { status: 'downloading', progress: 0, message: '' }),
 cancelAppUpdate: async () => recordAppUpdate('cancel', { status: 'available', progress: undefined }),
 installAppUpdate: async () => recordAppUpdate('install'),
 setAutoUpdateCheck: async enabled => recordAppUpdate('auto', { autoCheck: enabled }),
 setAutoUpdateDownload: async enabled => recordAppUpdate('auto-download', { autoDownload: enabled }),
 openProjectPage: async () => recordAppUpdate('project'),
 previewDroppedImport: async (file, agent) => {
   calls.push({ method:'drop-import', file: file.name, agent });
   return { id:'encrypted', needsPassword:true, fileName:file.name };
 },
 importRefreshTokens: async (_text,id) => {
   calls.push({ method:'import-tokens', id });
   return { imported:[id+'/test-token'], skipped:[] };
 },
 previewImport:async(kind,agent,profile)=>{
   if (profile) {
     calls.push({method:'preview-update',id:agent,name:profile,source:'file'});
     pendingCredentialUpdate={id:agent,name:profile};
     return {id:'update-preview',updating:true,profile,items:[{key:`${agent}/${profile}`,agent,profile}]};
   }
   calls.push({method:'preview-import',kind,agent});
   if(importMode==='canceled')return {canceled:true};
   if(kind==='credentials'||importMode.startsWith('batch')){
     const initial=importItems.map((item,i)=>({...item,profile:['个人备用','工作备用'][i],state:'ready',fileName:'账号合集.json',sourceIndex:i+1}));
     if(importMode==='batch'||importMode==='batch-update'||importMode==='batch-update-busy')initial.push({key:'duplicate',agent:'codex',profile:'duplicate',email:'saved@example.test',fileName:'账号合集.json',sourceIndex:3,state:'duplicate',duplicate:{key:'codex/个人主力',profile:'个人主力',source:'pool'}},{key:'broken',profile:'',fileName:'账号合集.json',sourceIndex:4,state:'error',error:'格式无法识别'});
     if(importMode==='batch-update'||importMode==='batch-update-busy')Object.assign(initial[0],{profile:data[0].profiles[1].name,email:data[0].profiles[1].meta.email,state:'update'});
     credentialBatch=initial;
     return {id:'credentials-'+(++credentialPreviewId),kind:'credentials',items:credentialBatch};
   }
   return importMode==='encrypted'?{id:'encrypted',needsPassword:true,fileName:'test-backup.ags'}:{id:'preview',items:importItems};
 },
 unlockImport:async(id,password)=>{calls.push({method:'unlock-import',id}); return password==='test-password'?{id:'preview',items:importItems,skippedProfiles:1}:{ok:false,error:'密码不正确'};},
 previewCredentials:async(text,id)=>{calls.push({method:'preview-credentials',id}); try{ const value=JSON.parse(text); if(!value.tokens?.refresh_token) throw new Error();credentialBatch=[{key:`${id}/pasted`,agent:id,profile:'pasted',email:'pasted@example.test',state:'ready'}];return {id:'credentials-'+(++credentialPreviewId),kind:'credentials',items:credentialBatch}; }catch{return {ok:false,error:'请提供完整的客户端凭据 JSON'};}},
 commitImport:async(id,keys,names)=>{
   calls.push({method:'import',id,keys,names});
   if(id.startsWith('credentials-')){
     const updated=keys.filter(key=>credentialBatch.find(x=>x.key===key)?.state==='update').map(key=>'codex/'+names[key]);
     for(const key of updated){const p=data[0].profiles.find(p=>p.name===key.slice(6));p.meta.snapshot={...p.meta.snapshot,state:'unverified',authExpired:false};}
     const warnings=importMode==='batch-update-busy'?['新凭据已保存，客户端当前仍在使用旧登录；请点击「应用新凭据」或切换到此账号使其生效。']:undefined;
     return {imported:keys.filter(key=>credentialBatch.find(x=>x.key===key)?.state!=='update').map(key=>'codex/'+names[key]),updated,skipped:credentialBatch.filter(x=>x.state==='duplicate').map(x=>({key:x.key,existing:x.duplicate.key})),failed:credentialBatch.filter(x=>x.state==='error'),...(warnings?{warnings}:{})};
   }
   const duplicateKeys=importMode==='duplicates'?keys:[];return {imported:keys.filter(key=>!duplicateKeys.includes(key)),skipped:duplicateKeys.map(key=>({key,existing:'codex/already-saved'}))};
 },
 previewCredentialUpdate:async(id,name,text)=>{
   calls.push({method:'preview-update',id,name,source:text===undefined?'file':'paste'});
   if(text!==undefined){try{const value=JSON.parse(text);if(value.tokens?.account_id!=='matching')return {ok:false,error:'凭据不属于此账号或工作区，未进行更新'};}catch{return {ok:false,error:'请提供完整的客户端凭据 JSON'};}}
   pendingCredentialUpdate={id,name};return {id:'update-preview',updating:true,profile:name,items:[{key:`${id}/${name}`,agent:id,profile:name}]};
 },
 commitCredentialUpdate:async()=>{
   const {id,name}=pendingCredentialUpdate;calls.push({method:'update',id,name});
   const a=data.find(a=>a.id===id),p=a.profiles.find(p=>p.name===name);
   p.meta.snapshot={...p.meta.snapshot,state:'unverified',authExpired:false};if(p.isActive)a.status=p.meta.snapshot;
   pendingCredentialUpdate=undefined;
   if(p.isActive && cancelApply) {
     p.isActive=false; a.active=undefined; a.pendingSyncProfile=name;
     return {ok:true,agent:id,profile:name,warning:'新凭据已保存，客户端当前仍在使用旧登录；请点击「应用新凭据」或切换到此账号使其生效。'};
   }
   return {ok:true,agent:id,profile:name};
 },
 cancelImport:async()=>{calls.push({method:'cancel-import'});},
 refreshAccount:async(id,name,force,source)=>{
   if(typeof force!=='boolean')throw new Error('force must be a boolean');
   calls.push({method:'refresh',id,name,force});
   refreshSources.push({id,name,force,source});
   if(refreshBarrier)await refreshBarrier;
   if(blockNextRefresh===true || blockNextRefresh===name){blockNextRefresh=false;await new Promise(resolve=>{releaseRefresh=resolve;});releaseRefresh=undefined;}
   if(failNextRefresh){failNextRefresh=false;return {ok:false,error:'fixture query failed'};}
   const agent=data.find(a=>a.id===id);
   const status=agent.profiles.find(p=>p.name===name)?.meta.snapshot || agent.status;
   if(reuseNextRefresh){reuseNextRefresh=false;return status;}
   status.checkedAt=new Date().toISOString();
   if(deferredRefreshNote){
     status.state='unverified';
     status.unverifiedReason=deferredRefreshNote.reason;
     status.extra=deferredRefreshNote.note;
     deferredRefreshNote=undefined;
     return status;
   }
   if(status.state==='unverified'){status.state='ok';status.authExpired=false;delete status.extra;delete status.unverifiedReason;}
   status.fetchedAt=status.checkedAt;
   if(nextRefreshCredit!==undefined){status.quota.credits={balance:nextRefreshCredit};nextRefreshCredit=undefined;}
   return status;
 },
 loginStatus:async id=>{
   const status=((id==='codex'||data.find(a=>a.id===id)?.management?.isolatedLogin) && browserLogin) || {ready:true,account:data[1].management?.cliStatus && id==='agy' ? data[1].status.account : 'new@example.test'};
   if(!status.updateProfile){
     const existing=data.find(a=>a.id===id)?.profiles.find(p=>p.meta.email===status.email);
     return {...status,existingProfile:existing?.name,existingProfileUpdatable:existing?.meta.snapshot?.state==='expired'};
   }
   const profile=data[0].profiles.find(p=>p.name===status.updateProfile);
   return {...status,matchesTarget:status.email===profile?.meta.email};
 },
 saveProfile:async(id,name,attempt)=>{
   calls.push({method:'save',id,name,attempt});
   if(blockNextSave){blockNextSave=false;await new Promise(resolve=>{releaseSave=resolve;});releaseSave=undefined;}
   const existing=data.find(a=>a.id===id)?.profiles.find(p=>p.meta.email===browserLogin?.email&&p.meta.snapshot?.state==='expired');
   if(existing)existing.meta.snapshot={...existing.meta.snapshot,state:'unverified',authExpired:false};
   if(id==='agy'&&!existing) {
     const email=data[1].management.isolatedLogin ? browserLogin?.ready && browserLogin.email : data[1].status.account;
     if(email)data[1].profiles.push({name,meta:{email,snapshot:{available:true,account:email,state:'unverified'}}});
   }
   browserLogin=undefined;return {ok:true,...(existing?{updated:true,profile:existing.name}:{})};
 },
 updateFromLogin:async(id,name,attempt)=>{
   const a=data.find(a=>a.id===id),p=a.profiles.find(p=>p.name===name);
   if(!browserLogin?.ready||browserLogin.attempt!==attempt||browserLogin.updateProfile!==name||browserLogin.email!==p.meta.email)return {ok:false,error:'登录账号不匹配'};
   calls.push({method:'update-login',id,name,attempt});
   p.meta.snapshot={...p.meta.snapshot,state:'unverified',authExpired:false};if(p.isActive)a.status=p.meta.snapshot;
   browserLogin=undefined;return {ok:true,agent:id,profile:name};
 },
 renameProfile:async(id,oldName,newName)=>{calls.push({method:'rename',id,oldName,newName});if(blockNextRename){blockNextRename=false;await new Promise(resolve=>{releaseRename=resolve;});releaseRename=undefined;}const agent=data.find(a=>a.id===id),profile=agent.profiles.find(p=>p.name===oldName);if(agent.profiles.some(p=>p!==profile&&p.name===newName))return {ok:false,error:'该名称已被使用'};profile.name=newName;if(profile.meta.label)profile.meta.label=newName;if(agent.active===oldName)agent.active=newName;return {ok:true,name:newName};},
 setProfileSubscription:async(id,name,subscription)=>{calls.push({method:'subscription',id,name,subscription});const agent=data.find(a=>a.id===id),profile=agent.profiles.find(p=>p.name===name);if(subscription===null)delete profile.meta.subscription;else profile.meta.subscription=subscription;return {ok:true,subscription:profile.meta.subscription};},
 useProfile:async(id,name,source,decision)=>{
   if(source==='tray' && trayConfirmation && decision?.token!==trayConfirmation.token) return {confirmation:trayConfirmation};
   calls.push({method:'switch',id,name,...(decision?{decision}:{})});
   if(cancelApply){cancelApply=false;return {canceled:true};}
   const a=data.find(a=>a.id===id); delete a.pendingSyncProfile; a.profiles.forEach(p=>p.isActive=p.name===name);
   a.active=name; a.status=a.profiles.find(p=>p.isActive).meta.snapshot;
   return {ok:true,clientRestartError:decision && '账号已切换，请手动打开客户端'};
 },
 previewDeleteProfile:async(agent,name)=>{
   calls.push({method:'preview-delete',agent,name});
   if(blockNextDeletePreview){blockNextDeletePreview=false;await new Promise(resolve=>{releaseDeletePreview=resolve;});releaseDeletePreview=undefined;}
   if(failNextDeletePreview){failNextDeletePreview=false;return {ok:false,error:'模拟范围核对失败'};}
   const a=data.find(a=>a.id===agent),identity=fixtureAliases.get(name)||name;
   const profiles=a.profiles.filter(p=>(fixtureAliases.get(p.name)||p.name)===identity).map(p=>p.name);
   if(!profiles.includes(name))return {ok:false,error:'账号不存在'};
   const preview={id:String(++deletePreviewId),profiles:[name],current:profiles.length===1 && a.active===name,logoutUnsupported};
   deletionPreviews.set(preview.id,{...preview,agent,name});return preview;
 },
 deleteProfile:async(id,name,options)=>{
   calls.push({method:'delete',id,name,options});
   const preview=deletionPreviews.get(options?.previewId);
   if(!preview||preview.agent!==id||preview.name!==name)return {ok:false,error:'请重新核对删除范围'};
   if(blockNextDelete){blockNextDelete=false;await new Promise(resolve=>{releaseDelete=resolve;});releaseDelete=undefined;}
   if(failNextDelete){failNextDelete=false;return {ok:false,error:'模拟删除失败'};}
   const a=data.find(a=>a.id===id);a.profiles=a.profiles.filter(p=>!preview.profiles.includes(p.name));if(preview.profiles.includes(a.active))a.active=undefined;
   if(options.logout)a.status={available:false,state:'signed-out'};
   deletionPreviews.delete(preview.id);
   return {ok:true,removed:preview.profiles,loggedOut:options.logout};
 }, exportProfiles:async(items,options)=>{
   const mode=typeof options==='object'&&options?.mode?options.mode:'encrypted';
   const count=mode==='rt'?items.filter(({agent,profile})=>!data.find(a=>a.id===agent)?.profiles.find(p=>p.name===profile)?.meta?.snapshot?.relay).length:items.length;
   calls.push({method:'export',items,options});
   return {ok:true,mode,count};
 },
 launchLogin:async(id,mode='open',seenAttempt,updateProfile)=>{
   if((id==='codex'||data.find(a=>a.id===id)?.management?.isolatedLogin) && (!browserLogin || browserLogin.ready || browserLogin.updateProfile!==updateProfile)) browserLogin={attempt:++loginSequence,ready:false,isolated:true,account:'等待浏览器登录',updateProfile};
   calls.push({method:'login',id,mode,attempt:browserLogin?.attempt,updateProfile});
   return {ok:true,message:mode==='copy'||(mode==='private'&&!settings.openPrivateLogin)?'链接已复制，可在本机无痕窗口中打开':mode==='private'?'已打开无痕窗口，请完成登录':'已打开浏览器，登录后即可保存账号'};
 },
 restartClient:async()=>({canceled:true}),cancelLogin:async()=>{browserLogin=undefined;return {ok:true};},
 ...(process.argv.includes('--test-relay') && Object.fromEntries(
   ['getStatus','refreshAccount','addRelay','probeRelay','editRelay','saveCurrentRelay','previewDeleteProfile','restartClient','useProfile'].map(method =>
     [method,(...args)=>ipcRenderer.invoke('fixture-relay',method,...args)]))),
});
