// npm `prepublishOnly`: stop a publish whose version is not the same everywhere. A hand edit of
// package.json changes neither the README line nor the lockfile: 1.6.0 left both behind in the
// repository, and the README published with 1.6.1 says 1.6.0.
//   node scripts/check-release.mjs          report and exit 1
//   node scripts/check-release.mjs --fix    update README.md and package-lock.json first
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const args=process.argv.slice(2);
const own=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const root=path.resolve(args.find(item=>!item.startsWith('--'))??own);
const read=file=>readFileSync(path.join(root,file),'utf8');
const {version}=JSON.parse(read('package.json'));
const lock=()=>JSON.parse(read('package-lock.json'));
const lockVersions=value=>[value.version,value.packages?.['']?.version];
if(args.includes('--fix')){
  execFileSync(process.execPath,[path.join(own,'scripts/sync-readme-version.mjs'),root],{stdio:'inherit'});
  const value=lock();
  if(lockVersions(value).some(item=>item!==version)){
    value.version=version;
    if(value.packages?.[''])value.packages[''].version=version;
    writeFileSync(path.join(root,'package-lock.json'),`${JSON.stringify(value,null,2)}\n`);
    process.stdout.write(`package-lock.json set to ${version}.\n`);
  }
}
const problems=[];
const readme=read('README.md').match(/declares package version `([^`]+)`/)?.[1];
if(readme!==version)problems.push(`README.md says ${readme??'no version'}`);
const wrong=lockVersions(lock()).find(item=>item!==version);
if(wrong)problems.push(`package-lock.json says ${wrong}`);
const fixable=problems.length>0;
// A pre-release needs no changelog heading. Without one for a release, its notes are not merged yet.
const heading=new RegExp(`^## \\[?${version.replace(/[.+]/g,'\\$&')}\\]?(?:\\s|$)`,'m');
if(!version.includes('-')&&!heading.test(read('CHANGELOG.md')))problems.push(`CHANGELOG.md has no "## ${version}" heading: is the release branch merged?`);
if(problems.length){
  process.stderr.write(`Not ready to publish ${version}:\n${problems.map(item=>`  - ${item}`).join('\n')}\n${fixable?'Run `npm run release:fix`, commit the result, then publish again.\n':''}`);
  process.exit(1);
}
process.stdout.write(`Version ${version} matches in package.json, package-lock.json, README.md and CHANGELOG.md.\n`);
