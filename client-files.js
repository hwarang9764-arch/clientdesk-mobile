/* Client Desk attachments v3 (auto upload after local save): encrypted local vault and shared Google Drive storage.
 * Each document has its own AES-GCM encrypted Drive object; no filename, business
 * name, file bytes or sensitive metadata are uploaded in plaintext.
 * The existing locally encrypted attachments remain unchanged until sync succeeds.
 */
(()=>{'use strict';
if(window.__cdClientFilesV2)return;window.__cdClientFilesV2=true;
const isMobile=!!document.getElementById('tabClients');
const ROOT=isMobile?document.getElementById('clientList'):document.getElementById('tableBody');
if(!ROOT)return;
const DB_NAME='clientdesk-attachments-v1';
const MAX_BYTES=10*1024*1024,MAX_EACH=30,MAX_TOTAL=100*1024*1024;
const CLOUD_PREFIX='ClientDesk_attachment_v1_', CLOUD_APP='clientdesk-client-attachment';
const API='https://www.googleapis.com/drive/v3/files',UPLOAD='https://www.googleapis.com/upload/drive/v3/files';
const CLOUD_SCOPE='https://www.googleapis.com/auth/drive.file';
const ICON='<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>';
const $=id=>document.getElementById(id), newId=()=>crypto.randomUUID?.()||`attachment-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const encoder=new TextEncoder(),decoder=new TextDecoder();
const b64=data=>{const arr=new Uint8Array(data);let s='';for(let i=0;i<arr.length;i+=8192)s+=String.fromCharCode(...arr.subarray(i,i+8192));return btoa(s);};
const from64=x=>Uint8Array.from(atob(x),c=>c.charCodeAt(0));
const allowed=/\.(?:png|jpe?g|gif|webp|bmp|heic|heif|svg|pdf|hwp|hwpx|doc|docx|xls|xlsx|ppt|pptx|txt)$/i;
let db=null,key=null,cloudKey=null,cloudSalt='',clientId='',clientName='',urlToRevoke=null;
let syncBusy=false,uploadBusy=false,lastSync=0,pending=false,syncTimer=0,connectAwait=false;
let retryDelay=15000;
let hasUnsentLocalChanges=false;
function queueRetry(err){
 const message=String(err?.message||err||'');
 // Google consent and the PIN must be provided by the user. Never open auth popups in timers.
 if(/Google 계정|Google 연결|인증|PIN|4자리|401|403|권한|정확히 한 개|암호화 모듈|동기화 PIN/.test(message))return;
 clearTimeout(syncTimer);
 syncTimer=setTimeout(()=>syncCloud(false),retryDelay);
 retryDelay=Math.min(retryDelay*2,120000);
}

function notice(s,bad=false){const n=$('cdFilesNotice');if(n){n.textContent=s;n.classList.toggle('cdf-error',bad);}}
function tx(store,mode,op){return new Promise((resolve,reject)=>{const t=db.transaction(store,mode),q=op(t.objectStore(store));q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);t.onabort=()=>reject(t.error||Error('암호화 저장소 쓰기 실패'));});}
async function openDatabase(){
 if(db)return;
 if(!window.isSecureContext||!crypto?.subtle)throw Error('HTTPS 또는 보안 환경에서만 파일을 암호화할 수 있습니다.');
 db=await new Promise((resolve,reject)=>{const q=indexedDB.open(DB_NAME,2);q.onupgradeneeded=()=>{const x=q.result;if(!x.objectStoreNames.contains('keys'))x.createObjectStore('keys');if(!x.objectStoreNames.contains('files'))x.createObjectStore('files',{keyPath:'id'});if(!x.objectStoreNames.contains('deletions'))x.createObjectStore('deletions',{keyPath:'id'});};q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
 key=await tx('keys','readonly',s=>s.get('key'));
 if(!key){key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);await tx('keys','readwrite',s=>s.put(key,'key'));}
}
async function crypt(bytes){const iv=crypto.getRandomValues(new Uint8Array(12));return {iv:Array.from(iv),value:await crypto.subtle.encrypt({name:'AES-GCM',iv},key,bytes)};}
const decrypt=pair=>crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(pair.iv)},key,pair.value);
const allFiles=()=>tx('files','readonly',s=>s.getAll()),allDeletes=()=>tx('deletions','readonly',s=>s.getAll());
const sizeText=n=>n<1024?`${n} B`:n<1048576?`${(n/1024).toFixed(1)} KB`:`${(n/1048576).toFixed(1)} MB`;
const dialog=document.createElement('dialog');dialog.id='cdFilesDialog';dialog.className='cd-files-dialog';
dialog.innerHTML=`<div class="cdf-top"><div><small>CLIENT FILES</small><h2 id="cdFilesTitle">거래처 서류 폴더</h2></div><button type="button" class="cdf-close" id="cdFilesClose" aria-label="닫기">×</button></div><div class="cdf-scroll"><div class="cdf-toolbar"><div class="cdf-cloud-actions"><button type="button" class="cdf-sync" id="cdFilesConnect">Google 연결</button><button type="button" class="cdf-sync" id="cdFilesSync">↻ 지금 동기화</button></div><label class="cdf-add" for="cdFilesInput">${ICON} 파일 추가</label><input id="cdFilesInput" type="file" multiple accept="image/*,.pdf,.hwp,.hwpx,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt" hidden></div><div id="cdFilesDropzone" class="cdf-dropzone" role="button" tabindex="0" aria-label="파일을 놓거나 눌러 첨부"><div class="cdf-drop-icon">${ICON}</div><strong>여기로 파일을 드래그해서 놓으세요</strong><span>휴대폰에서는 파일 추가를 눌러 사진·서류를 업로드할 수 있습니다.</span></div><div id="cdFilesList" class="cdf-list"></div><p class="cdf-note">🔒 서류를 기기에 암호화해 보관하고, 첨부하거나 삭제하면 <strong>암호화된 파일만 Google Drive에 자동 동기화</strong>합니다. 연결이 끊어지면 기기에 보존하고 재연결 후 다시 시도합니다. 양쪽 기기에서 같은 Google 계정과 거래처 동기화 PIN을 사용하세요.</p><p class="cdf-note">파일당 10MB · 거래처당 30개 · 기기별 100MB (Drive에는 암호화·인코딩으로 더 큰 용량 사용)</p><p id="cdFilesNotice" class="cdf-feedback" role="status" aria-live="polite"></p></div>`;
document.body.append(dialog);
$('cdFilesClose').addEventListener('click',()=>dialog.close());dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close();});
function btn(text,fn,cls=''){const b=document.createElement('button');b.type='button';b.className='cdf-item-btn '+cls;b.textContent=text;b.addEventListener('click',fn);return b;}
async function readMeta(r){return JSON.parse(decoder.decode(await decrypt(r.meta)));}
async function showList(){
 if(!dialog.open)return;
 const holder=$('cdFilesList');holder.replaceChildren();
 const all=await allFiles();const mine=all.filter(r=>r.clientId===clientId);
 if(!mine.length){const p=document.createElement('p');p.className='cdf-empty';p.textContent='첨부한 파일이 없습니다.';holder.append(p);return;}
 for(const r of mine.sort((a,b)=>b.stamp-a.stamp)){
  let meta;try{meta=await readMeta(r);}catch(e){console.warn('첨부 메타 복호화 실패',e);continue;}
  const item=document.createElement('div');item.className='cdf-item';
  const copy=document.createElement('div');copy.className='cdf-item-copy';
  const name=document.createElement('div');name.className='cdf-item-title';name.textContent=meta.name;
  const desc=document.createElement('small');desc.textContent=`${sizeText(meta.size)} · ${new Date(r.stamp).toLocaleDateString('ko-KR')}${r.cloudId?' · 동기화됨':' · 기기 저장'}`;
  copy.append(name,desc);const actions=document.createElement('div');actions.className='cdf-item-actions';
  actions.append(btn('열기',()=>openFile(r,meta,false)),btn('다운로드',()=>openFile(r,meta,true)),btn('삭제',()=>deleteFile(r,meta),'cdf-delete'));
  item.append(copy,actions);holder.append(item);
 }
}
async function openFile(r,meta,download){
 try{
  const bytes=await decrypt(r.file);
  const blob=new Blob([bytes],{type:meta.type||'application/octet-stream'});
  const url=URL.createObjectURL(blob);if(urlToRevoke)URL.revokeObjectURL(urlToRevoke);urlToRevoke=url;
  const a=document.createElement('a');a.href=url;a.rel='noopener noreferrer';
  if(download){a.download=meta.name;a.click();notice('다운로드를 시작했습니다.');}
  else{a.target='_blank';a.click();notice('파일을 열었습니다. 모바일에서 바로 열 수 없는 형식은 다운로드를 이용하세요.');}
 }catch(e){notice('파일을 열지 못했습니다: '+e.message,true);}
}
async function deleteFile(r,meta){
 if(!confirm(`「${meta.name}」을 삭제할까요? Google Drive에 연결된 다른 기기에도 삭제가 반영됩니다.`))return;
 await tx('deletions','readwrite',s=>s.put({id:r.id,deletedAt:new Date().toISOString(),cloudId:r.cloudId||'',cloudModified:''}));
 await tx('files','readwrite',s=>s.delete(r.id));
 await showList();notice('삭제를 기기에 저장했습니다. Google Drive에도 자동 반영 중…');
 // The delete is committed locally before any network request. On failure it remains
 // in the tombstone queue, so the next online/focus/connection can retry safely.
 await syncCloud(true);
}
async function addFiles(files){
 const selected=Array.from(files||[]),forClient=clientId;if(!selected.length)return;
 if(uploadBusy){notice('다른 파일을 저장 중입니다. 잠시 후 다시 시도해 주세요.',true);return;}
 uploadBusy=true;$('cdFilesDropzone').classList.add('cdf-uploading');
 try{
  await openDatabase();let all=await allFiles(),n=all.filter(r=>r.clientId===forClient).length,used=all.reduce((a,r)=>a+(r.size||0),0),added=0;
  const skipped=[];
  for(const f of selected){
   if(n>=MAX_EACH){skipped.push('거래처당 최대 30개');break;}
   if(!f||typeof f.arrayBuffer!=='function')continue;
   if(!allowed.test(f.name||'')){skipped.push(f.name+' 형식 미지원');continue;}
   if(f.size>MAX_BYTES){skipped.push(f.name+' 10MB 초과');continue;}
   if(used+f.size>MAX_TOTAL){skipped.push('기기 전체 100MB 초과');break;}
   const meta={name:f.name.slice(0,220),size:f.size,type:f.type||'application/octet-stream'};
   const bytes=await f.arrayBuffer();const encryptedMeta=await crypt(encoder.encode(JSON.stringify(meta))),encryptedFile=await crypt(bytes);
   await tx('files','readwrite',s=>s.put({id:newId(),clientId:forClient,stamp:Date.now()+added,size:f.size,meta:encryptedMeta,file:encryptedFile}));
   used+=f.size;n++;added++;
  }
  await showList();
  if(added){
   notice(`${added}개 파일을 기기에 암호화 저장했습니다. Google Drive 자동 업로드 중…${skipped.length?' 제외: '+skipped.slice(0,3).join(', '):''}`);
   // Do not merely queue a background sync: carry the upload through immediately
   // after the local encrypted transaction commits, using interactive credentials
   // on the user's explicit file-selection/drop action when needed.
   await syncCloud(true);
  }else notice(`첨부된 파일이 없습니다.${skipped.length?' 제외: '+skipped.slice(0,3).join(', '):''}`);
 }catch(e){notice('첨부 실패: '+e.message,true);}finally{uploadBusy=false;$('cdFilesDropzone').classList.remove('cdf-uploading');}
}
$('cdFilesInput').addEventListener('change',e=>{const chosen=Array.from(e.target.files||[]);e.target.value='';if(chosen.length&&isMobile&&!window.ClientDeskCategorySync?.getAccessToken?.()&&!loginPending)loginFromFolder();addFiles(chosen);});
$('cdFilesDropzone').addEventListener('click',()=>$('cdFilesInput').click());
$('cdFilesDropzone').addEventListener('keydown',e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();$('cdFilesInput').click();}});
const hasFiles=e=>Array.from(e.dataTransfer?.types||[]).includes('Files');
const clearDrag=()=>dialog.classList.remove('cdf-dragging');
dialog.addEventListener('dragenter',e=>{if(hasFiles(e)){e.preventDefault();dialog.classList.add('cdf-dragging');}});
dialog.addEventListener('dragover',e=>{if(hasFiles(e)){e.preventDefault();e.dataTransfer.dropEffect='copy';dialog.classList.add('cdf-dragging');}});
dialog.addEventListener('dragleave',e=>{const b=dialog.getBoundingClientRect();if(e.clientX<=b.left||e.clientX>=b.right||e.clientY<=b.top||e.clientY>=b.bottom)clearDrag();});
dialog.addEventListener('drop',e=>{if(hasFiles(e)){e.preventDefault();e.stopPropagation();clearDrag();if(isMobile&&!window.ClientDeskCategorySync?.getAccessToken?.()&&!loginPending)loginFromFolder();addFiles(e.dataTransfer.files);}});
dialog.addEventListener('close',clearDrag);
document.addEventListener('dragover',e=>{if(dialog.open&&hasFiles(e))e.preventDefault();});
document.addEventListener('drop',e=>{if(dialog.open&&hasFiles(e))e.preventDefault();});

// In-memory Google OAuth token; never write the token to attachment records.
async function googleToken(interactive=false){
 let tok=window.ClientDeskCategorySync?.getAccessToken?.()||'';
 if(!tok&&!isMobile&&typeof chrome!=='undefined'&&chrome.identity?.getAuthToken){
  const x=await chrome.identity.getAuthToken({interactive,scopes:[CLOUD_SCOPE]});tok=typeof x==='string'?x:x?.token||'';
 }
 if(!tok)throw Error('Google 계정을 연결한 후 동기화해 주세요.');return tok;
}
async function apiRequest(tok,url,options={}){
 const res=await fetch(url,{...options,cache:'no-store',headers:{Authorization:'Bearer '+tok,...(options.headers||{})}});
 if(!res.ok){const body=await res.text().catch(()=>''),reason=body.slice(0,100);throw Error(`Google Drive 오류 ${res.status}${reason?': '+reason:''}`);}
 return res;
}
async function getCloudKey(tok,interactive=false){
 if(cloudKey)return {key:cloudKey,salt:cloudSalt};
 if(!isMobile){
  const k=localStorage.getItem('cd4_device_key'),s=localStorage.getItem('cd4_device_salt');
  if(!k||!s)throw Error('PC 설정에서 거래처 Drive 동기화 PIN을 먼저 연결하세요.');
  cloudKey=await crypto.subtle.importKey('raw',from64(k),{name:'AES-GCM'},false,['encrypt','decrypt']);cloudSalt=s;
  return {key:cloudKey,salt:cloudSalt};
 }
 // Prefer the shared PIN key from the existing mobile review account vault.
 async function idbGet(name,store,k){
  return new Promise((resolve,reject)=>{const r=indexedDB.open(name);r.onsuccess=()=>{const d=r.result;if(!d.objectStoreNames.contains(store)){d.close();resolve(null);return;}const t=d.transaction(store,'readonly'),g=t.objectStore(store).get(k);g.onsuccess=()=>{const v=g.result;d.close();resolve(v||null);};g.onerror=()=>{d.close();reject(g.error);};};r.onerror=()=>reject(r.error);});
 }
 let saved=await idbGet('wwtt-mobile-clientdesk-v1','data','main').catch(()=>null);
 if(saved?.key&&saved?.keySalt){cloudKey=saved.key;cloudSalt=saved.keySalt;return {key:cloudKey,salt:cloudSalt};}
 saved=await idbGet('wwtt-clientdesk-review-vault-v1','vault','cloudKey').catch(()=>null);
 if(saved?.key&&saved?.salt){cloudKey=saved.key;cloudSalt=saved.salt;return {key:cloudKey,salt:cloudSalt};}
 saved=await tx('keys','readonly',s=>s.get('shared'));
 if(saved?.key&&saved?.salt){cloudKey=saved.key;cloudSalt=saved.salt;return {key:cloudKey,salt:cloudSalt};}
 if(!interactive)throw Error('첫 파일 동기화에서는 거래처 관리의 4자리 PIN 연결이 필요합니다.');
 const params=new URLSearchParams({q:"name = 'ClientDesk_거래처_자동동기화.json' and trashed = false",spaces:'drive',fields:'files(id,name),nextPageToken',pageSize:'10'});
 const files=await(await apiRequest(tok,API+'?'+params)).json();
 if((files.files||[]).length!==1)throw Error('거래처 Drive 백업을 정확히 한 개 찾지 못했습니다. 거래처 동기화를 먼저 연결하세요.');
 const envelope=await(await apiRequest(tok,API+'/'+encodeURIComponent(files.files[0].id)+'?alt=media')).json();
 if(!envelope.keySalt||!envelope.iv||!envelope.ciphertext)throw Error('기존 거래처 암호화 백업 형식이 맞지 않습니다.');
 const pin=prompt('서류 폴더 동기화: 거래처 관리에서 사용한 숫자 4자리 PIN을 입력해 주세요.');
 if(pin===null)throw Error('PIN 입력을 취소했습니다.');
 if(!/^\d{4}$/.test(pin))throw Error('숫자 4자리 PIN이 필요합니다.');
 const p=window.WWTT_CRYPTO?.keyFromPin;if(typeof p!=='function')throw Error('공통 암호화 모듈을 찾을 수 없습니다.');
 const shared=await p(pin,envelope.keySalt);
 try{await crypto.subtle.decrypt({name:'AES-GCM',iv:from64(envelope.iv)},shared,from64(envelope.ciphertext));}
 catch{throw Error('PIN이 맞지 않습니다. 파일은 변경하지 않았습니다.');}
 cloudKey=shared;cloudSalt=envelope.keySalt;
 await tx('keys','readwrite',s=>s.put({key:cloudKey,salt:cloudSalt},'shared'));
 return {key:cloudKey,salt:cloudSalt};
}
async function packPayload(record,deleted=false){
 const meta=deleted?{id:record.id,deletedAt:record.deletedAt}:{id:record.id,clientId:record.clientId,stamp:record.stamp,size:record.size,...await readMeta(record)};
 const info=encoder.encode(JSON.stringify(meta));
 const bytes=deleted?new Uint8Array(0):new Uint8Array(await decrypt(record.file));
 if(info.length>10000||bytes.length>MAX_BYTES)throw Error('보관 파일의 크기 또는 이름이 유효하지 않습니다.');
 const body=new Uint8Array(4+info.length+bytes.length);new DataView(body.buffer).setUint32(0,info.length,false);body.set(info,4);body.set(bytes,info.length+4);
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const cipher=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},cloudKey,body));
 return JSON.stringify({app:CLOUD_APP,version:1,keySalt:cloudSalt,iv:b64(iv),ciphertext:b64(cipher)});
}
async function unpackPayload(text,expectedId){
 const data=JSON.parse(text);
 if(data.app!==CLOUD_APP||data.version!==1||data.keySalt!==cloudSalt||!data.iv||!data.ciphertext)throw Error('서류 파일의 PIN 또는 암호화 형식이 서로 다릅니다.');
 const raw=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:from64(data.iv)},cloudKey,from64(data.ciphertext)));
 if(raw.length<4)throw Error('서류 데이터가 비어 있습니다.');
 const n=new DataView(raw.buffer,raw.byteOffset,raw.byteLength).getUint32(0,false);
 if(n<2||n>10000||n>raw.length-4)throw Error('서류 메타정보가 올바르지 않습니다.');
 const meta=JSON.parse(decoder.decode(raw.subarray(4,4+n)));
 if(meta.id!==expectedId)throw Error('첨부파일 ID가 일치하지 않습니다.');
 if(meta.deletedAt)return {meta,deleted:true};
 if(typeof meta.clientId!=='string'||!meta.clientId||typeof meta.name!=='string'||meta.name.length>220||!allowed.test(meta.name)||meta.size!==raw.length-n-4||meta.size>MAX_BYTES)throw Error('첨부파일 데이터 검증 실패');
 return {meta,bytes:raw.subarray(4+n)};
}
const fileName=id=>CLOUD_PREFIX+id+'.json';
async function listCloud(tok){
 const result=[],query=new URLSearchParams({q:`name contains '${CLOUD_PREFIX}' and trashed = false`,spaces:'drive',fields:'nextPageToken,files(id,name,modifiedTime,size)',pageSize:'1000'});
 let next='';for(let i=0;i<4;i++){
  if(next)query.set('pageToken',next);else query.delete('pageToken');
  const page=await(await apiRequest(tok,API+'?'+query)).json();
  result.push(...(page.files||[]).filter(x=>x.name?.startsWith(CLOUD_PREFIX)&&x.name.endsWith('.json')));
  next=page.nextPageToken||'';if(!next)break;
 }
 if(next)throw Error('Google Drive 파일이 너무 많아 안전하게 동기화할 수 없습니다.');
 const seen=new Set();
 for(const f of result){const id=f.name.slice(CLOUD_PREFIX.length,-5);if(!/^[a-zA-Z0-9._-]{5,160}$/.test(id))throw Error('알 수 없는 서류 파일 ID가 있습니다.');if(seen.has(id))throw Error('Drive에 중복된 서류 파일이 있습니다. 수동 확인이 필요합니다.');seen.add(id);f.localId=id;}
 return result;
}
async function uploadCloud(tok,existing,id,payload){
 let resp;
 if(existing){resp=await apiRequest(tok,UPLOAD+'/'+encodeURIComponent(existing.id)+'?uploadType=media&fields=id,modifiedTime',{method:'PATCH',headers:{'Content-Type':'application/json'},body:payload});}
 else{
  const boundary='cdf-'+newId();
  const body='--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify({name:fileName(id),mimeType:'application/json'})+'\r\n--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+payload+'\r\n--'+boundary+'--';
  resp=await apiRequest(tok,UPLOAD+'?uploadType=multipart&fields=id,modifiedTime',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body});
 }
 return resp.json();
}
async function syncCloud(interactive=false){
 if(syncBusy){pending=true;notice('서류 동기화 진행 중 · 새 변경사항도 이어서 자동 업로드합니다.');return false;}
 syncBusy=true;const btn=$('cdFilesSync');btn.disabled=true;const original=btn.textContent;btn.textContent='동기화 중…';
 let added=0,sent=0,removed=0,skipped=0;
 try{
  await openDatabase();const tok=await googleToken(interactive);await getCloudKey(tok,interactive);
  notice('Google Drive 서류 목록 확인 중…');
  const remote=await listCloud(tok);const remoteById=new Map(remote.map(x=>[x.localId,x]));
  const local=await allFiles(),deletions=await allDeletes();
  const localMap=new Map(local.map(x=>[x.id,x])),deleteMap=new Map(deletions.map(x=>[x.id,x]));
  let used=local.reduce((s,x)=>s+(x.size||0),0);
  // Pull first. Never replace local-only files without a matching encrypted ID.
  for(const item of remote){
   const rid=item.localId,old=localMap.get(rid),del=deleteMap.get(rid);
   if(del){
    // Local deletion takes precedence; later write the encrypted tombstone.
    if(del.cloudModified===item.modifiedTime)continue;
    continue;
   }
   if(old&&old.cloudId===item.id&&old.cloudModified===item.modifiedTime)continue;
   const raw=await(await apiRequest(tok,API+'/'+encodeURIComponent(item.id)+'?alt=media')).text();
   const decrypted=await unpackPayload(raw,rid);
   if(decrypted.deleted){
    const tomb={id:rid,deletedAt:decrypted.meta.deletedAt,cloudId:item.id,cloudModified:item.modifiedTime};
    await tx('deletions','readwrite',s=>s.put(tomb));deleteMap.set(rid,tomb);
    if(old){await tx('files','readwrite',s=>s.delete(rid));localMap.delete(rid);used-=old.size||0;removed++;}
    continue;
   }
   if(old){old.cloudId=item.id;old.cloudModified=item.modifiedTime;await tx('files','readwrite',s=>s.put(old));localMap.set(rid,old);continue;}
   if(used+decrypted.meta.size>MAX_TOTAL){skipped++;continue;}
   if(Array.from(localMap.values()).filter(x=>x.clientId===decrypted.meta.clientId).length>=MAX_EACH){skipped++;continue;}
   const encryptedMeta=await crypt(encoder.encode(JSON.stringify({name:decrypted.meta.name,type:decrypted.meta.type||'application/octet-stream',size:decrypted.meta.size})));
   const encryptedFile=await crypt(decrypted.bytes);
   const record={id:rid,clientId:decrypted.meta.clientId,stamp:decrypted.meta.stamp||Date.now(),size:decrypted.meta.size,meta:encryptedMeta,file:encryptedFile,cloudId:item.id,cloudModified:item.modifiedTime};
   await tx('files','readwrite',s=>s.put(record));localMap.set(rid,record);used+=record.size;added++;
  }
  // Push local legacy files and tombstones. No existing local file is discarded.
  for(const item of localMap.values()){
   const f=remoteById.get(item.id);if(f){if(!item.cloudId){item.cloudId=f.id;item.cloudModified=f.modifiedTime;await tx('files','readwrite',s=>s.put(item));}continue;}
   if(item.cloudId){skipped++;continue;} // don't recreate a cloud document hidden by permissions
   notice(`서류 업로드 중… (${sent+1})`);
   const uploaded=await uploadCloud(tok,null,item.id,await packPayload(item));
   item.cloudId=uploaded.id;item.cloudModified=uploaded.modifiedTime||'';await tx('files','readwrite',s=>s.put(item));sent++;
  }
  for(const del of deleteMap.values()){
   const f=remoteById.get(del.id);
   if(f&&del.cloudId===f.id&&del.cloudModified===f.modifiedTime)continue;
   const uploaded=await uploadCloud(tok,f||null,del.id,await packPayload(del,true));
   del.cloudId=uploaded.id;del.cloudModified=uploaded.modifiedTime||'';await tx('deletions','readwrite',s=>s.put(del));sent++;
  }
  lastSync=Date.now();retryDelay=15000;await showList();notice(`Google Drive 자동 동기화 완료 · 내려받음 ${added}개 · 업로드/삭제 반영 ${sent}개${removed?' · 삭제 수신 '+removed+'개':''}${skipped?' · 용량/권한 확인 필요 '+skipped+'개':''}`);return true;
 }catch(e){notice('자동 동기화 실패 · 파일은 기기에 안전하게 보관됨 · '+e.message+' · Google 연결 후 자동 재시도 또는 지금 동기화를 누르세요.',true);console.warn('[ClientDesk files] sync',e);queueRetry(e);return false;}
 finally{syncBusy=false;btn.disabled=false;btn.textContent=original;if(pending){pending=false;queueSync(350);}}
}
function queueSync(delay=800){clearTimeout(syncTimer);syncTimer=setTimeout(()=>syncCloud(false),delay);}
let loginPending=false;
function loginFromFolder(){
 if(!isMobile){syncCloud(true);return;}
 const button=$('connectGoogle');if(!button){notice('설정 화면의 Google 계정 연결 버튼을 찾지 못했습니다.',true);return;}
 loginPending=true;notice('Google 계정 연결 창에서 권한을 승인해 주세요. 연결 후 서류를 동기화합니다.');
  // OAuth tokens become observable via ClientDeskCategorySync only after the
  // host app's first authenticated Drive/Calendar request. Watch that state,
  // rather than relying on a custom event that the host may not emit.
  const started=Date.now();
  const watcher=setInterval(()=>{
    if(!loginPending){clearInterval(watcher);return;}
    if(window.ClientDeskCategorySync?.getAccessToken?.()){
      loginPending=false;clearInterval(watcher);syncCloud(true);return;
    }
    if(Date.now()-started>90000){loginPending=false;clearInterval(watcher);notice('Google 연결을 확인하지 못했습니다. 설정에서 다시 연결한 후 동기화를 눌러 주세요.',true);}
  },500);
  button.click();
}
$('cdFilesConnect').addEventListener('click',loginFromFolder);
$('cdFilesSync').addEventListener('click',()=>{
 if(isMobile&&!window.ClientDeskCategorySync?.getAccessToken?.())loginFromFolder();else syncCloud(true);
});
window.addEventListener('clientdesk-google-token-observed',()=>{if(loginPending){loginPending=false;syncCloud(true);}});
function makeIcon(rid,label){const b=document.createElement('button');b.type='button';b.className='cd-client-folder';b.dataset.clientFolder=rid;b.innerHTML=ICON;b.title='사진·계약서 폴더';b.setAttribute('aria-label',(label||'거래처')+' 서류 폴더');b.addEventListener('click',e=>{e.stopPropagation();e.preventDefault();openFolder(rid,label);});return b;}
async function openFolder(rid,name){
 clientId=rid;clientName=name||'거래처';$('cdFilesTitle').textContent=clientName+' · 서류 폴더';
 try{await openDatabase();if(!dialog.open)dialog.showModal();await showList();notice('');
  // Read cloud updates on opening; first-time PIN prompts only happen after a user click.
  await syncCloud(true);
 }catch(e){if(!dialog.open)dialog.showModal();notice('암호화 보관함을 열 수 없습니다: '+e.message,true);}
}
function decorate(){
 if(isMobile){for(const card of ROOT.querySelectorAll('.client-card:not([data-client-file-ready])')){
  const rid=card.dataset.row,header=card.querySelector('.client-card-head');if(!rid||!header)continue;
  card.dataset.clientFileReady='1';const label=card.querySelector('.company-name')?.textContent||'거래처';
  const area=header.querySelector('.client-card-action-stack')||header;const icon=makeIcon(rid,label);
  area.insertBefore(icon,area.lastElementChild===header.firstElementChild?null:area.lastElementChild);
 }}else{for(const row of ROOT.querySelectorAll('tr[data-row]:not([data-client-file-ready])')){
  const rid=row.dataset.row,company=row.querySelector('td[data-col="company"] .cell-view');if(!rid||!company)continue;
  row.dataset.clientFileReady='1';const label=company.querySelector('.cell-text')?.textContent||'거래처';
  company.insertBefore(makeIcon(rid,label),company.querySelector('.cell-text')||null);
 }}
}
new MutationObserver(decorate).observe(ROOT,{childList:true,subtree:false});decorate();
// A user may close the folder immediately after selecting a file. Retrying
// must not depend on the dialog staying open.
window.addEventListener('online',()=>{queueSync(500);});
window.addEventListener('focus',()=>{if(Date.now()-lastSync>20000)queueSync(1000);});
window.addEventListener('clientdesk-google-token-observed',()=>{queueSync(400);});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&Date.now()-lastSync>20000)queueSync(1000);});
})();
