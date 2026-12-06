import net from "net";

function isPrivateOrReservedIpv4Octets(a: number, b: number, c = 0): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseCanonicalIpv6Hextets(canonical: string): number[] | null {
  const halves = canonical.split("::");
  if (halves.length > 2) return null;
  const leftParts = halves[0] ? halves[0].split(":") : [];
  const rightParts = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const parseGroup = (g: string): number => {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return -1;
    return Number.parseInt(g, 16);
  };
  const leftNums = leftParts.map(parseGroup);
  const rightNums = rightParts.map(parseGroup);
  if (leftNums.some((n) => n < 0) || rightNums.some((n) => n < 0)) return null;

  if (halves.length === 2) {
    const missing = 8 - (leftNums.length + rightNums.length);
    if (missing < 1) return null;
    return [...leftNums, ...new Array<number>(missing).fill(0), ...rightNums];
  }
  if (leftNums.length !== 8) return null;
  return leftNums;
}

/**
 * Shared SSRF / intranet / wildcard-DNS host filter for untrusted or operator-supplied URLs.
 * Normalizes trailing FQDN dots (`localhost.`) and IPv6 Zone IDs (`%25eth0`), and blocks
 * single-label intranet hosts, RFC1918/loopback/link-local/CGNAT/TEST-NET IPv4/IPv6,
 * internal suffixes (`.internal`, `.corp`, `.lan`, `.svc`, `.cluster.local`), and wildcard
 * loopback/rebinding DNS services (`nip.io`, `sslip.io`, `xip.io`, `lvh.me`, `localtest.me`).
 */
export function isBlockedPrivateOrInternalHost(
  rawHost: string,
  options?: { blockAllIpv6?: boolean },
): boolean {
  let host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%(?:25)?[^/]+$/, "")
    .replace(/\.+$/, "");

  if (!host || host.includes("..")) return true;
  if (!host.includes(".") && !host.includes(":")) return true;

  if (
    host === "localhost" ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host === "metadata.azure.com" ||
    host.endsWith(".metadata.azure.com") ||
    host === "instance-data" ||
    host === "kubernetes.default" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".internal") ||
    host.endsWith(".intranet") ||
    host.endsWith(".corp") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".private") ||
    host.endsWith(".svc") ||
    host.endsWith(".cluster.local") ||
    host.endsWith(".compute.internal") ||
    host.endsWith(".ec2.internal") ||
    host.endsWith(".internal.cloudapp.net") ||
    host === "lvh.me" ||
    host.endsWith(".lvh.me") ||
    host === "localtest.me" ||
    host.endsWith(".localtest.me") ||
    host === "local.gd" ||
    host.endsWith(".local.gd") ||
    host === "localhost.direct" ||
    host.endsWith(".localhost.direct") ||
    host === "vcap.me" ||
    host.endsWith(".vcap.me") ||
    host === "nip.io" ||
    host.endsWith(".nip.io") ||
    host === "sslip.io" ||
    host.endsWith(".sslip.io") ||
    host === "xip.io" ||
    host.endsWith(".xip.io") ||
    host === "traefik.me" ||
    host.endsWith(".traefik.me") ||
    host === "localho.st" ||
    host.endsWith(".localho.st") ||
    host === "lacolhost.com" ||
    host.endsWith(".lacolhost.com") ||
    host === "rbndr.us" ||
    host.endsWith(".rbndr.us") ||
    host === "1u.ms" ||
    host.endsWith(".1u.ms") ||
    host.endsWith(".onion") ||
    host.endsWith(".alt") ||
    host.endsWith(".invalid") ||
    host.endsWith(".in-addr.arpa") ||
    host.endsWith(".ip6.arpa")
  ) {
    return true;
  }

  // Block shorthand/hex/octal numeric hostnames (single or dotted)
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/i.test(host)) {
    if (!net.isIPv4(host)) return true;
    const parts = host.split(".").map((x) => Number(x));
    return isPrivateOrReservedIpv4Octets(parts[0], parts[1], parts[2]);
  }

  if (/^[0-9.]+$/.test(host)) {
    if (!net.isIPv4(host)) return true;
    const parts = host.split(".").map((x) => Number(x));
    return isPrivateOrReservedIpv4Octets(parts[0], parts[1], parts[2]);
  }

  if (host.includes(":") || net.isIPv6(host)) {
    if (options?.blockAllIpv6) return true;
    try {
      // Canonicalize any compressed/mixed-case/dotted-IPv4 IPv6 representation (e.g. 0::1, 0::ffff:127.0.0.1)
      // to strict RFC 5952 form via the WHATWG URL parser; fail closed on malformed colon strings.
      const canonical = new URL(`http://[${host}]/`).hostname
        .replace(/^\[|\]$/g, "")
        .toLowerCase();
      if (!canonical) return true;
      host = canonical;
    } catch {
      return true;
    }
    const h = parseCanonicalIpv6Hextets(host);
    if (!h) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
    const isEmbeddedIpv4Blocked = (hi: number, lo: number): boolean =>
      isPrivateOrReservedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);

    // Unspecified (::/128), Loopback (::1/128), and single-hextet ::xxxx
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0) {
      return true;
    }
    // Deprecated IPv4-compatible (::/96 -> 0:0:0:0:0:0:w.x.y.z)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return isEmbeddedIpv4Blocked(h6, h7);
    }
    // IPv4-mapped (::ffff:0:0/96) & SIIT IPv4-translated (::ffff:0:0:0/96)
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      ((h4 === 0 && h5 === 0xffff) || (h4 === 0xffff && h5 === 0))
    ) {
      return isEmbeddedIpv4Blocked(h6, h7);
    }
    // NAT64 Well-Known (64:ff9b::/96) & Local-Use (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b) return true;
    // Discard-Only (100::/64)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // IETF Special-Purpose 2001::/16 Sub-TLA (Teredo 2001:0::/32, Benchmarking 2001:2::/48, ORCHID/v2 2001:10::/28 & 2001:20::/28, Documentation 2001:db8::/32)
    if (
      h0 === 0x2001 &&
      (h1 === 0x0000 ||
        h1 === 0x0002 ||
        (h1 >= 0x0010 && h1 <= 0x002f) ||
        h1 === 0x0db8)
    ) {
      return true;
    }
    // 6to4 (2002::/16) — immune to RFC 5952 :: zero-compression (e.g. 2002:7f00::1, 2002:a9fe::1, 2002::1)
    if (h0 === 0x2002) {
      return isEmbeddedIpv4Blocked(h1, h2);
    }
    // RFC 9637 Documentation (3fff::/20 -> 3fff:0000:: through 3fff:0fff:ffff:...) & RFC 9602 SRv6 (5f00::/16)
    if ((h0 === 0x3fff && (h1 & 0xf000) === 0x0000) || h0 === 0x5f00) {
      return true;
    }
    // ULA (fc00::/7), Link-Local (fe80::/10), Site-Local (fec0::/10), Multicast (ff00::/8)
    if (
      (h0 & 0xfe00) === 0xfc00 ||
      (h0 & 0xffc0) === 0xfe80 ||
      (h0 & 0xffc0) === 0xfec0 ||
      (h0 & 0xff00) === 0xff00
    ) {
      return true;
    }
    // RFC 5214 ISATAP interface identifier (*:0000:5efe:w.x.y.z or *:0200:5efe:w.x.y.z, immune to 5efe:: zero tail)
    if ((h4 === 0x0000 || h4 === 0x0200) && h5 === 0x5efe) {
      return isEmbeddedIpv4Blocked(h6, h7);
    }
  }

  return false;
}

/**
 * Strict URL validation guard for operator-supplied widget icon URLs.
 * Blocks protocol-relative (//evil), backslash-smuggled (/\evil), credentialed,
 * control-character, empty-hostname, private/loopback/intranet/rebinding hosts,
 * and dangerous URI schemes (javascript:, data:).
 */
export function isValidWidgetIconUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (/[\s<>"'`\\\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (trimmed.startsWith("//")) return false;

  if (trimmed.startsWith("/")) {
    try {
      const resolved = new URL(trimmed, "https://relative.tokki.local");
      return resolved.origin === "https://relative.tokki.local";
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      !isBlockedPrivateOrInternalHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Strict CSS length validation guard for operator-supplied widget launcher bubble sizes.
 * Permits safe numeric CSS lengths within bounded launcher dimensions:
 *   - px or unitless: 24..160 (e.g. "48px", "64")
 *   - rem or em: 1.5..10 (e.g. "3.5rem", "4em")
 * Blocks CSS property injection (;), url(...), </style> breakouts, 0px invisible
 * launchers, and viewport/oversized clickjacking overlays (100vw, 100vh, %, 99999px).
 */
export function isValidWidgetBubbleSize(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return false;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(px|rem|em)?$/i);
  if (!match) return false;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return false;
  const unit = (match[2] ?? "px").toLowerCase();
  if (unit === "rem" || unit === "em") {
    return num >= 1.5 && num <= 10;
  }
  return num >= 24 && num <= 160;
}

/**
 * Normalizes lone UTF-16 surrogates (U+D800..U+DFFF) to U+FFFD so JSON payloads
 * sent to PostgreSQL PostgREST (`22P05`), Upstash Redis, or upstream LLMs never fail.
 */
export function toWellFormedUtf16(raw: string): string {
  const fn = (raw as unknown as { toWellFormed?: () => string }).toWellFormed;
  if (typeof fn === "function") {
    return fn.call(raw);
  }
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw.slice(i, i + 2);
        i++;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += raw[i];
    }
  }
  return out;
}

/**
 * Truncates a string to at most `maxUnits` UTF-16 code units without splitting
 * an astral surrogate pair (e.g. emojis) across the cut boundary.
 */
export function sliceWellFormedUtf16(raw: string, maxUnits: number): string {
  const safeMax = Number.isFinite(maxUnits) ? Math.max(0, Math.floor(maxUnits)) : 0;
  if (safeMax === 0 || !raw) return "";
  const clean = toWellFormedUtf16(raw);
  if (clean.length <= safeMax) return clean;
  const sliced = clean.slice(0, safeMax);
  const last = sliced.charCodeAt(sliced.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
}

/**
 * Scrubs upstream API keys, Bearer tokens, JWTs, Supabase service keys, Pushbullet tokens,
 * and credentialed DSNs (HTTP/SMTP/Postgres/Redis) from diagnostic or log strings.
 */
export function redactSecrets(raw: unknown, maxChars = 300): string {
  const str = toWellFormedUtf16(typeof raw === "string" ? raw : String(raw ?? ""));
  const redacted = str
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\bgsk_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\bfw_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, "[REDACTED]")
    .replace(/\bGOCSPX-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9._-]{10,}/g, "[REDACTED]")
    .replace(/\bo\.[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\bsb_secret_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\bsbp_[A-Za-z0-9]{20,}\b/g, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      "[REDACTED]",
    )
    .replace(
      /(\b(?:x-api-key|apikey|access-token)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(\b(?:https?|smtps?|postgres(?:ql)?|rediss?):\/\/[^/\s:@]+:)[^@\s/]+(@)/gi,
      "$1[REDACTED]$2",
    )
    .replace(
      /([?&](?:key|api_key|apikey|access_token|refresh_token|client_secret|token|secret|password)=)[^&\s"']+/gi,
      "$1[REDACTED]",
    )
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .trim();
  return redacted.length > maxChars
    ? `${sliceWellFormedUtf16(redacted, maxChars)}...`
    : redacted;
}
