/**
 * CarStateGate 纯逻辑单测（2.05）。
 * 运行：node --experimental-strip-types tools/test_car_state_gate.mjs
 *
 * 覆盖 2.05 新增的三条判据：
 *   ① 门/箱长记忆拦截；② 新鲜读数优先放行；③ 过期/未上报默认放行。
 */
import assert from 'node:assert';
import { CarStateGate } from '../entry/src/main/ets/controller/CarStateGate.ts';

const now = Date.now();
const base = {
  locked: 0,
  doorKnownN: 4,
  doorOpenN: 0,
  trunkClosed: 1,
  speedKmh: 0,
  movingAt: 0,
  updateAt: now,
  dataTime: Math.floor(now / 1000),
};

let n = 0;
function t(name, fn) {
  CarStateGate.reset();
  fn();
  n++;
  console.log('  ✓ ' + name);
}

console.log('CarStateGate 单测');

t('无车况 → 放行', () => {
  const g = CarStateGate.gate('lock', now);
  assert.equal(g.kind, 'pass');
});

t('四门开着（新鲜）→ 拒绝锁车', () => {
  CarStateGate.record({ ...base, doorOpenN: 2 });
  const g = CarStateGate.gate('lock', now + 1000);
  assert.equal(g.kind, 'block');
  assert.ok(g.why.includes('2 扇'));
});

t('门开着但 30s 内新车况确认全关 → 放行（新鲜优先）', () => {
  CarStateGate.record({ ...base, doorOpenN: 2 });
  CarStateGate.record({
    ...base,
    doorOpenN: 0,
    updateAt: now + 2000,
    dataTime: Math.floor((now + 2000) / 1000),
  });
  const g = CarStateGate.gate('lock', now + 3000);
  assert.equal(g.kind, 'pass');
});

t('门开着、车况已停刷 5 分钟（仍在 15 分钟记忆内）→ 拒绝', () => {
  CarStateGate.record({ ...base, doorOpenN: 1, updateAt: now - 5 * 60 * 1000 });
  const g = CarStateGate.gate('lock', now);
  assert.equal(g.kind, 'block');
});

t('门开着但已超过 15 分钟记忆 → 放行', () => {
  CarStateGate.record({ ...base, doorOpenN: 1, updateAt: now - 16 * 60 * 1000 });
  const g = CarStateGate.gate('lock', now);
  assert.equal(g.kind, 'pass');
});

t('后备箱开着 → 拒绝锁车', () => {
  CarStateGate.record({ ...base, trunkClosed: 0 });
  const g = CarStateGate.gate('lock', now + 500);
  assert.equal(g.kind, 'block');
  assert.ok(g.why.includes('后备箱'));
});

t('后备箱关好（新车况）→ 放行', () => {
  CarStateGate.record({ ...base, trunkClosed: 0 });
  CarStateGate.record({
    ...base,
    trunkClosed: 1,
    updateAt: now + 1000,
    dataTime: Math.floor((now + 1000) / 1000),
  });
  const g = CarStateGate.gate('lock', now + 1500);
  assert.equal(g.kind, 'pass');
});

t('车机休眠旧帧（dataTime 20 分钟前）不产生长记忆 → 放行', () => {
  CarStateGate.record({
    ...base,
    doorOpenN: 3,
    updateAt: now,
    dataTime: Math.floor((now - 20 * 60 * 1000) / 1000),
  });
  const g = CarStateGate.gate('lock', now + 100);
  assert.equal(g.kind, 'pass');
});

t('非锁车动作：行驶中（>2km/h）→ 拦截', () => {
  CarStateGate.record({ ...base, speedKmh: 12 });
  const g = CarStateGate.gate('unlock', now + 100);
  assert.equal(g.kind, 'block');
});

t('非锁车动作：静止 → 放行', () => {
  CarStateGate.record({ ...base, speedKmh: 1 });
  const g = CarStateGate.gate('unlock', now + 100);
  assert.equal(g.kind, 'pass');
});

t('旧帧不覆盖新帧（updateAt 倒退）', () => {
  CarStateGate.record({ ...base, doorOpenN: 0, updateAt: now });
  CarStateGate.record({ ...base, doorOpenN: 3, updateAt: now - 60_000 });
  const g = CarStateGate.gate('lock', now + 100);
  assert.equal(g.kind, 'pass');
});

console.log('\n全部通过：' + n + ' 项');
