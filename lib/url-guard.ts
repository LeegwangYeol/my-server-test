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
    if (
      host === "::" ||
      host === "::1" ||
      /^::0*[0-9a-f]{1,4}$/.test(host) ||
      /^(?:0+:){7}[0-9a-f]{1,4}$/.test(host) ||
      /^fe[89ab][0-9a-f]:/.test(host) ||
      /^fe[cdef][0-9a-f]:/.test(host) ||
      /^ff[0-9a-f]{2}:/.test(host) ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      /^0*64:ff9b:/i.test(host) ||
      host.startsWith("100::") ||
      host.startsWith("2001::") ||
      /^2001:0+:/i.test(host) ||
      /^2001:0*1[0-9a-f]:/i.test(host) ||
      /^2001:0*2:/i.test(host) ||
      /^2001:0*2[0-9a-f]:/i.test(host) ||
      /^2001:0*db8(?::|$)/i.test(host) ||
      /^3fff:(?::|0*[0-9a-f]{1,3}(?::|$))/i.test(host) ||
      /^5f00(?::|$)/i.test(host)
    ) {
      return true;
    }
    const sixToFour = host.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/);
    if (sixToFour) {
      const hi = parseInt(sixToFour[1], 16);
      const lo = parseInt(sixToFour[2], 16);
      return isPrivateOrReservedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
    }
    const mappedDotted = host.match(
      /^(?:::(?:ffff:(?:0+:)?)?|(?:0+:){4,5}ffff:(?:0+:)?|(?:0+:){5,6})(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
    );
    if (mappedDotted) {
      return isPrivateOrReservedIpv4Octets(
        Number(mappedDotted[1]),
        Number(mappedDotted[2]),
        Number(mappedDotted[3]),
      );
    }
    const mappedHex = host.match(
      /^(?:::(?:ffff:(?:0+:)?)?|(?:0+:){4,5}ffff:(?:0+:)?|(?:0+:){5,6})([0-9a-f]{1,4}):([0-9a-f]{1,4})$/,
    );
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateOrReservedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
    }
    // RFC 5214 ISATAP interface identifier (*:0:5efe:w.x.y.z or *:200:5efe:w.x.y.z)
    const isatapHex = host.match(
      /(?:::(?:0?200:)?|:(?:0+|0?200):)5efe:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/,
    );
    if (isatapHex) {
      const hi = parseInt(isatapHex[1], 16);
      const lo = parseInt(isatapHex[2], 16);
      return isPrivateOrReservedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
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
