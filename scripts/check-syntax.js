'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', 'src');
const files = [];

function collect(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(fullPath);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
  }
}

collect(root);
files.sort();

for (const file of files) {
  new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file });
  process.stdout.write(`Syntax OK: ${path.relative(process.cwd(), file)}\n`);
}

process.stdout.write(`Checked ${files.length} JavaScript source file(s).\n`);
