import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const src = path.join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
const dest = path.join(root, 'public', 'mediapipe', 'wasm');

const files = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];

async function main() {
  try {
    await fs.access(src);
  } catch {
    console.warn('[mediapipe] package not installed; skipping wasm copy.');
    return;
  }
  await fs.mkdir(dest, { recursive: true });
  for (const file of files) {
    const from = path.join(src, file);
    const to = path.join(dest, file);
    try {
      const [a, b] = await Promise.all([fs.stat(from), fs.stat(to).catch(() => null)]);
      if (b && a.size === b.size) continue;
      await fs.copyFile(from, to);
      console.log(`[mediapipe] copied ${file}`);
    } catch (e) {
      console.warn(`[mediapipe] could not copy ${file}: ${e.message}`);
    }
  }

  const model = path.join(root, 'public', 'models', 'selfie_multiclass_256x256.tflite');
  try {
    const stat = await fs.stat(model);
    if (stat.size < 1_000_000) {
      console.warn('[mediapipe] warning: the full-body segmentation model looks incomplete.');
    }
  } catch {
    console.warn('[mediapipe] warning: public/models/selfie_multiclass_256x256.tflite is missing.');
  }
}

main();
