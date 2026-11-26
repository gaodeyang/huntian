import type { VaultImportFormat } from "../../domain/vaultImport";
import { readTextFile } from "../../lib/readTextFile";

export type VaultImportFileEncoding = "auto" | "utf-8" | "gb18030";

/**
 * Xshell writes session files as UTF-16 LE, occasionally without a BOM
 * (`readTextFile` only detects BOM-prefixed UTF-16). A high proportion of
 * zero high-bytes in the leading window is a reliable marker for ASCII-ish
 * UTF-16 LE text.
 */
const looksLikeUtf16LeWithoutBom = (bytes: Uint8Array): boolean => {
  if (bytes.length < 4) return false;
  if (
    (bytes[0] === 0xff && bytes[1] === 0xfe)
    || (bytes[0] === 0xfe && bytes[1] === 0xff)
    || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
  ) return false;
  const sample = Math.min(bytes.length, 128);
  let zeroHighBytes = 0;
  for (let i = 1; i < sample; i += 2) {
    if (bytes[i] === 0) zeroHighBytes++;
  }
  return zeroHighBytes >= Math.floor(sample / 4);
};

const readXshellSessionFile = async (file: File): Promise<string> => {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (looksLikeUtf16LeWithoutBom(bytes)) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  return readTextFile(file);
};

export const readVaultImportFile = (
  format: VaultImportFormat,
  file: File,
  encoding: VaultImportFileEncoding = "auto",
): Promise<string> => {
  if (format === "mobaxterm" || format === "csv") {
    if (encoding !== "auto") return readTextFile(file, { encoding });
    return readTextFile(file, { fallbackEncoding: "gb18030" });
  }
  if (format === "xshell") return readXshellSessionFile(file);
  return readTextFile(file);
};
