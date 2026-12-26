#!/usr/bin/env node
/**
 * Merge the coverage of the unit tests (`vitest run --coverage`) and the browser checks (`COVERAGE=1 npm run e2e`)
 * into one report in coverage/report: an HTML report, lcov.info for Codecov and coverage-summary.md for the CI run.
 */
import { existsSync } from 'node:fs';
import MCR from 'monocart-coverage-reports';

const inputDir = ['coverage/unit/raw', 'coverage/browser/raw'];
for (const dir of inputDir) {
  if (!existsSync(dir)) throw new Error(`${dir} is missing: run \`npm run coverage\``);
}
await MCR({
  name: 'Potlatch 4 coverage',
  inputDir,
  outputDir: 'coverage/report',
  reports: ['v8', 'lcovonly', 'markdown-summary', 'console-summary'],
  sourcePath: (path, info) => {
    const file = path.includes('/') || !info?.distFile ? path : info.distFile;
    return file.includes('src/') ? file.slice(file.indexOf('src/')) : file;
  },
  sourceFilter: path => path.includes('src/')
}).generate();
