/**
 * 文章封面：文件名匹配与缩略图规格
 *
 * 同步器（sync.ts 的封面步骤）与存量回填脚本（backfill-cover-thumb.ts）共用这一套规则，
 * 不各自实现一份。只依赖 sharp，不碰网络，可以直接单测。
 */

import sharp from 'sharp';
import type { FeishuFile } from '../feishu';

/** 缩略图规格：16:9，与封面原始比例一致，不裁切 */
export const COVER_THUMB_WIDTH = 800;
export const COVER_THUMB_HEIGHT = 450;
export const COVER_THUMB_QUALITY = 80;

/**
 * 封面文件名：以 cover 开头、图片扩展名。
 * 后缀允许 - _ 空格（飞书自动化 2026-12-13 起产出 cover-YYYY-MM-DD.png）。
 */
const COVER_NAME_RE = /^cover(?:[-_ ].*?)?\.(png|jpe?g|webp|gif)$/i;

/** 不带后缀的 cover.<ext>（大小写不敏感） */
const PLAIN_COVER_NAME_RE = /^cover\.(png|jpe?g|webp|gif)$/i;

/** modified_time 是秒级字符串；解析不出的按 0 计，排在最后 */
function mtimeOf(file: FeishuFile): number {
  return parseInt(file.modified_time, 10) || 0;
}

/**
 * 从文章文件夹的文件列表里找出封面。
 *
 * 只看非文件夹的条目（名为 cover.png 的文件夹不算）。
 * 多个命中时优先不带后缀的 cover.<ext>（多个不带后缀的取列表里第一个），否则取最近修改的一个。
 */
export function findCoverFile(files: FeishuFile[]): FeishuFile | undefined {
  const candidates = files.filter(f => f.type !== 'folder' && COVER_NAME_RE.test(f.name));
  if (candidates.length === 0) return undefined;

  const plain = candidates.find(f => PLAIN_COVER_NAME_RE.test(f.name));
  if (plain) return plain;

  return candidates.reduce((newest, f) => (mtimeOf(f) > mtimeOf(newest) ? f : newest));
}

/**
 * 按封面原始比例生成缩略图：16:9 的封面等比缩放到 800×450，不裁切；
 * 不是 16:9 的封面居中裁切填满 16:9，框内不留边。
 *
 * 输入输出都是 ArrayBuffer，与 R2Bucket.put(key, value: ArrayBuffer | string) 的签名一致。
 */
export async function buildCoverThumbnail(cover: ArrayBuffer): Promise<ArrayBuffer> {
  const buf = await sharp(cover)
    .resize(COVER_THUMB_WIDTH, COVER_THUMB_HEIGHT, { fit: 'cover', position: 'centre' })
    .webp({ quality: COVER_THUMB_QUALITY })
    .toBuffer();
  // Buffer 可能只是底层 pool 的一个视图，buf.buffer 会连着相邻的数据：
  // 按实际区间切出一份独立的 ArrayBuffer 返回。
  // 声明类型是 ArrayBuffer | SharedArrayBuffer（联合类型上 slice 的返回值），Buffer 实际只由普通 ArrayBuffer 承载
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}
