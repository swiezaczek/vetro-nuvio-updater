'use strict';

var fs = require('fs');
var path = require('path');
var http = require('http');
var zipLib = require('./zip.js');
var githubLib = require('./github.js');

var SAFE_REL_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
var SAFE_ABS_PATH_RE = /^\/[A-Za-z0-9_./-]+$/;
var SAFE_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
var SAFE_SMACK_RE = /^[A-Za-z0-9_:.-]{1,128}$/;
var PRESERVE_FILES = {
    'config.xml': true,
    'author-signature.xml': true,
    'signature1.xml': true,
    'signature2.xml': true
};

function shQuote(v) {
    return "'" + String(v || '').replace(/'/g, "'\\''") + "'";
}

function mkdirpSync(dir) {
    if (fs.existsSync(dir)) return;
    mkdirpSync(path.dirname(dir));
    try { fs.mkdirSync(dir); } catch (e) { if (!fs.existsSync(dir)) throw e; }
}

function rmrfSync(target) {
    var st;
    try { st = fs.lstatSync(target); } catch (e) { return; }
    if (st.isDirectory()) {
        var names = fs.readdirSync(target);
        for (var i = 0; i < names.length; i++) {
            rmrfSync(path.join(target, names[i]));
        }
        fs.rmdirSync(target);
    } else {
        fs.unlinkSync(target);
    }
}

function readJsonSafe(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function writeJsonAtomic(file, obj) {
    mkdirpSync(path.dirname(file));
    var tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
}

function baseSemver(raw) {
    var m = /(\d+)\.(\d+)\.(\d+)/.exec(String(raw || ''));
    return m ? (m[1] + '.' + m[2] + '.' + m[3]) : null;
}

function parseConfigMeta(xml, fallbackPkgId) {
    var text = String(xml || '');
    var widgetMatch = /<widget\b([^>]*)>/i.exec(text);
    var widgetAttrs = widgetMatch ? widgetMatch[1] : '';
    var idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(widgetAttrs);
    var verMatch = /\bversion\s*=\s*["']([^"']+)["']/i.exec(widgetAttrs);

    var appMatch = /<tizen:application\b([^>]*)>/i.exec(text);
    var appAttrs = appMatch ? appMatch[1] : '';
    var appIdMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(appAttrs);
    var pkgMatch = /\bpackage\s*=\s*["']([^"']+)["']/i.exec(appAttrs);

    var packageId = (pkgMatch && pkgMatch[1]) || fallbackPkgId || '';
    var appId = (appIdMatch && appIdMatch[1]) || '';

    var privileges = [];
    var privRe = /<tizen:privilege\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>/gi;
    var pm;
    while ((pm = privRe.exec(text))) {
        if (privileges.indexOf(pm[1]) < 0) privileges.push(pm[1]);
    }
    privileges.sort();

    var services = [];
    var svcRe = /<tizen:service\b[^>]*\bid\s*=\s*["']([^"']+)["'][^>]*>/gi;
    var sm;
    while ((sm = svcRe.exec(text))) {
        var normSvc = packageId ? sm[1].replace(packageId + '.', 'PKG.') : sm[1];
        if (services.indexOf(normSvc) < 0) services.push(normSvc);
    }
    services.sort();

    return {
        widgetId: idMatch ? idMatch[1] : '',
        version: verMatch ? verMatch[1] : '',
        packageId: packageId,
        appId: appId,
        privileges: privileges,
        services: services
    };
}

function configsCompatible(installedMeta, incomingMeta) {
    if (!installedMeta || !incomingMeta) return { ok: false, reason: 'Missing config.xml metadata' };
    if (incomingMeta.widgetId !== 'https://nuvio.tv') {
        return { ok: false, reason: 'Unexpected widget id: ' + incomingMeta.widgetId };
    }
    var i;
    for (i = 0; i < incomingMeta.privileges.length; i++) {
        if (installedMeta.privileges.indexOf(incomingMeta.privileges[i]) < 0) {
            return {
                ok: false,
                requiresFullReinstall: true,
                reason: 'Update adds new Tizen privilege: ' + incomingMeta.privileges[i]
            };
        }
    }
    for (i = 0; i < incomingMeta.services.length; i++) {
        if (installedMeta.services.indexOf(incomingMeta.services[i]) < 0) {
            return {
                ok: false,
                requiresFullReinstall: true,
                reason: 'Update adds new Tizen service: ' + incomingMeta.services[i]
            };
        }
    }
    return { ok: true };
}

function detectVersionFromBundle(bundleText, fallbackConfigVersion) {
    var text = String(bundleText || '');
    var patterns = [
        /"(\d+\.\d+\.\d+-samsung-[a-z0-9.-]+)"/i,
        /APP_VERSION\s*=\s*"([^"]+)"/,
        /boot v=([0-9]+\.[0-9]+\.[0-9]+[^\s"'\x60]*)/
    ];
    for (var i = 0; i < patterns.length; i++) {
        var m = patterns[i].exec(text);
        if (m && m[1]) return m[1];
    }
    return fallbackConfigVersion || null;
}

function isChannelProtected(version, allowedChannel) {
    var v = String(version || '');
    var expected = String(allowedChannel || 'samsung-vetro');
    var m = /^\d+\.\d+\.\d+-([a-z0-9-]+)\.\d+$/i.exec(v);
    if (!m) return false;
    return m[1].toLowerCase() !== expected.toLowerCase();
}

function hasPopulatedSupabaseEnv(envJsText) {
    return /NUVIO_SUPABASE_URL"\s*:\s*"https?:\/\//i.test(String(envJsText || ''));
}

function discoverNuvioInstall(opts) {
    opts = opts || {};
    var appsRoot = opts.appsRoot || '/opt/usr/apps';
    var preferredPkg = opts.preferredPackageId || 'NuvioTV001';
    if (!fs.existsSync(appsRoot)) return null;

    var candidates = [];
    if (SAFE_ID_RE.test(preferredPkg)) candidates.push(preferredPkg);
    try {
        var dirs = fs.readdirSync(appsRoot);
        for (var i = 0; i < dirs.length; i++) {
            if (candidates.indexOf(dirs[i]) < 0 && SAFE_ID_RE.test(dirs[i])) {
                candidates.push(dirs[i]);
            }
        }
    } catch (e) {}

    for (var j = 0; j < candidates.length; j++) {
        var pkgId = candidates[j];
        var wgtDir = path.join(appsRoot, pkgId, 'res', 'wgt');
        var cfgPath = path.join(wgtDir, 'config.xml');
        if (!fs.existsSync(cfgPath)) continue;
        try {
            var cfgXml = fs.readFileSync(cfgPath, 'utf8');
            var meta = parseConfigMeta(cfgXml, pkgId);
            if (meta.widgetId === 'https://nuvio.tv') {
                var bundlePath = path.join(wgtDir, 'app.bundle.js');
                var bundleText = '';
                if (fs.existsSync(bundlePath)) {
                    bundleText = fs.readFileSync(bundlePath, 'utf8');
                }
                var installedVersion = detectVersionFromBundle(bundleText, meta.version);
                return {
                    packageId: meta.packageId || pkgId,
                    appId: meta.appId || (pkgId + '.NuvioTV'),
                    installDir: wgtDir,
                    configMeta: meta,
                    installedVersion: installedVersion,
                    channelProtected: isChannelProtected(installedVersion, 'samsung-vetro'),
                    smackLabel: 'User::Pkg::' + (meta.packageId || pkgId) + '::RO'
                };
            }
        } catch (e) {}
    }
    return null;
}

function discoverNuvioInstallViaExec(execute, opts) {
    if (typeof execute !== 'function') return Promise.resolve(null);
    var appsRoot = (opts && opts.appsRoot) || '/opt/usr/apps';
    var preferredPkg = (opts && opts.preferredPackageId) || 'NuvioTV001';
    if (!SAFE_ABS_PATH_RE.test(appsRoot) || !SAFE_ID_RE.test(preferredPkg)) {
        return Promise.resolve(null);
    }
    var probeCmd = [
        'FOUND=""',
        'if [ -f ' + shQuote(appsRoot + '/' + preferredPkg + '/res/wgt/config.xml') + ' ] && grep -q "https://nuvio.tv" ' + shQuote(appsRoot + '/' + preferredPkg + '/res/wgt/config.xml') + ' 2>/dev/null; then',
        '  FOUND=' + shQuote(appsRoot + '/' + preferredPkg + '/res/wgt'),
        'else',
        '  for c in ' + shQuote(appsRoot) + '/*/res/wgt/config.xml; do',
        '    [ -f "$c" ] || continue',
        '    if grep -q "https://nuvio.tv" "$c" 2>/dev/null; then FOUND="${c%/config.xml}"; break; fi',
        '  done',
        'fi',
        '[ -n "$FOUND" ] || { echo "NONE"; exit 0; }',
        'echo "DIR:$FOUND"',
        'VER=$(grep -oE "[0-9]+\\.[0-9]+\\.[0-9]+-samsung-[a-z0-9.-]+" "$FOUND/app.bundle.js" 2>/dev/null | head -n 1 || true)',
        'echo "BVER:$VER"',
        'ENVOK=0',
        'if [ -f "$FOUND/nuvio.env.js" ] && grep -q "NUVIO_SUPABASE_URL\\\":\\\"http" "$FOUND/nuvio.env.js" 2>/dev/null; then ENVOK=1; fi',
        'echo "ENVOK:$ENVOK"',
        'echo "CFG_START"',
        'cat "$FOUND/config.xml"',
        'echo "CFG_END"'
    ].join('\n');

    return execute(probeCmd, 10000).then(function (r) {
        if (!r || r.exit_code !== 0) return null;
        var text = String(r.stdout || '');
        if (/^NONE$/m.test(text)) return null;
        var dirM = /^DIR:(.+)$/m.exec(text);
        var bverM = /^BVER:(.*)$/m.exec(text);
        var envM = /^ENVOK:(\d)$/m.exec(text);
        var cfgM = /CFG_START\r?\n([\s\S]*?)\r?\nCFG_END/.exec(text);
        if (!dirM || !cfgM) return null;
        var wgtDir = dirM[1].trim();
        var parts = wgtDir.split('/');
        var pkgGuess = parts.length >= 3 ? parts[parts.length - 3] : preferredPkg;
        var meta = parseConfigMeta(cfgM[1], pkgGuess);
        if (meta.widgetId !== 'https://nuvio.tv') return null;
        var installedVersion = (bverM && bverM[1].trim()) || meta.version || null;
        return {
            packageId: meta.packageId || pkgGuess,
            appId: meta.appId || (pkgGuess + '.NuvioTV'),
            installDir: wgtDir,
            configMeta: meta,
            installedVersion: installedVersion,
            envPopulated: !!(envM && envM[1] === '1'),
            channelProtected: isChannelProtected(installedVersion, 'samsung-vetro'),
            smackLabel: 'User::Pkg::' + (meta.packageId || pkgGuess) + '::RO'
        };
    }, function () {
        return null;
    });
}

function discoverNuvioInstallAsync(execute, opts) {
    var direct = discoverNuvioInstall(opts);
    if (direct) return Promise.resolve(direct);
    return discoverNuvioInstallViaExec(execute, opts);
}

function sendVetroBanner(title, message, level) {
    return new Promise(function (resolve) {
        var payload = JSON.stringify({
            title: String(title || 'Nuvio Updater'),
            message: String(message || ''),
            level: level || 'info',
            duration: 8
        });
        var req = http.request({
            hostname: '127.0.0.1',
            port: 8099,
            path: '/plugins/notification-center/api/notify',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload, 'utf8')
            }
        }, function (res) {
            res.resume();
            resolve(res.statusCode >= 200 && res.statusCode < 300);
        });
        req.setTimeout(3000, function () {
            try { req.abort(); } catch (e) {}
            resolve(false);
        });
        req.on('error', function () { resolve(false); });
        req.end(payload);
    });
}

function isAppRunning(execute, appId) {
    if (typeof execute !== 'function' || !SAFE_ID_RE.test(appId || '')) {
        return Promise.resolve(false);
    }
    var cmd = 'app_launcher -S 2>/dev/null | grep -F -q ' + shQuote(appId + ' (') + ' && echo RUNNING || echo IDLE';
    return execute(cmd, 8000).then(function (res) {
        return /RUNNING/.test(String(res && res.stdout || ''));
    }, function () {
        return false;
    });
}

function buildApplyShellScript(opts) {
    var I = shQuote(opts.installDir);
    var S = shQuote(opts.stagingDir);
    var B = shQuote(opts.backupDir);
    var L = shQuote(opts.listFile);
    var D = shQuote(opts.removeFile);
    var R = shQuote(opts.resultFile);
    var RB_EX = opts.rollbackExistingFile ? shQuote(opts.rollbackExistingFile) : '';
    var RB_ADD = opts.rollbackAddedFile ? shQuote(opts.rollbackAddedFile) : '';
    var appId = opts.appId;
    var pkgId = opts.packageId;
    var semver = opts.baseVersion || '';
    var smack = SAFE_SMACK_RE.test(opts.smackLabel || '') ? opts.smackLabel : '';
    var pkgDb = opts.pkgDb || '/opt/dbspace/.pkgmgr_parser.db';
    var wasDb = opts.wasDb || '/opt/dbspace/.webappservice.db';

    var lines = ['set -e'];
    lines.push('R=' + R);
    lines.push('done_flag=0');
    lines.push('on_exit() {');
    lines.push('  rc=$?');
    lines.push('  if [ "$done_flag" = 0 ] && [ "$rc" != 0 ]; then');
    lines.push('    echo ' + shQuote(JSON.stringify({ ok: false, state: 'failed', to: opts.toVersion, error: 'In-place update script aborted', at: Date.now() })) + ' > "$R" 2>/dev/null || true');
    lines.push('  fi');
    lines.push('}');
    lines.push('trap on_exit EXIT');
    if (opts.killApp && SAFE_ID_RE.test(appId)) {
        lines.push('was_kill ' + shQuote(appId) + ' >/dev/null 2>&1 || app_launcher -k ' + shQuote(appId) + ' >/dev/null 2>&1 || true');
        lines.push('sleep 1');
    }
    lines.push('I=' + I);
    lines.push('S=' + S);
    lines.push('B=' + B);
    lines.push('ensure_dir() {');
    lines.push('  _cur="$I"');
    lines.push('  _rem="$1"');
    lines.push('  while [ -n "$_rem" ]; do');
    lines.push('    _seg="${_rem%%/*}"');
    lines.push('    _cur="$_cur/$_seg"');
    lines.push('    if [ ! -d "$_cur" ]; then');
    lines.push('      mkdir -p "$_cur"');
    lines.push('      chown tizenglobalapp:root "$_cur" 2>/dev/null || true');
    lines.push('      chmod 755 "$_cur" 2>/dev/null || true');
    if (smack) {
        lines.push('      if command -v chsmack >/dev/null 2>&1; then chsmack -a ' + shQuote(smack) + ' "$_cur" 2>/dev/null || true; fi');
    }
    lines.push('    fi');
    lines.push('    case "$_rem" in */*) _rem="${_rem#*/}" ;; *) _rem="" ;; esac');
    lines.push('  done');
    lines.push('}');
    lines.push('rm -rf "$B" && mkdir -p "$B"');
    if (RB_EX) lines.push(': > ' + RB_EX);
    if (RB_ADD) lines.push(': > ' + RB_ADD);
    lines.push('while IFS= read -r n; do');
    lines.push('  [ -n "$n" ] || continue');
    lines.push('  if [ -f "$I/$n" ]; then');
    lines.push('    case "$n" in */*) d="${n%/*}"; mkdir -p "$B/$d" ;; esac');
    lines.push('    cp -p "$I/$n" "$B/$n"');
    if (RB_EX) lines.push('    printf "%s\\n" "$n" >> ' + RB_EX);
    if (RB_ADD) {
        lines.push('  else');
        lines.push('    printf "%s\\n" "$n" >> ' + RB_ADD);
    }
    lines.push('  fi');
    lines.push('done < ' + L);

    lines.push('f=0');
    lines.push('while IFS= read -r n; do');
    lines.push('  [ -n "$n" ] || continue');
    lines.push('  case "$n" in */*) ensure_dir "${n%/*}" || { f=1; break; } ;; esac');
    lines.push('  if cp "$S/$n" "$I/$n.vnew" && chmod 644 "$I/$n.vnew"; then');
    lines.push('    chown tizenglobalapp:root "$I/$n.vnew" 2>/dev/null || true');
    if (smack) {
        lines.push('    if command -v chsmack >/dev/null 2>&1; then chsmack -a ' + shQuote(smack) + ' "$I/$n.vnew" 2>/dev/null || true; fi');
    }
    lines.push('    mv -f "$I/$n.vnew" "$I/$n" || { f=1; break; }');
    lines.push('  else');
    lines.push('    f=1; break');
    lines.push('  fi');
    lines.push('done < ' + L);

    lines.push('if [ "$f" = 1 ]; then');
    lines.push('  while IFS= read -r n; do');
    lines.push('    [ -n "$n" ] || continue');
    lines.push('    rm -f "$I/$n.vnew" 2>/dev/null || true');
    lines.push('    if [ -f "$B/$n" ]; then cp -p "$B/$n" "$I/$n.vnew" && mv -f "$I/$n.vnew" "$I/$n" || true; fi');
    lines.push('  done < ' + L);
    lines.push('  echo ' + shQuote(JSON.stringify({ ok: false, state: 'rolled-back', to: opts.toVersion, at: Date.now() })) + ' > "$R"');
    lines.push('  done_flag=1');
    lines.push('  exit 4');
    lines.push('fi');

    if (opts.removeFile) {
        lines.push('if [ -f ' + D + ' ]; then');
        lines.push('  while IFS= read -r n; do');
        lines.push('    [ -n "$n" ] || continue');
        lines.push('    rm -f "$I/$n" 2>/dev/null || true');
        lines.push('  done < ' + D);
        lines.push('fi');
    }

    if (semver && SAFE_ID_RE.test(pkgId) && SAFE_ABS_PATH_RE.test(pkgDb) && SAFE_ABS_PATH_RE.test(wasDb)) {
        lines.push('if command -v sqlite3 >/dev/null 2>&1; then');
        lines.push('  [ ! -f ' + shQuote(pkgDb) + ' ] || sqlite3 -bail -cmd ".timeout 5000" ' + shQuote(pkgDb) + ' ' + shQuote("UPDATE package_info SET package_version='" + semver + "' WHERE package='" + pkgId + "';") + ' 2>/dev/null || true');
        lines.push('  [ ! -f ' + shQuote(wasDb) + ' ] || sqlite3 -bail -cmd ".timeout 5000" ' + shQuote(wasDb) + ' ' + shQuote("UPDATE widgetinfo SET version='" + semver + "' WHERE pkgname='" + pkgId + "';") + ' 2>/dev/null || true');
        lines.push('fi');
    }

    lines.push('echo ' + shQuote(JSON.stringify({ ok: true, state: 'updated', from: opts.fromVersion || null, to: opts.toVersion, at: Date.now() })) + ' > "$R"');
    lines.push('done_flag=1');

    if (opts.relaunchApp && SAFE_ID_RE.test(appId)) {
        lines.push('sleep 1');
        lines.push('was_execute ' + shQuote(appId) + ' >/dev/null 2>&1 || app_launcher -s ' + shQuote(appId) + ' >/dev/null 2>&1 || true');
    }

    return lines.join('\n') + '\n';
}

function buildDetachedLaunchCmd(scriptFile) {
    var q = shQuote(scriptFile);
    return '_vcmd=$(cat ' + q + ') || exit 1; ' +
        '[ -n "$_vcmd" ] || exit 1; ' +
        'if command -v setsid >/dev/null 2>&1; then ' +
        'setsid sh -c "$_vcmd" >/dev/null 2>&1 </dev/null & ' +
        'elif command -v nohup >/dev/null 2>&1; then ' +
        'nohup sh -c "$_vcmd" >/dev/null 2>&1 </dev/null & ' +
        'else ' +
        'trap \'\' HUP; sh -c "$_vcmd" >/dev/null 2>&1 </dev/null & ' +
        'fi';
}

function buildRollbackShellScript(opts) {
    var I = shQuote(opts.installDir);
    var B = shQuote(opts.backupDir);
    var L = shQuote(opts.listFile);
    var A = shQuote(opts.addedFile);
    var R = shQuote(opts.resultFile);
    var appId = opts.appId;
    var smack = SAFE_SMACK_RE.test(opts.smackLabel || '') ? opts.smackLabel : '';

    var lines = ['set -e'];
    if (opts.killApp && SAFE_ID_RE.test(appId)) {
        lines.push('was_kill ' + shQuote(appId) + ' >/dev/null 2>&1 || app_launcher -k ' + shQuote(appId) + ' >/dev/null 2>&1 || true');
        lines.push('sleep 1');
    }
    lines.push('I=' + I);
    lines.push('B=' + B);
    lines.push('ensure_dir() {');
    lines.push('  _cur="$I"');
    lines.push('  _rem="$1"');
    lines.push('  while [ -n "$_rem" ]; do');
    lines.push('    _seg="${_rem%%/*}"');
    lines.push('    _cur="$_cur/$_seg"');
    lines.push('    if [ ! -d "$_cur" ]; then');
    lines.push('      mkdir -p "$_cur"');
    lines.push('      chown tizenglobalapp:root "$_cur" 2>/dev/null || true');
    lines.push('      chmod 755 "$_cur" 2>/dev/null || true');
    if (smack) {
        lines.push('      if command -v chsmack >/dev/null 2>&1; then chsmack -a ' + shQuote(smack) + ' "$_cur" 2>/dev/null || true; fi');
    }
    lines.push('    fi');
    lines.push('    case "$_rem" in */*) _rem="${_rem#*/}" ;; *) _rem="" ;; esac');
    lines.push('  done');
    lines.push('}');
    lines.push('if [ -f ' + L + ' ]; then');
    lines.push('  while IFS= read -r n; do');
    lines.push('    [ -n "$n" ] || continue');
    lines.push('    if [ -f "$B/$n" ]; then');
    lines.push('      case "$n" in */*) ensure_dir "${n%/*}" ;; esac');
    lines.push('      cp -p "$B/$n" "$I/$n.vnew" && chmod 644 "$I/$n.vnew"');
    lines.push('      chown tizenglobalapp:root "$I/$n.vnew" 2>/dev/null || true');
    if (smack) {
        lines.push('      if command -v chsmack >/dev/null 2>&1; then chsmack -a ' + shQuote(smack) + ' "$I/$n.vnew" 2>/dev/null || true; fi');
    }
    lines.push('      mv -f "$I/$n.vnew" "$I/$n"');
    lines.push('    fi');
    lines.push('  done < ' + L);
    lines.push('fi');
    lines.push('if [ -f ' + A + ' ]; then');
    lines.push('  while IFS= read -r n; do');
    lines.push('    [ -n "$n" ] || continue');
    lines.push('    rm -f "$I/$n" 2>/dev/null || true');
    lines.push('  done < ' + A);
    lines.push('fi');
    lines.push('echo ' + shQuote(JSON.stringify({ ok: true, state: 'rolled-back', to: opts.toVersion || null, at: Date.now() })) + ' > ' + R);
    if (opts.relaunchApp && SAFE_ID_RE.test(appId)) {
        lines.push('sleep 1');
        lines.push('was_execute ' + shQuote(appId) + ' >/dev/null 2>&1 || app_launcher -s ' + shQuote(appId) + ' >/dev/null 2>&1 || true');
    }
    return lines.join('\n') + '\n';
}

function createUpdaterManager(opts) {
    opts = opts || {};
    var dataDir = opts.dataDir || '/opt/usr/home/owner/share/vetro-nuvio-updater';
    var appsRoot = opts.appsRoot || '/opt/usr/apps';
    var execute = opts.execute || null;
    var readConfig = opts.readConfig || function () { return {}; };
    var writeConfig = opts.writeConfig || function (p) { return p; };
    var log = opts.log || function () {};
    var customFetch = opts.fetchImpl || null;
    var notifyBanner = opts.notifyBanner || sendVetroBanner;

    var stateFile = path.join(dataDir, 'state.json');
    var stagingDir = path.join(dataDir, 'staging');
    var backupDir = path.join(dataDir, 'backup');
    var downloadDir = path.join(dataDir, 'downloads');
    var applyListFile = path.join(dataDir, 'apply-list.txt');
    var applyScriptFile = path.join(dataDir, 'apply.sh');
    var removeListFile = path.join(dataDir, 'remove-list.txt');
    var rollbackExistingFile = path.join(dataDir, 'rollback-existing.txt');
    var rollbackAddedFile = path.join(dataDir, 'rollback-added.txt');
    var resultFile = path.join(dataDir, 'result.json');
    var manifestFile = path.join(dataDir, 'installed-files.json');
    var backupMetaFile = path.join(dataDir, 'backup-meta.json');

    var runtime = {
        phase: 'idle',
        progressPercent: null,
        error: null,
        busy: false,
        latestRelease: null,
        stagedRelease: null,
        cachedInstall: null,
        lastInstallProbeAt: 0,
        lastCheckAt: null,
        lastUpdateAt: null
    };
    var queue = Promise.resolve();
    var detachedRefreshTimer = null;
    var detachedRefreshGen = 0;
    var installCacheEpoch = 0;
    var detachedRefreshDelayMs = typeof opts.detachedRefreshDelayMs === 'number' && opts.detachedRefreshDelayMs > 0
        ? opts.detachedRefreshDelayMs
        : 5000;
    var detachedRefreshMaxAttempts = typeof opts.detachedRefreshMaxAttempts === 'number' && opts.detachedRefreshMaxAttempts >= 1
        ? Math.floor(opts.detachedRefreshMaxAttempts)
        : 6;

    function invalidateInstallCache() {
        installCacheEpoch++;
        runtime.cachedInstall = null;
        runtime.lastInstallProbeAt = 0;
    }

    function clearDetachedRefreshTimer() {
        if (detachedRefreshTimer) {
            clearTimeout(detachedRefreshTimer);
            detachedRefreshTimer = null;
        }
    }

    function scheduleDetachedInstallRefresh(attempt, gen) {
        clearDetachedRefreshTimer();
        var tryNum = attempt || 1;
        if (gen !== detachedRefreshGen) return;
        detachedRefreshTimer = setTimeout(function () {
            detachedRefreshTimer = null;
            if (gen !== detachedRefreshGen || runtime.busy) return;
            var res = readJsonSafe(resultFile);
            if (!res) {
                if (tryNum < detachedRefreshMaxAttempts) {
                    scheduleDetachedInstallRefresh(tryNum + 1, gen);
                }
                return;
            }
            refreshInstallInfo(true).catch(function () {});
        }, detachedRefreshDelayMs);
        if (detachedRefreshTimer && detachedRefreshTimer.unref) {
            detachedRefreshTimer.unref();
        }
    }

    function stop() {
        detachedRefreshGen++;
        clearDetachedRefreshTimer();
    }

    function enqueue(fn) {
        var p = queue.then(fn, fn);
        queue = p.then(function () {}, function () {});
        return p;
    }

    function loadPersisted() {
        return readJsonSafe(stateFile) || {};
    }

    function savePersisted(patch) {
        var cur = loadPersisted();
        var keys = Object.keys(patch || {});
        for (var i = 0; i < keys.length; i++) {
            cur[keys[i]] = patch[keys[i]];
        }
        writeJsonAtomic(stateFile, cur);
        return cur;
    }

    function getInstallInfo() {
        return discoverNuvioInstall({
            appsRoot: appsRoot,
            preferredPackageId: opts.preferredPackageId || 'NuvioTV001'
        }) || runtime.cachedInstall;
    }

    function refreshInstallInfo(force) {
        var direct = discoverNuvioInstall({
            appsRoot: appsRoot,
            preferredPackageId: opts.preferredPackageId || 'NuvioTV001'
        });
        if (direct) {
            runtime.cachedInstall = direct;
            runtime.lastInstallProbeAt = Date.now();
            return Promise.resolve(direct);
        }
        if (!force && runtime.cachedInstall && (Date.now() - runtime.lastInstallProbeAt < 30000)) {
            return Promise.resolve(runtime.cachedInstall);
        }
        var epoch = installCacheEpoch;
        return discoverNuvioInstallViaExec(execute, {
            appsRoot: appsRoot,
            preferredPackageId: opts.preferredPackageId || 'NuvioTV001'
        }).then(function (found) {
            if (epoch === installCacheEpoch) {
                runtime.cachedInstall = found;
                runtime.lastInstallProbeAt = Date.now();
            }
            return found;
        });
    }

    function getStatus() {
        var cfg = readConfig();
        var persisted = loadPersisted();
        var install = getInstallInfo();
        var backupMeta = readJsonSafe(backupMetaFile);
        var lastResult = readJsonSafe(resultFile);
        return {
            ok: true,
            phase: runtime.phase,
            busy: runtime.busy,
            progressPercent: runtime.progressPercent,
            error: runtime.error,
            autoUpdate: cfg.autoUpdate !== false,
            autoInstallWhenIdle: cfg.autoInstallWhenIdle !== false,
            notifyOnUpdate: cfg.notifyOnUpdate !== false,
            checkIntervalMinutes: cfg.checkIntervalMinutes || 30,
            repo: cfg.repo || githubLib.DEFAULT_REPO,
            installed: install ? {
                packageId: install.packageId,
                appId: install.appId,
                installDir: install.installDir,
                version: install.installedVersion,
                channelProtected: install.channelProtected
            } : null,
            latestRelease: runtime.latestRelease || persisted.latestRelease || null,
            stagedTag: runtime.stagedRelease ? runtime.stagedRelease.tag : null,
            lastCheckAt: runtime.lastCheckAt || persisted.lastCheckAt || null,
            lastUpdateAt: runtime.lastUpdateAt || persisted.lastUpdateAt || null,
            lastResult: lastResult,
            canRollback: !!(backupMeta && install && backupMeta.packageId === install.packageId)
        };
    }

    function checkNow(checkOpts) {
        checkOpts = checkOpts || {};
        return enqueue(function () {
            var cfg = readConfig();
            var repo = cfg.repo || githubLib.DEFAULT_REPO;
            var persisted = loadPersisted();
            var etag = checkOpts.force ? null : persisted.etag;
            runtime.phase = 'checking';
            runtime.error = null;
            return refreshInstallInfo(!!checkOpts.force).then(function () {
                return githubLib.checkLatestRelease({ repo: repo, etag: etag }, customFetch);
            }).then(function (res) {
                runtime.lastCheckAt = Date.now();
                if (res.notModified) {
                    savePersisted({ lastCheckAt: runtime.lastCheckAt });
                    runtime.latestRelease = persisted.latestRelease || null;
                    runtime.phase = runtime.stagedRelease ? 'ready_pending_idle' : 'idle';
                    return { ok: true, notModified: true, release: runtime.latestRelease };
                }
                runtime.latestRelease = res.release || null;
                savePersisted({
                    etag: res.etag,
                    lastCheckAt: runtime.lastCheckAt,
                    latestRelease: runtime.latestRelease
                });
                runtime.phase = runtime.stagedRelease ? 'ready_pending_idle' : 'idle';
                return { ok: true, notModified: false, release: runtime.latestRelease };
            }, function (err) {
                runtime.error = err && err.message || String(err);
                runtime.phase = 'error';
                throw err;
            });
        });
    }

    function stageRelease(release, install) {
        var cfg = readConfig();
        var repo = cfg.repo || githubLib.DEFAULT_REPO;
        if (!release || !release.url || !release.sha256) {
            return Promise.reject(new Error('No valid release package to download'));
        }
        if (runtime.stagedRelease &&
            runtime.stagedRelease.tag === release.tag &&
            runtime.stagedRelease.sha256 === release.sha256 &&
            fs.existsSync(applyListFile)) {
            return Promise.resolve(runtime.stagedRelease);
        }

        mkdirpSync(downloadDir);
        rmrfSync(stagingDir);
        mkdirpSync(stagingDir);
        var wgtPath = path.join(downloadDir, 'NuvioTV-' + release.tag.replace(/[^A-Za-z0-9._-]/g, '_') + '.wgt');

        runtime.phase = 'downloading';
        runtime.progressPercent = 0;

        return githubLib.downloadAndVerifyWgt({
            url: release.url,
            sha256: release.sha256,
            repo: repo,
            outFile: wgtPath,
            onProgress: function (p) {
                runtime.progressPercent = p && typeof p.percent === 'number' ? p.percent : null;
            }
        }, customFetch).then(function (dl) {
            runtime.phase = 'extracting';
            runtime.progressPercent = null;
            return zipLib.extractArchive(dl.buffer, stagingDir, { skipNames: PRESERVE_FILES });
        }).then(function (extracted) {
            if (!extracted.configXml) {
                throw new Error('Downloaded WGT is missing config.xml');
            }
            var incomingMeta = parseConfigMeta(extracted.configXml, install.packageId);
            var compat = configsCompatible(install.configMeta, incomingMeta);
            if (!compat.ok) {
                throw new Error(compat.reason);
            }

            // Preserve installed nuvio.env.js if incoming lacks Supabase runtime keys.
            var stagedEnv = path.join(stagingDir, 'nuvio.env.js');
            var skipIncomingEnv = false;
            if (fs.existsSync(stagedEnv)) {
                var newEnvText = fs.readFileSync(stagedEnv, 'utf8');
                var installedEnv = path.join(install.installDir, 'nuvio.env.js');
                var curEnvPopulated = !!install.envPopulated;
                var curEnvText = '';
                if (!curEnvPopulated && fs.existsSync(installedEnv)) {
                    curEnvText = fs.readFileSync(installedEnv, 'utf8');
                    curEnvPopulated = hasPopulatedSupabaseEnv(curEnvText);
                }
                if (curEnvPopulated && !hasPopulatedSupabaseEnv(newEnvText)) {
                    if (curEnvText) {
                        fs.writeFileSync(stagedEnv, curEnvText, 'utf8');
                    } else {
                        skipIncomingEnv = true;
                    }
                }
            }

            var safeFiles = [];
            for (var i = 0; i < extracted.files.length; i++) {
                var rel = extracted.files[i];
                if (skipIncomingEnv && rel === 'nuvio.env.js') continue;
                if (!PRESERVE_FILES[rel] && SAFE_REL_PATH_RE.test(rel)) {
                    safeFiles.push(rel);
                }
            }
            if (safeFiles.indexOf('app.bundle.js') < 0) {
                throw new Error('Downloaded WGT is missing app.bundle.js');
            }

            var prevManifest = readJsonSafe(manifestFile);
            var prevFiles = (prevManifest && prevManifest.packageId === install.packageId && Array.isArray(prevManifest.files))
                ? prevManifest.files
                : [];
            var removeFiles = [];
            for (var r = 0; r < prevFiles.length; r++) {
                if (safeFiles.indexOf(prevFiles[r]) < 0 && !PRESERVE_FILES[prevFiles[r]] && SAFE_REL_PATH_RE.test(prevFiles[r])) {
                    if (!(skipIncomingEnv && prevFiles[r] === 'nuvio.env.js')) {
                        removeFiles.push(prevFiles[r]);
                    }
                }
            }

            fs.writeFileSync(applyListFile, safeFiles.join('\n') + '\n', 'utf8');
            fs.writeFileSync(removeListFile, removeFiles.length ? (removeFiles.join('\n') + '\n') : '', 'utf8');

            runtime.stagedRelease = {
                tag: release.tag,
                sha256: release.sha256,
                files: safeFiles,
                removeFiles: removeFiles,
                wgtPath: wgtPath
            };
            return runtime.stagedRelease;
        });
    }

    function executeApply(staged, install, applyOpts) {
        applyOpts = applyOpts || {};
        if (typeof execute !== 'function') {
            return Promise.reject(new Error('Root agent execution is not available'));
        }

        var applyGen = ++detachedRefreshGen;
        clearDetachedRefreshTimer();
        runtime.phase = 'installing';
        runtime.progressPercent = null;
        try { if (fs.existsSync(resultFile)) fs.unlinkSync(resultFile); } catch (e) {}

        var script = buildApplyShellScript({
            installDir: install.installDir,
            stagingDir: stagingDir,
            backupDir: backupDir,
            listFile: applyListFile,
            removeFile: removeListFile,
            rollbackExistingFile: rollbackExistingFile,
            rollbackAddedFile: rollbackAddedFile,
            resultFile: resultFile,
            appId: install.appId,
            packageId: install.packageId,
            fromVersion: install.installedVersion,
            toVersion: staged.tag,
            baseVersion: baseSemver(staged.tag),
            smackLabel: install.smackLabel,
            killApp: applyOpts.killApp !== false,
            relaunchApp: applyOpts.relaunchApp === true,
            pkgDb: opts.pkgDb,
            wasDb: opts.wasDb
        });

        var runPromise;
        if (applyOpts.detached === true) {
            mkdirpSync(dataDir);
            fs.writeFileSync(applyScriptFile, script, 'utf8');
            var detachedCmd = buildDetachedLaunchCmd(applyScriptFile);
            runPromise = execute(detachedCmd, 15000).then(function (r) {
                if (!r || r.exit_code !== 0 || r.timed_out) {
                    throw new Error('Failed to launch background updater script');
                }
                return { detached: true };
            });
        } else {
            runPromise = execute(script, 120000).then(function (r) {
                if (!r || r.exit_code !== 0 || r.timed_out) {
                    throw new Error('In-place update failed: ' + (r && r.stderr ? String(r.stderr).trim() : 'exit ' + (r && r.exit_code)));
                }
                return { detached: false };
            });
        }

        return runPromise.then(function (res) {
            writeJsonAtomic(backupMetaFile, {
                packageId: install.packageId,
                appId: install.appId,
                fromVersion: install.installedVersion,
                toVersion: staged.tag,
                at: Date.now()
            });
            writeJsonAtomic(manifestFile, {
                packageId: install.packageId,
                version: staged.tag,
                files: staged.files,
                updatedAt: Date.now()
            });

            runtime.lastUpdateAt = Date.now();
            runtime.stagedRelease = null;
            invalidateInstallCache();
            runtime.phase = 'idle';
            savePersisted({ lastUpdateAt: runtime.lastUpdateAt });
            try { if (staged.wgtPath && fs.existsSync(staged.wgtPath)) fs.unlinkSync(staged.wgtPath); } catch (e) {}

            log('Updated NuvioTV to ' + staged.tag + (res.detached ? ' (detached relaunch)' : ''));
            if (res.detached) {
                if (applyGen === detachedRefreshGen) {
                    scheduleDetachedInstallRefresh(1, applyGen);
                }
                return { ok: true, tag: staged.tag, detached: true };
            }
            return refreshInstallInfo(true).then(function () {
                return { ok: true, tag: staged.tag, detached: false };
            }, function () {
                return { ok: true, tag: staged.tag, detached: false };
            });
        });
    }

    function installUpdate(reqOpts) {
        reqOpts = reqOpts || {};
        if (!runtime.busy && runtime.phase !== 'checking') {
            runtime.busy = true;
            runtime.error = null;
            runtime.phase = 'checking';
            runtime.progressPercent = null;
            try { if (fs.existsSync(resultFile)) fs.unlinkSync(resultFile); } catch (e) {}
        }
        return enqueue(function () {
            runtime.busy = true;
            runtime.error = null;
            runtime.phase = 'checking';
            runtime.progressPercent = null;
            try { if (fs.existsSync(resultFile)) fs.unlinkSync(resultFile); } catch (e) {}

            return refreshInstallInfo(true).then(function (install) {
                if (!install) {
                    throw new Error('NuvioTV is not installed on this TV');
                }
                if (install.channelProtected && !reqOpts.force) {
                    throw new Error('Installed build uses a protected custom channel (' + install.installedVersion + ')');
                }

                var targetRelease = null;
                var checkPromise;
                if (reqOpts.url && reqOpts.sha256 && reqOpts.tag) {
                    targetRelease = {
                        tag: String(reqOpts.tag),
                        url: String(reqOpts.url),
                        sha256: String(reqOpts.sha256).toLowerCase()
                    };
                    checkPromise = Promise.resolve(targetRelease);
                } else if (runtime.latestRelease && (reqOpts.force || githubLib.isRemoteVersionNewer(runtime.latestRelease.tag, install.installedVersion))) {
                    checkPromise = Promise.resolve(runtime.latestRelease);
                } else {
                    var cfg = readConfig();
                    checkPromise = githubLib.checkLatestRelease({
                        repo: cfg.repo || githubLib.DEFAULT_REPO,
                        etag: null
                    }, customFetch).then(function (r) {
                        runtime.lastCheckAt = Date.now();
                        runtime.latestRelease = r.release || null;
                        savePersisted({ etag: r.etag, lastCheckAt: runtime.lastCheckAt, latestRelease: runtime.latestRelease });
                        if (!runtime.latestRelease) {
                            throw new Error('No Tizen release asset found on GitHub');
                        }
                        return runtime.latestRelease;
                    });
                }

                return checkPromise.then(function (rel) {
                    if (!reqOpts.force && !githubLib.isRemoteVersionNewer(rel.tag, install.installedVersion)) {
                        runtime.phase = 'idle';
                        try {
                            writeJsonAtomic(resultFile, {
                                ok: true,
                                state: 'already-current',
                                from: install.installedVersion || null,
                                to: rel.tag,
                                at: Date.now()
                            });
                        } catch (e) {}
                        return { ok: true, alreadyCurrent: true, tag: rel.tag };
                    }
                    return stageRelease(rel, install).then(function (staged) {
                        return executeApply(staged, install, {
                            killApp: reqOpts.killApp !== false,
                            relaunchApp: reqOpts.relaunchApp !== false,
                            detached: reqOpts.detached === true
                        });
                    });
                });
            }).then(function (result) {
                runtime.busy = false;
                return result;
            }, function (err) {
                runtime.busy = false;
                runtime.error = err && err.message || String(err);
                runtime.phase = 'error';
                throw err;
            });
        });
    }

    function autoSyncCycle(cycleOpts) {
        cycleOpts = cycleOpts || {};
        var cfg = readConfig();
        if (cfg.autoUpdate === false && !cycleOpts.force) {
            return Promise.resolve({ ok: true, skipped: 'disabled' });
        }
        return checkNow({ force: !!cycleOpts.force }).then(function (chk) {
            var install = getInstallInfo();
            if (!install) return { ok: true, skipped: 'not-installed' };
            if (install.channelProtected) return { ok: true, skipped: 'channel-protected' };
            if (!chk.release || !githubLib.isRemoteVersionNewer(chk.release.tag, install.installedVersion)) {
                return { ok: true, upToDate: true };
            }
            return enqueue(function () {
                runtime.busy = true;
                runtime.error = null;
                return stageRelease(chk.release, install).then(function (staged) {
                    return isAppRunning(execute, install.appId).then(function (running) {
                        if (running) {
                            runtime.phase = 'ready_pending_idle';
                            runtime.busy = false;
                            log('Staged Nuvio ' + staged.tag + '; waiting for Nuvio to close before applying.');
                            return { ok: true, staged: true, tag: staged.tag, pendingIdle: true };
                        }
                        if (cfg.autoInstallWhenIdle === false) {
                            runtime.phase = 'ready_pending_idle';
                            runtime.busy = false;
                            return { ok: true, staged: true, tag: staged.tag, autoInstallDisabled: true };
                        }
                        return executeApply(staged, install, {
                            killApp: false,
                            relaunchApp: false,
                            detached: false
                        }).then(function (applied) {
                            runtime.busy = false;
                            if (cfg.notifyOnUpdate !== false) {
                                notifyBanner('Nuvio updated', 'Nuvio TV updated to ' + staged.tag + '.', 'ok');
                            }
                            return applied;
                        });
                    });
                }).catch(function (err) {
                    runtime.busy = false;
                    runtime.error = err && err.message || String(err);
                    runtime.phase = 'error';
                    throw err;
                });
            });
        });
    }

    function tryApplyStagedIfIdle() {
        var cfg = readConfig();
        if (cfg.autoUpdate === false || cfg.autoInstallWhenIdle === false) {
            return Promise.resolve({ ok: false, skipped: 'disabled' });
        }
        if (!runtime.stagedRelease || runtime.busy) {
            return Promise.resolve({ ok: false, skipped: 'nothing-staged' });
        }
        var install = getInstallInfo();
        if (!install || install.channelProtected) {
            return Promise.resolve({ ok: false, skipped: 'protected' });
        }
        return isAppRunning(execute, install.appId).then(function (running) {
            if (running) return { ok: false, running: true };
            return enqueue(function () {
                if (!runtime.stagedRelease) return { ok: false, skipped: 'gone' };
                runtime.busy = true;
                var tag = runtime.stagedRelease.tag;
                return executeApply(runtime.stagedRelease, install, {
                    killApp: false,
                    relaunchApp: false,
                    detached: false
                }).then(function (res) {
                    runtime.busy = false;
                    if (cfg.notifyOnUpdate !== false) {
                        notifyBanner('Nuvio updated', 'Nuvio TV updated to ' + tag + '.', 'ok');
                    }
                    return res;
                }, function (err) {
                    runtime.busy = false;
                    runtime.error = err && err.message || String(err);
                    runtime.phase = 'error';
                    throw err;
                });
            });
        });
    }

    function rollbackUpdate(rbOpts) {
        rbOpts = rbOpts || {};
        return enqueue(function () {
            var meta = readJsonSafe(backupMetaFile);
            return refreshInstallInfo(false).then(function (install) {
                if (!meta || !install || meta.packageId !== install.packageId) {
                    throw new Error('No rollback backup available');
                }
                if (typeof execute !== 'function') {
                    throw new Error('Root agent execution is not available');
                }
                detachedRefreshGen++;
                clearDetachedRefreshTimer();
                runtime.busy = true;
                runtime.phase = 'rolling_back';
                var script = buildRollbackShellScript({
                    installDir: install.installDir,
                    backupDir: backupDir,
                    listFile: rollbackExistingFile,
                    addedFile: rollbackAddedFile,
                    resultFile: resultFile,
                    appId: install.appId,
                    toVersion: meta.fromVersion,
                    smackLabel: install.smackLabel,
                    killApp: rbOpts.killApp !== false,
                    relaunchApp: rbOpts.relaunchApp === true
                });
                return execute(script, 120000).then(function (r) {
                    runtime.busy = false;
                    if (!r || r.exit_code !== 0 || r.timed_out) {
                        runtime.phase = 'error';
                        throw new Error('Rollback failed');
                    }
                    runtime.phase = 'idle';
                    invalidateInstallCache();
                    try { rmrfSync(backupMetaFile); } catch (e) {}
                    return refreshInstallInfo(true).then(function () {
                        return { ok: true, restoredVersion: meta.fromVersion };
                    }, function () {
                        return { ok: true, restoredVersion: meta.fromVersion };
                    });
                }, function (err) {
                    runtime.busy = false;
                    runtime.error = err && err.message || String(err);
                    runtime.phase = 'error';
                    throw err;
                });
            });
        });
    }

    function updateConfig(patch) {
        var cur = readConfig();
        var next = {};
        var ck = Object.keys(cur || {});
        for (var i = 0; i < ck.length; i++) next[ck[i]] = cur[ck[i]];
        if (patch && typeof patch.autoUpdate === 'boolean') next.autoUpdate = patch.autoUpdate;
        if (patch && typeof patch.autoInstallWhenIdle === 'boolean') next.autoInstallWhenIdle = patch.autoInstallWhenIdle;
        if (patch && typeof patch.notifyOnUpdate === 'boolean') next.notifyOnUpdate = patch.notifyOnUpdate;
        if (patch && typeof patch.checkIntervalMinutes === 'number' && patch.checkIntervalMinutes >= 5 && patch.checkIntervalMinutes <= 1440) {
            next.checkIntervalMinutes = Math.round(patch.checkIntervalMinutes);
        }
        writeConfig(next);
        return getStatus();
    }

    return {
        getStatus: getStatus,
        refreshInstallInfo: refreshInstallInfo,
        checkNow: checkNow,
        installUpdate: installUpdate,
        autoSyncCycle: autoSyncCycle,
        tryApplyStagedIfIdle: tryApplyStagedIfIdle,
        rollbackUpdate: rollbackUpdate,
        updateConfig: updateConfig,
        stop: stop
    };
}

module.exports = {
    PRESERVE_FILES: PRESERVE_FILES,
    parseConfigMeta: parseConfigMeta,
    configsCompatible: configsCompatible,
    detectVersionFromBundle: detectVersionFromBundle,
    isChannelProtected: isChannelProtected,
    discoverNuvioInstall: discoverNuvioInstall,
    buildApplyShellScript: buildApplyShellScript,
    buildDetachedLaunchCmd: buildDetachedLaunchCmd,
    buildRollbackShellScript: buildRollbackShellScript,
    createUpdaterManager: createUpdaterManager
};
