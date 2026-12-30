// Past versions of this repository that the real tasks start from, are checked with and are compared to.
// They live in one file, snapshots.json.br, so the benchmark needs no git history and works in a ZIP download.
//
// The file is brotli-compressed JSON: { snapshots: { NAME: { path: sha256 } }, blobs: { sha256: text } }.
// Equal files are stored once. A NAME is TASK/PART, where PART is one of:
//   start      the files the helper starts with
//   hidden     the tests it never sees
//   reference  the source files of the real change (also the good code of the review tasks made from it)
//   change     the commit under review
// Several tasks can share a snapshot. To look inside or change it, use snapshot-tool.mjs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";

const STORE = new URL("snapshots.json.br", import.meta.url);
/** Notes that describe or contain the answers, and files that only matter to the user's own setup. */
export const NEVER_IN_SNAPSHOT = [/^docs\/superpowers\//, /^docs\/HANDOFF\.md$/, /^docs\/benchmarks\//, /^scripts\/benchmark\//,
  /^tests\/benchmark-/, /^\.harness\//, /^\.claude\//, /^\.mcp\.json$/, /^AGENTS\.md$/, /^CLAUDE\.md$/];

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Turn { NAME: { path: Buffer } } into the bytes of a store. The order of the input does not matter. */
export function encodeStore(input) {
  const snapshots = {};
  const blobs = {};
  const files = Object.keys(input).sort(byText).flatMap((name) => {
    snapshots[name] = {};
    return Object.keys(input[name]).sort(byText).map((path) => ({ name, path, data: Buffer.from(input[name][path]) }));
  });
  for (const { name, path, data } of files) {
    if (NEVER_IN_SNAPSHOT.some((re) => re.test(path))) throw new Error(`${name}: ${path} must not be in a snapshot`);
    if (!Buffer.from(data.toString("utf8")).equals(data)) throw new Error(`${name}: ${path} is not UTF-8 text`);
    snapshots[name][path] = sha256(data);
  }
  // Versions of one file next to each other compress best.
  for (const { path, name, data } of [...files].sort((a, b) => byText(a.path, b.path))) blobs[snapshots[name][path]] ??= data.toString("utf8");
  const json = Buffer.from(JSON.stringify({ snapshots, blobs }));
  return brotliCompressSync(json, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 22, [constants.BROTLI_PARAM_SIZE_HINT]: json.length } });
}

/** The reverse of encodeStore; a damaged file is an error. */
export function decodeStore(bytes) {
  const { snapshots, blobs } = JSON.parse(brotliDecompressSync(bytes).toString("utf8"));
  const data = new Map(Object.entries(blobs).map(([hash, text]) => [hash, Buffer.from(text)]));
  for (const [hash, content] of data) if (sha256(content) !== hash) throw new Error(`damaged snapshot store: ${hash}`);
  return Object.fromEntries(Object.entries(snapshots).map(([name, paths]) => [name,
    Object.fromEntries(Object.entries(paths).map(([path, hash]) => {
      if (!data.has(hash)) throw new Error(`damaged snapshot store: ${name}: ${path} has no content`);
      return [path, data.get(hash)];
    }))]));
}

let store;
/** Every snapshot, decoded once per process. */
export const allSnapshots = () => (store ??= decodeStore(readFileSync(STORE)));

/** The files of one snapshot, as { path: Buffer }. */
export function snapshotFiles(name) {
  const all = allSnapshots();
  if (!Object.hasOwn(all, name)) throw new Error(`unknown snapshot '${name}'; there are: ${Object.keys(all).join(", ")}`);
  return { ...all[name] };
}

/** The same as text, for code that edits the files. */
export const snapshotTexts = (name) => Object.fromEntries(Object.entries(snapshotFiles(name)).map(([path, data]) => [path, data.toString("utf8")]));
