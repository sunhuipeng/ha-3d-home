<template>
  <!-- 右侧属性栏分支二：未选中（或选中墙体，墙没有可编辑属性）时的楼层/项目设置。
       fragment 根节点，DOM 结构与原 App.vue 逐字一致。 -->
  <div class="sp-title">楼层设置</div>
  <div class="sp-sec"><h4>项目</h4>
    <div class="sp-row"><label>名称</label><input :value="project.name" @change="setProjectName($event.target.value)"></div>
  </div>
  <!-- 3D 墙面与背景插件的参数/实体绑定已迁到「背景设置」面板（左侧选中「背景」工具时出现） -->
  <div class="sp-sec"><h4>楼层</h4>
    <div class="sp-row"><label>名称</label><input :value="cur.name" @change="setFloorName($event.target.value)"></div>
    <div class="sp-row"><label>层高</label><input type="number" step="0.1" min="2" max="6" :value="cur.height" @input="setFloorHeight($event.target.value, 'input')" @change="setFloorHeight($event.target.value, 'change')"></div>
    <div class="sp-btns">
      <button class="sp-btn" @click="addFloor">＋ 新楼层</button>
      <button class="sp-btn" title="复制当前层的墙体/房间/设备/家具与展示配置，插入到本层之后" @click="copyFloor">复制楼层</button>
      <button class="sp-btn warn" :disabled="project.floors.length <= 1" @click="delFloor">删除本层</button>
    </div>
  </div>
  <div class="sp-sec"><h4>大屏左侧·数据卡片</h4>
    <div class="sp-row"><label>天气实体</label>
      <entity-input placeholder="weather.xxx（全局，所有楼层共用）" :model-value="project.settings.weatherEntity || ''" @update:model-value="setWeather($event)"></entity-input>
    </div>
    <label class="sp-check"><input type="checkbox" :checked="project.settings.weatherEffectsEnabled === true"
      @change="setWeatherEffects($event.target.checked)"><span>联动天气（雨天雨滴 / 雪天雪花，晴雾不显示）</span></label>
    <div class="sp-tip" style="margin-bottom:4px">数据卡按楼层独立配置，大屏切换楼层时跟随显示</div>
    <div class="sp-row dc-row" v-for="(c, i) in dataCardRows" :key="'c' + i">
      <label class="dc-label" :title="c.name">{{ c.name }}</label>
      <entity-input :model-value="c.eid" @update:model-value="setCard(i, $event)"></entity-input>
      <span class="dc-move">
        <button class="dc-mv" :disabled="i === 0" title="上移一位" @click="moveCard(i, -1)">▲</button>
        <button class="dc-mv" :disabled="i === dataCardRows.length - 1" title="下移一位" @click="moveCard(i, 1)">▼</button>
      </span>
      <button class="row-x" title="删除此卡" @click="removeCard(i)">×</button>
    </div>
    <div class="sp-btns" style="margin-top:4px"><button class="sp-btn" @click="addCard">＋ 添加数据卡</button></div>
  </div>
  <div class="sp-sec"><h4>大屏·快捷操作</h4>
    <div class="sp-tip">勾选的场景 / 脚本、添加的实体会在展示页的快捷操作条里单行横滚显示；按楼层独立配置</div>
    <div class="sp-btns">
      <button class="sp-btn" @click="openDispCfg">⚙ 配置大屏快捷操作</button>
    </div>
    <div class="sp-row" style="margin-top:8px"><label>已选</label><input disabled :value="dispCountText"></div>
  </div>
  <div class="sp-sec"><h4>选择对象查看详情</h4>
    <div class="sp-steps">
      <div class="sp-step"><b>1</b>绘制墙体，摆放家具</div>
      <div class="sp-step"><b>2</b>放置设备并绑定 HA 实体</div>
      <div class="sp-step"><b>3</b>切到 3D 展示，实时查看与控制</div>
    </div>
  </div>
</template>

<script>
/*
 * FloorSettings — 右侧「楼层设置」分支，批次 3 从 App.vue 拆出。
 *
 * 共享状态全部来自 useEditorStore，零 props：project 是原始 state，cur 是共享 getter
 * （原先本组件、App.vue、BackdropPanel、SelectionInspector 各算一份，现收敛到 store）。
 * dataCardRows / dispCountText 是本分支独有的派生数据，仍留在组件内。
 * 楼层改名走 set-floor-name → 根组件 setFloorName → dirty()（曾直写 cur.name 绕过
 * dirty/commit，刷新即丢、Ctrl+Z 无效；项目名一直是完整链路，现对齐）。
 *
 * 需要压撤销栈 / 重建 3D / 开弹窗的动作 emit 回根组件；这里的同名 method 仅薄转发，
 * 所以模板与拆分前逐字一致。
 */
import { mapState } from 'pinia';
import { useEditorStore } from '../../../stores/editor';
import { useHaStore } from '../../../stores/ha';
import EntityInput from '../../common/EntityInput.vue';

export default {
  name: 'FloorSettings',
  components: { EntityInput },
  emits: [
    'set-project-name', 'set-floor-name', 'set-floor-height', 'add-floor', 'copy-floor', 'del-floor',
    'set-weather', 'set-weather-effects', 'set-card', 'add-card', 'remove-card', 'move-card', 'open-disp-cfg',
  ],
  computed: {
    ...mapState(useEditorStore, ['project', 'cur']),
    ...mapState(useHaStore, ['entityVersion']),
    /* 数据卡列表（按楼层独立；动态数量，至少显示一行空行便于添加）。
       标签显示 HA 实体友好名（过长省略、title 全名）；entityVersion 依赖让实体
       改名/重连后自动刷新。friendly 是 HA 的成员方法（内部用 this.getState），
       必须对象调用，不能提裸函数。 */
    dataCardRows() {
      void this.entityVersion;
      const c = (this.cur && this.cur.display && this.cur.display.dataCards) || [];
      const A = (typeof window !== 'undefined' && window.HA) ? window.HA : null;
      const ids = c.length ? c : [''];
      return ids.map((eid, i) => {
        const id = eid || '';
        const name = (id && A && typeof A.friendly === 'function') ? A.friendly(id) : '';
        return { eid: id, name: name || ('数据卡' + (i + 1)) };
      });
    },
    /* 展示项清单在 DispCfgModal，这里只留「已选」摘要 */
    dispCountText() {
      const d = (this.cur && this.cur.display) || {};
      return ((d.displayItems || []).length) + ' 个快捷操作';
    },
  },
  methods: {
    setProjectName(v) { this.$emit('set-project-name', v); },
    setFloorName(v) { this.$emit('set-floor-name', v); },
    setFloorHeight(v, phase) { this.$emit('set-floor-height', v, phase); },
    addFloor() { this.$emit('add-floor'); },
    copyFloor() { this.$emit('copy-floor'); },
    delFloor() { this.$emit('del-floor'); },
    setWeather(v) { this.$emit('set-weather', v); },
    setWeatherEffects(v) { this.$emit('set-weather-effects', v); },
    setCard(i, v) { this.$emit('set-card', i, v); },
    addCard() { this.$emit('add-card'); },
    removeCard(i) { this.$emit('remove-card', i); },
    moveCard(i, dir) { this.$emit('move-card', i, dir); },
    openDispCfg() { this.$emit('open-disp-cfg'); },
  },
};

</script>

<style scoped>
/* 数据卡行：标签换成实体友好名，宽度固定，过长省略、鼠标经过看全名 */
.dc-row { gap: 5px; }
.dc-label {
  flex: 0 0 76px; width: 76px; box-sizing: border-box;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  cursor: default;
}
/* 上下排序箭头：竖排两个小按钮，与右侧删除 × 对齐 */
.dc-move { flex: none; display: flex; flex-direction: column; gap: 1px; }
.dc-mv {
  width: 20px; height: 15px; padding: 0; border-radius: 5px; line-height: 1;
  font-size: 9px; color: var(--ink2); background: var(--card-tile);
}
.dc-mv:hover:not(:disabled) { background: var(--blue-soft); color: var(--blue); }
.dc-mv:disabled { opacity: .32; cursor: default; }
</style>
