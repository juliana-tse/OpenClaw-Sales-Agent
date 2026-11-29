import { writeFile, chmod, rename, unlink } from "node:fs/promises";

export async function writeFileAtomic(path, value) {
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// Serializes read-modify-write cycles per file path within this process.
const fileLocks = new Map();

export async function withFileLock(path, fn) {
  const prev = fileLocks.get(path) || Promise.resolve();
  let release;
  const current = new Promise((r) => {
    release = r;
  });
  const tail = prev.then(() => current);
  fileLocks.set(path, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(path) === tail) {
      fileLocks.delete(path);
    }
  }
}
