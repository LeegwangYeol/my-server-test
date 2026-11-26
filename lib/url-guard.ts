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
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%(?:25)?[^/]+$/, "")
    .replace(/\.+$/, "");

  if (!host) return true;
  if (!host.includes(".") && !host.includes(":")) return true;

  if (
    host === "localhost" ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host === "instance-data" ||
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
    host.endsWith(".1u.ms")
  ) {
    return true;
  }

  // Block shorthand/hex/octal numeric hostnames
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;

  if (/^[0-9.]+$/.test(host)) {
    if (!net.isIPv4(host)) return true;
    const parts = host.split(".").map((x) => Number(x));
    return isPrivateOrReservedIpv4Octets(parts[0], parts[1], parts[2]);
  }

  if (host.includes(":") || net.isIPv6(host)) {
    if (options?.blockAllIpv6) return true;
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
      host.startsWith("64:ff9b:") ||
      host.startsWith("100::") ||
      host.startsWith("2001::") ||
      /^2001:0+:/i.test(host) ||
      /^2001:0*2:/i.test(host) ||
      /^2001:0*2[0-9a-f]:/i.test(host) ||
      /^2001:0*db8(?::|$)/i.test(host)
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
      /^(?:::(?:ffff:(?:0+:)?)?|(?:0+:){4,5}ffff:(?:0+:)?)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
    );
    if (mappedDotted) {
      return isPrivateOrReservedIpv4Octets(
        Number(mappedDotted[1]),
        Number(mappedDotted[2]),
        Number(mappedDotted[3]),
      );
    }
    const mappedHex = host.match(
      /^(?:::(?:ffff:(?:0+:)?)?|(?:0+:){4,5}ffff:(?:0+:)?)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/,
    );
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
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
