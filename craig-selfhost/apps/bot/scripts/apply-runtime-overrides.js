const fs = require('fs');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');
const sourceRoot = path.join(appRoot, 'runtime-overrides');
const distRoot = path.join(appRoot, 'dist');

function copyTree(source, target) {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const src = path.join(source, entry.name);
    const dst = path.join(target, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      copyTree(src, dst);
    } else {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      console.log(`override: ${path.relative(appRoot, dst)}`);
    }
  }
}

copyTree(sourceRoot, distRoot);
