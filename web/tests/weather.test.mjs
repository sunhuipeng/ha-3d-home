/* tests/weather.test.mjs — model/weather.js 天气特效判据（纯函数，无需 DOM shim） */
import test from 'node:test';
import assert from 'node:assert/strict';
import { weatherEffectOf, previewEffectOf } from '../src/model/weather.js';

test('和风 qweather_icon 优先：3xx 雨（含雷雨）、4xx 雪，其余不触发', () => {
  assert.equal(weatherEffectOf({ state: 'sunny', attributes: { qweather_icon: '305' } }), 'rain');
  assert.equal(weatherEffectOf({ state: 'sunny', attributes: { qweather_icon: 302 } }), 'rain', '雷雨归雨');
  assert.equal(weatherEffectOf({ state: 'sunny', attributes: { qweather_icon: '401' } }), 'snow');
  assert.equal(weatherEffectOf({ state: 'sunny', attributes: { qweather_icon: '404' } }), 'snow', '雨夹雪归雪，与 4xx 同桶');
  assert.equal(weatherEffectOf({ state: 'sunny', attributes: { qweather_icon: '104' } }), '');
  assert.equal(weatherEffectOf({ state: 'sunny', attributes: { qweather_icon: '501' } }), '', '雾不触发');
});

test('没有 icon 时用 condition_cn；同时含雨雪按雪', () => {
  assert.equal(weatherEffectOf({ state: 'cloudy', attributes: { condition_cn: '小雨' } }), 'rain');
  assert.equal(weatherEffectOf({ state: 'cloudy', attributes: { condition_cn: '中雪' } }), 'snow');
  assert.equal(weatherEffectOf({ state: 'cloudy', attributes: { condition_cn: '雨夹雪' } }), 'snow');
  assert.equal(weatherEffectOf({ state: 'cloudy', attributes: { condition_cn: '阴' } }), '');
});

test('最后退回 HA 原生 state；晴 / 多云 / 雾无特效', () => {
  assert.equal(weatherEffectOf({ state: 'rainy' }), 'rain');
  assert.equal(weatherEffectOf({ state: 'pouring' }), 'rain');
  assert.equal(weatherEffectOf({ state: 'lightning' }), 'rain');
  assert.equal(weatherEffectOf({ state: 'snowy' }), 'snow');
  assert.equal(weatherEffectOf({ state: 'Sunny' }), '');
  assert.equal(weatherEffectOf({ state: 'fog' }), '');
});

test('编辑器未勾选联动天气时恒无特效；无实体也不触发', () => {
  const rainy = { state: 'rainy', attributes: { qweather_icon: '305' } };
  assert.equal(weatherEffectOf(rainy, false), '');
  assert.equal(weatherEffectOf(rainy, true), 'rain');
  assert.equal(weatherEffectOf(null, true), '');
  assert.equal(weatherEffectOf(undefined, true), '');
});

test('预览参数：?weatherFx=rain|snow 强制覆盖，无参数 / 非法值不干预真实天气', () => {
  assert.equal(previewEffectOf('?weatherFx=rain'), 'rain');
  assert.equal(previewEffectOf('?weatherFx=snow'), 'snow');
  assert.equal(previewEffectOf(''), '');
  assert.equal(previewEffectOf('?weatherFx=sunny'), '');
  assert.equal(previewEffectOf('?weatherFx=rain&x=1'), 'rain');
});
