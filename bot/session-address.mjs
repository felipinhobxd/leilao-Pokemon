import { createHash } from 'node:crypto';
import path from 'node:path';

// Keep the existing session lock address: old and new launchers must conflict.
export function sessionPort(directory, sessionDirectory = './sessao', platform = process.platform) {
  let session = path.resolve(directory, sessionDirectory);
  if (platform === 'win32') session = session.toLowerCase();
  return 40000 + createHash('sha256').update(session).digest().readUInt16BE(0) % 20000;
}

export const STATUS_PATH = '/launcher-status';
export const STATUS_APPLICATION = 'leilao-pokemon-bot';
