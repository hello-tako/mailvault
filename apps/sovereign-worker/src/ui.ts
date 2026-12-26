import { escapeHtml } from "./mime";

export interface LoginPageOptions {
  configured: boolean;
}

export interface AppPageOptions {
  version: string;
  workerName: string;
  hasAi: boolean;
  hasEmail: boolean;
  hasR2: boolean;
}

function safeJsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const SHARED_THEME_CSS = `:root{color-scheme:light dark;--bg:#f2f3ee;--surface:#ffffff;--surface-2:#f7f7f3;--hover:#f4f4ef;--border:#dcded6;--text:#14201b;--muted:#55635c;--accent:#c2381a;--accent-hover:#a92f14;--accent-soft:#fdeee8;--accent-text:#a92f14;--on-accent:#ffffff;--danger:#b4114c;--danger-soft:#fde8ef;--ok:#0f6b47;--ok-soft:#e2f4ea;--warn:#8a5a00;--warn-soft:#fbf0d5;--rail:#12352b;--rail-text:#eaf2ee;--rail-muted:#a9c2b7;--rail-hover:#1b4438;--cta:#ff7148;--cta-ink:#240801;--shadow:0 10px 30px rgba(18,32,27,.10);--radius:16px;--font:"Be Vietnam Pro",system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;--display:"Bricolage Grotesque",var(--font);--mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0e1412;--surface:#151d1a;--surface-2:#1b2521;--hover:#1d2924;--border:#2e3c36;--text:#eaf0ec;--muted:#aebdb5;--accent:#ff8a66;--accent-hover:#f4744e;--accent-soft:#2f1a13;--accent-text:#ff9c7d;--on-accent:#2a0a02;--danger:#ff7ea8;--danger-soft:#3a1424;--ok:#5fd39a;--ok-soft:#10301f;--warn:#f0bb4c;--warn-soft:#33260a;--rail:#0a100e;--rail-text:#e6eee9;--rail-muted:#8fa89b;--rail-hover:#1f3a30;--cta:#ff7a52;--cta-ink:#240801;--shadow:0 14px 36px rgba(0,0,0,.45)}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#0e1412;--surface:#151d1a;--surface-2:#1b2521;--hover:#1d2924;--border:#2e3c36;--text:#eaf0ec;--muted:#aebdb5;--accent:#ff8a66;--accent-hover:#f4744e;--accent-soft:#2f1a13;--accent-text:#ff9c7d;--on-accent:#2a0a02;--danger:#ff7ea8;--danger-soft:#3a1424;--ok:#5fd39a;--ok-soft:#10301f;--warn:#f0bb4c;--warn-soft:#33260a;--rail:#0a100e;--rail-text:#e6eee9;--rail-muted:#8fa89b;--rail-hover:#1f3a30;--cta:#ff7a52;--cta-ink:#240801;--shadow:0 14px 36px rgba(0,0,0,.45)}
*{box-sizing:border-box}html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:var(--font);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
h1,h2,h3{font-family:var(--display);letter-spacing:-.02em}
button,input,textarea,select{font:inherit;color:inherit}
button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}`;

export function renderLoginHtml(opts: LoginPageOptions): string {
  const unconfiguredBanner = opts.configured
    ? ""
    : '<div class="alert warn">This node has no <code>OWNER_ACCESS_KEY</code> secret configured. Set it in Cloudflare Workers secrets before signing in.</div>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in — MailVault Sovereign Node</title>
<style>
${SHARED_THEME_CSS}
body{min-height:100vh;display:grid;place-items:center;padding:20px;background:var(--rail)}
.card{width:100%;max-width:420px;background:var(--surface);border-radius:24px;padding:36px 32px;box-shadow:var(--shadow)}
.brand{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:10px}
.badge{font-size:11px;font-weight:700;padding:3px 10px;border-radius:999px;background:var(--accent-soft);color:var(--accent-text)}
h1{margin:0;font-size:28px}
p{margin:0 0 22px;color:var(--muted)}
label{display:block;font-size:12.5px;font-weight:600;margin-bottom:6px}
input[type="password"]{width:100%;height:48px;padding:0 14px;border-radius:12px;border:1px solid var(--border);background:var(--surface);margin-bottom:16px}
button[type="submit"]{width:100%;height:48px;border:0;border-radius:999px;background:var(--accent);color:var(--on-accent);font-weight:700;cursor:pointer}
button[type="submit"]:hover{background:var(--accent-hover)}
button[type="submit"]:disabled{opacity:.55;cursor:not-allowed}
.alert{font-size:12.5px;padding:10px 12px;border-radius:12px;margin-bottom:14px}
.alert.err{background:var(--danger-soft);color:var(--danger);display:none}
.alert.warn{background:var(--warn-soft);color:var(--warn)}
code{font-family:var(--mono);font-size:12px}
</style>
</head>
<body>
<main class="card">
  <div class="brand"><h1>MailVault</h1><span class="badge">Sovereign Node</span></div>
  <p>Enter your owner access key to unlock your self-hosted Cloudflare mailbox.</p>
  ${unconfiguredBanner}
  <div id="err" class="alert err" role="alert"></div>
  <form id="login-form" method="post" action="/api/auth/login" novalidate>
    <label for="key">Owner Access Key</label>
    <input id="key" name="key" type="password" autocomplete="current-password" placeholder="Paste access key" required ${opts.configured ? "" : "disabled"}>
    <button id="submit-btn" type="submit" ${opts.configured ? "" : "disabled"}>Unlock Mailbox</button>
  </form>
</main>
<script>
(function(){
  try{var t=localStorage.getItem("mv_theme");if(t==="dark"||t==="light")document.documentElement.setAttribute("data-theme",t);}catch(_e){}
  var form=document.getElementById("login-form");
  var keyEl=document.getElementById("key");
  var btn=document.getElementById("submit-btn");
  var err=document.getElementById("err");
  if(!form)return;
  form.addEventListener("submit",async function(e){
    e.preventDefault();
    err.style.display="none";
    var key=(keyEl.value||"").trim();
    if(!key){err.textContent="Please enter your access key.";err.style.display="block";return;}
    btn.disabled=true;btn.textContent="Unlocking...";
    try{
      var res=await fetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",body:JSON.stringify({key:key})});
      var data=await res.json().catch(function(){return{};});
      if(!res.ok){err.textContent=data.error||"Invalid access key.";err.style.display="block";btn.disabled=false;btn.textContent="Unlock Mailbox";keyEl.select();return;}
      location.replace("/");
    }catch(_ex){
      err.textContent="Network error. Please try again.";err.style.display="block";btn.disabled=false;btn.textContent="Unlock Mailbox";
    }
  });
})();
</script>
</body>
</html>`;
}

export function renderAppHtml(opts: AppPageOptions): string {
  const cfg = safeJsonScript({
    version: opts.version,
    workerName: opts.workerName,
    hasAi: opts.hasAi,
    hasEmail: opts.hasEmail,
    hasR2: opts.hasR2,
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(opts.workerName)} — MailVault Sovereign</title>
<style>
${SHARED_THEME_CSS}
body{height:100vh;height:100dvh;display:flex;flex-direction:column;overflow:hidden}
header{height:64px;flex:0 0 auto;background:var(--rail);color:var(--rail-text);display:flex;align-items:center;gap:12px;padding:0 16px}
header .btn{background:transparent;border-color:transparent;color:var(--rail-text)}
header .btn:hover{background:var(--rail-hover)}
header .btn.primary{background:var(--cta);color:var(--cta-ink);font-weight:700}
header .btn.primary:hover{background:var(--cta);filter:brightness(1.07)}
.brand{display:flex;align-items:center;gap:8px;min-width:216px}
.brand strong{font-family:var(--display);font-size:19px;letter-spacing:-.02em}
header .brand .pill{background:var(--rail-hover);color:var(--rail-muted)}
.pill{font-size:11px;font-weight:700;padding:2px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent-text);white-space:nowrap}
.pill.ok{background:var(--ok-soft);color:var(--ok)}
.pill.warn{background:var(--warn-soft);color:var(--warn)}
.pill.fail{background:var(--danger-soft);color:var(--danger)}
.search-wrap{flex:1;max-width:560px;display:flex;gap:6px}
.search-wrap input{flex:1;height:40px;padding:0 16px;border-radius:999px;border:1px solid transparent;background:var(--rail-hover);color:var(--rail-text);min-width:0}
.search-wrap input::placeholder{color:var(--rail-muted)}
.hdr-actions{margin-left:auto;display:flex;align-items:center;gap:6px}
.btn{height:36px;padding:0 14px;border-radius:999px;border:1px solid var(--border);background:var(--surface);cursor:pointer;font-size:13px;font-weight:600;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;text-decoration:none}
.btn:hover{background:var(--hover)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.btn.primary:hover{background:var(--accent-hover)}
.btn.danger{color:var(--danger);border-color:var(--danger-soft)}
.btn.danger:hover{background:var(--danger-soft)}
.btn.sm{height:30px;padding:0 12px;font-size:12px}
.btn:disabled{opacity:.5;cursor:not-allowed}
.shell{flex:1;min-height:0;display:grid;grid-template-columns:232px minmax(320px,400px) 1fr}
nav{background:var(--rail);color:var(--rail-text);padding:8px 12px;display:flex;flex-direction:column;gap:3px;overflow-y:auto}
.nav-item{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:38px;padding:0 14px;border-radius:12px;border:0;background:transparent;color:inherit;cursor:pointer;font-size:13.5px;text-align:left;width:100%}
.nav-item:hover{background:var(--rail-hover)}
.nav-item.active{background:#f2f3ee;color:#12352b;font-weight:700}
.nav-sep{height:1px;background:var(--rail-hover);margin:8px 10px}
.nav-meta{margin-top:auto;padding:10px 14px;font-size:11px;color:var(--rail-muted)}
.count{font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums}
.nav-item .count{color:inherit;opacity:.75}
.list-pane{background:var(--surface);border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0}
.pane-bar{padding:12px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:60px}
.pane-bar h2{margin:0;font-size:22px;text-transform:capitalize}
.list-scroll{flex:1;overflow-y:auto}
.msg-row{width:100%;text-align:left;border:0;border-bottom:1px solid var(--border);border-left:3px solid transparent;background:transparent;padding:14px 16px 14px 13px;cursor:pointer;display:grid;grid-template-columns:minmax(0,1fr);gap:2px}
.msg-row:hover{background:var(--hover)}
.msg-row.unread{border-left-color:var(--cta)}
.msg-row.selected{background:var(--accent-soft);border-left-color:var(--accent)}
.msg-row.unread .row-sender,.msg-row.unread .row-subj{font-weight:700}
.row-top{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--muted)}
.row-sender{color:var(--text);font-size:14.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row-subj{font-size:13.5px;overflow:hidden;white-space:nowrap;display:flex;align-items:center;gap:8px}
.row-subj>span:first-child{overflow:hidden;text-overflow:ellipsis}
.row-prev{font-size:13px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.otp-chip{background:var(--surface);border:1px dashed var(--accent);color:var(--accent-text);font-family:var(--mono);font-size:12px;font-weight:600;letter-spacing:.06em;padding:1px 8px;border-radius:8px;flex:0 0 auto}
.load-more{padding:14px;text-align:center}
.reader-pane{background:var(--bg);display:flex;flex-direction:column;min-height:0;overflow:hidden}
.reader-scroll{flex:1;overflow-y:auto;padding:14px}
.reader-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;max-width:920px;margin:0 auto}
.reader-head{padding:24px 24px 18px;border-bottom:1px solid var(--border);display:grid;gap:10px}
.reader-subj{margin:0;font-size:26px;line-height:1.15;display:flex;align-items:center;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere}
.reader-subj .pill{font-family:var(--font);letter-spacing:0}
.reader-meta{font-size:12.5px;color:var(--muted);display:flex;flex-wrap:wrap;gap:8px 16px;justify-content:space-between;overflow-wrap:anywhere}
.reader-actions{padding:12px 24px;border-bottom:1px solid var(--border);background:var(--surface-2);display:flex;flex-wrap:wrap;gap:6px}
.ai-box{margin:14px 24px 0;padding:14px 16px;border-radius:12px;background:var(--accent-soft);font-size:13px}
.ai-box h3{margin:0 0 6px;font-size:14px;color:var(--accent-text)}
.ai-box ul{margin:6px 0 0 18px;padding:0}
.thread-bar{padding:12px 24px;border-bottom:1px solid var(--border);display:flex;flex-direction:column;gap:4px;background:var(--surface-2)}
.thread-item{display:flex;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;border:1px solid transparent;background:var(--surface);cursor:pointer;font-size:12.5px;text-align:left}
.thread-item.active{border-color:var(--accent);font-weight:600}
.reader-body{padding:0}
.mail-frame{width:100%;min-height:420px;border:0;background:#fff;display:block}
.mail-text{margin:0;padding:24px;white-space:pre-wrap;word-break:break-word;font-family:var(--font);font-size:14.5px;line-height:1.7}
.att-list{padding:14px 24px;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;gap:8px}
.att-link{display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:12px;border:1px solid var(--border);text-decoration:none;font-size:12.5px;color:var(--text);overflow-wrap:anywhere}
.att-link:hover{border-color:var(--accent)}
.empty{padding:56px 20px;text-align:center;color:var(--muted)}
.aliases-wrap{padding:24px 16px;overflow-y:auto;grid-column:2 / -1}
.aliases-card{max-width:760px;margin:0 auto;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:24px}
.alias-form{display:grid;grid-template-columns:1fr 180px auto;gap:8px;margin-bottom:16px}
.alias-form input,.field input,.field textarea{height:42px;padding:0 12px;border-radius:12px;border:1px solid var(--border);background:var(--surface);width:100%}
.field textarea{height:200px;padding:12px;resize:vertical}
.alias-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:12px 0;border-bottom:1px solid var(--border)}
.alias-row:last-child{border-bottom:0}
.modal-bg{position:fixed;inset:0;background:rgba(8,18,14,.55);display:none;place-items:center;padding:16px;z-index:50}
.modal-bg.open{display:grid}
.modal{width:100%;max-width:580px;max-height:calc(100dvh - 32px);overflow-y:auto;background:var(--surface);border-radius:var(--radius);box-shadow:var(--shadow)}
.modal-head{padding:12px 18px;background:var(--rail);color:var(--rail-text);display:flex;justify-content:space-between;align-items:center}
.modal-head h2{margin:0;font-size:17px}
.modal-head .btn{background:transparent;border-color:transparent;color:var(--rail-text)}
.modal-body{padding:18px;display:grid;gap:12px}
.field label{display:block;font-size:12px;font-weight:600;color:var(--muted);margin-bottom:4px}
.modal-foot{padding:12px 18px;border-top:1px solid var(--border);display:flex;justify-content:flex-end;gap:8px}
.toast{position:fixed;bottom:16px;right:16px;background:var(--text);color:var(--surface);padding:10px 16px;border-radius:999px;font-size:13px;display:none;z-index:60}
.hidden{display:none !important}
.mobile-back{display:none}
@media (max-width:960px){
  .shell{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  header{height:auto;flex-wrap:wrap;gap:8px;padding:10px 12px}
  nav{flex-direction:row;overflow-x:auto;padding:0 10px 10px;scrollbar-width:none}
  .nav-item{width:auto;flex:0 0 auto;min-height:44px;border-radius:999px;white-space:nowrap}
  .nav-sep,.nav-meta{display:none}
  .brand{min-width:auto}.brand .pill{display:none}
  .search-wrap{order:3;flex-basis:100%;max-width:none}
  .hdr-actions .btn{height:44px;padding:0 10px}
  .shell.reading .list-pane{display:none}
  .shell:not(.reading) .reader-pane{display:none}
  .reader-scroll{padding:0}
  .reader-card{border:0;border-radius:0;min-height:100%}
  .reader-head,.reader-actions{padding-left:16px;padding-right:16px}
  .reader-actions .btn{height:44px}
  .aliases-wrap{grid-column:1 / -1;padding:12px}
  .alias-form{grid-template-columns:minmax(0,1fr)}
  .mobile-back{display:inline-flex}
}
@media (max-width:420px){.brand{display:none}.hdr-actions{margin:0;width:100%;justify-content:space-between}}
</style>
</head>
<body>
<header>
  <div class="brand"><strong>MailVault</strong><span class="pill">Sovereign</span></div>
  <form id="search-form" class="search-wrap" role="search">
    <input id="search-input" type="search" placeholder="Search subject, sender, body...">
  </form>
  <div class="hdr-actions">
    <button id="compose-btn" class="btn primary" type="button">Compose</button>
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
    <button id="theme-btn" class="btn" type="button" title="Toggle theme">Theme</button>
    <button id="logout-btn" class="btn" type="button">Sign out</button>
  </div>
</header>

<div id="shell" class="shell">
  <nav id="nav" aria-label="Folders">
    <button class="nav-item active" type="button" data-folder="inbox"><span>Inbox</span><span class="count" data-count="inbox">0</span></button>
    <button class="nav-item" type="button" data-folder="unread"><span>Unread</span><span class="count" data-count="unread">0</span></button>
    <button class="nav-item" type="button" data-folder="starred"><span>Starred</span><span class="count" data-count="starred">0</span></button>
    <button class="nav-item" type="button" data-folder="sent"><span>Sent</span><span class="count" data-count="sent">0</span></button>
    <button class="nav-item" type="button" data-folder="archived"><span>Archive</span><span class="count" data-count="archived">0</span></button>
    <button class="nav-item" type="button" data-folder="spam"><span>Spam</span><span class="count" data-count="spam">0</span></button>
    <button class="nav-item" type="button" data-folder="trash"><span>Trash</span><span class="count" data-count="trash">0</span></button>
    <div class="nav-sep"></div>
    <button class="nav-item" type="button" data-view="aliases"><span>Aliases</span></button>
    <div class="nav-meta">v${escapeHtml(opts.version)}</div>
  </nav>

  <section id="list-pane" class="list-pane" aria-label="Messages">
    <div class="pane-bar">
      <h2 id="folder-title">Inbox</h2>
      <button id="empty-trash-btn" class="btn sm danger hidden" type="button">Empty trash</button>
    </div>
    <div id="msg-list" class="list-scroll"></div>
  </section>

  <section id="reader-pane" class="reader-pane" aria-label="Message reader">
    <div id="reader-scroll" class="reader-scroll">
      <div class="empty">Select a message to read.</div>
    </div>
  </section>

  <section id="aliases-pane" class="aliases-wrap hidden" aria-label="Aliases">
    <div class="aliases-card">
      <h2 style="margin:0 0 12px">Email Aliases</h2>
      <form id="alias-form" class="alias-form">
        <input id="alias-addr" type="email" placeholder="alias@yourdomain.com" required>
        <input id="alias-label" type="text" placeholder="Label (optional)">
        <button class="btn primary" type="submit">Add alias</button>
      </form>
      <div id="alias-list"></div>
    </div>
  </section>
</div>

<div id="compose-modal" class="modal-bg" role="dialog" aria-modal="true" aria-labelledby="compose-title">
  <div class="modal">
    <div class="modal-head">
      <h2 id="compose-title">New message</h2>
      <button id="compose-close" class="btn sm" type="button">Close</button>
    </div>
    <form id="compose-form">
      <div class="modal-body">
        <div class="field"><label for="c-from">From</label><input id="c-from" list="alias-options" type="email" required placeholder="you@yourdomain.com"><datalist id="alias-options"></datalist></div>
        <div class="field"><label for="c-to">To</label><input id="c-to" type="text" required placeholder="recipient@example.com"></div>
        <div class="field"><label for="c-cc">Cc (optional)</label><input id="c-cc" type="text" placeholder="comma-separated"></div>
        <div class="field"><label for="c-subj">Subject</label><input id="c-subj" type="text" required></div>
        <div class="field"><label for="c-body">Message</label><textarea id="c-body" required></textarea></div>
      </div>
      <div class="modal-foot">
        <button id="compose-cancel" class="btn" type="button">Cancel</button>
        <button id="compose-send" class="btn primary" type="submit">Send</button>
      </div>
    </form>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script id="mv-cfg" type="application/json">${cfg}</script>
<script>
(function(){
  var cfg=JSON.parse(document.getElementById("mv-cfg").textContent||"{}");
  var state={view:"mail",folder:"inbox",q:"",items:[],nextCursor:null,selectedId:null,currentMsg:null,aliases:[],replyToId:null,replyRefs:null};
  var shell=document.getElementById("shell");
  var listPane=document.getElementById("list-pane");
  var readerPane=document.getElementById("reader-pane");
  var aliasesPane=document.getElementById("aliases-pane");
  var msgList=document.getElementById("msg-list");
  var readerScroll=document.getElementById("reader-scroll");
  var folderTitle=document.getElementById("folder-title");
  var emptyTrashBtn=document.getElementById("empty-trash-btn");
  var searchInput=document.getElementById("search-input");
  var toastEl=document.getElementById("toast");
  var composeModal=document.getElementById("compose-modal");
  var toastTimer=null;

  try{var saved=localStorage.getItem("mv_theme");if(saved==="dark"||saved==="light")document.documentElement.setAttribute("data-theme",saved);}catch(_e){}

  function toast(msg){
    toastEl.textContent=msg;toastEl.style.display="block";
    clearTimeout(toastTimer);toastTimer=setTimeout(function(){toastEl.style.display="none";},2800);
  }
  function fmtDate(iso){
    try{var d=new Date(iso);var now=new Date();return d.toDateString()===now.toDateString()?d.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}):d.toLocaleDateString([],{month:"short",day:"numeric"});}catch(_e){return iso||"";}
  }
  function fmtSize(n){
    if(!n)return"0 B";if(n<1024)return n+" B";if(n<1048576)return(n/1024).toFixed(1)+" KB";return(n/1048576).toFixed(1)+" MB";
  }
  async function api(path,opts){
    var merged=Object.assign({credentials:"same-origin"},opts||{});
    var hdrs=Object.assign({"x-mailvault-csrf":"1"},merged.headers||{});
    merged.headers=hdrs;
    var res=await fetch(path,merged);
    if(res.status===401){location.replace("/");throw new Error("Unauthorized");}
    var data=await res.json().catch(function(){return{};});
    if(!res.ok)throw new Error(data.error||("HTTP "+res.status));
    return data;
  }
  function el(tag,cls,text){
    var node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined)node.textContent=text;return node;
  }
  function updateCounts(counts){
    if(!counts)return;
    document.querySelectorAll("[data-count]").forEach(function(node){
      var k=node.getAttribute("data-count");var v=Number(counts[k]||0);node.textContent=v>0?String(v):"";
    });
  }
  function renderList(){
    msgList.textContent="";
    if(state.items.length===0){
      msgList.appendChild(el("div","empty",state.q?"No matching messages.":"No messages in this folder."));return;
    }
    state.items.forEach(function(m){
      var row=el("button","msg-row"+(m.isRead?"":" unread")+(m.id===state.selectedId?" selected":""));
      row.type="button";row.dataset.id=m.id;
      var top=el("div","row-top");
      top.appendChild(el("span","row-sender",(m.starred?"★ ":"")+(m.direction==="OUT"?"To: "+m.recipient:(m.senderName||m.sender))));
      top.appendChild(el("span","",fmtDate(m.receivedAt)));
      var subj=el("div","row-subj");
      subj.appendChild(el("span","",m.subject||"(No subject)"));
      if(m.hasAttachments)subj.appendChild(el("span","count","[att]"));
      if(m.otpCode)subj.appendChild(el("span","otp-chip",m.otpCode));
      row.appendChild(top);row.appendChild(subj);row.appendChild(el("div","row-prev",m.preview||""));
      msgList.appendChild(row);
    });
    if(state.nextCursor){
      var wrap=el("div","load-more");
      var btn=el("button","btn sm","Load more");btn.type="button";
      btn.addEventListener("click",function(){loadMessages(true);});
      wrap.appendChild(btn);msgList.appendChild(wrap);
    }
  }
  function buildSrcDoc(html){
    return '<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.5;color:#1f1f1f;word-wrap:break-word}img{max-width:100%;height:auto}pre{overflow-x:auto}</style></head><body>'+html+"</body></html>";
  }
  function renderReader(m){
    readerScroll.textContent="";
    if(!m){readerScroll.appendChild(el("div","empty","Select a message to read."));return;}
    var card=el("article","reader-card");
    var head=el("div","reader-head");
    var subj=el("h2","reader-subj");
    subj.appendChild(el("span","",m.subject||"(No subject)"));
    if(m.authVerdict){
      var cls=m.authVerdict==="PASS"?"pill ok":(m.authVerdict==="FAIL"?"pill fail":"pill warn");
      subj.appendChild(el("span",cls,m.authVerdict));
    }
    if(m.otpCode){
      var otpBtn=el("button","btn sm", "Copy OTP: "+m.otpCode);otpBtn.type="button";
      otpBtn.addEventListener("click",function(){if(navigator.clipboard)navigator.clipboard.writeText(m.otpCode).then(function(){toast("OTP copied");});});
      subj.appendChild(otpBtn);
    }
    head.appendChild(subj);
    var meta=el("div","reader-meta");
    meta.appendChild(el("span","",(m.senderName?m.senderName+" <"+m.sender+">":m.sender)+" -> "+m.recipient));
    meta.appendChild(el("span","",new Date(m.receivedAt).toLocaleString()));
    head.appendChild(meta);
    card.appendChild(head);

    var acts=el("div","reader-actions");
    var back=el("button","btn sm mobile-back","Back");back.type="button";
    back.addEventListener("click",function(){shell.classList.remove("reading");});
    acts.appendChild(back);
    function addAct(label,fn,cls){var b=el("button","btn sm"+(cls?" "+cls:""),label);b.type="button";b.addEventListener("click",fn);acts.appendChild(b);return b;}
    addAct("Reply",function(){openCompose(m);});
    addAct(m.starred?"Unstar":"Star",function(){patchMsg(m.id,{starred:!m.starred});});
    addAct(m.isRead?"Mark unread":"Mark read",function(){patchMsg(m.id,{isRead:!m.isRead});});
    addAct(m.archived?"Unarchive":"Archive",function(){patchMsg(m.id,{archived:!m.archived});});
    addAct(m.isSpam?"Not spam":"Spam",function(){patchMsg(m.id,{isSpam:!m.isSpam});});
    if(m.trashed){
      addAct("Restore",function(){patchMsg(m.id,{trashed:false});});
      addAct("Delete forever",function(){deleteMsg(m.id);},"danger");
    }else{
      addAct("Trash",function(){patchMsg(m.id,{trashed:true});},"danger");
    }
    if(m.remoteImagesBlocked>0){
      addAct("Load remote images ("+m.remoteImagesBlocked+")",async function(){
        var loaded=await api("/api/messages/"+encodeURIComponent(m.id)+"?remoteImages=1&markRead=0");
        state.currentMsg=loaded;renderReader(loaded);
      });
    }
    if(m.hasRaw&&cfg.hasR2){
      var rawA=el("a","btn sm","Download .eml");rawA.href="/api/messages/"+encodeURIComponent(m.id)+"/raw";rawA.download="";acts.appendChild(rawA);
    }
    if(cfg.hasAi){
      var aiBtn=addAct("AI Summary",async function(){
        aiBtn.disabled=true;aiBtn.textContent="Summarizing...";
        try{
          var r=await api("/api/ai/summarize",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({messageId:m.id})});
          var old=card.querySelector(".ai-box");if(old)old.remove();
          var box=el("div","ai-box");
          box.appendChild(el("h3","","AI Summary"));
          box.appendChild(el("div","",r.summary||""));
          if(Array.isArray(r.keyPoints)&&r.keyPoints.length){
            var ul=el("ul","");r.keyPoints.forEach(function(p){ul.appendChild(el("li","",String(p)));});box.appendChild(ul);
          }
          acts.insertAdjacentElement("afterend",box);
        }catch(ex){toast(ex.message);}finally{aiBtn.disabled=false;aiBtn.textContent="AI Summary";}
      });
    }
    card.appendChild(acts);

    if(Array.isArray(m.thread)&&m.thread.length>1){
      var tbar=el("div","thread-bar");
      m.thread.forEach(function(tm){
        var ti=el("button","thread-item"+(tm.id===m.id?" active":""));ti.type="button";
        ti.appendChild(el("span","",(tm.direction==="OUT"?"You":(tm.senderName||tm.sender))+": "+tm.preview));
        ti.appendChild(el("span","count",fmtDate(tm.receivedAt)));
        ti.addEventListener("click",function(){openMessage(tm.id);});
        tbar.appendChild(ti);
      });
      card.appendChild(tbar);
    }

    var body=el("div","reader-body");
    if(m.htmlBody){
      var iframe=document.createElement("iframe");
      iframe.className="mail-frame";
      iframe.setAttribute("sandbox","allow-popups allow-popups-to-escape-sandbox");
      iframe.setAttribute("referrerpolicy","no-referrer");
      iframe.setAttribute("title","Email content");
      iframe.srcdoc=buildSrcDoc(m.htmlBody);
      body.appendChild(iframe);
    }else{
      body.appendChild(el("pre","mail-text",m.textBody||m.preview||"(Empty message)"));
    }
    card.appendChild(body);

    if(Array.isArray(m.attachments)&&m.attachments.length){
      var al=el("div","att-list");
      m.attachments.forEach(function(a){
        var link=el("a","att-link",a.filename+" ("+fmtSize(a.size||a.sizeBytes)+")");
        link.href="/api/messages/"+encodeURIComponent(m.id)+"/attachments/"+encodeURIComponent(a.id);
        link.download=a.filename;
        al.appendChild(link);
      });
      card.appendChild(al);
    }
    readerScroll.appendChild(card);
  }

  async function loadMessages(append){
    var params=new URLSearchParams({folder:state.folder,limit:"50"});
    if(state.q)params.set("q",state.q);
    if(append&&state.nextCursor)params.set("cursor",state.nextCursor);
    try{
      var data=await api("/api/messages?"+params.toString());
      state.items=append?state.items.concat(data.items||[]):(data.items||[]);
      state.nextCursor=data.nextCursor||null;
      updateCounts(data.counts);
      renderList();
    }catch(ex){toast(ex.message);}
  }
  async function openMessage(id){
    state.selectedId=id;shell.classList.add("reading");renderList();
    readerScroll.textContent="";readerScroll.appendChild(el("div","empty","Loading..."));
    try{
      var m=await api("/api/messages/"+encodeURIComponent(id));
      state.currentMsg=m;
      var item=state.items.find(function(x){return x.id===id;});if(item)item.isRead=true;
      renderList();renderReader(m);
    }catch(ex){toast(ex.message);}
  }
  async function patchMsg(id,patch){
    try{
      await api("/api/messages/"+encodeURIComponent(id),{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify(patch)});
      await loadMessages(false);
      if(state.selectedId===id&&!patch.trashed&&!patch.archived&&!patch.isSpam){await openMessage(id);}
      else if(patch.trashed||patch.archived||patch.isSpam){state.selectedId=null;state.currentMsg=null;shell.classList.remove("reading");renderReader(null);}
    }catch(ex){toast(ex.message);}
  }
  async function deleteMsg(id){
    try{
      await api("/api/messages/"+encodeURIComponent(id),{method:"DELETE"});
      toast("Message deleted");state.selectedId=null;state.currentMsg=null;shell.classList.remove("reading");
      renderReader(null);await loadMessages(false);
    }catch(ex){toast(ex.message);}
  }
  async function loadAliases(){
    try{
      var data=await api("/api/aliases");
      state.aliases=data.items||[];
      var dl=document.getElementById("alias-options");dl.textContent="";
      state.aliases.filter(function(a){return a.status==="ACTIVE";}).forEach(function(a){var o=document.createElement("option");o.value=a.address;dl.appendChild(o);});
      var box=document.getElementById("alias-list");box.textContent="";
      if(state.aliases.length===0){box.appendChild(el("div","empty","No aliases configured yet."));return;}
      state.aliases.forEach(function(a){
        var row=el("div","alias-row");
        var left=el("div","");
        left.appendChild(el("strong","",a.address));
        if(a.label)left.appendChild(el("div","count",a.label));
        var right=el("div","");right.style.display="flex";right.style.gap="6px";right.style.alignItems="center";
        right.appendChild(el("span","pill"+(a.status==="ACTIVE"?" ok":(a.status==="PAUSED"?" warn":" fail")),a.status));
        var nextStatus=a.status==="ACTIVE"?"DISABLED":"ACTIVE";
        var tog=el("button","btn sm",a.status==="ACTIVE"?"Disable":"Enable");tog.type="button";
        tog.addEventListener("click",async function(){
          await api("/api/aliases/"+encodeURIComponent(a.address),{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({status:nextStatus})});
          loadAliases();
        });
        var del=el("button","btn sm danger","Delete");del.type="button";
        del.addEventListener("click",async function(){
          await api("/api/aliases/"+encodeURIComponent(a.address),{method:"DELETE"});
          loadAliases();
        });
        right.appendChild(tog);right.appendChild(del);row.appendChild(left);row.appendChild(right);box.appendChild(row);
      });
    }catch(ex){toast(ex.message);}
  }
  function openCompose(replyMsg){
    state.replyToId=replyMsg&&replyMsg.messageIdHeader?replyMsg.messageIdHeader:null;
    state.replyRefs=replyMsg&&replyMsg.threadKey&&replyMsg.threadKey.indexOf("subj:")!==0?replyMsg.threadKey:null;
    document.getElementById("compose-title").textContent=replyMsg?"Reply":"New message";
    var firstAlias=(state.aliases.find(function(a){return a.status==="ACTIVE";})||{}).address||"";
    document.getElementById("c-from").value=replyMsg&&replyMsg.direction==="IN"?replyMsg.recipient:firstAlias;
    document.getElementById("c-to").value=replyMsg?(replyMsg.direction==="IN"?replyMsg.sender:replyMsg.recipient):"";
    document.getElementById("c-cc").value="";
    var baseSubj=replyMsg?(replyMsg.subject||""):"";
    document.getElementById("c-subj").value=replyMsg?(/^re:/i.test(baseSubj)?baseSubj:"Re: "+baseSubj):"";
    document.getElementById("c-body").value="";
    composeModal.classList.add("open");
    document.getElementById(replyMsg?"c-body":"c-to").focus();
  }
  function closeCompose(){composeModal.classList.remove("open");}

  document.getElementById("nav").addEventListener("click",function(e){
    var btn=e.target.closest(".nav-item");if(!btn)return;
    document.querySelectorAll(".nav-item").forEach(function(n){n.classList.remove("active");});
    btn.classList.add("active");
    var view=btn.getAttribute("data-view");
    if(view==="aliases"){
      state.view="aliases";listPane.classList.add("hidden");readerPane.classList.add("hidden");aliasesPane.classList.remove("hidden");loadAliases();
    }else{
      state.view="mail";state.folder=btn.getAttribute("data-folder")||"inbox";state.nextCursor=null;
      listPane.classList.remove("hidden");readerPane.classList.remove("hidden");aliasesPane.classList.add("hidden");
      folderTitle.textContent=state.folder;
      emptyTrashBtn.classList.toggle("hidden",state.folder!=="trash");
      shell.classList.remove("reading");
      loadMessages(false);
    }
  });
  msgList.addEventListener("click",function(e){var row=e.target.closest(".msg-row");if(row&&row.dataset.id)openMessage(row.dataset.id);});
  document.getElementById("search-form").addEventListener("submit",function(e){e.preventDefault();state.q=searchInput.value.trim();loadMessages(false);});
  document.getElementById("refresh-btn").addEventListener("click",function(){if(state.view==="aliases")loadAliases();else loadMessages(false);});
  document.getElementById("theme-btn").addEventListener("click",function(){
    var cur=document.documentElement.getAttribute("data-theme");
    var next=cur==="dark"?"light":"dark";document.documentElement.setAttribute("data-theme",next);
    try{localStorage.setItem("mv_theme",next);}catch(_e){}
  });
  document.getElementById("logout-btn").addEventListener("click",async function(){
    await fetch("/api/auth/logout",{method:"POST",credentials:"same-origin"});location.replace("/");
  });
  emptyTrashBtn.addEventListener("click",async function(){
    try{var r=await api("/api/messages/empty-trash",{method:"POST"});toast("Deleted "+(r.deleted||0)+" messages");renderReader(null);loadMessages(false);}catch(ex){toast(ex.message);}
  });
  document.getElementById("alias-form").addEventListener("submit",async function(e){
    e.preventDefault();
    var addr=document.getElementById("alias-addr").value.trim();
    var label=document.getElementById("alias-label").value.trim();
    try{
      await api("/api/aliases",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({address:addr,label:label||undefined})});
      document.getElementById("alias-addr").value="";document.getElementById("alias-label").value="";loadAliases();toast("Alias saved");
    }catch(ex){toast(ex.message);}
  });
  document.getElementById("compose-btn").addEventListener("click",function(){openCompose(null);});
  document.getElementById("compose-close").addEventListener("click",closeCompose);
  document.getElementById("compose-cancel").addEventListener("click",closeCompose);
  document.getElementById("compose-form").addEventListener("submit",async function(e){
    e.preventDefault();
    var sendBtn=document.getElementById("compose-send");sendBtn.disabled=true;sendBtn.textContent="Sending...";
    var split=function(v){return v.split(",").map(function(s){return s.trim();}).filter(Boolean);};
    var payload={
      from:document.getElementById("c-from").value.trim(),
      to:split(document.getElementById("c-to").value),
      cc:split(document.getElementById("c-cc").value),
      subject:document.getElementById("c-subj").value.trim(),
      text:document.getElementById("c-body").value,
      inReplyTo:state.replyToId||undefined,
      references:state.replyRefs||undefined
    };
    if(!payload.cc.length)delete payload.cc;
    try{
      await api("/api/send",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)});
      closeCompose();toast("Message sent");if(state.folder==="sent")loadMessages(false);
    }catch(ex){toast(ex.message);}finally{sendBtn.disabled=false;sendBtn.textContent="Send";}
  });

  loadMessages(false);
  loadAliases();
})();
</script>
</body>
</html>`;
}
