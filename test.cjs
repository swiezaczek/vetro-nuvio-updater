'use strict';

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var http = require('http');
var crypto = require('crypto');
var JSZip = require('e:/stremio/NuvioTVSmart/node_modules/jszip');

var address = require('./address.js');
var zipLib = require('./zip.js');
var githubLib = require('./github.js');
var updaterCore = require('./updater-core.js');
var httpApi = require('./http-api.js');
var pack = require('./pack.cjs');

var passed = 0;
function test(name, fn) {
    return Promise.resolve().then(fn).then(function () {
        passed++;
        console.log('PASS:', name);
    });
}

function makeFakeWgt(filesMap) {
    var zip = new JSZip();
    var keys = Object.keys(filesMap);
    for (var i = 0; i < keys.length; i++) {
        zip.file(keys[i], filesMap[keys[i]]);
    }
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function makeConfigXml(opts) {
    opts = opts || {};
    var pkgId = opts.pkgId || 'NuvioTV001';
    var appId = opts.appId || (pkgId + '.NuvioTV');
    var version = opts.version || '1.5.4';
    var extraPriv = opts.extraPrivilege ? ('  <tizen:privilege name="' + opts.extraPrivilege + '"/>\n') : '';
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<widget xmlns:tizen="http://tizen.org/ns/widgets" xmlns="http://www.w3.org/ns/widgets" id="https://nuvio.tv" version="' + version + '">\n' +
        '  <tizen:application id="' + appId + '" package="' + pkgId + '" required_version="2.3"/>\n' +
        '  <tizen:privilege name="http://tizen.org/privilege/internet"/>\n' +
        extraPriv +
        '  <tizen:service id="' + pkgId + '.PluginService" type="ui"><tizen:content src="services/tizen/plugin-service.js"/></tizen:service>\n' +
        '</widget>\n';
}

function checkEs5Files() {
    var bad = [
        [/\b(?:const|let)\s+/, 'const/let'],
        [/=>/, 'arrow function'],
        [/`/, 'template literal'],
        [/\basync\s+function\b/, 'async function'],
        [/\.includes\s*\(/, 'includes()'],
        [/copyFileSync/, 'copyFileSync'],
        [/Object\.(?:values|entries|assign)\s*\(/, 'Object.values/entries/assign']
    ];
    for (var i = 0; i < pack.PLUGIN_FILES.length; i++) {
        var name = pack.PLUGIN_FILES[i];
        var src = fs.readFileSync(path.join(__dirname, name), 'utf8');
        // Strip single-line comments and quoted strings for simple syntax gate.
        var stripped = src
            .replace(/\/\/[^\n]*/g, '')
            .replace(/'(?:\\.|[^'\\])*'/g, "''")
            .replace(/"(?:\\.|[^"\\])*"/g, '""');
        for (var j = 0; j < bad.length; j++) {
            var m = bad[j][0].exec(stripped);
            assert(!m, name + ' uses forbidden non-ES5 construct: ' + bad[j][1]);
        }
        // Buffer.from was added in Node 4.5 / 5.10 (not present on Node 4.4.3).
        if (/\bBuffer\.from\s*\(/.test(stripped)) {
            assert(/typeof\s+Buffer\.from\s*===\s*''/.test(stripped), name + ' uses unguarded Buffer.from() (unsupported on Node 4.4.3)');
        }
    }
}

Promise.resolve()
    .then(function () {
        return test('ES5 / Node 4.4.3 syntax check on all plugin files', function () {
            checkEs5Files();
        });
    })
    .then(function () {
        return test('pack.cjs builds valid .vplugin bundle under 512 KB', function () {
            var res = pack.buildBundle(__dirname);
            assert(fs.existsSync(res.outFile));
            assert(res.bundleBytes <= 512 * 1024);
            assert(res.fileCount === pack.PLUGIN_FILES.length);
        });
    })
    .then(function () {
        return test('zip.js safely extracts WGT entries, preserves configXml, and rejects traversal', function () {
            var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nuvio-zip-'));
            return makeFakeWgt({
                'config.xml': makeConfigXml({ version: '1.5.5' }),
                'app.bundle.js': 'const APP_VERSION="1.5.5-samsung-vetro.1";',
                'assets/bin.wasm': Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])
            }).then(function (wgtBuf) {
                return zipLib.extractArchive(wgtBuf, tmp, { skipNames: { 'config.xml': true } }).then(function (out) {
                    assert(out.configXml.indexOf('1.5.5') >= 0);
                    assert(!fs.existsSync(path.join(tmp, 'config.xml')));
                    assert.strictEqual(
                        fs.readFileSync(path.join(tmp, 'app.bundle.js'), 'utf8'),
                        'const APP_VERSION="1.5.5-samsung-vetro.1";'
                    );
                    assert.deepStrictEqual(
                        Array.prototype.slice.call(fs.readFileSync(path.join(tmp, 'assets/bin.wasm'))),
                        [0, 97, 115, 109, 1, 0, 0, 0]
                    );
                });
            }).then(function () {
                assert.strictEqual(zipLib.isSafeEntryPath('../evil'), false);
                assert.strictEqual(zipLib.isSafeEntryPath('/etc/passwd'), false);
                assert.strictEqual(zipLib.isSafeEntryPath('css/bundle.css'), true);
            });
        });
    })
    .then(function () {
        return test('github.js parses fork Tizen asset, compares versions, and rejects untrusted URLs/hashes', function () {
            assert.strictEqual(githubLib.isRemoteVersionNewer('1.5.4-samsung-vetro.3', '1.5.4-samsung-vetro.2'), true);
            assert.strictEqual(githubLib.isRemoteVersionNewer('1.5.4-samsung-vetro.2', '1.5.4-samsung-vetro.2'), false);
            assert.strictEqual(githubLib.isRemoteVersionNewer('1.5.5-samsung-vetro.1', '1.5.4-samsung-vetro.9'), true);

            var fakeSha = crypto.createHash('sha256').update('wgt-bytes').digest('hex');
            var parsed = githubLib.parseTizenReleaseAsset({
                tag_name: '1.5.4-samsung-vetro.3',
                name: 'Release 1.5.4-samsung-vetro.3',
                draft: false,
                prerelease: false,
                assets: [{
                    name: 'NuvioTV-Tizen-1.5.4-samsung-vetro.3.wgt',
                    browser_download_url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.5.4-samsung-vetro.3/NuvioTV-Tizen-1.5.4-samsung-vetro.3.wgt',
                    digest: 'sha256:' + fakeSha,
                    size: 9
                }]
            });
            assert(parsed && parsed.sha256 === fakeSha);

            var badUrl = githubLib.parseTizenReleaseAsset({
                tag_name: '1.5.4-samsung-vetro.3',
                assets: [{
                    name: 'NuvioTV-Tizen-1.5.4-samsung-vetro.3.wgt',
                    browser_download_url: 'https://evil.example.com/NuvioTV-Tizen-1.5.4-samsung-vetro.3.wgt',
                    digest: 'sha256:' + fakeSha
                }]
            });
            assert.strictEqual(badUrl, null);
        });
    })
    .then(function () {
        return test('updater-core discovers Nuvio install, blocks privilege expansion, protects custom channel, and runs idle auto-update', function () {
            var root = fs.mkdtempSync(path.join(os.tmpdir(), 'nuvio-upd-'));
            var appsRoot = path.join(root, 'apps');
            var dataDir = path.join(root, 'data');
            var wgtDir = path.join(appsRoot, 'NuvioTV001', 'res', 'wgt');
            fs.mkdirSync(wgtDir, { recursive: true });
            fs.writeFileSync(path.join(wgtDir, 'config.xml'), makeConfigXml({ version: '1.5.4' }));
            fs.writeFileSync(path.join(wgtDir, 'signature1.xml'), '<sig/>');
            fs.writeFileSync(path.join(wgtDir, 'app.bundle.js'), 'var APP_VERSION="1.5.4-samsung-vetro.2";');
            fs.writeFileSync(path.join(wgtDir, 'nuvio.env.js'), '{"NUVIO_SUPABASE_URL":"https://sb.example"}');

            var installed = updaterCore.discoverNuvioInstall({ appsRoot: appsRoot });
            assert(installed);
            assert.strictEqual(installed.packageId, 'NuvioTV001');
            assert.strictEqual(installed.installedVersion, '1.5.4-samsung-vetro.2');
            assert.strictEqual(installed.channelProtected, false);
            assert.strictEqual(updaterCore.isChannelProtected('1.5.4-samsung-custom.1', 'samsung-vetro'), true);

            return makeFakeWgt({
                'config.xml': makeConfigXml({ version: '1.5.4' }),
                'app.bundle.js': 'var APP_VERSION="1.5.4-samsung-vetro.3";',
                'nuvio.env.js': '{"NUVIO_SUPABASE_URL":""}',
                'css/bundle.css': 'body{color:#fff}'
            }).then(function (wgtBuf) {
                var wgtSha = githubLib.sha256Hex(wgtBuf);
                var executedCmds = [];
                var banners = [];
                var cfg = { autoUpdate: true, autoInstallWhenIdle: true, notifyOnUpdate: true };

                var manager = updaterCore.createUpdaterManager({
                    dataDir: dataDir,
                    appsRoot: appsRoot,
                    readConfig: function () { return cfg; },
                    writeConfig: function (n) { cfg = n; },
                    notifyBanner: function (t, m) { banners.push({ t: t, m: m }); return Promise.resolve(true); },
                    execute: function (cmd) {
                        executedCmds.push(cmd);
                        if (cmd.indexOf('app_launcher -S') >= 0) {
                            return Promise.resolve({ exit_code: 0, stdout: 'IDLE\n', stderr: '' });
                        }
                        // Simulate applying staged files into wgtDir on Windows test host
                        var stagedFiles = fs.readFileSync(path.join(dataDir, 'apply-list.txt'), 'utf8').trim().split('\n');
                        for (var i = 0; i < stagedFiles.length; i++) {
                            var rel = stagedFiles[i].trim();
                            if (!rel) continue;
                            var dst = path.join(wgtDir, rel);
                            fs.mkdirSync(path.dirname(dst), { recursive: true });
                            fs.writeFileSync(dst, fs.readFileSync(path.join(dataDir, 'staging', rel)));
                        }
                        return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
                    },
                    fetchImpl: function (url) {
                        if (url.indexOf('api.github.com') >= 0) {
                            return Promise.resolve({
                                status: 200,
                                headers: { etag: '"e1"' },
                                body: Buffer.from(JSON.stringify({
                                    tag_name: '1.5.4-samsung-vetro.3',
                                    draft: false,
                                    prerelease: false,
                                    assets: [{
                                        name: 'NuvioTV-Tizen-1.5.4-samsung-vetro.3.wgt',
                                        browser_download_url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.5.4-samsung-vetro.3/NuvioTV-Tizen-1.5.4-samsung-vetro.3.wgt',
                                        digest: 'sha256:' + wgtSha,
                                        size: wgtBuf.length
                                    }]
                                }))
                            });
                        }
                        return Promise.resolve({ status: 200, headers: {}, body: wgtBuf });
                    }
                });

                return manager.autoSyncCycle().then(function (res) {
                    assert.strictEqual(res.ok, true);
                    assert.strictEqual(res.tag, '1.5.4-samsung-vetro.3');
                    assert.strictEqual(fs.readFileSync(path.join(wgtDir, 'app.bundle.js'), 'utf8'), 'var APP_VERSION="1.5.4-samsung-vetro.3";');
                    assert.strictEqual(fs.readFileSync(path.join(wgtDir, 'signature1.xml'), 'utf8'), '<sig/>');
                    assert.strictEqual(fs.readFileSync(path.join(wgtDir, 'nuvio.env.js'), 'utf8'), '{"NUVIO_SUPABASE_URL":"https://sb.example"}');
                    assert.strictEqual(banners.length, 1);
                    assert(executedCmds.some(function (c) { return c.indexOf('chsmack') >= 0; }));
                    assert.strictEqual(manager.getStatus().canRollback, true);
                });
            });
        });
    })
    .then(function () {
        return test('updater-core refuses privilege-expanding config.xml changes', function () {
            var cur = updaterCore.parseConfigMeta(makeConfigXml({ version: '1.5.4' }), 'NuvioTV001');
            var next = updaterCore.parseConfigMeta(makeConfigXml({ version: '1.6.0', extraPrivilege: 'http://tizen.org/privilege/filesystem.read' }), 'NuvioTV001');
            var compat = updaterCore.configsCompatible(cur, next);
            assert.strictEqual(compat.ok, false);
            assert.strictEqual(compat.requiresFullReinstall, true);
        });
    })
    .then(function () {
        return test('http-api rejects external LAN peers with 403 and allows loopback + Tizen CORS', function () {
            var fakeManager = {
                getStatus: function () {
                    return {
                        ok: true,
                        phase: 'idle',
                        busy: false,
                        progressPercent: null,
                        autoUpdate: true,
                        installed: { version: '1.5.4-samsung-vetro.2', packageId: 'NuvioTV001', channelProtected: false },
                        latestRelease: { tag: '1.5.4-samsung-vetro.3' },
                        stagedTag: null
                    };
                }
            };
            var handler = httpApi.createHandler({
                manager: fakeManager,
                mode: 'lan',
                port: 8104,
                getIfaces: function () { return { eth0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] }; }
            });

            function invoke(remoteAddr, url, headers) {
                return new Promise(function (resolve) {
                    var statusCode = 0;
                    var outHeaders = {};
                    var req = new http.IncomingMessage();
                    req.method = 'GET';
                    req.url = url;
                    req.headers = headers || {};
                    req.socket = { remoteAddress: remoteAddr };
                    var res = {
                        writeHead: function (s, h) { statusCode = s; outHeaders = h || {}; },
                        end: function (b) { resolve({ status: statusCode, headers: outHeaders, body: JSON.parse(b) }); }
                    };
                    handler(req, res);
                });
            }

            return Promise.all([
                invoke('192.0.2.50', '/health'),
                invoke('127.0.0.1', '/health', { origin: 'null' }),
                invoke('192.0.2.10', '/health', { origin: 'file://' })
            ]).then(function (results) {
                assert.strictEqual(results[0].status, 403);
                assert.strictEqual(results[1].status, 200);
                assert.strictEqual(results[1].headers['Access-Control-Allow-Origin'], 'null');
                assert.strictEqual(results[2].status, 200);
                assert.strictEqual(results[2].headers['Access-Control-Allow-Origin'], 'file://');
            });
        });
    })
    .then(function () {
        return test('http-api OPTIONS preflight allows Accept header and Private Network Access', function () {
            var fakeManager = { getStatus: function () { return { ok: true }; } };
            var handler = httpApi.createHandler({
                manager: fakeManager,
                mode: 'lan',
                port: 8104,
                getIfaces: function () { return { eth0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] }; }
            });
            return new Promise(function (resolve) {
                var statusCode = 0;
                var outHeaders = {};
                var req = new http.IncomingMessage();
                req.method = 'OPTIONS';
                req.url = '/install';
                req.headers = {
                    origin: 'null',
                    'access-control-request-private-network': 'true'
                };
                req.socket = { remoteAddress: '192.0.2.10' };
                var res = {
                    writeHead: function (s, h) { statusCode = s; outHeaders = h || {}; },
                    end: function () { resolve({ status: statusCode, headers: outHeaders }); }
                };
                handler(req, res);
            }).then(function (out) {
                assert.strictEqual(out.status, 204);
                assert.strictEqual(out.headers['Access-Control-Allow-Origin'], 'null');
                assert.strictEqual(out.headers['Access-Control-Allow-Headers'], 'Content-Type, Accept, Cache-Control, Pragma');
                assert.strictEqual(out.headers['Access-Control-Allow-Private-Network'], 'true');
            });
        });
    })
    .then(function () {
        return test('updater-core installUpdate sets busy/checking early and transitions to error on pre-check failure', function () {
            var root = fs.mkdtempSync(path.join(os.tmpdir(), 'nuvio-race-'));
            var dataDir = path.join(root, 'data');
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(path.join(dataDir, 'result.json'), JSON.stringify({ ok: false, state: 'rolled-back' }));

            var releaseExec;
            var manager = updaterCore.createUpdaterManager({
                dataDir: dataDir,
                appsRoot: '/opt/usr/apps-nonexistent-test',
                execute: function () {
                    return new Promise(function (resolve) {
                        releaseExec = function () { resolve({ exit_code: 0, stdout: 'NONE\n', stderr: '' }); };
                    });
                }
            });

            var p = manager.installUpdate({ tag: '1.6.5-samsung-vetro.1' });
            // Immediately after installUpdate() returns (before microtasks / 202 response),
            // status must already be busy/checking with stale result.json cleared.
            var immediate = manager.getStatus();
            assert.strictEqual(immediate.busy, true);
            assert.strictEqual(immediate.phase, 'checking');
            assert.strictEqual(immediate.lastResult, null);
            return new Promise(function (resolve) { setTimeout(resolve, 15); }).then(function () {
                assert.strictEqual(typeof releaseExec, 'function');
                var mid = manager.getStatus();
                assert.strictEqual(mid.busy, true);
                assert.strictEqual(mid.phase, 'checking');
                assert.strictEqual(mid.lastResult, null);
                releaseExec();
                return p.then(function () {
                    throw new Error('Expected installUpdate to reject when NuvioTV is not installed');
                }, function (err) {
                    assert(err && /not installed/i.test(err.message));
                    var after = manager.getStatus();
                    assert.strictEqual(after.busy, false);
                    assert.strictEqual(after.phase, 'error');
                    assert(/not installed/i.test(after.error || ''));
                });
            });
        });
    })
    .then(function () {
        return test('updater-core writes result.json on alreadyCurrent, labels new dirs with chsmack, and runs detached apply.sh without base64', function () {
            var root = fs.mkdtempSync(path.join(os.tmpdir(), 'nuvio-det-'));
            var appsRoot = path.join(root, 'apps');
            var dataDir = path.join(root, 'data');
            var wgtDir = path.join(appsRoot, 'NuvioTV001', 'res', 'wgt');
            fs.mkdirSync(wgtDir, { recursive: true });
            fs.writeFileSync(path.join(wgtDir, 'config.xml'), makeConfigXml({ version: '1.6.5' }));
            fs.writeFileSync(path.join(wgtDir, 'app.bundle.js'), 'var APP_VERSION="1.6.5-samsung-vetro.1";');

            var detachedCmds = [];
            var manager = updaterCore.createUpdaterManager({
                dataDir: dataDir,
                appsRoot: appsRoot,
                execute: function (cmd) {
                    detachedCmds.push(cmd);
                    return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
                }
            });

            return manager.installUpdate({
                tag: '1.6.5-samsung-vetro.1',
                url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.6.5-samsung-vetro.1/NuvioTV-Tizen-1.6.5-samsung-vetro.1.wgt',
                sha256: 'ab'.repeat(32)
            }).then(function (res) {
                assert.strictEqual(res.ok, true);
                assert.strictEqual(res.alreadyCurrent, true);
                var st = manager.getStatus();
                assert.strictEqual(st.busy, false);
                assert.strictEqual(st.phase, 'idle');
                assert(st.lastResult && st.lastResult.ok === true && st.lastResult.state === 'already-current' && st.lastResult.to === '1.6.5-samsung-vetro.1');

                // Now test detached apply with a newer version containing a subdirectory (chunks/player.js)
                return makeFakeWgt({
                    'config.xml': makeConfigXml({ version: '1.6.6' }),
                    'app.bundle.js': 'var APP_VERSION="1.6.6-samsung-vetro.1";',
                    'chunks/player.js': 'console.log("chunk");'
                });
            }).then(function (wgtBuf) {
                var sha = githubLib.sha256Hex(wgtBuf);
                var manager2 = updaterCore.createUpdaterManager({
                    dataDir: dataDir,
                    appsRoot: appsRoot,
                    execute: function (cmd) {
                        detachedCmds.push(cmd);
                        return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
                    },
                    fetchImpl: function () {
                        return Promise.resolve({ status: 200, headers: {}, body: wgtBuf });
                    }
                });
                return manager2.installUpdate({
                    tag: '1.6.6-samsung-vetro.1',
                    url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.6.6-samsung-vetro.1/NuvioTV-Tizen-1.6.6-samsung-vetro.1.wgt',
                    sha256: sha,
                    detached: true
                }).then(function (res2) {
                    assert.strictEqual(res2.ok, true);
                    assert.strictEqual(res2.detached, true);
                    assert(detachedCmds.some(function (c) {
                        return c.indexOf('_vcmd=$(cat ') === 0 &&
                            c.indexOf('if command -v setsid') > 0 &&
                            c.indexOf('setsid sh -c "$_vcmd"') > 0 &&
                            c.indexOf('elif command -v nohup') > 0 &&
                            c.indexOf('nohup sh -c "$_vcmd"') > 0 &&
                            c.indexOf("else trap '' HUP; sh -c \"$_vcmd\"") > 0 &&
                            c.indexOf('apply.sh') >= 0 &&
                            c.indexOf('base64') < 0;
                    }));
                    var applyScript = fs.readFileSync(path.join(dataDir, 'apply.sh'), 'utf8');
                    assert(applyScript.indexOf('ensure_dir()') >= 0);
                    assert(applyScript.indexOf('chsmack -a \'User::Pkg::NuvioTV001::RO\' "$_cur"') >= 0);
                    assert(applyScript.indexOf('trap on_exit EXIT') >= 0);
                });
            });
        });
    })
    .then(function () {
        return test('updater-core detached apply uses UEP-safe POSIX setsid/nohup/sh fallback and never poisons cachedInstall', function () {
            var cmd = updaterCore.buildDetachedLaunchCmd("/tmp/a'b/apply.sh");
            assert(cmd.indexOf("_vcmd=$(cat '/tmp/a'\\''b/apply.sh') || exit 1; [ -n \"$_vcmd\" ] || exit 1; ") === 0);
            assert(cmd.indexOf('if command -v setsid >/dev/null 2>&1; then setsid sh -c "$_vcmd" >/dev/null 2>&1 </dev/null & ') > 0);
            assert(cmd.indexOf('elif command -v nohup >/dev/null 2>&1; then nohup sh -c "$_vcmd" >/dev/null 2>&1 </dev/null & ') > 0);
            assert(cmd.indexOf("else trap '' HUP; sh -c \"$_vcmd\" >/dev/null 2>&1 </dev/null & fi") > 0);
            assert(cmd.indexOf("sh '/tmp/") < 0);

            var root = fs.mkdtempSync(path.join(os.tmpdir(), 'nuvio-detcache-'));
            var dataDir = path.join(root, 'data');
            var currentVersion = '1.6.5-samsung-vetro.1';
            var probeCount = 0;

            function makeProbeStdout(ver) {
                return [
                    'DIR:/opt/usr/apps/NuvioTV001/res/wgt',
                    'BVER:' + ver,
                    'ENVOK:1',
                    'CFG_START',
                    makeConfigXml({ version: ver.split('-')[0] }).trim(),
                    'CFG_END'
                ].join('\n') + '\n';
            }

            return makeFakeWgt({
                'config.xml': makeConfigXml({ version: '1.6.6' }),
                'app.bundle.js': 'var APP_VERSION="1.6.6-samsung-vetro.1";'
            }).then(function (wgtBuf) {
                var sha = githubLib.sha256Hex(wgtBuf);
                var manager = updaterCore.createUpdaterManager({
                    dataDir: dataDir,
                    appsRoot: '/opt/usr/apps-smack-blocked-test',
                    detachedRefreshDelayMs: 60,
                    execute: function (c) {
                        if (c.indexOf('CFG_START') >= 0) {
                            probeCount++;
                            return Promise.resolve({ exit_code: 0, stdout: makeProbeStdout(currentVersion), stderr: '' });
                        }
                        return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
                    },
                    fetchImpl: function () {
                        return Promise.resolve({ status: 200, headers: {}, body: wgtBuf });
                    }
                });

                function waitUntil(condFn, timeoutMs) {
                    var start = Date.now();
                    return new Promise(function (resolve, reject) {
                        function tick() {
                            if (condFn()) return resolve();
                            if (Date.now() - start >= timeoutMs) {
                                return reject(new Error('Timed out waiting for condition'));
                            }
                            setTimeout(tick, 15);
                        }
                        tick();
                    });
                }

                return manager.installUpdate({
                    tag: '1.6.6-samsung-vetro.1',
                    url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.6.6-samsung-vetro.1/NuvioTV-Tizen-1.6.6-samsung-vetro.1.wgt',
                    sha256: sha,
                    detached: true
                }).then(function (res) {
                    assert.strictEqual(res.ok, true);
                    assert.strictEqual(res.detached, true);
                    // Must NOT have immediately re-probed pre-swap files after detached launch.
                    assert.strictEqual(probeCount, 1);
                    assert.strictEqual(manager.getStatus().installed, null);

                    // Simulate detached apply.sh still running at first timer tick (no result.json yet)
                    return new Promise(function (resolve) { setTimeout(resolve, 80); });
                }).then(function () {
                    // Still no result.json -> should defer rather than poisoning cache with old version
                    assert.strictEqual(probeCount, 1);
                    assert.strictEqual(manager.getStatus().installed, null);

                    // Now simulate apply.sh completing the swap and writing result.json
                    currentVersion = '1.6.6-samsung-vetro.1';
                    fs.writeFileSync(
                        path.join(dataDir, 'result.json'),
                        JSON.stringify({ ok: true, state: 'updated', to: '1.6.6-samsung-vetro.1', at: Date.now() }),
                        'utf8'
                    );
                    return waitUntil(function () {
                        var stNow = manager.getStatus();
                        return probeCount === 2 && stNow.installed && stNow.installed.version === '1.6.6-samsung-vetro.1';
                    }, 500);
                }).then(function () {
                    assert.strictEqual(probeCount, 2);
                    var st = manager.getStatus();
                    assert(st.installed && st.installed.version === '1.6.6-samsung-vetro.1');

                    // Verify immediate unforced refreshInstallInfo(false) after detached launch
                    // does not return stale cache even before the timer fires.
                    var dataDir2 = path.join(root, 'data2');
                    var curVer2 = '1.6.5-samsung-vetro.1';
                    var probeCount2 = 0;
                    var manager2 = updaterCore.createUpdaterManager({
                        dataDir: dataDir2,
                        appsRoot: '/opt/usr/apps-smack-blocked-test',
                        detachedRefreshDelayMs: 5000,
                        execute: function (c) {
                            if (c.indexOf('CFG_START') >= 0) {
                                probeCount2++;
                                return Promise.resolve({ exit_code: 0, stdout: makeProbeStdout(curVer2), stderr: '' });
                            }
                            return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
                        },
                        fetchImpl: function () {
                            return Promise.resolve({ status: 200, headers: {}, body: wgtBuf });
                        }
                    });
                    return manager2.installUpdate({
                        tag: '1.6.6-samsung-vetro.1',
                        url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.6.6-samsung-vetro.1/NuvioTV-Tizen-1.6.6-samsung-vetro.1.wgt',
                        sha256: sha,
                        detached: true
                    }).then(function () {
                        assert.strictEqual(probeCount2, 1);
                        assert.strictEqual(manager2.getStatus().installed, null);
                        curVer2 = '1.6.6-samsung-vetro.1';
                        return manager2.refreshInstallInfo(false);
                    }).then(function (refreshed) {
                        manager2.stop();
                        assert.strictEqual(probeCount2, 2);
                        assert(refreshed && refreshed.installedVersion === '1.6.6-samsung-vetro.1');

                        // Verify retry exhaustion WITHOUT result.json does NOT probe pre-swap files or poison cache
                        var dataDir3 = path.join(root, 'data3');
                        var curVer3 = '1.6.5-samsung-vetro.1';
                        var probeCount3 = 0;
                        var manager3 = updaterCore.createUpdaterManager({
                            dataDir: dataDir3,
                            appsRoot: '/opt/usr/apps-smack-blocked-test',
                            detachedRefreshDelayMs: 25,
                            detachedRefreshMaxAttempts: 3,
                            execute: function (c) {
                                if (c.indexOf('CFG_START') >= 0) {
                                    probeCount3++;
                                    return Promise.resolve({ exit_code: 0, stdout: makeProbeStdout(curVer3), stderr: '' });
                                }
                                return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
                            },
                            fetchImpl: function () {
                                return Promise.resolve({ status: 200, headers: {}, body: wgtBuf });
                            }
                        });
                        return manager3.installUpdate({
                            tag: '1.6.6-samsung-vetro.1',
                            url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.6.6-samsung-vetro.1/NuvioTV-Tizen-1.6.6-samsung-vetro.1.wgt',
                            sha256: sha,
                            detached: true
                        }).then(function () {
                            assert.strictEqual(probeCount3, 1);
                            // Wait past all 3 retries while apply.sh is still pre-swap (no result.json)
                            return new Promise(function (resolve) { setTimeout(resolve, 130); });
                        }).then(function () {
                            // Must NOT have probed pre-swap files or poisoned cachedInstall
                            assert.strictEqual(probeCount3, 1);
                            assert.strictEqual(manager3.getStatus().installed, null);
                            // Once swap finishes later, unforced refreshInstallInfo(false) probes fresh
                            curVer3 = '1.6.6-samsung-vetro.1';
                            return manager3.refreshInstallInfo(false);
                        }).then(function (fresh) {
                            assert.strictEqual(probeCount3, 2);
                            assert(fresh && fresh.installedVersion === '1.6.6-samsung-vetro.1');

                            // Verify in-flight pre-swap probe resolving AFTER detached apply cannot poison cache,
                            // and manager.stop() cancels pending detached refresh timers.
                            var dataDir4 = path.join(root, 'data4');
                            var releaseSlowProbe;
                            var probeCount4 = 0;
                            var manager4 = updaterCore.createUpdaterManager({
                                dataDir: dataDir4,
                                appsRoot: '/opt/usr/apps-smack-blocked-test',
                                detachedRefreshDelayMs: 30,
                                execute: function (c) {
                                    if (c.indexOf('CFG_START') >= 0) {
                                        probeCount4++;
                                        if (probeCount4 === 1) {
                                            return new Promise(function (resolve) {
                                                releaseSlowProbe = function () {
                                                    resolve({ exit_code: 0, stdout: makeProbeStdout('1.6.5-samsung-vetro.1'), stderr: '' });
                                                };
                                            });
                                        }
                                        return Promise.resolve({ exit_code: 0, stdout: makeProbeStdout('1.6.5-samsung-vetro.1'), stderr: '' });
                                    }
                                    return Promise.resolve({ exit_code: 0, stdout: '', stderr: '' });
                                },
                                fetchImpl: function () {
                                    return Promise.resolve({ status: 200, headers: {}, body: wgtBuf });
                                }
                            });
                            var slowProbe = manager4.refreshInstallInfo(true);
                            return manager4.installUpdate({
                                tag: '1.6.6-samsung-vetro.1',
                                url: 'https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/releases/download/1.6.6-samsung-vetro.1/NuvioTV-Tizen-1.6.6-samsung-vetro.1.wgt',
                                sha256: sha,
                                detached: true
                            }).then(function () {
                                // Stop cancels pending detachedRefreshTimer before result.json lands
                                manager4.stop();
                                fs.writeFileSync(
                                    path.join(dataDir4, 'result.json'),
                                    JSON.stringify({ ok: true, state: 'updated', to: '1.6.6-samsung-vetro.1', at: Date.now() }),
                                    'utf8'
                                );
                                releaseSlowProbe();
                                return slowProbe;
                            }).then(function () {
                                return new Promise(function (resolve) { setTimeout(resolve, 70); });
                            }).then(function () {
                                // Neither the stale in-flight probe nor the cancelled timer may populate cachedInstall
                                assert.strictEqual(probeCount4, 2);
                                assert.strictEqual(manager4.getStatus().installed, null);
                            });
                        });
                    });
                });
            });
        });
    })
    .then(function () {
        console.log('ALL TESTS PASSED:', passed);
    })
    .catch(function (err) {
        console.error(err && err.stack || err);
        process.exit(1);
    });
