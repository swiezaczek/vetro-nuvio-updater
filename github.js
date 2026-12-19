'use strict';

var fs = require('fs');
var http = require('http');
var https = require('https');
var urlLib = require('url');
var crypto = require('crypto');
var childProcess = require('child_process');

var DEFAULT_REPO = 'swiezaczek/NuvioTVSmart-by-Swiezaczek';
var DEFAULT_TIMEOUT_MS = 15000;
var DOWNLOAD_TIMEOUT_MS = 180000;
var MAX_REDIRECTS = 5;
var USER_AGENT = 'vetro-nuvio-updater/0.1.0';
var TLS_ERROR_RE = /CERT|SSL|TLS|UNABLE_TO_VERIFY|SELF_SIGNED|HANDSHAKE|EPROTO|DEPTH_ZERO/i;

function normalizeVersion(raw) {
    return String(raw || '').replace(/^\s+|\s+$/g, '').replace(/^[vV]/, '');
}

function parseVersionParts(raw) {
    var normalized = normalizeVersion(raw);
    if (!normalized) return null;
    var tokens = normalized.split(/[.\-_]/);
    var parts = [];
    for (var i = 0; i < tokens.length; i++) {
        if (!tokens[i]) continue;
        var m = /^\d+/.exec(tokens[i]);
        if (m) parts.push(parseInt(m[0], 10));
    }
    return parts.length > 0 ? parts : null;
}

function isRemoteVersionNewer(remote, local) {
    var nr = normalizeVersion(remote);
    var nl = normalizeVersion(local);
    if (!nr) return false;
    if (!nl) return true;
    var r = parseVersionParts(nr);
    var l = parseVersionParts(nl);
    if (!r || !l) return nr !== nl;
    var len = Math.max(r.length, l.length);
    for (var i = 0; i < len; i++) {
        var rv = r[i] || 0;
        var lv = l[i] || 0;
        if (rv !== lv) return rv > lv;
    }
    return false;
}

function buildAssetUrlPrefix(repo) {
    return 'https://github.com/' + String(repo || DEFAULT_REPO) + '/releases/download/';
}

function parseTizenReleaseAsset(release, repo) {
    if (!release || release.draft || release.prerelease) return null;
    var tag = String(release.tag_name || release.name || '').replace(/^\s+|\s+$/g, '');
    if (!tag) return null;

    var normalizedTag = normalizeVersion(tag);
    var expectedNames = [
        'NuvioTV-Tizen-' + tag + '.wgt',
        'NuvioTV-Tizen-' + normalizedTag + '.wgt'
    ];
    var assets = Array.isArray(release.assets) ? release.assets : [];
    var asset = null;
    for (var i = 0; i < assets.length; i++) {
        var item = assets[i];
        if (item && expectedNames.indexOf(item.name) >= 0) {
            asset = item;
            break;
        }
    }
    if (!asset) return null;

    var url = String(asset.browser_download_url || '');
    var prefix = buildAssetUrlPrefix(repo);
    if (url.toLowerCase().indexOf(prefix.toLowerCase()) !== 0) return null;

    var digestMatch = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest || ''));
    if (!digestMatch) return null;

    return {
        tag: tag,
        title: String(release.name || tag).replace(/^\s+|\s+$/g, '') || tag,
        notes: String(release.body || '').replace(/^\s+|\s+$/g, ''),
        publishedAt: release.published_at || null,
        htmlUrl: String(release.html_url || ''),
        assetName: asset.name,
        url: url,
        size: typeof asset.size === 'number' ? asset.size : 0,
        sha256: digestMatch[1].toLowerCase()
    };
}

function nodeRequest(targetUrl, options, redirectsLeft) {
    options = options || {};
    redirectsLeft = redirectsLeft == null ? MAX_REDIRECTS : redirectsLeft;
    return new Promise(function (resolve, reject) {
        var parsed = urlLib.parse(targetUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return reject(new Error('Unsupported URL protocol: ' + parsed.protocol));
        }
        var lib = parsed.protocol === 'https:' ? https : http;
        var reqOpts = {
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: (parsed.pathname || '/') + (parsed.search || ''),
            method: 'GET',
            headers: options.headers || {}
        };
        var settled = false;
        var timer = null;

        function fail(err) {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            try { req.abort(); } catch (e) {}
            reject(err);
        }

        var req = lib.request(reqOpts, function (res) {
            var status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers && res.headers.location) {
                res.resume();
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                if (redirectsLeft <= 0) return reject(new Error('Too many HTTP redirects'));
                var nextUrl = urlLib.resolve(targetUrl, res.headers.location);
                var nextHeaders = {};
                var hk = Object.keys(reqOpts.headers);
                for (var i = 0; i < hk.length; i++) {
                    if (hk[i].toLowerCase() !== 'authorization') {
                        nextHeaders[hk[i]] = reqOpts.headers[hk[i]];
                    }
                }
                return resolve(nodeRequest(nextUrl, {
                    headers: nextHeaders,
                    timeoutMs: options.timeoutMs,
                    maxBytes: options.maxBytes,
                    onProgress: options.onProgress
                }, redirectsLeft - 1));
            }

            var total = parseInt(res.headers && res.headers['content-length'], 10) || 0;
            var chunks = [];
            var bytes = 0;
            res.on('data', function (chunk) {
                bytes += chunk.length;
                if (options.maxBytes && bytes > options.maxBytes) {
                    return fail(new Error('Response exceeded max byte limit'));
                }
                chunks.push(chunk);
                if (typeof options.onProgress === 'function') {
                    options.onProgress({
                        loaded: bytes,
                        total: total,
                        percent: total > 0 ? Math.min(100, Math.round((bytes * 100) / total)) : null
                    });
                }
            });
            res.on('end', function () {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                resolve({ status: status, headers: res.headers || {}, body: Buffer.concat(chunks) });
            });
            res.on('error', fail);
        });

        timer = setTimeout(function () {
            fail(new Error('HTTP request timed out: ' + targetUrl));
        }, options.timeoutMs || DEFAULT_TIMEOUT_MS);

        req.on('error', fail);
        req.end();
    });
}

function curlRequest(targetUrl, options) {
    options = options || {};
    return new Promise(function (resolve, reject) {
        var args = ['-sS', '-L', '--max-redirs', String(MAX_REDIRECTS), '-w', '\n%{http_code}'];
        var timeoutSec = Math.max(5, Math.ceil((options.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000));
        args.push('--max-time', String(timeoutSec));
        var hdrs = options.headers || {};
        var keys = Object.keys(hdrs);
        for (var i = 0; i < keys.length; i++) {
            args.push('-H', keys[i] + ': ' + hdrs[keys[i]]);
        }
        args.push(targetUrl);

        childProcess.execFile('curl', args, {
            encoding: 'buffer',
            maxBuffer: (options.maxBytes || 48 * 1024 * 1024) + 1024
        }, function (err, stdout, stderr) {
            if (err) {
                return reject(new Error('curl failed: ' + (stderr ? stderr.toString('utf8') : err.message)));
            }
            var buf = Buffer.isBuffer(stdout)
                ? stdout
                : (typeof Buffer.from === 'function' ? Buffer.from(String(stdout || ''), 'utf8') : new Buffer(String(stdout || ''), 'utf8'));
            var nl = buf.lastIndexOf(10);
            if (nl < 0) return reject(new Error('Unexpected curl output'));
            var codeStr = buf.slice(nl + 1).toString('utf8').replace(/\s+/g, '');
            var status = parseInt(codeStr, 10) || 0;
            resolve({ status: status, headers: {}, body: buf.slice(0, nl) });
        });
    });
}

function fetchWithFallback(targetUrl, options, customFetch) {
    if (typeof customFetch === 'function') {
        return customFetch(targetUrl, options);
    }
    return nodeRequest(targetUrl, options).catch(function (err) {
        if (!TLS_ERROR_RE.test(err && err.message || '')) throw err;
        return curlRequest(targetUrl, options);
    });
}

function checkLatestRelease(opts, customFetch) {
    opts = opts || {};
    var repo = opts.repo || DEFAULT_REPO;
    var url = 'https://api.github.com/repos/' + repo + '/releases/latest';
    var headers = {
        'Accept': 'application/vnd.github+json',
        'User-Agent': USER_AGENT
    };
    if (opts.etag) headers['If-None-Match'] = opts.etag;

    return fetchWithFallback(url, {
        headers: headers,
        timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
        maxBytes: 2 * 1024 * 1024
    }, customFetch).then(function (res) {
        if (res.status === 304) {
            return { notModified: true, etag: opts.etag || null, release: null };
        }
        if (res.status < 200 || res.status >= 300) {
            var err = new Error('GitHub API HTTP ' + res.status);
            err.status = res.status;
            throw err;
        }
        var nextEtag = (res.headers && res.headers.etag) || opts.etag || null;
        var parsed = JSON.parse(res.body.toString('utf8'));
        var release = parseTizenReleaseAsset(parsed, repo);
        return { notModified: false, etag: nextEtag, release: release };
    });
}

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

function downloadAndVerifyWgt(opts, customFetch) {
    opts = opts || {};
    var url = String(opts.url || '');
    var expectedSha = String(opts.sha256 || '').toLowerCase();
    var repo = opts.repo || DEFAULT_REPO;
    var prefix = buildAssetUrlPrefix(repo);
    if (url.toLowerCase().indexOf(prefix.toLowerCase()) !== 0) {
        return Promise.reject(new Error('Refusing untrusted WGT download URL: ' + url));
    }
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        return Promise.reject(new Error('Missing or invalid expected SHA-256 digest'));
    }

    return fetchWithFallback(url, {
        headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/octet-stream' },
        timeoutMs: opts.timeoutMs || DOWNLOAD_TIMEOUT_MS,
        maxBytes: 48 * 1024 * 1024,
        onProgress: opts.onProgress
    }, customFetch).then(function (res) {
        if (res.status < 200 || res.status >= 300) {
            throw new Error('WGT download failed: HTTP ' + res.status);
        }
        var actualSha = sha256Hex(res.body);
        if (actualSha !== expectedSha) {
            throw new Error('WGT SHA-256 mismatch (expected ' + expectedSha + ', got ' + actualSha + ')');
        }
        if (opts.outFile) {
            fs.writeFileSync(opts.outFile, res.body);
        }
        return { buffer: res.body, sha256: actualSha, bytes: res.body.length };
    });
}

module.exports = {
    DEFAULT_REPO: DEFAULT_REPO,
    normalizeVersion: normalizeVersion,
    parseVersionParts: parseVersionParts,
    isRemoteVersionNewer: isRemoteVersionNewer,
    parseTizenReleaseAsset: parseTizenReleaseAsset,
    checkLatestRelease: checkLatestRelease,
    downloadAndVerifyWgt: downloadAndVerifyWgt,
    sha256Hex: sha256Hex
};
