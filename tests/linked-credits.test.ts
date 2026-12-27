import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { publishArchive } from '../server/archive-builder.js';
import { rawCalendar, rawCatalog } from './fixtures.js';
import { discoveryFixture } from './support/discovery.mjs';
import { closeTestServices, openTestService } from './support/test-service.js';

let directory: string;
afterEach(async () => {
  await closeTestServices();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function setup(data: ReturnType<typeof discoveryFixture>, persons: unknown[], characters: unknown[] = []) {
  directory = await mkdtemp(join(tmpdir(), 'linked-credits-'));
  await publishArchive(directory, data);
  const requests: string[] = [];
  const open = () => openTestService({ directory, overridesPath: join(directory, 'overrides.json'),
    now: () => new Date('2026-10-29T04:00:00Z'), fetcher: async url => {
      requests.push(url);
      if (url.endsWith('/persons')) return Response.json(persons);
      if (url.endsWith('/characters')) return Response.json(characters);
      if (url.endsWith('/subjects/1')) return Response.json({ id: 1, name: 'テストの旅' });
      return Response.json(url.endsWith('/calendar') ? rawCalendar : rawCatalog);
    } });
  const service = await open();
  await service.refresh();
  requests.length = 0;
  return { service, open, requests };
}

it('成功的职员响应保留制片职位，并按详情顺序补上本作快照独有的职责', async () => {
  const data = discoveryFixture();
  data.discovery.staff.push([1, 10, 54], [1, 14, 87], [1, 14, 3]);
  const { service } = await setup(data, [
    { name: '海の工房', relation: '动画制作' },
    { name: '別人', relation: '动画制片人' },
    { name: '監督甲', relation: '制片人' },
    { name: '監督甲', relation: '导演' },
  ]);
  expect((await service.credits('bgm:1'))?.staff).toMatchObject([
    { role: '导演', names: ['監督甲'], links: [{ id: 10, position: 2 }] },
    { role: '编剧', names: ['导演甲'], links: [{ id: 14, position: 3 }] },
    { role: '动画制片人', names: ['別人'], links: [{ id: 14, position: 87 }] },
    { role: '制片人', names: ['監督甲'], links: [{ id: 10, position: 54 }] },
    { role: '动画制作', names: ['海の工房'], links: [{ id: 12, kind: 'studio' }] },
  ]);
});

it('同作同职同名按人物 ID 区分，重启后保留原名且不将新身份误链给旧人', async () => {
  const data = discoveryFixture();
  data.discovery.staff.push([1, 14, 2], [1, 10, 6]);
  const { service, open, requests } = await setup(data, [
    { id: 14, name: '导演甲', relation: '导演' },
    { id: 10, name: '导演甲', relation: '导演' },
    { id: 10, name: '监制新译名', relation: '监督' },
    { id: 14, name: '导演甲', relation: '音乐' },
    { id: 12, name: '工房新译名', relation: '动画制作' },
  ]);
  const expected = [
    { role: '导演', names: ['导演甲', '导演甲'], links: [{ id: 14 }, { id: 10 }] },
    { role: '音乐', names: ['导演甲'], links: [null] },
    { role: '动画制作', names: ['工房新译名'], links: [{ id: 12 }] },
  ];
  expect((await service.credits('bgm:1'))?.staff).toMatchObject(expected);
  await closeTestServices();
  requests.length = 0;
  const restored = await open();
  expect((await restored.credits('bgm:1'))?.staff).toMatchObject(expected);
  expect(requests).toEqual([]);
});

it('按本作补齐缺失角色和配音，保留实时原名与分页顺序，不串入其他季的配音', async () => {
  const data = discoveryFixture();
  data.discovery.cast.push([1, 101, 201, 2, 4]);
  const { service, requests } = await setup(data, [], [
    { id: 101, name: '配角原名更新', relation: '配角', actors: [{ id: 201, name: '声优新译名' }] },
    { id: 103, name: '新角色', relation: '配角', actors: [] },
  ]);
  expect((await service.credits('bgm:1'))?.cast).toEqual([
    { id: 101, name: '配角1', originalName: '配角原名更新', linked: true, relation: '配角', actors: [
      { id: 201, name: '声优新译名', linked: true }, { id: 200, name: '声优0', linked: true },
    ] },
    { id: 103, name: '新角色', relation: '配角', actors: [] },
    { id: 100, name: '主角甲', originalName: '原名0', linked: true, relation: '主角', actors: [
      { id: 200, name: '声优0', linked: true },
    ] },
  ]);
  expect(requests).toHaveLength(3);
});

it('联合制作名单可核实时补齐另一家，实时身份与快照冲突的职位只显示实时名单', async () => {
  const data = discoveryFixture();
  data.discovery.staff.push([1, 13, 67]);
  const { service } = await setup(data, [
    { id: 12, name: '海の工房', relation: '动画制作' },
    { id: 14, name: '导演甲', relation: '导演' },
  ]);
  expect((await service.credits('bgm:1'))?.staff).toMatchObject([
    { role: '导演', names: ['导演甲'], personIds: [14], links: [null] },
    { role: '动画制作', names: ['海の工房', '星星社'], personIds: [12, 13], links: [{ id: 12 }, { id: 13 }] },
  ]);
});

it('演员列表为空时采用本作配音，实时出现新身份时不把同名旧身份追加或误链', async () => {
  const { service } = await setup(discoveryFixture(), [], [
    { id: 100, name: '原名0', relation: '主角', actors: [] },
    { id: 101, name: '原名1', relation: '配角', actors: [{ id: 209, name: '声优1' }] },
  ]);
  const credits = await service.credits('bgm:1');
  expect(credits?.cast.map(role => role.actors)).toEqual([
    [{ id: 200, name: '声优0', linked: true }], [{ id: 209, name: '声优1' }],
  ]);
});

it('角色接口成功返回空数组也能显示本作主配角，无演员记录的角色保持未知', async () => {
  const data = discoveryFixture();
  data.discovery.characters.push([102, '配角2', '原名2', []]);
  data.discovery.cast.push([1, 102, 0, 2, 0]);
  const { service } = await setup(data, []);
  const credits = await service.credits('bgm:1');
  expect(credits?.sources.cast.error).toBeNull();
  expect(credits?.cast).toMatchObject([
    { id: 100, relation: '主角', actors: [{ id: 200 }] },
    { id: 101, relation: '配角', actors: [{ id: 201 }, { id: 200 }] },
    { id: 102, relation: '配角', actors: [] },
  ]);
});

it('没有人物 ID 的旧资料仍可按同职务唯一别名匹配，同名无法消歧时维持普通文字', async () => {
  const data = discoveryFixture();
  data.discovery.staff.push([1, 14, 2]);
  const { service, open, requests } = await setup(data, [
    { name: '导演甲', relation: '导演' }, { name: '蓝工房', relation: '动画制作' },
  ]);
  await service.credits('bgm:1');
  await closeTestServices();
  requests.length = 0;
  const restored = await open();
  expect((await restored.credits('bgm:1'))?.staff).toMatchObject([
    { role: '导演', names: ['导演甲'], links: [null] },
    { role: '动画制作', names: ['蓝工房'], links: [{ id: 12 }] },
  ]);
  expect(requests).toEqual([]);
});

it('已确认的声优在搜索和详情有同一中文名，原始姓名仍可查看', async () => {
  const { service } = await setup(discoveryFixture(), [], [
    { id: 100, name: '原名0', relation: '主角', actors: [{id:200, name:'声优零'}] },
  ]);
  const actor = (await service.credits('bgm:1'))?.cast[0].actors[0];
  expect(actor).toMatchObject({ id: 200, name: '声优零', label: '声优0', linked: true });
});
