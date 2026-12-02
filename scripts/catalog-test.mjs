#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createCatalog } from '../remote-app/catalog.mjs';
import { createHistory } from '../remote-app/history.mjs';

const date = '2025-01-01T00:00:00.000Z';
const entity = id => ({ id, name: id.toUpperCase(), createdAt: date, updatedAt: date });
for (const version of [1, 2]) test(`v${version} migrates to backed-up v3 without changing identities or serving bytes`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 've-catalog-migration-'));
  try {
    const source = '<html>exact source</html>\n';
    const input = JSON.stringify({ version, entities: [entity('a')], pages: {
      'stable.html': version === 1 ? 'a' : { entityId: 'a', path: 'topic/stable.html' },
    }, ...(version === 2 ? { folders: { a: ['empty/deep'] } } : {}) }, null, 2) + '\n';
    await writeFile(join(dir, '.entities.json'), input);
    await writeFile(join(dir, 'stable.html'), source);
    await writeFile(join(dir, 'stable.src.html'), source);
    const catalog = await createCatalog(dir);
    assert.equal(JSON.parse(await readFile(join(dir, '.entities.json'))).version, 3);
    assert.equal(catalog.entity('a').parent, null);
    assert.deepEqual(catalog.location('stable.html'), { entityId: 'a', path: version === 1 ? 'stable.html' : 'topic/stable.html' });
    const backups = (await readdir(dir)).filter(name => name.startsWith('.entities.pre-v3.'));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(dir, backups[0]), 'utf8'), input);
    assert.equal((await stat(join(dir, backups[0]))).mode & 0o777, 0o600);
    assert.equal(await readFile(join(dir, 'stable.html'), 'utf8'), source);
    assert.equal(await readFile(join(dir, 'stable.src.html'), 'utf8'), source);
    const before = await readFile(join(dir, '.entities.json'), 'utf8');
    await createCatalog(dir);
    assert.equal(await readFile(join(dir, '.entities.json'), 'utf8'), before);
    assert.equal((await readdir(dir)).filter(name => name.startsWith('.entities.pre-v3.')).length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('history preserves legacy root companion suffixes/case and projects genuinely renamed root sources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 've-root-sources-'));
  const settings = ['GIT_HISTORY_REMOTE', 'GIT_HISTORY_SSH_KEY', 'GIT_HISTORY_KNOWN_HOSTS'];
  const saved = settings.map(name => process.env[name]);
  for (const name of settings) delete process.env[name]; // Never use a developer's history remote or credentials.
  try {
    const fixtures = [['edge.htm', 'edge.src.html'], ['mixed.HTM', 'mixed.src.HTML']];
    for (const [page, source] of fixtures) {
      await writeFile(join(dir, page), `<html>${page}</html>\n`);
      await writeFile(join(dir, source), `<!-- exact source ${source} -->\n`);
    }
    const c = await createCatalog(dir);
    await c.create('a', 'A');
    const history = await createHistory(dir, c);
    const initial = await history.snapshot('Legacy root sources');
    const paths = () => execFileSync('git', [`--git-dir=${join(dir, '.git')}`, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n');
    for (const [page, source] of fixtures) {
      assert.ok(paths().includes('_unassigned/' + source), 'Unmoved root sources retain their exact extension and case');
      assert.equal((await history.version(page, initial)).html, `<!-- exact source ${source} -->\n`);
    }
    await c.assign('edge.htm', 'a', 'nested/renamed.htm');
    const assigned = await history.snapshot('Assign legacy source');
    assert.ok(paths().includes('a/nested/renamed.src.htm'));
    assert.equal((await history.version('edge.htm', assigned)).html, '<!-- exact source edge.src.html -->\n');
    await c.assign('edge.htm', null, 'renamed-root.html');
    const root = await history.snapshot('Rename at root');
    assert.ok(paths().includes('_unassigned/renamed-root.src.html'));
    assert.equal((await history.version('edge.htm', root)).html, '<!-- exact source edge.src.html -->\n');
    assert.equal((await history.version('edge.htm', initial)).html, '<!-- exact source edge.src.html -->\n');
    for (const [, source] of fixtures) assert.equal(await readFile(join(dir, source), 'utf8'), `<!-- exact source ${source} -->\n`);
  } finally {
    for (const [index, name] of settings.entries()) if (saved[index] === undefined) delete process.env[name]; else process.env[name] = saved[index];
    await rm(dir, { recursive: true, force: true });
  }
});

test('atomic hierarchy moves, mixed anchored subtrees, scoped resolution and root promotion survive reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 've-catalog-moves-'));
  try {
    let c = await createCatalog(dir);
    for (const id of ['a', 'b', 'c']) await c.create(id, id.toUpperCase());
    await c.createFolder('a', 'src/nested');
    await c.createFolder('b', 'dest');
    await c.assign('one.html', 'a', 'src/nested/one.html');
    await c.assign('two.html', 'c', 'two.html');
    const folder = (entityId, path = '') => ({ kind: 'folder', entityId, path });
    await c.move(folder('c'), { entityId: 'a', path: 'src/nested' });
    assert.equal(c.find('a', 'src/nested/C/two.html'), 'two.html');
    await c.move(folder('a', 'src'), { entityId: 'b', path: 'dest' });
    assert.deepEqual(c.entity('c').parent, { entityId: 'b', path: 'dest/src/nested' });
    assert.equal(c.find('b', 'dest/src/nested/C/two.html'), 'two.html');
    assert.equal(c.find('c', 'two.html'), 'two.html');
    assert.equal(c.inScope('a', 'c'), false);
    assert.equal(c.inScope('b', 'c'), true);
    async function unchanged(action, status = 409) {
      const before = await readFile(join(dir, '.entities.json'), 'utf8');
      await assert.rejects(action, error => error.status === status);
      assert.equal(await readFile(join(dir, '.entities.json'), 'utf8'), before);
    }
    await unchanged(() => c.move(folder('b'), { entityId: 'c', path: '' }));
    await unchanged(() => c.move(folder('b', 'dest/src'), { entityId: 'b', path: 'dest/src/nested' }));
    await unchanged(() => c.move(folder('c'), { entityId: 'c', path: '' }));
    await c.createFolder('a', 'src');
    await unchanged(() => c.move(folder('b', 'dest/src'), { entityId: 'a', path: '' }));
    await c.createFolder('a', 'a.html');
    await unchanged(() => c.assign('one.html', 'a', 'a.html'));
    await unchanged(() => c.move(folder('c'), { entityId: 'a', path: '' }, 'a.html'));
    await unchanged(() => c.move(folder('c'), { entityId: 'a', path: '' }, undefined, 'b'), 403);
    const deepest = Array.from({ length: 32 }, () => 'd').join('/');
    await c.createFolder('a', deepest);
    await unchanged(() => c.move(folder('c'), { entityId: 'a', path: deepest }), 400);
    for (let path = deepest; path; path = path.split('/').slice(0, -1).join('/')) await c.removeFolder('a', path);
    const before = await readFile(join(dir, '.entities.json'), 'utf8');
    assert.equal((await c.move(folder('c'), { entityId: 'b', path: 'dest/src/nested' })).moved, false);
    assert.equal(await readFile(join(dir, '.entities.json'), 'utf8'), before);
    const promoted = await c.move(folder('b', 'dest/src'), { entityId: null, path: '' });
    assert.equal(c.entity(promoted.entityId).name, 'src');
    assert.equal(c.entity(promoted.entityId).parent, null);
    assert.equal(c.entity('c').parent.entityId, promoted.entityId);
    await c.move(folder('a'), { entityId: 'b', path: 'dest' });
    assert.deepEqual(c.entity('a').parent, { entityId: 'b', path: 'dest' });
    await c.move(folder('a'), { entityId: null, path: '' });
    assert.equal(c.entity('a').parent, null);
    await c.move({ kind: 'page', filename: 'one.html' }, { entityId: null, path: '' });
    assert.deepEqual(c.location('one.html'), { entityId: null, path: 'one.html' });
    c = await createCatalog(dir);
    assert.equal(c.find('c', 'two.html'), 'two.html');
    assert.equal(c.entity('c').parent.entityId, promoted.entityId);
    assert.equal(c.entity('a').parent, null);
    assert.deepEqual(c.location('one.html'), { entityId: null, path: 'one.html' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('moving or renaming a Wiki parent page atomically carries its child subtree and rejects cycles or root moves', async () => {
  const dir = await mkdtemp(join(tmpdir(), 've-catalog-wiki-move-'));
  try {
    let c = await createCatalog(dir);
    for (const id of ['arch', 'other', 'sub']) await c.create(id, id.toUpperCase());
    await c.assign('sys.html', 'arch', 'system.html');
    await c.assign('gw.html', 'arch', 'system/api-gateway.html');
    await c.assign('tb.html', 'arch', 'system/api-gateway/token-bucket.html');
    await c.assign('leaf.html', 'arch', 'standalone.html');
    await c.move({ kind: 'folder', entityId: 'sub', path: '' }, { entityId: 'arch', path: 'system/api-gateway' });
    await c.assign('subpage.html', 'sub', 'detail.html');

    async function unchanged(action, status = 409) {
      const before = await readFile(join(dir, '.entities.json'), 'utf8');
      await assert.rejects(action, error => error.status === status);
      assert.equal(await readFile(join(dir, '.entities.json'), 'utf8'), before);
    }

    // Reject Root move and self/descendant cycles (including through an anchored child).
    await unchanged(() => c.movePage('sys.html', null, 'system.html'), 409);
    await unchanged(() => c.move({ kind: 'page', filename: 'sys.html' }, { entityId: null, path: '' }), 409);
    await unchanged(() => c.movePage('sys.html', 'arch', 'system/system.html'), 409);
    await unchanged(() => c.movePage('sys.html', 'arch', 'system/api-gateway/system.html'), 409);
    await unchanged(() => c.movePage('sys.html', 'sub', 'system.html'), 409);

    // Rename system.html -> platform.html in place.
    const renamed = await c.movePage('sys.html', 'arch', 'platform.html');
    assert.equal(renamed.moved, true);
    assert.deepEqual(c.location('sys.html'), { entityId: 'arch', path: 'platform.html' });
    assert.deepEqual(c.location('gw.html'), { entityId: 'arch', path: 'platform/api-gateway.html' });
    assert.deepEqual(c.location('tb.html'), { entityId: 'arch', path: 'platform/api-gateway/token-bucket.html' });
    assert.deepEqual(c.entity('sub').parent, { entityId: 'arch', path: 'platform/api-gateway' });
    assert.equal(c.find('arch', 'platform/api-gateway/SUB/detail.html'), 'subpage.html');
    assert.ok(!c.folders('arch').some(f => f.path === 'system' || f.path.startsWith('system/')));

    // Move platform.html to another entity via catalog.move().
    await c.createFolder('other', 'migrated');
    const moved = await c.move({ kind: 'page', filename: 'sys.html' }, { entityId: 'other', path: 'migrated' });
    assert.equal(moved.moved, true);
    assert.deepEqual(c.location('sys.html'), { entityId: 'other', path: 'migrated/platform.html' });
    assert.deepEqual(c.location('gw.html'), { entityId: 'other', path: 'migrated/platform/api-gateway.html' });
    assert.deepEqual(c.location('tb.html'), { entityId: 'other', path: 'migrated/platform/api-gateway/token-bucket.html' });
    assert.deepEqual(c.entity('sub').parent, { entityId: 'other', path: 'migrated/platform/api-gateway' });

    // Leaf page without Wiki children can still move to Root normally.
    await c.move({ kind: 'page', filename: 'leaf.html' }, { entityId: null, path: '' });
    assert.deepEqual(c.location('leaf.html'), { entityId: null, path: 'standalone.html' });

    // Reload from disk verifies persistence.
    c = await createCatalog(dir);
    assert.deepEqual(c.location('gw.html'), { entityId: 'other', path: 'migrated/platform/api-gateway.html' });
    assert.deepEqual(c.location('tb.html'), { entityId: 'other', path: 'migrated/platform/api-gateway/token-bucket.html' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('moving pages and folders under ANY folder-scoped leaf page creates Wiki hierarchy atomically and prunes emptied paired dirs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 've-catalog-leaf-drop-'));
  try {
    let c = await createCatalog(dir);
    for (const id of ['dgl', 'other']) await c.create(id, id.toUpperCase());
    await c.assign('workflow.html', 'dgl', 'workflow.html');
    await c.assign('p1.html', 'dgl', 'workflow/page1.html');
    await c.assign('p2.html', 'dgl', 'workflow/page2.html');
    await c.assign('entity.html', 'dgl', 'entity.html');
    await c.assign('cross.html', 'other', 'cross.html');
    await c.assign('host.html', 'other', 'host.html');
    await c.createFolder('dgl', 'notes');
    await c.assign('note.html', 'dgl', 'notes/item.html');

    async function unchanged(action, status = 409) {
      const before = await readFile(join(dir, '.entities.json'), 'utf8');
      await assert.rejects(action, error => error.status === status);
      assert.equal(await readFile(join(dir, '.entities.json'), 'utf8'), before);
    }

    // Reject self/descendant cycles on both leaf and parent pages with 409, nonexistent non-page with 404, Root non-empty path with 400.
    await unchanged(() => c.move({ kind: 'page', filename: 'entity.html' }, { entityId: 'dgl', path: 'entity' }), 409);
    await unchanged(() => c.move({ kind: 'page', filename: 'workflow.html' }, { entityId: 'dgl', path: 'workflow' }), 409);
    await unchanged(() => c.move({ kind: 'page', filename: 'workflow.html' }, { entityId: 'dgl', path: 'workflow/page1' }), 409);
    await unchanged(() => c.move({ kind: 'page', filename: 'p1.html' }, { entityId: 'dgl', path: 'does-not-exist' }), 404);
    await unchanged(() => c.move({ kind: 'page', filename: 'p1.html' }, { entityId: null, path: 'entity' }), 400);
    await unchanged(() => c.move({ kind: 'folder', entityId: 'dgl', path: 'notes' }, { entityId: 'dgl', path: 'notes/item' }), 409);

    // Move both children from workflow/* under leaf page entity.html (entity/ does not exist yet!).
    const m1 = await c.move({ kind: 'page', filename: 'p1.html' }, { entityId: 'dgl', path: 'entity' });
    assert.equal(m1.moved, true);
    assert.deepEqual(c.location('p1.html'), { entityId: 'dgl', path: 'entity/page1.html' });
    assert.ok(c.folders('dgl').some(f => f.path === 'workflow'), 'workflow still has page2');

    const m2 = await c.move({ kind: 'page', filename: 'p2.html' }, { entityId: 'dgl', path: 'entity' });
    assert.equal(m2.moved, true);
    assert.deepEqual(c.location('p2.html'), { entityId: 'dgl', path: 'entity/page2.html' });
    assert.ok(!c.folders('dgl').some(f => f.path === 'workflow'), 'Emptied paired workflow/ dir is pruned cleanly');

    // workflow.html is now a true leaf page: can move to Root or under another leaf page without ghost dirs!
    await c.move({ kind: 'page', filename: 'workflow.html' }, { entityId: null, path: '' });
    assert.deepEqual(c.location('workflow.html'), { entityId: null, path: 'workflow.html' });
    await c.move({ kind: 'page', filename: 'workflow.html' }, { entityId: 'dgl', path: 'entity' });
    assert.deepEqual(c.location('workflow.html'), { entityId: 'dgl', path: 'entity/workflow.html' });

    // Cross-entity move: move page from other -> under leaf page in dgl (nested L2 under entity/page1).
    await c.move({ kind: 'page', filename: 'cross.html' }, { entityId: 'dgl', path: 'entity/page1' });
    assert.deepEqual(c.location('cross.html'), { entityId: 'dgl', path: 'entity/page1/cross.html' });

    // Move a Wiki parent page (entity.html with children + grandchildren) under another leaf page host.html across entities!
    await c.move({ kind: 'page', filename: 'entity.html' }, { entityId: 'other', path: 'host' });
    assert.deepEqual(c.location('entity.html'), { entityId: 'other', path: 'host/entity.html' });
    assert.deepEqual(c.location('p1.html'), { entityId: 'other', path: 'host/entity/page1.html' });
    assert.deepEqual(c.location('cross.html'), { entityId: 'other', path: 'host/entity/page1/cross.html' });
    assert.deepEqual(c.location('p2.html'), { entityId: 'other', path: 'host/entity/page2.html' });
    assert.deepEqual(c.location('workflow.html'), { entityId: 'other', path: 'host/entity/workflow.html' });
    assert.ok(!c.folders('dgl').some(f => f.path === 'entity' || f.path.startsWith('entity/')));

    // Move an ordinary folder under a leaf page (creates leaf's paired dir atomically).
    await c.move({ kind: 'folder', entityId: 'dgl', path: 'notes' }, { entityId: 'other', path: 'host/entity/page2' });
    assert.deepEqual(c.location('note.html'), { entityId: 'other', path: 'host/entity/page2/notes/item.html' });
    assert.ok(c.folders('other').some(f => f.path === 'host/entity/page2/notes'));

    // Reload from disk verifies persistence.
    c = await createCatalog(dir);
    assert.deepEqual(c.location('entity.html'), { entityId: 'other', path: 'host/entity.html' });
    assert.deepEqual(c.location('cross.html'), { entityId: 'other', path: 'host/entity/page1/cross.html' });
    assert.deepEqual(c.location('note.html'), { entityId: 'other', path: 'host/entity/page2/notes/item.html' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('movedPaths tombstones track single, chain, Wiki, folder, anchor moves, cleanups, bounds, dangling entries, and reload persistence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 've-catalog-moved-paths-'));
  try {
    let c = await createCatalog(dir);
    for (const id of ['dgl', 'other', 'sub', 'temp']) await c.create(id, id.toUpperCase());

    // 1. Single page move A -> B
    await c.assign('p1.html', 'dgl', 'dgl-entities/foo.html');
    await c.movePage('p1.html', 'dgl', 'dgl-entities/issues/foo.html');
    let m = c.resolveMovedPath('dgl', 'dgl-entities/foo.html');
    assert.ok(m);
    assert.equal(m.toEntityId, 'dgl');
    assert.equal(m.toPath, 'dgl-entities/issues/foo.html');
    assert.equal(m.scopedToPath, 'dgl-entities/issues/foo.html');
    assert.equal(m.inScope, true);
    assert.equal(m.filename, 'p1.html');
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/issues/foo.html'), null);

    // 2. Chain move A -> B -> C (same entity) and then C -> other/D (cross-entity)
    await c.movePage('p1.html', 'dgl', 'dgl-entities/archive/foo.html');
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/foo.html')?.toPath, 'dgl-entities/archive/foo.html');
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/issues/foo.html')?.toPath, 'dgl-entities/archive/foo.html');

    await c.movePage('p1.html', 'other', 'moved/foo.html');
    m = c.resolveMovedPath('dgl', 'dgl-entities/foo.html');
    assert.equal(m.toEntityId, 'other');
    assert.equal(m.toPath, 'moved/foo.html');
    assert.equal(m.scopedToPath, null);
    assert.equal(m.inScope, false);

    // 3. Move back other/D -> dgl/A clears tombstone at A while leaving other/D -> dgl/A
    await c.movePage('p1.html', 'dgl', 'dgl-entities/foo.html');
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/foo.html'), null);
    assert.equal(c.resolveMovedPath('other', 'moved/foo.html')?.toEntityId, 'dgl');
    assert.equal(c.resolveMovedPath('other', 'moved/foo.html')?.toPath, 'dgl-entities/foo.html');
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/issues/foo.html')?.toPath, 'dgl-entities/foo.html');

    // 4. Target-deleted cleanup via forgetPage clears all tombstones pointing to that filename
    await c.movePage('p1.html', 'dgl', 'dgl-entities/deleted-target.html');
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/foo.html')?.toPath, 'dgl-entities/deleted-target.html');
    await c.forgetPage('p1.html');
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/foo.html'), null);
    assert.equal(c.resolveMovedPath('dgl', 'dgl-entities/issues/foo.html'), null);
    assert.equal(c.resolveMovedPath('other', 'moved/foo.html'), null);

    // 5. Occupy cleanup via assign (force-write new page at old path)
    await c.assign('p2.html', 'dgl', 'reuse/item.html');
    await c.movePage('p2.html', 'dgl', 'reuse/relocated.html');
    assert.equal(c.resolveMovedPath('dgl', 'reuse/item.html')?.filename, 'p2.html');
    await c.assign('p2-new.html', 'dgl', 'reuse/item.html');
    assert.equal(c.resolveMovedPath('dgl', 'reuse/item.html'), null);

    // 6. Wiki parent + child atomic move AND folder rename record tombstones for BOTH parent & children
    await c.assign('wparent.html', 'dgl', 'wiki/root.html');
    await c.assign('wchild.html', 'dgl', 'wiki/root/child.html');
    await c.assign('wgrand.html', 'dgl', 'wiki/root/child/leaf.html');
    await c.movePage('wparent.html', 'dgl', 'wiki/renamed.html');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/root.html')?.toPath, 'wiki/renamed.html');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/root/child.html')?.toPath, 'wiki/renamed/child.html');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/root/child/leaf.html')?.toPath, 'wiki/renamed/child/leaf.html');

    // Folder rename carries tombstones and chains earlier ones!
    await c.moveFolder('dgl', 'wiki', 'knowledge');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/root.html')?.toPath, 'knowledge/renamed.html');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/renamed.html')?.toPath, 'knowledge/renamed.html');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/renamed/child.html')?.toPath, 'knowledge/renamed/child.html');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/root/child/leaf.html')?.toPath, 'knowledge/renamed/child/leaf.html');

    // 7. Nested anchored child entity rename records tombstones in parent scope
    await c.assign('subdoc.html', 'sub', 'doc.html');
    await c.move({ kind: 'folder', entityId: 'sub', path: '' }, { entityId: 'dgl', path: '' });
    await c.rename('sub', 'SUB_RENAMED');
    const subMoved = c.resolveMovedPath('dgl', 'SUB/doc.html');
    assert.equal(subMoved?.scopedToPath, 'SUB_RENAMED/doc.html');
    assert.equal(subMoved?.inScope, true);
    assert.equal(subMoved?.filename, 'subdoc.html');

    // 8. Persistence across reload
    c = await createCatalog(dir);
    assert.equal(c.resolveMovedPath('dgl', 'wiki/root.html')?.toPath, 'knowledge/renamed.html');
    assert.equal(c.resolveMovedPath('dgl', 'wiki/renamed/child.html')?.toPath, 'knowledge/renamed/child.html');
    assert.equal(c.resolveMovedPath('dgl', 'SUB/doc.html')?.scopedToPath, 'SUB_RENAMED/doc.html');

    // 9. Entity-deleted cleanup removes cross-entity tombstones pointing to deleted entity
    await c.assign('tmp-page.html', 'dgl', 'to-temp.html');
    await c.movePage('tmp-page.html', 'temp', 'inside-temp.html');
    assert.equal(c.resolveMovedPath('dgl', 'to-temp.html')?.toEntityId, 'temp');
    // Manually inject a stale tombstone pointing to temp (simulating orphaned tombstone) before removing temp
    await c.forgetPage('tmp-page.html');
    const rawCatalog = JSON.parse(await readFile(join(dir, '.entities.json'), 'utf8'));
    rawCatalog.movedPaths ??= {};
    rawCatalog.movedPaths.dgl ??= {};
    rawCatalog.movedPaths.dgl['dangling-temp.html'] = {
      toEntityId: 'temp',
      toPath: 'ghost.html',
      filename: 'ghost.html',
      movedAt: date,
    };
    await writeFile(join(dir, '.entities.json'), JSON.stringify(rawCatalog) + '\n');
    c = await createCatalog(dir);
    // Dangling tombstone must NOT block lookup
    assert.equal(c.resolveMovedPath('dgl', 'dangling-temp.html'), null);
    // Removing entity temp cleans up tombstones referencing toEntityId === 'temp'
    await c.remove('temp', []);
    const afterRemove = JSON.parse(await readFile(join(dir, '.entities.json'), 'utf8'));
    assert.equal(afterRemove.movedPaths?.dgl?.['dangling-temp.html'], undefined);

    // 10. Bounded size cap (500 tombstones max per entity, oldest pruned by movedAt)
    const bigCatalog = JSON.parse(await readFile(join(dir, '.entities.json'), 'utf8'));
    bigCatalog.movedPaths ??= {};
    bigCatalog.movedPaths.other = {};
    for (let i = 0; i < 505; i++) {
      const ts = new Date(Date.UTC(2025, 0, 1, 0, 0, i)).toISOString();
      bigCatalog.movedPaths.other[`old-${String(i).padStart(4, '0')}.html`] = {
        toEntityId: 'other',
        toPath: 'target.html',
        filename: 'target.html',
        movedAt: ts,
      };
    }
    await writeFile(join(dir, '.entities.json'), JSON.stringify(bigCatalog) + '\n');
    c = await createCatalog(dir);
    await c.assign('target.html', 'other', 'target.html');
    // Trigger persist via a move so pruned map is written to disk
    await c.assign('extra.html', 'other', 'extra-a.html');
    await c.movePage('extra.html', 'other', 'extra-b.html');
    const persisted = JSON.parse(await readFile(join(dir, '.entities.json'), 'utf8'));
    const otherMovedKeys = Object.keys(persisted.movedPaths.other);
    assert.equal(otherMovedKeys.length, 500);
    assert.ok(!otherMovedKeys.includes('old-0000.html'), 'Oldest tombstones must be pruned');
    assert.ok(!otherMovedKeys.includes('old-0005.html'), 'Oldest tombstones must be pruned');
    assert.ok(otherMovedKeys.includes('old-0504.html'), 'Newest tombstones must be retained');
    assert.ok(otherMovedKeys.includes('extra-a.html'), 'Just-recorded tombstone must be retained');

    // 11. Backwards compatibility: existing v3 .entities.json without movedPaths loads cleanly without rewriting
    const v3Dir = await mkdtemp(join(tmpdir(), 've-catalog-v3-compat-'));
    try {
      const v3Json = JSON.stringify({
        version: 3,
        entities: [{ id: 'legacy', name: 'Legacy', parent: null, createdAt: date, updatedAt: date }],
        pages: {},
        folders: { legacy: [] },
      }) + '\n';
      await writeFile(join(v3Dir, '.entities.json'), v3Json);
      const compat = await createCatalog(v3Dir);
      assert.equal(compat.resolveMovedPath('legacy', 'anything.html'), null);
      assert.equal(await readFile(join(v3Dir, '.entities.json'), 'utf8'), v3Json);
    } finally { await rm(v3Dir, { recursive: true, force: true }); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
