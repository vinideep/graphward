// Write the Claude Code plugin into the package: `.claude-plugin/plugin.json` and `plugin/skills/`.
// Generated from the same hooks, workflows and version as a normal install, so they cannot drift.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const {pluginFiles}=await import(pathToFileURL(path.join(root,'dist/plugin/files.js')).href);
rmSync(path.join(root,'plugin'),{recursive:true,force:true});
for(const {path:file,content} of await pluginFiles(JSON.parse(readFileSync(path.join(root,'package.json'),'utf8')))){
  const target=path.join(root,file);
  mkdirSync(path.dirname(target),{recursive:true});
  writeFileSync(target,content);
}
