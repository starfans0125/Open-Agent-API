import { bi } from '../core/locale.js';

export function antigravityEngine(engine: string): boolean {
  return engine === 'antigravity' || engine === 'adapter/antigravity-acp';
}

export const antigravityNotice = bi(
  'Google 不支持在消费级方案中由第三方应用封装 agy。检测或协议联调通过不代表帐号受支持。使用前请核对所选入口和帐号方案：https://antigravity.google/docs/faq',
  'Google does not support wrapping agy in third-party applications on consumer plans. Detection or protocol tests do not establish account support. Check your entry point and plan before use: https://antigravity.google/docs/faq',
);
