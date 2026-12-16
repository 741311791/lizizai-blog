/**
 * cover-image.ts 与 --only 定向同步单元测试
 *
 * 覆盖：
 *   AC1 封面文件名匹配（findCoverFile）：带日期等后缀的封面也算；多个时优先 cover.<ext>，
 *      否则取最近修改的；非图片与文件夹不算
 *   AC2 缩略图规格（buildCoverThumbnail）：16:9 输入输出 800×450 WebP 且不裁切；
 *      非 16:9 的输入居中裁切填满
 *   AC3 定向同步（isForcedTarget）：未给关键字时不强制任何文章；只有名称包含关键字的文章被强制；
 *      空串与空白项忽略
 *
 * 运行: npx tsx src/__tests__/cover-image.test.ts
 */

import sharp from 'sharp';
import type { FeishuFile } from '../feishu';
import {
  COVER_THUMB_HEIGHT,
  COVER_THUMB_QUALITY,
  COVER_THUMB_WIDTH,
  buildCoverThumbnail,
  findCoverFile,
} from '../lib/cover-image';
import { isForcedTarget } from '../sync';

// ─── 测试工具 ───

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) { passed++; }
  else { console.error(`  FAIL: ${msg}`); failed++; }
}

function file(name: string, type: string, mtime: number): FeishuFile {
  return {
    name,
    token: `tok_${name}_${type}_${mtime}`,
    type,
    created_time: '0',
    modified_time: String(mtime),
  };
}

type Rgb = [number, number, number];
const RED: Rgb = [255, 0, 0];
const GREEN: Rgb = [0, 255, 0];
const BLUE: Rgb = [0, 0, 255];

/** 现场生成一张 width×height 的 PNG，每个像素的颜色由 paint 决定 */
async function makePng(width: number, height: number, paint: (x: number, y: number) => Rgb): Promise<ArrayBuffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      const i = (y * width + x) * 3;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
    }
  }
  const buf = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/** 解码后的像素读取器 */
interface Decoded {
  width: number;
  height: number;
  pixel: (x: number, y: number) => Rgb;
}

async function decode(image: ArrayBuffer): Promise<Decoded> {
  const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  return {
    width: info.width,
    height: info.height,
    pixel: (x, y) => {
      const i = (y * info.width + x) * channels;
      return [data[i], data[i + 1], data[i + 2]];
    },
  };
}

/** 有损压缩后纯色会有几个单位的偏差，按「主色明显占优」判断 */
function isClose(pixel: Rgb, color: Rgb): boolean {
  return color.every((c, i) => Math.abs(pixel[i] - c) <= 24);
}

async function main() {
  // ══════════════════════════════════════════════
  // AC1: findCoverFile()
  // ══════════════════════════════════════════════

  console.log('\n── AC1: findCoverFile() 封面文件名匹配 ──');

  // 1.1 命中：不带后缀、带日期后缀、大写文件名、下划线后缀
  {
    for (const name of ['cover.png', 'cover-2026-12-13.png', 'Cover.JPG', 'cover_v2.webp']) {
      const r = findCoverFile([file('a.docx', 'docx', 1), file(name, 'file', 1)]);
      assert(r?.name === name, `1.1 ${name} 命中，实测 ${r?.name}`);
    }
  }

  // 1.2 不命中：不以 cover 开头 / 非图片扩展名 / 同名的文件夹
  {
    for (const name of ['my-cover.png', 'cover.pdf', 'coverimage.png']) {
      assert(findCoverFile([file(name, 'file', 1)]) === undefined, `1.2 ${name} 不命中`);
    }
    assert(findCoverFile([file('cover.png', 'folder', 1)]) === undefined, '1.2 名为 cover.png 的文件夹不命中');
    assert(findCoverFile([]) === undefined, '1.2 空列表不命中');
  }

  // 1.3 cover.png 与 cover-2026-12-13.png 并存 → 取 cover.png（即使带日期的修改时间更新）
  {
    const r = findCoverFile([file('cover-2026-12-13.png', 'file', 300), file('cover.png', 'file', 100)]);
    assert(r?.name === 'cover.png', `1.3 并存时取 cover.png，实测 ${r?.name}`);
  }

  // 1.4 「不带后缀」按小写后的文件名判断：Cover.JPG 也算，优先于带日期的
  {
    const r = findCoverFile([file('cover-2026-12-13.png', 'file', 300), file('Cover.JPG', 'file', 100)]);
    assert(r?.name === 'Cover.JPG', `1.4 Cover.JPG 优先于带后缀的，实测 ${r?.name}`);
  }

  // 1.5 只有多个带后缀的 → 取 modified_time 最新的
  {
    const r = findCoverFile([
      file('cover_v1.png', 'file', 100),
      file('cover-2026-12-13.png', 'file', 300),
      file('cover_v2.png', 'file', 200),
    ]);
    assert(r?.name === 'cover-2026-12-13.png', `1.5 多个带后缀的取最近修改的，实测 ${r?.name}`);
  }

  // 1.6 修改时间更新的同名文件夹与非图片不参与竞争
  {
    const r = findCoverFile([
      file('cover.png', 'folder', 500),
      file('cover-2026-12-13.png', 'file', 100),
      file('cover.pdf', 'file', 900),
    ]);
    assert(r?.name === 'cover-2026-12-13.png', `1.6 文件夹与非图片不参与，实测 ${r?.name}`);
  }

  // ══════════════════════════════════════════════
  // AC2: buildCoverThumbnail()
  // ══════════════════════════════════════════════

  console.log('\n── AC2: buildCoverThumbnail() 缩略图规格 ──');

  // 2.0 规格常量
  assert(COVER_THUMB_WIDTH === 800, `2.0 COVER_THUMB_WIDTH=800，实测 ${COVER_THUMB_WIDTH}`);
  assert(COVER_THUMB_HEIGHT === 450, `2.0 COVER_THUMB_HEIGHT=450，实测 ${COVER_THUMB_HEIGHT}`);
  assert(COVER_THUMB_QUALITY === 80, `2.0 COVER_THUMB_QUALITY=80，实测 ${COVER_THUMB_QUALITY}`);

  // 2.1 1200×675（16:9）的输入 → 800×450 的 WebP，返回值是 ArrayBuffer
  {
    const out = await buildCoverThumbnail(await makePng(1200, 675, () => BLUE));
    assert(out instanceof ArrayBuffer, '2.1 返回值是 ArrayBuffer（不是 Buffer 视图）');
    const meta = await sharp(out).metadata();
    assert(meta.format === 'webp', `2.1 输出格式是 webp，实测 ${meta.format}`);
    assert(meta.width === 800, `2.1 输出宽 800，实测 ${meta.width}`);
    assert(meta.height === 450, `2.1 输出高 450，实测 ${meta.height}`);
    assert(out.byteLength > 0 && out.byteLength < 200 * 1024, `2.1 体积合理，实测 ${out.byteLength} 字节`);
  }

  // 2.2 1000×1000（非 16:9）的输入 → 同样 800×450
  {
    const meta = await sharp(await buildCoverThumbnail(await makePng(1000, 1000, () => BLUE))).metadata();
    assert(meta.format === 'webp', `2.2 输出格式是 webp，实测 ${meta.format}`);
    assert(meta.width === 800, `2.2 输出宽 800，实测 ${meta.width}`);
    assert(meta.height === 450, `2.2 输出高 450，实测 ${meta.height}`);
  }

  // 2.3 16:9 的输入不裁切：四边各画一圈 6px 红边（原图宽度的 0.5%），输出四条边最外一圈都还是红的。
  //     任何一侧只要被裁掉 0.5%，那条边就会变成蓝色
  {
    const B = 6;
    const d = await decode(await buildCoverThumbnail(await makePng(1200, 675, (x, y) => (
      x < B || x >= 1200 - B || y < B || y >= 675 - B ? RED : BLUE
    ))));
    assert(isClose(d.pixel(0, 225), RED), `2.3 左边未被裁切，实测 ${d.pixel(0, 225)}`);
    assert(isClose(d.pixel(799, 225), RED), `2.3 右边未被裁切，实测 ${d.pixel(799, 225)}`);
    assert(isClose(d.pixel(400, 0), RED), `2.3 上边未被裁切，实测 ${d.pixel(400, 0)}`);
    assert(isClose(d.pixel(400, 449), RED), `2.3 下边未被裁切，实测 ${d.pixel(400, 449)}`);
    assert(isClose(d.pixel(400, 225), BLUE), `2.3 中间是原图内容，实测 ${d.pixel(400, 225)}`);
  }

  // 2.4 比 16:9 更「高」的输入（1000×1000）：居中裁切保留纵向中间约 562px（裁切线 ≈219 / 781）。
  //     纵向画三段：上红（<231）、中绿、下红（>=769），红绿分界比裁切线靠里 12px。
  //     居中裁切 → 输出上下各留约 10px 红、中间全绿；顶对齐时上侧整片是红，底对齐时下侧整片是红
  {
    const d = await decode(await buildCoverThumbnail(await makePng(1000, 1000, (_x, y) => (
      y < 231 || y >= 769 ? RED : GREEN
    ))));
    assert(isClose(d.pixel(500, 0), RED), `2.4 上边缘落在红带里（裁切线在 219–231 之间），实测 ${d.pixel(500, 0)}`);
    assert(isClose(d.pixel(500, 20), GREEN), `2.4 上侧红带只留下一小条（居中裁切），实测 ${d.pixel(500, 20)}`);
    assert(isClose(d.pixel(500, 429), GREEN), `2.4 下侧红带只留下一小条（居中裁切），实测 ${d.pixel(500, 429)}`);
    assert(isClose(d.pixel(500, 449), RED), `2.4 下边缘落在红带里（裁切线在 769–781 之间），实测 ${d.pixel(500, 449)}`);
    assert(isClose(d.pixel(500, 225), GREEN), `2.4 中间保留原图，实测 ${d.pixel(500, 225)}`);
  }

  // 2.5 比 16:9 更「宽」的输入（1600×675）：居中裁切保留横向中间 1200px（裁切线 x=200 / 1400）。
  //     横向画三段：左红（<212）、中绿、右红（>=1388），分界同样比裁切线靠里 12px。
  //     居中裁切 → 输出左右各留约 8px 红、中间全绿；左对齐时左侧整片是红，右对齐时右侧整片是红
  {
    const d = await decode(await buildCoverThumbnail(await makePng(1600, 675, (x) => (
      x < 212 || x >= 1388 ? RED : GREEN
    ))));
    assert(isClose(d.pixel(0, 225), RED), `2.5 左边缘落在红带里（裁切线在 200–212 之间），实测 ${d.pixel(0, 225)}`);
    assert(isClose(d.pixel(20, 225), GREEN), `2.5 左侧红带只留下一小条（居中裁切），实测 ${d.pixel(20, 225)}`);
    assert(isClose(d.pixel(779, 225), GREEN), `2.5 右侧红带只留下一小条（居中裁切），实测 ${d.pixel(779, 225)}`);
    assert(isClose(d.pixel(799, 225), RED), `2.5 右边缘落在红带里（裁切线在 1388–1400 之间），实测 ${d.pixel(799, 225)}`);
    assert(isClose(d.pixel(400, 225), GREEN), `2.5 中间保留原图，实测 ${d.pixel(400, 225)}`);
  }

  // ══════════════════════════════════════════════
  // AC3: isForcedTarget()
  // ══════════════════════════════════════════════

  console.log('\n── AC3: isForcedTarget() 定向强制同步 ──');

  const names = ['AI 快学 2026-12-13', 'ai-fast-learning-2026-12-14', '随便一篇文章', ''];

  // 3.1 未给 --only（空数组）→ 不强制任何文章
  for (const n of names) {
    assert(isForcedTarget(n, []) === false, `3.1 未给关键字时不强制: "${n}"`);
  }

  // 3.2 给了关键字 → 只有名称包含它的文章被强制
  for (const n of names) {
    const expected = n.includes('2026-12-13');
    const actual = isForcedTarget(n, ['2026-12-13']);
    assert(actual === expected, `3.2 关键字 2026-12-13 对 "${n}" 应为 ${expected}，实测 ${actual}`);
  }

  // 3.3 空串与空白项视为没给
  for (const n of names) {
    assert(isForcedTarget(n, ['', '  ']) === false, `3.3 空串与空白项忽略: "${n}"`);
  }

  // 3.4 关键字两端的空白先去掉再匹配
  {
    assert(isForcedTarget('AI 快学 2026-12-13', [' 2026-12-13 ']) === true, '3.4 关键字带首尾空白仍命中');
    assert(isForcedTarget('AI 快学 2026-12-13', ['2026-12-13 ']) === true, '3.4 关键字带尾随空格仍命中（不 trim 就不会命中）');
  }

  // 3.5 多个关键字任一命中即强制，其中的空白项不影响其它关键字
  {
    assert(isForcedTarget('x 2026-12-14', ['', '2026-12-14']) === true, '3.5 空白项不影响其它关键字命中');
    assert(isForcedTarget('x', ['', '2026-12-14']) === false, '3.5 都不命中时不强制');
    assert(isForcedTarget('AI 快学 2026-12-13', ['2026-12-13', '2026-12-14']) === true, '3.5 多个关键字任一命中即强制');
  }

  // ─── 结果汇总 ───
  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`═══════════════════════════════\n`);

  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error('测试执行出错:', err);
  process.exit(1);
});
