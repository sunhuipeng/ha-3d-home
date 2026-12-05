<template>
  <!-- 天气特效独立图层：纯 DOM + CSS，不进 THREE / canvas。
       v-if 意味着晴天、雾天或未勾选联动天气时整层不挂载，零开销。 -->
  <div v-if="effect" class="weather-fx" :class="['wf-' + effect, { 'wf-preview': forced }]" aria-hidden="true">
    <!-- 只在 ?weatherFx= 预览时出现：看得到角标就说明参数已生效、图层已挂载 -->
    <span v-if="forced" class="wf-tag">特效预览：{{ effect === 'rain' ? '雨' : '雪' }}</span>
    <i v-for="p in particles" :key="effect + '-' + p.i" class="wf-drop"
      :style="{
        left: p.x + '%', top: p.y + '%',
        '--dur': p.dur + 's', '--delay': p.delay + 's', '--drift': p.drift + 'px',
        '--op': p.op, '--len': p.len + 'px', '--size': p.size + 'px',
      }"><b class="wf-p"></b></i>
  </div>
</template>

<script>
/*
 * WeatherOverlay — 盖在 3D 画布上的雨 / 雪图层
 *
 * 设计边界：只收一个档位字符串（'rain' / 'snow' / ''），不认识 HA 实体、
 * 不判断天气，也不调用 View3D —— 判据在 model/weather.js + useHud，
 * 图层只负责「有档位就飘粒子」。将来加雾 / 雷电只改判据与本组件的样式分支。
 *
 * 粒子用固定种子伪随机：同一序号永远同一组参数，切档位 / 重渲染不乱跳。
 * 只动 transform / opacity（合成属性），慢设备（App 壳 / 触屏）密度减半。
 */
import { previewEffectOf } from '../../../model/weather.js';

const COUNT_FAST = 34;
const COUNT_SLOW = 18;

function rnd(i, salt) {
  const x = Math.sin((i + 1) * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export default {
  name: 'WeatherOverlay',
  props: {
    effect: { type: String, default: '' },   // 'rain' | 'snow' | ''
    slow: { type: Boolean, default: false },
  },
  computed: {
    /* ?weatherFx= 预览时为真：显示角标，并绕过系统的「减少动态效果」隐藏规则 */
    forced() {
      return !!previewEffectOf(typeof window !== 'undefined' ? window.location.search : '');
    },
    particles() {
      const n = this.slow ? COUNT_SLOW : COUNT_FAST;
      const snow = this.effect === 'snow';
      const out = [];
      for (let i = 0; i < n; i++) {
        out.push({
          i,
          x: rnd(i, 1) * 100,
          y: rnd(i, 2) * 100,
          dur: snow ? 9 + rnd(i, 3) * 7 : 5 + rnd(i, 3) * 4,   // 雨 5–9s 慢飘，节奏接近雪
          delay: -rnd(i, 4) * (snow ? 16 : 9),    // 负延迟：首屏粒子已在各自进度上，不会齐刷刷出现
          drift: snow ? (rnd(i, 6) - 0.5) * 120 : 0,  // 雨竖直下落，无横向漂移
          op: snow ? 0.8 + rnd(i, 5) * 0.2 : 0.3 + rnd(i, 5) * 0.35,
          len: snow ? 0 : 70 + rnd(i, 7) * 55,    // 雨 = 70–125px 雨丝，稀疏零星不抢视野
          size: 4 + rnd(i, 7) * 4,
        });
      }
      return out;
    },
  },
};
</script>

<style scoped>
.weather-fx {
  position: absolute; inset: 0;
  pointer-events: none; user-select: none; overflow: hidden;
  /* 不写 z-index：DOM 上紧跟 #pstage、排在楼层按钮之前，天然夹在画布与控件之间 */
}
.wf-drop {
  position: absolute; display: block; width: 0; height: 0;
  will-change: transform;
  animation: wf-fall var(--dur) linear var(--delay) infinite;
}
.wf-p { position: absolute; display: block; }

/* 雨：稀疏细长的雨线（70–125px / 1.5px），像雪一样竖直慢慢飘落。
   外层 wf-fall 负责缓慢下落（5–9s），内层 wf-sway-rain 轻微摇曳，
   两个 transform 分在两层不互相覆盖。无倾角、无横向漂移，纯竖直。
   明暗两套配色，跟随 <html data-theme="dark">（展示页夜间模式由 lighting.js 切）：
   · 白天 = 深蓝雨线，压在浅色天空上有对比；
   · 夜间 = 亮蓝白雨线，压在深色夜空上才看得见。 */
.wf-rain .wf-p {
  width: 1.5px; height: var(--len);
  background: linear-gradient(180deg, rgba(25, 60, 115, 0), rgba(22, 58, 112, .8) 30%, rgba(38, 88, 158, .95));
  opacity: var(--op);
  animation: wf-sway-rain 3.2s ease-in-out var(--delay) infinite alternate;
}
html[data-theme="dark"] .wf-rain .wf-p {
  background: linear-gradient(180deg, rgba(225, 240, 255, 0), rgba(225, 240, 255, .8) 30%, rgba(150, 195, 245, .95));
}
/* 雪：柔白圆点，白天靠深描边勾轮廓、夜间靠白光晕；
   外层动画负责下落，内层摆动用独立元素，两个 transform 不互相覆盖 */
.wf-snow .wf-p {
  width: var(--size); height: var(--size); border-radius: 50%;
  background: #fff;
  filter: drop-shadow(0 0 1px rgba(15, 40, 80, .85)) drop-shadow(0 0 3px rgba(255, 255, 255, .8));
  opacity: var(--op);
  animation: wf-sway 2.6s ease-in-out var(--delay) infinite alternate;
}
html[data-theme="dark"] .wf-snow .wf-p {
  filter: drop-shadow(0 0 1px rgba(255, 255, 255, .6)) drop-shadow(0 0 4px rgba(210, 230, 255, .9));
}

/* 预览角标：只在 ?weatherFx= 时出现，确认参数与图层确实生效 */
.wf-tag {
  position: absolute; top: 10px; right: 12px; z-index: 2;
  padding: 4px 10px; border-radius: 999px;
  font: 600 11px/1.4 system-ui, sans-serif; color: #fff;
  background: rgba(31, 45, 70, .72); backdrop-filter: blur(6px);
  box-shadow: 0 2px 8px rgba(20, 30, 50, .18);
}

@keyframes wf-fall {
  from { transform: translate3d(0, -20vh, 0); }
  to   { transform: translate3d(var(--drift), 100vh, 0); }
}
@keyframes wf-sway {
  from { transform: translateX(-10px); }
  to   { transform: translateX(10px); }
}
/* 雨线摇曳：竖直不倾斜，只做 ±4px 的轻微左右摆动，像细雨随风轻飘 */
@keyframes wf-sway-rain {
  from { transform: translateX(-4px); }
  to   { transform: translateX(4px); }
}

/* 窄屏：只淋顶部 3D 可视带，白纸 / 卡片区不下雨（判据与 StageSurface 占位一致） */
@media (max-width: 767px), (max-width: 1023px) and (max-height: 449px), (max-width: 1023px) and (max-aspect-ratio: 1299/1000) {
  .weather-fx { bottom: auto; height: calc(var(--p-band, .38) * 100dvh); }
}
/* 减少动态效果偏好：整层不渲染，避免晃眼 / 眩晕；
   但用户主动带 ?weatherFx= 预览时强制显示（否则会误以为参数没生效） */
@media (prefers-reduced-motion: reduce) {
  .weather-fx { display: none; }
  .weather-fx.wf-preview { display: block; }
}
</style>
