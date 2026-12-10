// Run from anywhere with the repository's sharp dependency installed.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const sizes = [16, 20, 24, 32, 48, 256];
const variants = [
  ['Agent', 'Application', null],
  ['Connected', 'Connected', '#38d67a'],
  ['Reconnecting', 'Reconnecting', '#ffcf42'],
  ['Disconnected', 'Disconnected / error', '#ff625b'],
];

function ico(images) {
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2); // ICO, followed by one directory entry per PNG.
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, index) => {
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = size % 256;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(images[index].length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  });
  return Buffer.concat([header, ...images]);
}

async function build() {
  const master = fs.readFileSync(path.join(__dirname, 'Agent.svg'), 'utf8');
  const layers = [];
  let labels = '';
  const backgrounds = ['#f2f2f2', '#202020'];
  for (const [row, [file, label, color]] of variants.entries()) {
    const svg = color ? master.replace('display="none"', 'display="inline"').replace('#38d67a', color) : master;
    const images = await Promise.all(sizes.map(size => sharp(Buffer.from(svg))
      .resize(size, size).png().toBuffer()));
    fs.writeFileSync(path.join(__dirname, file + '.ico'), ico(images));
    for (const col of backgrounds.keys()) {
      const x = col * 340;
      const y = 68 + row * 68;
      const ink = col ? '#ffffff' : '#171717';
      labels += `<text x="${x+14}" y="${y+5}" fill="${ink}" font-size="13">${label}</text>`;
      for (const [i, left] of [153, 185, 220, 256, 301].entries()) {
        const size = sizes[i];
        if (row === 0) labels += `<text x="${x+left}" y="26" fill="${ink}" text-anchor="middle" font-size="12">${size}</text>`;
        layers.push({input: images[i], left: x+left-size/2, top: y-size/2});
      }
      if (row === 0) labels += `<text x="${x+14}" y="26" fill="${ink}" font-size="13">${col ? 'Dark' : 'Light'} taskbar</text>`;
    }
  }
  const sheet = `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="308"><rect width="340" height="308" fill="${backgrounds[0]}"/><rect x="340" width="340" height="308" fill="${backgrounds[1]}"/><g font-family="Segoe UI, sans-serif">${labels}</g></svg>`;
  await sharp(Buffer.from(sheet)).composite(layers).png().toFile(path.join(__dirname, 'preview.png'));
}
build().catch(error => { console.error(error); process.exitCode = 1; });
