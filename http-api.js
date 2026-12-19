'use strict';

var os = require('os');
var address = require('./address.js');

var DEFAULT_PORT = 8104;
var MAX_BODY = 8192;

function sendJson(res, status, obj, corsOrigin) {
    var body = JSON.stringify(obj);
    var headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body, 'utf8')
    };
    if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Content-Type, Accept, Cache-Control, Pragma';
    }
    res.writeHead(status, headers);
    res.end(body);
}

function allowedCorsOrigin(originHeader) {
    if (!originHeader) return '';
    var o = String(originHeader).trim();
    if (o === 'null' || /^file:\/\//i.test(o)) return o;
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/i.test(o)) {
        return o;
    }
    return '';
}

function readJsonBody(req, maxBytes) {
    maxBytes = maxBytes || MAX_BODY;
    return new Promise(function (resolve, reject) {
        var chunks = [];
        var len = 0;
        var settled = false;
        req.on('data', function (c) {
            len += c.length;
            if (len > maxBytes) {
                settled = true;
                req.destroy();
                return reject(new Error('Request body too large'));
            }
            chunks.push(c);
        });
        req.on('end', function () {
            if (settled) return;
            settled = true;
            var raw = Buffer.concat(chunks).toString('utf8').trim();
            if (!raw) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch (e) {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', function (err) {
            if (settled) return;
            settled = true;
            reject(err);
        });
    });
}

function createHandler(opts) {
    opts = opts || {};
    var manager = opts.manager;
    var getIfaces = opts.getIfaces || function () { return os.networkInterfaces(); };
    var pluginVersion = opts.version || '0.1.0';
    var mode = opts.mode || 'loopback';
    var port = opts.port || DEFAULT_PORT;
    var onRejected403 = opts.onRejected403 || function () {};

    return function handleRequest(req, res) {
        var remote = req && req.socket && req.socket.remoteAddress;
        var ifaces = getIfaces();
        if (!address.isLocal(remote, ifaces)) {
            onRejected403(remote);
            return sendJson(res, 403, { ok: false, error: 'Forbidden: local TV access only' });
        }

        var cors = allowedCorsOrigin(req.headers && req.headers.origin);
        if (req.method === 'OPTIONS') {
            var h = {};
            if (cors) {
                h['Access-Control-Allow-Origin'] = cors;
                h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
                h['Access-Control-Allow-Headers'] = 'Content-Type, Accept, Cache-Control, Pragma';
                if (req.headers && req.headers['access-control-request-private-network']) {
                    h['Access-Control-Allow-Private-Network'] = 'true';
                }
            }
            res.writeHead(204, h);
            return res.end();
        }

        var urlPath = String((req.url || '/').split('?')[0]);

        if (req.method === 'GET' && urlPath === '/health') {
            var st = manager.getStatus();
            return sendJson(res, 200, {
                ok: true,
                id: 'nuvio-updater',
                version: pluginVersion,
                mode: mode,
                port: port,
                phase: st.phase,
                busy: st.busy,
                progressPercent: st.progressPercent,
                autoUpdate: st.autoUpdate,
                installedVersion: st.installed ? st.installed.version : null,
                installedPackageId: st.installed ? st.installed.packageId : null,
                channelProtected: st.installed ? st.installed.channelProtected : false,
                latestRelease: st.latestRelease ? { tag: st.latestRelease.tag } : null,
                stagedTag: st.stagedTag
            }, cors);
        }

        if (req.method === 'GET' && urlPath === '/status') {
            return sendJson(res, 200, manager.getStatus(), cors);
        }

        if (req.method === 'POST' && urlPath === '/check') {
            return readJsonBody(req).then(function (body) {
                return manager.checkNow({ force: body.force !== false });
            }).then(function (r) {
                sendJson(res, 200, { ok: true, result: r, status: manager.getStatus() }, cors);
            }).catch(function (err) {
                sendJson(res, 500, { ok: false, error: err && err.message || String(err) }, cors);
            });
        }

        if (req.method === 'POST' && urlPath === '/install') {
            return readJsonBody(req).then(function (body) {
                var installPromise = manager.installUpdate({
                    tag: body.tag || null,
                    url: body.url || null,
                    sha256: body.sha256 || null,
                    force: body.force === true,
                    killApp: body.killApp !== false,
                    relaunchApp: body.relaunchApp !== false,
                    detached: body.detached !== false
                });
                if (body.wait === true) {
                    return installPromise.then(function (r) {
                        sendJson(res, 200, { ok: true, result: r, status: manager.getStatus() }, cors);
                    });
                }
                installPromise.catch(function () {});
                return sendJson(res, 202, { ok: true, accepted: true, status: manager.getStatus() }, cors);
            }).catch(function (err) {
                sendJson(res, 400, { ok: false, error: err && err.message || String(err) }, cors);
            });
        }

        if (req.method === 'POST' && urlPath === '/rollback') {
            return readJsonBody(req).then(function (body) {
                return manager.rollbackUpdate({
                    killApp: body.killApp !== false,
                    relaunchApp: body.relaunchApp === true
                });
            }).then(function (r) {
                sendJson(res, 200, { ok: true, result: r, status: manager.getStatus() }, cors);
            }).catch(function (err) {
                sendJson(res, 500, { ok: false, error: err && err.message || String(err) }, cors);
            });
        }

        if (req.method === 'POST' && urlPath === '/config') {
            return readJsonBody(req).then(function (body) {
                var st2 = manager.updateConfig(body);
                sendJson(res, 200, { ok: true, status: st2 }, cors);
            }).catch(function (err) {
                sendJson(res, 400, { ok: false, error: err && err.message || String(err) }, cors);
            });
        }

        return sendJson(res, 404, { ok: false, error: 'Not found' }, cors);
    };
}

module.exports = {
    DEFAULT_PORT: DEFAULT_PORT,
    allowedCorsOrigin: allowedCorsOrigin,
    createHandler: createHandler
};
