import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));

export const fixturePath = (name) => path.join(dir, 'fixtures', name);
export const readFixture = (name) => fs.readFileSync(fixturePath(name), 'utf8');
export const readJsonFixture = (name) => JSON.parse(readFixture(name));
