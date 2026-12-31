/*
 * Activeledger dashboard install wizard: the logic, with no page code.
 * Runs in the browser (window.ALWizard) and in Node (module.exports) for the tests.
 * It makes no network call. Randomness is passed in (the page passes crypto.getRandomValues).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ALWizard = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var RELEASE = /*RELEASE-BEGIN*/{"version":"5.23.1","stamped":true,"setup":true,"changes":true,"names":true,"sh":{"sha256":"1c3a0e217bff2ee301bc039bf68fd55c0a680508c7358aa5444f811485a5f91f","sig":false},"ps1":{"sha256":"497b3a1efa241aca7fc6c6124adee80f3534f5aed3b813faa349cbab88a061e7","sig":false},"signerPem":""}/*RELEASE-END*/;

  var REPO_DOWNLOADS = "https://github.com/activeledger/activeledger/releases/download/";
  var VARLIB = "/var/lib/activeledger";
  var ED25519_SPKI_PREFIX = "302a300506032b6570032100";
  var HOUR = 3600 * 1000;
  var EXPIRY = { "1h": HOUR, "24h": 24 * HOUR, "7d": 7 * 24 * HOUR };
  var MAX_EXPIRY = 30 * 24 * HOUR;
  // The build levels the node's command takes: the highest is the default of the node's release
  var MIN_BUILD = 40000, MAX_BUILD = 51370;
  var WINDOW_PRESETS = {
    none: null,
    weekdays: [{ days: ["Mon", "Tue", "Wed", "Thu", "Fri"], hours: "09:00-17:00" }],
    midweek: [{ days: ["Tue", "Wed", "Thu"], hours: "09:00-16:00" }],
  };
  var THRESHOLDS = {
    one: { agent: {}, updater: { update: 1, rollback: 1 } },
    two: { agent: { update: 2, rollback: 2, "build.raise": 2, "config.change": 2 }, updater: { update: 2, rollback: 2 } },
  };

  // ---------- bytes: UTF-8, hex, base64 ----------

  /** UTF-8 bytes of a string; a lone surrogate becomes U+FFFD, as TextEncoder and Node do */
  function utf8(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }

  function toBytes(input) {
    return typeof input === "string" ? utf8(input) : input;
  }

  function hex(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return s;
  }

  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  /** Standard base64 with padding, of bytes or of a string's UTF-8 */
  function base64(input) {
    var b = toBytes(input), s = "", i;
    for (i = 0; i + 2 < b.length; i += 3) {
      var n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
      s += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
    }
    if (b.length - i === 1) {
      s += B64[b[i] >> 2] + B64[(b[i] & 3) << 4] + "==";
    } else if (b.length - i === 2) {
      var m = (b[i] << 8) | b[i + 1];
      s += B64[m >> 10] + B64[(m >> 4) & 63] + B64[(m & 15) << 2] + "=";
    }
    return s;
  }

  /** Strict base64 decode (padding required); null when the text is not base64 */
  function base64Decode(s) {
    if (typeof s !== "string" || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
    var pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
    var out = new Uint8Array((s.length / 4) * 3 - pad), o = 0;
    for (var i = 0; i < s.length; i += 4) {
      var n = 0;
      for (var j = 0; j < 4; j++) {
        var ch = s[i + j];
        n = (n << 6) | (ch === "=" ? 0 : B64.indexOf(ch));
      }
      if (o < out.length) out[o++] = (n >> 16) & 255;
      if (o < out.length) out[o++] = (n >> 8) & 255;
      if (o < out.length) out[o++] = n & 255;
    }
    // Refuse non-canonical text (stray bits in the padding)
    return base64(out) === s ? out : null;
  }

  // ---------- SHA-256 (FIPS 180-4) ----------

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  /** SHA-256 of bytes, or of a string's UTF-8, as lower-case hex */
  function sha256Hex(input) {
    var msg = toBytes(input);
    var len = msg.length;
    var total = Math.ceil((len + 9) / 64) * 64;
    var b = new Uint8Array(total);
    b.set(msg);
    b[len] = 0x80;
    var bits = len * 8;
    // Length in bits, big-endian, in the last 8 bytes (inputs here are far below 2^53 bits)
    var hi = Math.floor(bits / 0x100000000), lo = bits >>> 0;
    b[total - 8] = hi >>> 24; b[total - 7] = (hi >>> 16) & 255; b[total - 6] = (hi >>> 8) & 255; b[total - 5] = hi & 255;
    b[total - 4] = lo >>> 24; b[total - 3] = (lo >>> 16) & 255; b[total - 2] = (lo >>> 8) & 255; b[total - 1] = lo & 255;
    var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var w = new Array(64);
    for (var off = 0; off < total; off += 64) {
      for (var t = 0; t < 16; t++) {
        var p = off + t * 4;
        w[t] = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
      }
      for (t = 16; t < 64; t++) {
        var x = w[t - 15], y = w[t - 2];
        var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      var a = h[0], bb = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (t = 0; t < 64; t++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var t1 = (hh + S1 + ch + K[t] + w[t]) >>> 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & bb) ^ (a & c) ^ (bb & c);
        var t2 = (S0 + maj) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = bb; bb = a; a = (t1 + t2) >>> 0;
      }
      h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + bb) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
      h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    var out = "";
    for (var k = 0; k < 8; k++) out += ("00000000" + h[k].toString(16)).slice(-8);
    return out;
  }

  // ---------- canonical JSON ----------

  /** JSON with object keys sorted at every level and no whitespace */
  function canonicalJson(v) {
    if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
    if (typeof v === "number") {
      if (!isFinite(v)) throw new Error("canonicalJson: number not finite");
      return JSON.stringify(v);
    }
    if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
    if (typeof v === "object") {
      return "{" + Object.keys(v).sort().map(function (k) {
        if (v[k] === undefined) throw new Error("canonicalJson: undefined at " + k);
        return JSON.stringify(k) + ":" + canonicalJson(v[k]);
      }).join(",") + "}";
    }
    throw new Error("canonicalJson: unsupported " + typeof v);
  }

  // ---------- the claim secret ----------

  var CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

  /**
   * 120 random bits as 24 Crockford base32 characters in 6 groups of 4 (29 characters).
   * randomBytes(n) must return n bytes from a secure source.
   */
  function claimSecret(randomBytes) {
    var bytes = randomBytes(15);
    if (!bytes || bytes.length !== 15) throw new Error("claimSecret: randomBytes(15) must return 15 bytes");
    var bitsStr = "";
    for (var i = 0; i < 15; i++) bitsStr += ("0000000" + bytes[i].toString(2)).slice(-8);
    var chars = "";
    for (var j = 0; j < 24; j++) chars += CROCKFORD[parseInt(bitsStr.slice(j * 5, j * 5 + 5), 2)];
    return chars.match(/.{4}/g).join("-");
  }

  /** What goes into the config: sha256 hex of exactly the secret as shown */
  function claimHash(secret) {
    return sha256Hex(secret);
  }

  // ---------- quoting ----------

  /** POSIX sh single quotes; NUL cannot be passed in an argument and is refused */
  function shQuote(s) {
    s = String(s);
    if (s.indexOf("\0") >= 0) throw new Error("shQuote: NUL refused");
    return "'" + s.replace(/'/g, "'\\''") + "'";
  }

  /** PowerShell single quotes: every single quote mark (including the smart ones) doubled */
  function psQuote(s) {
    s = String(s);
    if (s.indexOf("\0") >= 0) throw new Error("psQuote: NUL refused");
    return "'" + s.replace(/['\u2018\u2019\u201a\u201b]/g, function (m) { return m + m; }) + "'";
  }

  // ---------- checks ----------

  /** As many keys as an installer takes in one list */
  var MAX_SIGNERS = 16;
  var LOCAL_CHOICE = "This machine or an SSH tunnel";
  var LATE_ADDRESS_GUIDE = "https://activeledger.github.io/activeledger/dashboard/install/#the-address-is-not-there-yet-at-boot";

  var LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

  /** A name, not an address: an address in four parts is refused, as the installers do */
  function isHostname(s) {
    if (typeof s !== "string" || s.length < 1 || s.length > 253 || parseIPv4(s)) return false;
    return s.split(".").every(function (l) { return LABEL_RE.test(l); });
  }

  var OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])";
  var IPV4_RE = new RegExp("^" + OCTET + "(\\." + OCTET + "){3}$");

  /** Four octets of a dotted quad (no leading zeros), or null */
  function parseIPv4(s) {
    if (typeof s !== "string" || !IPV4_RE.test(s)) return null;
    return s.split(".").map(Number);
  }

  /** Sixteen bytes of an IPv6 address (no zone, optional dotted quad at the end), or null */
  function parseIPv6(s) {
    if (typeof s !== "string" || s.length > 45 || !/^[0-9A-Fa-f:.]+$/.test(s)) return null;
    var halves = s.split("::");
    if (halves.length > 2) return null;
    var parse = function (part) {
      if (part === "") return [];
      var groups = part.split(":"), words = [];
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        if (i === groups.length - 1 && g.indexOf(".") >= 0) {
          var v4 = parseIPv4(g);
          if (!v4) return null;
          words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        } else if (/^[0-9A-Fa-f]{1,4}$/.test(g)) words.push(parseInt(g, 16));
        else return null;
      }
      return words;
    };
    var head = parse(halves[0]);
    var tail = halves.length === 2 ? parse(halves[1]) : [];
    if (!head || !tail) return null;
    // A dotted quad is only allowed in the last part
    if (halves.length === 2 && halves[0].indexOf(".") >= 0) return null;
    var words;
    if (halves.length === 2) {
      var fill = 8 - head.length - tail.length;
      if (fill < 1) return null;
      words = head.concat(new Array(fill).fill(0), tail);
    } else {
      if (head.length !== 8) return null;
      words = head;
    }
    var out = [];
    words.forEach(function (w) { out.push(w >> 8, w & 255); });
    return out;
  }

  /** As the installers take it: an IPv6 address in lower case only */
  function isIP(s) {
    return !!(parseIPv4(s) || parseIPv6(s)) && s === s.toLowerCase();
  }

  function isLoopback(s) {
    return s === "127.0.0.1" || s === "::1";
  }

  /** Loopback (127.0.0.1, ::1) or private: 10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7 */
  function isListenHost(s) {
    if (isLoopback(s)) return true;
    var v4 = parseIPv4(s);
    if (v4) {
      return v4[0] === 10 || (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) || (v4[0] === 192 && v4[1] === 168) ||
        (v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127);
    }
    return isIP(s) && (parseIPv6(s)[0] & 0xfe) === 0xfc;
  }

  /** Absolute Unix path: plain characters, no empty, . or .. segment, no trailing slash, not / */
  function isUnixPath(s) {
    if (typeof s !== "string" || s.length < 2 || s.length > 200 || !/^\/[A-Za-z0-9._/-]+$/.test(s)) return false;
    if (s.indexOf("//") >= 0 || s.endsWith("/")) return false;
    return s.slice(1).split("/").every(function (seg) { return seg !== "." && seg !== ".."; });
  }

  /** Absolute Windows path on a drive: C:\folder\folder, the same rules as isUnixPath */
  function isWindowsPath(s) {
    if (typeof s !== "string" || s.length < 4 || s.length > 200 || !/^[A-Za-z]:\\[A-Za-z0-9._\\-]+$/.test(s)) return false;
    if (s.indexOf("\\\\") >= 0 || s.endsWith("\\")) return false;
    return s.slice(3).split("\\").every(function (seg) { return seg !== "." && seg !== ".."; });
  }

  function isUser(s) {
    return typeof s === "string" && /^[a-z_][a-z0-9_-]{0,31}$/.test(s) && s !== "root" && s !== "al-agent";
  }

  /** Node name and owner label: 1-64 letters, digits, spaces, dot, underscore, hyphen */
  function isLabel(s) {
    if (typeof s !== "string") return false;
    var n = Array.from(s).length;
    return n >= 1 && n <= 64 && /^[\p{L}\p{N} ._-]+$/u.test(s);
  }

  /** https only, no user or password, at most 512 plain characters with none a shell or file could misread */
  function isHttpsUrl(s) {
    if (typeof s !== "string" || s.length > 512 || !/^https:\/\/[A-Za-z0-9._~:/?#\[\]@!&()*+,;=%-]+$/.test(s)) return false;
    try {
      var u = new URL(s);
      return u.protocol === "https:" && !u.username && !u.password && !!u.hostname;
    } catch (e) {
      return false;
    }
  }

  function isSha256(s) {
    return typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
  }

  function isSignerId(s) {
    return typeof s === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s);
  }

  function isTimezone(s) {
    if (typeof s !== "string" || s.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(s)) return false;
    try {
      new Intl.DateTimeFormat("en", { timeZone: s });
      return true;
    } catch (e) {
      return false;
    }
  }

  /** An Ed25519 public key in its stored form: base64 of the 44-byte SPKI DER */
  function isSignerKey(s) {
    var der = base64Decode(s);
    return !!der && der.length === 44 && hex(der.slice(0, 12)) === ED25519_SPKI_PREFIX;
  }

  /**
   * PEM text holding one or more Ed25519 public keys -> their base64 DER.
   * Refuses anything else in the text (no silent fix-up). Returns { keys } or { error }.
   */
  function pemKeys(text) {
    if (typeof text !== "string" || !text.trim()) return { keys: [] };
    var re = /-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]*?)-----END PUBLIC KEY-----/g;
    var keys = [], m, rest = text;
    while ((m = re.exec(text))) {
      var body = m[1].replace(/\s+/g, "");
      if (!isSignerKey(body)) return { error: "One of the keys is not an Ed25519 public key in PEM form." };
      keys.push(body);
      rest = rest.replace(m[0], "");
    }
    if (rest.trim()) return { error: "Paste only public keys in PEM form, each starting with -----BEGIN PUBLIC KEY-----." };
    return { keys: keys };
  }

  /** The ISO UTC time a choice of 1h, 24h or 7d after now ends */
  function expiryFor(choice, now) {
    if (!Object.prototype.hasOwnProperty.call(EXPIRY, choice)) throw new Error("expiry must be 1h, 24h or 7d");
    return new Date(now + EXPIRY[choice]).toISOString();
  }

  /** In the future and at most 30 days ahead of now */
  function expiryOk(iso, now) {
    if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(iso)) return false;
    var t = Date.parse(iso);
    return isFinite(t) && t > now && t - now <= MAX_EXPIRY;
  }

  function list(v) {
    if (Array.isArray(v)) return v;
    if (typeof v !== "string") return [];
    return v.split(/[\s,]+/).filter(Boolean);
  }

  function intIn(v, lo, hi) {
    var s = typeof v === "number" ? String(v) : v;
    if (typeof s !== "string" || !/^[0-9]{1,6}$/.test(s)) return null;
    var n = Number(s);
    return n >= lo && n <= hi ? n : null;
  }

  // ---------- the node's own setup ----------

  /** The node also uses port-1 (its store) and port+1 (the stream between nodes) */
  function nodePort(v) {
    return /^[1-9]/.test(String(v)) ? intIn(v, 2, 65534) : null;
  }

  /** An IPv4 address another node can be told: not every address at once (0.0.0.0) */
  function isNodeAddress(s) {
    return !!parseIPv4(s) && s !== "0.0.0.0";
  }

  /** Other nodes, one per line: ip[:port] [name]. Returns { nodes } or { error } naming the line */
  function nodeLines(text) {
    var nodes = [], seen = {};
    var lines = String(text || "").split(/\r\n|\r|\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var where = "Line " + (i + 1) + ": ";
      var m = /^([^\s:]+)(?::([^\s]*))?(?:[ \t]+(.+))?$/.exec(line);
      if (!m || !isNodeAddress(m[1])) return { error: where + "start with an IPv4 address, such as 10.0.0.12 or 10.0.0.12:5260 leeds." };
      var port = m[2] === undefined ? 5260 : nodePort(m[2]);
      if (port === null) return { error: where + "the port must be a whole number from 2 to 65534." };
      if (m[3] !== undefined && !isLabel(m[3])) return { error: where + "use only letters, digits, spaces, dots, _ or - in the name, at most 64 characters." };
      if (seen[m[1] + ":" + port]) return { error: where + m[1] + ":" + port + " is listed twice." };
      seen[m[1] + ":" + port] = true;
      nodes.push(m[3] === undefined ? { host: m[1], port: port } : { host: m[1], port: port, name: m[3] });
      if (nodes.length > 50) return { error: "List at most 50 other nodes." };
    }
    return { nodes: nodes };
  }

  /** The least number of yes votes that reaches the percentage, as the node counts it */
  function votesNeeded(nodes, percent) {
    for (var v = 1; v < nodes; v++) if ((v / nodes) * 100 >= percent) return v;
    return nodes;
  }

  /**
   * The change file `activeledger config apply --setup` reads, from the
   * answers. The command checks it again; keys of the other nodes are not
   * known yet, so each is added without one. Adds to errors when it cannot.
   */
  function buildSetup(a, agentShare, errors) {
    if (!isNodeAddress(a.nodeAddress)) errors.nodeAddress = "Enter the IPv4 address the other nodes reach this node on, such as 10.0.0.11.";
    var port = nodePort(a.nodePort);
    if (port === null) errors.nodePort = "Enter the node's port: a whole number from 2 to 65534.";
    var other = nodeLines(a.otherNodes);
    if (other.error) errors.otherNodes = other.error;
    else if (other.nodes.some(function (n) { return n.host === a.nodeAddress && n.port === port; })) errors.otherNodes = "This node is in the list. List only the others.";
    else if (other.nodes.some(function (n) { return n.host.indexOf("127.") !== 0; }) && a.nodeAddress && a.nodeAddress.indexOf("127.") === 0) {
      errors.nodeAddress = "Other machines cannot reach a 127.x address. Enter this node's network address.";
    }
    var chain = null;
    if (a.purpose === "test") chain = 1;
    else if (a.purpose === "production") {
      chain = typeof a.chainId === "string" && /^[1-9][0-9]{0,9}$/.test(a.chainId) ? Number(a.chainId) : null;
      if (chain === null || chain < 2 || chain > 2147483647) errors.chainId = "Enter the network's chain id: a whole number from 2 to 2147483647, the same on every node. 1 is for test networks.";
    } else errors.purpose = "Choose Production or Test.";
    var reached = intIn(a.consensus, 51, 100);
    if (reached === null) errors.consensus = "Enter a percentage: a whole number from 51 to 100.";
    // Blank sends no operation: build stays as it is
    var level = a.build === "" ? null : /^[1-9]/.test(String(a.build)) ? intIn(a.build, MIN_BUILD, MAX_BUILD) : null;
    if (a.build !== "" && level === null) errors.build = "Leave this empty, or enter the network's build level: a whole number from " + MIN_BUILD + " to " + MAX_BUILD + ".";
    if (typeof a.dashboardOn !== "boolean") errors.dashboardOn = "Choose whether to turn the dashboard on.";
    var agentPort = intIn(a.port, 1, 65535);
    if (port !== null && agentPort !== null && Math.abs(agentPort - port) <= 1 && !errors.nodePort) {
      errors.nodePort = "The node uses ports " + (port - 1) + " to " + (port + 1) + ", and the dashboard is on " + agentPort + ". Change one of them.";
    }
    if (other.error) return null;
    var ops = [
      { op: "self", host: a.nodeAddress, port: port },
      { op: "set", key: "chain.id", value: chain },
      { op: "set", key: "consensus.reached", value: reached },
    ];
    if (level !== null) ops.push({ op: "set", key: "build", value: level });
    if (a.dashboardOn) {
      ops.push({ op: "set", key: "dashboard.enabled", value: true });
      if (agentShare) ops.push({ op: "set", key: "dashboard.agentShare", value: VARLIB + "/agent-share" });
    }
    other.nodes.forEach(function (n) {
      var op = { op: "neighbour.add", host: n.host, port: n.port };
      if (n.name !== undefined) op.name = n.name;
      ops.push(op);
    });
    return { v: 1, kind: "activeledger.config-change", ops: ops };
  }

  // ---------- the config ----------

  /** The answers a fresh page starts with */
  function defaults(timezone) {
    return {
      os: "linux",
      nodeDir: "/var/lib/activeledger/node",
      nodeUser: "activeledger",
      name: "",
      nodeSetup: "new",
      nodeAddress: "",
      nodePort: "5260",
      otherNodes: "",
      purpose: "production",
      chainId: "",
      consensus: "60",
      build: "",
      dashboardOn: true,
      components: "agent",
      reach: "network",
      hostnames: "",
      addresses: "",
      tlsMode: "local-ca",
      certFile: "",
      keyFile: "",
      listenHost: "",
      port: "5265",
      thresholds: "one",
      windowPreset: "none",
      timezone: timezone || "UTC",
      catalogUrl: "",
      updateSigners: "",
      updateThreshold: "1",
      firstInstall: true,
      profileUrl: "",
      profileSha256: "",
      profileSigners: "",
      profileThreshold: "1",
      expiry: "24h",
      expectHost: "",
      dryRun: false,
    };
  }

  /**
   * Where the agent listens: the address given, or the one that follows from
   * where the page is opened. "" when that is not known.
   */
  function listenAddress(a) {
    if (a.listenHost) return a.listenHost;
    if (a.reach === "local") return "127.0.0.1";
    var own = RELEASE.setup && a.nodeSetup === "new" ? a.nodeAddress : "";
    return isListenHost(own) && !isLoopback(own) ? own : "";
  }

  /** The page must ask for the listen address: it does not follow from the node's address */
  function listenNeeded(a) {
    return !listenAddress(a) && !(RELEASE.setup && a.nodeSetup === "new" && !isNodeAddress(a.nodeAddress));
  }

  /** What the owner must do for other devices to connect */
  function openPort(port) {
    return "Open port " + port + " on this host for your own devices only, where the firewall can limit it.";
  }

  /** Where the dashboard will listen, for the page to show beside the choice; "" on this host only or when it is not known */
  function listenNote(a) {
    var listen = listenAddress(a);
    if (a.reach !== "network" || !isListenHost(listen) || isLoopback(listen)) return "";
    return "The dashboard will listen on " + listen + (a.listenHost ? "" : ", the node's address") + ". It must be an address of this host" + (a.listenHost ? "." : ": if the host has another one, enter that under More options.");
  }

  /** Opened from other devices, yet listening where only this host can connect */
  function loopbackWarning(a) {
    return a.reach === "network" && isLoopback(listenAddress(a))
      ? "Only programs on this host can reach " + listenAddress(a) + ". Use it only with a proxy on this host that passes the HTTPS connection on to the agent. Otherwise no other device can open the dashboard."
      : "";
  }

  /** A sentence for an address in upper case, which the installers refuse; "" for anything else */
  function upperCase(s) {
    return parseIPv6(s) && !isIP(s) ? "Write the IPv6 address in lower case: " + s.toLowerCase() + "." : "";
  }

  /** Something a browser reads as an address and not as a name: IPv6, or a last part that is a number */
  function looksLikeAddress(s) {
    return !!parseIPv6(s) || /(^|\.)([0-9]+|0x[0-9a-f]*)$/i.test(s);
  }

  /** The agent itself opens an address that may not be there yet when the host starts. Below 1024 systemd opens it */
  function lateAddress(config) {
    return !isLoopback(config.listen.host) && config.listen.port >= 1024;
  }

  function signerBlock(text, threshold, prefix, field, errors) {
    var parsed = pemKeys(text);
    if (parsed.error) {
      errors[field + "Signers"] = parsed.error;
      return null;
    }
    if (!parsed.keys.length) {
      errors[field + "Signers"] = "Paste at least one signer's public key, in PEM form.";
      return null;
    }
    if (parsed.keys.length > MAX_SIGNERS) {
      errors[field + "Signers"] = "Paste at most " + MAX_SIGNERS + " public keys.";
      return null;
    }
    var seen = {};
    for (var i = 0; i < parsed.keys.length; i++) {
      if (seen[parsed.keys[i]]) {
        errors[field + "Signers"] = "The same key is pasted twice.";
        return null;
      }
      seen[parsed.keys[i]] = true;
    }
    var n = intIn(threshold, 1, parsed.keys.length);
    if (n === null) {
      errors[field + "Threshold"] = "Enter a whole number from 1 to " + parsed.keys.length + ", the number of keys you pasted.";
      return null;
    }
    return {
      signers: parsed.keys.map(function (k, j) { return { id: prefix + (j + 1), key: k }; }),
      threshold: n,
    };
  }

  /**
   * Checks the answers and builds the config the installer reads.
   * opts: { now: ms, claimHash: 64 hex }. Returns { errors } (field -> message) or { config }.
   * For macOS it returns { errors: { os } }: there is no installer for it yet.
   */
  function buildConfig(a, opts) {
    var errors = {};
    var now = opts.now;
    if (a.os === "macos") return { errors: { os: "macOS is not supported by the installer yet. Follow the Turn it on guide by hand." } };
    if (a.os !== "linux" && a.os !== "windows") return { errors: { os: "Choose Linux or Windows." } };
    var win = a.os === "windows";
    var pathOk = win ? isWindowsPath : isUnixPath;
    var pathHint = win
      ? "Enter a full path such as C:\\activeledger\\node, with only letters, digits, dots, _ and -."
      : "Enter a full path such as /var/lib/activeledger/node, with only letters, digits, dots, _ and -, no .. and no / at the end.";

    if (!pathOk(a.nodeDir)) errors.nodeDir = pathHint;
    if (!isUser(a.nodeUser)) errors.nodeUser = "Enter the user the node runs as: lower-case letters, digits, _ and -, starting with a letter or _. It cannot be root or al-agent.";
    if (typeof a.name !== "string" || !a.name.trim()) errors.name = "Enter a name for this node.";
    else if (!isLabel(a.name)) errors.name = "Use only letters, digits, spaces, dots, _ or - in the name, at most 64 characters.";

    var components = { agent: ["agent"], updater: ["updater"], both: ["agent", "updater"] }[a.components];
    if (!components) errors.components = "Choose the agent, the updater or both.";

    // On this machine or through an SSH tunnel the page is http://localhost: no names, no certificate
    var local = a.reach === "local";
    if (!local && a.reach !== "network") errors.reach = "Choose where you will open the dashboard.";
    var mode = local ? "off" : a.tlsMode;
    var hostnames = local ? [] : list(a.hostnames), addresses = local ? [] : list(a.addresses);
    var badHost = hostnames.filter(function (h) { return !isHostname(h) || looksLikeAddress(h); })[0];
    if (badHost !== undefined && looksLikeAddress(badHost)) errors.hostnames = badHost.slice(0, 45) + " is an address, not a host name. Enter a name here, such as node.lan, and put addresses in the field below.";
    else if (badHost !== undefined) errors.hostnames = "This is not a host name: " + badHost.slice(0, 40) + ". Use lower-case letters, digits, - and dots.";
    var badAddr = addresses.filter(function (x) { return !isIP(x); })[0];
    if (badAddr !== undefined) errors.addresses = upperCase(badAddr) || "This is not an IPv4 or IPv6 address: " + badAddr.slice(0, 40) + ".";
    if (hostnames.length > 20) errors.hostnames = "List at most 20 host names.";
    if (addresses.length > 20) errors.addresses = "List at most 20 addresses.";
    if (new Set(hostnames).size !== hostnames.length) errors.hostnames = "A host name is listed twice.";
    if (new Set(addresses).size !== addresses.length) errors.addresses = "An address is listed twice.";

    if (!local && mode !== "local-ca" && mode !== "files") errors.tlsMode = "Choose a local CA or certificate files.";
    if (!local && !hostnames.length && !errors.hostnames) errors.hostnames = "Enter the host name you will open the dashboard with, such as node.lan.";
    if (mode === "files") {
      if (!pathOk(a.certFile)) errors.certFile = pathHint;
      if (!pathOk(a.keyFile)) errors.keyFile = pathHint;
    }

    var listen = listenAddress(a);
    if (listenNeeded(a)) errors.listenHost = "Enter this host's private address, such as 192.168.1.10, so that your other devices can reach the dashboard. If it has only a public one, choose " + LOCAL_CHOICE + " above.";
    // Still to follow from the node's address, which has its own error
    else if (listen && !isListenHost(listen)) {
      errors.listenHost = upperCase(listen) || "Enter a private address of this host (10.x, 172.16-31.x, 192.168.x, 100.64-127.x or fc00::/7), or 127.0.0.1 or ::1." +
        (local ? "" : " If it has only a public one, choose " + LOCAL_CHOICE + " above.");
    }
    else if (local && !isLoopback(listen)) errors.listenHost = "For this machine or an SSH tunnel, leave this empty or enter 127.0.0.1 or ::1.";
    var port = intIn(a.port, 1, 65535);
    if (port === null) errors.port = "Enter the dashboard's port: a whole number from 1 to 65535.";

    if (!THRESHOLDS[a.thresholds]) errors.thresholds = "Choose one or two owners.";
    if (!Object.prototype.hasOwnProperty.call(WINDOW_PRESETS, a.windowPreset)) errors.windowPreset = "Choose when actions may be approved.";
    if (a.windowPreset !== "none" && !isTimezone(a.timezone)) errors.timezone = "Enter a time zone such as Europe/London.";

    var updates = null, profile = null;
    var withUpdater = components && components.indexOf("updater") >= 0;
    if (withUpdater) {
      if (!isHttpsUrl(a.catalogUrl)) errors.catalogUrl = "Enter an https address of at most 512 characters, with no user name or password.";
      var up = signerBlock(a.updateSigners, a.updateThreshold, "r", "update", errors);
      if (typeof a.firstInstall !== "boolean") errors.firstInstall = "Choose whether to allow the first install.";
      if (up && !errors.catalogUrl) updates = { catalogUrl: a.catalogUrl, signers: up.signers, threshold: up.threshold, firstInstall: a.firstInstall };
      var wantsProfile = !!(a.profileUrl || a.profileSha256 || (a.profileSigners && a.profileSigners.trim()));
      if (wantsProfile) {
        if (!isHttpsUrl(a.profileUrl)) errors.profileUrl = "Enter an https address of at most 512 characters, with no user name or password.";
        if (!isSha256(a.profileSha256)) errors.profileSha256 = "Enter the profile's sha256: 64 lower-case hex characters.";
        var pr = signerBlock(a.profileSigners, a.profileThreshold, "p", "profile", errors);
        if (pr && !errors.profileUrl && !errors.profileSha256) profile = { url: a.profileUrl, sha256: a.profileSha256, signers: pr.signers, threshold: pr.threshold };
      }
    }

    // Only an installer release that knows the key is sent it
    var setup = null;
    if (RELEASE.setup) {
      if (a.nodeSetup === "new") setup = buildSetup(a, (!!withUpdater || !!RELEASE.changes) && !win, errors);
      else if (a.nodeSetup !== "existing") errors.nodeSetup = "Choose whether to set the node up.";
    }

    if (parseIPv4(a.expectHost) || parseIPv6(a.expectHost)) errors.expectHost = "Enter the host's name, not its address, or leave this empty.";
    else if (a.expectHost && !isHostname(a.expectHost)) errors.expectHost = "Leave this empty, or enter the host's name in lower case.";
    if (typeof a.dryRun !== "boolean") errors.dryRun = "Choose whether this is a dry run.";
    var expires;
    if (!Object.prototype.hasOwnProperty.call(EXPIRY, a.expiry)) errors.expiry = "Choose 1 hour, 24 hours or 7 days.";
    else expires = expiryFor(a.expiry, now);
    if (!isSha256(opts.claimHash)) errors.claim = "There is no claim code yet.";

    if (Object.keys(errors).length) return { errors: errors };
    var config = {
      v: 1,
      release: RELEASE.version,
      os: a.os,
      expires: expires,
      expectHost: a.expectHost || "",
      nodeDir: a.nodeDir,
      nodeUser: a.nodeUser,
      name: a.name,
      // Installers ask for it. The claim page asks the first owner for the name that is used
      ownerLabel: "owner",
      components: components,
      claimHash: opts.claimHash,
      listen: { host: listen, port: port },
      tls: {
        mode: mode,
        hostnames: hostnames,
        addresses: addresses,
        certFile: mode === "files" ? a.certFile : "",
        keyFile: mode === "files" ? a.keyFile : "",
      },
      windows: WINDOW_PRESETS[a.windowPreset] ? { timezone: a.timezone, windows: WINDOW_PRESETS[a.windowPreset] } : null,
      thresholds: a.thresholds,
      updates: updates,
      profile: profile,
    };
    if (RELEASE.setup) config.setup = setup;
    return { config: config };
  }

  /** Canonical JSON, its base64 and its sha256 */
  function encodeConfig(config) {
    var json = canonicalJson(config);
    var bytes = utf8(json);
    return { json: json, b64: base64(bytes), sha256: sha256Hex(bytes) };
  }

  function installerUrl(os, version) {
    return REPO_DOWNLOADS + "v" + version + "/activeledger-dashboard-install." + (os === "windows" ? "ps1" : "sh");
  }

  /** The one command the owner pastes on the host. Every embedded value is quoted. */
  function buildCommand(config, dryRun) {
    var enc = encodeConfig(config);
    var url = installerUrl(config.os, config.release);
    if (config.os === "windows") {
      var cmd = "& { $ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol='Tls12'; " +
        "$f=Join-Path ([IO.Path]::GetTempPath()) ('al-install-'+[guid]::NewGuid().ToString('N')+'.ps1'); try { " +
        "Invoke-WebRequest -UseBasicParsing -Uri " + psQuote(url) + " -OutFile $f; " +
        "if ((Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash.ToLowerInvariant() -ne " + psQuote(RELEASE.ps1.sha256) + ") { throw 'activeledger installer: wrong sha256, not run' }; " +
        "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f" + (dryRun ? " -DryRun" : "") +
        " -Config " + psQuote(enc.b64) + " -ConfigSha256 " + psQuote(enc.sha256) +
        " } finally { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }";
      return { command: cmd, url: url, b64: enc.b64, sha256: enc.sha256, json: enc.json };
    }
    var sig = "";
    if (RELEASE.sh.sig && RELEASE.signerPem) {
      var pemLines = RELEASE.signerPem.trim().split(/\r?\n/).map(shQuote).join(" ");
      sig = "curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o \"$d/i.sh.sig\" " + shQuote(url + ".sig") + "; " +
        "printf '%s\\n' " + pemLines + " > \"$d/k.pem\"; " +
        "openssl pkeyutl -verify -pubin -inkey \"$d/k.pem\" -rawin -in \"$d/i.sh\" -sigfile \"$d/i.sh.sig\" >/dev/null || { echo 'activeledger installer: bad signature, not run' >&2; exit 1; }; ";
    }
    var sh = "(set -eu; d=$(mktemp -d); trap 'rm -rf \"$d\"' EXIT; " +
      "curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o \"$d/i.sh\" " + shQuote(url) + "; " +
      "h=$(sha256sum \"$d/i.sh\" | cut -d' ' -f1); " +
      "if [ \"$h\" != " + shQuote(RELEASE.sh.sha256) + " ]; then echo 'activeledger installer: wrong sha256, not run' >&2; exit 1; fi; " +
      sig +
      "s=; [ \"$(id -u)\" = 0 ] || s=sudo; $s sh \"$d/i.sh\"" + (dryRun ? " --dry-run" : "") +
      " --config " + shQuote(enc.b64) + " --config-sha256 " + shQuote(enc.sha256) + ")";
    return { command: sh, url: url, b64: enc.b64, sha256: enc.sha256, json: enc.json };
  }

  /** The node's part of the summary, from its change file */
  function describeSetup(setup) {
    var get = function (key) {
      var op = setup.ops.filter(function (o) { return o.op === "set" && o.key === key; })[0];
      return op && op.value;
    };
    var self = setup.ops.filter(function (o) { return o.op === "self"; })[0];
    var others = setup.ops.filter(function (o) { return o.op === "neighbour.add"; });
    var n = others.length + 1;
    var items = [
      "Address " + self.host + ":" + self.port + ". Open " + self.port + " and " + (self.port + 1) + " between the nodes; " + (self.port - 1) + " is the node's store and stays on this host.",
      "chain.id " + get("chain.id") + (get("chain.id") === 1 ? " (test)" : "") + ": the same on every node, and fixed at the first start.",
      "Consensus " + get("consensus.reached") + "%: " + votesNeeded(n, get("consensus.reached")) + " of " + n + (n === 1 ? " node" : " nodes") + " must agree.",
      get("build") === undefined
        ? "Build: not changed (a new node has its release's default). Every node of a network needs the same."
        : "Build " + get("build") + ": the same on every node.",
      others.length
        ? "Other nodes, waiting for their public keys: " + others.map(function (o) { return (o.name ? o.name + " " : "") + o.host + ":" + o.port; }).join(", ") + "."
        : "No other nodes: this node is a complete network of one and commits transactions alone.",
      get("dashboard.enabled") ? "Turns the dashboard on in the node." : "Leaves the dashboard off in the node.",
    ];
    return { items: items, waiting: others.length > 0, dashboard: !!get("dashboard.enabled") };
  }

  /** A readable list of what the installer will do with this config: [{ title, items: [text] }] */
  function summary(config, dryRun) {
    var out = [];
    var add = function (title, items) { out.push({ title: title, items: items }); };
    var agent = config.components.indexOf("agent") >= 0;
    var updater = config.components.indexOf("updater") >= 0;
    var v = config.release;
    var t = THRESHOLDS[config.thresholds];
    var setup = config.setup ? describeSetup(config.setup) : null;
    var url = installerUrl(config.os, v);
    var first = [
      "Downloads " + url + " over HTTPS and runs it only when its sha256 is " + (config.os === "windows" ? RELEASE.ps1.sha256 : RELEASE.sh.sha256) + ".",
      "The installer prints the config sha256 first: compare it with the one on this page.",
      "Refuses to run after " + config.expires + (config.expectHost ? ", or on a host not called " + config.expectHost : "") + ".",
    ];
    if (dryRun) first.push("Dry run: prints every step and changes nothing.");
    add("Before anything", first);

    if (config.os === "windows") {
      add("Windows: configuration only", [
        "Writes agent.json" + (updater ? " and update.json" : "") + " under %ProgramData%\\Activeledger, readable by Administrators and SYSTEM only, and a manifest of what it wrote.",
      ].concat(setup ? ["Writes setup.json, this node's address and settings, for you to apply as the node's user with activeledger config apply --setup."] : [], [
        "Prints the next steps.",
        "It does not install Node packages, users or services: running the agent or the updater as a Windows service is not supported or tested in this release.",
      ]));
    } else {
      var users = ["Creates the system user al-agent (no home, no login shell) if it is missing.", "Checks that the node user " + config.nodeUser + " exists."];
      add("Users", users);
      var dirs = [
        "/etc/activeledger root:root 0755",
        VARLIB + " root:root 0755 (if missing; must not be writable by group or others)",
        config.nodeDir + "/owner " + config.nodeUser + ":al-agent 2750",
        config.nodeDir + "/agent al-agent:al-agent 0700",
        "chmod o+x " + config.nodeDir + " (search only)",
      ];
      if (updater || (agent && RELEASE.changes)) dirs.push(VARLIB + "/agent-share al-agent:al-agent 0755");
      if (updater) {
        dirs.push("/opt/activeledger " + config.nodeUser + " 0755", VARLIB + "/update " + config.nodeUser + " 0700");
      }
      add("Folders", dirs);
      if (setup) {
        add("The node's config, written as " + config.nodeUser + " (never as root)", [
          "Runs activeledger --setup-only in " + config.nodeDir + " when it has no config.json yet. The engine must be installed already.",
          "Runs activeledger config apply --setup there. It refuses a node that already has ledger data, and keeps a backup in config-backups/.",
        ].concat(setup.items));
      }
      var pk = [];
      if (agent || updater) pk.push("Checks that Node.js 24 or later is on PATH.");
      if (agent) pk.push("@activeledger/activeagent@" + v + ", sha512 checked against the pin in the installer, installed with npm install -g --ignore-scripts.");
      if (updater) pk.push("@activeledger/activeupdate@" + v + ", checked and installed the same way.");
      pk.push("The package's npm-shrinkwrap.json pins its dependency tree.");
      add("Packages", pk);
      var files = [];
      if (agent || updater) {
        files.push("/etc/activeledger/agent.json root:al-agent 0640: " + (RELEASE.names ? "name " + config.name + ", " : "") + "listen " + config.listen.host + ":" + config.listen.port +
          ", HTTPS " + config.tls.mode + (config.tls.hostnames.length ? " for " + config.tls.hostnames.concat(config.tls.addresses).join(", ") : "") +
          ", claim hash only (never the code), approvals " + (config.thresholds === "two" ? "two for update, rollback, build.raise and config.change" : "one") +
          (config.windows ? ", action windows " + config.windows.windows.map(function (w) { return w.days.join(" ") + " " + w.hours; }).join("; ") + " " + config.windows.timezone : ", no action windows") + ".");
        if (RELEASE.changes) files.push("/etc/activeledger/config-policy.json root:root 0644: who may approve a config change, checked again on this host; no approver is pinned yet.");
      }
      if (updater) {
        files.push("/etc/activeledger/update.json root:node group 0640: switched off (enabled false), catalog " + config.updates.catalogUrl +
          ", " + config.updates.signers.length + " pinned release key(s), threshold " + config.updates.threshold +
          ", approvals " + t.updater.update + " for update and " + t.updater.rollback + " for rollback" +
          (config.updates.firstInstall ? ", first install of the engine allowed" : "") + ".");
        files.push("/etc/activeledger/updater.npmrc root:root 0644: registry=https://registry.npmjs.org/");
        if (config.profile) {
          files.push("/etc/activeledger/profile.json root:root 0644: downloaded from " + config.profile.url + ", kept only when its sha256 is " + config.profile.sha256 +
            "; " + config.profile.signers.length + " pinned profile key(s), threshold " + config.profile.threshold + ".");
        }
      }
      files.push("A file that already exists is replaced only when it differs; the old one is kept as <file>.bak-<time>.");
      add("Files", files);
      var units = [];
      if (agent) {
        units.push(config.listen.port < 1024
          ? "activeagent.socket (listens on " + config.listen.host + ":" + config.listen.port + ") and activeagent.service as al-agent, enabled and started."
          : "activeagent.service as al-agent, enabled and started.");
      }
      if (updater) units.push("activeupdate.service as " + config.nodeUser + ": installed but not enabled. It needs an approver pinned after the claim; the next steps say how.");
      add("systemd units", units);
      var next = [];
      if (agent) {
        next.push(config.tls.mode === "off"
          ? "Claim at http://localhost:" + config.listen.port + "/ with the claim code: on the host itself, or from another machine after opening an SSH tunnel (ssh -L " + config.listen.port + ":" + (config.listen.host === "::1" ? "[::1]" : config.listen.host) + ":" + config.listen.port + " <host>)."
          : "Claim at https://" + config.tls.hostnames[0] + ":" + config.listen.port + "/ with the claim code. " + config.tls.hostnames[0] + (isLoopback(config.listen.host)
            ? " must lead to the proxy on this host: the agent itself answers only on " + config.listen.host + "."
            : " must lead to " + config.listen.host + " on your devices."));
        if (!isLoopback(config.listen.host)) next.push(openPort(config.listen.port));
        if (!RELEASE.names && lateAddress(config)) next.push("The service of installer " + v + " can stay stopped after a restart of the host, when it starts before " + config.listen.host + " is there. Add the few lines from the guide once: " + LATE_ADDRESS_GUIDE);
        if (config.tls.mode === "local-ca") next.push("Trust the agent's CA on each device after comparing its fingerprint with tls-info on the host.");
      }
      if (setup && setup.waiting) next.push("Add the public key of each other node with activeledger config apply --local. The node does not start until every one is in.");
      if (setup) next.push("Start the node.");
      if (agent && RELEASE.changes) next.push("To change neighbours and settings from the dashboard, pin who may approve in config-policy.json and give those owners the config role.");
      if (!setup || !setup.dashboard) next.push("Set \"dashboard\": {\"enabled\": true, \"agentShare\": \"" + VARLIB + "/agent-share\"} in the node's config.json yourself.");
      add("Next steps", next);
      add("It will not", [
        setup ? "Write the node's config.json itself (the node's own command does, as its user), or touch its key or its data." : "Edit the node's config.json, its key or its data.",
        "Start, stop or restart the node.",
        "Open a firewall port, or send anything anywhere except the downloads above.",
        "Enable the updater.",
      ]);
      add("Undo", ["sh activeledger-dashboard-install.sh --uninstall removes only what this installer created, as listed in its manifest; it keeps the audit log, passkeys and the node folder."]);
    }
    return out;
  }

  /** The answers so far in a few lines, before they are complete: [[what, text]] */
  function overview(a) {
    var rows = [["Node", (a.name.trim() || "No name yet") + ", in " + a.nodeDir]];
    if (RELEASE.setup && a.nodeSetup === "new") {
      var other = nodeLines(a.otherNodes).nodes, percent = intIn(a.consensus, 51, 100);
      var n = other ? other.length + 1 : 0;
      rows.push(["Network", (a.purpose === "test" ? "Test" : "Production") + (n ? ", " + (n === 1 ? "this node alone" : n + " nodes") : "") +
        (n > 1 && percent ? ", " + votesNeeded(n, percent) + " must agree" : "")]);
    }
    rows.push(["Installs", { agent: "The dashboard agent", updater: "The updater", both: "The dashboard agent and the updater" }[a.components]]);
    var host = list(a.hostnames)[0], listen = listenAddress(a);
    rows.push(["Opened at", a.reach === "local"
      ? "http://localhost:" + a.port + "/ on the host, or through an SSH tunnel"
      : (host ? "https://" + host + ":" + a.port + "/" : "No host name yet") + (listen ? ", listening on " + listen : "")]);
    rows.push(["Approvals", (a.thresholds === "two" ? "Two owners" : "One owner") + ", " +
      { none: "any time", weekdays: "Mon-Fri 09-17", midweek: "Tue-Thu 09-16" }[a.windowPreset] + (a.windowPreset === "none" ? "" : " " + a.timezone)]);
    rows.push(["Command", "Valid for " + { "1h": "1 hour", "24h": "24 hours", "7d": "7 days" }[a.expiry] + (a.expectHost ? ", only on " + a.expectHost : "") + (a.dryRun ? ", dry run" : "")]);
    return rows;
  }

  /**
   * Everything the page shows, from the answers.
   * opts: { now: ms, claimHash }. Returns { errors } or { config, command, b64, sha256, url, expires, summary }.
   */
  function plan(answers, opts) {
    var built = buildConfig(answers, opts);
    if (built.errors) return { errors: built.errors };
    var cmd = buildCommand(built.config, !!answers.dryRun);
    return {
      config: built.config,
      command: cmd.command,
      b64: cmd.b64,
      sha256: cmd.sha256,
      url: cmd.url,
      expires: built.config.expires,
      summary: summary(built.config, !!answers.dryRun),
    };
  }

  return {
    RELEASE: RELEASE,
    WINDOW_PRESETS: WINDOW_PRESETS,
    THRESHOLDS: THRESHOLDS,
    utf8: utf8,
    hex: hex,
    base64: base64,
    base64Decode: base64Decode,
    sha256Hex: sha256Hex,
    canonicalJson: canonicalJson,
    claimSecret: claimSecret,
    claimHash: claimHash,
    shQuote: shQuote,
    psQuote: psQuote,
    isHostname: isHostname,
    parseIPv4: parseIPv4,
    parseIPv6: parseIPv6,
    isIP: isIP,
    isListenHost: isListenHost,
    isUnixPath: isUnixPath,
    isWindowsPath: isWindowsPath,
    isUser: isUser,
    isLabel: isLabel,
    isHttpsUrl: isHttpsUrl,
    isSha256: isSha256,
    isSignerId: isSignerId,
    isSignerKey: isSignerKey,
    isTimezone: isTimezone,
    pemKeys: pemKeys,
    nodeLines: nodeLines,
    votesNeeded: votesNeeded,
    expiryFor: expiryFor,
    expiryOk: expiryOk,
    defaults: defaults,
    buildConfig: buildConfig,
    encodeConfig: encodeConfig,
    installerUrl: installerUrl,
    buildCommand: buildCommand,
    listenAddress: listenAddress,
    listenNeeded: listenNeeded,
    loopbackWarning: loopbackWarning,
    listenNote: listenNote,
    openPort: openPort,
    summary: summary,
    overview: overview,
    plan: plan,
  };
});
