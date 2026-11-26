/**
 * Parser for Xshell (NetSarang) session files.
 *
 * An `.xsh` file is an INI document holding exactly one session. Connection
 * settings live under `[CONNECTION]` (Xshell 5+) or `[Host]` (older files);
 * proxy settings live under `[PROXY]` or as `Proxy*` keys inside the
 * connection section. Values are stored unencrypted except for the password,
 * which uses a NetSarang-specific cipher and is therefore never imported.
 */

export type XshellProtocolKind = "ssh" | "telnet" | "unsupported";

export interface XshellProxySettings {
  hostname: string;
  port?: number;
  username?: string;
}

export interface XshellSession {
  hostname?: string;
  port?: number;
  username?: string;
  protocol?: XshellProtocolKind;
  description?: string;
  name?: string;
  proxy?: XshellProxySettings;
}

type IniSection = Map<string, string>;

const CONNECTION_SECTION_NAMES = ["connection", "host", "session"];
const PROXY_SECTION_NAMES = ["proxy"];

const readIniValue = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

/** Parse an INI document into lowercase sections with lowercase keys. */
export const parseXshellIni = (text: string): Map<string, IniSection> => {
  const sections = new Map<string, IniSection>();
  let current: IniSection | undefined;

  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(";") || line.startsWith("#")) continue;

    const sectionMatch = line.match(/^\[([^\]]*)\]$/);
    if (sectionMatch) {
      const name = sectionMatch[1].trim().toLowerCase();
      current = sections.get(name) ?? new Map<string, string>();
      sections.set(name, current);
      continue;
    }

    if (!current) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    if (!key) continue;
    const value = readIniValue(line.slice(separator + 1));
    const existing = current.get(key);
    // Keep the first value, but let a later non-empty one replace an empty one.
    if (existing === undefined || (!existing && value)) current.set(key, value);
  }

  return sections;
};

const findSection = (
  sections: Map<string, IniSection>,
  names: string[],
): IniSection | undefined => {
  for (const name of names) {
    const section = sections.get(name);
    if (section) return section;
  }
  return undefined;
};

export const readXshellPort = (raw: string | undefined): number | undefined => {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : undefined;
};

export const readXshellProtocol = (
  raw: string | undefined,
): XshellProtocolKind | undefined => {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "ssh" || value === "ssh1" || value === "ssh2" || value === "sftp") {
    return "ssh";
  }
  if (value === "telnet") return "telnet";
  return "unsupported";
};

const readProxy = (
  connection: IniSection | undefined,
  proxy: IniSection | undefined,
): XshellProxySettings | undefined => {
  const hostname = (
    proxy?.get("host")
    ?? connection?.get("proxyhost")
    ?? connection?.get("proxyhostname")
  )?.trim();
  if (!hostname) return undefined;
  return {
    hostname,
    port: readXshellPort(
      proxy?.get("port") ?? connection?.get("proxyport"),
    ),
    username: (
      proxy?.get("username")
      ?? proxy?.get("user")
      ?? connection?.get("proxyusername")
    )?.trim() || undefined,
  };
};

/**
 * Parse a single `.xsh` session. Returns `null` when the document holds no
 * recognizable Xshell session.
 */
export const parseXshellSession = (text: string): XshellSession | null => {
  const sections = parseXshellIni(text);
  const connection = findSection(sections, CONNECTION_SECTION_NAMES);
  if (!connection) return null;

  const hostname = connection.get("host")?.trim() || undefined;
  const proxy = readProxy(connection, findSection(sections, PROXY_SECTION_NAMES));
  const session: XshellSession = {
    hostname,
    port: readXshellPort(connection.get("port")),
    username: connection.get("username")?.trim() || undefined,
    protocol: readXshellProtocol(connection.get("protocol")),
    description: connection.get("description")?.trim() || undefined,
    name: (
      connection.get("name")
      ?? sections.get("session")?.get("name")
    )?.trim() || undefined,
    ...(proxy ? { proxy } : {}),
  };

  if (!session.hostname && !session.proxy && !session.protocol) return null;
  return session;
};

/** Render proxy settings as a `user@host:port` jump-host spec. */
export const formatXshellProxySpec = (proxy: XshellProxySettings): string => {
  const host = proxy.port ? `${proxy.hostname}:${proxy.port}` : proxy.hostname;
  return proxy.username ? `${proxy.username}@${host}` : host;
};
