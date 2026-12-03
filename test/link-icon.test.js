/**
 * 连接方式的图标（插头 / 电波）和它的悬停提示。形状在 ui/shared/link-icon.js。
 */
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import { VIEW_BOX, WIRELESS, WIRED, linkTitle } from '../ui/shared/link-icon.js';
import { messages } from '../ui/shared/i18n.js';

const [, , w, h] = VIEW_BOX.split(' ').map(Number);

// 浏览器里量出来的图形边界（不含描边，2026-11-27，svg.getBBox）：改了形状要重量
const BOX = {
  wireless: { x: 3.8, y: 6.6, w: 12.4, h: 10.05 },
  wired: { x: 4.9, y: 3.9, w: 10.2, h: 14.3 },
};

test('连接图标：形状都在画布里（留出描边），路径里只有路径数据该有的字符', () => {
  assert.deepEqual([w, h], [20, 20]);
  for (const [name, shape] of [['wireless', WIRELESS], ['wired', WIRED]]) {
    for (const { tag, attrs } of shape) {
      if (tag === 'path') {
        assert.match(attrs.d, /^M/, `${name} 的路径从移线开始`);
        assert.match(attrs.d, /^[MVHAZLmvhazl0-9.,\s-]+$/, `${name} 的路径里有路径数据以外的字符`);
      }
    }
    const b = BOX[name];
    assert.ok(b.x - 0.7 >= 0 && b.y - 0.7 >= 0 && b.x + b.w + 0.7 <= w && b.y + b.h + 0.7 <= h, `${name} 超出画布`);
  }
});

test('连接图标：无线是电波加一个点，有线是插头', () => {
  assert.equal(WIRELESS.some((s) => s.tag === 'circle'), true);
  assert.equal(WIRED.some((s) => s.tag === 'circle'), false);
  assert.match(WIRELESS[0].attrs.d, /a/, '电波是弧线');
});

test('连接图标：悬停提示，两种语言都说得清', () => {
  for (const lang of ['zh', 'en']) {
    const t = (key) => messages[lang][key];
    assert.equal(linkTitle(t, { wireless: false, is8K: false }), messages[lang].linkWiredTitle);
    assert.equal(linkTitle(t, { wireless: false, is8K: true }), messages[lang].linkWiredTitle); // 有线时不提接收器
    assert.equal(linkTitle(t, { wireless: true, is8K: false }), messages[lang].linkWireless);
    assert.equal(linkTitle(t, { wireless: true, is8K: true }), `${messages[lang].linkWireless} · ${messages[lang].link8kReceiver}`);
    for (const key of ['linkWiredTitle', 'linkWireless', 'link8kReceiver']) {
      assert.ok(messages[lang][key] && !messages[lang][key].includes('8K') || key === 'link8kReceiver', `${lang} 的 ${key}`);
    }
  }
  // 中文里不再有「8K」这种既不说有线无线、也不是回报率的字样
  assert.equal(messages.zh.linkWireless.includes('8K'), false);
  assert.equal(messages.zh.linkWiredTitle, '有线连接');
});
