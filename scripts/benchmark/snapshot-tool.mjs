#!/usr/bin/env node
// Looks inside the snapshot store (snapshots.json.br, described in snapshots.mjs) and rebuilds it.
//   node scripts/benchmark/snapshot-tool.mjs list                 every snapshot with its number of files and size
//   node scripts/benchmark/snapshot-tool.mjs list NAME            the files of one snapshot, for example cache-store/start
//   node scripts/benchmark/snapshot-tool.mjs show NAME PATH       print one file
//   node scripts/benchmark/snapshot-tool.mjs extract NAME DIR     write one snapshot into a new or empty directory
//   node scripts/benchmark/snapshot-tool.mjs extract --all DIR    write all of them, as DIR/TASK/PART/...
//   node scripts/benchmark/snapshot-tool.mjs pack DIR [FILE]      build the store from such a directory
// To add or change a snapshot: extract --all, edit the directories, pack. The files in NEVER_IN_SNAPSHOT are left out.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeTree } from "./scratch.mjs";
import { NEVER_IN_SNAPSHOT, allSnapshots, encodeStore, snapshotFiles } from "./snapshots.mjs";

const size = (files) => Object.values(files).reduce((n, data) => n + data.length, 0);

function extract(name, dir) {
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const names = name === "--all" ? Object.keys(allSnapshots()) : [name];
  for (const n of names) writeTree(name === "--all" ? join(dir, n) : dir, snapshotFiles(n));
  console.log(`${names.length} snapshot(s) written to ${dir}`);
}

function readSnapshot(root) {
  const files = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory() || entry.name === ".DS_Store") continue;
    const path = relative(root, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (!entry.isFile()) throw new Error(`${path} is not a regular file`);
    if (NEVER_IN_SNAPSHOT.some((re) => re.test(path))) console.log(`left out: ${path}`);
    else files[path] = readFileSync(join(root, path));
  }
  return files;
}

function pack(dir, file) {
  const folders = (d) => readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const input = Object.fromEntries(folders(dir).flatMap((task) => folders(join(dir, task)).map((part) => [`${task}/${part}`, readSnapshot(join(dir, task, part))])));
  if (!Object.keys(input).length) throw new Error(`no TASK/PART directories in ${dir}`);
  const bytes = encodeStore(input);
  writeFileSync(file, bytes);
  console.log(`${Object.keys(input).length} snapshots, ${bytes.length} bytes written to ${file}`);
}

const [command, a, b] = process.argv.slice(2);
try {
  if (command === "list" && a) for (const [path, data] of Object.entries(snapshotFiles(a))) console.log(`${String(data.length).padStart(8)}  ${path}`);
  else if (command === "list") for (const [name, files] of Object.entries(allSnapshots())) console.log(`${name.padEnd(28)} ${String(Object.keys(files).length).padStart(4)} files ${String(size(files)).padStart(9)} bytes`);
  else if (command === "show" && b) {
    const data = snapshotFiles(a)[b];
    if (!data) throw new Error(`no ${b} in ${a}`);
    process.stdout.write(data);
  } else if (command === "extract" && b) extract(a, b);
  else if (command === "pack" && a) pack(a, b ?? fileURLToPath(new URL("snapshots.json.br", import.meta.url)));
  else throw new Error("usage: snapshot-tool.mjs list [NAME] | show NAME PATH | extract NAME|--all DIR | pack DIR [FILE]");
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
