'use strict';

var PAGE_HTML = '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{font:15px system-ui;margin:16px;max-width:46rem}h2{margin:0 0 4px}' +
    '.sub{opacity:.75;margin-bottom:14px}.row{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}' +
    'label.sw{display:flex;gap:10px;align-items:flex-start;margin:10px 0}' +
    'label.sw input{margin-top:3px;width:18px;height:18px}' +
    'button{font:inherit;padding:8px 14px}table{border-collapse:collapse;width:100%;margin:10px 0}' +
    'td{padding:6px 10px 6px 0;vertical-align:top;border-bottom:1px solid rgba(128,128,128,.2)}' +
    'td:first-child{opacity:.7;white-space:nowrap;width:155px}#msg{min-height:1.4em;margin:8px 0}' +
    '.err{color:#c0392b}pre{font:12px monospace;background:rgba(128,128,128,.12);padding:10px;border-radius:6px;max-height:200px;overflow:auto}</style>' +
    '<body><h2>Nuvio Auto-Updater</h2>' +
    '<div class="sub">Automatic GitHub release sync &amp; in-place Tizen updater for <a href="https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek" target="_blank" rel="noopener noreferrer">NuvioTVSmart-by-Swiezaczek</a>.</div>' +
    '<label class="sw"><input type="checkbox" id="autoUpdate"><span><b>Automatic background updates</b><br>Checks GitHub Releases every 30 min and stages updates automatically.</span></label>' +
    '<label class="sw"><input type="checkbox" id="autoInstallWhenIdle"><span><b>Install automatically when Nuvio is closed</b><br>Applies staged updates in place without interrupting active playback.</span></label>' +
    '<label class="sw"><input type="checkbox" id="notifyOnUpdate"><span><b>Show TV notification banner after background update</b><br>Uses Vetro Notification Center if installed.</span></label>' +
    '<div class="row"><button id="checkBtn">Check GitHub now</button><button id="installBtn">Install / Apply now</button><button id="rollbackBtn">Rollback previous</button></div>' +
    '<div id="msg"></div>' +
    '<table>' +
    '<tr><td>State</td><td id="s_state">-</td></tr>' +
    '<tr><td>Installed App</td><td id="s_app">-</td></tr>' +
    '<tr><td>Installed Version</td><td id="s_ver">-</td></tr>' +
    '<tr><td>Latest Release</td><td id="s_rel">-</td></tr>' +
    '<tr><td>Local API</td><td id="s_api">-</td></tr>' +
    '<tr><td>Last Check</td><td id="s_chk">-</td></tr>' +
    '<tr><td>Last Update</td><td id="s_upd">-</td></tr>' +
    '<tr><td>Last Error</td><td id="s_err">-</td></tr>' +
    '</table>' +
    '<pre id="logs">Loading...</pre>' +
    '<script>' +
    'function $(i){return document.getElementById(i)}' +
    'function say(t,bad){var m=$("msg");m.textContent=t||"";m.className=bad?"err":""}' +
    'var busyCfg=false;' +
    'function fmtTs(t){return t?new Date(t).toLocaleString():"-"}' +
    'function show(d){' +
    'if(!busyCfg){$("autoUpdate").checked=d.autoUpdate!==false;$("autoInstallWhenIdle").checked=d.autoInstallWhenIdle!==false;$("notifyOnUpdate").checked=d.notifyOnUpdate!==false;}' +
    '$("s_state").textContent=(d.phase||"idle")+(d.progressPercent!=null?" ("+d.progressPercent+"%)":"")+(d.stagedTag?" [staged "+d.stagedTag+"]":"");' +
    '$("s_app").textContent=d.installed?(d.installed.appId+" ("+d.installed.installDir+")"):"Not found";' +
    '$("s_ver").textContent=d.installed?(d.installed.version+(d.installed.channelProtected?" [custom channel protected]":"")):"-";' +
    '$("s_rel").textContent=d.latestRelease?(d.latestRelease.tag+" ("+d.latestRelease.assetName+")"):"-";' +
    '$("s_api").textContent=d.listening?("http://"+d.host+":"+d.port+" ("+d.mode+")"):"stopped";' +
    '$("s_chk").textContent=fmtTs(d.lastCheckAt);' +
    '$("s_upd").textContent=fmtTs(d.lastUpdateAt);' +
    '$("s_err").textContent=d.error||"none";' +
    '$("rollbackBtn").disabled=!d.canRollback;' +
    '$("logs").textContent=(d.logs||[]).join("\\n")||"No logs yet.";' +
    '}' +
    'function poll(){fetch("api/status").then(function(r){return r.json()}).then(show).catch(function(){say("Failed to load status",true)})}' +
    'function saveCfg(){busyCfg=true;fetch("api/config",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({autoUpdate:$("autoUpdate").checked,autoInstallWhenIdle:$("autoInstallWhenIdle").checked,notifyOnUpdate:$("notifyOnUpdate").checked})}).then(function(r){return r.json()}).then(function(d){busyCfg=false;say(d.ok?"Settings saved.":(d.error||"Save failed"),!d.ok);if(d.status)show(d.status);else poll();}).catch(function(){busyCfg=false;say("Save failed",true)})}' +
    '$("autoUpdate").onchange=saveCfg;$("autoInstallWhenIdle").onchange=saveCfg;$("notifyOnUpdate").onchange=saveCfg;' +
    '$("checkBtn").onclick=function(){say("Checking GitHub...");fetch("api/check",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({force:true})}).then(function(r){return r.json()}).then(function(d){say(d.ok?"Check finished.":(d.error||"Check failed"),!d.ok);if(d.status)show(d.status);else poll();}).catch(function(){say("Check failed",true)})};' +
    '$("installBtn").onclick=function(){say("Starting update install...");fetch("api/install",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({relaunchApp:true,detached:true})}).then(function(r){return r.json()}).then(function(d){say(d.ok?"Update started!":(d.error||"Install failed"),!d.ok);if(d.status)show(d.status);else poll();}).catch(function(){say("Install request failed",true)})};' +
    '$("rollbackBtn").onclick=function(){say("Rolling back...");fetch("api/rollback",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}).then(function(r){return r.json()}).then(function(d){say(d.ok?"Rolled back!":(d.error||"Rollback failed"),!d.ok);if(d.status)show(d.status);else poll();}).catch(function(){say("Rollback failed",true)})};' +
    'poll();setInterval(poll,3000);' +
    '</script></body>';

module.exports = {
    PAGE_HTML: PAGE_HTML
};
