// Profile pictures: cropped square and resized on the server.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

export const AVATAR_PX = 256;

export function avatarPath(dir: string, riderId: string): string {
  return join(dir, `${riderId}.jpg`);
}

/** Crops to the centre square, resizes, and saves as JPEG. Throws on a bad image. */
export async function saveAvatar(dir: string, riderId: string, bytes: Buffer): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const out = await sharp(bytes, { failOn: 'error', limitInputPixels: 100_000_000 })
    .rotate() // follow EXIF orientation
    .resize(AVATAR_PX, AVATAR_PX, { fit: 'cover', position: 'attention' })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();
  const p = avatarPath(dir, riderId);
  writeFileSync(p, out);
  return p;
}

export function removeAvatar(dir: string, riderId: string): void {
  const p = avatarPath(dir, riderId);
  if (existsSync(p)) rmSync(p, { force: true });
}
