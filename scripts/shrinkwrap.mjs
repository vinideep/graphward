// Claude Code installs a plugin's dependencies only from a lock file inside the package, and npm
// leaves package-lock.json out. `prepack` copies it to npm-shrinkwrap.json and `postpack` removes
// the copy, so a checkout keeps one lock file.
import { copyFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),target=path.join(root,'npm-shrinkwrap.json');
if(process.argv.includes('--remove'))rmSync(target,{force:true});
else copyFileSync(path.join(root,'package-lock.json'),target);
