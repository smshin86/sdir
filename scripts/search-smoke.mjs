import fixtures from './test-fixtures.cjs';
import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import assert from 'node:assert/strict';import readline from 'node:readline';import {spawn,spawnSync} from 'node:child_process';
const uacWait=Math.max(120000,Math.min(Number(process.env.SDIR_UAC_WAIT_MS)||600000,1200000));
const live=process.argv.includes('--live'),acl=process.argv.includes('--acl'),compactStatus=process.argv.includes('--compact-status'),toolbar=process.argv.includes('--toolbar');
if([live,acl,compactStatus,toolbar].filter(Boolean).length>1)throw Error('Run the search journeys separately');
const source=path.resolve(process.argv[2]||'dist/SDIR.exe'),root=fixtures.create('sdir-audit-'),out=path.resolve(process.env.SDIR_SEARCH_JOURNEY_OUTPUT||'docs/task-id/live-search');fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(root,'.sdir-benchmark'),'owned');const exe=path.join(root,'SDIR.exe');fs.copyFileSync(source,exe);
const folder=path.join(root,'scope'),other=path.join(root,'outside'),profile=path.join(root,'profile');for(const p of[folder,other,profile,path.join(folder,'자료')])fs.mkdirSync(p);for(let i=0;i<240;i++)fs.writeFileSync(path.join(folder,`bulk-${String(i).padStart(3,'0')}.txt`),`payload-${i}`);for(const [n,t] of [['회의록-🙂.txt','unicode'],['notes.TXT','case'],['자료/보고서.txt','nested'],['자료/기획 제안.pdf','pdf']])fs.writeFileSync(path.join(folder,n),t);fs.writeFileSync(path.join(other,'outside-only.txt'),'outside');fs.writeFileSync(path.join(folder,'hidden-only.txt'),'hidden');const attr=spawnSync('attrib',['+h',path.join(folder,'hidden-only.txt')],{encoding:'utf8'});assert.equal(attr.status,0);
const units=p=>Array.from({length:p.length},(_,i)=>p.charCodeAt(i));fs.writeFileSync(path.join(profile,'settings.json'),JSON.stringify({version:1,layout:2,theme:compactStatus?'dark':'system',panes:[folder,other,other,other].map(p=>[units(p)]),favorites:[],tree_follow:false,tree_open:false}));
const report={executable:source,sha256:crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex'),fixture:root,checks:[]},pause=ms=>new Promise(r=>setTimeout(r,ms));let app,ws,helper,helperRecord,crashProxy,manualFixtureFile,id=0;const pending=new Map();
function windowsPathWithin(root,candidate){const relative=path.win32.relative(root,candidate);return relative===''||(!path.win32.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith(`..${path.win32.sep}`));}
let powerShellPath;
function windowsPowerShellPath(){if(powerShellPath)return powerShellPath;const systemRoot=process.env.SystemRoot||process.env.SYSTEMROOT;if(!systemRoot||!path.win32.isAbsolute(systemRoot))throw Error('SystemRoot must be an absolute Windows path');const root=path.win32.resolve(systemRoot),candidate=path.win32.resolve(root,'System32','WindowsPowerShell','v1.0','powershell.exe');if(!windowsPathWithin(root,candidate))throw Error('Windows PowerShell path is outside SystemRoot');let actualRoot,actualExe;try{actualRoot=path.win32.resolve(fs.realpathSync.native(root));actualExe=path.win32.resolve(fs.realpathSync.native(candidate));}catch{throw Error('Cannot verify the SystemRoot Windows PowerShell executable');}if(!windowsPathWithin(actualRoot,actualExe)||!fs.statSync(actualExe).isFile())throw Error('Windows PowerShell is not a verified file below SystemRoot');powerShellPath=actualExe;return powerShellPath;}
function runPowerShellSync(role,args,options){const executable=windowsPowerShellPath(),result=spawnSync(executable,args,options),entry={role,executable,errorCode:result.error?.code??null,status:result.status??null,signal:result.signal??null};(report.powerShell??=[]).push(entry);if(result.error)throw Error(`${role}: PowerShell spawn error.code=${entry.errorCode}; status=${entry.status}`);if(result.status!==0)throw Error(`${role}: PowerShell process exited status=${entry.status}; signal=${entry.signal}`);return result;}
async function until(fn,label,timeout=20000){const t=performance.now();while(performance.now()-t<timeout){if(await fn())return;await pause(40);}throw Error('Timeout: '+label);}
function cdp(method,params={}){return new Promise((resolve,reject)=>{const key=++id,timer=setTimeout(()=>{pending.delete(key);reject(Error('CDP '+method));},10000);pending.set(key,{resolve,reject,timer});ws.send(JSON.stringify({id:key,method,params}));});}
async function evaluate(expression){const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;}
async function key(key,modifiers=0){const special={Enter:13,Escape:27,Home:36,End:35,ArrowUp:38,ArrowDown:40,ArrowLeft:37,ArrowRight:39};const code=key.length===1?'Key'+key.toUpperCase():key,v=special[key]||key.toUpperCase().charCodeAt(0);for(const type of['keyDown','keyUp'])await cdp('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:v,modifiers,...(type==='keyDown'&&!modifiers&&(key.length===1||key==='Enter')?{text:key==='Enter'?'\r':key}:{})});}
async function mouse(selector){let point;await until(async()=>{point=await evaluate(`new Promise(resolve=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return resolve(null);if(!e.matches('.file-row'))e.scrollIntoView({block:'nearest',inline:'nearest'});const a=e.getBoundingClientRect(),key=e.dataset.dragKey;requestAnimationFrame(()=>requestAnimationFrame(()=>{if(!e.isConnected||e.disabled||e.dataset.dragKey!==key)return resolve(null);const b=e.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;resolve(b.width>0&&Math.abs(a.x-b.x)<.25&&Math.abs(a.y-b.y)<.25&&Math.abs(a.width-b.width)<.25&&Math.abs(a.height-b.height)<.25&&e.contains(document.elementFromPoint(x,y))?{x,y}:null)}))})`);return !!point;},'stable visible rAF click target');for(const type of['mousePressed','mouseReleased'])await cdp('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});}


const check=text=>{report.checks.push(text);console.log(text)};
let serial=0;const calls=new Map();let ready,rejectHelperReady;const helperReady=new Promise((resolve,reject)=>{ready=resolve;rejectHelperReady=reject;});let helperErrors='';
async function activationDiagnostics(stage,state,error){const details={stage,error:error?`${error.name||'Error'}: ${error.message||String(error)}`:null,activation:state||null};try{details.native=await native('state');}catch(e){details.nativeError=`${e.name||'Error'}: ${e.message||String(e)}`;}try{details.dom=await evaluate(`(()=>{const visible=e=>{if(!e)return false;const s=getComputedStyle(e),r=e.getBoundingClientRect();return s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0};const q=document.querySelector('#global-query'),a=document.querySelector('.app');return {visibility:document.visibilityState,documentHasFocus:document.hasFocus(),activeTag:document.activeElement?.tagName||null,activeId:document.activeElement?.id||null,appVisible:visible(a),appFocused:!!a&&a.contains(document.activeElement),queryVisible:visible(q),queryFocused:!!q&&document.activeElement===q}})()`);}catch(e){details.domError=`${e.name||'Error'}: ${e.message||String(e)}`;}return details;}
async function activateAndVerify(stage,expectedWindow){let state,error;try{state=await native('activate');}catch(e){error=e;}if(!error&&state?.foreground===true&&state.hwnd===expectedWindow&&state.main_hwnd===expectedWindow&&state.foreground_hwnd===expectedWindow)return state;const details=await activationDiagnostics(stage,state,error);(report.activationFailures??=[]).push(details);throw Error(`Native activation failed at ${stage}; main=${state?.main_hwnd??state?.hwnd??'unknown'} foreground=${state?.foreground_hwnd??'unknown'} expected=${expectedWindow}`);}
async function native(action,extra={}){return new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{calls.delete(id);reject(Error('native '+action+helperErrors));},10000);calls.set(id,{resolve,reject,timer});try{helper.stdin.write(JSON.stringify({id,action,pid:app.pid,...extra})+'\n');}catch(error){calls.delete(id);clearTimeout(timer);reject(error);}});}
async function input(selector,text){await mouse(selector==='#address-0'?'[data-pane="0"] .address-edit':selector);await until(()=>evaluate(`document.activeElement===document.querySelector(\${JSON.stringify(selector)})`),'input focused '+selector);await key('a',2);await cdp('Input.insertText',{text});await until(()=>evaluate(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(text)}`),'input value');}
async function query(text,count,names){await evaluate(`window.__oldSearchSummary=document.querySelector('.results-summary')`);await input('#global-query',text);await until(()=>evaluate(`(()=>{const e=document.querySelector('.results-summary');return e&&e!==window.__oldSearchSummary&&e.querySelector('strong')?.textContent===${JSON.stringify(count+'개 결과')}&&!document.querySelector('.query-wait')&&document.querySelector('#global-query').value===${JSON.stringify(text)}&&${names?`JSON.stringify([...document.querySelectorAll('.search-result strong')].map(e=>e.textContent).sort())===${JSON.stringify(JSON.stringify([...names].sort()))}`:'true'}})()`),'new query result '+text,30000);if(names)assert.deepEqual((await evaluate(`[...document.querySelectorAll('.search-result strong')].map(e=>e.textContent)`)).sort(),[...names].sort());}
async function openSearchSettings(){await mouse('.settings-toggle');await until(()=>evaluate(`!!document.querySelector('.preferences')&&document.querySelectorAll('.preferences .index-actions').length===1&&document.querySelectorAll('.preferences .index-count').length===1`),'index settings in Preferences');assert.equal(await evaluate(`!!document.querySelector('.search-panel .search-index-strip,.search-panel .index-actions,.search-panel .index-count,.search-panel .index-root,.search-panel .index-warning,.search-panel .index-stop,.search-panel .volume-index-start')`),false);assert.equal(await evaluate(`!document.querySelector('.search-panel .search-index-settings')&&!!document.querySelector('.settings-toggle')`),true);assert.equal(await evaluate(`document.querySelector('.search-panel')?.hasAttribute('data-index-host')`),true);}
async function closeSearchSettings(){await mouse('.preferences-heading button');await until(()=>evaluate(`!document.querySelector('.preferences')`),'search settings closed');}
async function index(){await openSearchSettings();await mouse('.preferences .index-actions button.primary');await until(()=>evaluate(`document.querySelector('.preferences .index-count')?.textContent.includes('색인 완료')`),'folder index in Settings');await closeSearchSettings();}
async function address(p){await input('#address-0',p);await key('Enter');await until(()=>evaluate(`document.querySelector('#address-0').value===${JSON.stringify(p)}&&!document.querySelector('[data-pane="0"] button[title="읽기 취소"]')`),'folder navigation');}
async function waitPaths(expected,timeout=15000){const normalized=expected.map(p=>p.toLowerCase()).sort();await until(()=>evaluate(`JSON.stringify([...document.querySelectorAll('.search-result')].map(e=>e.title.toLowerCase()).sort())===${JSON.stringify(JSON.stringify(normalized))}`),'real-time exact paths',timeout);}
async function manualDraftIsClean(query){return evaluate(`(()=>{const input=document.querySelector('#global-query');return input?.value===${JSON.stringify(query)}&&!document.querySelector('.results-summary,.query-wait')&&document.querySelectorAll('.search-result').length===0})()`);}
async function observeManualDraft(query,duration){const deadline=performance.now()+duration;do{assert.equal(await manualDraftIsClean(query),true,'stale manual-search results/loading must not replace the draft');await pause(50);}while(performance.now()<deadline);}
async function waitSearchHost(expression,label){await until(async()=>{const state=await evaluate(`({ready:!!(${expression}),error:document.querySelector('.preferences .index-error')?.textContent||''})`);if(state.error){report.volumeStartFailure=state.error;throw Error('Full-volume search start failed: '+state.error);}return state.ready;},label,uacWait);}
const hostPids=new Set();
async function ownedHosts(){try{if(ws?.readyState!==1)throw Error('closed');const pid=Number(await evaluate(`document.querySelector('.search-panel')?.dataset.indexHost`));if(pid>0)hostPids.add(pid);}catch{}if(!hostPids.size)return[];const code=`@(Get-Process -Id $env:SDIR_TEST_PIDS.Split(',') -ErrorAction SilentlyContinue|Where-Object{$_.ProcessName -match '^SDIR'}|ForEach-Object{@{ProcessId=$_.Id}})|ConvertTo-Json -Compress`;const p=runPowerShellSync('enumerate-owned-search-hosts',['-NoProfile','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{encoding:'utf8',timeout:15000,env:{...process.env,SDIR_TEST_PIDS:[...hostPids].join(',')}});const j=p.stdout.trim()?JSON.parse(p.stdout):[];return Array.isArray(j)?j:[j];}

try{
 helperRecord={role:'native-control-helper',executable:windowsPowerShellPath(),errorCode:null,status:null,signal:null};(report.powerShell??=[]).push(helperRecord);helper=spawn(helperRecord.executable,['-NoProfile','-ExecutionPolicy','Bypass','-File',path.resolve('scripts/performance-native.ps1'),'-OwnedRoot',root],{stdio:['pipe','pipe','pipe']});helper.once('error',e=>{helperRecord.errorCode=e.code??e.name??'unknown';helperRecord.status=helper.exitCode;helperRecord.signal=helper.signalCode;helperErrors+=` PowerShell spawn error.code=${helperRecord.errorCode}; status=${helperRecord.status}`;rejectHelperReady(Error(helperErrors));});helper.once('exit',(status,signal)=>{helperRecord.status=status;helperRecord.signal=signal;});let helperStderrSeen=false;helper.stderr.on('data',()=>{if(!helperStderrSeen){helperStderrSeen=true;helperErrors+=' PowerShell stderr received (content omitted)';}});readline.createInterface({input:helper.stdout}).on('line',line=>{const j=JSON.parse(line);if(j.ready)return ready();const p=calls.get(j.id);if(p){calls.delete(j.id);clearTimeout(p.timer);j.ok?p.resolve(j.value):p.reject(Error(j.error));}});await Promise.race([helperReady,pause(10000).then(()=>{throw Error('native helper start '+helperErrors);})]);
 app=spawn(exe,[],{env:{...process.env,SDIR_PROFILE_DIR:profile,SDIR_DEBUG_PORT:'19421'},stdio:'ignore'});let target;await until(async()=>{try{target=(await(await fetch('http://127.0.0.1:19421/json')).json()).find(p=>p.type==='page');return !!target;}catch{return false;}},'WebView');ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});ws.onmessage=e=>{const j=JSON.parse(e.data),p=pending.get(j.id);if(p){pending.delete(j.id);clearTimeout(p.timer);j.error?p.reject(Error(JSON.stringify(j.error))):p.resolve(j.result);}};
 await until(()=>evaluate(`document.querySelectorAll('.pane[data-auto-watch="ready"]').length===2&&!document.querySelector('button[title="읽기 취소"]')`),'two ready panes');const state=await native('state'),window=state.main_hwnd??state.hwnd;assert(window);assert.equal(state.hwnd,window);await native('resize');await activateAndVerify('before-first-rAF-mouse',window);
 if(toolbar){
   const titleCheck=runPowerShellSync('owned-window-title',['-NoProfile','-Command',`[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Process -Id ${app.pid}).MainWindowTitle`],{encoding:'utf8'});
   const version=fs.readFileSync(new URL('../Cargo.toml',import.meta.url),'utf8').match(/^version = "([0-9.]+)"$/m)?.[1];
   assert(version);
   assert.equal(titleCheck.stdout.trim(),`SDIR ${version} · Windows`);
   await mouse('.layout-switch button[title="4분할"]');
   report.minWindow=await native('resize',{width:980,height:580});
   await until(()=>evaluate("window.innerWidth<=980&&window.innerHeight<=580&&document.querySelectorAll('.pane').length===4"),'minimum four-pane viewport');
   assert.equal(await evaluate("document.querySelector('.app-header').innerText.includes('나의 파일 작업공간')"),false);
   if(!await evaluate("Boolean(document.querySelector('#file-action-bar'))"))await mouse('.action-bar-toggle');
   await until(()=>evaluate("Boolean(document.querySelector('.app-header > #file-action-bar') && !document.querySelector('.workspace #file-action-bar'))"),'toolbar in the application header');
   const panesHeight=await evaluate("document.querySelector('.panes').clientHeight");
   await mouse('#file-action-bar button[aria-label="새 폴더"]');
   await input('.dialog-input','toolbar-new-folder');
   await mouse('.modal-actions .primary');
   await until(()=>fs.existsSync(path.join(folder,'toolbar-new-folder')),'toolbar created an actual folder');
   await mouse('.action-bar-toggle');
   await until(()=>evaluate("!document.querySelector('#file-action-bar') && document.querySelector('.action-bar-toggle').getAttribute('aria-expanded')==='false'"),'hide the file toolbar');
   assert.equal(await evaluate("document.querySelector('.panes').clientHeight"),panesHeight);
   await mouse('.action-bar-toggle');
   await until(()=>evaluate("Boolean(document.querySelector('.app-header #file-action-bar'))"),'restore the file toolbar');
   assert(await evaluate("Array.from(document.querySelectorAll('.pane')).every(p=>{const list=p.querySelector('.list-scroll'),row=list?.querySelector('.file-row');return row&&list.clientHeight>=row.offsetHeight})"));
   check('Version in the native title, real new-folder action, and toolbar toggle preserve all four panes at minimum size');
 }else if(compactStatus){
   await mouse('.layout-switch button[title="4분할"]');
   await until(()=>evaluate(`document.querySelectorAll('.pane[data-auto-watch="ready"]').length===4`),'four ready panes');
   report.minWindow=await native('resize',{width:980,height:580});
   await until(()=>evaluate('window.innerWidth<=980&&window.innerHeight<=580'),'minimum native viewport');
   await mouse('.search-toggle');
   await mouse('.search-resizer');
   for(let i=0;i<14;i++)await key('ArrowLeft');
   await until(()=>evaluate(`(() => {
     const panes=[...document.querySelectorAll('.pane')];
     const sidebarLabels=[...document.querySelectorAll('.tree-follow > span,.network-drive-controls summary')];
     return sidebarLabels.length===2&&sidebarLabels.every(label=>getComputedStyle(label).whiteSpace==='nowrap')&&
       panes.length===4&&panes.every(pane=>{
       const footer=pane.querySelector('.pane-status');
       const text=footer.querySelector('.watch-state');
       const label=document.createRange();label.selectNodeContents(text);
       const list=pane.querySelector('.list-scroll');
       const row=list?.querySelector('.file-row');
       return pane.clientWidth<=145&&text.textContent==='자동 갱신'&&label.getClientRects().length===1&&
         text.scrollWidth<=text.clientWidth&&footer.scrollHeight<=footer.clientHeight&&
         [...footer.querySelectorAll('.pane-item-count,.pane-group-items,.selection-invert')].every(e=>getComputedStyle(e).display==='none')&&
         row&&list.clientHeight>=row.offsetHeight;
     });
   })()`),'compact status displays only one complete line in all four panes');
   const narrow=await cdp('Page.captureScreenshot',{format:'png'});
   fs.writeFileSync(path.join(out,'compact-status-narrow.png'),Buffer.from(narrow.data,'base64'));
   for(let i=0;i<14;i++)await key('ArrowRight');
   await until(()=>evaluate(`Array.from(document.querySelectorAll('.pane')).every(pane=>
     pane.clientWidth>210&&['.pane-item-count','.pane-group-items','.selection-invert'].every(selector=>
       getComputedStyle(pane.querySelector(selector)).display!=='none'))`),'wider panes restore counts and controls');
   check('Four dark panes keep the automatic refresh label readable at the narrowest search width and restore controls when widened');
 }else{
 await mouse('[data-pane="0"] .file-row');await until(()=>evaluate(`document.activeElement===document.querySelector('[data-pane="0"] .list-scroll')`),'list focus');await key('f',10);await until(()=>evaluate(`document.activeElement.id==='global-query'`),'Ctrl+Shift+F focus');await input('#global-query','보고서');assert(!(await evaluate(`!!document.querySelector('.results-summary')`)));check('J39 global shortcut opens built-in search; typing before indexing does not claim results');
 assert.equal(await evaluate(`document.querySelector('.status-message').textContent.includes('색인')`),false,'index guidance belongs in search settings');
 await index();await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='1개 결과'`),'pretyped query executes after indexing');assert.equal(await evaluate(`document.querySelector('.search-result strong').textContent`),'보고서.txt');check('J39 initial scoped recursive index finds pretyped Korean filename in nested folder');
 await query('회의록',1,['회의록-🙂.txt']);await query('NOTES',1,['notes.TXT']);await query('*.pdf',1,['기획 제안.pdf']);await query('ext:pdf',1,['기획 제안.pdf']);check('J39 Unicode/emoji, case-insensitive name, wildcard and extension queries match actual files');
 await query('outside-only',0,[]);await query('hidden-only',0,[]);check('J39 folder search excludes a sibling scope and hidden files');await query('not-existing-unique',0,[]);await query('ext:txt',243);assert.equal(await evaluate(`document.querySelectorAll('.search-result').length`),200);assert(await evaluate(`document.querySelector('.search-panel').textContent.includes('처음 200개')`));check('J39 zero results and broad query preserve total count while limiting displayed rows to 200');
 await input('#global-query','regex:[');await until(()=>evaluate(`!!document.querySelector('.search-panel .search-error')&&!document.querySelector('.query-wait')`),'invalid query error');await input('#global-query','x'.repeat(4097));await until(()=>evaluate(`document.querySelector('.search-panel .search-error')?.textContent.includes('너무 깁니다')&&!document.querySelector('.query-wait')`),'oversized query rejected');await query('보고서',1,['보고서.txt']);assert(!(await evaluate(`!!document.querySelector('.search-panel .search-error')`)));check('J39 invalid query reports an error and valid input recovers');
 await input('#global-query','bulk-');await input('#global-query','회의록');await query('보고서',1,['보고서.txt']);await pause(400);assert.equal(await evaluate(`document.querySelector('.search-result strong').textContent`),'보고서.txt');check('J39 rapid query replacement rejects older results');
 const originalWidth=await evaluate(`document.querySelector('.search-panel').getBoundingClientRect().width`);
 const handle=await evaluate(`(()=>{const h=document.querySelector('.search-resizer'),r=h.getBoundingClientRect();const x=Math.floor(r.left+r.width/2),y=Math.floor(r.top+Math.min(r.height/2,180));return document.elementFromPoint(x,y)===h?{x,y}:null})()`);
 assert(handle,'search resize handle receives pointer input');
 await cdp('Input.dispatchMouseEvent',{type:'mousePressed',...handle,button:'left',buttons:1,clickCount:1});
 await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x:handle.x-80,y:handle.y,button:'left',buttons:1});
 await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x:handle.x-80,y:handle.y,button:'left',buttons:0,clickCount:1});
 await until(()=>evaluate(`document.querySelector('.search-panel').getBoundingClientRect().width>${originalWidth+30}`),'pointer enlarges search');
 const draggedWidth=await evaluate(`document.querySelector('.search-panel').getBoundingClientRect().width`);
 await until(()=>evaluate(`document.activeElement?.matches('.search-resizer')`),'search splitter focus');
 await key('ArrowRight');
 await until(()=>evaluate(`document.querySelector('.search-panel').getBoundingClientRect().width<${draggedWidth}`),'keyboard narrows search');
 assert(await evaluate(`Array.from(document.querySelectorAll('.search-result strong,.search-result span')).every(e=>getComputedStyle(e).whiteSpace==='normal'&&getComputedStyle(e).overflowWrap==='anywhere'&&e.scrollWidth<=e.clientWidth+1)`));
 await mouse('.search-expand');
 await until(()=>evaluate(`document.querySelector('.search-expand')?.getAttribute('aria-pressed')==='true'&&getComputedStyle(document.querySelector('.workspace')).display==='none'&&document.querySelector('.search-panel').clientWidth>document.querySelector('.body').clientWidth-5&&document.querySelector('.search-result strong')?.textContent==='보고서.txt'`),'expanded search retains results and fills workspace');
 const nested=path.join(folder,'자료');
 const tabPaths=()=>evaluate(`[...document.querySelectorAll('.pane')].map(pane=>[...pane.querySelectorAll('.tabs > .tab')].map(tab=>tab.title))`);
 async function reveal(pane, parent, name){
   const expected=await tabPaths();
   expected[pane].push(parent);
   await mouse('.search-result');
   await until(()=>evaluate(`!document.querySelector('.search-expanded')&&document.querySelector('#address-${pane}')?.value===${JSON.stringify(parent)}&&document.querySelector('[data-pane="${pane}"] .file-row.selected .file-name>span')?.textContent===${JSON.stringify(name)}&&document.activeElement===document.querySelector('[data-pane="${pane}"] .list-scroll')`),'exact result path, selection and focus in pane '+pane);
   assert.deepEqual(await tabPaths(),expected,'only the target pane gets the new tab');
   assert.equal(await evaluate(`document.querySelector('[data-pane="${pane}"] .tabs > .tab.selected')?.title`),parent);
 }
 await reveal(0,nested,'보고서.txt');
 await mouse('[data-pane="0"] .tabs > .tab:first-child');
 await until(()=>evaluate(`document.querySelector('#address-0')?.value===${JSON.stringify(folder)}`),'original tab still shows its original folder');
 await mouse('[data-pane="0"] .tabs > .tab:nth-child(2)');
 await until(()=>evaluate(`document.querySelector('#address-0')?.value===${JSON.stringify(nested)}`),'search tab still shows the result folder');
 assert.equal(await evaluate(`document.querySelector('#address-1').value`),other);
 assert.equal(fs.readFileSync(path.join(nested,'보고서.txt'),'utf8'),'nested');
 check('J39 pointer and keyboard change search width, expanded search wraps result details, and revealing restores the dock');
 await mouse('.search-target-select');await key('End');await key('Enter');
 await until(()=>evaluate(`document.querySelector('.search-target-select')?.value==='1'`),'explicit search destination');
 await query('NOTES',1,['notes.TXT']);await reveal(1,folder,'notes.TXT');
 await query('자료',1,['자료']);await reveal(1,folder,'자료');
 assert.equal(await evaluate(`document.querySelector('#address-0').value`),nested);
 check('J39 default and explicit search destinations open new tabs and preserve existing tabs');
 await mouse('.layout-switch button[title="4분할"]');
 await until(()=>evaluate(`document.querySelectorAll('.pane').length===4&&document.querySelector('.search-target-select option[value="3"]')`),'four panels and target options');
 const expectedOtherPaths=await evaluate(`[0,1,2].map(p=>document.querySelector('#address-'+p).value)`);
 report.minWindow=await native('resize',{width:980,height:580});
 await until(()=>evaluate(`window.innerWidth<=980&&window.innerHeight<=580&&Array.from(document.querySelectorAll('.pane')).every(p=>{const list=p.querySelector('.list-scroll'),row=list?.querySelector('.file-row');return row&&list.clientHeight>=row.offsetHeight})`),'minimum native window shows at least one complete row in each pane');
 await mouse('.search-target-select');await key('End');await key('Enter');
 await until(()=>evaluate(`document.querySelector('.search-target-select')?.value==='3'`),'target the fourth panel');
 await query('NOTES',1,['notes.TXT']);await reveal(3,folder,'notes.TXT');
 await query('보고서',1,['보고서.txt']);await reveal(3,nested,'보고서.txt');
 assert.deepEqual(await evaluate(`[0,1,2].map(p=>document.querySelector('#address-'+p).value)`),expectedOtherPaths);
 await mouse('.layout-switch button[title="2분할"]');
 await until(()=>evaluate(`document.querySelectorAll('.pane').length===2&&document.querySelector('.search-target-select')?.value==='active'`),'shrinking layout resets a removed target');
 await native('resize');
 check('J39 repeated results add tabs only to the fourth pane at the minimum native window size, then shrinking clears the removed target');
 await address(folder);
 fs.writeFileSync(path.join(folder,'new-after-index.txt'),'new');await query('new-after-index',0,[]);await mouse('[data-pane="0"] .file-row');await index();await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='1개 결과'&&document.querySelector('.search-result strong')?.textContent==='new-after-index.txt'`),'reindex includes external creation');fs.unlinkSync(path.join(folder,'new-after-index.txt'));await index();await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='0개 결과'`),'reindex removes deletion');check('J39 snapshot semantics and explicit reindex reflect actual external creation/deletion');
 const missing=path.join(root,'missing');await address(missing);await openSearchSettings();await mouse('.preferences .index-actions button.primary');await until(()=>evaluate(`!!document.querySelector('.preferences .index-error')&&!document.querySelector('.search-panel .search-error')`),'unavailable root index error in Settings');await closeSearchSettings();await address(folder);await index();await query('보고서',1,['보고서.txt']);check('J39 unavailable scope reports an index error in Settings and a valid scope can be indexed again');
 await mouse('.settings-toggle');await mouse('.preferences-search-memory');await key('End');await key('Enter');await until(()=>evaluate(`document.querySelector('.preferences-search-memory').value==='2048'`),'budget selected');await mouse('.preferences-heading button');await mouse('.search-heading .icon-button');await until(()=>evaluate(`!document.querySelector('.search-panel')`),'search panel closed');await mouse('.search-toggle');await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='1개 결과'`),'search results retained after reopen');assert.equal(await evaluate(`!!document.querySelector('.search-panel .index-actions,.search-panel .index-count,.search-panel .index-root,.search-panel .index-warning,.search-panel .index-stop,.search-panel .volume-index-start,.search-panel .search-index-strip')`),false);await mouse('.settings-toggle');await until(()=>evaluate(`document.querySelector('.preferences-search-memory')?.value==='2048'&&document.querySelector('.preferences .index-count')`),'budget and index status retained in settings');await mouse('.preferences-search-memory');await key('ArrowUp');await key('Enter');await until(()=>evaluate(`document.querySelector('.preferences-search-memory').value==='1024'`),'budget reset');await mouse('.preferences-heading button');check('J39 compact search preserves query results and the settings-only budget after reopen');
 const largeReport=path.resolve('docs/task-id/sdir-first-app/ui-large.json');let cancelRoot;
 if(fs.existsSync(largeReport)){const j=JSON.parse(fs.readFileSync(largeReport,'utf8'));const p=path.join(j.fixture,'작업');if(j.sha256===report.sha256&&j.count>=100000&&fs.existsSync(p))cancelRoot=p;}
 if(!cancelRoot&&process.argv.includes('--large')){cancelRoot=fixtures.create('sdir-search-cancel-');for(let i=0;i<100000;i++)fs.writeFileSync(path.join(cancelRoot,`sample-${i}.txt`),'');report.cancelFixture=cancelRoot;}
 if(cancelRoot){await address(cancelRoot);await openSearchSettings();await mouse('.preferences .index-actions button.primary');await mouse('.preferences .index-stop');await until(()=>evaluate(`document.querySelector('.preferences .index-error')?.textContent.includes('취소')&&!document.querySelector('.search-panel .search-error')&&!document.querySelector('.results-summary')`),'cancel real large index in Settings');await closeSearchSettings();await pause(500);assert(!(await evaluate(`!!document.querySelector('.results-summary')`)));await address(folder);await index();await query('회의록',1,['회의록-🙂.txt']);check('J39 cancel 100k-folder indexing shows an index error in Settings, discards late results and recovers');}else{report.gaps=['Large-index cancellation input absent; run verify-journeys.ps1 -Large for this case'];}
 if(live||acl){
   await query('sdirLiveNoSuchBeforeStart',0,[]);await openSearchSettings();await mouse('.preferences .volume-index-start');console.log('WAITING_FOR_WINDOWS_UAC_APPROVAL');
   await waitSearchHost(`Number(document.querySelector('.search-panel')?.dataset.indexHost)>0`,'elevated search host connects');
   report.afterConsentWindow=await activateAndVerify('after-UAC',window);
   await mouse('.drive-index-settings summary');
   if(acl){
     const drive=path.parse(folder).root;
     await until(()=>evaluate(`Array.from(document.querySelectorAll('.drive-index-entry[data-phase="live"] strong')).some(e=>e.textContent.trim().toLowerCase()===${JSON.stringify(drive.toLowerCase())})`),'fixture drive is tracking',240000);
     await closeSearchSettings();
     const tag='sdiracl'+crypto.randomBytes(8).toString('hex');
     const names=[tag+'-shared.txt',tag+'-private.txt'];
     const files=names.map(name=>path.join(folder,name));
     for(const file of files)fs.writeFileSync(file,'owned SDIR ACL fixture');
     const icacls=path.join(process.env.SystemRoot||process.env.SYSTEMROOT,'System32','icacls.exe');
     const denied=new Set();
     function readAccess(file,deny){
       const result=spawnSync(icacls,[file,...(deny?['/deny','*S-1-1-0:(RD)']:['/remove:d','*S-1-1-0'])]);
       assert.equal(result.status,0,`ACL update failed (${result.error?.code??result.status})`);
       if(deny)denied.add(file);else denied.delete(file);
     }
     try{
       readAccess(files[1],true);
       await query(tag,1,[names[0]]);
       const searchTime=await evaluate(`document.querySelector('.results-summary span')?.textContent`);
       readAccess(files[0],true);
       await query('ext:txt '+tag,0,[]);
       readAccess(files[0],false);
       await query(tag,1,[names[0]]);
       report.aclQueryTime=searchTime;
       check('J40 full-drive results and count hide private and revoked files and reflect restored permissions');
     }finally{
       for(const file of denied)readAccess(file,false);
     }
     assert.equal((await ownedHosts()).length,1);
     await openSearchSettings();await mouse('.preferences .index-stop');
     await until(async()=>!(await ownedHosts()).length,'elevated host exits after ACL journey',20000);
     await closeSearchSettings();
   }
 }
 if(live){
   const runtimeRows='.drive-index-entry[data-phase]:not([data-phase=""]):not([data-phase="unsupported"])';
   const runtimeVolumes=`[...document.querySelectorAll(${JSON.stringify(runtimeRows)})]`;
   await until(()=>evaluate(`(()=>{const rows=${runtimeVolumes};return rows.length>=3&&rows.every(e=>e.dataset.phase==='live')})()`),'all local NTFS drives live in settings',240000);
   report.volumes=await evaluate(`${runtimeVolumes}.map(e=>({root:e.querySelector('strong').textContent,phase:e.dataset.phase,text:e.querySelector('span').textContent}))`);await mouse('.preferences-heading button');report.hosts=await ownedHosts();assert.equal(report.hosts.length,1);check('J40 UAC authorizes only the separate read-only host and all mounted local NTFS volumes reach live status');
   if(process.argv.includes('--preferences')){
     const manualTag='sdirmanual'+crypto.randomBytes(8).toString('hex'),manualFile=manualFixtureFile=path.join(folder,manualTag+'.txt');
     const manualDraft=manualTag.slice(0,22),manualBytes='live manual fixture bytes';
     await mouse('.settings-toggle');await mouse('.preferences-search-instant');await until(()=>evaluate(`!document.querySelector('.preferences-search-instant').checked&&!!document.querySelector('.manual-search-hint')`),'manual preference applied to live search');await mouse('.preferences-heading button');
     assert.equal(fs.existsSync(manualFile),false,'manual-search fixture path must start absent');await input('#global-query',manualTag);await key('Enter');await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='0개 결과'&&!document.querySelector('.query-wait')`),'submitted live manual query returns zero');await waitPaths([]);
     fs.writeFileSync(manualFile,manualBytes);await waitPaths([manualFile]);assert.deepEqual((await evaluate(`[...document.querySelectorAll('.search-result')].map(e=>e.title.toLowerCase())`)),[manualFile.toLowerCase()]);assert.equal(fs.readFileSync(manualFile,'utf8'),manualBytes);check('J41 a file created after submitting a manual full-drive query appears at its exact fixture path with matching bytes');
     fs.unlinkSync(manualFile);await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='0개 결과'&&!document.querySelector('.query-wait')`),'live removal clears the submitted manual result');await waitPaths([]);
     await input('#global-query',manualDraft);await until(()=>manualDraftIsClean(manualDraft),'new manual draft has no result or loading state');const liveHosts=await ownedHosts();assert.equal(liveHosts.length,1,'owned full-drive host must remain live during stale-response check');
     fs.writeFileSync(manualFile,manualBytes);await observeManualDraft(manualDraft,1500);await key('Enter');await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='1개 결과'&&!document.querySelector('.query-wait')&&document.querySelector('#global-query').value===${JSON.stringify(manualDraft)}`),'submitted new manual draft returns one live match');await waitPaths([manualFile]);assert.deepEqual((await evaluate(`[...document.querySelectorAll('.search-result')].map(e=>e.title.toLowerCase())`)),[manualFile.toLowerCase()]);assert.equal(fs.readFileSync(manualFile,'utf8'),manualBytes);check('J41 a live host change matching the previous submitted query during a different draft does not revive stale results/loading; Enter returns only the exact fixture path and bytes');
     fs.unlinkSync(manualFile);await until(()=>evaluate(`document.querySelector('.results-summary strong')?.textContent==='0개 결과'&&!document.querySelector('.query-wait')`),'submitted manual query clears after fixture removal');await waitPaths([]);
     await mouse('.settings-toggle');await mouse('.preferences-search-instant');await until(()=>evaluate(`document.querySelector('.preferences-search-instant').checked&&!document.querySelector('.manual-search-hint')`),'restore live instant mode');await mouse('.preferences-heading button');
   }
   await input('#global-query','x'.repeat(4097));await until(()=>evaluate(`document.querySelector('.search-panel .search-error')?.textContent.includes('너무 깁니다')&&!document.querySelector('.query-wait')`),'oversized global query rejected without disconnect');
   const tag='sdirlive'+crypto.randomBytes(8).toString('hex'),a=path.join(root,'live-tree'),b=path.resolve(out,'native-fixture-'+tag);fs.mkdirSync(a);fs.mkdirSync(b);fs.writeFileSync(path.join(b,'.sdir-audit-fixture'),'owned');report.secondaryFixture=b;
   await query(tag+'*.txt',0,[]);let first=path.join(a,tag+'-회의록.txt'),second=path.join(b,tag+'-other.txt');fs.writeFileSync(first,'live-C');fs.writeFileSync(second,'live-E');await waitPaths([first,second]);check('J40 creation outside displayed folders appears across C/E without pressing reindex');
   const renamed=path.join(a,tag+'-renamed.txt');fs.renameSync(first,renamed);first=renamed;await waitPaths([first,second]);const sub=path.join(a,'child');fs.mkdirSync(sub);const moved=path.join(sub,path.basename(first));fs.renameSync(first,moved);first=moved;await waitPaths([first,second]);const tree=path.join(root,'live-tree-renamed');fs.renameSync(a,tree);first=path.join(tree,'child',path.basename(first));await waitPaths([first,second]);check('J40 file rename, move and ancestor directory rename update exact descendant paths live');
   const link=path.join(tree,tag+'-hardlink.txt');fs.linkSync(first,link);await waitPaths([first,second,link]);fs.unlinkSync(first);await waitPaths([second,link]);assert.equal(fs.readFileSync(link,'utf8'),'live-C');assert.equal(fs.readFileSync(second,'utf8'),'live-E');fs.unlinkSync(link);fs.unlinkSync(second);await waitPaths([]);const descendant=path.join(tree,'child',tag+'-subtree.txt');fs.writeFileSync(descendant,'subtree');await waitPaths([descendant]);fs.rmSync(tree,{recursive:true});await waitPaths([]);check('J40 hard-link and recursive directory deletion update live without losing remaining links');
   fs.rmSync(b,{recursive:true});await openSearchSettings();await mouse('.preferences .index-stop');await until(()=>evaluate(`document.querySelector('.preferences .index-error')?.textContent.includes('취소')&&!document.querySelector('.search-panel .search-error')`),'stop live tracking in Settings');await until(async()=>!(await ownedHosts()).length,'elevated host exits after stop',20000);await closeSearchSettings();check('J40 stopping live search reports cancellation in Settings and releases the elevated host and its memory');
   await address(folder);await index();await query('보고서',1,['보고서.txt']);check('J40 ordinary scoped search works after stopping full-drive tracking');
   await openSearchSettings();await mouse('.preferences .volume-index-start');console.log('WAITING_FOR_WINDOWS_UAC_APPROVAL_2_NORMAL_CLOSE');await waitSearchHost(`Number(document.querySelector('.search-panel')?.dataset.indexHost)>0`,'second elevated host');const hosts=await ownedHosts();assert.equal(hosts.length,1);report.closeWhileIndexing=hosts;
 }
 }
 const shot=await cdp('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(out,toolbar?'toolbar-ui.png':compactStatus?'compact-status-restored.png':acl?'acl-search-ui.png':live?'live-search-ui.png':'folder-search-ui.png'),Buffer.from(shot.data,'base64'));assert((await native('close',{window})).posted);await until(()=>app.exitCode!==null,'normal close');await until(async()=>!(await ownedHosts()).length,'no elevated host after close');
 if(live){check('J40 closing the actual app while indexing exits its elevated host');ws.close();
   let connected=false,proxyError;crashProxy=spawn(exe,['--search-worker'],{stdio:['pipe','pipe','ignore']});readline.createInterface({input:crashProxy.stdout}).on('line',line=>{try{const e=JSON.parse(line);if(e.type==='index'&&e.status.host_pid){hostPids.add(e.status.host_pid);report.crashHost=e.status.host_pid;connected=true;}if(e.type==='failure')proxyError=e.message;}catch{}});crashProxy.stdin.write(JSON.stringify({type:'index_volumes',id:555,memory_mib:128})+'\n');console.log('WAITING_FOR_WINDOWS_UAC_APPROVAL_3_PARENT_CRASH');await until(()=>{if(proxyError)throw Error(proxyError);return connected;},'crash-probe elevated host',uacWait);assert((await ownedHosts()).some(p=>p.ProcessId===report.crashHost));crashProxy.kill();await until(()=>crashProxy.exitCode!==null||crashProxy.signalCode!==null,'owned proxy terminated');await until(async()=>!(await ownedHosts()).length,'elevated host exits after parent crash',20000);check('J40 unexpected parent-process termination also exits the elevated read-only host');
 }
report.ok=true;
}catch(error){report.ok=false;report.failure=error.stack;console.error(error.stack);process.exitCode=1;try{report.failureDiagnostics=await activationDiagnostics('journey-failure',null,error);}catch{}}
finally{
 if(manualFixtureFile&&path.dirname(manualFixtureFile)===folder&&manualFixtureFile.startsWith(root+path.sep)&&fs.existsSync(manualFixtureFile)){try{fs.unlinkSync(manualFixtureFile);report.manualFixtureCleaned=true;}catch{report.manualFixtureCleaned=false;}}
 if(report.secondaryFixture&&path.dirname(report.secondaryFixture)===out&&/^native-fixture-sdirlive[a-f0-9]{16}$/.test(path.basename(report.secondaryFixture))&&fs.existsSync(path.join(report.secondaryFixture,'.sdir-audit-fixture'))){try{fs.rmSync(report.secondaryFixture,{recursive:true,force:true});report.secondaryFixtureCleaned=true;}catch{report.secondaryFixtureCleaned=false;}}
 report.observedHosts=[...hostPids];ws?.close();if(helper?.stdin&&!helper.stdin.destroyed)helper.stdin.end();
 if(helper&&helperRecord&&helper.exitCode===null&&helper.signalCode===null){await Promise.race([new Promise(resolve=>helper.once('close',resolve)),pause(2000)]);helperRecord.status=helper.exitCode;helperRecord.signal=helper.signalCode;if(helper.exitCode===null&&helper.signalCode===null)helperRecord.closeTimedOut=true;}
 if(crashProxy&&crashProxy.exitCode===null&&crashProxy.signalCode===null)crashProxy.kill();if(app&&app.exitCode===null&&app.signalCode===null)app.kill();
 fs.writeFileSync(path.join(out,toolbar?'toolbar-journey.json':compactStatus?'compact-status-journey.json':acl?'acl-search-journey.json':live?'live-search-journey.json':'folder-search-journey.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
}
