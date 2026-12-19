'use strict';

var fs = require('fs');
var os = require('os');
var http = require('http');
var address = require('./address.js');
var httpApi = require('./http-api.js');
var updaterCore = require('./updater-core.js');
var ui = require('./ui.js');

var MAX_BODY = 8192;
var BOOT_CHECK_DELAY_MS = 35000;
var IDLE_WATCH_INTERVAL_MS = 30000;

module.exports = function (ctx) {
    ctx = ctx || {};

    function readConfig() {
        var raw = null;
        try {
            if (ctx.config && typeof ctx.config.get === 'function') raw = ctx.config.get();
        } catch (e) { raw = null; }
        return raw && typeof raw === 'object' ? raw : {};
    }

    function writeConfig(next) {
        if (ctx.config && typeof ctx.config.set === 'function') {
            try { ctx.config.set(next); } catch (e) { log('config save failed: ' + (e && e.message || e)); }
        }
        return next;
    }

    function readText(file) {
        try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
    }

    var cfg = readConfig();
    var port = typeof cfg.port === 'number' && cfg.port % 1 === 0 && cfg.port >= 1024 && cfg.port < 65536
        ? cfg.port : httpApi.DEFAULT_PORT;
    var mode = address.chooseMode(cfg.proxy, address.tizenMajor(readText('/etc/tizen-release')));
    var bindHost = mode === 'lan' ? '0.0.0.0' : '127.0.0.1';
    var logs = [];
    var running = false;
    var server = null;
    var sockets = [];
    var bootTimer = null;
    var checkTimer = null;
    var idleTimer = null;

    function log(msg) {
        var line = new Date().toISOString().slice(11, 19) + ' ' + String(msg || '');
        logs.push(line);
        if (logs.length > 60) logs.splice(0, logs.length - 60);
    }

    function displayHost() {
        return mode === 'lan' ? (address.lanAddress(os.networkInterfaces()) || '127.0.0.1') : '127.0.0.1';
    }

    var manager = updaterCore.createUpdaterManager({
        dataDir: ctx.dataDir || ctx.dir || '/opt/usr/home/owner/share/vetro-nuvio-updater',
        execute: ctx.execute || null,
        readConfig: readConfig,
        writeConfig: writeConfig,
        log: log
    });

    function extendedStatus() {
        var st = manager.getStatus();
        st.listening = !!(server && server.listening);
        st.host = displayHost();
        st.bindHost = bindHost;
        st.port = port;
        st.mode = mode;
        st.logs = logs.slice();
        return st;
    }

    function runCycle(force) {
        if (!running) return Promise.resolve();
        return manager.autoSyncCycle({ force: !!force }).catch(function (err) {
            log('Auto-update cycle error: ' + (err && err.message || String(err)));
        });
    }

    function startTimers() {
        clearTimers();
        bootTimer = setTimeout(function () {
            bootTimer = null;
            runCycle(false);
        }, BOOT_CHECK_DELAY_MS);
        if (bootTimer && bootTimer.unref) bootTimer.unref();

        var intervalMs = Math.max(5, Number(readConfig().checkIntervalMinutes) || 30) * 60 * 1000;
        checkTimer = setInterval(function () {
            runCycle(false);
        }, intervalMs);
        if (checkTimer && checkTimer.unref) checkTimer.unref();

        idleTimer = setInterval(function () {
            if (!running) return;
            manager.tryApplyStagedIfIdle().catch(function (err) {
                log('Idle apply check error: ' + (err && err.message || String(err)));
            });
        }, IDLE_WATCH_INTERVAL_MS);
        if (idleTimer && idleTimer.unref) idleTimer.unref();
    }

    function clearTimers() {
        if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
        if (checkTimer) { clearInterval(checkTimer); checkTimer = null; }
        if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
    }

    function readBody(req) {
        return new Promise(function (resolve, reject) {
            var chunks = [];
            var len = 0;
            var settled = false;
            req.on('data', function (c) {
                len += c.length;
                if (len > MAX_BODY) {
                    settled = true;
                    req.destroy();
                    return reject(new Error('Body too large'));
                }
                chunks.push(c);
            });
            req.on('end', function () {
                if (!settled) {
                    settled = true;
                    resolve(Buffer.concat(chunks).toString('utf8'));
                }
            });
            req.on('error', function (err) {
                if (!settled) { settled = true; reject(err); }
            });
        });
    }

    function jsonRes(res, code, obj) {
        var b = JSON.stringify(obj);
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(b);
    }

    function start() {
        if (running) return Promise.resolve();
        var handler = httpApi.createHandler({
            manager: manager,
            version: '0.1.0',
            mode: mode,
            port: port,
            onRejected403: function (remote) { log('Rejected external request from ' + remote); }
        });

        return new Promise(function (resolve, reject) {
            server = http.createServer(handler);
            server.on('connection', function (sock) {
                sockets.push(sock);
                sock.on('close', function () {
                    var idx = sockets.indexOf(sock);
                    if (idx >= 0) sockets.splice(idx, 1);
                });
            });
            server.once('error', function (err) {
                log('HTTP bind error on ' + bindHost + ':' + port + ': ' + (err && err.message || err));
                server = null;
                reject(err);
            });
            server.listen(port, bindHost, function () {
                running = true;
                log('Listening on ' + bindHost + ':' + port + ' (' + mode + ')');
                manager.refreshInstallInfo(true).catch(function () {});
                startTimers();
                resolve();
            });
        });
    }

    function stop() {
        running = false;
        clearTimers();
        if (manager && typeof manager.stop === 'function') manager.stop();
        for (var i = 0; i < sockets.length; i++) {
            try { sockets[i].destroy(); } catch (e) {}
        }
        sockets = [];
        var s = server;
        server = null;
        if (!s) return Promise.resolve();
        return new Promise(function (resolve) {
            try { s.close(function () { resolve(); }); } catch (e) { resolve(); }
        });
    }

    function status() {
        return extendedStatus();
    }

    function route(req, res) {
        var urlPath = String((req.url || '/').split('?')[0]);
        if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(ui.PAGE_HTML);
        }
        if (req.method === 'GET' && urlPath === '/api/status') {
            return jsonRes(res, 200, extendedStatus());
        }
        if (req.method === 'POST' && urlPath === '/api/check') {
            return readBody(req).then(function () {
                return manager.checkNow({ force: true });
            }).then(function (r) {
                jsonRes(res, 200, { ok: true, result: r, status: extendedStatus() });
            }).catch(function (err) {
                jsonRes(res, 500, { ok: false, error: err && err.message || String(err) });
            });
        }
        if (req.method === 'POST' && urlPath === '/api/install') {
            return readBody(req).then(function (raw) {
                var body = raw ? JSON.parse(raw) : {};
                var p = manager.installUpdate({
                    force: body.force === true,
                    killApp: body.killApp !== false,
                    relaunchApp: body.relaunchApp !== false,
                    detached: body.detached !== false
                });
                p.catch(function () {});
                jsonRes(res, 202, { ok: true, accepted: true, status: extendedStatus() });
            }).catch(function (err) {
                jsonRes(res, 400, { ok: false, error: err && err.message || String(err) });
            });
        }
        if (req.method === 'POST' && urlPath === '/api/rollback') {
            return readBody(req).then(function () {
                return manager.rollbackUpdate({ killApp: true, relaunchApp: true });
            }).then(function (r) {
                jsonRes(res, 200, { ok: true, result: r, status: extendedStatus() });
            }).catch(function (err) {
                jsonRes(res, 500, { ok: false, error: err && err.message || String(err) });
            });
        }
        if (req.method === 'POST' && urlPath === '/api/config') {
            return readBody(req).then(function (raw) {
                var body = raw ? JSON.parse(raw) : {};
                manager.updateConfig(body);
                jsonRes(res, 200, { ok: true, status: extendedStatus() });
            }).catch(function (err) {
                jsonRes(res, 400, { ok: false, error: err && err.message || String(err) });
            });
        }
        return jsonRes(res, 404, { ok: false, error: 'Not found' });
    }

    return {
        start: start,
        stop: stop,
        status: status,
        route: route
    };
};
