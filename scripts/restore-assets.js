/**
 * 把仓库里以 base64 文本保存的二进制资源还原为本地文件。
 * GitHub MCP 只能上传文本文件，图标与预览图因此以 .base64 形式入库；
 * npm install 时通过 postinstall 自动还原，克隆后即可直接 npm start。
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const assets = [
  ['build/icon.ico.base64', 'build/icon.ico'],
  ['build/icon.png.base64', 'build/icon.png'],
  ['preview.png.base64', 'preview.png']
];

let restored = 0;
for (const [src, dest] of assets) {
  const from = path.join(root, src);
  const to = path.join(root, dest);
  try {
    if (!fs.existsSync(from)) continue;
    const data = fs.readFileSync(from, 'utf8').replace(/\s+/g, '');
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, Buffer.from(data, 'base64'));
    restored++;
  } catch (e) {
    console.warn('restore-assets: skip ' + dest + ' (' + e.message + ')');
  }
}
if (restored) console.log('restore-assets: restored ' + restored + ' binary file(s)');
