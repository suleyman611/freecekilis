(function(){
'use strict';

/* ---------- yardımcılar ---------- */
const $=(s,r=document)=>r.querySelector(s);
const $$=(s,r=document)=>Array.from(r.querySelectorAll(s));
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const ROLE_LABEL={normal:'Normal',sub:'Abone',vip:'VIP',og:'OG',mod:'Mod'};
const ROLE_ORDER=['mod','og','vip','sub'];
const STORE='cekilis-masasi-v1';

function rand(){const a=new Uint32Array(1);crypto.getRandomValues(a);return a[0]/4294967296}
let toastT=0;
function toast(m){const t=$('#toast');t.textContent=m;t.hidden=false;clearTimeout(toastT);toastT=setTimeout(()=>{t.hidden=true},2600)}
function fmtTime(ms){const s=Math.max(0,Math.round(ms/1000));return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')}

/* ---------- durum ---------- */
const DEFAULTS={
  platform:'twitch',channel:'',kickChatroomId:'',keyword:'!çekiliş',match:'exact',looseTr:true,
  allowed:{normal:true,sub:true,vip:true,og:true,mod:true},
  weights:{normal:1,sub:2,vip:2,og:3,mod:1},weighted:false,minMonths:0,
  blacklist:'nightbot, streamelements, moobot, fossabot, streamlabs, kickbot, botrix, wizebot',
  exBroadcaster:true,exWinners:true,durationMin:0,winnerCount:1,sound:true,anim:'wheel'
};
let S=JSON.parse(JSON.stringify(DEFAULTS));
const participants=new Map();   // key -> kayıt
let winners=[];                 // kazanan kayıtları
const rejected=new Set();       // yeniden çekilişte elenenler
let open=false,closesAt=0,drawing=false;

function load(){
  try{
    const raw=localStorage.getItem(STORE);if(!raw)return;
    const d=JSON.parse(raw);
    if(d.settings)S=Object.assign({},DEFAULTS,d.settings,{allowed:Object.assign({},DEFAULTS.allowed,d.settings.allowed),weights:Object.assign({},DEFAULTS.weights,d.settings.weights)});
    (d.participants||[]).forEach(p=>participants.set(p.key,p));
    winners=d.winners||[];
    (d.rejected||[]).forEach(k=>rejected.add(k));
  }catch(e){}
}
let saveT=0;
function save(){
  clearTimeout(saveT);
  saveT=setTimeout(()=>{try{localStorage.setItem(STORE,JSON.stringify({settings:S,participants:Array.from(participants.values()),winners,rejected:Array.from(rejected)}))}catch(e){}},300);
}

/* ---------- rol / kural mantığı ---------- */
function effectiveRoles(p){
  const r=new Set(p.roles);
  if(r.has('sub')&&S.minMonths>0&&(p.months||0)<S.minMonths)r.delete('sub');
  return r;
}
function eligible(p){
  const r=effectiveRoles(p);
  const list=r.size?Array.from(r):['normal'];
  return list.some(x=>S.allowed[x]);
}
function weightOf(p){
  if(!S.weighted)return 1;
  const r=effectiveRoles(p);
  const list=r.size?Array.from(r):['normal'];
  return Math.max(1,...list.filter(x=>S.allowed[x]).map(x=>Number(S.weights[x])||1));
}
function norm(s){
  s=String(s).trim().toLocaleLowerCase('tr');
  if(S.looseTr)s=s.normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/ı/g,'i');
  return s;
}
function keywordHit(text){
  const k=norm(S.keyword);if(!k)return false;
  const t=norm(text);
  if(S.match==='exact')return t===k;
  if(S.match==='starts')return t===k||t.startsWith(k+' ')||t.startsWith(k);
  return t.includes(k);
}
function blacklisted(login){
  const set=S.blacklist.split(/[\s,;]+/).map(x=>x.trim().toLowerCase()).filter(Boolean);
  return set.includes(login.toLowerCase());
}
function pool(){
  return Array.from(participants.values()).filter(p=>{
    if(rejected.has(p.key))return false;
    if(S.exWinners&&winners.some(w=>w.key===p.key))return false;
    return eligible(p);
  });
}

/* ---------- sohbet mesajını işle ---------- */
const feed=[];
function handleChat(m){
  // m: {platform, login, name, text, roles:[], months, broadcaster}
  const key=m.platform+':'+m.login.toLowerCase();
  const hit=keywordHit(m.text);
  addFeed(m,hit);

  const w=winners.find(x=>x.key===key);
  if(w&&!w.responded){w.responded=true;w.respondedAt=Date.now();renderWinners();save()}

  if(!open||!hit)return;
  if(blacklisted(m.login))return;
  if(m.broadcaster&&S.exBroadcaster)return;
  if(rejected.has(key))return;
  if(S.exWinners&&winners.some(x=>x.key===key))return;
  const rec={key,name:m.name,platform:m.platform,roles:m.roles.slice(),months:m.months||0,at:Date.now()};
  if(!eligible(rec))return;
  const old=participants.get(key);
  if(old){ // rozet bilgisini güncelle (abone olduysa vb.)
    old.roles=rec.roles;old.months=Math.max(old.months||0,rec.months);old.name=rec.name;
  }else{
    participants.set(key,rec);newKeys.add(key);
  }
  scheduleRender();save();
}
const newKeys=new Set();

/* ---------- Twitch (IRC / WebSocket) ---------- */
function parseTags(s){const o={};s.split(';').forEach(p=>{const i=p.indexOf('=');if(i>0)o[p.slice(0,i)]=p.slice(i+1)});return o}
function twitchLine(line,ctx){
  if(line.startsWith('PING')){ctx.ws.send('PONG :tmi.twitch.tv');return}
  let tags={},rest=line;
  if(rest[0]==='@'){const sp=rest.indexOf(' ');tags=parseTags(rest.slice(1,sp));rest=rest.slice(sp+1)}
  if(/ (001|ROOMSTATE) /.test(rest)||/^:tmi\.twitch\.tv (001|ROOMSTATE)/.test(rest)){ctx.onLive();return}
  const m=rest.match(/^:([^!]+)![^ ]+ PRIVMSG #[^ ]+ :(.*)$/);
  if(!m)return;
  let text=m[2];
  const act=text.match(/^\u0001ACTION (.*)\u0001$/);if(act)text=act[1];
  const badges={};
  (tags.badges||'').split(',').filter(Boolean).forEach(b=>{const [n,v]=b.split('/');badges[n]=v});
  const info={};
  (tags['badge-info']||'').split(',').filter(Boolean).forEach(b=>{const [n,v]=b.split('/');info[n]=v});
  const roles=new Set();
  if('subscriber' in badges||'founder' in badges||tags.subscriber==='1')roles.add('sub');
  if('founder' in badges)roles.add('og');
  if('vip' in badges||tags.vip==='1')roles.add('vip');
  if('moderator' in badges||tags.mod==='1')roles.add('mod');
  const months=parseInt(info.subscriber||badges.subscriber||'0',10)||0;
  handleChat({platform:'twitch',login:m[1],name:tags['display-name']||m[1],text,roles:Array.from(roles),months,broadcaster:'broadcaster' in badges});
}

/* ---------- Kick (Pusher / WebSocket) ---------- */
/* Kick sohbet anahtarını zaman zaman değiştiriyor (son değişiklik 2026-10). Bu yüzden önce Kick'ten güncel anahtar istenir,
   olmazsa bilinen anahtarlar sırayla denenir. Anahtar reddedilirse (hata 4001) sıradaki denenir. */
const KICK_DEFAULT_CREDS=[{key:'34bf7a0ff419a2a775b9',cluster:'us2'},{key:'32cbd69e4b950bf97679',cluster:'us2'}];
let kickCreds=[],kickCredIdx=0,kickSwitch=false;
function kickWsUrl(c){return 'wss://ws-'+c.cluster+'.pusher.com/app/'+c.key+'?protocol=7&client=js&version=8.4.0&flash=false'}
function fakeUuid(){try{return crypto.randomUUID()}catch(e){return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c=>{const r=Math.random()*16|0;return(c==='x'?r:(r&3|8)).toString(16)})}}
function digCreds(o,depth){
  if(!o||typeof o!=='object'||depth>5)return null;
  const key=o.app_key||o.appKey||o.key,cluster=o.cluster;
  if(typeof key==='string'&&/^[a-f0-9]{16,40}$/.test(key)&&typeof cluster==='string'&&/^[a-z0-9-]{2,12}$/.test(cluster))return{key,cluster};
  for(const k of Object.keys(o)){const r=digCreds(o[k],depth+1);if(r)return r}
  return null;
}
async function kickGetCreds(){
  const list=[];
  try{
    const ac=new AbortController();const t=setTimeout(()=>ac.abort(),4000);
    const r=await fetch('https://web.kick.com/api/v1/realtime/connection',{
      method:'POST',signal:ac.signal,
      headers:{'content-type':'application/json',accept:'application/json'},
      body:JSON.stringify({client:{id:fakeUuid(),type:'web'},capabilities:{accepted_providers:[{provider:'pusher'}]}})
    });
    clearTimeout(t);
    if(r.ok){const c=digCreds(await r.json(),0);if(c)list.push(c)}
  }catch(e){}
  KICK_DEFAULT_CREDS.forEach(c=>{if(!list.some(x=>x.key===c.key))list.push(c)});
  return list;
}
function parseChatroomId(txt){
  txt=String(txt||'').trim();
  if(!txt)return '';
  if(/^\d{1,12}$/.test(txt))return txt;
  let m=txt.match(/"chatroom"\s*:\s*\{\s*"id"\s*:\s*(\d+)/);
  if(m)return m[1];
  m=txt.match(/"chatroom_id"\s*:\s*(\d+)/);
  if(m)return m[1];
  try{const j=JSON.parse(txt);if(j&&j.chatroom&&j.chatroom.id)return String(j.chatroom.id);if(j&&j.id&&/^\d+$/.test(String(j.id)))return String(j.id)}catch(e){}
  return null;
}
function showKickHelp(msg){
  $('#kickIdField').hidden=false;
  const e=$('#connErr');e.textContent=msg;e.hidden=false;
  const f=$('#kickId');if(f&&!f.value)f.focus();
}
async function kickResolve(slug){
  const manual=(S.kickChatroomId||'').trim();
  if(manual){
    const id=parseChatroomId(manual);
    if(id)return id;
    throw new Error('Kick oda ID kutusundaki yazıdan sayı çıkarılamadı. Sadece sayıyı ya da adreste açılan yazının tamamını yapıştır.');
  }
  const base='https://kick.com/api/';
  const tries=[base+'v2/channels/'+encodeURIComponent(slug),base+'v1/channels/'+encodeURIComponent(slug),base+'v2/channels/'+encodeURIComponent(slug)+'/chatroom'];
  for(const u of tries){
    try{
      const r=await fetch(u,{headers:{accept:'application/json'}});
      if(!r.ok)continue;
      const id=parseChatroomId(await r.text());
      if(id)return id;
    }catch(e){}
  }
  throw new Error('Kick, oda numarasını tarayıcıdan otomatik vermiyor. Aşağıdaki "bu adresi aç" bağlantısına tıkla, açılan sayfadaki yazının hepsini kopyala ve Kick oda ID kutusuna yapıştırıp tekrar Bağlan\'a bas.');
}
function kickMessage(ev,ctx){
  const e=ev.event;
  if(e==='pusher:connection_established'){
    ctx.ws.send(JSON.stringify({event:'pusher:subscribe',data:{auth:'',channel:'chatrooms.'+ctx.chatroomId+'.v2'}}));return;
  }
  if(e==='pusher:ping'){ctx.ws.send(JSON.stringify({event:'pusher:pong',data:{}}));return}
  if(e==='pusher_internal:subscription_succeeded'){ctx.onLive();return}
  if(e==='pusher:error'||e==='pusher_internal:subscription_error'){
    let d=ev.data;if(typeof d==='string'){try{d=JSON.parse(d)}catch(x){d={message:d}}}
    const code=d&&d.code?Number(d.code):0,text=d&&d.message?String(d.message):'';
    if(e==='pusher:error'&&code>=4000&&code<4100&&kickCredIdx<kickCreds.length-1){
      kickCredIdx++;kickSwitch=true;try{ctx.ws.close()}catch(x){}return; // sıradaki anahtarı dene
    }
    want=false;setStatus('error','Kick sohbet odasına katılınamadı');
    showKickHelp(code>=4000&&code<4100
      ?'Kick, bilinen tüm sohbet anahtarlarını reddetti (hata '+code+'). Kick sohbet sistemini yeniden değiştirmiş olabilir; bana bu mesajı yaz, siteyi güncelleyeyim.'
      :'Kick sohbet odasına katılınamadı'+(code?' (hata '+code+(text?' · '+text:'')+')':'')+'. Oda ID yanlış olabilir, adresten tekrar kopyalayıp dene.');
    try{ctx.ws.close()}catch(x){}
    return;
  }
  if(e!=='App\\Events\\ChatMessageEvent')return;
  let d=ev.data;if(typeof d==='string'){try{d=JSON.parse(d)}catch(x){return}}
  if(!d||!d.sender)return;
  const badges=(d.sender.identity&&d.sender.identity.badges)||[];
  const roles=new Set();let months=0,bc=false;
  badges.forEach(b=>{
    switch(b.type){
      case 'subscriber':roles.add('sub');months=Math.max(months,Number(b.count)||0);break;
      case 'founder':roles.add('sub');roles.add('og');break;
      case 'og':roles.add('og');break;
      case 'vip':roles.add('vip');break;
      case 'moderator':roles.add('mod');break;
      case 'broadcaster':bc=true;break;
    }
  });
  const login=d.sender.slug||d.sender.username;
  handleChat({platform:'kick',login,name:d.sender.username||login,text:String(d.content||''),roles:Array.from(roles),months,broadcaster:bc});
}

/* ---------- bağlantı yönetimi ---------- */
let conn=null,want=false,retry=0,retryT=0,demoT=0;
function setStatus(k,t){const s=$('#status');s.dataset.k=k;$('#statusText').textContent=t}
function cleanChannel(v){return v.trim().replace(/^https?:\/\/(www\.)?(twitch\.tv|kick\.com)\//i,'').replace(/^#|^@/,'').split(/[/?]/)[0].toLowerCase()}

async function connect(){
  stopDemo();disconnect(true);
  const ch=cleanChannel(S.channel);
  if(!ch){toast('Kanal adını yaz');return}
  want=true;retry=0;kickCreds=[];kickCredIdx=0;kickSwitch=false;
  await open_(ch);
}
async function open_(ch){
  if(!want)return;
  const platform=S.platform;
  setStatus('connecting',(platform==='twitch'?'Twitch':'Kick')+' · '+ch+' bağlanıyor…');
  syncButtons();
  $('#connErr').hidden=true;
  try{
    let liveT=0,opened=false;
    const ctx={onLive(){clearTimeout(liveT);retry=0;$('#connErr').hidden=true;setStatus('live',(platform==='twitch'?'Twitch':'Kick')+' · '+ch+' sohbeti dinleniyor');syncButtons()}};
    if(platform==='kick'){
      ctx.chatroomId=await kickResolve(ch);if(!want)return;
      if(!kickCreds.length){kickCreds=await kickGetCreds();if(!want)return}
    }
    const ws=new WebSocket(platform==='twitch'?'wss://irc-ws.chat.twitch.tv:443':kickWsUrl(kickCreds[Math.min(kickCredIdx,kickCreds.length-1)]));
    ctx.ws=ws;conn=ws;
    liveT=setTimeout(()=>{
      if(conn!==ws||$('#status').dataset.k==='live')return;
      want=false;
      setStatus('error',(platform==='twitch'?'Twitch':'Kick')+' sohbetine bağlanılamadı');
      const msg=platform==='kick'
        ?'Kick sunucusu 12 saniyede yanıt vermedi. Oda ID\'nin doğru olduğundan ve internetinin Kick\'e açık olduğundan emin ol.'
        :'Twitch sunucusu yanıt vermedi. Kanal adını ve internet bağlantını kontrol et.';
      if(platform==='kick')showKickHelp(msg);else{const e=$('#connErr');e.textContent=msg;e.hidden=false}
      try{ws.close()}catch(x){}
    },12000);
    ws.onopen=()=>{
      opened=true;
      if(platform==='twitch'){
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        ws.send('NICK justinfan'+Math.floor(10000+Math.random()*80000));
        ws.send('JOIN #'+ch);
      }
    };
    ws.onmessage=ev=>{
      try{
        if(platform==='twitch')String(ev.data).split('\r\n').filter(Boolean).forEach(l=>twitchLine(l,ctx));
        else kickMessage(JSON.parse(ev.data),ctx);
      }catch(e){}
    };
    ws.onerror=()=>{};
    ws.onclose=ev=>{
      clearTimeout(liveT);
      if(conn!==ws)return;
      conn=null;
      if(kickSwitch&&want){kickSwitch=false;open_(ch);return}
      if(!want){if($('#status').dataset.k!=='error')setStatus('idle','Bağlı değil');syncButtons();return}
      retry++;
      const name=platform==='twitch'?'Twitch':'Kick';
      const code=ev&&ev.code?ev.code:0;
      const detail='kod '+code+(ev&&ev.reason?' · '+ev.reason:'');
      if(retry>=5){
        want=false;
        setStatus('error',name+' bağlantısı kurulamadı');
        const msg=opened
          ?name+' sunucusu bağlantıyı açtıktan sonra kapattı ('+detail+'). Kanal adını'+(platform==='kick'?' ve oda ID\'sini':'')+' kontrol et, sonra tekrar bağlan.'
          :name+' sunucusuna hiç ulaşılamadı ('+detail+'). İnternet sağlayıcın, DNS ayarın veya güvenlik duvarın engelliyor olabilir. VPN açıp ya da DNS\'i 1.1.1.1 yapıp tekrar dene.';
        if(platform==='kick')showKickHelp(msg);else{const e=$('#connErr');e.textContent=msg;e.hidden=false}
        syncButtons();return;
      }
      const wait=Math.min(15000,1500*retry);
      setStatus('connecting',name+' bağlantısı koptu ('+(opened?detail:'sunucuya ulaşılamadı, '+detail)+'), '+Math.round(wait/1000)+' sn sonra yeniden denenecek ('+retry+'/5)');
      retryT=setTimeout(()=>open_(ch),wait);
    };
  }catch(err){
    want=false;conn=null;
    setStatus('error','Bağlanamadı');syncButtons();
    const msg=err.message||'Bağlantı kurulamadı';
    if(platform==='kick')showKickHelp(msg);else{const e=$('#connErr');e.textContent=msg;e.hidden=false}
  }
}
function disconnect(silent){
  want=false;clearTimeout(retryT);
  if(conn){const c=conn;conn=null;try{c.close()}catch(e){}}
  if(!silent){setStatus('idle','Bağlı değil')}
  syncButtons();
}

/* ---------- test modu ---------- */
const DEMO_NAMES=['Kaan','Elif','Mert','Zeynep','Arda','Defne','Can','Ece','Burak','Selin','Emre','Derya','Yiğit','Ayşe','Onur','İrem','Barış','Naz','Tolga','Melis','Cem','Pınar','Kerem','Sude','Umut','Gizem','Efe','Aslı'];
function startDemo(){
  disconnect(true);stopDemo();
  setStatus('live','Test sohbeti çalışıyor (sahte izleyiciler)');
  let n=0;
  demoT=setInterval(()=>{
    n++;
    const name=DEMO_NAMES[Math.floor(rand()*DEMO_NAMES.length)]+Math.floor(rand()*90+10);
    const r=rand();
    const roles=[];let months=0;
    if(r<.35){roles.push('sub');months=Math.floor(rand()*30)+1}
    if(rand()<.12)roles.push('vip');
    if(rand()<.08)roles.push('og');
    if(rand()<.03)roles.push('mod');
    const texts=[S.keyword||'!çekiliş','selam','gg','kolay gelsin','nasılsınız','😂😂',S.keyword||'!çekiliş',S.keyword||'!çekiliş'];
    handleChat({platform:'demo',login:name,name,text:texts[Math.floor(rand()*texts.length)],roles,months,broadcaster:false});
  },650);
  $('#btnDemo').textContent='Testi durdur';
  syncButtons();
}
function stopDemo(){
  if(demoT){clearInterval(demoT);demoT=0;$('#btnDemo').textContent='Test sohbeti';if(!want)setStatus('idle','Bağlı değil')}
}

/* ---------- katılımı aç/kapat ---------- */
function openEntries(){
  if(!S.keyword.trim()){toast('Önce katılım kelimesini yaz');return}
  open=true;
  closesAt=S.durationMin>0?Date.now()+S.durationMin*60000:0;
  renderState();toast('Katılım açıldı');
}
function closeEntries(){open=false;closesAt=0;renderState();toast('Katılım kapandı')}
setInterval(()=>{
  if(open&&closesAt&&Date.now()>=closesAt){closeEntries();return}
  const t=$('#timer');
  t.textContent=open&&closesAt?'Kalan '+fmtTime(closesAt-Date.now()):'';
},500);

/* ---------- çekiliş ---------- */
function pickWeighted(list){
  const ws=list.map(weightOf);
  const total=ws.reduce((a,b)=>a+b,0);
  let r=rand()*total;
  for(let i=0;i<list.length;i++){r-=ws[i];if(r<0)return list[i]}
  return list[list.length-1];
}
/* ---- çekiliş açılışı: makara + konfeti + ses ---- */
let actx=null,activeClose=null,skipRest=false;
function chime(){
  if(!S.sound)return;
  try{
    actx=actx||new (window.AudioContext||window.webkitAudioContext)();
    if(actx.state==='suspended')actx.resume();
    const t=actx.currentTime;
    [523.25,659.25,783.99,1046.5].forEach((f,i)=>{
      const o=actx.createOscillator(),g=actx.createGain(),s=t+i*.09;
      o.type='triangle';o.frequency.value=f;
      g.gain.setValueAtTime(0,s);g.gain.linearRampToValueAtTime(.16,s+.02);g.gain.exponentialRampToValueAtTime(.001,s+.55);
      o.connect(g);g.connect(actx.destination);o.start(s);o.stop(s+.6);
    });
  }catch(e){}
}
function confetti(){
  const cv=$('#confetti'),c=cv.getContext('2d');
  const dpr=Math.min(window.devicePixelRatio||1,2),W=window.innerWidth,H=window.innerHeight;
  cv.width=W*dpr;cv.height=H*dpr;
  const cols=['#ff6a4d','#f5b73b','#3dd6c0','#ff7ab8','#5aa9ff','#eceef5'];
  const parts=Array.from({length:170},()=>({
    x:W/2+(Math.random()-.5)*180,y:H*.42,vx:(Math.random()-.5)*17,vy:-Math.random()*17-6,
    g:.3+Math.random()*.16,s:5+Math.random()*7,r:Math.random()*6.28,vr:(Math.random()-.5)*.4,c:cols[Math.floor(Math.random()*cols.length)]
  }));
  let raf=0;const t0=performance.now();
  (function f(t){
    c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,W,H);
    let alive=0;
    parts.forEach(p=>{
      p.vy+=p.g;p.vx*=.992;p.x+=p.vx;p.y+=p.vy;p.r+=p.vr;
      if(p.y<H+30){alive++;c.save();c.translate(p.x,p.y);c.rotate(p.r);c.fillStyle=p.c;c.fillRect(-p.s/2,-p.s/4,p.s,p.s/2);c.restore()}
    });
    if(alive&&t-t0<5500)raf=requestAnimationFrame(f);else c.clearRect(0,0,W,H);
  })(t0);
  return()=>{cancelAnimationFrame(raf);c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,cv.width,cv.height)};
}
function showReveal(w,names,k,n,poolSize,fast){
  return new Promise(resolve=>{
    const ov=$('#drawOverlay'),reel=$('#reel'),track=$('#reelTrack'),meta=$('#ovMeta');
    const next=$('#ovNext'),skip=$('#ovSkip'),closeBtn=$('#ovClose');
    const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
    $('#ovCap').textContent=n>1?'Kazanan '+k+' / '+n:'Kazanan';
    $('#ovStub').innerHTML='BİLET<br>#'+k+'<br><span>'+poolSize+' kişi</span>';
    // makara satırları: son satır kazanan
    const N=44,F=40,arr=[];let last='';
    for(let i=0;i<N;i++){
      if(i===F){arr.push(w.name);last=w.name;continue}
      let nm,tries=0;
      do{nm=names[Math.floor(Math.random()*names.length)]}while(nm===last&&names.length>1&&++tries<6);
      arr.push(nm);last=nm;
    }
    track.innerHTML=arr.map((nm,i)=>'<div class="reel-item'+(i===F?' win':'')+'">'+esc(nm)+'</div>').join('');
    reel.classList.remove('landed');meta.classList.remove('show');meta.innerHTML='';
    next.hidden=true;skip.hidden=false;
    ov.hidden=false;
    const ROW=parseFloat(getComputedStyle(reel).getPropertyValue('--row'))||78;
    const dist=(F-1)*ROW;
    let landed=false,stopC=null,done=false;
    const anim=track.animate(
      [{transform:'translateY(0)'},{transform:'translateY('+(-dist)+'px)'}],
      {duration:reduce?400:(fast?3300:4800),easing:'cubic-bezier(.1,.72,.12,1)',fill:'forwards'}
    );
    function land(){
      if(landed)return;landed=true;
      reel.classList.add('landed');
      addWinner(w);
      meta.innerHTML='<span class="plat '+esc(w.platform)+'"></span>'+tagsHtml(w,true)+'<span>'+poolSize+' kişi arasından seçildi</span>';
      meta.classList.add('show');
      if(!reduce)stopC=confetti();
      chime();
      skip.hidden=true;
      next.textContent=k<n?'Sonraki kazanan':'Kapat';
      next.hidden=false;next.focus();
    }
    function finish(stopAll){
      if(done)return;done=true;
      if(stopC)stopC();
      activeClose=null;
      if(stopAll||k>=n)ov.hidden=true;
      resolve();
    }
    anim.onfinish=land;
    skip.onclick=()=>{try{anim.finish()}catch(e){land()}};
    next.onclick=()=>finish(false);
    closeBtn.onclick=()=>{
      if(!landed){try{anim.finish()}catch(e){land()}}
      if(k<n)skipRest=true;
      finish(true);
    };
    activeClose=closeBtn.onclick;
  });
}
function addWinner(p){
  winners.unshift({key:p.key,name:p.name,platform:p.platform,roles:p.roles.slice(),months:p.months||0,at:Date.now(),responded:false});
  const sn=$('#stageName');sn.textContent=p.name;sn.classList.remove('landed');void sn.offsetWidth;sn.classList.add('landed');
  renderWinners();renderParticipants();save();
}
async function draw(){
  if(drawing)return;
  let remaining=pool();
  if(!remaining.length){toast('Havuzda uygun katılımcı yok');return}
  const n=Math.min(Math.max(1,S.winnerCount),remaining.length);
  drawing=true;skipRest=false;syncButtons();
  const names=remaining.map(p=>p.name),poolSize=remaining.length;
  try{
    for(let k=0;k<n;k++){
      const w=pickWeighted(remaining);
      remaining=remaining.filter(x=>x.key!==w.key);
      if(skipRest){addWinner(w);continue}
      await showReveal(w,names,k+1,n,poolSize,k>0);
    }
  }finally{
    drawing=false;$('#drawOverlay').hidden=true;syncButtons();
  }
}
async function reroll(key){
  if(drawing)return;
  const idx=winners.findIndex(w=>w.key===key);if(idx<0)return;
  rejected.add(key);
  const candidates=pool().filter(p=>!winners.some(w=>w.key===p.key));
  if(!candidates.length){rejected.delete(key);toast('Yeniden çekmek için başka katılımcı yok');return}
  drawing=true;skipRest=false;syncButtons();
  const w=pickWeighted(candidates);
  winners.splice(idx,1);
  try{
    await showReveal(w,candidates.map(p=>p.name),1,1,candidates.length,false);
  }finally{
    drawing=false;$('#drawOverlay').hidden=true;syncButtons();
  }
}

/* ---------- arayüz çizimi ---------- */
function tagsHtml(p,full){
  const r=Array.from(effectiveRoles(p));
  const order=ROLE_ORDER.filter(x=>r.includes(x));
  if(!order.length)return full?'<span class="tag normal">Normal</span>':'';
  return order.map(x=>'<span class="tag '+x+'">'+(x==='sub'&&full&&p.months?'Abone '+p.months+' ay':ROLE_LABEL[x])+'</span>').join('');
}
let rafP=0;
function scheduleRender(){if(rafP)return;rafP=requestAnimationFrame(()=>{rafP=0;renderParticipants();renderCount()})}
function renderCount(){
  $('#count').textContent=participants.size;
  $('#poolNum').textContent=pool().length;
}
function renderRule(){
  const mm={exact:'tam olarak',starts:'ile başlayan',contains:'içeren'}[S.match];
  const who=Object.keys(ROLE_LABEL).filter(r=>S.allowed[r]).map(r=>ROLE_LABEL[r]).join(', ')||'kimse';
  $('#ruleLine').innerHTML='Sohbette <code>'+esc(S.keyword||'—')+'</code> '+mm+' mesaj yazan katılır. Katılabilenler: <b>'+esc(who)+'</b>'+(S.weighted?' · çarpanlar açık':'');
}
function renderState(){
  $('#statePill').dataset.open=open?'1':'0';
  $('#stateText').textContent=open?'Katılım açık':'Katılım kapalı';
  syncButtons();
}
function syncButtons(){
  const live=!!conn||want;
  $('#btnConnect').disabled=live&&want&&!!conn;
  $('#btnDisconnect').disabled=!live;
  $('#btnOpen').disabled=open;
  $('#btnClose').disabled=!open;
  $('#btnDraw').disabled=drawing;
}
function renderParticipants(){
  const q=norm($('#search').value||'');
  const rf=$('#roleFilter').value;
  const all=Array.from(participants.values());
  // istatistik
  const cnt={normal:0,sub:0,vip:0,og:0,mod:0};
  all.forEach(p=>{const r=effectiveRoles(p);if(!r.size)cnt.normal++;r.forEach(x=>{cnt[x]++})});
  $('#stats').innerHTML=Object.keys(ROLE_LABEL).map(r=>'<span class="stat"><span class="tag '+r+'">'+ROLE_LABEL[r]+'</span><b>'+cnt[r]+'</b></span>').join('');
  let rows=all.filter(p=>{
    if(q&&!norm(p.name).includes(q))return false;
    if(rf!=='all'){const r=effectiveRoles(p);if(rf==='normal'?r.size>0:!r.has(rf))return false}
    return true;
  }).sort((a,b)=>b.at-a.at);
  const total=rows.length;rows=rows.slice(0,300);
  const html=rows.map(p=>{
    const isNew=newKeys.has(p.key);
    return '<div class="p-row'+(isNew?' new':'')+'" data-key="'+esc(p.key)+'"><span class="plat '+esc(p.platform)+'"></span><span class="nm">'+esc(p.name)+'</span><span class="tags">'+tagsHtml(p,false)+'</span><button class="x" type="button" data-act="rm" aria-label="'+esc(p.name)+' adlı katılımcıyı çıkar">✕</button></div>';
  }).join('');
  newKeys.clear();
  $('#plist').innerHTML=html||'<div class="empty">'+(participants.size?'Filtreye uyan kimse yok.':'Henüz katılımcı yok. Katılımı aç ve sohbete kelimeyi yazdır.')+'</div>';
  if(total>300)$('#plist').insertAdjacentHTML('beforeend','<div class="empty">'+(total-300)+' kişi daha var. Aramayı kullan.</div>');
  renderCount();
}
function renderWinners(){
  const el=$('#winners');
  if(!winners.length){el.innerHTML='<div class="empty">Henüz kazanan yok.</div>';return}
  el.innerHTML=winners.map((w,i)=>{
    const t=new Date(w.at).toLocaleTimeString('tr-TR',{hour:'2-digit',minute:'2-digit'});
    const resp=w.responded?'<span class="resp">✓ sohbete yazdı</span>':'<span>henüz yazmadı</span>';
    return '<div class="ticket" data-key="'+esc(w.key)+'"><div class="main"><div class="name">'+esc(w.name)+'</div><div class="meta"><span class="plat '+esc(w.platform)+'"></span>'+tagsHtml(w,true)+resp+'</div><div class="acts"><button class="btn sm" type="button" data-act="reroll">Yeniden çek</button><button class="btn sm ghost" type="button" data-act="rmwin">Kaldır</button></div></div><div class="stubpart">KAZANAN<br>#'+(winners.length-i)+'<br>'+t+'</div></div>';
  }).join('');
}
function renderFeed(m,hit){
  const el=$('#feed');
  const p={roles:m.roles,months:m.months};
  const d=document.createElement('div');
  d.className='msg'+(hit?' hit':'');
  d.innerHTML='<span class="plat '+esc(m.platform)+'"></span>'+tagsHtml(p,false)+(m.broadcaster?'<span class="tag bc">Yayıncı</span>':'')+'<span class="u">'+esc(m.name)+'</span><span class="t">'+esc(m.text)+'</span>';
  el.appendChild(d);
  while(el.children.length>80)el.removeChild(el.firstChild);
  if(!$('#paneC').hidden)el.scrollTop=el.scrollHeight;
}
function addFeed(m,hit){renderFeed(m,hit)}

/* ---------- CSV ---------- */
function download(name,rows){
  const csv='﻿'+rows.map(r=>r.map(c=>'"'+String(c).replace(/"/g,'""')+'"').join(',')).join('\r\n');
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
  a.download=name;document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(a.href),2000);
}
function roleText(p){const r=Array.from(effectiveRoles(p));return r.length?r.map(x=>ROLE_LABEL[x]).join(' + '):'Normal'}

/* ---------- ayarlar formu ---------- */
function applySettingsToForm(){
  $$('#platSeg button').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.p===S.platform)));
  $('#kickIdField').hidden=S.platform!=='kick';
  $('#channel').value=S.channel;
  $('#kickId').value=S.kickChatroomId;
  updateKickLink();
  $('#keyword').value=S.keyword;
  $('#match').value=S.match;
  $('#duration').value=S.durationMin;
  $('#looseTr').checked=S.looseTr;
  $('#exBroadcaster').checked=S.exBroadcaster;
  $('#blacklist').value=S.blacklist;
  $$('[data-role]').forEach(c=>{c.checked=!!S.allowed[c.dataset.role]});
  $$('[data-w]').forEach(c=>{c.value=S.weights[c.dataset.w]});
  $('#weighted').checked=S.weighted;
  $('#minMonths').value=S.minMonths;
  $('#winnerCount').value=S.winnerCount;
  $('#exWinners').checked=S.exWinners;
  $('#soundOn').checked=S.sound;
  $('#animMode').value=S.anim==='reel'?'reel':'wheel';
}
function bind(sel,ev,fn){$(sel).addEventListener(ev,fn)}
function numVal(sel,min,max,def){const v=parseInt($(sel).value,10);return isNaN(v)?def:Math.min(max,Math.max(min,v))}
function updateKickLink(){
  $('#kickApiLink').href='https://kick.com/api/v2/channels/'+encodeURIComponent(cleanChannel($('#channel').value));
}
function onSettings(){
  updateKickLink();
  S.channel=$('#channel').value;
  S.kickChatroomId=$('#kickId').value;
  S.keyword=$('#keyword').value;
  S.match=$('#match').value;
  S.durationMin=numVal('#duration',0,1440,0);
  S.looseTr=$('#looseTr').checked;
  S.exBroadcaster=$('#exBroadcaster').checked;
  S.blacklist=$('#blacklist').value;
  $$('[data-role]').forEach(c=>{S.allowed[c.dataset.role]=c.checked});
  $$('[data-w]').forEach(c=>{S.weights[c.dataset.w]=Math.min(50,Math.max(1,parseInt(c.value,10)||1))});
  S.weighted=$('#weighted').checked;
  S.minMonths=numVal('#minMonths',0,120,0);
  S.winnerCount=numVal('#winnerCount',1,50,1);
  S.exWinners=$('#exWinners').checked;
  S.sound=$('#soundOn').checked;
  S.anim=$('#animMode').value==='reel'?'reel':'wheel';
  renderRule();renderParticipants();save();
}

/* ---------- iki kez tıkla onayı ---------- */
function armed(btn,label,fn){
  let t=0,armedNow=false;const orig=btn.textContent;
  btn.addEventListener('click',()=>{
    if(armedNow){clearTimeout(t);armedNow=false;btn.textContent=orig;fn();return}
    armedNow=true;btn.textContent=label;
    t=setTimeout(()=>{armedNow=false;btn.textContent=orig},3000);
  });
}

/* ---------- olaylar ---------- */
function init(){
  load();applySettingsToForm();renderRule();renderParticipants();renderWinners();renderState();renderCount();

  $$('#platSeg button').forEach(b=>b.addEventListener('click',()=>{
    S.platform=b.dataset.p;applySettingsToForm();save();
  }));
  ['#channel','#kickId','#keyword','#match','#duration','#looseTr','#exBroadcaster','#blacklist','#weighted','#minMonths','#winnerCount','#exWinners','#soundOn','#animMode'].forEach(s=>{
    bind(s,'input',onSettings);bind(s,'change',onSettings);
  });
  $$('[data-role],[data-w]').forEach(c=>{c.addEventListener('input',onSettings);c.addEventListener('change',onSettings)});
  bind('#search','input',renderParticipants);
  bind('#roleFilter','change',renderParticipants);

  bind('#btnConnect','click',()=>{onSettings();connect()});
  bind('#channel','keydown',e=>{if(e.key==='Enter'){onSettings();connect()}});
  bind('#btnDisconnect','click',()=>disconnect(false));
  bind('#btnDemo','click',()=>{demoT?(stopDemo(),syncButtons()):startDemo()});
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&activeClose)activeClose()});
  if(window.top!==window.self){
    const e=$('#connErr');
    e.textContent='Bu sayfa başka bir sayfanın içinde (önizleme) açık, bu yüzden Twitch ve Kick bağlantısı engellenir. Dosyayı indir ve dosya simgesine çift tıklayarak doğrudan Chrome, Edge veya Firefox ile aç.';
    e.hidden=false;
  }
  bind('#btnOpen','click',openEntries);
  bind('#btnClose','click',closeEntries);
  bind('#btnDraw','click',draw);
  armed($('#btnClear'),'Emin misin? Tekrar tıkla',()=>{participants.clear();rejected.clear();renderParticipants();save();toast('Liste temizlendi')});
  armed($('#btnClearWin'),'Emin misin?',()=>{winners=[];renderWinners();renderParticipants();save()});

  bind('#btnExport','click',()=>{
    const rows=[['Platform','İsim','Roller','Abone ayı','Çarpan','Katılma zamanı']];
    participants.forEach(p=>rows.push([p.platform,p.name,roleText(p),p.months||0,weightOf(p),new Date(p.at).toLocaleString('tr-TR')]));
    download('katilimcilar.csv',rows);
  });
  bind('#btnExportWin','click',()=>{
    const rows=[['Sıra','Platform','İsim','Roller','Sohbete yazdı','Zaman']];
    winners.slice().reverse().forEach((w,i)=>rows.push([i+1,w.platform,w.name,roleText(w),w.responded?'evet':'hayır',new Date(w.at).toLocaleString('tr-TR')]));
    download('kazananlar.csv',rows);
  });

  $('#plist').addEventListener('click',e=>{
    const b=e.target.closest('[data-act="rm"]');if(!b)return;
    participants.delete(b.closest('.p-row').dataset.key);renderParticipants();save();
  });
  $('#winners').addEventListener('click',e=>{
    const b=e.target.closest('[data-act]');if(!b)return;
    const key=b.closest('.ticket').dataset.key;
    if(b.dataset.act==='reroll')reroll(key);
    if(b.dataset.act==='rmwin'){winners=winners.filter(w=>w.key!==key);renderWinners();renderParticipants();save()}
  });

  function tab(which){
    const p=which==='p';
    $('#tabP').setAttribute('aria-selected',String(p));$('#tabC').setAttribute('aria-selected',String(!p));
    $('#paneP').hidden=!p;$('#paneC').hidden=p;
    if(!p){const f=$('#feed');f.scrollTop=f.scrollHeight}
  }
  bind('#tabP','click',()=>tab('p'));bind('#tabC','click',()=>tab('c'));

  if(location.protocol!=='file:'&&location.protocol!=='http:'&&location.protocol!=='https:'){}
}
init();
})();
