#!/usr/bin/env node
/**
 * 给 pkg 产出的 exe 写入 Windows 图标与版本信息。
 * 用法：node tools/pack/apply-icon.mjs <exe 路径> <ico 路径>
 */
import fs from 'node:fs';
import { NtExecutable, NtExecutableResource, Data, Resource } from 'resedit';

const [, , exePath, iconPath] = process.argv;
if (!exePath || !iconPath) {
  console.error('用法：node apply-icon.mjs <exe> <ico>');
  process.exit(2);
}

const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const _v = String(pkg.version || '1.1.0').split('.').map((n) => Number(n) || 0);
const VERSION = [_v[0] || 1, _v[1] || 0, _v[2] || 0, _v[3] || 0];
const VERSION_STR = VERSION.join('.');
const STRINGS = {
  ProductName: '工作台',
  FileDescription: `工作台 v${_v[0]}.${_v[1]} · 多人实时协作工作台`,
  CompanyName: 'Workbench',
  LegalCopyright: 'Copyright © 2026 Workbench',
  OriginalFilename: '工作台.exe',
  InternalName: 'workbench',
  FileVersion: VERSION_STR,
  ProductVersion: VERSION_STR,
};

const data = fs.readFileSync(exePath);
const exe = NtExecutable.from(data, { ignoreCert: true });
const res = NtExecutableResource.from(exe);

/* ---- 图标 ---- */
const iconFile = Data.IconFile.from(fs.readFileSync(iconPath));
const groups = Resource.IconGroupEntry.fromEntries(res.entries);
const groupID = groups.length ? groups[0].id : 101;
const lang = groups.length ? groups[0].lang : 1033;
Resource.IconGroupEntry.replaceIconsForResource(
  res.entries,
  groupID,
  lang,
  iconFile.icons.map((it) => it.data),
);
console.log(`    图标已写入（group=${groupID}, lang=${lang}, ${iconFile.icons.length} 种尺寸）`);

/* ---- 版本信息 ---- */
const vis = Resource.VersionInfo.fromEntries(res.entries);
let vi;
if (vis.length) {
  vi = vis[0];
} else {
  vi = Resource.VersionInfo.create({
    lang: 1033,
    fixedInfo: {},
    strings: [{ lang: 1033, codepage: 1200, values: {} }],
  });
}
vi.setFileVersion(VERSION[0], VERSION[1], VERSION[2], VERSION[3]);
vi.setProductVersion(VERSION[0], VERSION[1], VERSION[2], VERSION[3]);
vi.setStringValues({ lang: 1033, codepage: 1200 }, STRINGS);
vi.outputToResourceEntries(res.entries);

res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
console.log(`    版本信息已写入：工作台 ${VERSION_STR}`);