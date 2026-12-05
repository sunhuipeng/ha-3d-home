/*
 * model/weather.js — 天气 → 展示页特效档位（纯函数，零 Vue / DOM / HA 依赖）
 *
 * 当前只输出两档：'rain'（雨滴）/ 'snow'（雪花）/ ''（无特效）。
 * 晴天、多云、雾、大风等一律返回 ''，后续要加特效时在这里扩桶即可，
 * 图层组件只认档位字符串、不认识具体天气实体。
 *
 * 判据优先级：和风 qweather_icon > condition_cn > HA 原生 state。
 * 与 useHud.wxEmoji 的图标分桶保持一致：3xx=雨（含雷雨）、4xx=雪；
 * '雨夹雪' 归雪（和风 4xx 同样归雪），避免同一天气图标与特效打架。
 */

function iconBucket(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return '';
  if (n >= 300 && n < 400) return 'rain';   // 301~303 雷雨也按雨处理
  if (n >= 400 && n < 500) return 'snow';   // 含 404 雨夹雪
  return '';
}

function cnBucket(v) {
  if (typeof v !== 'string') return '';
  if (v.includes('雪')) return 'snow';       // 雨夹雪 / 雨转雪 → 雪，同 4xx
  if (v.includes('雨')) return 'rain';
  return '';
}

const STATE_BUCKET = {
  rainy: 'rain', pouring: 'rain', shower: 'rain', lightning: 'rain', hail: 'rain',
  snowy: 'snow', snow: 'snow',
};

/**
 * @param {object|null} entity  HA weather 实体快照（state + attributes）
 * @param {boolean} enabled    项目 settings.weatherEffectsEnabled（编辑页勾选）
 * @returns {'rain'|'snow'|''} 展示页要叠加的特效档位
 */
export function weatherEffectOf(entity, enabled = true) {
  if (!enabled) return '';
  if (!entity || typeof entity !== 'object') return '';
  const a = entity.attributes || {};
  return iconBucket(a.qweather_icon)
    || cnBucket(a.condition_cn)
    || STATE_BUCKET[String(entity.state || '').toLowerCase()]
    || '';
}

/** 预览覆盖：展示页带 ?weatherFx=rain 或 ?weatherFx=snow 时强制显示对应特效，
 *  忽略真实天气与「联动天气」勾选。不带参数 / 参数非法 → ''，正常联动不受影响。 */
export function previewEffectOf(search) {
  const v = new URLSearchParams(typeof search === 'string' ? search : '').get('weatherFx');
  return v === 'rain' || v === 'snow' ? v : '';
}
