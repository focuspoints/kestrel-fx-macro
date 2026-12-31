import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Offline Node 22 sandbox entrypoint for predicted-forex-week-01.
// Copies PREDICTED.json from MAKEFUN_BOT_DIR (/bot) to MAKEFUN_OUTPUT_DIR (/output).
const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
const source = join(botDir, 'PREDICTED.json');
const destination = join(outputDir, 'PREDICTED.json');

try {
  copyFileSync(source, destination);
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`Failed to copy ${source} to ${destination}: ${detail}`);
  process.exit(1);
}
