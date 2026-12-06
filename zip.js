'use strict';

var fs = require('fs');
var path = require('path');
var zlib = require('zlib');

var MAX_ARCHIVE_BYTES = 48 * 1024 * 1024;
var MAX_ENTRIES = 4096;
var MAX_ENTRY_BYTES = 24 * 1024 * 1024;
var MAX_TOTAL_UNPACKED = 80 * 1024 * 1024;

var CRC_TABLE = (function () {
    var table = [];
    for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buf) {
    var crc = 0xffffffff;
    for (var i = 0; i < buf.length; i++) {
        crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function isSafeEntryPath(name) {
    if (typeof name !== 'string' || !name || name.length > 260) return false;
    if (name.indexOf('\0') >= 0 || name.indexOf('\\') >= 0 || name.charAt(0) === '/') return false;
    var parts = name.split('/');
    for (var i = 0; i < parts.length; i++) {
        var seg = parts[i];
        if (seg === '..' || seg === '.') return false;
        if (seg === '' && i !== parts.length - 1) return false;
    }
    return true;
}

function findEocd(buf) {
    var minOffset = Math.max(0, buf.length - 65557);
    for (var pos = buf.length - 22; pos >= minOffset; pos--) {
        if (buf.readUInt32LE(pos) === 0x06054b50) {
            var commentLen = buf.readUInt16LE(pos + 20);
            if (pos + 22 + commentLen === buf.length) return pos;
        }
    }
    return -1;
}

function parseEntries(zipBuf) {
    if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22 || zipBuf.length > MAX_ARCHIVE_BYTES) {
        throw new Error('Invalid ZIP buffer size');
    }
    var eocd = findEocd(zipBuf);
    if (eocd < 0) throw new Error('ZIP central directory not found');
    if (zipBuf.readUInt16LE(eocd + 4) !== 0 || zipBuf.readUInt16LE(eocd + 6) !== 0) {
        throw new Error('Multi-disk ZIP archives are not supported');
    }
    var totalEntries = zipBuf.readUInt16LE(eocd + 10);
    var cdSize = zipBuf.readUInt32LE(eocd + 12);
    var cdOffset = zipBuf.readUInt32LE(eocd + 16);
    if (zipBuf.readUInt16LE(eocd + 8) !== totalEntries || totalEntries < 1 || totalEntries > MAX_ENTRIES) {
        throw new Error('Invalid ZIP entry count');
    }
    if (cdOffset + cdSize !== eocd) {
        throw new Error('Corrupt ZIP central directory offset');
    }

    var entries = [];
    var pos = cdOffset;
    var totalUnpacked = 0;

    for (var i = 0; i < totalEntries; i++) {
        if (pos + 46 > eocd || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
            throw new Error('Invalid ZIP central directory header');
        }
        var flags = zipBuf.readUInt16LE(pos + 8);
        var method = zipBuf.readUInt16LE(pos + 10);
        var expectedCrc = zipBuf.readUInt32LE(pos + 16);
        var compSize = zipBuf.readUInt32LE(pos + 20);
        var uncompSize = zipBuf.readUInt32LE(pos + 24);
        var nameLen = zipBuf.readUInt16LE(pos + 28);
        var extraLen = zipBuf.readUInt16LE(pos + 30);
        var commentLen = zipBuf.readUInt16LE(pos + 32);
        var extAttr = zipBuf.readUInt32LE(pos + 38);
        var localOffset = zipBuf.readUInt32LE(pos + 42);
        var nextPos = pos + 46 + nameLen + extraLen + commentLen;
        if (nextPos > eocd) throw new Error('Truncated ZIP central directory');

        var name = zipBuf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');
        if (!isSafeEntryPath(name)) {
            throw new Error('Unsafe ZIP entry path: ' + name);
        }

        // Reject Unix symlinks (mode & 0170000 === 0120000)
        var unixMode = (extAttr >>> 16) & 0xffff;
        if ((unixMode & 61440) === 40960) {
            throw new Error('ZIP symlinks are not allowed: ' + name);
        }

        var isDir = name.charAt(name.length - 1) === '/';
        if (!isDir) {
            if ((flags & 1) !== 0) throw new Error('Encrypted ZIP entries are not supported: ' + name);
            if (method !== 0 && method !== 8) throw new Error('Unsupported ZIP compression method ' + method + ' for ' + name);
            if (uncompSize > MAX_ENTRY_BYTES) throw new Error('ZIP entry too large: ' + name);
            totalUnpacked += uncompSize;
            if (totalUnpacked > MAX_TOTAL_UNPACKED) throw new Error('ZIP unpacked size exceeds limit');

            if (localOffset + 30 > cdOffset || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
                throw new Error('Invalid local file header for ' + name);
            }
            var lNameLen = zipBuf.readUInt16LE(localOffset + 26);
            var lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
            var dataStart = localOffset + 30 + lNameLen + lExtraLen;
            if (dataStart + compSize > cdOffset) {
                throw new Error('Truncated ZIP entry data: ' + name);
            }
            entries.push({
                name: name,
                method: method,
                crc: expectedCrc >>> 0,
                compSize: compSize,
                uncompSize: uncompSize,
                dataStart: dataStart
            });
        }
        pos = nextPos;
    }

    return entries;
}

function inflateEntry(zipBuf, entry) {
    var compressed = zipBuf.slice(entry.dataStart, entry.dataStart + entry.compSize);
    if (entry.method === 0) {
        if (compressed.length !== entry.uncompSize || crc32(compressed) !== entry.crc) {
            return Promise.reject(new Error('ZIP CRC/size mismatch for ' + entry.name));
        }
        return Promise.resolve(compressed);
    }
    return new Promise(function (resolve, reject) {
        var stream = zlib.createInflateRaw();
        var chunks = [];
        var size = 0;
        var settled = false;

        function fail(err) {
            if (settled) return;
            settled = true;
            chunks = [];
            try { stream.destroy(); } catch (e) {}
            reject(err);
        }

        stream.on('error', fail);
        stream.on('data', function (chunk) {
            size += chunk.length;
            if (size > entry.uncompSize + 64 || size > MAX_ENTRY_BYTES) {
                return fail(new Error('ZIP entry inflated past declared size: ' + entry.name));
            }
            chunks.push(chunk);
        });
        stream.on('end', function () {
            if (settled) return;
            var out = Buffer.concat(chunks);
            if (out.length !== entry.uncompSize || crc32(out) !== entry.crc) {
                return fail(new Error('ZIP CRC/size mismatch for ' + entry.name));
            }
            settled = true;
            resolve(out);
        });
        stream.end(compressed);
    });
}

function mkdirpSync(dir) {
    if (fs.existsSync(dir)) return;
    mkdirpSync(path.dirname(dir));
    try { fs.mkdirSync(dir); } catch (e) { if (!fs.existsSync(dir)) throw e; }
}

function extractArchive(zipBuf, destDir, options) {
    options = options || {};
    var skipNames = options.skipNames || {};
    var entries;
    try {
        entries = parseEntries(zipBuf);
    } catch (err) {
        return Promise.reject(err);
    }

    var written = [];
    var meta = { configXml: null, entryNames: [] };
    var idx = 0;

    function next() {
        if (idx >= entries.length) {
            return Promise.resolve({ files: written, configXml: meta.configXml, entryNames: meta.entryNames });
        }
        var entry = entries[idx++];
        meta.entryNames.push(entry.name);
        var needBuffer = entry.name === 'config.xml' || !skipNames[entry.name];
        if (!needBuffer) {
            return next();
        }
        return inflateEntry(zipBuf, entry).then(function (data) {
            if (entry.name === 'config.xml') {
                meta.configXml = data.toString('utf8');
            }
            if (!skipNames[entry.name]) {
                var target = path.join(destDir, entry.name);
                var resolvedBase = path.resolve(destDir) + path.sep;
                if (path.resolve(target).indexOf(resolvedBase) !== 0) {
                    throw new Error('Resolved path escaped destination: ' + entry.name);
                }
                mkdirpSync(path.dirname(target));
                fs.writeFileSync(target, data);
                written.push(entry.name);
            }
            return next();
        });
    }

    return next();
}

module.exports = {
    crc32: crc32,
    isSafeEntryPath: isSafeEntryPath,
    parseEntries: parseEntries,
    inflateEntry: inflateEntry,
    extractArchive: extractArchive
};
